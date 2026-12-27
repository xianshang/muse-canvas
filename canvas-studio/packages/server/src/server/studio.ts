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
import { buildLockedRegeneratePlan, type ContinuationInfo, type LockedRegeneratePlan, type ShotVideoMode } from "../studio/regenerate.js";
import { ContinuationBlockedError, ContinuationService } from "../studio/continuation.js";
import { ShotQcError, ShotQcService } from "../studio/qc.js";
import { buildFeedbackRerollPrompt } from "../video/video-qc.js";
import { mapPromptToShot } from "../studio/prompt-apply.js";
import { GateBlockedError, type AgentOrchestratorService } from "../studio/orchestrator.js";
import type { SoundChannelService } from "../studio/audio.js";
import {
    IntakeSecurityError,
    StudioIntakeService,
    type IntakeFileInput,
    type IntakeMode,
} from "../studio/intake.js";
import { StudioAssistantService } from "../studio/assistant.js";
import { StudioChatError } from "../studio/chat.js";
import { checkFfmpegHealth } from "../video/ffmpeg.js";
import {
    CharacterProfileError,
    CharacterService,
    buildCharacterProfileDraft,
    describeShotCharacterVersions,
    generateCharacterViewsSchema,
    updateCharacterProfileSchema,
    uploadCharacterViewSchema,
} from "../studio/characters.js";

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
    if (error instanceof CharacterProfileError) {
        const notFound = error.code === "PROJECT_NOT_FOUND" || error.code === "CHARACTER_NOT_FOUND" || error.code === "VERSION_NOT_FOUND";
        return void res.status(notFound ? 404 : 409).json({
            ok: false,
            error: {
                code: error.code,
                message: error.message,
                ...(error.extra?.characterName ? { characterName: error.extra.characterName } : {}),
                ...(error.extra?.missingFields ? { missingFields: error.extra.missingFields } : {}),
                ...(error.extra?.characters ? { characters: error.extra.characters } : {}),
            },
        });
    }
    if (error instanceof ContinuationBlockedError) {
        return void res.status(409).json({
            ok: false,
            error: { code: error.code, message: error.message },
        });
    }
    if (error instanceof ShotQcError) {
        const conflict = ["VIDEO_NOT_READY", "VIDEO_ASSET_MISSING", "QC_REQUIRED", "QC_PASSED", "QC_RETRY_LIMIT", "CONFIRM_REQUIRED"].includes(
            error.code,
        );
        return void res.status(conflict ? 409 : 500).json({
            ok: false,
            error: { code: error.code, message: error.message },
        });
    }
    if (error instanceof IntakeSecurityError) {
        return void res.status(400).json({
            ok: false,
            error: { code: error.code, message: error.message },
        });
    }
    if (error instanceof StudioChatError) {
        return void res.status(error.httpStatus).json({
            ok: false,
            error: { code: error.code, message: error.message },
        });
    }
    if (error instanceof ProviderError) {
        return void res.status(error.httpStatus && error.httpStatus >= 400 ? error.httpStatus : 502).json({
            ok: false,
            error: { code: `PROVIDER_${error.category.toUpperCase()}`, category: error.category, message: error.message },
        });
    }
    if (error instanceof Error && error.message === "SHOT_DIALOGUE_EMPTY") {
        return void res.status(400).json({ ok: false, error: { code: "SHOT_DIALOGUE_EMPTY", message: "该分镜没有台词或旁白文本" } });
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
    const intake = new StudioIntakeService(storage, assets, storyboard, orchestrator, audio);
    const assistant = new StudioAssistantService(storage, providers, assets, storyboard, orchestrator, intake);
    const continuation = new ContinuationService(storage, assets, storyboard);
    const qc = new ShotQcService(storage, assets, storyboard);
    const characters = new CharacterService(storage, assets, providers, storyboard);

    const readStreamLimited = async (req: express.Request, maxBytes: number): Promise<Buffer> => {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes) {
                throw new IntakeSecurityError("ZIP_BOMB_REJECTED", `上传体积超过上限（${Math.round(maxBytes / (1024 * 1024))}MB）。`);
            }
            chunks.push(buf);
        }
        return Buffer.concat(chunks);
    };

    // ─── 模块 0：WorkBuddy 智能 5 模式导入（支持 JSON 与 multipart/form-data） ────
    // 左栏「创作助手 · 边问边做」：信息不足先问少量关键问题并给可点选项，齐了推进当前流水线阶段；任何生成都仍需点确认
    app.post("/api/studio/assistant/chat", jsonParser, async (req, res) => {
        try {
            const parsed = z
                .object({
                    text: z.string().max(20000).optional(),
                    projectId: z.string().trim().optional(),
                    conversationId: z.string().trim().max(120).optional(),
                    aspectRatio: z.enum(["9:16", "16:9", "1:1"]).optional(),
                    option: z
                        .object({
                            questionId: z.string().trim().min(1).max(80),
                            optionId: z.string().trim().min(1).max(80),
                        })
                        .optional(),
                })
                .parse(req.body ?? {});
            const result = await assistant.chat({
                text: parsed.text,
                projectId: parsed.projectId || undefined,
                conversationId: parsed.conversationId || undefined,
                aspectRatio: parsed.aspectRatio,
                option: parsed.option,
            });
            res.status(200).json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });
    // 左栏「AI 对话」：由服务端从已配置渠道里解析真实可用的文本分组与模型，前端不再写死 groupId/model
    app.post("/api/studio/chat", jsonParser, async (req, res) => {
        try {
            const parsed = z
                .object({
                    text: z.string().trim().min(1, "请输入要发送的内容").max(8000),
                })
                .parse(req.body ?? {});
            const result = await assistant.directChat({ text: parsed.text });
            res.json({
                ok: true,
                text: result.text,
                model: result.model,
                channelName: result.channelName,
                groupName: result.groupName,
            });
        } catch (error) {
            handleStudioError(res, error);
        }
    });
    app.post("/api/studio/intake", async (req, res) => {
        try {
            const contentType = String(req.headers["content-type"] ?? "");
            let text = "";
            let projectId: string | undefined;
            let title: string | undefined;
            let aspectRatio: "9:16" | "16:9" | "1:1" = "9:16";
            let modeHint: IntakeMode | undefined;
            const files: IntakeFileInput[] = [];

            if (contentType.includes("multipart/form-data")) {
                const rawBuf = await readStreamLimited(req, 120 * 1024 * 1024);
                const webReq = new Request("http://local/api/studio/intake", {
                    method: "POST",
                    headers: { "content-type": contentType },
                    body: new Uint8Array(rawBuf),
                });
                const form = await webReq.formData();
                for (const [key, value] of form.entries()) {
                    if (typeof value === "string") {
                        const v = value.trim();
                        if (!v) continue;
                        if (key === "text" || key === "prompt" || key === "message") text = text ? `${text}\n${v}` : v;
                        else if (key === "projectId") projectId = v;
                        else if (key === "title") title = v;
                        else if (key === "aspectRatio" && (v === "9:16" || v === "16:9" || v === "1:1")) aspectRatio = v;
                        else if (key === "modeHint" && ["idea", "script", "storyboard", "assets", "project_zip"].includes(v)) {
                            modeHint = v as IntakeMode;
                        }
                    } else {
                        const ab = await value.arrayBuffer();
                        files.push({
                            filename: value.name || "uploaded.bin",
                            mimeType: value.type || undefined,
                            buffer: Buffer.from(ab),
                        });
                    }
                }
            } else {
                await new Promise<void>((resolve, reject) => jsonParser(req, res, (err) => (err ? reject(err) : resolve())));
                const parsed = z
                    .object({
                        text: z.string().optional(),
                        projectId: z.string().trim().optional(),
                        title: z.string().trim().max(120).optional(),
                        aspectRatio: z.enum(["9:16", "16:9", "1:1"]).optional(),
                        modeHint: z.enum(["idea", "script", "storyboard", "assets", "project_zip"]).optional(),
                        files: z
                            .array(
                                z.object({
                                    filename: z.string().min(1),
                                    mimeType: z.string().optional(),
                                    base64: z.string().optional(),
                                    content: z.string().optional(),
                                }),
                            )
                            .optional(),
                    })
                    .parse(req.body ?? {});
                text = parsed.text ?? "";
                projectId = parsed.projectId || undefined;
                title = parsed.title || undefined;
                aspectRatio = parsed.aspectRatio ?? "9:16";
                modeHint = parsed.modeHint;
                for (const f of parsed.files ?? []) {
                    let buf: Buffer;
                    if (typeof f.base64 === "string" && f.base64.length > 0) {
                        const cleanB64 = f.base64.includes(",") ? f.base64.split(",").pop()! : f.base64;
                        buf = Buffer.from(cleanB64, "base64");
                    } else {
                        buf = Buffer.from(f.content ?? "", "utf8");
                    }
                    files.push({ filename: f.filename, mimeType: f.mimeType, buffer: buf });
                }
            }

            const result = await intake.processIntake({
                text,
                projectId,
                title,
                aspectRatio,
                modeHint,
                files,
            });
            res.status(201).json({ ok: true, ...result });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    // ─── 三栏创作工作台聚合查询 + 单镜重试 + 资产一键复用 ───────────────────────
    app.get("/api/studio/projects/:projectId/workspace", async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) {
                return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            }
            const pipelines = orchestrator.listPipelines().filter((p) => p.projectId === project.id);
            const pipeline = pipelines[0] ?? null;
            const shots = storyboard.listShots(project.id);
            const tasks = providers.listTasks({ projectId: project.id, limit: 120 });
            const allAssets = assets.listAssets();
            const projectAssetIds = new Set<string>();
            for (const c of project.memory.characters) if (c.assetId) projectAssetIds.add(c.assetId);
            for (const c of project.memory.characters) {
                if (c.mainAssetId) projectAssetIds.add(c.mainAssetId);
                for (const v of c.views ?? []) if (v.assetId) projectAssetIds.add(v.assetId);
            }
            for (const s of project.memory.scenes) if (s.assetId) projectAssetIds.add(s.assetId);
            for (const c of pipeline?.assetPlan?.characters ?? []) if (c.assetId) projectAssetIds.add(c.assetId);
            for (const c of pipeline?.assetPlan?.characters ?? []) {
                if (c.mainAssetId) projectAssetIds.add(c.mainAssetId);
                for (const v of c.views ?? []) if (v.assetId) projectAssetIds.add(v.assetId);
            }
            for (const s of pipeline?.assetPlan?.scenes ?? []) if (s.assetId) projectAssetIds.add(s.assetId);
            const characterVersions = characters.listProjectVersions(project.id);
            for (const v of characterVersions) projectAssetIds.add(v.assetId);
            for (const sh of shots) {
                for (const id of sh.characterAssetIds) projectAssetIds.add(id);
                if (sh.sceneAssetId) projectAssetIds.add(sh.sceneAssetId);
                if (sh.imageAssetId) projectAssetIds.add(sh.imageAssetId);
                if (sh.videoAssetId) projectAssetIds.add(sh.videoAssetId);
                if (sh.audioAssetId) projectAssetIds.add(sh.audioAssetId);
            }
            for (const a of allAssets) {
                const metaProjectId = typeof a.metadata?.projectId === "string" ? a.metadata.projectId : undefined;
                if (metaProjectId === project.id || a.tags.includes(`项目:${project.id}`)) {
                    projectAssetIds.add(a.id);
                }
            }

            const exportRows = storage.studioDb.db
                .prepare("SELECT * FROM video_export_jobs ORDER BY created_at DESC LIMIT 30")
                .all() as Array<Record<string, unknown>>;
            const exportsList = exportRows.map((row) => {
                const payload = JSON.parse(String(row.payload_json || "{}")) as Record<string, unknown>;
                const id = String(row.id);
                const status = String(row.status);
                return {
                    id,
                    projectId: row.project_id ? String(row.project_id) : null,
                    title: String(row.title),
                    status,
                    progress: Number(row.progress ?? 0),
                    stage: String(row.stage ?? ""),
                    format: String(payload.format ?? "mp4"),
                    durationSec: typeof payload.durationSec === "number" ? payload.durationSec : null,
                    outputSizeBytes: typeof payload.outputSizeBytes === "number" ? payload.outputSizeBytes : null,
                    outputUrl: status === "completed" ? `/api/video/exports/${encodeURIComponent(id)}/file` : null,
                    downloadUrl: status === "completed" ? `/api/video/exports/${encodeURIComponent(id)}/file?download=1` : null,
                    createdAt: String(row.created_at),
                };
            });

            res.json({
                ok: true,
                project,
                pipeline,
                shots,
                tasks,
                projectAssetIds: [...projectAssetIds],
                assets: allAssets,
                audioTracks: audio.listTracks(),
                exports: exportsList,
                qcRecords: qc.listProjectRecords(project.id),
                videoChain: await continuation.buildChainStatus(project.id),
                characterVersions,
                shotCharacterVersions: Object.fromEntries(
                    shots.map((sh) => [sh.id, describeShotCharacterVersions(sh, characterVersions)]),
                ),
            });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    // ─── 角色设定卡 / 三视图定妆 / 抽卡版本管理 ─────────────────────────────────
    app.get("/api/studio/projects/:projectId/characters", async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            res.json({
                ok: true,
                characters: characters.listCharacters(project.id),
                versions: characters.listProjectVersions(project.id),
            });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.patch("/api/studio/projects/:projectId/characters/:name", jsonParser, async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const result = await characters.updateProfile(project.id, req.params.name, updateCharacterProfileSchema.parse(req.body ?? {}));
            res.json({
                ok: true,
                project: storyboard.getProject(project.id),
                character: result.character,
                missingFields: result.missingFields,
                versions: characters.listProjectVersions(project.id, req.params.name),
            });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/characters/:name/views", jsonParser, async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const parsed = generateCharacterViewsSchema.parse(req.body ?? {});
            const result = await characters.generateViews(project.id, req.params.name, parsed);
            res.json({
                ok: true,
                project: storyboard.getProject(project.id),
                character: result.character,
                versions: result.versions,
                createdVersionIds: result.createdVersionIds,
                tasks: result.tasks,
            });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/characters/:name/views/upload", jsonParser, async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const result = await characters.uploadView(project.id, req.params.name, uploadCharacterViewSchema.parse(req.body ?? {}));
            res.status(201).json({
                ok: true,
                project: storyboard.getProject(project.id),
                character: result.character,
                version: result.version,
                versions: result.versions,
            });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/characters/:name/versions/:versionId/main", jsonParser, async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const parsed = z.object({ lock: z.boolean().optional() }).parse(req.body ?? {});
            const result = await characters.setMainVersion(project.id, req.params.name, req.params.versionId, { lock: parsed.lock });
            res.json({
                ok: true,
                project: storyboard.getProject(project.id),
                character: result.character,
                version: result.version,
                versions: result.versions,
                shots: storyboard.listShots(project.id),
            });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/characters/:name/versions/:versionId/eliminate", async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const result = await characters.eliminateVersion(project.id, req.params.name, req.params.versionId);
            res.json({ ok: true, character: result.character, version: result.version, versions: result.versions });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/characters/:name/versions/:versionId/restore", async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const result = await characters.restoreVersion(project.id, req.params.name, req.params.versionId);
            res.json({ ok: true, character: result.character, version: result.version, versions: result.versions });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/shots/:shotId/regenerate", jsonParser, async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const shot = storyboard.getShot(req.params.shotId);
            if (!shot || shot.projectId !== project.id) {
                return void res.status(404).json({ ok: false, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } });
            }
            const { kind, videoMode } = z
                .object({
                    kind: z.enum(["image", "video"]),
                    videoMode: z.enum(["standard", "extend", "edit"]).optional(),
                })
                .parse(req.body ?? {});
            // 固定参考重抽：锁定角色/场景（+ 视频首帧/可选尾帧），保持原提示词、画幅、时长与参考顺序；
            // 视频路径若配置了续接上一镜，则改用续集链计划（上一镜成片 extend 或上一镜尾帧作首帧 + 连续性约束）
            let plan: LockedRegeneratePlan;
            let contInfo: ContinuationInfo | null = null;
            if (kind === "video") {
                const prepared = await continuation.prepareVideoPlan(shot, videoMode as ShotVideoMode | undefined);
                plan = prepared.plan;
                contInfo = prepared.continuation;
            } else {
                plan = buildLockedRegeneratePlan(shot, kind, videoMode as ShotVideoMode | undefined, storyboard.buildReferenceContext(project.id));
            }
            const refIds = plan.referenceAssetIds;

            const { task } = await providers.submitTask(
                {
                    idempotencyKey: `retry:${project.id}:${shot.id}:${kind}:${Date.now()}`,
                    projectId: project.id,
                    canvasProjectId: project.canvasProjectId,
                    nodeId: shot.canvasNodeId,
                    shotId: shot.id,
                    kind,
                    prompt: plan.prompt,
                    params: plan.params,
                    referenceAssetIds: refIds,
                    resolveReferences: (ids) => assets.loadReferenceImages(ids),
                    onBinaryOutput: async (items) => {
                        const ids: string[] = [];
                        for (const item of items) {
                            const saved = await assets.saveAssetFromBuffer(item.buffer, item.mimeType, {
                                category: kind === "video" ? "video" : "image",
                                name: `E${shot.episode}S${shot.scene}-镜${shot.shot} ${kind === "video" ? "视频重抽" : "分镜重绘"}`,
                                tags: [
                                    `项目:${project.id}`,
                                    kind === "video" ? "分镜视频" : "分镜图",
                                    "单镜重试",
                                    "固定参考重抽",
                                    ...(contInfo ? ["续集链", contInfo.mode === "extend" ? "成片续拍" : "尾帧首帧"] : []),
                                ],
                                prompt: item.prompt,
                                references: refIds,
                                sourceTaskId: item.taskId,
                                sourceNote: contInfo
                                    ? `分镜 ${shot.title} 续接上一镜「${contInfo.fromShotTitle}」重抽（${contInfo.mode}）+ 连续性约束`
                                    : `分镜 ${shot.title} 固定角色/场景/首帧参考重抽（保持原提示词/画幅/时长/参考顺序，不承诺 seed 确定性）`,
                                metadata: {
                                    projectId: project.id,
                                    shotId: shot.id,
                                    ...(contInfo
                                        ? {
                                              continuationMode: contInfo.mode,
                                              continueFromShotId: contInfo.fromShotId,
                                              continueFromVideoAssetId: contInfo.fromVideoAssetId,
                                          }
                                        : {}),
                                },
                                ...(kind === "video" && shot.videoAssetId ? { parentAssetId: shot.videoAssetId } : {}),
                            });
                            ids.push(saved.id);
                            await storyboard.upsertShot(project.id, {
                                ...shot,
                                ...(kind === "video"
                                    ? { videoAssetId: saved.id, status: "video_ready" as const }
                                    : { imageAssetId: saved.id, status: shot.videoAssetId ? ("video_ready" as const) : ("image_ready" as const) }),
                            });
                        }
                        return ids;
                    },
                },
                { sync: true },
            );
            let qcRecord = null;
            if (kind === "video" && task.status === "completed") {
                try {
                    qcRecord = await qc.analyzeShot({
                        projectId: project.id,
                        shotId: shot.id,
                        generationKind: "regenerate",
                        taskId: task.id,
                        promptUsed: plan.prompt,
                    });
                } catch {
                    qcRecord = null;
                }
            }
            await storyboard.syncToCanvas(project.id);
            res.json({
                ok: true,
                shot: storyboard.getShot(shot.id),
                task,
                lockedReferences: plan.lockedReferences,
                qc: qcRecord,
                continuation: contInfo,
                characterVersionRefs: describeShotCharacterVersions(
                    storyboard.getShot(shot.id) ?? shot,
                    characters.listProjectVersions(project.id),
                ),
            });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/attach-asset", jsonParser, async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const parsed = z
                .object({
                    assetId: z.string().min(1),
                    shotId: z.string().optional(),
                })
                .parse(req.body ?? {});
            const asset = assets.getAsset(parsed.assetId);
            if (!asset) return void res.status(404).json({ ok: false, error: { code: "ASSET_NOT_FOUND", message: "资产不存在" } });

            const shots = storyboard.listShots(project.id);
            let message = "";

            if (asset.category === "character") {
                const chars = [...project.memory.characters];
                const existing = chars.find((c) => c.assetId === asset.id || c.name === asset.name);
                if (existing) {
                    existing.assetId = asset.id;
                    existing.mainAssetId = asset.id;
                    existing.locked = asset.locked;
                } else {
                    chars.push({
                        name: asset.name,
                        role: "复用定妆",
                        description: asset.prompt || `复用角色定妆：${asset.name}`,
                        assetId: asset.id,
                        mainAssetId: asset.id,
                        locked: asset.locked,
                        profile: buildCharacterProfileDraft(asset.name, "复用定妆"),
                        profileConfirmed: false,
                        profileLocked: false,
                        profileDraft: true,
                        views: [],
                    });
                }
                storyboard.updateProjectMemory(project.id, { characters: chars });
                const targetShots = parsed.shotId ? shots.filter((s) => s.id === parsed.shotId) : shots;
                for (const s of targetShots) {
                    const nextIds = [...new Set([...s.characterAssetIds, asset.id])];
                    await storyboard.upsertShot(project.id, { ...s, characterAssetIds: nextIds });
                }
                message = `已将角色定妆「${asset.name}」绑定到${parsed.shotId ? "当前分镜" : `全部 ${targetShots.length} 条分镜`}。`;
            } else if (asset.category === "scene") {
                const scenes = [...project.memory.scenes];
                if (!scenes.some((s) => s.assetId === asset.id)) {
                    scenes.push({ name: asset.name, description: asset.prompt || `复用场景：${asset.name}`, assetId: asset.id });
                }
                storyboard.updateProjectMemory(project.id, { scenes });
                const targetShots = parsed.shotId ? shots.filter((s) => s.id === parsed.shotId) : shots;
                for (const s of targetShots) {
                    await storyboard.upsertShot(project.id, { ...s, sceneAssetId: asset.id });
                }
                message = `已将场景「${asset.name}」绑定到项目分镜。`;
            } else if (asset.category === "image" || asset.category === "video") {
                const target = parsed.shotId
                    ? shots.find((s) => s.id === parsed.shotId)
                    : shots.find((s) => (asset.category === "video" ? !s.videoAssetId : !s.imageAssetId)) ?? shots[0];
                if (target) {
                    await storyboard.upsertShot(project.id, {
                        ...target,
                        ...(asset.category === "video"
                            ? { videoAssetId: asset.id, status: "video_ready" as const }
                            : { imageAssetId: asset.id, status: target.videoAssetId ? ("video_ready" as const) : ("image_ready" as const) }),
                    });
                    message = `已将「${asset.name}」应用到分镜「${target.title}」。`;
                } else {
                    await storyboard.upsertShot(project.id, {
                        episode: 1,
                        scene: 1,
                        shot: 1,
                        title: asset.name,
                        prompt: asset.prompt || `复用资产「${asset.name}」`,
                        aspectRatio: project.aspectRatio,
                        ...(asset.category === "video"
                            ? { videoAssetId: asset.id, status: "video_ready" as const }
                            : { imageAssetId: asset.id, status: "image_ready" as const }),
                    });
                    message = `已基于「${asset.name}」新建分镜卡片。`;
                }
            } else if (asset.category === "bgm" || asset.category === "voice" || asset.category === "sfx" || asset.category === "ambience") {
                const target = parsed.shotId ? shots.find((s) => s.id === parsed.shotId) : shots[0];
                if (target) {
                    await storyboard.upsertShot(project.id, { ...target, audioAssetId: asset.id });
                }
                message = `已将音频「${asset.name}」挂接到当前项目音轨。`;
            } else {
                await assets.insertIntoCanvas(asset.id, project.canvasProjectId);
                message = `已将「${asset.name}」插入项目无限画布。`;
            }

            await storyboard.syncToCanvas(project.id);
            res.json({ ok: true, message, shots: storyboard.listShots(project.id), project: storyboard.getProject(project.id) });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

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
            const existing = storyboard.getShot(req.params.shotId);
            if (!existing || existing.projectId !== req.params.projectId) {
                return void res.status(404).json({ ok: false, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } });
            }
            // 合并已有字段，避免部分 PATCH 时被 schema 默认值覆盖（例如续接配置、提示词、参考绑定）
            const shot = await storyboard.upsertShot(req.params.projectId, { ...existing, ...req.body, id: req.params.shotId });
            res.json({ ok: true, shot });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    // ─── 续集链：整集连续续接配置、链条状态、镜头级质检与带反馈重抽 ──────────────────
    app.patch("/api/studio/projects/:projectId/continuation", jsonParser, async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const body = z
                .object({
                    episode: z.number().int().min(1).max(99),
                    enabled: z.boolean(),
                    mode: z.enum(["extend", "last_frame"]).optional(),
                })
                .parse(req.body ?? {});
            const current = new Set<number>(project.memory.continuousEpisodes ?? []);
            if (body.enabled) current.add(body.episode);
            else current.delete(body.episode);
            const updated = storyboard.updateProjectMemory(project.id, {
                continuousEpisodes: [...current].sort((a, b) => a - b),
                ...(body.mode ? { continuousEpisodeMode: body.mode } : {}),
            });
            res.json({ ok: true, project: updated });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.get("/api/studio/projects/:projectId/video-chain", async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const ep = typeof req.query.episode === "string" && req.query.episode.trim() ? Number(req.query.episode) : undefined;
            const chain = await continuation.buildChainStatus(project.id, Number.isFinite(ep) ? ep : undefined);
            res.json({ ok: true, chain, continuousEpisodes: project.memory.continuousEpisodes ?? [], mode: project.memory.continuousEpisodeMode ?? "extend" });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    // ─── 旁白/台词固定 TTS 音色：项目级旁白音色 + 角色固定音色 ────────────────────
    app.patch("/api/studio/projects/:projectId/voice", jsonParser, async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const body = z
                .object({
                    ttsVoice: z.string().trim().max(80).nullable().optional(),
                    qcMaxRetries: z.number().int().min(1).max(5).optional(),
                    characters: z
                        .array(
                            z.object({
                                name: z.string().trim().min(1),
                                voice: z.string().trim().max(80).nullable().optional(),
                            }),
                        )
                        .optional(),
                })
                .parse(req.body ?? {});
            const patch: Record<string, unknown> = {};
            if (body.ttsVoice !== undefined) {
                patch.ttsVoice = body.ttsVoice && body.ttsVoice.trim() ? body.ttsVoice.trim() : undefined;
            }
            if (body.qcMaxRetries !== undefined) {
                patch.qcMaxRetries = body.qcMaxRetries;
            }
            if (body.characters && body.characters.length > 0) {
                const characters = project.memory.characters.map((c) => {
                    const hit = body.characters!.find((x) => x.name === c.name);
                    if (!hit || hit.voice === undefined) return c;
                    const next = { ...c };
                    if (hit.voice && hit.voice.trim()) next.voice = hit.voice.trim();
                    else delete next.voice;
                    return next;
                });
                for (const hit of body.characters) {
                    if (characters.some((c) => c.name === hit.name)) continue;
                    if (hit.voice && hit.voice.trim()) {
                        characters.push({ name: hit.name, description: "", voice: hit.voice.trim() });
                    }
                }
                patch.characters = characters;
            }
            const updated = storyboard.updateProjectMemory(project.id, patch);
            res.json({ ok: true, project: updated });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/shots/:shotId/narration", jsonParser, async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const shot = storyboard.getShot(req.params.shotId);
            if (!shot || shot.projectId !== project.id) {
                return void res.status(404).json({ ok: false, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } });
            }
            const body = z
                .object({
                    voice: z.string().trim().max(80).optional(),
                    speed: z.number().min(0.5).max(2).optional(),
                })
                .parse(req.body ?? {});
            const result = await audio.generateShotNarration(project.id, shot.id, body);
            await storyboard.syncToCanvas(project.id);
            res.status(201).json({ ok: true, ...result, shot: storyboard.getShot(shot.id) });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.get("/api/studio/projects/:projectId/shots/:shotId/qc", (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const shot = storyboard.getShot(req.params.shotId);
            if (!shot || shot.projectId !== project.id) {
                return void res.status(404).json({ ok: false, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } });
            }
            const records = qc.listRecords(shot.id);
            res.json({
                ok: true,
                records,
                latest: records[0] ?? null,
                feedbackRerolls: qc.countFeedbackRerollsSinceLastBase(shot.id),
                maxRetries: project.memory.qcMaxRetries ?? 1,
            });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/shots/:shotId/qc", async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const shot = storyboard.getShot(req.params.shotId);
            if (!shot || shot.projectId !== project.id) {
                return void res.status(404).json({ ok: false, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } });
            }
            const record = await qc.analyzeShot({ projectId: project.id, shotId: shot.id, generationKind: "manual_qc" });
            res.json({
                ok: true,
                record,
                latest: record,
                records: qc.listRecords(shot.id),
                feedbackRerolls: qc.countFeedbackRerollsSinceLastBase(shot.id),
                maxRetries: project.memory.qcMaxRetries ?? 1,
            });
        } catch (error) {
            handleStudioError(res, error);
        }
    });

    app.post("/api/studio/projects/:projectId/shots/:shotId/qc-reroll", jsonParser, async (req, res) => {
        try {
            const project = storyboard.getProject(req.params.projectId);
            if (!project) return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            const shot = storyboard.getShot(req.params.shotId);
            if (!shot || shot.projectId !== project.id) {
                return void res.status(404).json({ ok: false, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } });
            }
            const body = z
                .object({
                    confirm: z.boolean().optional(),
                    maxRetries: z.number().int().min(1).max(5).optional(),
                    feedback: z.string().max(2000).optional(),
                })
                .parse(req.body ?? {});
            if (body.confirm !== true) {
                return void res.status(409).json({
                    ok: false,
                    error: { code: "CONFIRM_REQUIRED", message: "带反馈重抽会调用上游模型并消耗额度，必须由人工显式确认（confirm: true）后才执行。" },
                });
            }
            const latest = qc.getLatest(shot.id);
            if (!latest) {
                return void res.status(409).json({
                    ok: false,
                    error: { code: "QC_REQUIRED", message: "该镜头还没有质检记录，请先点击「质检」完成本地 ffmpeg 检测。" },
                });
            }
            if (latest.passed) {
                return void res.status(409).json({
                    ok: false,
                    error: { code: "QC_PASSED", message: "最近一次质检已通过全部指标，无需带反馈重抽。" },
                });
            }
            const maxRetries = body.maxRetries ?? project.memory.qcMaxRetries ?? 1;
            const used = qc.countFeedbackRerollsSinceLastBase(shot.id);
            if (used >= maxRetries) {
                return void res.status(409).json({
                    ok: false,
                    error: {
                        code: "QC_RETRY_LIMIT",
                        message: `带反馈重抽已达上限（最多 ${maxRetries} 次，已使用 ${used} 次）。系统不会自动继续扣额度；如需再次尝试，请重新生成镜头或调高重试上限。`,
                    },
                });
            }
            const { plan, continuation: contInfo } = await continuation.prepareVideoPlan(shot);
            const feedbackPrompt = buildFeedbackRerollPrompt(plan.prompt, latest.issues, body.feedback);
            const refIds = plan.referenceAssetIds;
            const previousVideoAssetId = shot.videoAssetId;
            const { task } = await providers.submitTask(
                {
                    idempotencyKey: `qcreroll:${project.id}:${shot.id}:${Date.now()}`,
                    projectId: project.id,
                    canvasProjectId: project.canvasProjectId,
                    nodeId: shot.canvasNodeId,
                    shotId: shot.id,
                    kind: "video",
                    prompt: feedbackPrompt,
                    params: plan.params,
                    referenceAssetIds: refIds,
                    resolveReferences: (ids) => assets.loadReferenceImages(ids),
                    onBinaryOutput: async (items) => {
                        const ids: string[] = [];
                        for (const item of items) {
                            const saved = await assets.saveAssetFromBuffer(item.buffer, item.mimeType, {
                                category: "video",
                                name: `E${shot.episode}S${shot.scene}-镜${shot.shot} 视频带反馈重抽`,
                                tags: [
                                    `项目:${project.id}`,
                                    "分镜视频",
                                    "带反馈重抽",
                                    "质检重抽",
                                    ...(contInfo ? ["续集链", contInfo.mode === "extend" ? "成片续拍" : "尾帧首帧"] : []),
                                ],
                                prompt: item.prompt,
                                references: refIds,
                                sourceTaskId: item.taskId,
                                sourceNote: `分镜 ${shot.title} 带质检问题反馈重抽（问题：${latest.issues.map((i) => i.label).join("；") || "未通过"}）；保留旧版本资产不覆盖`,
                                metadata: {
                                    projectId: project.id,
                                    shotId: shot.id,
                                    generationKind: "feedback_reroll",
                                    qcFromRecordId: latest.id,
                                    qcIssues: latest.issues.map((i) => i.code),
                                    ...(contInfo
                                        ? {
                                              continuationMode: contInfo.mode,
                                              continueFromShotId: contInfo.fromShotId,
                                              continueFromVideoAssetId: contInfo.fromVideoAssetId,
                                          }
                                        : {}),
                                },
                                ...(previousVideoAssetId ? { parentAssetId: previousVideoAssetId } : {}),
                            });
                            ids.push(saved.id);
                            await storyboard.upsertShot(project.id, {
                                ...shot,
                                videoAssetId: saved.id,
                                status: "video_ready",
                            });
                        }
                        return ids;
                    },
                },
                { sync: true },
            );
            let qcRecord = null;
            if (task.status === "completed") {
                try {
                    qcRecord = await qc.analyzeShot({
                        projectId: project.id,
                        shotId: shot.id,
                        generationKind: "feedback_reroll",
                        taskId: task.id,
                        promptUsed: feedbackPrompt,
                        feedback: body.feedback ?? "",
                    });
                } catch {
                    qcRecord = null;
                }
            }
            await storyboard.syncToCanvas(project.id);
            res.json({
                ok: true,
                shot: storyboard.getShot(shot.id),
                task,
                qc: qcRecord,
                qcBefore: latest,
                feedbackPrompt,
                lockedReferences: plan.lockedReferences,
                continuation: contInfo,
                feedbackRerolls: qc.countFeedbackRerollsSinceLastBase(shot.id),
                maxRetries,
            });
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
        const originType = typeof req.query.originType === "string" && req.query.originType ? req.query.originType : undefined;
        const hasPrompt =
            req.query.hasPrompt === "yes" || req.query.hasPrompt === "no" ? req.query.hasPrompt : "all";
        const allItems = prompts.listPrompts();
        const filtered = prompts.listPrompts({ category, tag, search, requiresReference, originType, hasPrompt });
        const pageSizeRaw = typeof req.query.pageSize === "string" ? Number(req.query.pageSize) : NaN;
        const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.min(200, Math.floor(pageSizeRaw)) : 0;
        const pageRaw = typeof req.query.page === "string" ? Number(req.query.page) : 1;
        const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1;
        const items = pageSize > 0 ? filtered.slice((page - 1) * pageSize, page * pageSize) : filtered;
        const categories = [...new Set(allItems.map((i) => i.category))];
        const categoryCountMap = new Map<string, number>();
        for (const item of allItems) categoryCountMap.set(item.category, (categoryCountMap.get(item.category) ?? 0) + 1);
        const categoryCounts = [...categoryCountMap.entries()]
            .map(([name, count]) => ({ name, count }))
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
        const originCountMap = prompts.originCounts();
        const origins = Object.entries(originCountMap)
            .map(([key, count]) => ({ key, count }))
            .sort((a, b) => b.count - a.count);
        res.json({
            ok: true,
            items,
            categories,
            categoryCounts,
            origins,
            total: filtered.length,
            totalAll: allItems.length,
            page,
            pageSize: pageSize || filtered.length,
        });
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
            if (error instanceof Error && error.message === "PROMPT_TEXT_EMPTY") {
                return void res.status(400).json({
                    ok: false,
                    error: { code: "PROMPT_EMPTY", message: "该条目仅标题/原帖，没有提示词，不能插入画布" },
                });
            }
            handleStudioError(res, error);
        }
    });
    app.post("/api/studio/projects/:projectId/shots/:shotId/apply-prompt", jsonParser, async (req, res) => {
        try {
            const { promptId, kind } = z
                .object({ promptId: z.string().min(1), kind: z.enum(["video", "image"]).default("video") })
                .parse(req.body ?? {});
            const project = storyboard.getProject(req.params.projectId);
            if (!project) {
                return void res.status(404).json({ ok: false, error: { code: "PROJECT_NOT_FOUND", message: "项目不存在" } });
            }
            const shot = storyboard.getShot(req.params.shotId);
            if (!shot || shot.projectId !== project.id) {
                return void res.status(404).json({ ok: false, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } });
            }
            const item = prompts.getPrompt(promptId);
            if (!item) {
                return void res.status(404).json({ ok: false, error: { code: "PROMPT_NOT_FOUND", message: "提示词不存在" } });
            }
            if (!item.promptText.trim()) {
                return void res.status(400).json({
                    ok: false,
                    error: { code: "PROMPT_EMPTY", message: "该条目仅标题/原帖，没有提示词，不能套用到分镜" },
                });
            }
            const assetNames = new Map(assets.listAssets().map((a) => [a.id, a.name]));
            const mapping = mapPromptToShot(item.promptText, shot, kind, assetNames, storyboard.buildReferenceContext(project.id));
            const updated = await storyboard.updateShotPrompt(shot.id, mapping.prompt);
            res.json({
                ok: true,
                shot: updated,
                promptItem: {
                    id: item.id,
                    title: item.title,
                    originType: item.originType,
                    externalId: item.externalId,
                    authorName: item.authorName,
                    originalUrl: item.originalUrl,
                    sourceRepo: item.sourceRepo,
                },
                mapping,
            });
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
