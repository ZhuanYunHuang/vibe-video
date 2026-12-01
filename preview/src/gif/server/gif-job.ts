import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export type GifStyle = "breath";

export type GifHistoryItem = {
    slug: string;
    title: string;
    style: GifStyle;
    width: number;
    height: number;
    fps: number;
    frames: number;
    durationMs: number;
    createdAt: number;
    updatedAt: number;
    gifUrl: string;
    outDir: string;
};

type GifMeta = {
    title: string;
    style: GifStyle;
    width: number;
    height: number;
    fps: number;
    frames: number;
    durationMs: number;
    createdAt: number;
    updatedAt: number;
};

export type GifUploadMeta = {
    name: string;
    storedName: string;
};

export const GIF_MAX_BYTES = 30 * 1024 * 1024;
export const ALLOWED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);
export const GIF_STYLE_LABEL: Record<GifStyle, string> = { breath: "呼吸循环" };

const MAX_SIDE = 480;
const FPS = 25;
const ZOOM_AMPLITUDE = 0.05;
export const GIF_MIN_DURATION = 1;
export const GIF_MAX_DURATION = 10;
export const GIF_DEFAULT_DURATION = 3;
const UPLOAD_ID_PATTERN = /^[a-z0-9]{8,32}$/;
const SLUG_PATTERN = /^[A-Za-z0-9._-]+$/;
const FFMPEG_TIMEOUT = 120_000;

let activeChild: ReturnType<typeof spawn> | null = null;

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
};

const pngChunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([length, typeBuf, data, crc]);
};

// 把逐帧 RGB 编码成 PNG（ffmpeg 的 image2pipe 以 PNG 帧为单位从管道读取）
const encodePng = (rgb: Buffer, width: number, height: number) => {
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const stride = width * 3;
    const raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) {
        raw[y * (stride + 1)] = 0;
        rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    }
    const idat = zlib.deflateSync(raw, { level: 1 });
    return Buffer.concat([signature, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
};

const tail = (text: string, max = 400) => text.replace(/\r/g, "").trim().slice(-max);

export const createUploadId = () => randomBytes(8).toString("hex");

export const isValidUploadId = (uploadId: string) => UPLOAD_ID_PATTERN.test(uploadId);

export const gifUploadRoot = (projectRoot: string) => path.join(projectRoot, "work", "gif-upload");

export const gifUploadDir = (projectRoot: string, uploadId: string) => path.join(gifUploadRoot(projectRoot), uploadId);

export const gifRoot = (projectRoot: string) => path.join(projectRoot, "out", "gif");

const findTool = (projectRoot: string, exeName: string) => {
    const root = path.join(projectRoot, "node_modules", "@remotion");
    if (fs.existsSync(root)) {
        for (const dir of fs.readdirSync(root)) {
            if (!dir.startsWith("compositor-")) continue;
            const candidate = path.join(root, dir, exeName);
            if (fs.existsSync(candidate)) return candidate;
        }
    }
    return exeName.replace(/\.exe$/i, "");
};

const findFfmpeg = (projectRoot: string) => findTool(projectRoot, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");

const findFfprobe = (projectRoot: string) => findTool(projectRoot, process.platform === "win32" ? "ffprobe.exe" : "ffprobe");

const slugify = (name: string, fallback: string) => {
    const base = name.replace(/\.[^.]+$/, "");
    const slug = base
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^[-.]+|[-.]+$/g, "")
        .toLowerCase();
    return slug || fallback;
};

const isValidSlug = (slug: string) => SLUG_PATTERN.test(slug) && !slug.includes("..");

export const readUploadMeta = (projectRoot: string, uploadId: string): GifUploadMeta | null => {
    if (!isValidUploadId(uploadId)) return null;
    const file = path.join(gifUploadDir(projectRoot, uploadId), "meta.json");
    if (!fs.existsSync(file)) return null;
    try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        if (typeof raw.name !== "string" || typeof raw.storedName !== "string") return null;
        return { name: raw.name, storedName: raw.storedName };
    } catch {
        return null;
    }
};

const runProcess = (
    cmd: string,
    args: string[],
    cwd: string,
    timeoutMs: number,
    stdin?: Buffer,
): Promise<{ code: number | null; stdout: Buffer; stderr: string }> =>
    new Promise((resolve, reject) => {
        let proc: ReturnType<typeof spawn>;
        try {
            proc = spawn(cmd, args, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
        } catch (err) {
            reject(err);
            return;
        }
        activeChild = proc;
        const chunks: Buffer[] = [];
        let stderr = "";
        const timer = setTimeout(() => proc.kill(), timeoutMs);
        const clear = () => {
            clearTimeout(timer);
            if (activeChild === proc) activeChild = null;
        };
        proc.stdout?.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
        });
        proc.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
            if (stderr.length > 1_000_000) stderr = stderr.slice(-500_000);
        });
        proc.on("error", (err) => {
            clear();
            reject(err);
        });
        proc.on("close", (code) => {
            clear();
            resolve({ code, stdout: Buffer.concat(chunks), stderr });
        });
        if (proc.stdin) {
            proc.stdin.on("error", () => {
                // 进程提前退出时忽略管道错误，由 close 结果判断
            });
            proc.stdin.end(stdin);
        }
    });

const probeSize = async (projectRoot: string, file: string): Promise<{ width: number; height: number }> => {
    const result = await runProcess(
        findFfprobe(projectRoot),
        ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file],
        projectRoot,
        30_000,
    );
    const match = /(\d+)\s*,\s*(\d+)/.exec(result.stdout.toString("utf8"));
    const width = match ? Number(match[1]) : 0;
    const height = match ? Number(match[2]) : 0;
    if (result.code !== 0 || !width || !height) throw new Error(`读取图片尺寸失败：${tail(result.stderr) || "未知错误"}`);
    return { width, height };
};

const renderFrame = (rgba: Buffer, width: number, height: number, zoom: number) => {
    const cx = (width - 1) / 2;
    const cy = (height - 1) / 2;
    const x0 = new Int32Array(width);
    const x1 = new Int32Array(width);
    const wx = new Float32Array(width);
    for (let x = 0; x < width; x++) {
        const sx = cx + (x - cx) / zoom;
        const ix = Math.floor(sx);
        x0[x] = Math.max(0, Math.min(width - 1, ix));
        x1[x] = Math.max(0, Math.min(width - 1, ix + 1));
        wx[x] = sx - ix;
    }
    const out = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
        const sy = cy + (y - cy) / zoom;
        const iy = Math.floor(sy);
        const y0 = Math.max(0, Math.min(height - 1, iy));
        const y1 = Math.max(0, Math.min(height - 1, iy + 1));
        const wy = sy - iy;
        const row0 = y0 * width;
        const row1 = y1 * width;
        let o = y * width * 3;
        for (let x = 0; x < width; x++) {
            const ax = wx[x];
            const a0 = x0[x];
            const a1 = x1[x];
            const p00 = (row0 + a0) * 4;
            const p01 = (row0 + a1) * 4;
            const p10 = (row1 + a0) * 4;
            const p11 = (row1 + a1) * 4;
            const w00 = (1 - ax) * (1 - wy);
            const w01 = ax * (1 - wy);
            const w10 = (1 - ax) * wy;
            const w11 = ax * wy;
            const r = rgba[p00] * w00 + rgba[p01] * w01 + rgba[p10] * w10 + rgba[p11] * w11;
            const g = rgba[p00 + 1] * w00 + rgba[p01 + 1] * w01 + rgba[p10 + 1] * w10 + rgba[p11 + 1] * w11;
            const b = rgba[p00 + 2] * w00 + rgba[p01 + 2] * w01 + rgba[p10 + 2] * w10 + rgba[p11 + 2] * w11;
            const a = (rgba[p00 + 3] * w00 + rgba[p01 + 3] * w01 + rgba[p10 + 3] * w10 + rgba[p11 + 3] * w11) / 255;
            out[o] = Math.round(r * a + 255 * (1 - a));
            out[o + 1] = Math.round(g * a + 255 * (1 - a));
            out[o + 2] = Math.round(b * a + 255 * (1 - a));
            o += 3;
        }
    }
    return out;
};

const readGifMeta = (file: string): GifMeta | null => {
    try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        if (typeof raw.title !== "string" || !raw.title.trim()) return null;
        if (raw.style !== "breath") return null;
        const width = Number(raw.width);
        const height = Number(raw.height);
        const fps = Number(raw.fps);
        const frames = Number(raw.frames);
        const durationMs = Number(raw.durationMs);
        const createdAt = Number(raw.createdAt);
        const updatedAt = Number(raw.updatedAt);
        if (![width, height, fps, frames, durationMs, createdAt, updatedAt].every((value) => Number.isFinite(value) && value > 0)) {
            return null;
        }
        return {
            title: raw.title,
            style: "breath",
            width,
            height,
            fps,
            frames,
            durationMs,
            createdAt,
            updatedAt,
        };
    } catch {
        return null;
    }
};

const toHistoryItem = (projectRoot: string, slug: string, meta: GifMeta): GifHistoryItem => ({
    slug,
    title: meta.title,
    style: meta.style,
    width: meta.width,
    height: meta.height,
    fps: meta.fps,
    frames: meta.frames,
    durationMs: meta.durationMs,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    gifUrl: `/api/gif/history/file?slug=${encodeURIComponent(slug)}&name=${encodeURIComponent(`${slug}.gif`)}`,
    outDir: `out/gif/${slug}`,
});

export const listGifHistory = (projectRoot: string): GifHistoryItem[] => {
    const root = gifRoot(projectRoot);
    if (!fs.existsSync(root)) return [];
    const items: GifHistoryItem[] = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isValidSlug(entry.name)) continue;
        const slug = entry.name;
        const dir = path.join(root, slug);
        if (!fs.existsSync(path.join(dir, `${slug}.gif`))) continue;
        const meta = readGifMeta(path.join(dir, "meta.json"));
        if (!meta) continue;
        items.push(toHistoryItem(projectRoot, slug, meta));
    }
    return items.sort((a, b) => b.updatedAt - a.updatedAt);
};

export const resolveGifFile = (projectRoot: string, slug: string, name: string): { abs: string; title: string } | null => {
    if (!isValidSlug(slug) || path.basename(name) !== name || path.extname(name).toLowerCase() !== ".gif") return null;
    const dir = path.join(gifRoot(projectRoot), slug);
    const abs = path.join(dir, name);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    const meta = readGifMeta(path.join(dir, "meta.json"));
    return { abs, title: meta?.title ?? slug };
};

export const resolveGifDir = (projectRoot: string, slug: string): string | null => {
    if (!isValidSlug(slug)) return null;
    const dir = path.join(gifRoot(projectRoot), slug);
    try {
        if (!fs.statSync(dir).isDirectory()) return null;
        if (!fs.existsSync(path.join(dir, "meta.json"))) return null;
        return dir;
    } catch {
        return null;
    }
};

export const cleanupGifUploads = (projectRoot: string) => {
    const root = gifUploadRoot(projectRoot);
    if (!fs.existsSync(root)) return;
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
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

export const killActiveGifProcess = () => {
    activeChild?.kill();
    activeChild = null;
};

export const renderGif = async (
    projectRoot: string,
    uploadId: string,
    style: GifStyle,
    durationSec: number = GIF_DEFAULT_DURATION,
): Promise<GifHistoryItem> => {
    if (style !== "breath") throw new Error("不支持的动图风格");
    if (!Number.isFinite(durationSec) || durationSec < GIF_MIN_DURATION || durationSec > GIF_MAX_DURATION) {
        throw new Error(`循环时间需在 ${GIF_MIN_DURATION}–${GIF_MAX_DURATION} 秒之间`);
    }
    const frameCount = Math.max(1, Math.round(durationSec * FPS));
    const meta = readUploadMeta(projectRoot, uploadId);
    if (!meta) throw new Error("上传文件不存在，请重新上传");
    const source = path.join(gifUploadDir(projectRoot, uploadId), meta.storedName);
    if (!fs.existsSync(source)) throw new Error("上传文件已被清理，请重新上传");

    const size = await probeSize(projectRoot, source);
    const longest = Math.max(size.width, size.height);
    const ratio = longest > MAX_SIDE ? MAX_SIDE / longest : 1;
    const width = Math.max(2, Math.round((size.width * ratio) / 2) * 2);
    const height = Math.max(2, Math.round((size.height * ratio) / 2) * 2);

    const decoded = await runProcess(
        findFfmpeg(projectRoot),
        ["-hide_banner", "-loglevel", "error", "-i", source, "-vf", `scale=${width}:${height}:flags=lanczos`, "-frames:v", "1", "-f", "image2pipe", "-c:v", "rawvideo", "-pix_fmt", "rgba", "-"],
        projectRoot,
        FFMPEG_TIMEOUT,
    );
    if (decoded.code !== 0 || decoded.stdout.length < width * height * 4) {
        throw new Error(`图片解码失败：${tail(decoded.stderr) || "输出尺寸不符"}`);
    }

    const frames: Buffer[] = [];
    for (let i = 0; i < frameCount; i++) {
        const zoom = 1 + (ZOOM_AMPLITUDE * (1 - Math.cos((2 * Math.PI * i) / frameCount))) / 2;
        frames.push(encodePng(renderFrame(decoded.stdout, width, height, zoom), width, height));
    }

    const slug = slugify(meta.name, `gif-${uploadId.slice(0, 6)}`);
    const outDir = path.join(gifRoot(projectRoot), slug);
    fs.mkdirSync(outDir, { recursive: true });
    const gifPath = path.join(outDir, `${slug}.gif`);
    const encoded = await runProcess(
        findFfmpeg(projectRoot),
        ["-hide_banner", "-loglevel", "error", "-f", "image2pipe", "-c:v", "png", "-r", String(FPS), "-i", "-", "-filter_complex", "[0:v]split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse", "-loop", "0", "-y", gifPath],
        projectRoot,
        FFMPEG_TIMEOUT,
        Buffer.concat(frames),
    );
    if (encoded.code !== 0) throw new Error(`GIF 编码失败：${tail(encoded.stderr)}`);

    const metaFile = path.join(outDir, "meta.json");
    const existing = readGifMeta(metaFile);
    const now = Date.now();
    const nextMeta: GifMeta = {
        title: meta.name.replace(/\.[^.]+$/, ""),
        style,
        width,
        height,
        fps: FPS,
        frames: frameCount,
        durationMs: Math.round((frameCount / FPS) * 1000),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
    };
    fs.writeFileSync(metaFile, JSON.stringify(nextMeta));
    return toHistoryItem(projectRoot, slug, nextMeta);
};
