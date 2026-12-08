import fs from "node:fs";
import path from "node:path";
import { FFMPEG_TIMEOUT } from "../shared/constants";
import {
    atempoChain,
    bpmVariantKey,
    escapeRegExp,
    keyFileSuffix,
    pitchVariantSuffix,
    stemsOf,
    transposeKeyLabel,
} from "../shared/naming";
import { fileUrl, relative, uploadDir } from "../shared/paths";
import { runProcess, tail } from "../shared/process";
import { findDemucs, findFfmpeg, findPython, findRubberband, resolveDemucsDevice } from "../shared/tools";
import type { AudioJobItem, AudioOutput } from "../shared/types";
import { detectBpm } from "./analyze";
import { readHistoryMeta } from "./history";
import type { AudioJobInternal } from "./job-queue";
import { readUploadMeta } from "./upload";

export const runItem = async (job: AudioJobInternal, item: AudioJobItem) => {
    const meta = readUploadMeta(job.projectRoot, item.uploadId);
    if (!meta) throw new Error("上传文件不存在，请重新上传");
    const source = path.join(uploadDir(job.projectRoot, item.uploadId), meta.storedName);
    if (!fs.existsSync(source)) throw new Error("上传文件已被清理，请重新上传");

    const jobDir = path.join(job.projectRoot, "work", "jobs", job.jobId, item.slug);
    fs.mkdirSync(jobDir, { recursive: true });
    const ff = findFfmpeg(job.projectRoot);

    item.status = "preparing";
    item.stageLabel = "解码";
    item.progress = 2;
    const sourceWav = path.join(jobDir, "source.wav");
    const decoded = await runProcess(
        ff,
        ["-hide_banner", "-loglevel", "error", "-y", "-i", source, "-vn", "-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le", sourceWav],
        job.projectRoot,
        FFMPEG_TIMEOUT,
    );
    if (job.canceled) throw new Error("任务已取消");
    if (decoded.code !== 0) throw new Error(`音频解码失败：${tail(decoded.stderr)}`);
    item.progress = 8;

    let demucsInput = sourceWav;
    item.stageLabel = "测量 BPM";
    item.progress = 10;
    let sourceBpm = item.sourceBpm;
    let sourceKey = item.key;
    if (!sourceBpm || !sourceKey) {
        try {
            const detected = await detectBpm(job.projectRoot, item.uploadId);
            sourceBpm = sourceBpm ?? detected.bpm;
            sourceKey = sourceKey ?? detected.keyLabel;
        } catch (err) {
            if (!sourceBpm && item.targetBpm) throw err;
        }
    }
    item.bpm = sourceBpm ?? null;
    item.key = sourceKey;
    // 变调放到 Demucs 分离之后逐轨做：PSOLA 对整首混音会产生明显杂音，也会拖累分离质量
    const pitch = item.pitch ?? 0;
    item.outputKey = transposeKeyLabel(sourceKey, pitch);
    if (job.canceled) throw new Error("任务已取消");
    let targetBpmApplied: number | undefined;
    if (item.targetBpm && sourceBpm) {
        const ratio = item.targetBpm / sourceBpm;
        if (Math.abs(ratio - 1) > 0.005) {
            item.stageLabel = "变速";
            item.progress = 12;
            const tempoWav = path.join(jobDir, "source-tempo.wav");
            const rubberband = findRubberband(job.projectRoot);
            let tempoDone = false;
            if (rubberband) {
                try {
                    // -T 按倍数改变速度（与 atempo 一致），-3 高精度引擎，时长变化但音高不变
                    const tempo = await runProcess(
                        rubberband,
                        ["-q", "-3", "--centre-focus", "-T", String(ratio), demucsInput, tempoWav],
                        job.projectRoot,
                        FFMPEG_TIMEOUT,
                    );
                    if (job.canceled) throw new Error("任务已取消");
                    if (tempo.code === 0 && fs.existsSync(tempoWav)) tempoDone = true;
                } catch (err) {
                    if (job.canceled) throw err;
                    // Rubber Band 不可用时回退 atempo
                }
            }
            if (!tempoDone) {
                const tempo = await runProcess(
                    ff,
                    ["-hide_banner", "-loglevel", "error", "-y", "-i", demucsInput, "-filter:a", atempoChain(ratio), "-ar", "44100", "-c:a", "pcm_s16le", tempoWav],
                    job.projectRoot,
                    FFMPEG_TIMEOUT,
                );
                if (job.canceled) throw new Error("任务已取消");
                if (tempo.code !== 0) throw new Error(`BPM 变速失败：${tail(tempo.stderr)}`);
            }
            demucsInput = tempoWav;
        }
        // 差值极小（<0.5%）时不重复转码，但成品仍按用户输入的目标 BPM 记录
        targetBpmApplied = item.targetBpm;
        item.progress = 15;
    }

    item.status = "separating";
    // 有 CUDA 就用 GPU 跑 Demucs，否则回退 CPU
    const device = await resolveDemucsDevice(job.projectRoot);
    item.stageLabel = device === "cuda" ? "分离中（GPU）" : "分离中";
    item.progress = 15;
    const demucsOut = path.join(jobDir, "demucs");
    fs.mkdirSync(demucsOut, { recursive: true });
    const runDemucs = (deviceName: "cuda" | "cpu") => {
        const args = ["-n", "htdemucs", "--shifts", "1", "--overlap", "0.25", "-d", deviceName, "-o", demucsOut];
        if (item.mode === "vocals" || item.mode === "two-stems") args.unshift("--two-stems=vocals");
        args.push(demucsInput);
        return runProcess(findDemucs(), args, job.projectRoot, 0, (chunk) => {
            const matches = chunk.match(/(\d{1,3})%/g);
            if (!matches) return;
            const last = Number(matches[matches.length - 1].replace("%", ""));
            if (Number.isFinite(last)) item.progress = Math.max(item.progress, 15 + Math.min(70, last * 0.7));
        });
    };
    let separated = await runDemucs(device);
    if (job.canceled) throw new Error("任务已取消");
    // 显存不足 / CUDA 异常时自动回退 CPU，避免整首失败
    if (separated.code !== 0 && device === "cuda" && /cuda|out of memory|cudnn|device-side assert/i.test(`${separated.stderr}\n${separated.stdout}`)) {
        item.stageLabel = "分离中（CPU 回退）";
        item.progress = 15;
        separated = await runDemucs("cpu");
    }
    if (job.canceled) throw new Error("任务已取消");
    if (separated.code !== 0) throw new Error(`Demucs 分离失败：${tail(separated.stderr || separated.stdout)}`);

    item.status = "encoding";
    item.stageLabel = "转码";
    item.progress = 86;
    const base = path.basename(demucsInput, path.extname(demucsInput));
    const stemDir = path.join(demucsOut, "htdemucs", base);
    const outputBpm = targetBpmApplied ?? sourceBpm;
    item.outputBpm = outputBpm;
    const variant = `${bpmVariantKey(outputBpm)}${pitchVariantSuffix(pitch)}`;
    const outDirAbs = path.join(job.projectRoot, "out", "separate", item.slug, variant);
    fs.mkdirSync(outDirAbs, { recursive: true });

    const stems = stemsOf(item.mode);
    const outputs: AudioOutput[] = [];
    const keySuffix = keyFileSuffix(item.outputKey);
    for (let i = 0; i < stems.length; i++) {
        const def = stems[i];
        const sourceStem = path.join(stemDir, def.file);
        if (!fs.existsSync(sourceStem)) throw new Error(`Demucs 未生成 ${def.file}`);
        const wavName = `${item.slug}-${def.stem}${keySuffix}.wav`;
        const mp3Name = `${item.slug}-${def.stem}${keySuffix}.mp3`;
        const wavAbs = path.join(outDirAbs, wavName);
        const mp3Abs = path.join(outDirAbs, mp3Name);
        // 同一版本重跑时清掉旧命名的成品，避免一个轨道留下多份文件
        const stalePattern = new RegExp(`^${escapeRegExp(item.slug)}-${escapeRegExp(def.stem)}(?:-[^.]*)?\\.(?:wav|mp3)$`);
        for (const entry of fs.readdirSync(outDirAbs)) {
            if (stalePattern.test(entry)) fs.rmSync(path.join(outDirAbs, entry), { force: true });
        }
        // 鼓没有固定音高，变调只会把镲片弄糊，跳过；其余轨逐条变调
        let encodeSource = sourceStem;
        if (pitch !== 0 && def.stem !== "drums") {
            item.stageLabel = "变调";
            const pitchedWav = path.join(jobDir, `${def.stem}-pitch.wav`);
            const script = path.join(job.projectRoot, "scripts", "pitch-shift.py");
            if (!fs.existsSync(script)) throw new Error("缺少变调脚本 scripts/pitch-shift.py");
            const shifted = await runProcess(
                findPython(),
                [script, sourceStem, pitchedWav, String(pitch)],
                job.projectRoot,
                FFMPEG_TIMEOUT,
            );
            if (job.canceled) throw new Error("任务已取消");
            if (shifted.code !== 0) throw new Error(`变调失败：${tail(shifted.stderr || shifted.stdout)}`);
            encodeSource = pitchedWav;
            item.stageLabel = "转码";
        }
        let wav = "";
        let mp3 = "";
        let wavUrl = "";
        let mp3Url = "";
        if (item.format === "mp3") {
            const encoded = await runProcess(
                ff,
                ["-hide_banner", "-loglevel", "error", "-y", "-i", encodeSource, "-c:a", "libmp3lame", "-b:a", "320k", mp3Abs],
                job.projectRoot,
                FFMPEG_TIMEOUT,
            );
            if (job.canceled) throw new Error("任务已取消");
            if (encoded.code !== 0) throw new Error(`MP3 转码失败：${tail(encoded.stderr)}`);
            mp3 = relative(job.projectRoot, mp3Abs);
            mp3Url = fileUrl(job.jobId, mp3Name);
        } else {
            fs.copyFileSync(encodeSource, wavAbs);
            wav = relative(job.projectRoot, wavAbs);
            wavUrl = fileUrl(job.jobId, wavName);
        }
        outputs.push({
            stem: def.stem,
            label: def.label,
            wav,
            mp3,
            wavUrl,
            mp3Url,
        });
        item.progress = 86 + Math.round(((i + 1) / stems.length) * 14);
    }

    item.outputs = outputs;
    item.outDir = relative(job.projectRoot, outDirAbs);
    const metaFile = path.join(outDirAbs, "meta.json");
    const existing = readHistoryMeta(metaFile);
    fs.writeFileSync(
        metaFile,
        JSON.stringify({
            title: item.name.replace(/\.[^.]+$/, ""),
            mode: item.mode,
            bpm: sourceBpm,
            targetBpm: targetBpmApplied,
            outputBpm,
            key: item.outputKey,
            sourceKey,
            pitch: pitch || undefined,
            createdAt: existing?.createdAt ?? Date.now(),
            updatedAt: Date.now(),
        }),
    );
    item.status = "done";
    item.stageLabel = "完成";
    item.progress = 100;
};
