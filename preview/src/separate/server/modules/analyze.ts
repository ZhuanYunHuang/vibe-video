import fs from "node:fs";
import path from "node:path";
import { BPM_TIMEOUT } from "../shared/constants";
import { uploadDir } from "../shared/paths";
import { runProcess, tail } from "../shared/process";
import type { BpmResult } from "../shared/types";
import { readUploadMeta } from "./upload";

const bpmCache = new Map<string, BpmResult>();

export const analyzeBpmFile = async (projectRoot: string, file: string): Promise<BpmResult> => {
    const script = path.join(projectRoot, "scripts", "analyze-beat.mjs");
    if (!fs.existsSync(script)) throw new Error("找不到 BPM 分析脚本 scripts/analyze-beat.mjs");
    const result = await runProcess(process.execPath, [script, file], projectRoot, BPM_TIMEOUT);
    if (result.code !== 0) throw new Error(`BPM 分析失败：${tail(result.stderr || result.stdout)}`);
    const bpm = Number(/BPM\s+([\d.]+)/.exec(result.stdout)?.[1]);
    if (!Number.isFinite(bpm) || bpm <= 0) throw new Error("BPM 分析结果无法解析");
    const candidates = Array.from(result.stdout.matchAll(/^\s*([\d.]+)\s+BPM\s+首拍/gm), (match) => Number(match[1]))
        .filter((value) => Number.isFinite(value) && value > 0)
        .slice(0, 5);
    const key = /^\s*KEY\s+([A-G][#b]?\s+(?:major|minor))\s*$/m.exec(result.stdout)?.[1]?.trim();
    const keyLabel = /^\s*KEY_LABEL\s+([^\r\n]+)$/m.exec(result.stdout)?.[1]?.trim();
    const keyScore = Number(/^\s*KEY_SCORE\s+(-?[\d.]+)\s*$/m.exec(result.stdout)?.[1]);
    return {
        bpm,
        candidates,
        key: key || undefined,
        keyLabel: keyLabel || undefined,
        keyScore: Number.isFinite(keyScore) ? keyScore : undefined,
    };
};

export const clearBpmCache = (uploadId: string) => {
    bpmCache.delete(uploadId);
};

export const detectBpm = async (projectRoot: string, uploadId: string): Promise<BpmResult> => {
    const cached = bpmCache.get(uploadId);
    if (cached) return cached;
    const meta = readUploadMeta(projectRoot, uploadId);
    if (!meta) throw new Error("上传记录不存在，请重新上传");
    const source = path.join(uploadDir(projectRoot, uploadId), meta.storedName);
    if (!fs.existsSync(source)) throw new Error("上传文件已被清理，请重新上传");
    const parsed = await analyzeBpmFile(projectRoot, source);
    bpmCache.set(uploadId, parsed);
    return parsed;
};
