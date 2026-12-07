import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const STEM_LABELS: Record<string, string> = {
    vocals: "人声",
    instrumental: "伴奏",
    drums: "鼓",
    bass: "贝斯",
    other: "其他",
};

const sanitizeClipboardName = (value: string) =>
    Array.from(
        value
            .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .replace(/[. ]+$/g, ""),
    )
        .slice(0, 160)
        .join("");

export const stageClipboardFile = (
    projectRoot: string,
    slug: string,
    name: string,
    source: string,
    title: string,
    outputBpm?: number,
    key?: string,
) => {
    const ext = path.extname(name).toLowerCase();
    const base = path.basename(name, path.extname(name));
    const rest = base.startsWith(`${slug}-`) ? base.slice(slug.length + 1) : "";
    // 文件名可能是「轨道」或「轨道-调式」，取第一段匹配轨道名
    const stemKey = rest.split("-")[0];
    const safeTitle = sanitizeClipboardName(title) || slug;
    const label = STEM_LABELS[stemKey] ?? stemKey;
    const suffix = [label, key ?? "", outputBpm ? `${Number(outputBpm.toFixed(2))}BPM` : ""]
        .filter(Boolean)
        .join(" · ");
    const displayName = suffix ? `${safeTitle}（${suffix}）${ext}` : `${safeTitle}${ext}`;
    const dir = path.join(projectRoot, "work", "clipboard");
    fs.mkdirSync(dir, { recursive: true });
    for (const entry of fs.readdirSync(dir)) {
        fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
    const dest = path.join(dir, displayName);
    try {
        fs.linkSync(source, dest);
    } catch {
        fs.copyFileSync(source, dest);
    }
    return { dest, displayName };
};

export const copyFileToClipboard = (file: string) =>
    new Promise<void>((resolve, reject) => {
        if (process.platform !== "win32") {
            reject(new Error("仅支持在 Windows 上复制文件"));
            return;
        }
        const literal = file.replace(/'/g, "''");
        const script = [
            "$ErrorActionPreference = 'Stop'",
            `$file = '${literal}'`,
            "$dir = [IO.Path]::GetDirectoryName($file)",
            "$name = [IO.Path]::GetFileName($file)",
            "$shell = New-Object -ComObject Shell.Application",
            "$item = $shell.NameSpace($dir).ParseName($name)",
            "if (-not $item) { throw '找不到文件' }",
            "$item.InvokeVerb('copy')",
            "Start-Sleep -Milliseconds 800",
            `Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class ClipOle { [DllImport("ole32.dll")] public static extern int OleFlushClipboard(); }'`,
            "$code = [ClipOle]::OleFlushClipboard()",
            "if ($code -ne 0) { throw \"OleFlushClipboard 失败：$code\" }",
            "Add-Type -AssemblyName System.Windows.Forms",
            "if (-not [System.Windows.Forms.Clipboard]::ContainsFileDropList()) { throw '复制后剪贴板中没有文件' }",
        ].join("\n");
        const encoded = Buffer.from(script, "utf16le").toString("base64");
        const proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Sta", "-EncodedCommand", encoded], { windowsHide: true });
        let stderr = "";
        proc.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
        });
        proc.on("error", reject);
        proc.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(stderr.replace(/\r/g, "").trim() || `复制失败，退出码 ${code}`));
        });
    });
