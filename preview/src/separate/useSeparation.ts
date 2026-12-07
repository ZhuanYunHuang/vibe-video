import { useCallback, useEffect, useRef, useState } from "react";

export type SeparateMode = "vocals" | "two-stems" | "four-stems";

export type OutputFormat = "wav" | "mp3";

export type UploadItem = {
    uploadId: string;
    name: string;
    format: string;
    sizeBytes: number;
    bpm: number | null;
    bpmCandidates: number[];
    key: string | null;
    keyScore: number | null;
    pitch: number;
    targetBpm: string;
    mode: SeparateMode;
    measuring: boolean;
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
    bpm?: number | null;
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

export type AudioJob = {
    jobId: string;
    status: "running" | "done" | "error" | "canceled";
    stageLabel: string;
    progress: number;
    items: AudioJobItem[];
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

export const MAX_FILES = 5;
const MAX_BYTES = 300 * 1024 * 1024;
const ALLOWED_EXTS = [".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg", ".ncm", ".mp4"];
const TARGET_MIN = 40;
const TARGET_MAX = 300;

const parseTargetBpm = (raw: string): number | undefined => {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const value = Number(trimmed);
    if (!Number.isFinite(value) || value < TARGET_MIN || value > TARGET_MAX) return undefined;
    return value;
};

const extOf = (name: string) => (name.match(/\.[^.]+$/)?.[0] ?? "").toLowerCase();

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

// 变调后的调性：根音移动 N 个半音，大/小调性质不变；解析失败返回 null
export const transposeKeyLabel = (keyLabel: string | null, semitones: number): string | null => {
    if (!keyLabel || !semitones) return null;
    const match = /^([A-G][#b]?)\s*(大调|小调)$/.exec(keyLabel.trim());
    if (!match) return null;
    const base = KEY_ROOT_INDEX[match[1]];
    if (base === undefined) return null;
    const root = KEY_ROOTS[(((base + semitones) % 12) + 12) % 12];
    return `${root} ${match[2]}`;
};

export const useSeparation = () => {
    const [files, setFiles] = useState<UploadItem[]>([]);
    const [uploading, setUploading] = useState(0);
    const [job, setJob] = useState<AudioJob | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [format, setFormat] = useState<OutputFormat>("wav");
    const [history, setHistory] = useState<HistoryItem[]>([]);
    const [historyLoading, setHistoryLoading] = useState(true);
    const [historyError, setHistoryError] = useState<string | null>(null);
    const [historyQuery, setHistoryQuery] = useState("");
    const [historyBpmLoading, setHistoryBpmLoading] = useState(false);
    const timer = useRef(0);
    const bpmBackfilled = useRef(false);

    const stopPolling = useCallback(() => {
        window.clearTimeout(timer.current);
        timer.current = 0;
    }, []);

    const refreshHistory = useCallback(async () => {
        setHistoryLoading(true);
        setHistoryError(null);
        try {
            const res = await fetch("/api/audio/history", { cache: "no-store" });
            const data = (await res.json()) as { items?: HistoryItem[]; error?: string };
            if (!res.ok) throw new Error(data.error ?? `历史记录加载失败 ${res.status}`);
            const items = Array.isArray(data.items) ? data.items : [];
            setHistory(items);
            if (!bpmBackfilled.current && items.some((item) => !item.bpm)) {
                bpmBackfilled.current = true;
                setHistoryBpmLoading(true);
                try {
                    const fillRes = await fetch("/api/audio/history/backfill-bpm", { method: "POST" });
                    const fillData = (await fillRes.json()) as { items?: HistoryItem[]; error?: string };
                    if (fillRes.ok && Array.isArray(fillData.items)) setHistory(fillData.items);
                } finally {
                    setHistoryBpmLoading(false);
                }
            }
        } catch (err) {
            setHistoryError(err instanceof Error ? err.message : String(err));
        } finally {
            setHistoryLoading(false);
        }
    }, []);

    const poll = useCallback((jobId: string) => {
        stopPolling();
        const tick = async () => {
            try {
                const res = await fetch(`/api/audio/job?jobId=${encodeURIComponent(jobId)}`, { cache: "no-store" });
                const data = (await res.json()) as AudioJob & { error?: string };
                if (!res.ok) throw new Error(data.error ?? `查询任务失败 ${res.status}`);
                setJob(data);
                if (data.status === "running") {
                    timer.current = window.setTimeout(tick, 900);
                }
            } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
            }
        };
        void tick();
    }, [stopPolling]);

    const addFiles = useCallback(
        async (incoming: File[]) => {
            setError(null);
            if (files.length >= MAX_FILES) {
                setError(`最多只能上传 ${MAX_FILES} 个文件`);
                return;
            }
            const accepted: File[] = [];
            const rejected: string[] = [];
            for (const file of incoming) {
                if (files.length + accepted.length >= MAX_FILES) {
                    rejected.push(`${file.name}（超过 ${MAX_FILES} 个）`);
                    continue;
                }
                if (!ALLOWED_EXTS.includes(extOf(file.name))) {
                    rejected.push(`${file.name}（格式不支持）`);
                    continue;
                }
                if (file.size > MAX_BYTES) {
                    rejected.push(`${file.name}（超过 300MB）`);
                    continue;
                }
                accepted.push(file);
            }
            if (rejected.length) setError(rejected.join("；"));
            if (!accepted.length) return;

            setUploading((prev) => prev + accepted.length);
            for (const file of accepted) {
                try {
                    const res = await fetch(`/api/audio/upload?name=${encodeURIComponent(file.name)}`, {
                        method: "POST",
                        headers: { "Content-Type": "application/octet-stream" },
                        body: file,
                    });
                    const data = (await res.json()) as { uploadId?: string; name?: string; format?: string; sizeBytes?: number; error?: string };
                    if (!res.ok || !data.uploadId) throw new Error(data.error ?? `上传失败 ${res.status}`);
                    const item: UploadItem = {
                        uploadId: data.uploadId,
                        name: data.name ?? file.name,
                        format: data.format ?? "audio",
                        sizeBytes: data.sizeBytes ?? file.size,
                        bpm: null,
                        bpmCandidates: [],
                        key: null,
                        keyScore: null,
                        pitch: 0,
                        targetBpm: "",
                        mode: "two-stems",
                        measuring: false,
                    };
                    setFiles((prev) => (prev.length >= MAX_FILES ? prev : [...prev, item]));
                } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                } finally {
                    setUploading((prev) => Math.max(0, prev - 1));
                }
            }
        },
        [files],
    );

    const removeFile = useCallback(
        async (uploadId: string) => {
            if (job?.status === "running") return;
            setFiles((prev) => prev.filter((file) => file.uploadId !== uploadId));
            try {
                await fetch(`/api/audio/upload?uploadId=${encodeURIComponent(uploadId)}`, { method: "DELETE" });
            } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
            }
        },
        [job],
    );

    const measureBpm = useCallback(async (uploadId: string) => {
        setError(null);
        setFiles((prev) => prev.map((file) => (file.uploadId === uploadId ? { ...file, measuring: true } : file)));
        try {
            const res = await fetch("/api/audio/bpm", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ uploadId }),
            });
            const data = (await res.json()) as {
                bpm?: number;
                candidates?: number[];
                key?: string;
                keyLabel?: string;
                keyScore?: number;
                error?: string;
            };
            if (!res.ok || typeof data.bpm !== "number") throw new Error(data.error ?? `BPM 测量失败 ${res.status}`);
            const candidates = Array.isArray(data.candidates) ? data.candidates : [];
            const key = data.keyLabel ?? data.key ?? null;
            const keyScore = typeof data.keyScore === "number" ? data.keyScore : null;
            setFiles((prev) =>
                prev.map((file) =>
                    file.uploadId === uploadId
                        ? { ...file, bpm: data.bpm ?? null, bpmCandidates: candidates, key, keyScore }
                        : file,
                ),
            );
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setFiles((prev) => prev.map((file) => (file.uploadId === uploadId ? { ...file, measuring: false } : file)));
        }
    }, []);

    const setMode = useCallback((uploadId: string, mode: SeparateMode) => {
        setFiles((prev) => prev.map((file) => (file.uploadId === uploadId ? { ...file, mode } : file)));
    }, []);

    const setTargetBpm = useCallback((uploadId: string, value: string) => {
        setFiles((prev) => prev.map((file) => (file.uploadId === uploadId ? { ...file, targetBpm: value } : file)));
    }, []);

    // 手动校正原曲 BPM（半速/倍速误判时可直接改）
    const setBpm = useCallback((uploadId: string, value: string) => {
        setFiles((prev) =>
            prev.map((file) => {
                if (file.uploadId !== uploadId) return file;
                const trimmed = value.trim();
                if (!trimmed) return { ...file, bpm: null };
                const parsed = Number(trimmed);
                return Number.isFinite(parsed) ? { ...file, bpm: parsed } : file;
            }),
        );
    }, []);

    // 变调半音数，0 表示不变调
    const setPitch = useCallback((uploadId: string, value: string) => {
        setFiles((prev) =>
            prev.map((file) => {
                if (file.uploadId !== uploadId) return file;
                const trimmed = value.trim();
                if (!trimmed) return { ...file, pitch: 0 };
                const parsed = Number(trimmed);
                return Number.isFinite(parsed) ? { ...file, pitch: Math.round(parsed) } : file;
            }),
        );
    }, []);

    const start = useCallback(async () => {
        setError(null);
        if (!files.length) {
            setError("请先上传歌曲");
            return;
        }
        for (const file of files) {
            if (file.bpm !== null && (file.bpm < TARGET_MIN || file.bpm > TARGET_MAX)) {
                setError("原曲 BPM 需在 40–300 之间");
                return;
            }
            if (file.targetBpm.trim() && parseTargetBpm(file.targetBpm) === undefined) {
                setError("目标 BPM 需在 40–300 之间");
                return;
            }
            if (!Number.isInteger(file.pitch) || file.pitch < -12 || file.pitch > 12) {
                setError("变调需为 -12 ~ +12 的整数半音");
                return;
            }
        }
        try {
            const res = await fetch("/api/audio/separate", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    items: files.map((file) => ({
                        uploadId: file.uploadId,
                        mode: file.mode,
                        format,
                        targetBpm: parseTargetBpm(file.targetBpm),
                        sourceBpm: file.bpm ?? undefined,
                        sourceKey: file.key ?? undefined,
                        pitch: file.pitch || undefined,
                    })),
                }),
            });
            const data = (await res.json()) as { jobId?: string; job?: AudioJob; error?: string };
            if (!res.ok || !data.jobId) throw new Error(data.error ?? `任务创建失败 ${res.status}`);
            if (data.job) setJob(data.job);
            poll(data.jobId);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    }, [files, poll, format]);

    const cancel = useCallback(async () => {
        try {
            await fetch("/api/audio/cancel", { method: "POST" });
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    }, []);

    useEffect(() => stopPolling, [stopPolling]);

    useEffect(() => {
        void refreshHistory();
    }, [refreshHistory]);

    const jobStatus = job?.status ?? null;
    useEffect(() => {
        if (jobStatus && jobStatus !== "running") void refreshHistory();
    }, [jobStatus, refreshHistory]);

    return {
        files,
        uploading,
        job,
        error,
        history,
        historyLoading,
        historyError,
        historyBpmLoading,
        historyQuery,
        setHistoryQuery,
        refreshHistory,
        addFiles,
        removeFile,
        measureBpm,
        setMode,
        setBpm,
        setPitch,
        setTargetBpm,
        format,
        setFormat,
        start,
        cancel,
    };
};
