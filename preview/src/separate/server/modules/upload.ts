import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { uploadDir } from "../shared/paths";
import type { UploadMeta } from "../shared/types";

const uploadIdPattern = /^[a-z0-9]{8,32}$/;

export const createUploadId = () => randomBytes(8).toString("hex");

export const isValidUploadId = (uploadId: string) => uploadIdPattern.test(uploadId);

export const readUploadMeta = (projectRoot: string, uploadId: string): UploadMeta | null => {
    if (!isValidUploadId(uploadId)) return null;
    const file = path.join(uploadDir(projectRoot, uploadId), "meta.json");
    if (!fs.existsSync(file)) return null;
    try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        if (typeof raw.name !== "string" || typeof raw.storedName !== "string") return null;
        return { name: raw.name, storedName: raw.storedName };
    } catch {
        return null;
    }
};
