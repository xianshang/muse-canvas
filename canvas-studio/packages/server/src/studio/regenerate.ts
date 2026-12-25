import type { StoryboardShotRecord } from "./storyboard.js";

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
        aspectRatio: string;
        durationSec: number;
        prompt: string;
        videoMode?: ShotVideoMode;
        note: string;
        continuation?: ContinuationInfo | null;
    };
}

function uniq(ids: Array<string | null | undefined>): string[] {
    const out: string[] = [];
    for (const id of ids) {
        if (id && !out.includes(id)) out.push(id);
    }
    return out;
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

/**
 * 构建单镜固定参考重抽计划：
 * - image: 固定角色资产（按原顺序）+ 场景资产（+ 可选首/尾帧资产），保持原提示词与画幅；
 * - video: 首帧（优先显式 firstFrameAssetId，其次已生成的 imageAssetId）+ 可选尾帧 + 角色 + 场景，
 *   保持原提示词、画幅与时长；manager.ts 视频约定 refs[0]=首帧、useLastFrame=true 时 refs[1]=尾帧。
 * 不承诺 seed 确定性，仅锁定参考素材与参数。
 */
export function buildLockedRegeneratePlan(
    shot: RegenerateShotLike,
    kind: RegenerateKind,
    overrideVideoMode?: ShotVideoMode,
): LockedRegeneratePlan {
    const characterAssetIds = uniq(shot.characterAssetIds ?? []);
    const sceneAssetId = shot.sceneAssetId || null;
    const explicitFirstFrame = shot.firstFrameAssetId || null;
    const lastFrameAssetId = shot.lastFrameAssetId || null;
    const videoFirstFrame = explicitFirstFrame || shot.imageAssetId || null;

    if (kind === "video") {
        const referenceAssetIds = uniq([
            videoFirstFrame,
            ...(lastFrameAssetId ? [lastFrameAssetId] : []),
            ...characterAssetIds,
            sceneAssetId,
        ]);
        const effectiveVideoMode: ShotVideoMode = overrideVideoMode ?? shot.videoMode ?? "standard";
        const params: Record<string, unknown> = {
            seconds: shot.durationSec,
            aspectRatio: shot.aspectRatio,
            useLastFrame: Boolean(lastFrameAssetId),
        };
        if (effectiveVideoMode === "extend" || effectiveVideoMode === "edit") {
            params.videoMode = effectiveVideoMode;
        }
        return {
            kind,
            prompt: shot.prompt,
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
                aspectRatio: shot.aspectRatio,
                durationSec: shot.durationSec,
                prompt: shot.prompt,
                videoMode: effectiveVideoMode,
                note: "固定角色/场景/首帧参考重抽：保持原提示词、画幅、时长与参考顺序；不承诺 seed 确定性。",
            },
        };
    }

    const referenceAssetIds = uniq([
        ...characterAssetIds,
        sceneAssetId,
        explicitFirstFrame,
        lastFrameAssetId,
    ]);
    return {
        kind,
        prompt: shot.prompt,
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
            aspectRatio: shot.aspectRatio,
            durationSec: shot.durationSec,
            prompt: shot.prompt,
            note: "固定角色/场景参考重绘：保持原提示词、画幅与参考顺序；不承诺 seed 确定性。",
        },
    };
}
