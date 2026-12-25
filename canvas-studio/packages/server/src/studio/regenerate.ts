import type { StoryboardShotRecord } from "./storyboard.js";
import {
    buildCharacterConsistencyClause,
    buildReferenceOrder,
    UNIFIED_REFERENCE_ORDER_LABEL,
    type ReferenceOrderEntry,
    type RegenerateContext,
} from "./reference-order.js";

export type RegenerateKind = "image" | "video";
export type ShotVideoMode = "standard" | "extend" | "edit";
export interface ContinuationAudioReference {
    /** 上一镜成片是否成功提取到音轨并作为 audios 参考传入 */
    available: boolean;
    audioAssetId: string | null;
    fromVideoAssetId: string;
    format?: string;
    note: string;
}

export interface ContinuationInfo {
    mode: "extend" | "last_frame";
    fromShotId: string;
    fromShotTitle: string;
    fromVideoAssetId: string;
    source: "explicit" | "episode";
    /** last_frame 模式下首帧来源：上一镜视频抽帧 / 上一镜尾帧资产 / 上一镜分镜图回退 */
    firstFrameSource?: "previous_last_frame" | "previous_last_frame_asset" | "previous_image";
    /** 上一镜声线/环境音参考（提取自上一镜成片音轨，通过 muse2api audios 字段传入；无音轨时 available=false 并在 UI 标明） */
    audioReference?: ContinuationAudioReference | null;
    note: string;
}

export interface LockedRegeneratePlan {
    kind: RegenerateKind;
    prompt: string;
    aspectRatio: string;
    durationSec: number;
    params: Record<string, unknown>;
    referenceAssetIds: string[];
    lockedReferences: {
        characterAssetIds: string[];
        sceneAssetId: string | null;
        firstFrameAssetId: string | null;
        lastFrameAssetId: string | null;
        referenceAssetIds: string[];
        /** 统一参考顺序（角色主锚点 → 角色多视角参考 → 场景 → 首帧 → 尾帧） */
        referenceOrder: Array<{ role: ReferenceOrderEntry["role"]; roleLabel: string; assetId: string; name: string; characterName?: string }>;
        aspectRatio: string;
        durationSec: number;
        prompt: string;
        videoMode?: ShotVideoMode;
        note: string;
        continuation?: ContinuationInfo | null;
    };
}

type RegenerateShotLike = Pick<
    StoryboardShotRecord,
    | "prompt"
    | "aspectRatio"
    | "durationSec"
    | "characterAssetIds"
    | "sceneAssetId"
    | "imageAssetId"
    | "firstFrameAssetId"
    | "lastFrameAssetId"
    | "videoMode"
>;

/** 把锁定的角色固定设定拼进提示词（已包含则原样保留，不重复追加） */
export function appendCharacterConsistencyClause(prompt: string, ctx?: RegenerateContext): string {
    const clause = buildCharacterConsistencyClause(ctx?.characters ?? []);
    if (!clause) return prompt;
    if (prompt.includes("【角色固定设定】")) return prompt;
    return prompt.trim() ? `${prompt}\n${clause}` : clause;
}

/**
 * 构建单镜固定参考重抽计划（与批量生成、提示词库套用、续集链、画布连线共用同一排序函数）：
 * - 参考顺序固定为：角色主锚点（按项目角色顺序）→ 角色多视角参考 → 遗留角色参考 → 场景 → 首帧 → 尾帧；
 * - image: 首帧仅取显式 firstFrameAssetId；video: 首帧优先显式 firstFrameAssetId，其次已生成的 imageAssetId；
 * - 视频参数带 firstFrameAssetId / lastFrameAssetId，由 Provider 层按 ID 定位首尾帧，其余参考按统一顺序传入；
 * - 锁定的角色设定卡会作为【角色固定设定】原样拼进提示词；不承诺 seed 确定性。
 */
export function buildLockedRegeneratePlan(
    shot: RegenerateShotLike,
    kind: RegenerateKind,
    overrideVideoMode?: ShotVideoMode,
    ctx?: RegenerateContext,
): LockedRegeneratePlan {
    const characters = ctx?.characters ?? [];
    const sceneAssetId = shot.sceneAssetId || null;
    const explicitFirstFrame = shot.firstFrameAssetId || null;
    const lastFrameAssetId = shot.lastFrameAssetId || null;
    const videoFirstFrame = explicitFirstFrame || shot.imageAssetId || null;
    const prompt = appendCharacterConsistencyClause(shot.prompt, ctx);

    if (kind === "video") {
        const order = buildReferenceOrder({
            characters,
            extraCharacterAssetIds: shot.characterAssetIds ?? [],
            sceneAssetId,
            firstFrameAssetId: videoFirstFrame,
            lastFrameAssetId,
        });
        const referenceAssetIds = order.map((e) => e.assetId);
        const characterAssetIds = order.filter((e) => e.role === "character_main" || e.role === "character_view").map((e) => e.assetId);
        const effectiveVideoMode: ShotVideoMode = overrideVideoMode ?? shot.videoMode ?? "standard";
        const params: Record<string, unknown> = {
            seconds: shot.durationSec,
            aspectRatio: shot.aspectRatio,
            useLastFrame: Boolean(lastFrameAssetId),
        };
        if (videoFirstFrame) params.firstFrameAssetId = videoFirstFrame;
        if (lastFrameAssetId) params.lastFrameAssetId = lastFrameAssetId;
        if (effectiveVideoMode === "extend" || effectiveVideoMode === "edit") {
            params.videoMode = effectiveVideoMode;
        }
        return {
            kind,
            prompt,
            aspectRatio: shot.aspectRatio,
            durationSec: shot.durationSec,
            params,
            referenceAssetIds,
            lockedReferences: {
                characterAssetIds,
                sceneAssetId,
                firstFrameAssetId: videoFirstFrame,
                lastFrameAssetId,
                referenceAssetIds,
                referenceOrder: order,
                aspectRatio: shot.aspectRatio,
                durationSec: shot.durationSec,
                prompt,
                videoMode: effectiveVideoMode,
                note: `固定参考重抽：参考顺序统一为「${UNIFIED_REFERENCE_ORDER_LABEL}」，保持锁定角色设定、画幅、时长；不承诺 seed 确定性。`,
            },
        };
    }

    const order = buildReferenceOrder({
        characters,
        extraCharacterAssetIds: shot.characterAssetIds ?? [],
        sceneAssetId,
        firstFrameAssetId: explicitFirstFrame,
        lastFrameAssetId,
    });
    const referenceAssetIds = order.map((e) => e.assetId);
    const characterAssetIds = order.filter((e) => e.role === "character_main" || e.role === "character_view").map((e) => e.assetId);
    return {
        kind,
        prompt,
        aspectRatio: shot.aspectRatio,
        durationSec: shot.durationSec,
        params: { aspectRatio: shot.aspectRatio, n: 1 },
        referenceAssetIds,
        lockedReferences: {
            characterAssetIds,
            sceneAssetId,
            firstFrameAssetId: explicitFirstFrame,
            lastFrameAssetId,
            referenceAssetIds,
            referenceOrder: order,
            aspectRatio: shot.aspectRatio,
            durationSec: shot.durationSec,
            prompt,
            note: `固定参考重绘：参考顺序统一为「${UNIFIED_REFERENCE_ORDER_LABEL}」，保持锁定角色设定与画幅；不承诺 seed 确定性。`,
        },
    };
}
