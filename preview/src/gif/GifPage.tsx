import React, { useEffect, useRef, useState } from "react";
import {
    GIF_DEFAULT_DURATION,
    GIF_DEFAULT_SIZE,
    GIF_MAX_DURATION,
    GIF_MIN_DURATION,
    STYLE_OPTIONS,
    useGif,
    type GifStyle,
    type WatermarkRect,
} from "./useGif";
import "./gif.css";

const ACCEPT = ".png,.jpg,.jpeg,.webp,.bmp,image/png,image/jpeg,image/webp,image/bmp";

const SIZE_OPTIONS = [
    { value: 1080, label: "1080p" },
    { value: 720, label: "720p" },
    { value: 480, label: "480p" },
];

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

const prettySize = (bytes: number) => {
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

const formatTime = (ts: number) => {
    const d = new Date(ts);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const styleLabel = (style: GifStyle) => STYLE_OPTIONS.find((option) => option.value === style)?.label ?? style;

export const GifPage: React.FC<{ onBack: () => void }> = ({ onBack }) => {
    const gif = useGif();
    const inputRef = useRef<HTMLInputElement | null>(null);
    const [style, setStyle] = useState<GifStyle>("breath");
    const [duration, setDuration] = useState(String(GIF_DEFAULT_DURATION));
    const [size, setSize] = useState(GIF_DEFAULT_SIZE);
    const [dragging, setDragging] = useState(false);
    const [removeWatermark, setRemoveWatermark] = useState(true);
    const [markRect, setMarkRect] = useState<WatermarkRect | null>(null);
    const [markDragging, setMarkDragging] = useState(false);
    const markRef = useRef<HTMLDivElement | null>(null);
    const markAnchorRef = useRef<{ x: number; y: number } | null>(null);
    const locked = gif.uploading || gif.generating;
    const keyword = gif.historyQuery.trim().toLowerCase();
    const historyItems = keyword
        ? gif.history.filter((item) => `${item.title} ${item.style}`.toLowerCase().includes(keyword))
        : gif.history;

    // 换图后旧的框选坐标失效，清空重选
    useEffect(() => {
        setMarkRect(null);
        setMarkDragging(false);
        markAnchorRef.current = null;
    }, [gif.upload?.uploadId]);

    const pointOf = (event: React.MouseEvent<HTMLDivElement>) => {
        const el = markRef.current;
        if (!el) return null;
        const box = el.getBoundingClientRect();
        if (!box.width || !box.height) return null;
        return {
            x: clamp01((event.clientX - box.left) / box.width),
            y: clamp01((event.clientY - box.top) / box.height),
        };
    };

    const startMark = (event: React.MouseEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        const point = pointOf(event);
        if (!point) return;
        event.preventDefault();
        markAnchorRef.current = point;
        setMarkDragging(true);
        setMarkRect({ x: point.x, y: point.y, w: 0, h: 0 });
    };

    const moveMark = (event: React.MouseEvent<HTMLDivElement>) => {
        if (!markDragging || !markAnchorRef.current) return;
        const point = pointOf(event);
        if (!point) return;
        const anchor = markAnchorRef.current;
        setMarkRect({
            x: Math.min(anchor.x, point.x),
            y: Math.min(anchor.y, point.y),
            w: Math.abs(point.x - anchor.x),
            h: Math.abs(point.y - anchor.y),
        });
    };

    const endMark = () => {
        setMarkDragging(false);
        markAnchorRef.current = null;
    };

    const pick = (list: FileList | null) => {
        if (!list || locked) return;
        const file = list[0];
        if (file) void gif.addFile(file);
    };

    return (
        <div className="gif-page">
            <div className="gif-head">
                <button onClick={onBack}>← 返回预览</button>
                <div>
                    <div className="eyebrow">IMAGE TOOL · GIF</div>
                    <h1>图片生成动图</h1>
                    <p>拖入一张图片，选好风格，一键生成循环动图。成品落到 out/gif/。</p>
                </div>
                <div className="gif-count">{gif.upload ? "已选 1 张" : "未选图片"}</div>
            </div>

            <div
                className={`gif-drop ${dragging ? "over" : ""} ${locked ? "locked" : ""}`}
                onClick={() => {
                    if (!locked) inputRef.current?.click();
                }}
                onDragOver={(e) => {
                    e.preventDefault();
                    if (!locked) setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                    e.preventDefault();
                    setDragging(false);
                    pick(e.dataTransfer.files);
                }}
            >
                <div className="gif-drop-title">{gif.uploading ? "正在上传…" : "拖入图片到这里，或点击选择文件"}</div>
                <div className="gif-drop-sub">支持 png / jpg / webp / bmp · 单张 ≤ 30MB</div>
                <input
                    ref={inputRef}
                    type="file"
                    accept={ACCEPT}
                    hidden
                    onChange={(e) => {
                        pick(e.target.files);
                        e.target.value = "";
                    }}
                />
            </div>

            {gif.upload ? (
                <div className="gif-file">
                    <img className="gif-source" src={gif.upload.previewUrl} alt={gif.upload.name} />
                    <div className="gif-file-main">
                        <div className="gif-file-name" title={gif.upload.name}>
                            {gif.upload.name}
                        </div>
                        <div className="gif-file-meta">{prettySize(gif.upload.sizeBytes)} · 原图预览</div>
                    </div>
                    <button className="gif-remove" disabled={locked} onClick={() => void gif.removeFile()}>
                        移除
                    </button>
                </div>
            ) : null}

            {gif.upload && removeWatermark ? (
                <div className="gif-mark">
                    <div
                        className="gif-mark-canvas"
                        ref={markRef}
                        onMouseDown={startMark}
                        onMouseMove={moveMark}
                        onMouseUp={endMark}
                        onMouseLeave={endMark}
                    >
                        <img src={gif.upload.previewUrl} alt={gif.upload.name} draggable={false} />
                        {markRect ? (
                            <div
                                className="gif-mark-rect"
                                style={{
                                    left: `${markRect.x * 100}%`,
                                    top: `${markRect.y * 100}%`,
                                    width: `${markRect.w * 100}%`,
                                    height: `${markRect.h * 100}%`,
                                }}
                            />
                        ) : null}
                    </div>
                    <div className="gif-mark-hint">
                        {markRect && markRect.w >= 0.005 && markRect.h >= 0.005
                            ? "已框选水印区域，可重新拖拽调整"
                            : "在图片上按住鼠标拖拽，框出水印所在区域（不框选无法去水印）"}
                    </div>
                </div>
            ) : null}

            <div className="gif-actions">
                <button
                    className="primary"
                    disabled={!gif.upload || locked}
                    onClick={() => void gif.generate(style, Number(duration), size, removeWatermark, markRect)}
                >
                    {gif.generating ? "生成中…" : "生成 GIF"}
                </button>
                <label className="gif-mark-toggle">
                    <input
                        type="checkbox"
                        checked={removeWatermark}
                        disabled={gif.generating}
                        onChange={(e) => setRemoveWatermark(e.target.checked)}
                    />
                    去水印
                </label>
                <label className="gif-style">
                    风格
                    <select value={style} disabled={gif.generating} onChange={(e) => setStyle(e.target.value as GifStyle)}>
                        {STYLE_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                                {option.label}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="gif-duration">
                    循环时间
                    <input
                        type="number"
                        min={GIF_MIN_DURATION}
                        max={GIF_MAX_DURATION}
                        step={0.5}
                        value={duration}
                        disabled={gif.generating}
                        onChange={(e) => setDuration(e.target.value)}
                    />
                    秒
                </label>
                <label className="gif-size">
                    分辨率
                    <select value={size} disabled={gif.generating} onChange={(e) => setSize(Number(e.target.value))}>
                        {SIZE_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                                {option.label}
                            </option>
                        ))}
                    </select>
                </label>
                <span className="gif-hint">呼吸循环：25fps · 最长边 {size}px · 默认 5 秒</span>
            </div>

            {gif.error ? <div className="gif-error">{gif.error}</div> : null}

            <section className="gif-history">
                <div className="gif-history-head">
                    <div className="gif-history-title">
                        <h2>历史生成</h2>
                        <span>
                            {historyItems.length} 条{gif.historyLoading ? " · 加载中…" : ""}
                        </span>
                    </div>
                    <input
                        className="gif-search"
                        type="search"
                        placeholder="搜索图片名…"
                        value={gif.historyQuery}
                        onChange={(e) => gif.setHistoryQuery(e.target.value)}
                    />
                </div>

                {gif.historyError ? <div className="gif-error">{gif.historyError}</div> : null}
                {gif.actionTip ? <div className={`gif-tip ${gif.actionTip.ok ? "" : "error"}`}>{gif.actionTip.text}</div> : null}

                {gif.historyLoading && gif.history.length === 0 ? (
                    <div className="gif-empty">加载中…</div>
                ) : historyItems.length === 0 ? (
                    <div className="gif-empty">{gif.history.length ? "没有匹配的图片" : "还没有生成记录"}</div>
                ) : (
                    <div className="gif-list">
                        {historyItems.map((item) => (
                            <div className="gif-item" key={item.slug}>
                                <img className="gif-thumb" src={item.gifUrl} alt={item.title} />
                                <div className="gif-item-main">
                                    <div className="gif-item-title" title={item.title}>
                                        {item.title}
                                    </div>
                                    <div className="gif-item-meta">
                                        <span className="gif-badge">{styleLabel(item.style)}</span>
                                        <span>
                                            {item.width}×{item.height} · {(item.durationMs / 1000).toFixed(1)}s · {item.fps}fps ·{" "}
                                            {formatTime(item.updatedAt)}
                                        </span>
                                    </div>
                                    <div className="gif-item-actions">
                                        <a className="gif-download" href={item.gifUrl} download={`${item.slug}.gif`}>
                                            下载 GIF
                                        </a>
                                        {item.stillUrl ? (
                                            <a
                                                className="gif-download"
                                                href={item.stillUrl}
                                                download={`${item.slug}.png`}
                                            >
                                                下载静图
                                            </a>
                                        ) : null}
                                        <button
                                            className="gif-copy"
                                            disabled={gif.copyingSlug !== null}
                                            onClick={() => void gif.copyItem(item.slug)}
                                        >
                                            {gif.copyingSlug === item.slug ? "复制中…" : "复制"}
                                        </button>
                                        <button
                                            className="gif-open"
                                            disabled={gif.openingSlug !== null}
                                            onClick={() => void gif.openItemDir(item.slug)}
                                        >
                                            {gif.openingSlug === item.slug ? "打开中…" : "打开目录"}
                                        </button>
                                    </div>
                                    <div className="gif-outdir">
                                        成品目录：<code>{item.outDir}</code>
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </section>
        </div>
    );
};
