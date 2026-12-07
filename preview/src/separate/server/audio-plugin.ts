import type { Plugin } from "vite";
import { cleanupWork, killActive } from "./modules/job-queue";
import { handleAnalyzeRoute } from "./routes/analyze-route";
import { handleHistoryRoute } from "./routes/history-route";
import { handleJobRoute } from "./routes/job-route";
import { handleUploadRoute } from "./routes/upload-route";
import { json } from "./shared/http";

// 歌曲分离接口：上传、BPM 测量、批量分离、任务轮询、成品试听
export const audioPlugin = ({ projectRoot }: { projectRoot: string }): Plugin => ({
    name: "vibe-preview-audio",
    apply: "serve",
    configureServer(server) {
        cleanupWork(projectRoot);

        server.middlewares.use(async (req, res, next) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (!url.pathname.startsWith("/api/audio")) return next();

            try {
                const ctx = { req, res, url, projectRoot };
                if (await handleUploadRoute(ctx)) return;
                if (await handleAnalyzeRoute(ctx)) return;
                if (await handleJobRoute(ctx)) return;
                if (await handleHistoryRoute(ctx)) return;
                json(res, 404, { error: "未知接口" });
            } catch (err) {
                json(res, 500, { error: err instanceof Error ? err.message : String(err) });
            }
        });

        server.httpServer?.once("close", () => {
            killActive();
        });
        process.once("exit", killActive);
    },
});
