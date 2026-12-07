import { json, readJson, type RouteContext } from "../shared/http";
import { detectBpm } from "../modules/analyze";
import { isValidUploadId } from "../modules/upload";

export const handleAnalyzeRoute = async ({ req, res, url, projectRoot }: RouteContext): Promise<boolean> => {
    if (url.pathname !== "/api/audio/bpm" || req.method !== "POST") return false;
    const body = await readJson(req);
    const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
    if (!isValidUploadId(uploadId)) {
        json(res, 400, { error: "非法 uploadId" });
        return true;
    }
    const result = await detectBpm(projectRoot, uploadId);
    json(res, 200, {
        bpm: Number(result.bpm.toFixed(2)),
        candidates: result.candidates.map((value) => Number(value.toFixed(2))),
        key: result.key,
        keyLabel: result.keyLabel,
        keyScore: result.keyScore,
    });
    return true;
};
