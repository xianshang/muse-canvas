import express, { type Express, type Response } from "express";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { ZodError, z } from "zod";
import { checkFfmpegHealth, clipSourceSchema, VideoStudioService } from "../video/ffmpeg.js";

function handleVideoError(res: Response, error: unknown) {
    if (error instanceof ZodError) {
        return void res.status(400).json({ ok: false, error: { code: "VALIDATION_ERROR", message: error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") } });
    }
    if (error instanceof Error && (error.message.startsWith("UPLOAD_NOT_FOUND:") || error.message.startsWith("ASSET_NOT_FOUND:"))) {
        return void res.status(404).json({ ok: false, error: { code: "SOURCE_NOT_FOUND", message: error.message } });
    }
    res.status(500).json({ ok: false, error: { code: "VIDEO_ERROR", message: error instanceof Error ? error.message : String(error) } });
}

export function mountVideo(app: Express, video: VideoStudioService) {
    const jsonParser = express.json({ limit: "60mb" });

    app.get("/api/video/health", async (_req, res) => {
        res.json({ ok: true, ...(await checkFfmpegHealth()) });
    });

    app.get("/api/video/assets", async (_req, res) => {
        try {
            res.json({ ok: true, ...(await video.listWorkspaceAssets()) });
        } catch (error) {
            handleVideoError(res, error);
        }
    });

    app.get("/api/video/presets", (_req, res) => {
        res.json({ ok: true, presets: video.listPresets() });
    });

    // 支持直接二进制流上传（Header: content-type + x-file-name）或 JSON base64 上传
    app.post("/api/video/upload", async (req, res) => {
        try {
            const contentType = req.headers["content-type"] ?? "application/octet-stream";
            if (contentType.includes("application/json")) {
                await new Promise<void>((resolve, reject) => jsonParser(req, res, (err) => (err ? reject(err) : resolve())));
                const parsed = z.object({
                    filename: z.string().min(1).max(200),
                    mimeType: z.string().min(1).default("video/mp4"),
                    base64: z.string().min(1),
                }).parse(req.body);
                const cleanBase64 = parsed.base64.includes(",") ? parsed.base64.split(",").pop()! : parsed.base64;
                const buffer = Buffer.from(cleanBase64, "base64");
                const record = await video.saveUpload(parsed.filename, parsed.mimeType, buffer);
                res.status(201).json({ ok: true, clip: record });
                return;
            }
            const rawHeaderName = req.headers["x-file-name"];
            const filename = typeof rawHeaderName === "string" && rawHeaderName.trim() ? decodeURIComponent(rawHeaderName.trim()) : "clip.mp4";
            const record = await video.saveUpload(filename, contentType, req);
            res.status(201).json({ ok: true, clip: record });
        } catch (error) {
            handleVideoError(res, error);
        }
    });

    app.delete("/api/video/uploads/:fileId", async (req, res) => {
        const deleted = await video.deleteUpload(req.params.fileId);
        if (!deleted) return void res.status(404).json({ ok: false, error: { code: "UPLOAD_NOT_FOUND", message: "上传片段不存在。" } });
        res.json({ ok: true });
    });

    app.post("/api/video/probe", jsonParser, async (req, res) => {
        try {
            const source = clipSourceSchema.parse(req.body?.source ?? req.body);
            const probe = await video.probeSource(source);
            res.json({ ok: true, probe });
        } catch (error) {
            handleVideoError(res, error);
        }
    });

    app.post("/api/video/export", jsonParser, async (req, res) => {
        try {
            const syncQuery = req.query.sync === "true" || req.query.sync === "1";
            const payload = syncQuery ? { ...(req.body ?? {}), sync: true } : req.body;
            const job = await video.submitExport(payload);
            const status = job.status === "completed" ? 200 : job.status === "failed" ? 500 : 202;
            res.status(status).json({ ok: job.status !== "failed", job });
        } catch (error) {
            handleVideoError(res, error);
        }
    });

    app.get("/api/video/jobs", (_req, res) => {
        res.json({ ok: true, jobs: video.listJobs() });
    });

    app.get("/api/video/jobs/:jobId", (req, res) => {
        const job = video.getJob(req.params.jobId);
        if (!job) return void res.status(404).json({ ok: false, error: { code: "JOB_NOT_FOUND", message: "导出任务不存在。" } });
        res.json({ ok: true, job });
    });

    app.post("/api/video/jobs/:jobId/cancel", (req, res) => {
        const job = video.cancelJob(req.params.jobId);
        if (!job) return void res.status(404).json({ ok: false, error: { code: "JOB_NOT_FOUND", message: "导出任务不存在。" } });
        res.json({ ok: true, job });
    });

    app.delete("/api/video/jobs/:jobId", async (req, res) => {
        const deleted = await video.deleteJob(req.params.jobId);
        if (!deleted) return void res.status(404).json({ ok: false, error: { code: "JOB_NOT_FOUND", message: "导出任务不存在。" } });
        res.json({ ok: true });
    });

    // 支持 HTTP Range 的成片流式播放与下载
    app.get("/api/video/exports/:jobId/file", async (req, res) => {
        const job = video.getJob(req.params.jobId);
        const filePath = video.getExportFilePath(req.params.jobId);
        if (!job || !filePath) {
            return void res.status(404).json({ ok: false, error: { code: "EXPORT_NOT_READY", message: "成片文件不存在或尚未完成导出。" } });
        }
        try {
            const info = await stat(filePath);
            const mime = job.format === "webm" ? "video/webm" : "video/mp4";
            res.setHeader("Content-Type", mime);
            res.setHeader("Accept-Ranges", "bytes");
            res.setHeader("X-Content-Type-Options", "nosniff");
            if (req.query.download === "1" || req.query.download === "true") {
                const safeTitle = encodeURIComponent(`${job.title || job.id}.${job.format}`);
                res.setHeader("Content-Disposition", `attachment; filename="${job.id}.${job.format}"; filename*=UTF-8''${safeTitle}`);
            }

            const range = req.headers.range;
            if (range) {
                const match = /^bytes=(\d*)-(\d*)$/.exec(range);
                if (!match) {
                    res.status(416).setHeader("Content-Range", `bytes */${info.size}`).end();
                    return;
                }
                const start = match[1] ? Number(match[1]) : 0;
                const end = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
                if (start > end || start >= info.size) {
                    res.status(416).setHeader("Content-Range", `bytes */${info.size}`).end();
                    return;
                }
                res.status(206);
                res.setHeader("Content-Range", `bytes ${start}-${end}/${info.size}`);
                res.setHeader("Content-Length", String(end - start + 1));
                await pipeline(createReadStream(filePath, { start, end }), res);
                return;
            }

            res.setHeader("Content-Length", String(info.size));
            await pipeline(createReadStream(filePath), res);
        } catch (error) {
            if (!res.destroyed) handleVideoError(res, error);
        }
    });
}
