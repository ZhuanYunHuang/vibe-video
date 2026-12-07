import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

let child: ChildProcess | null = null;

export const tail = (text: string, max = 400) => text.replace(/\r/g, "").trim().slice(-max);

export const killProcessTree = (proc: ChildProcess | null) => {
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

export const killCurrentProcess = () => {
    killProcessTree(child);
    child = null;
};

export const runProcess = (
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

export const runNodeScript = (script: string, args: string[], cwd: string, timeoutMs: number) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const proc = spawn(process.execPath, [script, ...args], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => proc.kill(), timeoutMs);
        proc.stdout?.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
        });
        proc.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
        });
        proc.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
        proc.on("close", (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
    });
