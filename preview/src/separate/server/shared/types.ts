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

export type StemDef = { file: string; stem: string; label: string };
