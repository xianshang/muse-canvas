import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { FsStorage } from "../storage/fs-storage.js";
import type { GenerationTaskRecord, ProviderManager } from "../providers/manager.js";
import type { StudioAssetService } from "./assets.js";
import type { StoryboardService } from "./storyboard.js";

/** 结构化角色设定卡字段（全部可编辑；锁定后所有生成路径原样引用） */
export const CHARACTER_PROFILE_FIELDS = [
    { key: "age", label: "年龄感", hint: "如 26 岁 / 二十出头" },
    { key: "face", label: "脸型与五官特征", hint: "如 鹅蛋脸、清冷杏眼、高鼻梁、薄唇" },
    { key: "hair", label: "发型发色", hint: "如 及肩黑直发、微湿质感、中分" },
    { key: "costume", label: "服装", hint: "如 深灰双排扣风衣、黑色高领内搭" },
    { key: "accessories", label: "配饰", hint: "如 银色腕表、细框耳饰（没有可填「无」）" },
    { key: "build", label: "体态", hint: "如 身形修长挺拔、肩线利落" },
    { key: "temperament", label: "气质", hint: "如 冷静克制、目光锐利" },
    { key: "signature", label: "标志物", hint: "如 左腕旧铜色时间码怀表" },
] as const;

export type CharacterProfileFieldKey = (typeof CHARACTER_PROFILE_FIELDS)[number]["key"];
export type CharacterProfileFields = Record<CharacterProfileFieldKey, string>;

export const EMPTY_CHARACTER_PROFILE: CharacterProfileFields = {
    age: "",
    face: "",
    hair: "",
    costume: "",
    accessories: "",
    build: "",
    temperament: "",
    signature: "",
};

export const CASTING_ANGLES = ["front", "side", "three_quarter"] as const;
export type CastingAngle = (typeof CASTING_ANGLES)[number];

export const CASTING_ANGLE_LABEL: Record<string, string> = {
    front: "正面",
    side: "侧面",
    three_quarter: "四分之三侧面",
    custom: "自定义参考",
};

const DRAFT_MARKERS = ["待确认", "待补充"];

export function normalizeProfile(raw: unknown): CharacterProfileFields {
    const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const out: CharacterProfileFields = { ...EMPTY_CHARACTER_PROFILE };
    for (const field of CHARACTER_PROFILE_FIELDS) {
        const value = src[field.key];
        out[field.key] = typeof value === "string" ? value.trim().slice(0, 240) : "";
    }
    return out;
}

export function isDraftPlaceholder(value: string): boolean {
    return DRAFT_MARKERS.some((marker) => value.includes(marker));
}

export function missingProfileFields(profile: Partial<CharacterProfileFields> | undefined | null): CharacterProfileFieldKey[] {
    const normalized = normalizeProfile(profile);
    return CHARACTER_PROFILE_FIELDS.filter((f) => !normalized[f.key] || isDraftPlaceholder(normalized[f.key])).map((f) => f.key);
}

export function isProfileComplete(profile: Partial<CharacterProfileFields> | undefined | null): boolean {
    return missingProfileFields(profile).length === 0;
}

export function missingProfileFieldLabels(profile: Partial<CharacterProfileFields> | undefined | null): string[] {
    const missing = new Set(missingProfileFields(profile));
    return CHARACTER_PROFILE_FIELDS.filter((f) => missing.has(f.key)).map((f) => f.label);
}

export function formatCharacterProfileInline(profile: Partial<CharacterProfileFields> | undefined | null): string {
    const p = normalizeProfile(profile);
    return CHARACTER_PROFILE_FIELDS.map((f) => `${f.label} ${p[f.key] || "未填写"}`).join("，");
}

/** 剧本只有角色名、没有外观描述时给出的结构化草稿：全部字段可编辑，含「待确认」标记，确认前不可生成定妆 */
export function buildCharacterProfileDraft(name: string, role?: string): CharacterProfileFields {
    const lead = !role || /主角|核心|关键/.test(role);
    return {
        age: `${lead ? "25–30 岁" : "28–35 岁"}（待确认）`,
        face: `（待确认）${name}的脸型与五官：如鹅蛋脸、清冷杏眼、高鼻梁`,
        hair: "（待确认）发型发色：如及肩黑直发、微湿质感",
        costume: "（待确认）服装：如深灰双排扣风衣、黑色高领内搭",
        accessories: "（待确认）配饰：如银色腕表、细框耳饰（没有可填「无」）",
        build: "（待确认）体态：如身形修长挺拔、肩线利落",
        temperament: "（待确认）气质：如冷静克制、目光锐利",
        signature: "（待确认）标志物：如左腕旧铜色时间码怀表",
    };
}

const VIEW_PROMPT: Record<CastingAngle, string> = {
    front: "正面标准定妆，平视镜头，双肩水平，完整展示正面五官、发型与服装",
    side: "90° 侧面标准定妆，平视镜头，完整展示侧脸轮廓、发型层次与服装侧面剪影",
    three_quarter: "45° 四分之三侧面标准定妆，微侧身望向镜头，展示立体五官与服装层次",
};

/**
 * 由结构化设定卡拼装定妆提示词（三视图共用同一套设定卡字段与统一画风光线）。
 * 不再使用「电影级角色定妆照，主角，面部特征稳定」这类兜底泛化描述。
 */
export function buildCharacterDesignPrompt(
    name: string,
    profile: Partial<CharacterProfileFields> | undefined | null,
    opts: { angle: CastingAngle; role?: string },
): string {
    const p = normalizeProfile(profile);
    const parts = CHARACTER_PROFILE_FIELDS.map((f) => `${f.label}：${p[f.key]}`);
    const angleLabel = CASTING_ANGLE_LABEL[opts.angle] ?? opts.angle;
    return [
        `角色定妆设定图（${angleLabel}）：${name}${opts.role ? `（${opts.role}）` : ""}。`,
        `【结构化角色设定卡】${parts.join("；")}。`,
        "【统一画风与光线】电影写实定妆摄影，同一角色三视图统一画风：柔和中性棚拍主光加轻微轮廓光，浅灰无缝背景，自然皮肤纹理与真实布料质感，色彩克制统一，无文字无水印。",
        `【本张视角】${VIEW_PROMPT[opts.angle]}；与同一角色其他视角（正面 / 侧面 / 四分之三侧面）保持同一人物、同一发型发色、同一套服装与配饰、同一标志物。`,
    ].join("\n");
}

/** 锁定设定卡后的固定字段引用块：拼进分镜提示词 / 重绘重抽 / 续集链 / 定妆提示词 */
export function buildCharacterConsistencyClause(
    characters: Array<{
        name: string;
        profile?: Partial<CharacterProfileFields> | null;
        profileConfirmed?: boolean;
        profileLocked?: boolean;
    }>,
): string {
    const ready = (characters ?? []).filter(
        (c) => c.profile && (c.profileConfirmed || c.profileLocked) && isProfileComplete(c.profile),
    );
    if (ready.length === 0) return "";
    const blocks = ready.map((c) => `${c.name}（${formatCharacterProfileInline(c.profile)}）`);
    return `【角色固定设定】${blocks.join("；")}。以上为已确认/锁定的角色设定卡，必须与对应角色定妆主锚点保持同一人物：五官、发型发色、服装、配饰、体态与标志物不得改变。`;
}

export class CharacterProfileError extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly extra?: { characterName?: string; missingFields?: string[]; characters?: string[] },
    ) {
        super(message);
        this.name = "CharacterProfileError";
    }
}

export type CharacterVersionStatus = "candidate" | "locked" | "eliminated";

export interface CharacterVersionRecord {
    id: string;
    projectId: string;
    characterName: string;
    versionNo: number;
    assetId: string;
    assetUrl: string;
    viewAngle: string;
    viewAngleLabel: string;
    profileSnapshot: CharacterProfileFields;
    promptUsed: string;
    status: CharacterVersionStatus;
    isMain: boolean;
    sourceTaskId: string | null;
    createdAt: string;
}

export interface CharacterViewRef {
    angle: string;
    assetId: string;
    versionId?: string;
    label?: string;
}

export interface CharacterMemoryEntry {
    name: string;
    description: string;
    role?: string;
    assetId?: string;
    mainAssetId?: string;
    locked?: boolean;
    voice?: string;
    profile?: CharacterProfileFields;
    profileConfirmed?: boolean;
    profileConfirmedAt?: string;
    profileLocked?: boolean;
    profileLockedAt?: string;
    profileDraft?: boolean;
    mainVersionId?: string;
    views?: CharacterViewRef[];
}

export interface ShotCharacterVersionRef {
    name: string;
    versionId: string;
    versionNo: number;
    status: CharacterVersionStatus;
    statusLabel: string;
    assetId: string;
    viewAngle: string;
    viewAngleLabel: string;
    label: string;
}

export const CHARACTER_VERSION_STATUS_LABEL: Record<CharacterVersionStatus, string> = {
    candidate: "待选",
    locked: "已锁版",
    eliminated: "已淘汰",
};

/** 分镜引用版本：锁定后引用主锚点的分镜据此显示「角色 vN·已锁版」 */
export function describeShotCharacterVersions(
    shot: { characterAssetIds?: string[] | null },
    versions: CharacterVersionRecord[],
): ShotCharacterVersionRef[] {
    const refIds = new Set(shot.characterAssetIds ?? []);
    const out: ShotCharacterVersionRef[] = [];
    const seen = new Set<string>();
    for (const v of versions) {
        if (!v.isMain || v.status === "eliminated" || !refIds.has(v.assetId) || seen.has(v.characterName)) continue;
        seen.add(v.characterName);
        const statusLabel = CHARACTER_VERSION_STATUS_LABEL[v.status] ?? v.status;
        out.push({
            name: v.characterName,
            versionId: v.id,
            versionNo: v.versionNo,
            status: v.status,
            statusLabel,
            assetId: v.assetId,
            viewAngle: v.viewAngle,
            viewAngleLabel: v.viewAngleLabel,
            label: `${v.characterName} v${v.versionNo}·${statusLabel}`,
        });
    }
    return out;
}

export const updateCharacterProfileSchema = z.object({
    profile: z.record(z.string().max(240)).optional(),
    confirm: z.boolean().optional(),
    lock: z.boolean().optional(),
    unlock: z.boolean().optional(),
    role: z.string().trim().max(40).optional(),
});

export const generateCharacterViewsSchema = z.object({
    angles: z.array(z.enum(["front", "side", "three_quarter"])).min(1).max(3).optional(),
    reroll: z.boolean().optional(),
    role: z.string().trim().max(40).optional(),
});

export const uploadCharacterViewSchema = z.object({
    angle: z.enum(["front", "side", "three_quarter", "custom"]).default("front"),
    filename: z.string().trim().max(120).optional(),
    mimeType: z.string().trim().max(60).optional(),
    base64: z.string().min(1),
});

const IMAGE_MIME_WHITELIST = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export class CharacterService {
    constructor(
        private readonly storage: FsStorage,
        private readonly assets: StudioAssetService,
        private readonly providers: ProviderManager,
        private readonly storyboard: StoryboardService,
    ) {}

    private rowToVersion(row: Record<string, unknown>): CharacterVersionRecord {
        const assetId = String(row.asset_id);
        return {
            id: String(row.id),
            projectId: String(row.project_id),
            characterName: String(row.character_name),
            versionNo: Number(row.version_no ?? 1),
            assetId,
            assetUrl: `/api/studio/assets/${encodeURIComponent(assetId)}/file`,
            viewAngle: String(row.view_angle || "front"),
            viewAngleLabel: CASTING_ANGLE_LABEL[String(row.view_angle || "front")] ?? String(row.view_angle || "front"),
            profileSnapshot: normalizeProfile(JSON.parse(String(row.profile_snapshot_json || "{}"))),
            promptUsed: String(row.prompt_used || ""),
            status: String(row.status || "candidate") as CharacterVersionStatus,
            isMain: Number(row.is_main ?? 0) === 1,
            sourceTaskId: row.source_task_id ? String(row.source_task_id) : null,
            createdAt: String(row.created_at),
        };
    }

    listProjectVersions(projectId: string, characterName?: string): CharacterVersionRecord[] {
        const project = this.storyboard.getProject(projectId);
        if (!project) return [];
        const rows = characterName
            ? (this.storage.studioDb.db
                  .prepare("SELECT * FROM character_versions WHERE project_id = ? AND character_name = ? ORDER BY version_no DESC")
                  .all(project.id, characterName) as Array<Record<string, unknown>>)
            : (this.storage.studioDb.db
                  .prepare("SELECT * FROM character_versions WHERE project_id = ? ORDER BY character_name ASC, version_no DESC")
                  .all(project.id) as Array<Record<string, unknown>>);
        return rows.map((row) => this.rowToVersion(row));
    }

    getVersion(versionId: string): CharacterVersionRecord | null {
        const row = this.storage.studioDb.db
            .prepare("SELECT * FROM character_versions WHERE id = ?")
            .get(versionId) as Record<string, unknown> | undefined;
        return row ? this.rowToVersion(row) : null;
    }

    listCharacters(projectId: string): Array<CharacterMemoryEntry & { versions: CharacterVersionRecord[]; missingFields: string[] }> {
        const project = this.storyboard.getProject(projectId);
        if (!project) return [];
        const allVersions = this.listProjectVersions(project.id);
        return project.memory.characters.map((c) => {
            const profile = normalizeProfile(c.profile);
            return {
                ...c,
                profile,
                missingFields: missingProfileFieldLabels(profile),
                versions: allVersions.filter((v) => v.characterName === c.name),
            };
        });
    }

    private findCharacter(projectId: string, name: string): { entry: CharacterMemoryEntry; index: number } {
        const project = this.storyboard.getProject(projectId);
        if (!project) throw new CharacterProfileError("PROJECT_NOT_FOUND", "项目不存在");
        const characters = project.memory.characters ?? [];
        const index = characters.findIndex((c) => c.name === name);
        if (index < 0) {
            throw new CharacterProfileError("CHARACTER_NOT_FOUND", `项目中没有名为「${name}」的角色`, { characterName: name });
        }
        const raw = characters[index] as CharacterMemoryEntry;
        const entry: CharacterMemoryEntry = {
            ...raw,
            description: raw.description ?? "",
            profile: normalizeProfile(raw.profile),
            views: Array.isArray(raw.views) ? raw.views : [],
        };
        return { entry, index };
    }

    private saveCharacter(projectId: string, entry: CharacterMemoryEntry): void {
        const project = this.storyboard.getProject(projectId);
        if (!project) throw new CharacterProfileError("PROJECT_NOT_FOUND", "项目不存在");
        const characters = [...(project.memory.characters ?? [])];
        const index = characters.findIndex((c) => c.name === entry.name);
        if (index >= 0) characters[index] = entry;
        else characters.push(entry);
        this.storyboard.updateProjectMemory(project.id, { characters });
        this.syncPipelineAssetPlan(project.id, entry);
    }

    /** 同步最新流水线 assetPlan 中同名的角色，保证阶段 2 UI 与项目记忆一致 */
    private syncPipelineAssetPlan(projectId: string, entry: CharacterMemoryEntry): void {
        const db = this.storage.studioDb.db;
        const row = db
            .prepare("SELECT id, asset_plan_json FROM agent_pipelines WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1")
            .get(projectId) as { id?: string; asset_plan_json?: string } | undefined;
        if (!row?.id || !row.asset_plan_json) return;
        let plan: { characters?: Array<Record<string, unknown>> } & Record<string, unknown>;
        try {
            plan = JSON.parse(String(row.asset_plan_json));
        } catch {
            return;
        }
        if (!Array.isArray(plan.characters)) return;
        let changed = false;
        plan.characters = plan.characters.map((c) => {
            if (c.name !== entry.name) return c;
            changed = true;
            return {
                ...c,
                role: entry.role ?? c.role,
                visualPrompt: entry.description || c.visualPrompt,
                assetId: entry.mainAssetId ?? entry.assetId ?? c.assetId,
                mainAssetId: entry.mainAssetId ?? entry.assetId,
                locked: Boolean(entry.locked || entry.profileLocked),
                profile: entry.profile,
                profileConfirmed: Boolean(entry.profileConfirmed),
                profileLocked: Boolean(entry.profileLocked),
                profileDraft: Boolean(entry.profileDraft),
                views: entry.views ?? [],
            };
        });
        if (!changed) return;
        db.prepare("UPDATE agent_pipelines SET asset_plan_json = ?, updated_at = ? WHERE id = ?").run(
            JSON.stringify(plan),
            new Date().toISOString(),
            row.id,
        );
    }

    /** 编辑/确认/锁定/解锁结构化角色设定卡 */
    async updateProfile(
        projectId: string,
        name: string,
        raw: z.input<typeof updateCharacterProfileSchema>,
    ): Promise<{ character: CharacterMemoryEntry; missingFields: string[] }> {
        const body = updateCharacterProfileSchema.parse(raw);
        const { entry } = this.findCharacter(projectId, name);
        const current = normalizeProfile(entry.profile);

        if (body.unlock === true) {
            entry.profileLocked = false;
            delete entry.profileLockedAt;
        }
        if (body.profile !== undefined) {
            if (entry.profileLocked) {
                throw new CharacterProfileError(
                    "PROFILE_LOCKED",
                    `角色「${name}」的设定卡已锁定，如需修改请先解锁。`,
                    { characterName: name },
                );
            }
            const next = { ...current };
            for (const field of CHARACTER_PROFILE_FIELDS) {
                const value = body.profile[field.key];
                if (typeof value === "string") next[field.key] = value.trim().slice(0, 240);
            }
            entry.profile = next;
            entry.profileDraft = false;
            // 设定卡被手改后需要重新确认，避免未经确认的字段被锁定引用
            if (entry.profileConfirmed && missingProfileFields(next).length > 0) {
                entry.profileConfirmed = false;
                delete entry.profileConfirmedAt;
            }
            if (entry.profileConfirmed && JSON.stringify(next) !== JSON.stringify(current)) {
                entry.profileConfirmed = false;
                delete entry.profileConfirmedAt;
            }
        }
        if (body.role !== undefined) entry.role = body.role || entry.role;

        if (body.confirm === true) {
            const missing = missingProfileFieldLabels(entry.profile);
            if (missing.length > 0) {
                throw new CharacterProfileError(
                    "PROFILE_INCOMPLETE",
                    `角色「${name}」的设定卡还有 ${missing.length} 项待补全：${missing.join("、")}。请补全后再确认锁定，系统不会用泛化描述盲生定妆。`,
                    { characterName: name, missingFields: missing },
                );
            }
            entry.profileConfirmed = true;
            entry.profileConfirmedAt = new Date().toISOString();
            entry.profileDraft = false;
            entry.description = formatCharacterProfileInline(entry.profile);
        }
        if (body.lock === true) {
            const missing = missingProfileFieldLabels(entry.profile);
            if (missing.length > 0) {
                throw new CharacterProfileError(
                    "PROFILE_INCOMPLETE",
                    `角色「${name}」的设定卡还有 ${missing.length} 项待补全：${missing.join("、")}，补全后才能锁定。`,
                    { characterName: name, missingFields: missing },
                );
            }
            entry.profileConfirmed = true;
            entry.profileConfirmedAt = entry.profileConfirmedAt ?? new Date().toISOString();
            entry.profileLocked = true;
            entry.profileLockedAt = new Date().toISOString();
            entry.profileDraft = false;
            entry.description = formatCharacterProfileInline(entry.profile);
        }
        this.saveCharacter(projectId, entry);
        return { character: entry, missingFields: missingProfileFieldLabels(entry.profile) };
    }

    /** 生成三视图定妆（正面 / 侧面 / 四分之三侧面）：每次生成/重抽都新增版本，不覆盖旧版本 */
    async generateViews(
        projectId: string,
        name: string,
        raw: z.input<typeof generateCharacterViewsSchema> = {},
    ): Promise<{ character: CharacterMemoryEntry; versions: CharacterVersionRecord[]; tasks: GenerationTaskRecord[]; createdVersionIds: string[] }> {
        const body = generateCharacterViewsSchema.parse(raw);
        const { entry } = this.findCharacter(projectId, name);
        const profile = normalizeProfile(entry.profile);
        const missing = missingProfileFieldLabels(profile);
        if (missing.length > 0 || !(entry.profileConfirmed || entry.profileLocked)) {
            throw new CharacterProfileError(
                "PROFILE_NOT_CONFIRMED",
                missing.length > 0
                    ? `角色「${name}」的结构化设定卡还有 ${missing.length} 项待补全（${missing.join("、")}），请补全并确认后再生成定妆，避免泛化盲生。`
                    : `角色「${name}」的结构化设定卡尚未确认，请先确认（建议锁定）后再生成三视图定妆。`,
                { characterName: name, missingFields: missing },
            );
        }
        const angles = body.angles && body.angles.length > 0 ? [...new Set(body.angles)] : [...CASTING_ANGLES];
        const tasks: GenerationTaskRecord[] = [];
        const createdVersionIds: string[] = [];
        for (const angle of angles) {
            const prompt = buildCharacterDesignPrompt(name, profile, { angle, role: entry.role });
            const lineageId = `char_${projectId}_${name}_${angle}`;
            const nonce = `${Date.now()}_${randomUUID().slice(0, 6)}`;
            let createdVersion: CharacterVersionRecord | null = null;
            const { task } = await this.providers.submitTask(
                {
                    idempotencyKey: `charview:${projectId}:${name}:${angle}:${nonce}`,
                    projectId,
                    kind: "image",
                    prompt,
                    params: { aspectRatio: "3:4", n: 1 },
                    onBinaryOutput: async (items) => {
                        const ids: string[] = [];
                        for (const item of items) {
                            const saved = await this.assets.saveAssetFromBuffer(item.buffer, item.mimeType, {
                                category: "character",
                                name: `${name}·定妆${CASTING_ANGLE_LABEL[angle]}`,
                                tags: [
                                    "角色定妆",
                                    "三视图",
                                    `视角:${CASTING_ANGLE_LABEL[angle]}`,
                                    `角色:${name}`,
                                    `项目:${projectId}`,
                                ],
                                lineageId,
                                prompt: item.prompt,
                                sourceTaskId: item.taskId,
                                licenseStatus: "self_owned",
                                sourceNote: `角色「${name}」结构化设定卡定妆（${CASTING_ANGLE_LABEL[angle]}）· 项目 ${projectId}`,
                                metadata: {
                                    projectId,
                                    characterName: name,
                                    viewAngle: angle,
                                    role: "character_casting",
                                    profileSnapshot: profile,
                                    profileLocked: Boolean(entry.profileLocked),
                                },
                            });
                            ids.push(saved.id);
                            createdVersion = this.insertVersion({
                                projectId,
                                characterName: name,
                                assetId: saved.id,
                                viewAngle: angle,
                                profile,
                                prompt,
                                sourceTaskId: item.taskId,
                            });
                        }
                        return ids;
                    },
                },
                { sync: true },
            );
            tasks.push(task);
            if (createdVersion) {
                const v = createdVersion as CharacterVersionRecord;
                createdVersionIds.push(v.id);
                // 首个主锚点：还没有主锚点时自动指定本次生成的正面（或第一张）为暂定主锚点（状态仍为待选）
                if (!entry.mainVersionId && !entry.mainAssetId) {
                    this.applyMainVersion(projectId, entry, v, false);
                }
            }
        }
        this.rebuildViews(projectId, entry);
        const versions = this.listProjectVersions(projectId, name);
        return { character: this.findCharacter(projectId, name).entry, versions, tasks, createdVersionIds };
    }

    private insertVersion(input: {
        projectId: string;
        characterName: string;
        assetId: string;
        viewAngle: string;
        profile: CharacterProfileFields;
        prompt: string;
        sourceTaskId?: string | null;
    }): CharacterVersionRecord {
        const maxRow = this.storage.studioDb.db
            .prepare("SELECT MAX(version_no) AS mv FROM character_versions WHERE project_id = ? AND character_name = ?")
            .get(input.projectId, input.characterName) as { mv: number | null };
        const versionNo = Number(maxRow?.mv ?? 0) + 1;
        const id = `cver_${randomUUID().slice(0, 10)}`;
        const now = new Date().toISOString();
        this.storage.studioDb.db
            .prepare(
                `INSERT INTO character_versions (
                    id, project_id, character_name, version_no, asset_id, view_angle,
                    profile_snapshot_json, prompt_used, status, is_main, source_task_id, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'candidate', 0, ?, ?)`,
            )
            .run(
                id,
                input.projectId,
                input.characterName,
                versionNo,
                input.assetId,
                input.viewAngle,
                JSON.stringify(input.profile),
                input.prompt,
                input.sourceTaskId ?? null,
                now,
            );
        return this.getVersion(id)!;
    }

    private applyMainVersion(projectId: string, entry: CharacterMemoryEntry, version: CharacterVersionRecord, lock: boolean): void {
        const prevMainAsset = entry.mainAssetId ?? entry.assetId ?? null;
        const prevMainVersionId = entry.mainVersionId ?? null;
        const db = this.storage.studioDb.db;
        const now = new Date().toISOString();
        // 同一角色仅保留一个主锚点；之前锁定的主锚点版本退回待选
        db.prepare("UPDATE character_versions SET is_main = 0 WHERE project_id = ? AND character_name = ?").run(projectId, entry.name);
        db.prepare(
            "UPDATE character_versions SET status = 'candidate' WHERE project_id = ? AND character_name = ? AND status = 'locked'",
        ).run(projectId, entry.name);
        db.prepare("UPDATE character_versions SET is_main = 1, status = ? WHERE id = ?").run(lock ? "locked" : "candidate", version.id);

        if (prevMainAsset && prevMainAsset !== version.assetId) {
            this.assets.unlockVersion(prevMainAsset);
        }
        if (lock) this.assets.lockVersion(version.assetId);

        entry.mainAssetId = version.assetId;
        entry.assetId = version.assetId;
        entry.mainVersionId = version.id;
        entry.locked = lock;
        if (prevMainVersionId && prevMainVersionId !== version.id) {
            // 旧主锚点版本已在上面退回待选
        }
        this.saveCharacter(projectId, entry);
        this.rebindShots(projectId, entry.name, prevMainAsset, version.assetId);
        this.rebuildViews(projectId, entry);
        void now;
    }

    /** 主锚点变更后，把引用旧主锚点的分镜改绑到新主锚点（分镜卡片据此显示引用版本） */
    private rebindShots(projectId: string, characterName: string, oldAssetId: string | null, newAssetId: string): void {
        if (!oldAssetId || oldAssetId === newAssetId) return;
        const shots = this.storyboard.listShots(projectId);
        for (const shot of shots) {
            if (!shot.characterAssetIds.includes(oldAssetId)) continue;
            const nextIds = [...new Set(shot.characterAssetIds.map((id) => (id === oldAssetId ? newAssetId : id)))];
            this.storage.studioDb.db
                .prepare("UPDATE storyboard_shots SET character_asset_ids_json = ?, updated_at = ? WHERE id = ?")
                .run(JSON.stringify(nextIds), new Date().toISOString(), shot.id);
            void characterName;
        }
        void this.storyboard.syncToCanvas(projectId).catch(() => undefined);
    }

    /** 重新计算该角色的多视角参考图列表：每个视角保留最新未淘汰版本，排除主锚点 */
    rebuildViews(projectId: string, entry: CharacterMemoryEntry): CharacterMemoryEntry {
        const versions = this.listProjectVersions(projectId, entry.name);
        const mainVersion = versions.find((v) => v.isMain) ?? null;
        const mainAssetId = mainVersion?.assetId ?? entry.mainAssetId ?? entry.assetId ?? null;
        const views: CharacterViewRef[] = [];
        const seenAssets = new Set<string>();
        for (const angle of [...CASTING_ANGLES, "custom"]) {
            const candidates = versions.filter((v) => v.viewAngle === angle && v.status !== "eliminated");
            const picked = candidates.find((v) => v.assetId === mainAssetId) ?? candidates.find((v) => v.assetId !== mainAssetId);
            if (!picked || picked.assetId === mainAssetId || seenAssets.has(picked.assetId)) continue;
            seenAssets.add(picked.assetId);
            views.push({ angle, assetId: picked.assetId, versionId: picked.id, label: CASTING_ANGLE_LABEL[angle] ?? angle });
        }
        entry.views = views;
        entry.mainAssetId = mainAssetId ?? undefined;
        entry.assetId = mainAssetId ?? entry.assetId;
        if (mainVersion) entry.mainVersionId = mainVersion.id;
        this.saveCharacter(projectId, entry);
        return entry;
    }

    /** 上传用户自己的参考图替换某个视角（同样保留版本历史） */
    async uploadView(
        projectId: string,
        name: string,
        raw: z.input<typeof uploadCharacterViewSchema>,
    ): Promise<{ character: CharacterMemoryEntry; version: CharacterVersionRecord; versions: CharacterVersionRecord[] }> {
        const body = uploadCharacterViewSchema.parse(raw);
        const { entry } = this.findCharacter(projectId, name);
        const profile = normalizeProfile(entry.profile);
        const mimeType = (body.mimeType || "image/png").toLowerCase();
        if (!IMAGE_MIME_WHITELIST.has(mimeType)) {
            throw new CharacterProfileError("UNSUPPORTED_IMAGE_TYPE", "仅支持上传 PNG / JPEG / WebP / GIF 图片作为角色参考图。");
        }
        const cleanB64 = body.base64.includes(",") ? body.base64.split(",").pop()! : body.base64;
        const buffer = Buffer.from(cleanB64, "base64");
        if (buffer.length === 0) throw new CharacterProfileError("EMPTY_UPLOAD", "上传的图片为空。");
        if (buffer.length > 20 * 1024 * 1024) throw new CharacterProfileError("UPLOAD_TOO_LARGE", "单张参考图不能超过 20MB。");
        const angleLabel = CASTING_ANGLE_LABEL[body.angle] ?? body.angle;
        const saved = await this.assets.saveAssetFromBuffer(buffer, mimeType, {
            category: "character",
            name: `${name}·上传参考${angleLabel}`,
            tags: ["角色定妆", "用户上传", `视角:${angleLabel}`, `角色:${name}`, `项目:${projectId}`],
            lineageId: `char_${projectId}_${name}_${body.angle}`,
            prompt: "",
            licenseStatus: "self_owned",
            sourceNote: `用户上传参考图替换（${body.filename || angleLabel}）`,
            metadata: {
                projectId,
                characterName: name,
                viewAngle: body.angle,
                role: "character_casting",
                source: "user_upload",
                originalFilename: body.filename ?? null,
                profileSnapshot: profile,
            },
        });
        const version = this.insertVersion({
            projectId,
            characterName: name,
            assetId: saved.id,
            viewAngle: body.angle,
            profile,
            prompt: "",
            sourceTaskId: null,
        });
        if (!entry.mainVersionId && !entry.mainAssetId) {
            this.applyMainVersion(projectId, entry, version, false);
        }
        this.rebuildViews(projectId, entry);
        return {
            character: this.findCharacter(projectId, name).entry,
            version: this.getVersion(version.id)!,
            versions: this.listProjectVersions(projectId, name),
        };
    }

    /** 设定某版本为主锚点并锁版（默认锁版；旧主锚点解锁并退回待选） */
    async setMainVersion(
        projectId: string,
        name: string,
        versionId: string,
        opts: { lock?: boolean } = {},
    ): Promise<{ character: CharacterMemoryEntry; version: CharacterVersionRecord; versions: CharacterVersionRecord[] }> {
        const { entry } = this.findCharacter(projectId, name);
        const version = this.getVersion(versionId);
        if (!version || version.projectId !== projectId || version.characterName !== name) {
            throw new CharacterProfileError("VERSION_NOT_FOUND", "角色版本不存在。");
        }
        if (version.status === "eliminated") {
            throw new CharacterProfileError("VERSION_ELIMINATED", "该版本已被淘汰，不能设为主锚点；如需使用请先恢复。");
        }
        const lock = opts.lock !== false;
        this.applyMainVersion(projectId, entry, version, lock);
        return {
            character: this.findCharacter(projectId, name).entry,
            version: this.getVersion(versionId)!,
            versions: this.listProjectVersions(projectId, name),
        };
    }

    /** 淘汰坏版本：主锚点/已锁版不可直接淘汰，需先切换主锚点 */
    async eliminateVersion(
        projectId: string,
        name: string,
        versionId: string,
    ): Promise<{ character: CharacterMemoryEntry; version: CharacterVersionRecord; versions: CharacterVersionRecord[] }> {
        const { entry } = this.findCharacter(projectId, name);
        const version = this.getVersion(versionId);
        if (!version || version.projectId !== projectId || version.characterName !== name) {
            throw new CharacterProfileError("VERSION_NOT_FOUND", "角色版本不存在。");
        }
        if (version.isMain || version.status === "locked") {
            throw new CharacterProfileError(
                "VERSION_LOCKED",
                "当前版本是主锚点或已锁版，不能淘汰；请先把其他版本设为主锚点，再淘汰这个坏版本。",
            );
        }
        this.storage.studioDb.db.prepare("UPDATE character_versions SET status = 'eliminated' WHERE id = ?").run(versionId);
        this.rebuildViews(projectId, entry);
        return {
            character: this.findCharacter(projectId, name).entry,
            version: this.getVersion(versionId)!,
            versions: this.listProjectVersions(projectId, name),
        };
    }

    async restoreVersion(
        projectId: string,
        name: string,
        versionId: string,
    ): Promise<{ character: CharacterMemoryEntry; version: CharacterVersionRecord; versions: CharacterVersionRecord[] }> {
        const { entry } = this.findCharacter(projectId, name);
        const version = this.getVersion(versionId);
        if (!version || version.projectId !== projectId || version.characterName !== name) {
            throw new CharacterProfileError("VERSION_NOT_FOUND", "角色版本不存在。");
        }
        if (version.status === "eliminated") {
            this.storage.studioDb.db.prepare("UPDATE character_versions SET status = 'candidate' WHERE id = ?").run(versionId);
        }
        this.rebuildViews(projectId, entry);
        return {
            character: this.findCharacter(projectId, name).entry,
            version: this.getVersion(versionId)!,
            versions: this.listProjectVersions(projectId, name),
        };
    }

    /** 锁定角色当前主锚点版本（供闸门 2 定妆锁版调用） */
    lockMain(projectId: string, name: string, fallbackAssetId?: string | null): CharacterMemoryEntry {
        const { entry } = this.findCharacter(projectId, name);
        const versions = this.listProjectVersions(projectId, name);
        const mainVersion = versions.find((v) => v.isMain) ?? versions.find((v) => v.assetId === (entry.mainAssetId ?? fallbackAssetId));
        if (mainVersion) {
            this.applyMainVersion(projectId, entry, mainVersion, true);
        } else {
            const assetId = entry.mainAssetId ?? entry.assetId ?? fallbackAssetId ?? null;
            if (assetId) {
                this.assets.lockVersion(assetId);
                entry.mainAssetId = assetId;
                entry.assetId = assetId;
                entry.locked = true;
                this.saveCharacter(projectId, entry);
            }
        }
        return this.findCharacter(projectId, name).entry;
    }

    /** 兼容旧项目：为没有设定卡的角色补一份结构化草稿（不覆盖已有字段） */
    ensureDraftProfile(projectId: string, name: string, role?: string): CharacterMemoryEntry {
        const project = this.storyboard.getProject(projectId);
        if (!project) throw new CharacterProfileError("PROJECT_NOT_FOUND", "项目不存在");
        const characters = [...(project.memory.characters ?? [])];
        const idx = characters.findIndex((c) => c.name === name);
        if (idx < 0) {
            const entry: CharacterMemoryEntry = {
                name,
                role: role ?? "核心角色",
                description: "",
                profile: buildCharacterProfileDraft(name, role),
                profileDraft: true,
                profileConfirmed: false,
                profileLocked: false,
                views: [],
            };
            characters.push(entry);
            this.storyboard.updateProjectMemory(project.id, { characters });
            this.syncPipelineAssetPlan(project.id, entry);
            return entry;
        }
        const raw = characters[idx] as CharacterMemoryEntry;
        const hasProfile = raw.profile && Object.values(normalizeProfile(raw.profile)).some((v) => v.trim().length > 0);
        const entry: CharacterMemoryEntry = {
            ...raw,
            role: raw.role ?? role,
            profile: hasProfile ? normalizeProfile(raw.profile) : buildCharacterProfileDraft(name, role ?? raw.role),
            profileDraft: raw.profileDraft ?? !hasProfile,
            views: Array.isArray(raw.views) ? raw.views : [],
        };
        characters[idx] = entry;
        this.storyboard.updateProjectMemory(project.id, { characters });
        this.syncPipelineAssetPlan(project.id, entry);
        return entry;
    }
}
