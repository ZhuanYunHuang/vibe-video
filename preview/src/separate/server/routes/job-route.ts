import { MAX_ITEMS } from "../shared/constants";
import { json, readJson, serveAudio, type RouteContext } from "../shared/http";
import type { SeparateItemInput, SeparateMode } from "../shared/types";
import { cancelBatch, getFileForJob, getJob, startBatch } from "../modules/job-queue";
import { isValidUploadId, readUploadMeta } from "../modules/upload";

const MODES: SeparateMode[] = ["vocals", "two-stems", "four-stems"];

const parseItems = (raw: unknown): SeparateItemInput[] | string => {
    if (!Array.isArray(raw) || raw.length === 0) return "items 必须是非空数组";
    if (raw.length > MAX_ITEMS) return `单次最多分离 ${MAX_ITEMS} 个文件`;
    const items: SeparateItemInput[] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== "object") return "items 包含非法项";
        const record = entry as Record<string, unknown>;
        const uploadId = typeof record.uploadId === "string" ? record.uploadId : "";
        if (!isValidUploadId(uploadId)) return "非法 uploadId";
        const mode = record.mode;
        if (typeof mode !== "string" || !MODES.includes(mode as SeparateMode)) return "非法分离模式";
        let format: "wav" | "mp3" = "wav";
        if (record.format !== undefined) {
            if (record.format !== "wav" && record.format !== "mp3") return "非法输出格式";
            format = record.format;
        }
        let targetBpm: number | undefined;
        if (record.targetBpm !== undefined && record.targetBpm !== null) {
            const value = Number(record.targetBpm);
            if (!Number.isFinite(value) || value < 40 || value > 300) return "目标 BPM 需在 40–300 之间";
            targetBpm = value;
        }
        let sourceBpm: number | undefined;
        if (record.sourceBpm !== undefined && record.sourceBpm !== null) {
            const value = Number(record.sourceBpm);
            if (!Number.isFinite(value) || value < 40 || value > 300) return "源 BPM 需在 40–300 之间";
            sourceBpm = value;
        }
        let sourceKey: string | undefined;
        if (typeof record.sourceKey === "string" && record.sourceKey.trim()) {
            const value = record.sourceKey.trim();
            if (value.length > 32) return "非法调性";
            sourceKey = value;
        }
        let pitch: number | undefined;
        if (record.pitch !== undefined && record.pitch !== null) {
            const value = Number(record.pitch);
            if (!Number.isInteger(value) || value < -12 || value > 12) return "变调需为 -12 ~ +12 的整数半音";
            if (value !== 0) pitch = value;
        }
        items.push({ uploadId, mode: mode as SeparateMode, format, targetBpm, sourceBpm, sourceKey, pitch });
    }
    return items;
};

export const handleJobRoute = async ({ req, res, url, projectRoot }: RouteContext): Promise<boolean> => {
    if (url.pathname === "/api/audio/separate" && req.method === "POST") {
        const body = await readJson(req);
        const items = parseItems(body.items);
        if (typeof items === "string") {
            json(res, 400, { error: items });
            return true;
        }
        for (const item of items) {
            if (!readUploadMeta(projectRoot, item.uploadId)) {
                json(res, 400, { error: "上传文件已失效，请重新上传" });
                return true;
            }
        }
        const result = startBatch({ projectRoot, items });
        if (!result.ok) {
            json(res, result.status, { error: result.error });
            return true;
        }
        json(res, 202, { jobId: result.job.jobId, job: result.job });
        return true;
    }

    if (url.pathname === "/api/audio/job" && req.method === "GET") {
        const jobId = url.searchParams.get("jobId") ?? "";
        const job = getJob(jobId);
        if (!job) {
            json(res, 404, { error: "任务不存在" });
            return true;
        }
        json(res, 200, job);
        return true;
    }

    if (url.pathname === "/api/audio/cancel" && req.method === "POST") {
        json(res, 200, { ok: cancelBatch() });
        return true;
    }

    if (url.pathname === "/api/audio/file" && req.method === "GET") {
        const jobId = url.searchParams.get("jobId") ?? "";
        const name = url.searchParams.get("name") ?? "";
        const found = getFileForJob(jobId, name);
        if (!found) {
            json(res, 404, { error: "成品不存在" });
            return true;
        }
        serveAudio(res, found.abs, found.contentType, req.headers.range);
        return true;
    }

    return false;
};
