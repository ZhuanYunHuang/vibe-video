import React, { useMemo, useRef, useState } from "react";
import { MAX_FILES, transposeKeyLabel, useSeparation, type OutputFormat, type SeparateMode } from "./useSeparation";
import "./separate.css";

const MODE_OPTIONS: { value: SeparateMode; label: string; hint: string }[] = [
    { value: "vocals", label: "纯人声", hint: "1 轨" },
    { value: "two-stems", label: "人声 + 伴奏", hint: "2 轨" },
    { value: "four-stems", label: "乐器分离", hint: "鼓 / 贝斯 / 人声 / 其他" },
];

const ACCEPT = ".mp3,.wav,.flac,.m4a,.aac,.ogg,.ncm,.mp4,audio/*,video/mp4";

const prettySize = (bytes: number) => {
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

const formatTime = (ts: number) => {
    const d = new Date(ts);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const modeLabel = (mode: SeparateMode) => MODE_OPTIONS.find((option) => option.value === mode)?.label ?? mode;

const formatBpm = (value: number) => String(Math.round(value * 100) / 100);

// 从成品 URL 的 name 参数取真实文件名（含调式后缀）
const fileNameFromUrl = (url: string) => {
    const match = /[?&]name=([^&]+)/.exec(url);
    if (!match) return "";
    try {
        return decodeURIComponent(match[1]);
    } catch {
        return "";
    }
};

const isRetempo = (item: { bpm?: number | null; targetBpm?: number }) =>
    Boolean(item.targetBpm && item.bpm && Math.abs(item.targetBpm - item.bpm) >= 0.01);

export const SeparatePage: React.FC<{ onBack: () => void }> = ({ onBack }) => {
    const sep = useSeparation();
    const inputRef = useRef<HTMLInputElement | null>(null);
    const [dragging, setDragging] = useState(false);
    const [copyingKey, setCopyingKey] = useState<string | null>(null);
    const [openingKey, setOpeningKey] = useState<string | null>(null);
    const [actionTip, setActionTip] = useState<{ ok: boolean; text: string } | null>(null);
    const running = sep.job?.status === "running";
    const locked = running || sep.uploading > 0;
    const keyword = sep.historyQuery.trim().toLowerCase();
    const historyItems = keyword
        ? sep.history.filter((item) => `${item.title} ${item.slug} ${item.outputBpm ?? ""}`.toLowerCase().includes(keyword))
        : sep.history;
    const historyGroups = useMemo(() => {
        const map = new Map<string, { slug: string; title: string; items: typeof sep.history }>();
        for (const item of historyItems) {
            const group = map.get(item.slug);
            if (group) group.items.push(item);
            else map.set(item.slug, { slug: item.slug, title: item.title, items: [item] });
        }
        return Array.from(map.values()).map((group) => ({
            ...group,
            items: [...group.items].sort((a, b) => b.updatedAt - a.updatedAt),
        }));
    }, [historyItems, sep.history]);

    const copyToWechat = async (slug: string, variant: string, stem: string, name: string) => {
        const key = `${slug}-${variant}-${stem}`;
        if (!name) {
            setActionTip({ ok: false, text: "找不到成品文件名" });
            return;
        }
        setCopyingKey(key);
        setActionTip(null);
        try {
            const res = await fetch("/api/audio/history/copy", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ slug, variant, name }),
            });
            const data = (await res.json()) as { error?: string; name?: string };
            if (!res.ok) throw new Error(data.error ?? `复制失败 ${res.status}`);
            setActionTip({ ok: true, text: `已复制 ${data.name ?? name}，去微信聊天框按 Ctrl+V 粘贴即可` });
        } catch (err) {
            setActionTip({ ok: false, text: err instanceof Error ? err.message : String(err) });
        } finally {
            setCopyingKey(null);
        }
    };

    const openHistoryDir = async (slug: string, variant: string) => {
        setOpeningKey(`${slug}-${variant}`);
        setActionTip(null);
        try {
            const res = await fetch("/api/audio/history/open", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ slug, variant }),
            });
            const data = (await res.json()) as { error?: string };
            if (!res.ok) throw new Error(data.error ?? `打开目录失败 ${res.status}`);
            setActionTip({ ok: true, text: "已在资源管理器打开成品目录" });
        } catch (err) {
            setActionTip({ ok: false, text: err instanceof Error ? err.message : String(err) });
        } finally {
            setOpeningKey(null);
        }
    };

    const pick = (list: FileList | null) => {
        if (!list || locked) return;
        void sep.addFiles(Array.from(list));
    };

    return (
        <div className="sep-page">
            <div className="sep-head">
                <button onClick={onBack}>← 返回预览</button>
                <div>
                    <div className="eyebrow">AUDIO TOOL · DEMUCS</div>
                    <h1>歌曲分离</h1>
                    <p>拖入歌曲，测 BPM / 调性，按目标 BPM 变速、按半音变调（保持音色），再分离人声 / 伴奏 / 乐器。成品落到 out/separate/。</p>
                </div>
                <div className="sep-count">
                    已选 {sep.files.length}/{MAX_FILES}
                </div>
            </div>

            <div
                className={`sep-drop ${dragging ? "over" : ""} ${locked ? "locked" : ""}`}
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
                <div className="sep-drop-title">{sep.uploading > 0 ? `正在上传 ${sep.uploading} 个文件…` : "拖拽歌曲到这里，或点击选择文件"}</div>
                <div className="sep-drop-sub">支持 mp3 / wav / flac / m4a / aac / ogg / ncm / mp4 · 最多 {MAX_FILES} 首 · 单文件 ≤ 300MB</div>
                <input
                    ref={inputRef}
                    type="file"
                    accept={ACCEPT}
                    multiple
                    hidden
                    onChange={(e) => {
                        pick(e.target.files);
                        e.target.value = "";
                    }}
                />
            </div>

            {sep.files.map((file) => {
                const bpm = file.bpm;
                const shiftedKey = transposeKeyLabel(file.key, file.pitch);
                const measuredBpm = file.bpmCandidates[0];
                const atMeasured = bpm !== null && measuredBpm !== undefined && Math.abs(bpm - measuredBpm) < 0.005;
                const doubleCandidate =
                    atMeasured && measuredBpm !== undefined
                        ? file.bpmCandidates.find((candidate) => Math.abs(candidate / measuredBpm - 2) < 0.05)
                        : undefined;
                const halfCandidate =
                    atMeasured && measuredBpm !== undefined
                        ? file.bpmCandidates.find((candidate) => Math.abs(measuredBpm / candidate - 2) < 0.05)
                        : undefined;
                const otherCandidates = file.bpmCandidates.filter((candidate) => Math.abs(candidate - (bpm ?? -1)) >= 0.005);
                return (
                <div className="sep-file" key={file.uploadId}>
                    <div className="sep-file-main">
                        <div className="sep-file-name" title={file.name}>
                            {file.name}
                        </div>
                        <div className="sep-file-meta">
                            {prettySize(file.sizeBytes)} · {file.format.toUpperCase()}
                        </div>
                    </div>

                    <div className="sep-bpm">
                        <button disabled={locked || file.measuring} onClick={() => void sep.measureBpm(file.uploadId)}>
                            {file.measuring ? "测速中…" : "测量 BPM"}
                        </button>
                        <label className="sep-bpm-edit">
                            原曲
                            <input
                                type="number"
                                min={40}
                                max={300}
                                step={0.01}
                                placeholder="未测"
                                value={bpm === null ? "" : Number(bpm.toFixed(2))}
                                disabled={locked || file.measuring}
                                onChange={(e) => sep.setBpm(file.uploadId, e.target.value)}
                            />
                            BPM
                        </label>
                        {file.key ? (
                            <span
                                className="sep-bpm-key"
                                title={file.keyScore !== null ? `调性置信度 ${file.keyScore.toFixed(3)}` : "自动检测的调性"}
                            >
                                {file.key}
                            </span>
                        ) : null}
                        <span className="sep-bpm-fix">
                            <button
                                type="button"
                                disabled={locked || bpm === null || bpm / 2 < 40}
                                onClick={() => {
                                    if (bpm === null) return;
                                    sep.setBpm(file.uploadId, String(Number((bpm / 2).toFixed(2))));
                                }}
                            >
                                ÷2
                            </button>
                            <button
                                type="button"
                                disabled={locked || bpm === null || bpm * 2 > 300}
                                onClick={() => {
                                    if (bpm === null) return;
                                    sep.setBpm(file.uploadId, String(Number((bpm * 2).toFixed(2))));
                                }}
                            >
                                ×2
                            </button>
                            {doubleCandidate !== undefined ? (
                                <span className="sep-bpm-suspect">
                                    疑似半速（另有 {formatBpm(doubleCandidate)} BPM 候选），点 ×2
                                </span>
                            ) : null}
                            {halfCandidate !== undefined ? (
                                <span className="sep-bpm-suspect">
                                    疑似倍速（另有 {formatBpm(halfCandidate)} BPM 候选），点 ÷2
                                </span>
                            ) : null}
                        </span>
                        {otherCandidates.length ? (
                            <span className="sep-bpm-cands">
                                <span className="sep-bpm-cands-label">候选</span>
                                {otherCandidates.map((candidate) => (
                                    <button
                                        key={candidate}
                                        type="button"
                                        className="sep-bpm-cand"
                                        disabled={locked || file.measuring}
                                        title="设为此 BPM"
                                        onClick={() => sep.setBpm(file.uploadId, String(candidate))}
                                    >
                                        {formatBpm(candidate)}
                                    </button>
                                ))}
                            </span>
                        ) : null}
                        <label className="sep-target">
                            目标 BPM
                            <input
                                type="number"
                                min={40}
                                max={300}
                                step={0.1}
                                placeholder="原速"
                                value={file.targetBpm}
                                disabled={locked || file.bpm === null}
                                onChange={(e) => sep.setTargetBpm(file.uploadId, e.target.value)}
                            />
                        </label>
                        <label className="sep-target">
                            变调
                            <input
                                type="number"
                                min={-12}
                                max={12}
                                step={1}
                                value={file.pitch}
                                disabled={locked}
                                onChange={(e) => sep.setPitch(file.uploadId, e.target.value)}
                            />
                            半音
                            {shiftedKey ? <span className="sep-pitch-result">→ {shiftedKey}</span> : null}
                        </label>
                    </div>

                    <select
                        className="sep-mode"
                        value={file.mode}
                        disabled={locked}
                        onChange={(e) => sep.setMode(file.uploadId, e.target.value as SeparateMode)}
                    >
                        {MODE_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                                {option.label} · {option.hint}
                            </option>
                        ))}
                    </select>

                    <button className="sep-remove" disabled={locked} onClick={() => void sep.removeFile(file.uploadId)}>
                        移除
                    </button>
                </div>
                );
            })}

            <div className="sep-actions">
                <button className="primary" disabled={!sep.files.length || locked} onClick={() => void sep.start()}>
                    开始分离（{sep.files.length} 首）
                </button>
                {running ? <button onClick={() => void sep.cancel()}>取消任务</button> : null}
                <label className="sep-format">
                    输出格式
                    <select value={sep.format} disabled={locked} onChange={(e) => sep.setFormat(e.target.value as OutputFormat)}>
                        <option value="wav">WAV（无损）</option>
                        <option value="mp3">MP3 320k</option>
                    </select>
                </label>
                <span className="sep-hint">分离串行执行，Demucs 处理一首歌通常需要 1–2 分钟</span>
            </div>

            {sep.error ? <div className="sep-error">{sep.error}</div> : null}

            {sep.job ? (
                <div className="sep-job">
                    <div className="sep-progress-head">
                        <span>{sep.job.stageLabel}</span>
                        <span>{Math.round(sep.job.progress)}%</span>
                    </div>
                    <div className="sep-progress">
                        <span style={{ width: `${Math.max(0, Math.min(100, sep.job.progress))}%` }} />
                    </div>

                    {sep.job.items.map((item) => (
                        <div className="sep-item" key={item.uploadId}>
                            <div className="sep-item-row">
                                <span className={`dot ${item.status === "done" ? "done" : item.status === "error" ? "error" : item.status === "canceled" ? "canceled" : ""}`} />
                                <span className="sep-item-name" title={item.name}>
                                    {item.name}
                                </span>
                                <span className="sep-item-stage">
                                    {item.stageLabel}
                                    {item.status === "separating" ? ` ${Math.round(item.progress)}%` : ""}
                                </span>
                            </div>

                            <div className="sep-item-config">
                                {item.outputBpm ? <span className="sep-bpm-badge">成品 {formatBpm(item.outputBpm)} BPM</span> : null}
                                {item.outputKey ?? item.key ? (
                                    <span className="sep-bpm-key">{item.outputKey ?? item.key}</span>
                                ) : null}
                                {item.pitch ? (
                                    <span className="sep-bpm-key">变调 {item.pitch > 0 ? `+${item.pitch}` : item.pitch} 半音</span>
                                ) : null}
                                <span>
                                    {modeLabel(item.mode)}
                                    {item.bpm ? ` · 原曲 ${formatBpm(item.bpm)} BPM` : ""}
                                    {isRetempo(item) ? ` → 变速 ${formatBpm(item.targetBpm as number)} BPM` : " · 原速"}
                                </span>
                            </div>

                            {item.error ? <div className="sep-item-err">{item.error}</div> : null}

                            {item.outputs.length ? (
                                <div className="sep-outputs">
                                    {item.outputs.map((out) => (
                                        <div className="sep-output" key={out.stem}>
                                            <div className="sep-output-name">
                                                {out.label} · {out.stem}
                                            </div>
                                            <audio className="sep-audio" controls preload="none" src={out.wavUrl || out.mp3Url} />
                                            <div className="sep-downloads">
                                                {out.wavUrl ? (
                                                    <a href={out.wavUrl} download={fileNameFromUrl(out.wavUrl) || `${item.slug}-${out.stem}.wav`}>
                                                        WAV
                                                    </a>
                                                ) : null}
                                                {out.mp3Url ? (
                                                    <a href={out.mp3Url} download={fileNameFromUrl(out.mp3Url) || `${item.slug}-${out.stem}.mp3`}>
                                                        MP3 320k
                                                    </a>
                                                ) : null}
                                            </div>
                                        </div>
                                    ))}
                                    {item.outDir ? (
                                        <div className="sep-outdir">
                                            成品目录：<code>{item.outDir}</code>
                                        </div>
                                    ) : null}
                                </div>
                            ) : null}
                        </div>
                    ))}
                </div>
            ) : null}

            <section className="sep-history">
                <div className="sep-history-head">
                    <div className="sep-history-title">
                        <h2>历史分离</h2>
                        <span>
                            {historyGroups.length} 首 · {sep.history.length} 个版本{sep.historyBpmLoading ? " · 正在补算 BPM…" : ""}
                        </span>
                    </div>
                    <input
                        className="sep-search"
                        type="search"
                        placeholder="搜索歌曲名…"
                        value={sep.historyQuery}
                        onChange={(e) => sep.setHistoryQuery(e.target.value)}
                    />
                </div>

                {sep.historyError ? <div className="sep-error">{sep.historyError}</div> : null}
                {actionTip ? <div className={`sep-copy-tip ${actionTip.ok ? "" : "error"}`}>{actionTip.text}</div> : null}

                {sep.historyLoading && sep.history.length === 0 ? (
                    <div className="sep-history-empty">加载中…</div>
                ) : historyItems.length === 0 ? (
                    <div className="sep-history-empty">{sep.history.length ? "没有匹配的歌曲" : "还没有分离记录"}</div>
                ) : (
                    historyGroups.map((group) => (
                        <div className="sep-history-group" key={group.slug}>
                            <div className="sep-history-group-head">
                                <span className="sep-history-group-title" title={group.title}>
                                    {group.title}
                                </span>
                                <span className="sep-history-group-count">{group.items.length} 个版本</span>
                            </div>

                            {group.items.map((item) => (
                                <div className="sep-item" key={`${item.slug}-${item.variant}`}>
                                    <div className="sep-item-row">
                                        <span className="sep-bpm-badge">
                                            成品 {item.outputBpm ? `${formatBpm(item.outputBpm)} BPM` : "—"}
                                        </span>
                                        <span className="sep-item-stage">
                                            {item.key ? `${item.key} · ` : ""}
                                            {item.pitch ? `变调 ${item.pitch > 0 ? "+" : ""}${item.pitch} 半音 · ` : ""}
                                            {modeLabel(item.mode)} · {item.bpm ? `原曲 ${formatBpm(item.bpm)} BPM` : "BPM —"}
                                            {isRetempo(item) ? ` → 变速 ${formatBpm(item.targetBpm as number)} BPM` : " · 原速"} ·{" "}
                                            {formatTime(item.updatedAt)}
                                        </span>
                                    </div>
                                    <div className="sep-outputs">
                                        {item.outputs.map((out) => (
                                            <div className="sep-output" key={out.stem}>
                                                <div className="sep-output-name">
                                                    {out.label} · {out.stem}
                                                </div>
                                                <audio className="sep-audio" controls preload="none" src={out.wavUrl || out.mp3Url} />
                                                <div className="sep-downloads">
                                                    {out.wavUrl ? (
                                                        <a href={out.wavUrl} download={fileNameFromUrl(out.wavUrl) || `${item.slug}-${out.stem}.wav`}>
                                                            WAV
                                                        </a>
                                                    ) : null}
                                                    {out.mp3Url ? (
                                                        <a href={out.mp3Url} download={fileNameFromUrl(out.mp3Url) || `${item.slug}-${out.stem}.mp3`}>
                                                            MP3 320k
                                                        </a>
                                                    ) : null}
                                                    <button
                                                        type="button"
                                                        className="sep-copy"
                                                        disabled={copyingKey !== null}
                                                        onClick={() =>
                                                            void copyToWechat(
                                                                item.slug,
                                                                item.variant,
                                                                out.stem,
                                                                fileNameFromUrl(out.wavUrl || out.mp3Url),
                                                            )
                                                        }
                                                    >
                                                        {copyingKey === `${item.slug}-${item.variant}-${out.stem}` ? "复制中…" : "复制"}
                                                    </button>
                                                </div>
                                            </div>
                                        ))}
                                        <div className="sep-outdir">
                                            <span>
                                                成品目录：<code>{item.outDir}</code>
                                            </span>
                                            <button
                                                className="sep-open"
                                                disabled={openingKey !== null}
                                                onClick={() => void openHistoryDir(item.slug, item.variant)}
                                            >
                                                {openingKey === `${item.slug}-${item.variant}` ? "打开中…" : "打开目录"}
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            ))}
                        </div>
                    ))
                )}
            </section>
        </div>
    );
};
