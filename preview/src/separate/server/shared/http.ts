import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_JSON_BODY } from "./constants";

export type RouteContext = {
    req: IncomingMessage;
    res: ServerResponse;
    url: URL;
    projectRoot: string;
};

export const json = (res: ServerResponse, code: number, data: unknown) => {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
};

export const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
        let size = 0;
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_JSON_BODY) {
                reject(new Error("请求体过大"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            try {
                const raw = Buffer.concat(chunks).toString("utf8");
                resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
            } catch {
                reject(new Error("请求体不是合法 JSON"));
            }
        });
        req.on("error", reject);
    });

export const saveUpload = (req: IncomingMessage, dest: string, maxBytes: number): Promise<number> =>
    new Promise((resolve, reject) => {
        const stream = fs.createWriteStream(dest);
        let size = 0;
        let settled = false;
        const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            stream.destroy();
            reject(err);
        };
        req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
                fail(new Error("文件超过 300MB 上限"));
                req.destroy();
                return;
            }
            if (!stream.write(chunk)) {
                req.pause();
                stream.once("drain", () => req.resume());
            }
        });
        req.on("end", () => {
            if (settled) return;
            stream.end(() => {
                settled = true;
                resolve(size);
            });
        });
        req.on("error", fail);
        stream.on("error", fail);
    });

export const serveAudio = (res: ServerResponse, file: string, contentType: string, range: string | undefined) => {
    const stat = fs.statSync(file);
    const total = stat.size;
    const head = { "Content-Type": contentType, "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
    if (!range) {
        res.writeHead(200, { ...head, "Content-Length": total });
        fs.createReadStream(file).pipe(res);
        return;
    }
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    let start = match?.[1] ? Number(match[1]) : 0;
    let end = match?.[2] ? Number(match[2]) : total - 1;
    if (!Number.isFinite(start) || start < 0) start = 0;
    if (!Number.isFinite(end) || end >= total) end = total - 1;
    if (start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        res.end();
        return;
    }
    res.writeHead(206, { ...head, "Content-Range": `bytes ${start}-${end}/${total}`, "Content-Length": end - start + 1 });
    fs.createReadStream(file, { start, end }).pipe(res);
};
