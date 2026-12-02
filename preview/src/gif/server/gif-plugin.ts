import { spawn } from "node:child_process";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { Plugin } from "vite";
import {
    ALLOWED_IMAGE_EXTS,
    GIF_DEFAULT_DURATION,
    GIF_DEFAULT_SIZE,
    GIF_MAX_BYTES,
    GIF_MAX_DURATION,
    GIF_MAX_SIZE,
    GIF_MIN_DURATION,
    GIF_MIN_SIZE,
    GIF_STYLE_LABEL,
    cleanupGifUploads,
    createUploadId,
    gifUploadDir,
    isValidUploadId,
    killActiveGifProcess,
    listGifHistory,
    readUploadMeta,
    renderGif,
    resolveGifDir,
    resolveGifFile,
    type GifStyle,
    type WatermarkRect,
} from "./gif-job";

const MAX_BODY = 64 * 1024;
const MAX_STYLE_CHARS = 32;

let generating = false;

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
    return base || "image";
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
            if (size > GIF_MAX_BYTES) {
                fail(new Error("图片超过 30MB 上限"));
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

const sanitizeDisplayName = (value: string) =>
    Array.from(
        value
            .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .replace(/[. ]+$/g, ""),
    )
        .slice(0, 160)
        .join("");

const stageClipboardFile = (projectRoot: string, title: string, source: string) => {
    const safeTitle = sanitizeDisplayName(title) || "动图";
    const displayName = `${safeTitle}（${GIF_STYLE_LABEL.breath}）.gif`;
    const dir = path.join(projectRoot, "work", "gif-clipboard");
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

const serveImage = (res: ServerResponse, file: string, contentType: string) => {
    const stat = fs.statSync(file);
    res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": stat.size,
        "Cache-Control": "no-store",
    });
    fs.createReadStream(file).pipe(res);
};

// 校验前端框选的水印区域（归一化坐标 0–1）
const parseWatermark = (raw: unknown): WatermarkRect | string => {
    if (!raw || typeof raw !== "object") return "请先在预览图上框选水印区域";
    const record = raw as Record<string, unknown>;
    const x = Number(record.x);
    const y = Number(record.y);
    const w = Number(record.w);
    const h = Number(record.h);
    if (![x, y, w, h].every((value) => Number.isFinite(value))) return "水印区域参数无效";
    if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1.0001 || y + h > 1.0001) return "水印区域超出图片范围";
    if (w < 0.002 || h < 0.002) return "水印区域太小，请重新框选";
    return { x, y, w, h };
};

// 图片生成动图接口：上传、生成、历史、下载、复制、打开目录
export const gifPlugin = ({ projectRoot }: { projectRoot: string }): Plugin => ({
    name: "vibe-preview-gif",
    apply: "serve",
    configureServer(server) {
        cleanupGifUploads(projectRoot);

        server.middlewares.use(async (req, res, next) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (!url.pathname.startsWith("/api/gif")) return next();

            try {
                if (url.pathname === "/api/gif/upload" && req.method === "POST") {
                    const name = sanitizeName(url.searchParams.get("name") ?? "");
                    const ext = path.extname(name).toLowerCase();
                    if (!ALLOWED_IMAGE_EXTS.has(ext)) {
                        return json(res, 400, { error: "不支持的图片格式，请上传 png / jpg / webp / bmp" });
                    }
                    const declared = Number(req.headers["content-length"] ?? 0);
                    if (declared > GIF_MAX_BYTES) return json(res, 413, { error: "图片超过 30MB 上限" });

                    const uploadId = createUploadId();
                    const dir = gifUploadDir(projectRoot, uploadId);
                    fs.mkdirSync(dir, { recursive: true });
                    const target = path.join(dir, name);

                    let size = 0;
                    try {
                        size = await saveUpload(req, target);
                    } catch (err) {
                        fs.rmSync(dir, { recursive: true, force: true });
                        return json(res, err instanceof Error && err.message.includes("30MB") ? 413 : 500, {
                            error: err instanceof Error ? err.message : String(err),
                        });
                    }

                    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ name, storedName: name }));
                    return json(res, 200, { uploadId, name, sizeBytes: size });
                }

                if (url.pathname === "/api/gif/upload" && req.method === "DELETE") {
                    const uploadId = url.searchParams.get("uploadId") ?? "";
                    if (!isValidUploadId(uploadId)) return json(res, 400, { error: "非法 uploadId" });
                    fs.rmSync(gifUploadDir(projectRoot, uploadId), { recursive: true, force: true });
                    return json(res, 200, { ok: true });
                }

                if (url.pathname === "/api/gif/generate" && req.method === "POST") {
                    const body = await readJson(req);
                    const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
                    const style = typeof body.style === "string" ? body.style : "";
                    if (!isValidUploadId(uploadId)) return json(res, 400, { error: "非法 uploadId" });
                    if (!style || style.length > MAX_STYLE_CHARS || !(style in GIF_STYLE_LABEL)) {
                        return json(res, 400, { error: "不支持的动图风格" });
                    }
                    let duration = GIF_DEFAULT_DURATION;
                    if (body.duration !== undefined && body.duration !== null) {
                        const value = Number(body.duration);
                        if (!Number.isFinite(value) || value < GIF_MIN_DURATION || value > GIF_MAX_DURATION) {
                            return json(res, 400, { error: `循环时间需在 ${GIF_MIN_DURATION}–${GIF_MAX_DURATION} 秒之间` });
                        }
                        duration = value;
                    }
                    let size = GIF_DEFAULT_SIZE;
                    if (body.size !== undefined && body.size !== null) {
                        const value = Number(body.size);
                        if (!Number.isFinite(value) || value < GIF_MIN_SIZE || value > GIF_MAX_SIZE) {
                            return json(res, 400, { error: `分辨率需在 ${GIF_MIN_SIZE}–${GIF_MAX_SIZE} 之间` });
                        }
                        size = value;
                    }
                    let watermark: WatermarkRect | null = null;
                    if (body.removeWatermark === true) {
                        const parsedWatermark = parseWatermark(body.watermark);
                        if (typeof parsedWatermark === "string") return json(res, 400, { error: parsedWatermark });
                        watermark = parsedWatermark;
                    }
                    if (!readUploadMeta(projectRoot, uploadId)) return json(res, 400, { error: "上传文件已失效，请重新上传" });
                    if (generating) return json(res, 409, { error: "正在生成，请稍候" });
                    generating = true;
                    try {
                        const item = await renderGif(projectRoot, uploadId, style as GifStyle, duration, size, watermark);
                        return json(res, 200, { item });
                    } finally {
                        generating = false;
                    }
                }

                if (url.pathname === "/api/gif/history" && req.method === "GET") {
                    return json(res, 200, { items: listGifHistory(projectRoot) });
                }

                if (url.pathname === "/api/gif/history/file" && req.method === "GET") {
                    const slug = url.searchParams.get("slug") ?? "";
                    const name = url.searchParams.get("name") ?? "";
                    const found = resolveGifFile(projectRoot, slug, name);
                    if (!found) return json(res, 404, { error: "动图不存在" });
                    return serveImage(res, found.abs, found.contentType);
                }

                if (url.pathname === "/api/gif/history/open" && req.method === "POST") {
                    if (process.platform !== "win32") return json(res, 400, { error: "仅支持在 Windows 上打开目录" });
                    const body = await readJson(req);
                    const slug = typeof body.slug === "string" ? body.slug : "";
                    const dir = resolveGifDir(projectRoot, slug);
                    if (!dir) return json(res, 404, { error: "动图目录不存在" });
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

                if (url.pathname === "/api/gif/history/copy" && req.method === "POST") {
                    const body = await readJson(req);
                    const slug = typeof body.slug === "string" ? body.slug : "";
                    const found = resolveGifFile(projectRoot, slug, `${slug}.gif`);
                    if (!found) return json(res, 404, { error: "动图不存在" });
                    const staged = stageClipboardFile(projectRoot, found.title, found.abs);
                    await copyFileToClipboard(staged.dest);
                    return json(res, 200, { ok: true, name: staged.displayName });
                }

                return json(res, 404, { error: "未知接口" });
            } catch (err) {
                return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
            }
        });

        server.httpServer?.once("close", () => {
            killActiveGifProcess();
        });
        process.once("exit", killActiveGifProcess);
    },
});
