import { useCallback, useEffect, useRef, useState } from "react";

export type GifStyle = "breath";

export type GifUpload = {
    uploadId: string;
    name: string;
    sizeBytes: number;
    previewUrl: string;
};

export type WatermarkRect = {
    x: number;
    y: number;
    w: number;
    h: number;
};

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
    stillUrl?: string;
    outDir: string;
};

export const STYLE_OPTIONS: { value: GifStyle; label: string }[] = [{ value: "breath", label: "呼吸循环" }];

export const GIF_MAX_BYTES = 30 * 1024 * 1024;
export const GIF_MIN_DURATION = 1;
export const GIF_MAX_DURATION = 10;
export const GIF_DEFAULT_DURATION = 5;
export const GIF_DEFAULT_SIZE = 1080;
export const GIF_MIN_SIZE = 240;
export const GIF_MAX_SIZE = 1920;

const ALLOWED_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".bmp"];

const extOf = (name: string) => (name.match(/\.[^.]+$/)?.[0] ?? "").toLowerCase();

export const useGif = () => {
    const [upload, setUpload] = useState<GifUpload | null>(null);
    const [uploading, setUploading] = useState(false);
    const [generating, setGenerating] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [history, setHistory] = useState<GifHistoryItem[]>([]);
    const [historyLoading, setHistoryLoading] = useState(true);
    const [historyError, setHistoryError] = useState<string | null>(null);
    const [historyQuery, setHistoryQuery] = useState("");
    const [actionTip, setActionTip] = useState<{ ok: boolean; text: string } | null>(null);
    const [copyingSlug, setCopyingSlug] = useState<string | null>(null);
    const [openingSlug, setOpeningSlug] = useState<string | null>(null);
    const previewUrlRef = useRef<string | null>(null);

    const setPreviewUrl = useCallback((url: string | null) => {
        if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = url;
    }, []);

    useEffect(
        () => () => {
            if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
            previewUrlRef.current = null;
        },
        [],
    );

    const refreshHistory = useCallback(async () => {
        setHistoryLoading(true);
        setHistoryError(null);
        try {
            const res = await fetch("/api/gif/history", { cache: "no-store" });
            const data = (await res.json()) as { items?: GifHistoryItem[]; error?: string };
            if (!res.ok) throw new Error(data.error ?? `历史记录加载失败 ${res.status}`);
            setHistory(Array.isArray(data.items) ? data.items : []);
        } catch (err) {
            setHistoryError(err instanceof Error ? err.message : String(err));
        } finally {
            setHistoryLoading(false);
        }
    }, []);

    useEffect(() => {
        void refreshHistory();
    }, [refreshHistory]);

    const addFile = useCallback(
        async (file: File) => {
            setError(null);
            if (!ALLOWED_EXTS.includes(extOf(file.name))) {
                setError(`${file.name}（格式不支持，请上传 png / jpg / webp / bmp）`);
                return;
            }
            if (file.size > GIF_MAX_BYTES) {
                setError(`${file.name}（超过 30MB）`);
                return;
            }
            setUploading(true);
            try {
                const res = await fetch(`/api/gif/upload?name=${encodeURIComponent(file.name)}`, {
                    method: "POST",
                    headers: { "Content-Type": "application/octet-stream" },
                    body: file,
                });
                const data = (await res.json()) as { uploadId?: string; name?: string; sizeBytes?: number; error?: string };
                if (!res.ok || !data.uploadId) throw new Error(data.error ?? `上传失败 ${res.status}`);
                const previewUrl = URL.createObjectURL(file);
                setPreviewUrl(previewUrl);
                const previous = upload;
                setUpload({
                    uploadId: data.uploadId,
                    name: data.name ?? file.name,
                    sizeBytes: data.sizeBytes ?? file.size,
                    previewUrl,
                });
                if (previous) {
                    void fetch(`/api/gif/upload?uploadId=${encodeURIComponent(previous.uploadId)}`, { method: "DELETE" }).catch(
                        () => undefined,
                    );
                }
            } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
            } finally {
                setUploading(false);
            }
        },
        [upload, setPreviewUrl],
    );

    const removeFile = useCallback(async () => {
        if (!upload) return;
        setError(null);
        setUpload(null);
        setPreviewUrl(null);
        try {
            await fetch(`/api/gif/upload?uploadId=${encodeURIComponent(upload.uploadId)}`, { method: "DELETE" });
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    }, [upload, setPreviewUrl]);

    const generate = useCallback(
        async (
            style: GifStyle,
            duration: number,
            size: number,
            removeWatermark: boolean,
            watermark: WatermarkRect | null,
        ) => {
            if (!upload) return;
            setError(null);
            setActionTip(null);
            if (!Number.isFinite(duration) || duration < GIF_MIN_DURATION || duration > GIF_MAX_DURATION) {
                setError(`循环时间需在 ${GIF_MIN_DURATION}–${GIF_MAX_DURATION} 秒之间`);
                return;
            }
            if (!Number.isFinite(size) || size < GIF_MIN_SIZE || size > GIF_MAX_SIZE) {
                setError(`分辨率需在 ${GIF_MIN_SIZE}–${GIF_MAX_SIZE} 之间`);
                return;
            }
            if (removeWatermark && (!watermark || watermark.w < 0.005 || watermark.h < 0.005)) {
                setError("请先在预览图上框选水印区域");
                return;
            }
            setGenerating(true);
            try {
                const res = await fetch("/api/gif/generate", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        uploadId: upload.uploadId,
                        style,
                        duration,
                        size,
                        removeWatermark,
                        watermark: removeWatermark ? watermark : undefined,
                    }),
                });
                const data = (await res.json()) as { item?: GifHistoryItem; error?: string };
                if (!res.ok || !data.item) throw new Error(data.error ?? `生成失败 ${res.status}`);
                const label = STYLE_OPTIONS.find((option) => option.value === data.item?.style)?.label ?? data.item.style;
                setActionTip({ ok: true, text: `已生成 ${data.item.title}（${label}），可在下方历史中查看` });
                await refreshHistory();
            } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
            } finally {
                setGenerating(false);
            }
        },
        [upload, refreshHistory],
    );

    const copyItem = useCallback(async (slug: string) => {
        setCopyingSlug(slug);
        setActionTip(null);
        try {
            const res = await fetch("/api/gif/history/copy", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ slug }),
            });
            const data = (await res.json()) as { name?: string; error?: string };
            if (!res.ok) throw new Error(data.error ?? `复制失败 ${res.status}`);
            setActionTip({ ok: true, text: `已复制 ${data.name ?? "动图"}，去微信聊天框按 Ctrl+V 粘贴即可` });
        } catch (err) {
            setActionTip({ ok: false, text: err instanceof Error ? err.message : String(err) });
        } finally {
            setCopyingSlug(null);
        }
    }, []);

    const openItemDir = useCallback(async (slug: string) => {
        setOpeningSlug(slug);
        setActionTip(null);
        try {
            const res = await fetch("/api/gif/history/open", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ slug }),
            });
            const data = (await res.json()) as { error?: string };
            if (!res.ok) throw new Error(data.error ?? `打开目录失败 ${res.status}`);
            setActionTip({ ok: true, text: "已在资源管理器打开成品目录" });
        } catch (err) {
            setActionTip({ ok: false, text: err instanceof Error ? err.message : String(err) });
        } finally {
            setOpeningSlug(null);
        }
    }, []);

    return {
        upload,
        uploading,
        generating,
        error,
        history,
        historyLoading,
        historyError,
        historyQuery,
        setHistoryQuery,
        actionTip,
        copyingSlug,
        openingSlug,
        refreshHistory,
        addFile,
        removeFile,
        generate,
        copyItem,
        openItemDir,
    };
};
