import path from "node:path";

export const uploadRoot = (projectRoot: string) => path.join(projectRoot, "work", "upload");

export const uploadDir = (projectRoot: string, uploadId: string) => path.join(uploadRoot(projectRoot), uploadId);

export const historyRoot = (projectRoot: string) => path.join(projectRoot, "out", "separate");

export const relative = (projectRoot: string, abs: string) => path.relative(projectRoot, abs).replace(/\\/g, "/");

export const fileUrl = (jobId: string, name: string) =>
    `/api/audio/file?jobId=${encodeURIComponent(jobId)}&name=${encodeURIComponent(name)}`;

export const historyFileUrl = (slug: string, variant: string, name: string) =>
    `/api/audio/history/file?slug=${encodeURIComponent(slug)}&variant=${encodeURIComponent(variant)}&name=${encodeURIComponent(name)}`;
