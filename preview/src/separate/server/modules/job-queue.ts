import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MAX_ITEMS, UPLOAD_TTL_MS } from "../shared/constants";
import { slugify } from "../shared/naming";
import { uploadRoot } from "../shared/paths";
import { killCurrentProcess } from "../shared/process";
import type { AudioJobItem, AudioJobSnapshot, SeparateItemInput } from "../shared/types";
import { runItem } from "./job-item";
import { readUploadMeta } from "./upload";

export type AudioJobInternal = AudioJobSnapshot & {
    projectRoot: string;
    canceled: boolean;
};

let active: AudioJobInternal | null = null;
const finished = new Map<string, AudioJobInternal>();

const snapshot = (job: AudioJobInternal): AudioJobSnapshot => {
    const total = job.items.length;
    const sum = job.items.reduce((acc, item) => acc + item.progress, 0);
    const progress = total ? Math.round(sum / total) : 0;
    const runningItem = job.items.find((item) => ["preparing", "separating", "encoding"].includes(item.status));
    return {
        jobId: job.jobId,
        status: job.status,
        stageLabel: job.status === "running" ? (runningItem?.stageLabel ?? "准备中") : job.stageLabel,
        progress: job.status === "done" ? 100 : progress,
        items: job.items.map((item) => ({ ...item, outputs: item.outputs.map((out) => ({ ...out })) })),
    };
};

const runBatch = async (job: AudioJobInternal) => {
    for (const item of job.items) {
        if (job.canceled) {
            item.status = "canceled";
            item.stageLabel = "已取消";
            continue;
        }
        try {
            await runItem(job, item);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (job.canceled) {
                item.status = "canceled";
                item.stageLabel = "已取消";
            } else {
                item.status = "error";
                item.stageLabel = "失败";
                item.error = /ENOENT/.test(message) ? "未找到 Demucs 可执行文件，请先安装或设置 DEMUCS_PATH" : message;
            }
        } finally {
            fs.rmSync(path.join(job.projectRoot, "work", "jobs", job.jobId, item.slug), { recursive: true, force: true });
        }
    }

    fs.rmSync(path.join(job.projectRoot, "work", "jobs", job.jobId), { recursive: true, force: true });
    if (job.canceled) {
        job.status = "canceled";
        job.stageLabel = "已取消";
    } else if (job.items.some((item) => item.status === "done")) {
        job.status = "done";
        job.stageLabel = "完成";
    } else {
        job.status = "error";
        job.stageLabel = "失败";
    }
    finished.set(job.jobId, job);
    if (finished.size > 20) {
        const oldest = finished.keys().next().value;
        if (typeof oldest === "string") finished.delete(oldest);
    }
};

export const startBatch = (
    opts: { projectRoot: string; items: SeparateItemInput[] },
): { ok: true; job: AudioJobSnapshot } | { ok: false; status: number; error: string } => {
    if (active?.status === "running") return { ok: false, status: 409, error: "已有分离任务在跑，请等它结束或先取消" };
    const { projectRoot, items } = opts;
    if (!items.length) return { ok: false, status: 400, error: "没有可分离的文件" };
    if (items.length > MAX_ITEMS) return { ok: false, status: 400, error: `单次最多分离 ${MAX_ITEMS} 个文件` };

    const used = new Set<string>();
    const jobItems: AudioJobItem[] = items.map((input) => {
        const meta = readUploadMeta(projectRoot, input.uploadId);
        const baseSlug = slugify(meta?.name ?? `song-${input.uploadId}`);
        let slug = baseSlug;
        let index = 2;
        while (used.has(slug)) {
            slug = `${baseSlug}-${index}`;
            index += 1;
        }
        used.add(slug);
        return {
            uploadId: input.uploadId,
            name: meta?.name ?? input.uploadId,
            slug,
            mode: input.mode,
            format: input.format === "mp3" ? "mp3" : "wav",
            targetBpm: input.targetBpm,
            sourceBpm: input.sourceBpm,
            key: input.sourceKey,
            pitch: input.pitch,
            bpm: null,
            status: "pending",
            stageLabel: "排队中",
            progress: 0,
            error: null,
            outDir: null,
            outputs: [],
        };
    });

    const job: AudioJobInternal = {
        jobId: `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`,
        status: "running",
        stageLabel: "准备中",
        progress: 0,
        items: jobItems,
        projectRoot,
        canceled: false,
    };
    active = job;
    void runBatch(job);
    return { ok: true, job: snapshot(job) };
};

export const getJob = (jobId: string): AudioJobSnapshot | null => {
    if (active?.jobId === jobId) return snapshot(active);
    const old = finished.get(jobId);
    return old ? snapshot(old) : null;
};

export const getFileForJob = (jobId: string, name: string): { abs: string; contentType: string } | null => {
    const job = active?.jobId === jobId ? active : finished.get(jobId);
    if (!job) return null;
    const safe = path.basename(name);
    for (const item of job.items) {
        for (const out of item.outputs) {
            for (const rel of [out.wav, out.mp3]) {
                if (path.basename(rel) !== safe) continue;
                const abs = path.join(job.projectRoot, rel);
                if (!fs.existsSync(abs)) return null;
                return { abs, contentType: path.extname(abs).toLowerCase() === ".mp3" ? "audio/mpeg" : "audio/wav" };
            }
        }
    }
    return null;
};

export const cancelBatch = (): boolean => {
    if (!active || active.status !== "running") return false;
    active.canceled = true;
    active.stageLabel = "取消中";
    killCurrentProcess();
    return true;
};

export const killActive = () => {
    if (active?.status === "running") {
        active.canceled = true;
        killCurrentProcess();
    }
};

export const cleanupWork = (projectRoot: string) => {
    fs.rmSync(path.join(projectRoot, "work", "jobs"), { recursive: true, force: true });
    const root = uploadRoot(projectRoot);
    if (!fs.existsSync(root)) return;
    const cutoff = Date.now() - UPLOAD_TTL_MS;
    for (const name of fs.readdirSync(root)) {
        const dir = path.join(root, name);
        try {
            const stat = fs.statSync(dir);
            if (stat.isDirectory() && stat.mtimeMs < cutoff) fs.rmSync(dir, { recursive: true, force: true });
        } catch {
            // 单个目录清理失败不影响启动
        }
    }
};
