import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { FsStorage } from "../storage/fs-storage.js";
import type { GenerationTaskRecord, ProviderManager } from "../providers/manager.js";
import type { StudioAssetService } from "./assets.js";
import type { StoryboardService, StoryboardShotRecord } from "./storyboard.js";
import { buildLockedRegeneratePlan } from "./regenerate.js";
import {
    ContinuationBlockedError,
    ContinuationService,
    resolveContinuation,
    shotOrderLabel,
} from "./continuation.js";
import { ShotQcService, type ShotQcRecord } from "./qc.js";
import {
    CASTING_ANGLES,
    CharacterProfileError,
    CharacterService,
    buildCharacterProfileDraft,
    formatCharacterProfileInline,
    isProfileComplete,
    missingProfileFieldLabels,
    normalizeProfile,
    type CharacterMemoryEntry,
    type CharacterProfileFields,
    type CharacterViewRef,
} from "./characters.js";

export interface ChainExecutionStep {
    shotId: string;
    orderLabel: string;
    title: string;
    state: "completed" | "failed" | "blocked";
    reason?: string;
    taskId?: string;
    videoAssetId?: string | null;
    continuation: {
        mode: "extend" | "last_frame";
        fromShotId: string;
        fromTitle: string;
        source: "explicit" | "episode";
    } | null;
    qc?: {
        passed: boolean;
        attemptNo: number;
        issues: ShotQcRecord["issues"];
    } | null;
    /** 上一镜音轨作为声线参考的可用性（无音轨时 available=false） */
    audioReference?: { available: boolean; note: string } | null;
}

export interface PipelineGates {
    scriptApproved: boolean;
    scriptApprovedAt?: string;
    castingLocked: boolean;
    castingLockedAt?: string;
    storyboardApproved: boolean;
    storyboardApprovedAt?: string;
    renderApproved: boolean;
    renderApprovedAt?: string;
}

export interface PipelineScript {
    title: string;
    logline: string;
    episodeNumber: number;
    synopsis: string;
    beats: Array<{ scene: number; heading: string; action: string; dialogue: string }>;
}

export interface PipelineAssetPlan {
    characters: Array<{
        name: string;
        role: string;
        visualPrompt: string;
        assetId?: string;
        locked?: boolean;
        profile?: CharacterProfileFields;
        profileConfirmed?: boolean;
        profileLocked?: boolean;
        profileDraft?: boolean;
        mainAssetId?: string;
        mainVersionId?: string;
        views?: CharacterViewRef[];
    }>;
    scenes: Array<{ name: string; lighting: string; visualPrompt: string; assetId?: string }>;
    props: Array<{ name: string; visualPrompt: string; assetId?: string }>;
}

export interface AgentPipelineRecord {
    id: string;
    projectId: string;
    canvasProjectId: string;
    episodeNumber: number;
    parentPipelineId: string | null;
    idea: string;
    stage:
        | "script_draft"
        | "casting_ready"
        | "storyboard_ready"
        | "images_generated"
        | "videos_generated";
    gates: PipelineGates;
    script: PipelineScript | null;
    assetPlan: PipelineAssetPlan | null;
    storyboardShotIds: string[];
    taskIds: string[];
    createdAt: string;
    updatedAt: string;
}

export const startPipelineSchema = z.object({
    idea: z.string().trim().min(2, "请输入至少 2 个字的创意或故事梗概").max(1000),
    title: z.string().trim().max(120).optional(),
    aspectRatio: z.enum(["9:16", "16:9", "1:1"]).default("9:16"),
    shotCount: z.number().int().min(2).max(8).default(4),
    projectId: z.string().trim().optional(),
});

export const approveGateSchema = z.object({
    gate: z.enum(["scriptApproved", "castingLocked", "storyboardApproved", "renderApproved"]),
    approved: z.boolean().default(true),
    /** 允许在审批剧本定版时带入修改后的剧本内容 */
    scriptOverride: z.any().optional(),
});

export class GateBlockedError extends Error {
    constructor(
        readonly gate: keyof PipelineGates,
        message: string,
    ) {
        super(message);
        this.name = "GateBlockedError";
    }
}

export class AgentOrchestratorService {
    constructor(
        private readonly storage: FsStorage,
        private readonly providers: ProviderManager,
        private readonly assets: StudioAssetService,
        private readonly storyboard: StoryboardService,
    ) {}

    private rowToPipeline(row: Record<string, unknown>): AgentPipelineRecord {
        const gatesRaw = JSON.parse(String(row.gates_json || "{}"));
        return {
            id: String(row.id),
            projectId: String(row.project_id),
            canvasProjectId: String(row.canvas_project_id),
            episodeNumber: Number(row.episode_number ?? 1),
            parentPipelineId: row.parent_pipeline_id ? String(row.parent_pipeline_id) : null,
            idea: String(row.idea),
            stage: String(row.stage) as AgentPipelineRecord["stage"],
            gates: {
                scriptApproved: Boolean(gatesRaw.scriptApproved),
                scriptApprovedAt: gatesRaw.scriptApprovedAt,
                castingLocked: Boolean(gatesRaw.castingLocked),
                castingLockedAt: gatesRaw.castingLockedAt,
                storyboardApproved: Boolean(gatesRaw.storyboardApproved),
                storyboardApprovedAt: gatesRaw.storyboardApprovedAt,
                renderApproved: Boolean(gatesRaw.renderApproved),
                renderApprovedAt: gatesRaw.renderApprovedAt,
            },
            script: row.script_json ? JSON.parse(String(row.script_json)) : null,
            assetPlan: row.asset_plan_json ? JSON.parse(String(row.asset_plan_json)) : null,
            storyboardShotIds: row.storyboard_json ? JSON.parse(String(row.storyboard_json)) : [],
            taskIds: JSON.parse(String(row.task_ids_json || "[]")),
            createdAt: String(row.created_at),
            updatedAt: String(row.updated_at),
        };
    }

    listPipelines(): AgentPipelineRecord[] {
        const rows = this.storage.studioDb.db
            .prepare("SELECT * FROM agent_pipelines ORDER BY updated_at DESC")
            .all() as Array<Record<string, unknown>>;
        return rows.map((r) => this.rowToPipeline(r));
    }

    getPipeline(id: string): AgentPipelineRecord | null {
        const row = this.storage.studioDb.db
            .prepare("SELECT * FROM agent_pipelines WHERE id = ?")
            .get(id) as Record<string, unknown> | undefined;
        return row ? this.rowToPipeline(row) : null;
    }

    getPipelineDetail(id: string): {
        pipeline: AgentPipelineRecord;
        shots: StoryboardShotRecord[];
        tasks: GenerationTaskRecord[];
    } | null {
        const pipeline = this.getPipeline(id);
        if (!pipeline) return null;
        const shots = this.storyboard.listShots(pipeline.projectId).filter((s) => s.episode === pipeline.episodeNumber);
        const tasks = this.providers.listTasks({ projectId: pipeline.projectId, limit: 100 });
        return { pipeline, shots, tasks };
    }

    private savePipeline(pipeline: AgentPipelineRecord) {
        const now = new Date().toISOString();
        pipeline.updatedAt = now;
        this.storage.studioDb.db
            .prepare(
                `UPDATE agent_pipelines
                 SET stage = ?, gates_json = ?, script_json = ?, asset_plan_json = ?,
                     storyboard_json = ?, task_ids_json = ?, updated_at = ?
                 WHERE id = ?`,
            )
            .run(
                pipeline.stage,
                JSON.stringify(pipeline.gates),
                JSON.stringify(pipeline.script),
                JSON.stringify(pipeline.assetPlan),
                JSON.stringify(pipeline.storyboardShotIds),
                JSON.stringify(pipeline.taskIds),
                now,
                pipeline.id,
            );
    }

    private synthesizeStructuredPlan(
        idea: string,
        title: string,
        episodeNumber: number,
        shotCount: number,
        existingChars?: CharacterMemoryEntry[],
        existingScenes?: Array<{ name: string; description: string; assetId?: string }>,
        prevEpisodeSummary?: string,
    ): { script: PipelineScript; assetPlan: PipelineAssetPlan; shotSpecs: Array<{ scene: number; shot: number; title: string; camera: string; dialogue: string; prompt: string; durationSec: number }> } {
        const cleanIdea = idea.trim();
        const leadName = existingChars?.[0]?.name || "林晚";
        const coLeadName = existingChars?.[1]?.name || "陈默";
        const mainScene = existingScenes?.[0]?.name || "雨夜霓虹旧街";
        const secondScene = existingScenes?.[1]?.name || "天台玻璃温室";

        const beats = [
            {
                scene: 1,
                heading: `第${episodeNumber}集 场1 · ${mainScene}（夜·外）`,
                action: prevEpisodeSummary
                    ? `承接上一集结尾：${prevEpisodeSummary}。${leadName}在雨雾中展开新一轮追查，围绕「${cleanIdea}」发现关键线索。`
                    : `开场定调：围绕「${cleanIdea}」，${leadName}在${mainScene}霓虹倒影中收到一条加密讯息。`,
                dialogue: `${leadName}：「这一次，所有线索都指向同一个地方。」`,
            },
            {
                scene: 2,
                heading: `第${episodeNumber}集 场2 · ${secondScene}（夜·内）`,
                action: `${leadName}与${coLeadName}正面交锋，冲突瞬间升级，留下下一集强钩子。`,
                dialogue: `${coLeadName}：「你以为你找到的是真相？其实才刚刚开始。」`,
            },
        ];

        const script: PipelineScript = {
            title,
            logline: cleanIdea,
            episodeNumber,
            synopsis: `第${episodeNumber}集围绕「${cleanIdea}」展开快节奏短剧冲突，共拆解为 ${shotCount} 个镜头，兼顾首屏黄金 3 秒抓人节奏与结尾悬念留白。`,
            beats,
        };

        const assetPlan: PipelineAssetPlan = {
            characters:
                existingChars && existingChars.length > 0
                    ? existingChars.map((c, idx) => ({
                          name: c.name,
                          role: c.role ?? (idx === 0 ? "主角" : "关键对手"),
                          visualPrompt: c.description || (c.profile ? formatCharacterProfileInline(c.profile) : `待补全结构化设定卡：${c.name}`),
                          assetId: c.mainAssetId ?? c.assetId,
                          mainAssetId: c.mainAssetId ?? c.assetId,
                          locked: c.locked,
                          profile: c.profile ? normalizeProfile(c.profile) : buildCharacterProfileDraft(c.name, c.role ?? (idx === 0 ? "主角" : "关键对手")),
                          profileConfirmed: Boolean(c.profileConfirmed),
                          profileLocked: Boolean(c.profileLocked),
                          profileDraft: !c.profileConfirmed,
                          views: c.views ?? [],
                      }))
                    : [
                          {
                              name: leadName,
                              role: "主角",
                              // 不再用泛化定妆描述盲生：先给结构化草稿，由用户补全并确认设定卡后再生成三视图定妆
                              visualPrompt: "待补全结构化设定卡（请补全 8 项设定并确认后再生图）",
                              profile: buildCharacterProfileDraft(leadName, "主角"),
                              profileConfirmed: false,
                              profileLocked: false,
                              profileDraft: true,
                              views: [],
                          },
                          {
                              name: coLeadName,
                              role: "神秘关键人物",
                              visualPrompt: "待补全结构化设定卡（请补全 8 项设定并确认后再生图）",
                              profile: buildCharacterProfileDraft(coLeadName, "神秘关键人物"),
                              profileConfirmed: false,
                              profileLocked: false,
                              profileDraft: true,
                              views: [],
                          },
                      ],
            scenes:
                existingScenes && existingScenes.length > 0
                    ? existingScenes.map((s) => ({
                          name: s.name,
                          lighting: "电影冷暖对比光",
                          visualPrompt: s.description,
                          assetId: s.assetId,
                      }))
                    : [
                          {
                              name: mainScene,
                              lighting: "冷蓝雨夜与霓虹品红倒影",
                              visualPrompt: `电影概念场景设定图，${mainScene}，湿漉漉柏油路面与霓虹反射，雾气层次丰富，围绕「${cleanIdea}」氛围`,
                          },
                          {
                              name: secondScene,
                              lighting: "冷白月光与暖色台灯",
                              visualPrompt: `电影概念场景设定图，${secondScene}，雨滴滑落穹顶玻璃，远景城市灯火通明，纵深构图`,
                          },
                      ],
            props: [
                {
                    name: "加密金属怀表/线索器",
                    visualPrompt: `微距道具设定图，复古黄铜与冷蓝全息刻度结合的加密线索器，细节锐利`,
                },
            ],
        };

        const templates = [
            {
                scene: 1,
                title: "黄金三秒开场·环境定调",
                camera: "低机位缓推 · 35mm",
                dialogue: `${leadName}：「他们说那晚没人活着走出去。」`,
                prompt: `电影级分镜画面，${mainScene}暴雨夜，霓虹光影在积水中流动，@Image1 ${leadName}身穿深色风衣步入镜头中央，神情警觉，围绕「${cleanIdea}」营造强烈悬疑开场。`,
                durationSec: 5,
            },
            {
                scene: 1,
                title: "关键线索特写·情绪转折",
                camera: "特写浅景深 · 85mm",
                dialogue: `${leadName}：「这条时间码……怎么会是明天的日期？」`,
                prompt: `近景特写镜头，@Image1 ${leadName}指尖捏起微微发光的线索证物，冷蓝光映在瞳孔中，雨珠沿发梢滑落，高度写实光影。`,
                durationSec: 4,
            },
            {
                scene: 2,
                title: "双人对峙·空间压迫",
                camera: "过肩正反打 · 50mm",
                dialogue: `${coLeadName}：「把东西交出来，你还能全身而退。」`,
                prompt: `${secondScene}室内电影级对峙镜头，@Image1 ${leadName}与@Image2 ${coLeadName}隔着雨幕玻璃墙对望，冷暖双色光交错切割人物轮廓，张力拉满。`,
                durationSec: 5,
            },
            {
                scene: 2,
                title: "结尾悬念钩子·拉远留白",
                camera: "急推转拉远航拍 · 24mm",
                dialogue: `${leadName}：「游戏现在才开始。」`,
                prompt: `高燃收尾镜头，@Image1 ${leadName}果断转身推开天台大门，身后闪电划破夜空照亮整座城市天际线，画面定格留白用于下集续写。`,
                durationSec: 5,
            },
            {
                scene: 2,
                title: "追逐动态镜头·高能过渡",
                camera: "手持跟拍 · 28mm",
                dialogue: `${coLeadName}：「别让她跑进地下通道！」`,
                prompt: `动感手持跟拍镜头，@Image1 ${leadName}在狭窄光影长廊中疾步穿行，身后警示红光闪烁，电影级动态模糊。`,
                durationSec: 4,
            },
            {
                scene: 2,
                title: "暗线揭示·彩蛋空镜",
                camera: "固定微距慢推 · 100mm",
                dialogue: `旁白：「真正的幕后之人，早已在下一站等候。」`,
                prompt: `电影彩蛋空镜，桌面摊开的旧地图上被红笔圈出下一个坐标，雨声滴答，悬疑氛围拉满。`,
                durationSec: 4,
            },
        ];

        const shotSpecs = templates.slice(0, shotCount).map((t, idx) => ({
            ...t,
            shot: idx + 1,
        }));

        return { script, assetPlan, shotSpecs };
    }

    /** 第 1 步：一句话 -> 剧本 + 资产清单 + 分镜草案（不消耗批量图片/视频额度，停在闸门 1 等待人工剧本定版） */
    async startPipeline(raw: z.input<typeof startPipelineSchema>): Promise<{ pipeline: AgentPipelineRecord; shots: StoryboardShotRecord[] }> {
        const parsed = startPipelineSchema.parse(raw);
        const title = parsed.title?.trim() || `${parsed.idea.slice(0, 18)}${parsed.idea.length > 18 ? "…" : ""}`;

        let project = parsed.projectId ? this.storyboard.getProject(parsed.projectId) : null;
        if (!project) {
            project = await this.storyboard.createProject({
                title,
                logline: parsed.idea,
                aspectRatio: parsed.aspectRatio,
            });
        }

        const episodeNumber = Math.max(1, (project.memory.lastEpisodeNumber ?? 0) + 1);
        const { script, assetPlan, shotSpecs } = this.synthesizeStructuredPlan(
            parsed.idea,
            project.title,
            episodeNumber,
            parsed.shotCount,
            project.memory.characters,
            project.memory.scenes,
            project.memory.lastEpisodeSummary,
        );

        const createdShots: StoryboardShotRecord[] = [];
        for (let i = 0; i < shotSpecs.length; i += 1) {
            const spec = shotSpecs[i];
            const lockedChars = assetPlan.characters.map((c) => c.assetId).filter((x): x is string => Boolean(x));
            const sceneId = assetPlan.scenes[0]?.assetId ?? null;
            const shot = await this.storyboard.upsertShot(project.id, {
                episode: episodeNumber,
                scene: spec.scene,
                shot: spec.shot,
                title: spec.title,
                prompt: spec.prompt,
                dialogue: spec.dialogue,
                camera: spec.camera,
                durationSec: spec.durationSec,
                aspectRatio: parsed.aspectRatio,
                characterAssetIds: lockedChars,
                sceneAssetId: sceneId,
                sortOrder: i,
            });
            createdShots.push(shot);
        }

        const pipelineId = `pipe_${randomUUID().slice(0, 10)}`;
        const now = new Date().toISOString();
        const gates: PipelineGates = {
            scriptApproved: false,
            castingLocked: false,
            storyboardApproved: false,
            renderApproved: false,
        };

        this.storage.studioDb.db
            .prepare(
                `INSERT INTO agent_pipelines (
                    id, project_id, canvas_project_id, episode_number, parent_pipeline_id,
                    idea, stage, gates_json, script_json, asset_plan_json, storyboard_json,
                    task_ids_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, NULL, ?, 'script_draft', ?, ?, ?, ?, '[]', ?, ?)`,
            )
            .run(
                pipelineId,
                project.id,
                project.canvasProjectId,
                episodeNumber,
                parsed.idea,
                JSON.stringify(gates),
                JSON.stringify(script),
                JSON.stringify(assetPlan),
                JSON.stringify(createdShots.map((s) => s.id)),
                now,
                now,
            );

        // 把新一集的角色/场景并入项目记忆：新角色带结构化设定卡草稿（未确认），已有角色保留原设定卡
        const freshProject = this.storyboard.getProject(project.id)!;
        const mergedChars: CharacterMemoryEntry[] = [...freshProject.memory.characters];
        for (const c of assetPlan.characters) {
            const idx = mergedChars.findIndex((m) => m.name === c.name);
            if (idx >= 0) {
                const prev = mergedChars[idx];
                const profile = prev.profile && Object.values(normalizeProfile(prev.profile)).some((v) => v.trim()) ? normalizeProfile(prev.profile) : c.profile;
                mergedChars[idx] = {
                    ...prev,
                    role: prev.role ?? c.role,
                    profile,
                    profileConfirmed: Boolean(prev.profileConfirmed || prev.profileLocked),
                    profileLocked: Boolean(prev.profileLocked),
                    profileDraft: prev.profileConfirmed || prev.profileLocked ? false : true,
                    views: prev.views ?? [],
                };
            } else {
                mergedChars.push({
                    name: c.name,
                    role: c.role,
                    description: "",
                    profile: c.profile,
                    profileConfirmed: false,
                    profileLocked: false,
                    profileDraft: true,
                    views: [],
                });
            }
        }
        const mergedScenes = [...freshProject.memory.scenes];
        for (const s of assetPlan.scenes) {
            if (!mergedScenes.some((m) => m.name === s.name)) mergedScenes.push({ name: s.name, description: s.visualPrompt, assetId: s.assetId });
        }
        this.storyboard.updateProjectMemory(project.id, { characters: mergedChars, scenes: mergedScenes });

        return { pipeline: this.getPipeline(pipelineId)!, shots: createdShots };
    }

    /** 审批四道人工确认闸门之一 */
    async approveGate(pipelineId: string, raw: z.input<typeof approveGateSchema>): Promise<AgentPipelineRecord> {
        const pipeline = this.getPipeline(pipelineId);
        if (!pipeline) throw new Error("PIPELINE_NOT_FOUND");
        const parsed = approveGateSchema.parse(raw);
        const now = new Date().toISOString();

        if (parsed.gate === "scriptApproved") {
            if (parsed.scriptOverride && typeof parsed.scriptOverride === "object") {
                pipeline.script = { ...pipeline.script!, ...parsed.scriptOverride };
            }
            pipeline.gates.scriptApproved = parsed.approved;
            pipeline.gates.scriptApprovedAt = parsed.approved ? now : undefined;
        } else if (parsed.gate === "castingLocked") {
            if (parsed.approved && !pipeline.gates.scriptApproved) {
                throw new GateBlockedError("scriptApproved", "请先完成第 1 道闸门「剧本定版」，再执行定妆锁版。");
            }
            pipeline.gates.castingLocked = parsed.approved;
            pipeline.gates.castingLockedAt = parsed.approved ? now : undefined;
            if (parsed.approved && pipeline.assetPlan) {
                const characterService = new CharacterService(this.storage, this.assets, this.providers, this.storyboard);
                const project = this.storyboard.getProject(pipeline.projectId);
                if (!project) throw new Error("PROJECT_NOT_FOUND");
                // 闸门 2：每个角色都必须先补全并确认结构化设定卡，否则不允许锁版（避免泛化盲生/换脸漂移）
                const notReady: string[] = [];
                for (const char of pipeline.assetPlan.characters) {
                    const mem = project.memory.characters.find((m) => m.name === char.name);
                    const profile = normalizeProfile(mem?.profile ?? char.profile);
                    const confirmed = Boolean(mem?.profileConfirmed || mem?.profileLocked || char.profileConfirmed || char.profileLocked);
                    const missing = missingProfileFieldLabels(profile);
                    if (!confirmed || missing.length > 0 || !isProfileComplete(profile)) notReady.push(char.name);
                }
                if (notReady.length > 0) {
                    throw new CharacterProfileError(
                        "PROFILE_NOT_CONFIRMED",
                        `以下角色的结构化设定卡尚未补全/确认：${notReady.join("、")}。请先在阶段 2 角色定妆区补全并确认设定卡，再执行定妆锁版。`,
                        { characters: notReady },
                    );
                }
                // 自动锁定所有已生成的角色定妆主锚点并绑定到全部分镜
                const lockedCharIds: string[] = [];
                for (const char of pipeline.assetPlan.characters) {
                    const mem = project.memory.characters.find((m) => m.name === char.name);
                    const profile = normalizeProfile(mem?.profile ?? char.profile);
                    if (!mem) characterService.ensureDraftProfile(pipeline.projectId, char.name, char.role);
                    if (!mem?.profileConfirmed && !mem?.profileLocked) {
                        await characterService.updateProfile(pipeline.projectId, char.name, { profile, confirm: true });
                    }
                    const mainAssetId = mem?.mainAssetId ?? char.mainAssetId ?? char.assetId ?? mem?.assetId ?? null;
                    if (mainAssetId) {
                        const locked = characterService.lockMain(pipeline.projectId, char.name, mainAssetId);
                        char.assetId = locked.mainAssetId ?? locked.assetId ?? mainAssetId;
                        char.mainAssetId = char.assetId;
                        char.locked = true;
                        char.views = locked.views ?? char.views ?? [];
                        lockedCharIds.push(char.assetId);
                    }
                    char.profile = profile;
                    char.profileConfirmed = true;
                    char.profileLocked = true;
                    char.profileDraft = false;
                    char.visualPrompt = formatCharacterProfileInline(profile);
                }
                const sceneAssetId = pipeline.assetPlan.scenes[0]?.assetId ?? null;
                const shots = this.storyboard.listShots(pipeline.projectId).filter((s) => s.episode === pipeline.episodeNumber);
                for (const shot of shots) {
                    await this.storyboard.upsertShot(pipeline.projectId, {
                        ...shot,
                        characterAssetIds: lockedCharIds.length > 0 ? lockedCharIds : shot.characterAssetIds,
                        sceneAssetId: sceneAssetId ?? shot.sceneAssetId,
                    });
                }
                const latest = this.storyboard.getProject(pipeline.projectId)!;
                this.storyboard.updateProjectMemory(pipeline.projectId, {
                    characters: pipeline.assetPlan.characters.map((c) => {
                        const prev = latest.memory.characters.find((m) => m.name === c.name);
                        const profile = normalizeProfile(prev?.profile ?? c.profile);
                        return {
                            ...prev,
                            name: c.name,
                            role: c.role ?? prev?.role,
                            description: formatCharacterProfileInline(profile),
                            assetId: c.assetId ?? prev?.assetId,
                            mainAssetId: c.mainAssetId ?? c.assetId ?? prev?.mainAssetId,
                            locked: Boolean(c.locked),
                            profile,
                            profileConfirmed: true,
                            profileConfirmedAt: prev?.profileConfirmedAt ?? now,
                            profileLocked: true,
                            profileLockedAt: prev?.profileLockedAt ?? now,
                            profileDraft: false,
                            views: c.views ?? prev?.views ?? [],
                        } satisfies CharacterMemoryEntry;
                    }),
                    scenes: pipeline.assetPlan.scenes.map((s) => ({
                        name: s.name,
                        description: s.visualPrompt,
                        assetId: s.assetId,
                    })),
                });
                pipeline.stage = "storyboard_ready";
            }
        } else if (parsed.gate === "storyboardApproved") {
            if (parsed.approved && !pipeline.gates.castingLocked) {
                throw new GateBlockedError("castingLocked", "请先完成第 2 道闸门「定妆锁版」，再确认分镜表。");
            }
            pipeline.gates.storyboardApproved = parsed.approved;
            pipeline.gates.storyboardApprovedAt = parsed.approved ? now : undefined;
            if (parsed.approved) {
                await this.storyboard.syncToCanvas(pipeline.projectId);
            }
        } else if (parsed.gate === "renderApproved") {
            if (parsed.approved && !pipeline.gates.storyboardApproved) {
                throw new GateBlockedError("storyboardApproved", "请先完成第 3 道闸门「分镜确认」，再开启出片确认。");
            }
            pipeline.gates.renderApproved = parsed.approved;
            pipeline.gates.renderApprovedAt = parsed.approved ? now : undefined;
        }

        this.savePipeline(pipeline);
        return this.getPipeline(pipeline.id)!;
    }

    /** 第 2 步：批量生成角色定妆照与场景设定图（需先通过第 1 道闸门：剧本定版） */
    async generateCastingAssets(pipelineId: string): Promise<{ pipeline: AgentPipelineRecord; tasks: GenerationTaskRecord[] }> {
        const pipeline = this.getPipeline(pipelineId);
        if (!pipeline || !pipeline.assetPlan) throw new Error("PIPELINE_NOT_FOUND");
        if (!pipeline.gates.scriptApproved) {
            throw new GateBlockedError("scriptApproved", "未通过闸门 1「剧本定版」，已拦截角色/场景定妆生成以防误消耗额度。");
        }

        const tasks: GenerationTaskRecord[] = [];
        const characterService = new CharacterService(this.storage, this.assets, this.providers, this.storyboard);
        for (let i = 0; i < pipeline.assetPlan.characters.length; i += 1) {
            const char = pipeline.assetPlan.characters[i];
            if (char.assetId && char.locked) continue;
            const project = this.storyboard.getProject(pipeline.projectId);
            if (!project) throw new Error("PROJECT_NOT_FOUND");
            const mem = project.memory.characters.find((m) => m.name === char.name);
            const profile = normalizeProfile(mem?.profile ?? char.profile);
            const confirmed = Boolean(mem?.profileConfirmed || mem?.profileLocked || char.profileConfirmed || char.profileLocked);
            const missing = missingProfileFieldLabels(profile);
            if (!confirmed || missing.length > 0) {
                throw new CharacterProfileError(
                    "PROFILE_NOT_CONFIRMED",
                    missing.length > 0
                        ? `角色「${char.name}」的结构化设定卡还有 ${missing.length} 项待补全（${missing.join("、")}），请补全并确认后再生成三视图定妆，系统不会用泛化描述盲生。`
                        : `角色「${char.name}」的结构化设定卡尚未确认，请先确认后再生成三视图定妆。`,
                    { characterName: char.name, missingFields: missing },
                );
            }
            if (!mem) characterService.ensureDraftProfile(pipeline.projectId, char.name, char.role);
            if (!mem?.profileConfirmed && !mem?.profileLocked) {
                await characterService.updateProfile(pipeline.projectId, char.name, { profile, confirm: true });
            }
            // 每个角色生成三视图定妆（正面 / 侧面 / 四分之三侧面），每次生成都保留版本历史
            const generated = await characterService.generateViews(pipeline.projectId, char.name, { angles: [...CASTING_ANGLES] });
            for (const task of generated.tasks) {
                tasks.push(task);
                if (!pipeline.taskIds.includes(task.id)) pipeline.taskIds.push(task.id);
            }
            const updated = characterService.listCharacters(pipeline.projectId).find((c) => c.name === char.name);
            char.assetId = updated?.mainAssetId ?? updated?.assetId ?? char.assetId;
            char.mainAssetId = char.assetId;
            char.mainVersionId = updated?.mainVersionId;
            char.locked = Boolean(updated?.locked);
            char.views = updated?.views ?? [];
            char.profile = updated?.profile ?? profile;
            char.profileConfirmed = Boolean(updated?.profileConfirmed);
            char.profileLocked = Boolean(updated?.profileLocked);
            char.profileDraft = false;
            char.visualPrompt = updated?.description || formatCharacterProfileInline(profile);
        }

        for (let i = 0; i < pipeline.assetPlan.scenes.length; i += 1) {
            const scene = pipeline.assetPlan.scenes[i];
            if (scene.assetId) continue;
            const { task } = await this.providers.submitTask(
                {
                    idempotencyKey: `pipe:${pipeline.id}:cast:scene:${i}`,
                    projectId: pipeline.projectId,
                    canvasProjectId: pipeline.canvasProjectId,
                    kind: "image",
                    prompt: scene.visualPrompt,
                    params: { aspectRatio: "16:9", n: 1 },
                    onBinaryOutput: async (items) => {
                        const ids: string[] = [];
                        for (const item of items) {
                            const saved = await this.assets.saveAssetFromBuffer(item.buffer, item.mimeType, {
                                category: "scene",
                                name: scene.name,
                                tags: [scene.lighting, `第${pipeline.episodeNumber}集`, "场景"],
                                prompt: item.prompt,
                                sourceTaskId: item.taskId,
                                licenseStatus: "self_owned",
                                sourceNote: `由流水线 ${pipeline.id} 生成的场景概念图`,
                            });
                            ids.push(saved.id);
                            scene.assetId = saved.id;
                        }
                        return ids;
                    },
                },
                { sync: true },
            );
            tasks.push(task);
            if (!pipeline.taskIds.includes(task.id)) pipeline.taskIds.push(task.id);
        }

        pipeline.stage = "casting_ready";
        this.savePipeline(pipeline);
        return { pipeline: this.getPipeline(pipeline.id)!, tasks };
    }

    /** 第 3 步：批量生成分镜图（严格校验闸门 3：分镜确认；带幂等键防重复扣费） */
    async runBatchImages(pipelineId: string): Promise<{ pipeline: AgentPipelineRecord; shots: StoryboardShotRecord[]; tasks: GenerationTaskRecord[] }> {
        const pipeline = this.getPipeline(pipelineId);
        if (!pipeline) throw new Error("PIPELINE_NOT_FOUND");
        if (!pipeline.gates.storyboardApproved) {
            throw new GateBlockedError("storyboardApproved", "未通过闸门 3「分镜确认」，系统已拦截批量分镜图生成以防误耗额度。");
        }

        const shots = this.storyboard.listShots(pipeline.projectId).filter((s) => s.episode === pipeline.episodeNumber);
        const tasks: GenerationTaskRecord[] = [];
        const refCtx = this.storyboard.buildReferenceContext(pipeline.projectId);
        for (const shot of shots) {
            const plan = buildLockedRegeneratePlan(shot, "image", undefined, refCtx);
            const refIds = plan.referenceAssetIds;
            const { task } = await this.providers.submitTask(
                {
                    idempotencyKey: `pipe:${pipeline.id}:shot:${shot.id}:image`,
                    projectId: pipeline.projectId,
                    canvasProjectId: pipeline.canvasProjectId,
                    nodeId: shot.canvasNodeId,
                    shotId: shot.id,
                    kind: "image",
                    prompt: plan.prompt,
                    params: plan.params,
                    referenceAssetIds: refIds,
                    resolveReferences: (ids) => this.assets.loadReferenceImages(ids),
                    onBinaryOutput: async (items) => {
                        const ids: string[] = [];
                        for (const item of items) {
                            const saved = await this.assets.saveAssetFromBuffer(item.buffer, item.mimeType, {
                                category: "image",
                                name: `E${shot.episode}S${shot.scene}-镜${shot.shot} 分镜图`,
                                tags: ["分镜图", `E${shot.episode}`, shot.camera],
                                prompt: item.prompt,
                                references: refIds,
                                sourceTaskId: item.taskId,
                                sourceNote: `分镜 ${shot.title}`,
                            });
                            ids.push(saved.id);
                            await this.storyboard.upsertShot(pipeline.projectId, {
                                ...shot,
                                imageAssetId: saved.id,
                                status: "image_ready",
                            });
                        }
                        return ids;
                    },
                },
                { sync: true },
            );
            tasks.push(task);
            if (!pipeline.taskIds.includes(task.id)) pipeline.taskIds.push(task.id);
        }

        pipeline.stage = "images_generated";
        this.savePipeline(pipeline);
        return {
            pipeline: this.getPipeline(pipeline.id)!,
            shots: this.storyboard.listShots(pipeline.projectId).filter((s) => s.episode === pipeline.episodeNumber),
            tasks,
        };
    }

    /**
     * 第 4 步：批量图生视频（严格校验闸门 4：出片确认；带幂等键防重复扣费）。
     * 续接链按依赖顺序串行执行：上一镜失败/未成功出片时下游直接标记 blocked，不调用 Provider、不消耗额度。
     * 每条成功出片后自动执行纯本地 ffmpeg 质检并写入 SQLite 尝试/质检记录。
     */
    async runBatchVideos(pipelineId: string): Promise<{
        pipeline: AgentPipelineRecord;
        shots: StoryboardShotRecord[];
        tasks: GenerationTaskRecord[];
        chain: ChainExecutionStep[];
    }> {
        const pipeline = this.getPipeline(pipelineId);
        if (!pipeline) throw new Error("PIPELINE_NOT_FOUND");
        if (!pipeline.gates.renderApproved) {
            throw new GateBlockedError("renderApproved", "未通过闸门 4「出片确认」，系统已拦截批量图生视频任务以防误耗额度。");
        }

        const project = this.storyboard.getProject(pipeline.projectId);
        const shots = this.storyboard.listShots(pipeline.projectId).filter((s) => s.episode === pipeline.episodeNumber);
        const tasks: GenerationTaskRecord[] = [];
        const chain: ChainExecutionStep[] = [];
        const runtimeState = new Map<string, "completed" | "failed" | "blocked">();
        const continuation = new ContinuationService(this.storage, this.assets, this.storyboard);
        const qc = new ShotQcService(this.storage, this.assets, this.storyboard);
        let lastFrameAssetId: string | undefined;

        for (const shot of shots) {
            const resolved = project ? resolveContinuation(shot, shots, project.memory) : { mode: "none" as const, fromShotId: null, source: "none" as const, episodeContinuous: false };
            const prev = resolved.fromShotId ? shots.find((s) => s.id === resolved.fromShotId) : undefined;
            const continuationMeta =
                prev && resolved.mode !== "none"
                    ? {
                          mode: resolved.mode,
                          fromShotId: prev.id,
                          fromTitle: prev.title,
                          source: resolved.source === "episode" ? ("episode" as const) : ("explicit" as const),
                      }
                    : null;

            if (continuationMeta) {
                const upstreamState = runtimeState.get(continuationMeta.fromShotId);
                if (upstreamState !== "completed") {
                    runtimeState.set(shot.id, "blocked");
                    chain.push({
                        shotId: shot.id,
                        orderLabel: shotOrderLabel(shot),
                        title: shot.title,
                        state: "blocked",
                        reason: `上一镜「${continuationMeta.fromTitle}」未成功出片（${upstreamState ?? "未执行"}），下游续接镜头已阻断，未调用 Provider。`,
                        videoAssetId: shot.videoAssetId,
                        continuation: continuationMeta,
                        qc: null,
                    });
                    continue;
                }
            }

            let audioRefInfo: { available: boolean; note: string } | null = null;
            try {
                const { plan, continuation: contInfo } = await continuation.prepareVideoPlan(shot);
                audioRefInfo = contInfo?.audioReference
                    ? { available: contInfo.audioReference.available, note: contInfo.audioReference.note }
                    : null;
                const refIds = plan.referenceAssetIds;
                const idemKey = continuationMeta
                    ? `pipe:${pipeline.id}:shot:${shot.id}:video:${continuationMeta.mode}:${continuationMeta.fromShotId}`
                    : `pipe:${pipeline.id}:shot:${shot.id}:video`;
                const { task } = await this.providers.submitTask(
                    {
                        idempotencyKey: idemKey,
                        projectId: pipeline.projectId,
                        canvasProjectId: pipeline.canvasProjectId,
                        nodeId: shot.canvasNodeId,
                        shotId: shot.id,
                        kind: "video",
                        prompt: plan.prompt,
                        params: plan.params,
                        referenceAssetIds: refIds,
                        resolveReferences: (ids) => this.assets.loadReferenceImages(ids),
                        onBinaryOutput: async (items) => {
                            const ids: string[] = [];
                            for (const item of items) {
                                const saved = await this.assets.saveAssetFromBuffer(item.buffer, item.mimeType, {
                                    category: "video",
                                    name: `E${shot.episode}S${shot.scene}-镜${shot.shot} 视频片段`,
                                    tags: [
                                        "分镜视频",
                                        `E${shot.episode}`,
                                        shot.camera,
                                        ...(continuationMeta ? ["续集链", continuationMeta.mode === "extend" ? "成片续拍" : "尾帧首帧"] : []),
                                    ],
                                    prompt: item.prompt,
                                    references: refIds,
                                    sourceTaskId: item.taskId,
                                    sourceNote: continuationMeta
                                        ? `分镜 ${shot.title} 续接上一镜「${continuationMeta.fromTitle}」出片（${continuationMeta.mode}）`
                                        : `分镜 ${shot.title} 出片`,
                                    metadata: {
                                        projectId: pipeline.projectId,
                                        shotId: shot.id,
                                        ...(continuationMeta
                                            ? { continuationMode: continuationMeta.mode, continueFromShotId: continuationMeta.fromShotId }
                                            : {}),
                                    },
                                });
                                ids.push(saved.id);
                                await this.storyboard.upsertShot(pipeline.projectId, {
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
                tasks.push(task);
                if (shot.imageAssetId) lastFrameAssetId = shot.imageAssetId;
                if (!pipeline.taskIds.includes(task.id)) pipeline.taskIds.push(task.id);

                if (task.status !== "completed") {
                    runtimeState.set(shot.id, "failed");
                    chain.push({
                        shotId: shot.id,
                        orderLabel: shotOrderLabel(shot),
                        title: shot.title,
                        state: "failed",
                        reason: task.errorMessage || `视频任务未完成（状态：${task.status}）`,
                        taskId: task.id,
                        videoAssetId: shot.videoAssetId,
                        continuation: continuationMeta,
                        qc: null,
                        audioReference: audioRefInfo,
                    });
                    continue;
                }

                const latestShot = this.storyboard.getShot(shot.id);
                let qcSummary: ChainExecutionStep["qc"] = null;
                if (latestShot?.videoAssetId) {
                    try {
                        const record = await qc.analyzeShot({
                            projectId: pipeline.projectId,
                            shotId: shot.id,
                            videoAssetId: latestShot.videoAssetId,
                            generationKind: "chain",
                            taskId: task.id,
                            promptUsed: plan.prompt,
                        });
                        qcSummary = { passed: record.passed, attemptNo: record.attemptNo, issues: record.issues };
                    } catch {
                        qcSummary = null;
                    }
                }
                runtimeState.set(shot.id, "completed");
                chain.push({
                    shotId: shot.id,
                    orderLabel: shotOrderLabel(shot),
                    title: shot.title,
                    state: "completed",
                    taskId: task.id,
                    videoAssetId: latestShot?.videoAssetId ?? shot.videoAssetId,
                    continuation: continuationMeta,
                    qc: qcSummary,
                    audioReference: audioRefInfo,
                });
            } catch (error) {
                const blocked = error instanceof ContinuationBlockedError;
                runtimeState.set(shot.id, blocked ? "blocked" : "failed");
                chain.push({
                    shotId: shot.id,
                    orderLabel: shotOrderLabel(shot),
                    title: shot.title,
                    state: blocked ? "blocked" : "failed",
                    reason: error instanceof Error ? error.message : String(error),
                    videoAssetId: shot.videoAssetId,
                    continuation: continuationMeta,
                    qc: null,
                    audioReference: audioRefInfo,
                });
            }
        }

        pipeline.stage = "videos_generated";
        this.savePipeline(pipeline);

        // 更新项目记忆（供续写下一集使用）
        this.storyboard.updateProjectMemory(pipeline.projectId, {
            lastEpisodeNumber: pipeline.episodeNumber,
            lastEpisodeEndFrameAssetId: lastFrameAssetId,
            lastEpisodeSummary: pipeline.script?.synopsis ?? pipeline.idea,
        });

        return {
            pipeline: this.getPipeline(pipeline.id)!,
            shots: this.storyboard.listShots(pipeline.projectId).filter((s) => s.episode === pipeline.episodeNumber),
            tasks,
            chain,
        };
    }

    /** 续写下一集：复用项目记忆（锁定角色、场景、上一集结尾帧） */
    async continueEpisode(parentPipelineId: string, nextIdea: string): Promise<{ pipeline: AgentPipelineRecord; shots: StoryboardShotRecord[] }> {
        const parent = this.getPipeline(parentPipelineId);
        if (!parent) throw new Error("PIPELINE_NOT_FOUND");
        const project = this.storyboard.getProject(parent.projectId);
        if (!project) throw new Error("PROJECT_NOT_FOUND");

        const result = await this.startPipeline({
            projectId: project.id,
            idea: nextIdea.trim() || `承接第${parent.episodeNumber}集悬念继续推进剧情`,
            aspectRatio: (project.aspectRatio as "9:16" | "16:9" | "1:1") || "9:16",
            shotCount: 4,
        });
        this.storage.studioDb.db
            .prepare("UPDATE agent_pipelines SET parent_pipeline_id = ? WHERE id = ?")
            .run(parent.id, result.pipeline.id);
        return {
            pipeline: this.getPipeline(result.pipeline.id)!,
            shots: result.shots,
        };
    }
}
