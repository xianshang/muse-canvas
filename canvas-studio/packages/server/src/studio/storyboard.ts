import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CanvasConnection, CanvasDocument, CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { FsStorage } from "../storage/fs-storage.js";
import type { StudioAssetService } from "./assets.js";
import type { CharacterMemoryEntry } from "./characters.js";
import {
    buildReferenceOrder,
    characterRefEntriesFromMemory,
    referenceOrderIds,
    type RegenerateContext,
} from "./reference-order.js";

export interface ProjectMemory {
    characters: CharacterMemoryEntry[];
    scenes: Array<{ name: string; description: string; assetId?: string }>;
    lastEpisodeNumber: number;
    lastEpisodeEndFrameAssetId?: string;
    lastEpisodeSummary?: string;
    /** 开启「整集连续续接」的集号列表 */
    continuousEpisodes?: number[];
    /** 整集连续续接默认模式：extend=上一镜成片续拍，last_frame=上一镜尾帧作本镜首帧 */
    continuousEpisodeMode?: "extend" | "last_frame";
    /** 带问题反馈重抽默认最大重试次数（默认 1，仅人工确认后执行） */
    qcMaxRetries?: number;
    /** 项目固定旁白 TTS 音色（整条分镜默认复用同一音色，保证旁白声线一致） */
    ttsVoice?: string;
}

export interface StudioProjectRecord {
    id: string;
    title: string;
    canvasProjectId: string;
    logline: string;
    aspectRatio: string;
    status: string;
    memory: ProjectMemory;
    shotCount?: number;
    createdAt: string;
    updatedAt: string;
}

export interface StoryboardShotRecord {
    id: string;
    projectId: string;
    canvasProjectId: string;
    canvasNodeId: string;
    episode: number;
    scene: number;
    shot: number;
    title: string;
    prompt: string;
    dialogue: string;
    camera: string;
    durationSec: number;
    aspectRatio: string;
    characterAssetIds: string[];
    sceneAssetId: string | null;
    referenceTags: string[];
    imageAssetId: string | null;
    firstFrameAssetId: string | null;
    lastFrameAssetId: string | null;
    videoMode: "standard" | "extend" | "edit";
    /** 续接上一镜：显式指定上一镜 shot id（空表示不单独指定） */
    continueFromShotId: string | null;
    /** 续接方式：none=不续接，extend=上一镜成片+video_mode extend 续拍，last_frame=上一镜尾帧作本镜首帧 */
    continuationMode: "none" | "extend" | "last_frame";
    videoAssetId: string | null;
    audioAssetId: string | null;
    status: "pending" | "image_ready" | "video_ready" | "failed";
    sortOrder: number;
    createdAt: string;
    updatedAt: string;
}

export const createProjectSchema = z.object({
    title: z.string().trim().min(1).max(120),
    logline: z.string().trim().max(500).default(""),
    aspectRatio: z.enum(["9:16", "16:9", "1:1"]).default("9:16"),
});

export const upsertShotSchema = z.object({
    id: z.string().trim().optional(),
    episode: z.number().int().min(1).default(1),
    scene: z.number().int().min(1).default(1),
    shot: z.number().int().min(1).default(1),
    title: z.string().trim().min(1).max(120),
    prompt: z.string().default(""),
    dialogue: z.string().default(""),
    camera: z.string().default("中景"),
    durationSec: z.number().min(1).max(30).default(5),
    aspectRatio: z.string().default("9:16"),
    characterAssetIds: z.array(z.string()).default([]),
    sceneAssetId: z.string().nullable().optional(),
    imageAssetId: z.string().nullable().optional(),
    firstFrameAssetId: z.string().nullable().optional(),
    lastFrameAssetId: z.string().nullable().optional(),
    videoMode: z.enum(["standard", "extend", "edit"]).optional(),
    continueFromShotId: z.string().nullable().optional(),
    continuationMode: z.enum(["none", "extend", "last_frame"]).optional(),
    videoAssetId: z.string().nullable().optional(),
    audioAssetId: z.string().nullable().optional(),
    status: z.enum(["pending", "image_ready", "video_ready", "failed"]).optional(),
    sortOrder: z.number().int().optional(),
});

export class StoryboardService {
    constructor(
        private readonly storage: FsStorage,
        private readonly assets: StudioAssetService,
    ) {}

    private rowToProject(row: Record<string, unknown>): StudioProjectRecord {
        const memRaw = JSON.parse(String(row.memory_json || "{}"));
        return {
            id: String(row.id),
            title: String(row.title),
            canvasProjectId: String(row.canvas_project_id),
            logline: String(row.logline || ""),
            aspectRatio: String(row.aspect_ratio || "9:16"),
            status: String(row.status || "draft"),
            memory: {
                characters: Array.isArray(memRaw.characters) ? memRaw.characters : [],
                scenes: Array.isArray(memRaw.scenes) ? memRaw.scenes : [],
                lastEpisodeNumber: Number(memRaw.lastEpisodeNumber ?? 0),
                lastEpisodeEndFrameAssetId: memRaw.lastEpisodeEndFrameAssetId,
                lastEpisodeSummary: memRaw.lastEpisodeSummary,
                continuousEpisodes: Array.isArray(memRaw.continuousEpisodes)
                    ? memRaw.continuousEpisodes.map((n: unknown) => Number(n)).filter((n: number) => Number.isInteger(n) && n > 0)
                    : [],
                continuousEpisodeMode:
                    memRaw.continuousEpisodeMode === "last_frame" ? "last_frame" : memRaw.continuousEpisodeMode === "extend" ? "extend" : undefined,
                qcMaxRetries:
                    typeof memRaw.qcMaxRetries === "number" && Number.isFinite(memRaw.qcMaxRetries)
                        ? Math.min(5, Math.max(1, Math.round(memRaw.qcMaxRetries)))
                        : undefined,
                ttsVoice: typeof memRaw.ttsVoice === "string" && memRaw.ttsVoice.trim() ? memRaw.ttsVoice.trim() : undefined,
            },
            createdAt: String(row.created_at),
            updatedAt: String(row.updated_at),
        };
    }

    private rowToShot(row: Record<string, unknown>): StoryboardShotRecord {
        return {
            id: String(row.id),
            projectId: String(row.project_id),
            canvasProjectId: String(row.canvas_project_id),
            canvasNodeId: String(row.canvas_node_id),
            episode: Number(row.episode ?? 1),
            scene: Number(row.scene ?? 1),
            shot: Number(row.shot ?? 1),
            title: String(row.title),
            prompt: String(row.prompt || ""),
            dialogue: String(row.dialogue || ""),
            camera: String(row.camera || "中景"),
            durationSec: Number(row.duration_sec ?? 5),
            aspectRatio: String(row.aspect_ratio || "9:16"),
            characterAssetIds: JSON.parse(String(row.character_asset_ids_json || "[]")),
            sceneAssetId: row.scene_asset_id ? String(row.scene_asset_id) : null,
            referenceTags: JSON.parse(String(row.reference_tags_json || "[]")),
            imageAssetId: row.image_asset_id ? String(row.image_asset_id) : null,
            firstFrameAssetId: row.first_frame_asset_id ? String(row.first_frame_asset_id) : null,
            lastFrameAssetId: row.last_frame_asset_id ? String(row.last_frame_asset_id) : null,
            videoMode: (String(row.video_mode || "standard") as StoryboardShotRecord["videoMode"]),
            continueFromShotId: row.continue_from_shot_id ? String(row.continue_from_shot_id) : null,
            continuationMode: (String(row.continuation_mode || "none") as StoryboardShotRecord["continuationMode"]),
            videoAssetId: row.video_asset_id ? String(row.video_asset_id) : null,
            audioAssetId: row.audio_asset_id ? String(row.audio_asset_id) : null,
            status: String(row.status || "pending") as StoryboardShotRecord["status"],
            sortOrder: Number(row.sort_order ?? 0),
            createdAt: String(row.created_at),
            updatedAt: String(row.updated_at),
        };
    }

    async createProject(raw: z.input<typeof createProjectSchema>): Promise<StudioProjectRecord> {
        const parsed = createProjectSchema.parse(raw);
        const now = new Date().toISOString();
        const projectId = `prj_${randomUUID().slice(0, 10)}`;
        const canvasProjectId = `canvas_${randomUUID().slice(0, 10)}`;

        const canvasDoc: CanvasDocument = {
            schemaVersion: 1,
            id: canvasProjectId,
            title: parsed.title,
            createdAt: now,
            updatedAt: now,
            nodes: [],
            connections: [],
        };
        await this.storage.save("projects", canvasProjectId, canvasDoc, "studio-storyboard");

        this.storage.studioDb.db
            .prepare(
                `INSERT INTO studio_projects (id, title, canvas_project_id, logline, aspect_ratio, status, memory_json, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, 'active', '{}', ?, ?)`,
            )
            .run(projectId, parsed.title, canvasProjectId, parsed.logline, parsed.aspectRatio, now, now);

        return this.getProject(projectId)!;
    }

    listProjects(): StudioProjectRecord[] {
        const rows = this.storage.studioDb.db
            .prepare("SELECT * FROM studio_projects ORDER BY updated_at DESC")
            .all() as Array<Record<string, unknown>>;
        return rows.map((row) => {
            const p = this.rowToProject(row);
            const countRow = this.storage.studioDb.db
                .prepare("SELECT COUNT(*) AS c FROM storyboard_shots WHERE project_id = ?")
                .get(p.id) as { c: number };
            p.shotCount = Number(countRow?.c ?? 0);
            return p;
        });
    }

    getProject(projectId: string): StudioProjectRecord | null {
        const row = this.storage.studioDb.db
            .prepare("SELECT * FROM studio_projects WHERE id = ? OR canvas_project_id = ?")
            .get(projectId, projectId) as Record<string, unknown> | undefined;
        if (!row) return null;
        const p = this.rowToProject(row);
        const countRow = this.storage.studioDb.db
            .prepare("SELECT COUNT(*) AS c FROM storyboard_shots WHERE project_id = ?")
            .get(p.id) as { c: number };
        p.shotCount = Number(countRow?.c ?? 0);
        return p;
    }

    updateProjectMemory(projectId: string, memoryPatch: Partial<ProjectMemory>): StudioProjectRecord | null {
        const project = this.getProject(projectId);
        if (!project) return null;
        const merged: ProjectMemory = { ...project.memory, ...memoryPatch };
        const now = new Date().toISOString();
        this.storage.studioDb.db
            .prepare("UPDATE studio_projects SET memory_json = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify(merged), now, project.id);
        return this.getProject(project.id);
    }

    listShots(projectId: string): StoryboardShotRecord[] {
        const project = this.getProject(projectId);
        if (!project) return [];
        const rows = this.storage.studioDb.db
            .prepare("SELECT * FROM storyboard_shots WHERE project_id = ? ORDER BY episode ASC, scene ASC, sort_order ASC, shot ASC")
            .all(project.id) as Array<Record<string, unknown>>;
        return rows.map((r) => this.rowToShot(r));
    }

    getShot(shotId: string): StoryboardShotRecord | null {
        const row = this.storage.studioDb.db
            .prepare("SELECT * FROM storyboard_shots WHERE id = ?")
            .get(shotId) as Record<string, unknown> | undefined;
        return row ? this.rowToShot(row) : null;
    }

    /** 只更新提示词，保持角色定妆图/场景图/首尾帧参考与其余参数不变 */
    async updateShotPrompt(shotId: string, prompt: string): Promise<StoryboardShotRecord | null> {
        const existing = this.getShot(shotId);
        if (!existing) return null;
        this.storage.studioDb.db
            .prepare("UPDATE storyboard_shots SET prompt = ?, updated_at = ? WHERE id = ?")
            .run(prompt, new Date().toISOString(), shotId);
        await this.syncToCanvas(existing.projectId);
        return this.getShot(shotId);
    }

    private computeReferenceTags(characterAssetIds: string[], sceneAssetId: string | null): string[] {
        const ids = [...characterAssetIds, ...(sceneAssetId ? [sceneAssetId] : [])];
        return ids.map((id, idx) => {
            const resolved = this.assets.resolveLockedAsset(id);
            const label = resolved ? `${resolved.name}${resolved.locked ? "·锁版" : ""}` : id;
            return `@Image${idx + 1} (${label})`;
        });
    }

    /** 统一参考排序的上下文：把项目记忆里的角色（主锚点 + 多视角参考）整理成排序输入 */
    buildReferenceContext(projectIdOrProject: string | StudioProjectRecord): RegenerateContext {
        const project = typeof projectIdOrProject === "string" ? this.getProject(projectIdOrProject) : projectIdOrProject;
        if (!project) return { characters: [] };
        return {
            characters: characterRefEntriesFromMemory(project.memory.characters, (id) => this.assets.resolveLockedAsset(id)?.id ?? id),
        };
    }

    /** 按全项目统一参考顺序生成 @ImageN 标签：角色主锚点 → 角色多视角参考 → 场景 → 首帧 → 尾帧 */
    private computeOrderedReferenceTags(input: {
        project: StudioProjectRecord;
        characterAssetIds: string[];
        sceneAssetId: string | null;
        firstFrameAssetId: string | null;
        lastFrameAssetId: string | null;
    }): string[] {
        const ctx = this.buildReferenceContext(input.project);
        const order = buildReferenceOrder({
            characters: ctx.characters,
            extraCharacterAssetIds: input.characterAssetIds,
            sceneAssetId: input.sceneAssetId,
            firstFrameAssetId: input.firstFrameAssetId,
            lastFrameAssetId: input.lastFrameAssetId,
        });
        return order.map((entry, idx) => {
            const resolved = this.assets.resolveLockedAsset(entry.assetId);
            const label = resolved ? `${resolved.name}${resolved.locked ? "·锁版" : ""}` : entry.name || entry.assetId;
            return `@Image${idx + 1} (${label})`;
        });
    }

    async upsertShot(projectId: string, raw: z.input<typeof upsertShotSchema>): Promise<StoryboardShotRecord> {
        const project = this.getProject(projectId);
        if (!project) throw new Error("PROJECT_NOT_FOUND");
        const parsed = upsertShotSchema.parse(raw);
        const existing = parsed.id ? this.getShot(parsed.id) : null;
        const now = new Date().toISOString();

        // 自动把引用角色资产解析到锁定版（防换脸漂移）
        const resolvedCharIds = parsed.characterAssetIds.map((id) => this.assets.resolveLockedAsset(id)?.id ?? id);
        const resolvedSceneId = parsed.sceneAssetId ? (this.assets.resolveLockedAsset(parsed.sceneAssetId)?.id ?? parsed.sceneAssetId) : null;
        const effectiveFirstFrameId =
            parsed.firstFrameAssetId !== undefined ? parsed.firstFrameAssetId : existing?.firstFrameAssetId ?? null;
        const effectiveLastFrameId = parsed.lastFrameAssetId !== undefined ? parsed.lastFrameAssetId : existing?.lastFrameAssetId ?? null;
        const referenceTags = this.computeOrderedReferenceTags({
            project,
            characterAssetIds: resolvedCharIds,
            sceneAssetId: resolvedSceneId,
            firstFrameAssetId: effectiveFirstFrameId,
            lastFrameAssetId: effectiveLastFrameId,
        });

        const id = existing?.id ?? parsed.id ?? `shot_${randomUUID().slice(0, 10)}`;
        const canvasNodeId = existing?.canvasNodeId ?? `node_${id}`;
        const continuationMode = parsed.continuationMode ?? existing?.continuationMode ?? "none";
        const continueFromShotId =
            parsed.continueFromShotId !== undefined ? parsed.continueFromShotId || null : existing?.continueFromShotId ?? null;
        if (continueFromShotId) {
            if (continueFromShotId === id) throw new Error("CONTINUATION_SELF_REFERENCE");
            const target = this.getShot(continueFromShotId);
            if (!target || target.projectId !== project.id) throw new Error("CONTINUATION_SHOT_NOT_FOUND");
            // 防环：沿上一镜链向上追溯，不能回到当前镜
            let cursor: StoryboardShotRecord | null = target;
            const visited = new Set<string>([id]);
            for (let i = 0; i < 64 && cursor; i += 1) {
                if (visited.has(cursor.id)) throw new Error("CONTINUATION_CYCLE");
                visited.add(cursor.id);
                cursor = cursor.continueFromShotId ? this.getShot(cursor.continueFromShotId) : null;
            }
        }
        const status =
            parsed.status ??
            (parsed.videoAssetId ? "video_ready" : parsed.imageAssetId ? "image_ready" : existing?.status ?? "pending");

        if (existing) {
            this.storage.studioDb.db
                .prepare(
                    `UPDATE storyboard_shots
                     SET episode = ?, scene = ?, shot = ?, title = ?, prompt = ?, dialogue = ?,
                         camera = ?, duration_sec = ?, aspect_ratio = ?, character_asset_ids_json = ?,
                         scene_asset_id = ?, reference_tags_json = ?, image_asset_id = ?,
                         first_frame_asset_id = ?, last_frame_asset_id = ?, video_mode = ?,
                         continue_from_shot_id = ?, continuation_mode = ?, video_asset_id = ?,
                         audio_asset_id = ?, status = ?, sort_order = ?, updated_at = ?
                     WHERE id = ?`,
                )
                .run(
                    parsed.episode,
                    parsed.scene,
                    parsed.shot,
                    parsed.title,
                    parsed.prompt,
                    parsed.dialogue,
                    parsed.camera,
                    parsed.durationSec,
                    parsed.aspectRatio,
                    JSON.stringify(resolvedCharIds),
                    resolvedSceneId,
                    JSON.stringify(referenceTags),
                    parsed.imageAssetId !== undefined ? parsed.imageAssetId : existing.imageAssetId,
                    parsed.firstFrameAssetId !== undefined ? parsed.firstFrameAssetId : existing.firstFrameAssetId,
                    parsed.lastFrameAssetId !== undefined ? parsed.lastFrameAssetId : existing.lastFrameAssetId,
                    parsed.videoMode ?? existing.videoMode ?? "standard",
                    continueFromShotId,
                    continuationMode,
                    parsed.videoAssetId !== undefined ? parsed.videoAssetId : existing.videoAssetId,
                    parsed.audioAssetId !== undefined ? parsed.audioAssetId : existing.audioAssetId,
                    status,
                    parsed.sortOrder ?? existing.sortOrder,
                    now,
                    id,
                );
        } else {
            const countRow = this.storage.studioDb.db
                .prepare("SELECT COUNT(*) AS c FROM storyboard_shots WHERE project_id = ?")
                .get(project.id) as { c: number };
            const sortOrder = parsed.sortOrder ?? Number(countRow?.c ?? 0);
            this.storage.studioDb.db
                .prepare(
                    `INSERT INTO storyboard_shots (
                        id, project_id, canvas_project_id, canvas_node_id, episode, scene, shot,
                        title, prompt, dialogue, camera, duration_sec, aspect_ratio,
                        character_asset_ids_json, scene_asset_id, reference_tags_json,
                        image_asset_id, first_frame_asset_id, last_frame_asset_id, video_mode,
                        continue_from_shot_id, continuation_mode,
                        video_asset_id, audio_asset_id, status, sort_order, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    id,
                    project.id,
                    project.canvasProjectId,
                    canvasNodeId,
                    parsed.episode,
                    parsed.scene,
                    parsed.shot,
                    parsed.title,
                    parsed.prompt,
                    parsed.dialogue,
                    parsed.camera,
                    parsed.durationSec,
                    parsed.aspectRatio,
                    JSON.stringify(resolvedCharIds),
                    resolvedSceneId,
                    JSON.stringify(referenceTags),
                    parsed.imageAssetId ?? null,
                    parsed.firstFrameAssetId ?? null,
                    parsed.lastFrameAssetId ?? null,
                    parsed.videoMode ?? "standard",
                    continueFromShotId,
                    continuationMode,
                    parsed.videoAssetId ?? null,
                    parsed.audioAssetId ?? null,
                    status,
                    sortOrder,
                    now,
                    now,
                );
        }

        await this.syncToCanvas(project.id);
        return this.getShot(id)!;
    }

    async reorderShots(projectId: string, orderedShotIds: string[]): Promise<StoryboardShotRecord[]> {
        const project = this.getProject(projectId);
        if (!project) throw new Error("PROJECT_NOT_FOUND");
        const now = new Date().toISOString();
        const stmt = this.storage.studioDb.db.prepare("UPDATE storyboard_shots SET sort_order = ?, shot = ?, updated_at = ? WHERE id = ? AND project_id = ?");
        orderedShotIds.forEach((shotId, idx) => {
            stmt.run(idx, idx + 1, now, shotId, project.id);
        });
        await this.syncToCanvas(project.id);
        return this.listShots(project.id);
    }

    async deleteShot(projectId: string, shotId: string): Promise<boolean> {
        const project = this.getProject(projectId);
        if (!project) return false;
        const res = this.storage.studioDb.db
            .prepare("DELETE FROM storyboard_shots WHERE id = ? AND project_id = ?")
            .run(shotId, project.id);
        if (Number(res.changes ?? 0) > 0) {
            await this.syncToCanvas(project.id);
            return true;
        }
        return false;
    }

    /**
     * 双向投影（轨道 -> 自由画布）：把分镜表与锁定角色/场景资产投影为原生 CanvasDocument 节点和连线，保留用户在自由画布手绘的其他节点。
     */
    async syncToCanvas(projectId: string): Promise<CanvasDocument> {
        const project = this.getProject(projectId);
        if (!project) throw new Error("PROJECT_NOT_FOUND");
        const shots = this.listShots(project.id);
        const existingRec = await this.storage.read<CanvasDocument>("projects", project.canvasProjectId);
        const now = new Date().toISOString();
        const doc: CanvasDocument = existingRec?.value
            ? structuredClone(existingRec.value)
            : {
                  schemaVersion: 1,
                  id: project.canvasProjectId,
                  title: project.title,
                  createdAt: now,
                  updatedAt: now,
                  nodes: [],
                  connections: [],
              };

        // 保留用户在自由画布添加的非分镜投影节点
        const customNodes = doc.nodes.filter((n) => !n.metadata?.storyboardProjected);
        const customEdges = doc.connections.filter((c) => !c.id.startsWith("edge_sb_"));

        const projectedNodes: CanvasNodeData[] = [];
        const projectedEdges: CanvasConnection[] = [];
        const addedAssetNodes = new Map<string, string>();

        const ensureAssetNode = (assetId: string) => {
            if (addedAssetNodes.has(assetId)) return addedAssetNodes.get(assetId)!;
            const asset = this.assets.resolveLockedAsset(assetId);
            if (!asset) return null;
            const nodeId = `node_ref_${asset.id}`;
            const colIndex = addedAssetNodes.size;
            projectedNodes.push({
                id: nodeId,
                type: asset.mimeType.startsWith("image/") ? "image" : asset.mimeType.startsWith("video/") ? "video" : "audio",
                title: `[参考] ${asset.name}${asset.locked ? " · 锁版" : ""}`,
                position: { x: 80 + colIndex * 280, y: 60 },
                width: 240,
                height: 190,
                metadata: {
                    status: "success",
                    storageKey: asset.workspaceKey ?? undefined,
                    mimeType: asset.mimeType,
                    bytes: asset.sizeBytes,
                    mediaKind: asset.mimeType.startsWith("image/") ? "image" : "video",
                    studioAssetId: asset.id,
                    studioAssetLocked: asset.locked,
                    storyboardProjected: true,
                },
            });
            addedAssetNodes.set(assetId, nodeId);
            return nodeId;
        };

        shots.forEach((shot, index) => {
            const vidAsset = shot.videoAssetId ? this.assets.getAsset(shot.videoAssetId) : null;
            const imgAsset = shot.imageAssetId ? this.assets.getAsset(shot.imageAssetId) : null;
            const primaryAsset = vidAsset ?? imgAsset;
            const nodeType = vidAsset ? "video" : "image";

            projectedNodes.push({
                id: shot.canvasNodeId,
                type: nodeType,
                title: `E${shot.episode}S${shot.scene}-镜${shot.shot} · ${shot.title}`,
                position: { x: 80 + (index % 4) * 340, y: 310 + Math.floor(index / 4) * 290 },
                width: 300,
                height: 230,
                metadata: {
                    status: shot.status === "failed" ? "error" : primaryAsset ? "success" : "idle",
                    prompt: shot.prompt,
                    composerContent: shot.prompt,
                    seconds: String(shot.durationSec),
                    size: shot.aspectRatio,
                    storageKey: primaryAsset?.workspaceKey ?? undefined,
                    mimeType: primaryAsset?.mimeType,
                    bytes: primaryAsset?.sizeBytes,
                    mediaKind: vidAsset ? "video" : imgAsset ? "image" : undefined,
                    storyboardProjected: true,
                    storyboard: {
                        shotId: shot.id,
                        episode: shot.episode,
                        scene: shot.scene,
                        shot: shot.shot,
                        camera: shot.camera,
                        dialogue: shot.dialogue,
                        referenceTags: shot.referenceTags,
                        continueFromShotId: shot.continueFromShotId,
                        continuationMode: shot.continuationMode,
                    },
                },
            });

            // 资产 -> 分镜连线（统一参考顺序：角色主锚点 → 多视角 → 场景 → 首帧 → 尾帧）
            const refIds = referenceOrderIds({
                characters: characterRefEntriesFromMemory(project.memory.characters, (id) => this.assets.resolveLockedAsset(id)?.id ?? id),
                extraCharacterAssetIds: shot.characterAssetIds,
                sceneAssetId: shot.sceneAssetId,
                firstFrameAssetId: shot.firstFrameAssetId,
                lastFrameAssetId: shot.lastFrameAssetId,
            });
            refIds.forEach((refId, refIdx) => {
                const refNodeId = ensureAssetNode(refId);
                if (refNodeId) {
                    projectedEdges.push({
                        id: `edge_sb_ref_${shot.id}_${refIdx + 1}`,
                        fromNodeId: refNodeId,
                        toNodeId: shot.canvasNodeId,
                    });
                }
            });

            // 分镜顺序连线
            if (index > 0) {
                projectedEdges.push({
                    id: `edge_sb_seq_${shots[index - 1].id}_${shot.id}`,
                    fromNodeId: shots[index - 1].canvasNodeId,
                    toNodeId: shot.canvasNodeId,
                });
            }
            // 显式续接关联连线（续接上一镜）
            if (shot.continueFromShotId && shot.continuationMode !== "none") {
                const fromShot = shots.find((s) => s.id === shot.continueFromShotId);
                if (fromShot) {
                    projectedEdges.push({
                        id: `edge_sb_cont_${fromShot.id}_${shot.id}`,
                        fromNodeId: fromShot.canvasNodeId,
                        toNodeId: shot.canvasNodeId,
                    });
                }
            }
        });

        doc.nodes = [...customNodes, ...projectedNodes];
        doc.connections = [...customEdges, ...projectedEdges];
        doc.updatedAt = now;
        await this.storage.save("projects", project.canvasProjectId, doc, "studio-storyboard");
        return doc;
    }

    /**
     * 双向投影（自由画布 -> 分镜道）：读取画布最新节点 prompt/连线，反写回分镜道投影视图。
     */
    async syncFromCanvas(projectId: string): Promise<{ project: StudioProjectRecord; shots: StoryboardShotRecord[]; canvasNodeCount: number }> {
        const project = this.getProject(projectId);
        if (!project) throw new Error("PROJECT_NOT_FOUND");
        const rec = await this.storage.read<CanvasDocument>("projects", project.canvasProjectId);
        const doc = rec?.value;
        if (!doc) {
            return { project, shots: this.listShots(project.id), canvasNodeCount: 0 };
        }

        const now = new Date().toISOString();
        const nodeMap = new Map(doc.nodes.map((n) => [n.id, n]));
        for (const node of doc.nodes) {
            const sbMeta = node.metadata?.storyboard as { shotId?: string; episode?: number; scene?: number; shot?: number } | undefined;
            if (!sbMeta?.shotId) continue;
            const existing = this.getShot(sbMeta.shotId);
            if (!existing) continue;

            // 根据画布入边顺序重新计算 @Image1... 编号
            const incoming = doc.connections.filter((c) => c.toNodeId === node.id);
            const incomingAssetIds: string[] = [];
            for (const edge of incoming) {
                const fromNode = nodeMap.get(edge.fromNodeId);
                const assetId = fromNode?.metadata?.studioAssetId;
                if (typeof assetId === "string") incomingAssetIds.push(assetId);
            }
            const nextPrompt = typeof node.metadata?.prompt === "string" ? node.metadata.prompt : existing.prompt;
            const nextTags = incomingAssetIds.length > 0 ? this.computeReferenceTags(incomingAssetIds, null) : existing.referenceTags;
            this.storage.studioDb.db
                .prepare("UPDATE storyboard_shots SET prompt = ?, reference_tags_json = ?, updated_at = ? WHERE id = ?")
                .run(nextPrompt, JSON.stringify(nextTags), now, existing.id);
        }

        return {
            project: this.getProject(project.id)!,
            shots: this.listShots(project.id),
            canvasNodeCount: doc.nodes.length,
        };
    }
}
