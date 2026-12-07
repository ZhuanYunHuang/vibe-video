import { spawn } from "node:child_process";
import { json, readJson, serveAudio, type RouteContext } from "../shared/http";
import { copyFileToClipboard, stageClipboardFile } from "../modules/clipboard";
import { backfillHistoryBpm, listHistory, resolveHistoryDir, resolveHistoryFile } from "../modules/history";

export const handleHistoryRoute = async ({ req, res, url, projectRoot }: RouteContext): Promise<boolean> => {
    if (url.pathname === "/api/audio/history" && req.method === "GET") {
        json(res, 200, { items: listHistory(projectRoot) });
        return true;
    }

    if (url.pathname === "/api/audio/history/backfill-bpm" && req.method === "POST") {
        const updated = await backfillHistoryBpm(projectRoot);
        json(res, 200, { updated, items: listHistory(projectRoot) });
        return true;
    }

    if (url.pathname === "/api/audio/history/open" && req.method === "POST") {
        if (process.platform !== "win32") {
            json(res, 400, { error: "仅支持在 Windows 上打开目录" });
            return true;
        }
        const body = await readJson(req);
        const slug = typeof body.slug === "string" ? body.slug : "";
        const variant = typeof body.variant === "string" ? body.variant : "root";
        const dir = resolveHistoryDir(projectRoot, slug, variant);
        if (!dir) {
            json(res, 404, { error: "历史成品目录不存在" });
            return true;
        }
        try {
            await new Promise<void>((resolve, reject) => {
                const proc = spawn("explorer.exe", [dir], { detached: true, stdio: "ignore" });
                proc.once("spawn", () => {
                    proc.unref();
                    resolve();
                });
                proc.once("error", reject);
            });
        } catch (err) {
            json(res, 500, { error: err instanceof Error ? err.message : String(err) });
            return true;
        }
        json(res, 200, { ok: true });
        return true;
    }

    if (url.pathname === "/api/audio/history/copy" && req.method === "POST") {
        const body = await readJson(req);
        const slug = typeof body.slug === "string" ? body.slug : "";
        const variant = typeof body.variant === "string" ? body.variant : "root";
        const name = typeof body.name === "string" ? body.name : "";
        const found = resolveHistoryFile(projectRoot, slug, variant, name);
        if (!found) {
            json(res, 404, { error: "历史成品不存在" });
            return true;
        }
        const staged = stageClipboardFile(projectRoot, slug, name, found.abs, found.title, found.outputBpm, found.key);
        await copyFileToClipboard(staged.dest);
        json(res, 200, { ok: true, name: staged.displayName });
        return true;
    }

    if (url.pathname === "/api/audio/history/file" && req.method === "GET") {
        const slug = url.searchParams.get("slug") ?? "";
        const variant = url.searchParams.get("variant") ?? "root";
        const name = url.searchParams.get("name") ?? "";
        const found = resolveHistoryFile(projectRoot, slug, variant, name);
        if (!found) {
            json(res, 404, { error: "历史成品不存在" });
            return true;
        }
        serveAudio(res, found.abs, found.contentType, req.headers.range);
        return true;
    }

    return false;
};
