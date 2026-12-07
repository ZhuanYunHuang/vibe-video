import fs from "node:fs";
import path from "node:path";
import { runProcess } from "./process";

export const findFfmpeg = (projectRoot: string) => {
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

export const findDemucs = () => {
    const fromEnv = process.env.DEMUCS_PATH;
    if (fromEnv) return fromEnv;
    if (process.platform === "win32") {
        const local = path.join(process.env.USERPROFILE ?? "C:\\Users\\Administrator", ".local", "bin", "demucs.exe");
        if (fs.existsSync(local)) return local;
    }
    return "demucs";
};

// 变调脚本跑在 Demucs 同一个 Python 环境里（parselmouth 已装在那里）
export const findPython = () => {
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
export const findRubberband = (projectRoot: string) => {
    const fromEnv = process.env.RUBBERBAND_PATH;
    if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
    const exeName = process.platform === "win32" ? "rubberband.exe" : "rubberband";
    const local = path.join(projectRoot, "tools", "rubberband", exeName);
    if (fs.existsSync(local)) return local;
    return "";
};

// Demucs 运行设备：探测一次 torch.cuda，之后缓存结果；探测失败按 CPU 处理
let demucsDevice: Promise<"cuda" | "cpu"> | null = null;

export const resolveDemucsDevice = (projectRoot: string): Promise<"cuda" | "cpu"> => {
    if (!demucsDevice) {
        demucsDevice = runProcess(
            findPython(),
            ["-c", "import torch; print('cuda' if torch.cuda.is_available() else 'cpu')"],
            projectRoot,
            60_000,
        )
            .then((result) => (result.code === 0 && result.stdout.trim() === "cuda" ? "cuda" : "cpu"))
            .catch(() => "cpu");
    }
    return demucsDevice;
};
