import fs from "node:fs";
import path from "node:path";
import { MAX_UPLOAD } from "../shared/constants";
import { json, saveUpload, type RouteContext } from "../shared/http";
import { uploadDir } from "../shared/paths";
import { runNodeScript } from "../shared/process";
import { clearBpmCache } from "../modules/analyze";
import { createUploadId, isValidUploadId } from "../modules/upload";

const ALLOWED_EXTS = new Set([".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg", ".ncm", ".mp4"]);

const sanitizeName = (raw: string) => {
    const base = path.basename(raw).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim();
    return base || "audio";
};

const detectDecodedFormat = (file: string): "mp3" | "flac" | null => {
    const fd = fs.openSync(file, "r");
    const head = Buffer.alloc(4);
    try {
        fs.readSync(fd, head, 0, 4, 0);
    } finally {
        fs.closeSync(fd);
    }
    if (head.subarray(0, 3).toString("ascii") === "ID3") return "mp3";
    if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return "mp3";
    if (head.subarray(0, 4).toString("ascii") === "fLaC") return "flac";
    return null;
};

export const handleUploadRoute = async ({ req, res, url, projectRoot }: RouteContext): Promise<boolean> => {
    if (url.pathname !== "/api/audio/upload") return false;

    if (req.method === "POST") {
        const name = sanitizeName(url.searchParams.get("name") ?? "");
        const ext = path.extname(name).toLowerCase();
        if (!ALLOWED_EXTS.has(ext)) {
            json(res, 400, { error: "不支持的文件格式，请上传 mp3 / wav / flac / m4a / aac / ogg / ncm / mp4" });
            return true;
        }
        const declared = Number(req.headers["content-length"] ?? 0);
        if (declared > MAX_UPLOAD) {
            json(res, 413, { error: "文件超过 300MB 上限" });
            return true;
        }

        const uploadId = createUploadId();
        const dir = uploadDir(projectRoot, uploadId);
        fs.mkdirSync(dir, { recursive: true });
        const storedName = name;
        const target = path.join(dir, storedName);

        let size = 0;
        try {
            size = await saveUpload(req, target, MAX_UPLOAD);
        } catch (err) {
            fs.rmSync(dir, { recursive: true, force: true });
            json(res, err instanceof Error && err.message.includes("300MB") ? 413 : 500, {
                error: err instanceof Error ? err.message : String(err),
            });
            return true;
        }

        let finalStored = storedName;
        let format = ext.replace(/^\./, "");
        if (ext === ".ncm") {
            const script = path.join(projectRoot, ".trae", "skills", "audio-separation", "scripts", "ncm-decrypt.mjs");
            const decodedPath = path.join(dir, "decoded.bin");
            const result = await runNodeScript(script, [target, decodedPath], projectRoot, 60_000);
            const decodedFormat = fs.existsSync(decodedPath) ? detectDecodedFormat(decodedPath) : null;
            if (result.code !== 0 || !decodedFormat) {
                fs.rmSync(dir, { recursive: true, force: true });
                json(res, 400, { error: `ncm 解密失败：${result.stderr.replace(/\r/g, "").trim().slice(-300) || "输出不是有效音频"}` });
                return true;
            }
            finalStored = `decoded.${decodedFormat}`;
            fs.renameSync(decodedPath, path.join(dir, finalStored));
            fs.rmSync(target, { force: true });
            format = decodedFormat;
        }

        fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ name, storedName: finalStored }));
        json(res, 200, { uploadId, name, format, sizeBytes: size, storedName: finalStored });
        return true;
    }

    if (req.method === "DELETE") {
        const uploadId = url.searchParams.get("uploadId") ?? "";
        if (!isValidUploadId(uploadId)) {
            json(res, 400, { error: "非法 uploadId" });
            return true;
        }
        fs.rmSync(uploadDir(projectRoot, uploadId), { recursive: true, force: true });
        clearBpmCache(uploadId);
        json(res, 200, { ok: true });
        return true;
    }

    return false;
};
