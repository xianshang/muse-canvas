import express, { type Express, type Response } from "express";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { buffer as streamToBuffer } from "node:stream/consumers";
import { ZodError, z } from "zod";
import type { FsStorage } from "../storage/fs-storage.js";
import type { ProviderManager } from "../providers/manager.js";
import { ProviderError } from "../providers/types.js";
import {
    ASSET_CATEGORIES,
    LICENSE_STATUSES,
    type AssetLicenseStatus,
    type StudioAssetCategory,
    type StudioAssetService,
} from "../studio/assets.js";
import type { PromptLibraryService } from "../studio/prompts.js";
import type { StoryboardService } from "../studio/storyboard.js";
import { GateBlockedError, type AgentOrchestratorService } from "../studio/orchestrator.js";
import type { SoundChannelService } from "../studio/audio.js";
import { checkFfmpegHealth } from "../video/ffmpeg.js";

export interface StudioServices {
    storage: FsStorage;
    providers: ProviderManager;
    assets: StudioAssetService;
    prompts: PromptLibraryService;
    storyboard: StoryboardService;
    orchestrator: AgentOrchestratorService;
    audio: SoundChannelService;
}

function handleStudioError(res: Response, error: unknown) {
    if (error instanceof ZodError) {
        return void res.status(400).json({
            ok: false,
            error: {
                code: "VALIDATION_ERROR",
                message: error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
            },
        });
    }
    if (error instanceof GateBlockedError) {
        return void res.status(409).json({
            ok: false,
            error: { code: "GATE_BLOCKED", gate: error.gate, message: error.message },
        });
    }
    if (error instanceof ProviderError) {
        return void res.status(error.httpStatus && error.httpStatus >= 400 ? error.httpStatus : 502).json({
            ok: false,
            error: { code: `PROVIDER_${error.category.toUpperCase()}`, category: error.category, message: error.message },
        });
    }
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.endsWith("_NOT_FOUND") || msg.includes("NOT_FOUND:")) {
        return void res.status(404).json({ ok: false, error: { code: "NOT_FOUND", message: msg } });
    }
    res.status(500).json({ ok: false, error: { code: "STUDIO_ERROR", message: msg } });
}

async function sendFileWithRange(req: express.Request, res: Response, filePath: string, mimeType: string) {
    const info = await stat(filePath);
    res.setHeader("Content-Type", mimeType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const range = req.headers.range;
    if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match) return void res.status(416).setHeader("Content-Range", `bytes */${info.size}`).end();
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
        if (start > end || start >= info.size) return void res.status(416).setHeader("Content-Range", `bytes */${info.size}`).end();
        res.status(206);
        res.setHeader("Content-Range", `bytes ${start}-${end}/${info.size}`);
        res.setHeader("Content-Length", String(end - start + 1));
        await pipeline(createReadStream(filePath, { start, end }), res);
        return;
    }
    res.setHeader("Content-Length", String(info.size));
    await pipeline(createReadStream(filePath), res);
}

export function mountStudio(app: Express, services: StudioServices) {
    const jsonParser = express.json({ limit: "60mb" });
    const { storage, providers, assets, prompts, storyboard, orchestrator, audio } = services;

    // ─── 工作台总览状态 ────────────────────────────────────────────────────────
    app.get("/api/studio/overview", async (_req, res) => {
        try {
            const [ffmpeg, capabilities] = await Promise.all([
                checkFfmpegHealth(),
                Promise.resolve(providers.getCachedCapabilities() ?? (await providers.probeActiveProvider())),
            ]);
            res.json({
                ok: true,
                stats: storage.studioDb.getStats(),
                cas: storage.cas.getStats(),
                provider: providers.getPublicConfig(),
                capabilities,
                ffmpeg,
            });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    // ─── Provider 适配层（单账号/显式配置，无多账号轮换） ────────────────────────
    app.get("/api/studio/provider", async (_req, res) => {
        try {
            const capabilities = providers.getCachedCapabilities() ?? (await providers.probeActiveProvider());
            res.json({ ok: true, config: providers.getPublicConfig(), capabilities });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.patch("/api/studio/provider", jsonParser, async (req, res) => {
        try {
            const result = await providers.updateConfig(req.body ?? {});
            res.json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/provider/probe", async (_req, res) => {
        try {
            const capabilities = await providers.probeActiveProvider();
            res.json({ ok: true, config: providers.getPublicConfig(), capabilities });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    // ─── 幂等任务队列（含失败分类与单条重试） ───────────────────────────────────
    app.get("/api/studio/tasks", (req, res) => {
        const projectId = typeof req.query.projectId === "string" ? req.query.projectId : undefined;
        const status = typeof req.query.status === "string" ? req.query.status : undefined;
        res.json({ ok: true, tasks: providers.listTasks({ projectId, status }) });
    });

    app.post("/api/studio/tasks", jsonParser, async (req, res) => {
        try {
            const parsed = z
                .object({
                    idempotencyKey: z.string().trim().optional(),
                    projectId: z.string().trim().optional(),
                    canvasProjectId: z.string().trim().optional(),
                    shotId: z.string().trim().optional(),
                    kind: z.enum(["text", "image", "video"]),
                    model: z.string().trim().optional(),
                    prompt: z.string().trim().min(1),
                    params: z.record(z.unknown()).optional(),
                    referenceAssetIds: z.array(z.string()).optional(),
                    sync: z.boolean().default(true),
                })
                .parse(req.body);

            const result = await providers.submitTask(
                {
                    ...parsed,
                    resolveReferences: (ids) => assets.loadReferenceImages(ids),
                    onBinaryOutput: async (items) => {
                        const savedIds: string[] = [];
                        for (const item of items) {
                            const saved = await assets.saveAssetFromBuffer(item.buffer, item.mimeType, {
                                category: parsed.kind === "video" ? "video" : "image",
                                name: `${parsed.kind === "video" ? "视频生成" : "图像生成"} · ${parsed.prompt.slice(0, 16)}`,
                                prompt: item.prompt,
                                references: parsed.referenceAssetIds ?? [],
                                sourceTaskId: item.taskId,
                                tags: [parsed.kind, "任务队列产出"],
                            });
                            savedIds.push(saved.id);
                        }
                        return savedIds;
                    },
                },
                { sync: parsed.sync },
            );
            res.status(result.deduplicated ? 200 : 201).json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/tasks/:taskId/retry", async (req, res) => {
        try {
            const task = await providers.retryTask(req.params.taskId, {
                resolveReferences: (ids) => assets.loadReferenceImages(ids),
                onBinaryOutput: async (items) => {
                    const savedIds: string[] = [];
                    for (const item of items) {
                        const saved = await assets.saveAssetFromBuffer(item.buffer, item.mimeType, {
                            category: item.mimeType.startsWith("video/") ? "video" : "image",
                            name: `单条重试产出 · ${item.prompt.slice(0, 14)}`,
                            prompt: item.prompt,
                            sourceTaskId: item.taskId,
                            tags: ["重试产出"],
                        });
                        savedIds.push(saved.id);
                    }
                    return savedIds;
                },
            });
            if (!task) return void res.status(404).json({ ok: false, error: { code: "TASK_NOT_FOUND", message: "任务不存在" } });
            res.json({ ok: true, task });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/tasks/:taskId/cancel", async (req, res) => {
        try {
            const task = await providers.cancelTask(req.params.taskId);
            if (!task) return void res.status(404).json({ ok: false, error: { code: "TASK_NOT_FOUND", message: "任务不存在" } });
            res.json({ ok: true, task });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    // ─── 模块 1：画布 & 分镜道（双向投影视图） ──────────────────────────────────
    app.get("/api/studio/projects", (_req, res) => {
        res.json({ ok: true, projects: storyboard.listProjects() });
    });

    app.post("/api/studio/projects", jsonParser, async (req, res) => {
        try {
            const project = await storyboard.createProject(req.body);
            res.status(201).json({ ok: true, project });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.get("/api/studio/projects/:projectId/storyboard", async (req, res) => {
        try {
            const data = await storyboard.syncFromCanvas(req.params.projectId);
            res.json({ ok: true, ...data });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/shots", jsonParser, async (req, res) => {
        try {
            const shot = await storyboard.upsertShot(req.params.projectId, req.body);
            res.status(201).json({ ok: true, shot });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.patch("/api/studio/projects/:projectId/shots/:shotId", jsonParser, async (req, res) => {
        try {
            const shot = await storyboard.upsertShot(req.params.projectId, { ...req.body, id: req.params.shotId });
            res.json({ ok: true, shot });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/shots/reorder", jsonParser, async (req, res) => {
        try {
            const { shotIds } = z.object({ shotIds: z.array(z.string().min(1)) }).parse(req.body);
            const shots = await storyboard.reorderShots(req.params.projectId, shotIds);
            res.json({ ok: true, shots });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.delete("/api/studio/projects/:projectId/shots/:shotId", async (req, res) => {
        try {
            const ok = await storyboard.deleteShot(req.params.projectId, req.params.shotId);
            if (!ok) return void res.status(404).json({ ok: false, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } });
            res.json({ ok: true });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/sync-canvas", async (req, res) => {
        try {
            const doc = await storyboard.syncToCanvas(req.params.projectId);
            res.json({ ok: true, canvasProjectId: doc.id, nodeCount: doc.nodes.length, edgeCount: doc.connections.length });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    // ─── 模块 2：Agent 编排创作流水线（四道人工确认闸门） ────────────────────────
    app.get("/api/studio/pipelines", (_req, res) => {
        res.json({ ok: true, pipelines: orchestrator.listPipelines() });
    });

    app.post("/api/studio/pipelines", jsonParser, async (req, res) => {
        try {
            const result = await orchestrator.startPipeline(req.body);
            res.status(201).json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.get("/api/studio/pipelines/:pipelineId", (req, res) => {
        const detail = orchestrator.getPipelineDetail(req.params.pipelineId);
        if (!detail) return void res.status(404).json({ ok: false, error: { code: "PIPELINE_NOT_FOUND", message: "创作流水线不存在" } });
        res.json({ ok: true, ...detail });
    });

    app.post("/api/studio/pipelines/:pipelineId/approve-gate", jsonParser, async (req, res) => {
        try {
            const pipeline = await orchestrator.approveGate(req.params.pipelineId, req.body);
            res.json({ ok: true, pipeline });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/pipelines/:pipelineId/generate-casting", async (req, res) => {
        try {
            const result = await orchestrator.generateCastingAssets(req.params.pipelineId);
            res.json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/pipelines/:pipelineId/run-images", async (req, res) => {
        try {
            const result = await orchestrator.runBatchImages(req.params.pipelineId);
            res.json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/pipelines/:pipelineId/run-videos", async (req, res) => {
        try {
            const result = await orchestrator.runBatchVideos(req.params.pipelineId);
            res.json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/pipelines/:pipelineId/continue", jsonParser, async (req, res) => {
        try {
            const { idea } = z.object({ idea: z.string().default("") }).parse(req.body ?? {});
            const result = await orchestrator.continueEpisode(req.params.pipelineId, idea);
            res.status(201).json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    // ─── 模块 3：本地资产库（内容寻址去重 + 角色定妆锁版） ────────────────────────
    app.get("/api/studio/assets", (req, res) => {
        const category = typeof req.query.category === "string" ? req.query.category : undefined;
        const search = typeof req.query.search === "string" ? req.query.search : undefined;
        const lockedOnly = req.query.locked === "1" || req.query.locked === "true";
        res.json({
            ok: true,
            assets: assets.listAssets({ category, search, lockedOnly }),
            cas: storage.cas.getStats(),
            categories: ASSET_CATEGORIES,
            licenseStatuses: LICENSE_STATUSES,
        });
    });

    app.post("/api/studio/assets/upload", async (req, res) => {
        try {
            const contentType = req.headers["content-type"] ?? "application/octet-stream";
            if (contentType.includes("application/json")) {
                await new Promise<void>((resolve, reject) => jsonParser(req, res, (err) => (err ? reject(err) : resolve())));
                const parsed = z
                    .object({
                        name: z.string().trim().min(1),
                        category: z.enum(ASSET_CATEGORIES).default("image"),
                        mimeType: z.string().default("image/png"),
                        base64: z.string().min(1),
                        tags: z.array(z.string()).default([]),
                        parentAssetId: z.string().optional(),
                        prompt: z.string().default(""),
                        licenseStatus: z.enum(LICENSE_STATUSES).default("self_owned"),
                        sourceNote: z.string().default(""),
                        lockImmediately: z.boolean().default(false),
                    })
                    .parse(req.body);
                const rawB64 = parsed.base64.includes(",") ? parsed.base64.split(",").pop()! : parsed.base64;
                const buf = Buffer.from(rawB64, "base64");
                const asset = await assets.saveAssetFromBuffer(buf, parsed.mimeType, parsed);
                res.status(201).json({ ok: true, asset, deduplicated: Boolean(asset.deduplicated) });
                return;
            }
            const buf = await streamToBuffer(req);
            const name = typeof req.headers["x-file-name"] === "string" ? decodeURIComponent(req.headers["x-file-name"]) : "本地上传资产";
            const category = (typeof req.query.category === "string" && ASSET_CATEGORIES.includes(req.query.category as StudioAssetCategory)
                ? req.query.category
                : contentType.startsWith("audio/")
                  ? "bgm"
                  : contentType.startsWith("video/")
                    ? "video"
                    : "image") as StudioAssetCategory;
            const licenseStatus = (typeof req.query.licenseStatus === "string" && LICENSE_STATUSES.includes(req.query.licenseStatus as AssetLicenseStatus)
                ? req.query.licenseStatus
                : "self_owned") as AssetLicenseStatus;
            const tags = typeof req.query.tags === "string" ? req.query.tags.split(/[\s,，]+/).filter(Boolean) : [];
            const parentAssetId = typeof req.query.parentAssetId === "string" ? req.query.parentAssetId : undefined;
            const sourceNote = typeof req.query.sourceNote === "string" ? req.query.sourceNote : "";

            const asset = await assets.saveAssetFromBuffer(buf, contentType, {
                name,
                category,
                tags,
                parentAssetId,
                licenseStatus,
                sourceNote,
            });
            res.status(201).json({ ok: true, asset, deduplicated: Boolean(asset.deduplicated) });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.get("/api/studio/assets/:assetId/file", async (req, res) => {
        try {
            const info = assets.getAssetFilePath(req.params.assetId);
            if (!info) return void res.status(404).json({ ok: false, error: { code: "ASSET_NOT_FOUND", message: "资产文件不存在" } });
            await sendFileWithRange(req, res, info.filePath, info.mimeType);
        } catch (error) {
            if (!res.destroyed) handleStudioError(res, error);
        }
    });

    app.patch("/api/studio/assets/:assetId", jsonParser, (req, res) => {
        try {
            const updated = assets.updateMetadata(req.params.assetId, req.body ?? {});
            if (!updated) return void res.status(404).json({ ok: false, error: { code: "ASSET_NOT_FOUND", message: "资产不存在" } });
            res.json({ ok: true, asset: updated });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/assets/:assetId/lock", (req, res) => {
        const updated = assets.lockVersion(req.params.assetId);
        if (!updated) return void res.status(404).json({ ok: false, error: { code: "ASSET_NOT_FOUND", message: "资产不存在" } });
        res.json({ ok: true, asset: updated });
    });

    app.post("/api/studio/assets/:assetId/unlock", (req, res) => {
        const updated = assets.unlockVersion(req.params.assetId);
        if (!updated) return void res.status(404).json({ ok: false, error: { code: "ASSET_NOT_FOUND", message: "资产不存在" } });
        res.json({ ok: true, asset: updated });
    });

    app.post("/api/studio/assets/:assetId/insert-canvas", jsonParser, async (req, res) => {
        try {
            const { canvasProjectId } = z.object({ canvasProjectId: z.string().min(1) }).parse(req.body);
            const result = await assets.insertIntoCanvas(req.params.assetId, canvasProjectId);
            res.json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.delete("/api/studio/assets/:assetId", (req, res) => {
        const ok = assets.deleteAsset(req.params.assetId);
        if (!ok) return void res.status(404).json({ ok: false, error: { code: "ASSET_NOT_FOUND", message: "资产不存在" } });
        res.json({ ok: true });
    });

    // ─── 模块 4：本地提示词库 ────────────────────────────────────────────────────
    app.get("/api/studio/prompts", (req, res) => {
        const category = typeof req.query.category === "string" ? req.query.category : undefined;
        const tag = typeof req.query.tag === "string" ? req.query.tag : undefined;
        const search = typeof req.query.search === "string" ? req.query.search : undefined;
        const requiresReference =
            req.query.requiresReference === "pure" || req.query.requiresReference === "ref"
                ? req.query.requiresReference
                : "all";
        const items = prompts.listPrompts({ category, tag, search, requiresReference });
        const categories = [...new Set(prompts.listPrompts().map((i) => i.category))];
        res.json({ ok: true, items, categories, total: items.length });
    });

    app.post("/api/studio/prompts", jsonParser, (req, res) => {
        try {
            const item = prompts.upsertPrompt(req.body);
            res.status(201).json({ ok: true, item });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.patch("/api/studio/prompts/:promptId", jsonParser, (req, res) => {
        try {
            const item = prompts.upsertPrompt({ ...req.body, id: req.params.promptId });
            res.json({ ok: true, item });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.delete("/api/studio/prompts/:promptId", (req, res) => {
        const ok = prompts.deletePrompt(req.params.promptId);
        if (!ok) return void res.status(404).json({ ok: false, error: { code: "PROMPT_NOT_FOUND", message: "提示词不存在" } });
        res.json({ ok: true });
    });

    app.post("/api/studio/prompts/:promptId/test-records", jsonParser, (req, res) => {
        try {
            const item = prompts.appendTestRecord(req.params.promptId, req.body);
            if (!item) return void res.status(404).json({ ok: false, error: { code: "PROMPT_NOT_FOUND", message: "提示词不存在" } });
            res.json({ ok: true, item });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/prompts/import", jsonParser, (req, res) => {
        try {
            const result = prompts.importJson(req.body);
            res.json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.get("/api/studio/prompts/export", (_req, res) => {
        res.json({ ok: true, ...prompts.exportJson() });
    });

    app.post("/api/studio/prompts/:promptId/insert-canvas", jsonParser, async (req, res) => {
        try {
            const { canvasProjectId, mode } = z
                .object({ canvasProjectId: z.string().min(1), mode: z.enum(["video", "image"]).default("video") })
                .parse(req.body);
            const result = await prompts.insertIntoCanvas(req.params.promptId, canvasProjectId, mode);
            res.json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    // ─── 模块 6：音源频道（BGM/音效/环境声/音色 + 多轨闪避混音 + TTS/ASR） ─────────
    app.get("/api/studio/audio/tracks", (req, res) => {
        const kind = typeof req.query.kind === "string" ? req.query.kind : undefined;
        const licenseStatus = typeof req.query.licenseStatus === "string" ? req.query.licenseStatus : undefined;
        const search = typeof req.query.search === "string" ? req.query.search : undefined;
        res.json({ ok: true, tracks: audio.listTracks({ kind, licenseStatus, search }), mixJobs: audio.listMixJobs() });
    });

    app.post("/api/studio/audio/tracks", jsonParser, async (req, res) => {
        try {
            const track = await audio.registerTrack(req.body);
            res.status(201).json({ ok: true, track });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.delete("/api/studio/audio/tracks/:trackId", (req, res) => {
        const ok = audio.deleteTrack(req.params.trackId);
        if (!ok) return void res.status(404).json({ ok: false, error: { code: "TRACK_NOT_FOUND", message: "音源不存在" } });
        res.json({ ok: true });
    });

    app.post("/api/studio/audio/mix", jsonParser, async (req, res) => {
        try {
            const job = await audio.mixTracks(req.body);
            res.status(job.status === "completed" ? 200 : 500).json({ ok: job.status === "completed", job });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/audio/tts", jsonParser, async (req, res) => {
        try {
            const result = await audio.generateTts(req.body);
            res.status(201).json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/audio/asr", jsonParser, async (req, res) => {
        try {
            const { assetId, language } = z.object({ assetId: z.string().min(1), language: z.string().default("zh") }).parse(req.body);
            const result = await audio.transcribeAsset(assetId, language);
            res.json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });
}
