import { buildCharacterConsistencyClause, type CharacterProfileFields } from "./characters.js";

/**
 * 全项目统一的参考图排序规则（批量生成、单镜重绘/重抽、提示词库套用、续集链、@ImageN 映射、画布连线全部调用这一个函数）：
 *   1. 角色主锚点（多个角色按项目角色顺序）
 *   2. 各角色其他视角参考图（按角色顺序、每角色按 正面 → 侧面 → 四分之三侧面 → 自定义 顺序）
 *   3. 遗留的额外角色参考图（旧分镜里直接绑定的角色资产，尚未进入项目记忆的）
 *   4. 场景图
 *   5. 首帧参考
 *   6. 尾帧参考
 * 全局按 assetId 去重并保留首次出现的位置。
 */
export type ReferenceRole = "character_main" | "character_view" | "scene" | "first_frame" | "last_frame";

export const REFERENCE_ROLE_LABEL: Record<ReferenceRole, string> = {
    character_main: "角色主锚点",
    character_view: "角色多视角参考",
    scene: "场景",
    first_frame: "首帧参考",
    last_frame: "尾帧参考",
};

export const UNIFIED_REFERENCE_ORDER_LABEL = "角色主锚点 → 角色多视角参考 → 场景 → 首帧 → 尾帧";

export interface CharacterRefEntry {
    name: string;
    mainAssetId: string | null;
    viewAssetIds: string[];
    profile?: Partial<CharacterProfileFields> | null;
    profileConfirmed?: boolean;
    profileLocked?: boolean;
    locked?: boolean;
}

export interface ReferenceOrderEntry {
    role: ReferenceRole;
    roleLabel: string;
    assetId: string;
    characterName?: string;
    name: string;
}

export interface ReferenceOrderInput {
    characters?: CharacterRefEntry[];
    extraCharacterAssetIds?: Array<string | null | undefined>;
    sceneAssetId?: string | null;
    firstFrameAssetId?: string | null;
    lastFrameAssetId?: string | null;
}

export interface RegenerateContext {
    characters?: CharacterRefEntry[];
}

/** 把项目记忆里的角色转成参考排序输入；resolve 可把资产 ID 映射为锁版解析后的实际资产 ID */
export function characterRefEntriesFromMemory(
    characters:
        | Array<{
              name: string;
              assetId?: string;
              mainAssetId?: string;
              views?: Array<{ angle?: string; assetId: string }>;
              profile?: Partial<CharacterProfileFields>;
              profileConfirmed?: boolean;
              profileLocked?: boolean;
              locked?: boolean;
          }>
        | undefined,
    resolve: (assetId: string) => string = (id) => id,
): CharacterRefEntry[] {
    return (characters ?? []).map((c) => {
        const rawMain = c.mainAssetId || c.assetId || null;
        const mainAssetId = rawMain ? resolve(rawMain) : null;
        const angleRank = (angle?: string) => {
            const order = ["front", "side", "three_quarter", "custom"];
            const idx = order.indexOf(angle ?? "");
            return idx < 0 ? order.length : idx;
        };
        const views = [...(c.views ?? [])]
            .filter((v) => v && v.assetId)
            .sort((a, b) => angleRank(a.angle) - angleRank(b.angle));
        const viewAssetIds: string[] = [];
        for (const v of views) {
            const resolved = resolve(v.assetId);
            if (resolved && resolved !== mainAssetId && !viewAssetIds.includes(resolved)) viewAssetIds.push(resolved);
        }
        return {
            name: c.name,
            mainAssetId,
            viewAssetIds,
            profile: c.profile ?? null,
            profileConfirmed: Boolean(c.profileConfirmed),
            profileLocked: Boolean(c.profileLocked),
            locked: Boolean(c.locked),
        };
    });
}

/** 统一参考排序函数：所有路径共用，返回带角色/名称标签的有序参考列表 */
export function buildReferenceOrder(input: ReferenceOrderInput): ReferenceOrderEntry[] {
    const out: ReferenceOrderEntry[] = [];
    const seen = new Set<string>();
    const push = (entry: ReferenceOrderEntry | null) => {
        if (!entry || !entry.assetId || seen.has(entry.assetId)) return;
        seen.add(entry.assetId);
        out.push(entry);
    };
    const characters = input.characters ?? [];
    // 1. 角色主锚点（按项目角色顺序）
    for (const c of characters) {
        if (!c.mainAssetId) continue;
        push({
            role: "character_main",
            roleLabel: REFERENCE_ROLE_LABEL.character_main,
            assetId: c.mainAssetId,
            characterName: c.name,
            name: `${c.name}·主锚点`,
        });
    }
    // 2. 各角色其他视角参考图
    for (const c of characters) {
        for (const assetId of c.viewAssetIds ?? []) {
            if (!assetId || assetId === c.mainAssetId) continue;
            push({
                role: "character_view",
                roleLabel: REFERENCE_ROLE_LABEL.character_view,
                assetId,
                characterName: c.name,
                name: `${c.name}·多视角`,
            });
        }
    }
    // 3. 遗留的额外角色参考图
    for (const id of input.extraCharacterAssetIds ?? []) {
        if (!id) continue;
        push({
            role: "character_main",
            roleLabel: REFERENCE_ROLE_LABEL.character_main,
            assetId: id,
            name: "角色参考",
        });
    }
    // 4. 场景
    if (input.sceneAssetId) {
        push({
            role: "scene",
            roleLabel: REFERENCE_ROLE_LABEL.scene,
            assetId: input.sceneAssetId,
            name: "场景",
        });
    }
    // 5. 首帧
    if (input.firstFrameAssetId) {
        push({
            role: "first_frame",
            roleLabel: REFERENCE_ROLE_LABEL.first_frame,
            assetId: input.firstFrameAssetId,
            name: "首帧参考",
        });
    }
    // 6. 尾帧
    if (input.lastFrameAssetId) {
        push({
            role: "last_frame",
            roleLabel: REFERENCE_ROLE_LABEL.last_frame,
            assetId: input.lastFrameAssetId,
            name: "尾帧参考",
        });
    }
    return out;
}

export function referenceOrderIds(input: ReferenceOrderInput): string[] {
    return buildReferenceOrder(input).map((e) => e.assetId);
}

export { buildCharacterConsistencyClause };
