import { spawn } from "node:child_process";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { Plugin } from "vite";
import {
    cancelBatch,
    cleanupWork,
    clearBpmCache,
    createUploadId,
    detectBpm,
    backfillHistoryBpm,
    getFileForJob,
    getJob,
    isValidUploadId,
    killActive,
    listHistory,
    readUploadMeta,
    resolveHistoryDir,
    resolveHistoryFile,
    startBatch,
    uploadDir,
    type SeparateItemInput,
    type SeparateMode,
} from "./audio-job";

const MAX_UPLOAD = 300 * 1024 * 1024;
const MAX_ITEMS = 5;
const MAX_BODY = 64 * 1024;
const ALLOWED_EXTS = new Set([".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg", ".ncm", ".mp4"]);
const MODES: SeparateMode[] = ["vocals", "two-stems", "four-stems"];

const json = (res: ServerResponse, code: number, data: unknown) => {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
};

const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
        let size = 0;
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY) {
                reject(new Error("请求体过大"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            try {
                const raw = Buffer.concat(chunks).toString("utf8");
                resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
            } catch {
                reject(new Error("请求体不是合法 JSON"));
            }
        });
        req.on("error", reject);
    });

const sanitizeName = (raw: string) => {
    const base = path.basename(raw).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim();
    return base || "audio";
};

const saveUpload = (req: IncomingMessage, dest: string): Promise<number> =>
    new Promise((resolve, reject) => {
        const stream = fs.createWriteStream(dest);
        let size = 0;
        let settled = false;
        const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            stream.destroy();
            reject(err);
        };
        req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_UPLOAD) {
                fail(new Error("文件超过 300MB 上限"));
                req.destroy();
                return;
            }
            if (!stream.write(chunk)) {
                req.pause();
                stream.once("drain", () => req.resume());
            }
        });
        req.on("end", () => {
            if (settled) return;
            stream.end(() => {
                settled = true;
                resolve(size);
            });
        });
        req.on("error", fail);
        stream.on("error", fail);
    });

const runNodeScript = (script: string, args: string[], cwd: string, timeoutMs: number) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const proc = spawn(process.execPath, [script, ...args], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => proc.kill(), timeoutMs);
        proc.stdout?.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
        });
        proc.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
        });
        proc.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
        proc.on("close", (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
    });

const STEM_LABELS: Record<string, string> = {
    vocals: "人声",
    instrumental: "伴奏",
    drums: "鼓",
    bass: "贝斯",
    other: "其他",
};

const sanitizeClipboardName = (value: string) =>
    Array.from(
        value
            .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .replace(/[. ]+$/g, ""),
    )
        .slice(0, 160)
        .join("");

const stageClipboardFile = (
    projectRoot: string,
    slug: string,
    name: string,
    source: string,
    title: string,
    outputBpm?: number,
    key?: string,
) => {
    const ext = path.extname(name).toLowerCase();
    const base = path.basename(name, path.extname(name));
    const rest = base.startsWith(`${slug}-`) ? base.slice(slug.length + 1) : "";
    // 文件名可能是「轨道」或「轨道-调式」，取第一段匹配轨道名
    const stemKey = rest.split("-")[0];
    const safeTitle = sanitizeClipboardName(title) || slug;
    const label = STEM_LABELS[stemKey] ?? stemKey;
    const suffix = [label, key ?? "", outputBpm ? `${Number(outputBpm.toFixed(2))}BPM` : ""]
        .filter(Boolean)
        .join(" · ");
    const displayName = suffix ? `${safeTitle}（${suffix}）${ext}` : `${safeTitle}${ext}`;
    const dir = path.join(projectRoot, "work", "clipboard");
    fs.mkdirSync(dir, { recursive: true });
    for (const entry of fs.readdirSync(dir)) {
        fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
    const dest = path.join(dir, displayName);
    try {
        fs.linkSync(source, dest);
    } catch {
        fs.copyFileSync(source, dest);
    }
    return { dest, displayName };
};

const copyFileToClipboard = (file: string) =>
    new Promise<void>((resolve, reject) => {
        if (process.platform !== "win32") {
            reject(new Error("仅支持在 Windows 上复制文件"));
            return;
        }
        const literal = file.replace(/'/g, "''");
        const script = [
            "$ErrorActionPreference = 'Stop'",
            `$file = '${literal}'`,
            "$dir = [IO.Path]::GetDirectoryName($file)",
            "$name = [IO.Path]::GetFileName($file)",
            "$shell = New-Object -ComObject Shell.Application",
            "$item = $shell.NameSpace($dir).ParseName($name)",
            "if (-not $item) { throw '找不到文件' }",
            "$item.InvokeVerb('copy')",
            "Start-Sleep -Milliseconds 800",
            `Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class ClipOle { [DllImport("ole32.dll")] public static extern int OleFlushClipboard(); }'`,
            "$code = [ClipOle]::OleFlushClipboard()",
            "if ($code -ne 0) { throw \"OleFlushClipboard 失败：$code\" }",
            "Add-Type -AssemblyName System.Windows.Forms",
            "if (-not [System.Windows.Forms.Clipboard]::ContainsFileDropList()) { throw '复制后剪贴板中没有文件' }",
        ].join("\n");
        const encoded = Buffer.from(script, "utf16le").toString("base64");
        const proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Sta", "-EncodedCommand", encoded], { windowsHide: true });
        let stderr = "";
        proc.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
        });
        proc.on("error", reject);
        proc.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(stderr.replace(/\r/g, "").trim() || `复制失败，退出码 ${code}`));
        });
    });

const detectDecodedFormat = (file: string): "mp3" | "flac" | null => {    const fd = fs.openSync(file, "r");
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

const serveAudio = (res: ServerResponse, file: string, contentType: string, range: string | undefined) => {
    const stat = fs.statSync(file);
    const total = stat.size;
    const head = { "Content-Type": contentType, "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
    if (!range) {
        res.writeHead(200, { ...head, "Content-Length": total });
        fs.createReadStream(file).pipe(res);
        return;
    }
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    let start = match?.[1] ? Number(match[1]) : 0;
    let end = match?.[2] ? Number(match[2]) : total - 1;
    if (!Number.isFinite(start) || start < 0) start = 0;
    if (!Number.isFinite(end) || end >= total) end = total - 1;
    if (start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        res.end();
        return;
    }
    res.writeHead(206, { ...head, "Content-Range": `bytes ${start}-${end}/${total}`, "Content-Length": end - start + 1 });
    fs.createReadStream(file, { start, end }).pipe(res);
};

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

// 歌曲分离接口：上传、BPM 测量、批量分离、任务轮询、成品试听
export const audioPlugin = ({ projectRoot }: { projectRoot: string }): Plugin => ({
    name: "vibe-preview-audio",
    apply: "serve",
    configureServer(server) {
        cleanupWork(projectRoot);

        server.middlewares.use(async (req, res, next) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (!url.pathname.startsWith("/api/audio")) return next();

            try {
                if (url.pathname === "/api/audio/upload" && req.method === "POST") {
                    const name = sanitizeName(url.searchParams.get("name") ?? "");
                    const ext = path.extname(name).toLowerCase();
                    if (!ALLOWED_EXTS.has(ext)) {
                        return json(res, 400, { error: "不支持的文件格式，请上传 mp3 / wav / flac / m4a / aac / ogg / ncm / mp4" });
                    }
                    const declared = Number(req.headers["content-length"] ?? 0);
                    if (declared > MAX_UPLOAD) return json(res, 413, { error: "文件超过 300MB 上限" });

                    const uploadId = createUploadId();
                    const dir = uploadDir(projectRoot, uploadId);
                    fs.mkdirSync(dir, { recursive: true });
                    const storedName = name;
                    const target = path.join(dir, storedName);

                    let size = 0;
                    try {
                        size = await saveUpload(req, target);
                    } catch (err) {
                        fs.rmSync(dir, { recursive: true, force: true });
                        return json(res, err instanceof Error && err.message.includes("300MB") ? 413 : 500, {
                            error: err instanceof Error ? err.message : String(err),
                        });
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
                            return json(res, 400, { error: `ncm 解密失败：${result.stderr.replace(/\r/g, "").trim().slice(-300) || "输出不是有效音频"}` });
                        }
                        finalStored = `decoded.${decodedFormat}`;
                        fs.renameSync(decodedPath, path.join(dir, finalStored));
                        fs.rmSync(target, { force: true });
                        format = decodedFormat;
                    }

                    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ name, storedName: finalStored }));
                    return json(res, 200, { uploadId, name, format, sizeBytes: size, storedName: finalStored });
                }

                if (url.pathname === "/api/audio/upload" && req.method === "DELETE") {
                    const uploadId = url.searchParams.get("uploadId") ?? "";
                    if (!isValidUploadId(uploadId)) return json(res, 400, { error: "非法 uploadId" });
                    fs.rmSync(uploadDir(projectRoot, uploadId), { recursive: true, force: true });
                    clearBpmCache(uploadId);
                    return json(res, 200, { ok: true });
                }

                if (url.pathname === "/api/audio/bpm" && req.method === "POST") {
                    const body = await readJson(req);
                    const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
                    if (!isValidUploadId(uploadId)) return json(res, 400, { error: "非法 uploadId" });
                    const result = await detectBpm(projectRoot, uploadId);
                    return json(res, 200, {
                        bpm: Number(result.bpm.toFixed(2)),
                        candidates: result.candidates.map((value) => Number(value.toFixed(2))),
                        key: result.key,
                        keyLabel: result.keyLabel,
                        keyScore: result.keyScore,
                    });
                }

                if (url.pathname === "/api/audio/separate" && req.method === "POST") {
                    const body = await readJson(req);
                    const items = parseItems(body.items);
                    if (typeof items === "string") return json(res, 400, { error: items });
                    for (const item of items) {
                        if (!readUploadMeta(projectRoot, item.uploadId)) return json(res, 400, { error: "上传文件已失效，请重新上传" });
                    }
                    const result = startBatch({ projectRoot, items });
                    if (!result.ok) return json(res, result.status, { error: result.error });
                    return json(res, 202, { jobId: result.job.jobId, job: result.job });
                }

                if (url.pathname === "/api/audio/job" && req.method === "GET") {
                    const jobId = url.searchParams.get("jobId") ?? "";
                    const job = getJob(jobId);
                    if (!job) return json(res, 404, { error: "任务不存在" });
                    return json(res, 200, job);
                }

                if (url.pathname === "/api/audio/history" && req.method === "GET") {
                    return json(res, 200, { items: listHistory(projectRoot) });
                }

                if (url.pathname === "/api/audio/history/backfill-bpm" && req.method === "POST") {
                    const updated = await backfillHistoryBpm(projectRoot);
                    return json(res, 200, { updated, items: listHistory(projectRoot) });
                }

                if (url.pathname === "/api/audio/history/open" && req.method === "POST") {
                    if (process.platform !== "win32") return json(res, 400, { error: "仅支持在 Windows 上打开目录" });
                    const body = await readJson(req);
                    const slug = typeof body.slug === "string" ? body.slug : "";
                    const variant = typeof body.variant === "string" ? body.variant : "root";
                    const dir = resolveHistoryDir(projectRoot, slug, variant);
                    if (!dir) return json(res, 404, { error: "历史成品目录不存在" });
                    try {
                        await new Promise<void>((resolve, reject) => {
                            const proc = spawn("explorer.exe", [dir], { detached: true, stdio: "ignore" });
                            proc.once("spawn", () => {
                                proc.unref();
                                resolve();
                            });
                            proc.once("error", reject);
                        });
                    } catch (err) {
                        return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
                    }
                    return json(res, 200, { ok: true });
                }

                if (url.pathname === "/api/audio/history/copy" && req.method === "POST") {
                    const body = await readJson(req);
                    const slug = typeof body.slug === "string" ? body.slug : "";
                    const variant = typeof body.variant === "string" ? body.variant : "root";
                    const name = typeof body.name === "string" ? body.name : "";
                    const found = resolveHistoryFile(projectRoot, slug, variant, name);
                    if (!found) return json(res, 404, { error: "历史成品不存在" });
                    const staged = stageClipboardFile(projectRoot, slug, name, found.abs, found.title, found.outputBpm, found.key);
                    await copyFileToClipboard(staged.dest);
                    return json(res, 200, { ok: true, name: staged.displayName });
                }

                if (url.pathname === "/api/audio/history/file" && req.method === "GET") {
                    const slug = url.searchParams.get("slug") ?? "";
                    const variant = url.searchParams.get("variant") ?? "root";
                    const name = url.searchParams.get("name") ?? "";
                    const found = resolveHistoryFile(projectRoot, slug, variant, name);
                    if (!found) return json(res, 404, { error: "历史成品不存在" });
                    return serveAudio(res, found.abs, found.contentType, req.headers.range);
                }

                if (url.pathname === "/api/audio/cancel" && req.method === "POST") {
                    return json(res, 200, { ok: cancelBatch() });
                }

                if (url.pathname === "/api/audio/file" && req.method === "GET") {
                    const jobId = url.searchParams.get("jobId") ?? "";
                    const name = url.searchParams.get("name") ?? "";
                    const found = getFileForJob(jobId, name);
                    if (!found) return json(res, 404, { error: "成品不存在" });
                    return serveAudio(res, found.abs, found.contentType, req.headers.range);
                }

                return json(res, 404, { error: "未知接口" });
            } catch (err) {
                return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
            }
        });

        server.httpServer?.once("close", () => {
            killActive();
        });
        process.once("exit", killActive);
    },
});
