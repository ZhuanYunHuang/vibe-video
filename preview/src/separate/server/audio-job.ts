import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type SeparateMode = "vocals" | "two-stems" | "four-stems";

export type OutputFormat = "wav" | "mp3";

export type SeparateItemInput = {
    uploadId: string;
    mode: SeparateMode;
    format?: OutputFormat;
    targetBpm?: number;
    sourceBpm?: number;
    sourceKey?: string;
    pitch?: number;
};

export type AudioOutput = {
    stem: string;
    label: string;
    wav: string;
    mp3: string;
    wavUrl: string;
    mp3Url: string;
};

export type AudioJobItem = {
    uploadId: string;
    name: string;
    slug: string;
    mode: SeparateMode;
    format: OutputFormat;
    targetBpm?: number;
    sourceBpm?: number;
    bpm: number | null;
    outputBpm?: number;
    key?: string;
    outputKey?: string;
    pitch?: number;
    status: "pending" | "preparing" | "separating" | "encoding" | "done" | "error" | "canceled";
    stageLabel: string;
    progress: number;
    error: string | null;
    outDir: string | null;
    outputs: AudioOutput[];
};

export type AudioJobSnapshot = {
    jobId: string;
    status: "running" | "done" | "error" | "canceled";
    stageLabel: string;
    progress: number;
    items: AudioJobItem[];
};

export type UploadMeta = {
    name: string;
    storedName: string;
};

export type BpmResult = {
    bpm: number;
    candidates: number[];
    key?: string;
    keyLabel?: string;
    keyScore?: number;
};

export type HistoryOutput = {
    stem: string;
    label: string;
    wavUrl: string;
    mp3Url: string;
};

export type HistoryItem = {
    slug: string;
    variant: string;
    title: string;
    mode: SeparateMode;
    updatedAt: number;
    bpm?: number;
    targetBpm?: number;
    outputBpm?: number;
    key?: string;
    sourceKey?: string;
    pitch?: number;
    outDir: string;
    outputs: HistoryOutput[];
};

type StemDef = { file: string; stem: string; label: string };

type AudioJobInternal = AudioJobSnapshot & {
    projectRoot: string;
    canceled: boolean;
};

const MAX_ITEMS = 5;
const BPM_TIMEOUT = 180_000;
const FFMPEG_TIMEOUT = 10 * 60_000;
const uploadIdPattern = /^[a-z0-9]{8,32}$/;

let active: AudioJobInternal | null = null;
let child: ChildProcess | null = null;
const finished = new Map<string, AudioJobInternal>();
const bpmCache = new Map<string, BpmResult>();

export const createUploadId = () => randomBytes(8).toString("hex");

export const uploadRoot = (projectRoot: string) => path.join(projectRoot, "work", "upload");

export const uploadDir = (projectRoot: string, uploadId: string) => path.join(uploadRoot(projectRoot), uploadId);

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

export const clearBpmCache = (uploadId: string) => {
    bpmCache.delete(uploadId);
};

const tail = (text: string, max = 400) => text.replace(/\r/g, "").trim().slice(-max);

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

const findFfmpeg = (projectRoot: string) => {
    const root = path.join(projectRoot, "node_modules", "@remotion");
    const exeName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
    if (fs.existsSync(root)) {
        for (const dir of fs.readdirSync(root)) {
            if (!dir.startsWith("compositor-")) continue;
            const candidate = path.join(root, dir, exeName);
            if (fs.existsSync(candidate)) return candidate;
        }
    }
    return "ffmpeg";
};

const findDemucs = () => {
    const fromEnv = process.env.DEMUCS_PATH;
    if (fromEnv) return fromEnv;
    if (process.platform === "win32") {
        const local = path.join(process.env.USERPROFILE ?? "C:\\Users\\Administrator", ".local", "bin", "demucs.exe");
        if (fs.existsSync(local)) return local;
    }
    return "demucs";
};

// 变调脚本跑在 Demucs 同一个 Python 环境里（parselmouth 已装在那里）
const findPython = () => {
    const fromEnv = process.env.DEMUCS_PYTHON;
    if (fromEnv) return fromEnv;
    if (process.platform === "win32") {
        const appData = process.env.APPDATA;
        if (appData) {
            const uvTool = path.join(appData, "uv", "tools", "demucs", "Scripts", "python.exe");
            if (fs.existsSync(uvTool)) return uvTool;
        }
        const sibling = path.join(path.dirname(findDemucs()), "python.exe");
        if (fs.existsSync(sibling)) return sibling;
    }
    return process.platform === "win32" ? "python" : "python3";
};

// 专业时间拉伸（变速不变调），优先于 ffmpeg atempo
const findRubberband = (projectRoot: string) => {
    const fromEnv = process.env.RUBBERBAND_PATH;
    if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
    const exeName = process.platform === "win32" ? "rubberband.exe" : "rubberband";
    const local = path.join(projectRoot, "tools", "rubberband", exeName);
    if (fs.existsSync(local)) return local;
    return "";
};

const killProcessTree = (proc: ChildProcess | null) => {
    const pid = proc?.pid;
    if (!pid) return;
    if (process.platform === "win32") {
        spawn(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
        });
    } else {
        proc?.kill("SIGKILL");
    }
};

const runProcess = (
    cmd: string,
    args: string[],
    cwd: string,
    timeoutMs: number,
    onStderr?: (chunk: string) => void,
): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((resolve, reject) => {
        let proc: ChildProcess;
        try {
            proc = spawn(cmd, args, {
                cwd,
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"],
                // Demucs（Python）默认用 GBK 控制台编码，打印中文/韩文等路径会直接报错，强制 UTF-8
                env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
            });
        } catch (err) {
            reject(err);
            return;
        }
        child = proc;
        let stdout = "";
        let stderr = "";
        const timer = timeoutMs > 0 ? setTimeout(() => proc.kill(), timeoutMs) : null;
        const clear = () => {
            if (timer) clearTimeout(timer);
            if (child === proc) child = null;
        };
        proc.stdout?.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
            if (stdout.length > 2_000_000) stdout = stdout.slice(-1_000_000);
        });
        proc.stderr?.on("data", (chunk: Buffer) => {
            const text = chunk.toString("utf8");
            stderr += text;
            if (stderr.length > 2_000_000) stderr = stderr.slice(-1_000_000);
            onStderr?.(text);
        });
        proc.on("error", (err) => {
            clear();
            reject(err);
        });
        proc.on("close", (code) => {
            clear();
            resolve({ code, stdout, stderr });
        });
    });

// 用完整文件名生成 slug：保留中文歌名，保证「同一首歌」才落到同一目录/同一分组，
// 避免只保留 ASCII 时把同歌手的多首歌都归到歌手名（如 d-shine、keyng）。
const slugify = (name: string) => {
    const base = name.replace(/\.[^.]+$/, "");
    const normalized = base
        .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "-")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^[-.]+|[-.]+$/g, "")
        .toLowerCase();
    const hash = createHash("sha1").update(base).digest("hex").slice(0, 8);
    if (!normalized) return `song-${hash}`;
    if (normalized.length > 80) return `${normalized.slice(0, 71)}-${hash}`;
    return normalized;
};

const isValidSlug = (slug: string) =>
    slug.length > 0 &&
    slug.length <= 200 &&
    !slug.includes("..") &&
    path.basename(slug) === slug &&
    !/[<>:"/\\|?*\u0000-\u001f]/.test(slug) &&
    !/[. ]$/.test(slug);

const atempoChain = (ratio: number) => {
    const parts: string[] = [];
    let rest = ratio;
    while (rest > 2) {
        parts.push("atempo=2");
        rest /= 2;
    }
    while (rest < 0.5) {
        parts.push("atempo=0.5");
        rest /= 0.5;
    }
    parts.push(`atempo=${rest.toFixed(5)}`);
    return parts.join(",");
};

const stemsOf = (mode: SeparateMode): StemDef[] => {
    if (mode === "vocals") return [{ file: "vocals.wav", stem: "vocals", label: "人声" }];
    if (mode === "two-stems") {
        return [
            { file: "vocals.wav", stem: "vocals", label: "人声" },
            { file: "no_vocals.wav", stem: "instrumental", label: "伴奏" },
        ];
    }
    return [
        { file: "vocals.wav", stem: "vocals", label: "人声" },
        { file: "drums.wav", stem: "drums", label: "鼓" },
        { file: "bass.wav", stem: "bass", label: "贝斯" },
        { file: "other.wav", stem: "other", label: "其他" },
    ];
};

const relative = (projectRoot: string, abs: string) => path.relative(projectRoot, abs).replace(/\\/g, "/");

const fileUrl = (jobId: string, name: string) => `/api/audio/file?jobId=${encodeURIComponent(jobId)}&name=${encodeURIComponent(name)}`;

const historyRoot = (projectRoot: string) => path.join(projectRoot, "out", "separate");

const historyFileUrl = (slug: string, variant: string, name: string) =>
    `/api/audio/history/file?slug=${encodeURIComponent(slug)}&variant=${encodeURIComponent(variant)}&name=${encodeURIComponent(name)}`;

const bpmVariantKey = (bpm?: number | null) =>
    bpm && Number.isFinite(bpm) && bpm > 0 ? `bpm-${Number(bpm.toFixed(2))}` : "bpm-unknown";

const pitchVariantSuffix = (pitch: number) => (pitch > 0 ? `-p${pitch}` : pitch < 0 ? `-m${-pitch}` : "");

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// 文件名里的调式后缀：C 大调 -> -C大调
const keyFileSuffix = (key?: string) => (key ? `-${key.replace(/\s+/g, "")}` : "");

const KEY_ROOTS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const KEY_ROOT_INDEX: Record<string, number> = {
    C: 0,
    "C#": 1,
    Db: 1,
    D: 2,
    "D#": 3,
    Eb: 3,
    E: 4,
    F: 5,
    "F#": 6,
    Gb: 6,
    G: 7,
    "G#": 8,
    Ab: 8,
    A: 9,
    "A#": 10,
    Bb: 10,
    B: 11,
};

// 变调后的调性：根音移动 N 个半音，大小调性质不变
const transposeKeyLabel = (keyLabel: string | undefined, semitones: number): string | undefined => {
    if (!keyLabel || !semitones) return keyLabel;
    const match = /^([A-G][#b]?)\s*(大调|小调)$/.exec(keyLabel.trim());
    if (!match) return keyLabel;
    const base = KEY_ROOT_INDEX[match[1]];
    if (base === undefined) return keyLabel;
    const root = KEY_ROOTS[(((base + semitones) % 12) + 12) % 12];
    return `${root} ${match[2]}`;
};

const variantPattern = /^bpm-[A-Za-z0-9._-]+$/;

const resolveVariantDir = (projectRoot: string, slug: string, variant: string): string | null => {
    if (!isValidSlug(slug)) return null;
    const songDir = path.join(historyRoot(projectRoot), slug);
    if (variant === "root") return songDir;
    if (!variantPattern.test(variant) || path.basename(variant) !== variant) return null;
    return path.join(songDir, variant);
};

const HISTORY_STEMS = [
    { stem: "vocals", label: "人声" },
    { stem: "instrumental", label: "伴奏" },
    { stem: "drums", label: "鼓" },
    { stem: "bass", label: "贝斯" },
    { stem: "other", label: "其他" },
];

type HistoryMeta = {
    title: string;
    mode: SeparateMode;
    createdAt: number;
    updatedAt?: number;
    bpm?: number;
    targetBpm?: number;
    outputBpm?: number;
    key?: string;
    sourceKey?: string;
    pitch?: number;
};

const readHistoryMeta = (file: string): HistoryMeta | null => {
    try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        if (typeof raw.title !== "string" || !raw.title.trim()) return null;
        if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) return null;
        if (raw.mode !== "vocals" && raw.mode !== "two-stems" && raw.mode !== "four-stems") return null;
        const bpm = typeof raw.bpm === "number" && Number.isFinite(raw.bpm) && raw.bpm > 0 ? raw.bpm : undefined;
        const targetBpm = typeof raw.targetBpm === "number" && Number.isFinite(raw.targetBpm) && raw.targetBpm > 0 ? raw.targetBpm : undefined;
        const outputBpm =
            typeof raw.outputBpm === "number" && Number.isFinite(raw.outputBpm) && raw.outputBpm > 0
                ? raw.outputBpm
                : targetBpm ?? bpm;
        const updatedAt =
            typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : raw.createdAt;
        const key = typeof raw.key === "string" && raw.key.trim() ? raw.key.trim() : undefined;
        const sourceKey = typeof raw.sourceKey === "string" && raw.sourceKey.trim() ? raw.sourceKey.trim() : undefined;
        const pitchValue = typeof raw.pitch === "number" && Number.isFinite(raw.pitch) ? Math.round(raw.pitch) : 0;
        const pitch = pitchValue !== 0 ? pitchValue : undefined;
        return { title: raw.title, mode: raw.mode, createdAt: raw.createdAt, updatedAt, bpm, targetBpm, outputBpm, key, sourceKey, pitch };
    } catch {
        return null;
    }
};

const deriveMode = (stems: string[]): SeparateMode => {
    if (stems.includes("instrumental")) return "two-stems";
    if (["drums", "bass", "other"].filter((stem) => stems.includes(stem)).length >= 2) return "four-stems";
    return "vocals";
};

export const listHistory = (projectRoot: string): HistoryItem[] => {
    const root = historyRoot(projectRoot);
    if (!fs.existsSync(root)) return [];
    const items: HistoryItem[] = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const slug = entry.name;
        if (!isValidSlug(slug)) continue;
        const songDir = path.join(root, slug);
        const dirs: { variant: string; dir: string }[] = [];
        if (fs.existsSync(path.join(songDir, "meta.json"))) dirs.push({ variant: "root", dir: songDir });
        for (const child of fs.readdirSync(songDir, { withFileTypes: true })) {
            if (child.isDirectory() && variantPattern.test(child.name) && !child.name.includes("..")) {
                dirs.push({ variant: child.name, dir: path.join(songDir, child.name) });
            }
        }
        for (const { variant, dir } of dirs) {
            const meta = readHistoryMeta(path.join(dir, "meta.json"));
            if (!meta) continue;
            const names = fs.readdirSync(dir);
            const outputs = HISTORY_STEMS.flatMap(({ stem, label }) => {
                const pick = (ext: string) => {
                    const prefix = `${slug}-${stem}`;
                    return names.find(
                        (name) =>
                            name.startsWith(prefix) &&
                            name.toLowerCase().endsWith(ext) &&
                            (name.length === prefix.length + ext.length || name[prefix.length] === "-"),
                    );
                };
                const wavName = pick(".wav");
                const mp3Name = pick(".mp3");
                if (!wavName && !mp3Name) return [];
                return [
                    {
                        stem,
                        label,
                        wavUrl: wavName ? historyFileUrl(slug, variant, wavName) : "",
                        mp3Url: mp3Name ? historyFileUrl(slug, variant, mp3Name) : "",
                    },
                ];
            });
            if (!outputs.length) continue;
            items.push({
                slug,
                variant,
                title: meta.title,
                mode: deriveMode(outputs.map((out) => out.stem)),
                updatedAt: meta.updatedAt ?? meta.createdAt,
                bpm: meta.bpm,
                targetBpm: meta.targetBpm,
                outputBpm: meta.outputBpm,
                key: meta.key,
                sourceKey: meta.sourceKey,
                pitch: meta.pitch,
                outDir: relative(projectRoot, dir),
                outputs,
            });
        }
    }
    return items.sort((a, b) => b.updatedAt - a.updatedAt);
};

export const resolveHistoryFile = (
    projectRoot: string,
    slug: string,
    variant: string,
    name: string,
): { abs: string; contentType: string; title: string; outputBpm?: number; key?: string } | null => {
    if (path.basename(name) !== name || !name.startsWith(`${slug}-`)) return null;
    const ext = path.extname(name).toLowerCase();
    if (ext !== ".wav" && ext !== ".mp3") return null;
    const dir = resolveVariantDir(projectRoot, slug, variant);
    if (!dir) return null;
    const abs = path.join(dir, name);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    const meta = readHistoryMeta(path.join(dir, "meta.json"));
    return {
        abs,
        contentType: ext === ".mp3" ? "audio/mpeg" : "audio/wav",
        title: meta?.title.trim() || slug,
        outputBpm: meta?.outputBpm,
        key: meta?.key,
    };
};

export const resolveHistoryDir = (projectRoot: string, slug: string, variant: string): string | null => {
    const abs = resolveVariantDir(projectRoot, slug, variant);
    if (!abs) return null;
    try {
        if (!fs.statSync(abs).isDirectory()) return null;
        if (!fs.existsSync(path.join(abs, "meta.json"))) return null;
        return abs;
    } catch {
        return null;
    }
};

const analyzeBpmFile = async (projectRoot: string, file: string): Promise<BpmResult> => {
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

const historyBpmSource = (dir: string, slug: string): string | null => {
    for (const stem of ["instrumental", "drums", "vocals", "bass", "other"]) {
        for (const ext of [".wav", ".mp3"]) {
            const file = path.join(dir, `${slug}-${stem}${ext}`);
            if (fs.existsSync(file)) return file;
        }
    }
    return null;
};

export const backfillHistoryBpm = async (projectRoot: string): Promise<number> => {
    const root = historyRoot(projectRoot);
    if (!fs.existsSync(root)) return 0;
    let updated = 0;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const slug = entry.name;
        if (!isValidSlug(slug)) continue;
        const songDir = path.join(root, slug);
        const dirs: string[] = [];
        if (fs.existsSync(path.join(songDir, "meta.json"))) dirs.push(songDir);
        for (const child of fs.readdirSync(songDir, { withFileTypes: true })) {
            if (child.isDirectory() && variantPattern.test(child.name) && !child.name.includes("..")) {
                dirs.push(path.join(songDir, child.name));
            }
        }
        for (const dir of dirs) {
            const metaFile = path.join(dir, "meta.json");
            const meta = readHistoryMeta(metaFile);
            if (!meta || meta.bpm) continue;
            const audio = historyBpmSource(dir, slug);
            if (!audio) continue;
            try {
                const bpm = (await analyzeBpmFile(projectRoot, audio)).bpm;
                const raw = JSON.parse(fs.readFileSync(metaFile, "utf8")) as Record<string, unknown>;
                raw.bpm = bpm;
                if (typeof raw.outputBpm !== "number") raw.outputBpm = meta.targetBpm ?? bpm;
                fs.writeFileSync(metaFile, JSON.stringify(raw));
                updated++;
            } catch {
                // 单条失败不影响其他历史记录
            }
        }
    }
    return updated;
};

const runItem = async (job: AudioJobInternal, item: AudioJobItem) => {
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
                        ["-q", "-3", "-T", String(ratio), demucsInput, tempoWav],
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
    item.stageLabel = "分离中";
    item.progress = 15;
    const demucsOut = path.join(jobDir, "demucs");
    fs.mkdirSync(demucsOut, { recursive: true });
    const args = ["-n", "htdemucs", "--shifts", "1", "--overlap", "0.25", "-o", demucsOut];
    if (item.mode === "vocals" || item.mode === "two-stems") args.unshift("--two-stems=vocals");
    args.push(demucsInput);
    const separated = await runProcess(findDemucs(), args, job.projectRoot, 0, (chunk) => {
        const matches = chunk.match(/(\d{1,3})%/g);
        if (!matches) return;
        const last = Number(matches[matches.length - 1].replace("%", ""));
        if (Number.isFinite(last)) item.progress = Math.max(item.progress, 15 + Math.min(70, last * 0.7));
    });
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
    killProcessTree(child);
    return true;
};

export const killActive = () => {
    if (active?.status === "running") {
        active.canceled = true;
        killProcessTree(child);
    }
};

export const cleanupWork = (projectRoot: string) => {
    fs.rmSync(path.join(projectRoot, "work", "jobs"), { recursive: true, force: true });
    const root = uploadRoot(projectRoot);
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
