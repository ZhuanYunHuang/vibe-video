import { createHash } from "node:crypto";
import path from "node:path";
import type { SeparateMode, StemDef } from "./types";

// 用完整文件名生成 slug：保留中文歌名，保证「同一首歌」才落到同一目录/同一分组，
// 避免只保留 ASCII 时把同歌手的多首歌都归到歌手名（如 d-shine、keyng）。
export const slugify = (name: string) => {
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

export const isValidSlug = (slug: string) =>
    slug.length > 0 &&
    slug.length <= 200 &&
    !slug.includes("..") &&
    path.basename(slug) === slug &&
    !/[<>:"/\\|?*\u0000-\u001f]/.test(slug) &&
    !/[. ]$/.test(slug);

export const atempoChain = (ratio: number) => {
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

export const stemsOf = (mode: SeparateMode): StemDef[] => {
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

export const bpmVariantKey = (bpm?: number | null) =>
    bpm && Number.isFinite(bpm) && bpm > 0 ? `bpm-${Number(bpm.toFixed(2))}` : "bpm-unknown";

export const pitchVariantSuffix = (pitch: number) => (pitch > 0 ? `-p${pitch}` : pitch < 0 ? `-m${-pitch}` : "");

export const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// 文件名里的调式后缀：C 大调 -> -C大调
export const keyFileSuffix = (key?: string) => (key ? `-${key.replace(/\s+/g, "")}` : "");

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
export const transposeKeyLabel = (keyLabel: string | undefined, semitones: number): string | undefined => {
    if (!keyLabel || !semitones) return keyLabel;
    const match = /^([A-G][#b]?)\s*(大调|小调)$/.exec(keyLabel.trim());
    if (!match) return keyLabel;
    const base = KEY_ROOT_INDEX[match[1]];
    if (base === undefined) return keyLabel;
    const root = KEY_ROOTS[(((base + semitones) % 12) + 12) % 12];
    return `${root} ${match[2]}`;
};
