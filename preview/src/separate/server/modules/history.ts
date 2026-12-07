import fs from "node:fs";
import path from "node:path";
import { isValidSlug } from "../shared/naming";
import { historyFileUrl, historyRoot, relative } from "../shared/paths";
import type { HistoryItem, SeparateMode } from "../shared/types";
import { analyzeBpmFile } from "./analyze";

const variantPattern = /^bpm-[A-Za-z0-9._-]+$/;

const HISTORY_STEMS = [
    { stem: "vocals", label: "人声" },
    { stem: "instrumental", label: "伴奏" },
    { stem: "drums", label: "鼓" },
    { stem: "bass", label: "贝斯" },
    { stem: "other", label: "其他" },
];

export type HistoryMeta = {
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

export const readHistoryMeta = (file: string): HistoryMeta | null => {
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

const resolveVariantDir = (projectRoot: string, slug: string, variant: string): string | null => {
    if (!isValidSlug(slug)) return null;
    const songDir = path.join(historyRoot(projectRoot), slug);
    if (variant === "root") return songDir;
    if (!variantPattern.test(variant) || path.basename(variant) !== variant) return null;
    return path.join(songDir, variant);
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
