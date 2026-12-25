import type { StoryboardShotRecord } from "./storyboard.js";
import {
    buildReferenceOrder,
    UNIFIED_REFERENCE_ORDER_LABEL,
    type ReferenceRole,
    type RegenerateContext,
} from "./reference-order.js";

export type PromptApplyKind = "video" | "image";

export interface ReferenceSlot {
    index: number;
    role: "first_frame" | "last_frame" | "character" | "scene";
    roleLabel: string;
    assetId: string;
    name: string;
    characterName?: string;
}

export interface PlaceholderMapping {
    placeholder: string;
    index: number;
    mapped: boolean;
    slot: ReferenceSlot | null;
    note: string;
}

export interface PromptApplyResult {
    kind: PromptApplyKind;
    prompt: string;
    rawPrompt: string;
    legend: string;
    referenceOrder: ReferenceSlot[];
    placeholders: PlaceholderMapping[];
    warnings: string[];
    preserved: {
        characterAssetIds: string[];
        sceneAssetId: string | null;
        firstFrameAssetId: string | null;
        lastFrameAssetId: string | null;
    };
}

const PLACEHOLDER_RE = /(@image\s*|\[图\s*|@图\s*|\bimage\s*)(\d+)/gi;

function uniq(ids: Array<string | null | undefined>): string[] {
    const out: string[] = [];
    for (const id of ids) {
        if (id && !out.includes(id)) out.push(id);
    }
    return out;
}

function normalizePlaceholder(prefix: string, digits: string): string {
    const lower = prefix.trim().toLowerCase();
    if (lower.startsWith("[")) return `[图${digits}]`;
    if (lower.startsWith("@图")) return `@图${digits}`;
    return `@Image${digits}`;
}

function slotRole(role: ReferenceRole): ReferenceSlot["role"] {
    if (role === "character_main" || role === "character_view") return "character";
    if (role === "scene") return "scene";
    if (role === "first_frame") return "first_frame";
    return "last_frame";
}

type ShotReferenceLike = Pick<
    StoryboardShotRecord,
    "characterAssetIds" | "sceneAssetId" | "imageAssetId" | "firstFrameAssetId" | "lastFrameAssetId"
>;

/**
 * 构建与批量生成、固定参考重抽、续集链、画布连线完全一致的分镜参考图顺序：
 * 角色主锚点（按项目角色顺序）→ 角色多视角参考 → 遗留角色参考 → 场景 → 首帧 → 尾帧。
 * video 首帧 = 显式 firstFrameAssetId，否则已生成的 imageAssetId；image 首帧仅取显式 firstFrameAssetId。
 */
export function buildReferenceSlots(
    shot: ShotReferenceLike,
    kind: PromptApplyKind,
    assetNames: Map<string, string> = new Map(),
    ctx?: RegenerateContext,
): ReferenceSlot[] {
    const explicitFirst = shot.firstFrameAssetId || null;
    const last = shot.lastFrameAssetId || null;
    const firstFrame = kind === "video" ? explicitFirst || shot.imageAssetId || null : explicitFirst;
    const order = buildReferenceOrder({
        characters: ctx?.characters ?? [],
        extraCharacterAssetIds: shot.characterAssetIds ?? [],
        sceneAssetId: shot.sceneAssetId || null,
        firstFrameAssetId: firstFrame,
        lastFrameAssetId: last,
    });
    return order.map((entry, idx) => ({
        index: idx + 1,
        role: slotRole(entry.role),
        roleLabel: entry.roleLabel,
        assetId: entry.assetId,
        name: assetNames.get(entry.assetId) || entry.name || entry.assetId,
        characterName: entry.characterName,
    }));
}

export function mapPromptToShot(
    promptText: string,
    shot: ShotReferenceLike,
    kind: PromptApplyKind = "video",
    assetNames: Map<string, string> = new Map(),
    ctx?: RegenerateContext,
): PromptApplyResult {
    const rawPrompt = promptText.trim();
    const referenceOrder = buildReferenceSlots(shot, kind, assetNames, ctx);
    const found = new Map<number, PlaceholderMapping>();
    for (const match of rawPrompt.matchAll(PLACEHOLDER_RE)) {
        const placeholder = normalizePlaceholder(match[1] ?? "", match[2] ?? "");
        const index = Number(match[2]);
        if (!Number.isFinite(index) || index <= 0 || found.has(index)) continue;
        const slot = referenceOrder[index - 1] ?? null;
        found.set(index, {
            placeholder,
            index,
            mapped: Boolean(slot),
            slot,
            note: slot
                ? `${placeholder} → 第 ${index} 张参考图：${slot.roleLabel}「${slot.name}」`
                : `${placeholder} → 未绑定：该分镜只有 ${referenceOrder.length} 张参考图`,
        });
    }
    const placeholders = [...found.values()].sort((a, b) => a.index - b.index);
    const warnings: string[] = [];
    if (placeholders.length > 0 && referenceOrder.length === 0) {
        warnings.push("该分镜尚未绑定任何参考图，提示词中的占位符暂无对应素材；请先在流水线绑定角色定妆图/场景图/首尾帧，或调整提示词。");
    }
    for (const mapping of placeholders) {
        if (!mapping.mapped && referenceOrder.length > 0) {
            warnings.push(
                `${mapping.placeholder} 需要第 ${mapping.index} 张参考图，但当前分镜只绑定了 ${referenceOrder.length} 张（统一顺序：${UNIFIED_REFERENCE_ORDER_LABEL}），请补齐参考图或调整提示词。`,
            );
        }
    }
    let legend = "";
    if (placeholders.length > 0) {
        const parts = placeholders.map((p) =>
            p.slot ? `${p.placeholder}=${p.slot.roleLabel}「${p.slot.name}」` : `${p.placeholder}=未绑定参考图`,
        );
        legend = `[参考图映射｜本分镜参考顺序：${referenceOrder.map((s, i) => `@Image${i + 1}=${s.roleLabel}「${s.name}」`).join("；") || "未绑定参考图"}] ${parts.join("；")}`;
    }
    const prompt = legend ? `${legend}\n${rawPrompt}` : rawPrompt;
    return {
        kind,
        prompt,
        rawPrompt,
        legend,
        referenceOrder,
        placeholders,
        warnings,
        preserved: {
            characterAssetIds: uniq(shot.characterAssetIds ?? []),
            sceneAssetId: shot.sceneAssetId || null,
            firstFrameAssetId: shot.firstFrameAssetId || null,
            lastFrameAssetId: shot.lastFrameAssetId || null,
        },
    };
}
