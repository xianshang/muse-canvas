import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FsStorage } from "../storage/fs-storage.js";
import { probeMediaFile, runCommand } from "../video/ffmpeg.js";
import type { StudioAssetRecord, StudioAssetService } from "./assets.js";
import {
    buildLockedRegeneratePlan,
    type ContinuationAudioReference,
    type ContinuationInfo,
    type LockedRegeneratePlan,
    type ShotVideoMode,
} from "./regenerate.js";
import type { ProjectMemory, StoryboardService, StoryboardShotRecord } from "./storyboard.js";
import {
    buildCharacterConsistencyClause,
    buildReferenceOrder,
    UNIFIED_REFERENCE_ORDER_LABEL,
} from "./reference-order.js";

export type ContinuationMode = "none" | "extend" | "last_frame";

export interface ResolvedContinuation {
    mode: ContinuationMode;
    fromShotId: string | null;
    source: "explicit" | "episode" | "none";
    episodeContinuous: boolean;
}

export interface VideoChainStep {
    shotId: string;
    episode: number;
    scene: number;
    shot: number;
    title: string;
    orderLabel: string;
    continuation: {
        mode: "extend" | "last_frame";
        fromShotId: string;
        fromTitle: string;
        source: "explicit" | "episode";
    } | null;
    state: "ready" | "pending" | "blocked" | "failed";
    reason?: string;
    videoAssetId: string | null;
    episodeContinuous: boolean;
    /** 上一镜音轨作为声线参考的可用性（无音轨时 available=false，UI 标明已跳过） */
    audioReference?: { available: boolean; note: string } | null;
}

export class ContinuationBlockedError extends Error {
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = "ContinuationBlockedError";
    }
}

function uniq(ids: Array<string | null | undefined>): string[] {
    const out: string[] = [];
    for (const id of ids) {
        if (id && !out.includes(id)) out.push(id);
    }
    return out;
}

export function shotOrderLabel(shot: Pick<StoryboardShotRecord, "episode" | "scene" | "shot">): string {
    return `E${shot.episode}S${shot.scene}-镜${shot.shot}`;
}

/**
 * 解析单镜的续接配置：
 * - 显式续接：shot.continueFromShotId + continuationMode !== 'none'
 * - 整集连续续接：project.memory.continuousEpisodes 包含该集时，按同集顺序自动续接上一镜
 */
export function resolveContinuation(
    shot: StoryboardShotRecord,
    allShots: StoryboardShotRecord[],
    memory: Pick<ProjectMemory, "continuousEpisodes" | "continuousEpisodeMode">,
): ResolvedContinuation {
    const episodeContinuous = Array.isArray(memory.continuousEpisodes) && memory.continuousEpisodes.includes(shot.episode);
    if (shot.continueFromShotId && shot.continuationMode !== "none") {
        return {
            mode: shot.continuationMode,
            fromShotId: shot.continueFromShotId,
            source: "explicit",
            episodeContinuous,
        };
    }
    if (!episodeContinuous) {
        return { mode: "none", fromShotId: null, source: "none", episodeContinuous: false };
    }
    const episodeShots = allShots.filter((s) => s.episode === shot.episode);
    const idx = episodeShots.findIndex((s) => s.id === shot.id);
    if (idx <= 0) {
        return { mode: "none", fromShotId: null, source: "none", episodeContinuous: true };
    }
    const prev = episodeShots[idx - 1];
    const mode: ContinuationMode = shot.continuationMode !== "none" ? shot.continuationMode : memory.continuousEpisodeMode ?? "extend";
    return { mode, fromShotId: prev.id, source: "episode", episodeContinuous: true };
}

/** 续接时自动附加的连续性约束（人物/服装/场景/光线/动作惯性/镜头轴线） */
export function buildContinuationPrompt(
    basePrompt: string,
    opts: {
        mode: "extend" | "last_frame";
        prevShot: Pick<StoryboardShotRecord, "episode" | "scene" | "shot" | "title" | "camera">;
        /** true=已附带上一镜音轨作为 audios 参考；false=上一镜无音轨已跳过；undefined=不涉及 */
        audioReference?: boolean;
        /** 锁定的角色设定卡固定字段引用块（原样追加，不改变顺序） */
        characterClause?: string;
    },
): string {
    const prevLabel = `${shotOrderLabel(opts.prevShot)}《${opts.prevShot.title}》${opts.prevShot.camera ? `（${opts.prevShot.camera}）` : ""}`;
    const parts = [basePrompt.trim()];
    parts.push(
        `【续接连续性约束】本镜续接上一镜 ${prevLabel}：人物身份与五官、服装与配饰、场景与陈设、光线色温与氛围、动作惯性与运动方向、镜头轴线与景别过渡必须与上一镜严格连续，不得换脸、换装、跳轴、突然改变光线或凭空更换场景。`,
    );
    if (opts.mode === "extend") {
        parts.push(
            '【续接方式】以上一镜成片视频（videos[0]）作为续拍起点，使用 video_mode="extend" 从上一镜结束瞬间自然延续动作与运镜，不重演上一镜已完成内容。',
        );
    } else {
        parts.push("【续接方式】以上一镜尾帧作为本镜首帧（image 首帧参考）开始，从该画面构图、人物姿态与光线继续向前发展。");
    }
    const clause = (opts.characterClause ?? "").trim();
    if (clause && !basePrompt.includes("【角色固定设定】")) parts.push(clause);
    parts.push(
        `【参考顺序】全项目统一参考顺序：${UNIFIED_REFERENCE_ORDER_LABEL}；续接素材不改变角色主锚点、角色多视角参考与场景图的先后顺序。`,
    );
    if (opts.audioReference === true) {
        parts.push(
            "【声线与音频参考】已附带上一镜成片音轨（audios[0]）作为声线参考：本镜旁白/台词音色与声线、语速与语气、环境音底噪与空间感必须与上一段保持一致，不得更换配音音色或突然改变环境声场。",
        );
    } else if (opts.audioReference === false) {
        parts.push("【声线与音频参考】上一镜成片没有可用音轨，本次已跳过音频参考（audios）；旁白/台词仍使用项目固定 TTS 音色以保持整片声线一致。");
    }
    return parts.join("\n");
}

export class ContinuationService {
    private readonly audioProbeCache = new Map<string, boolean>();

    constructor(
        private readonly storage: FsStorage,
        private readonly assets: StudioAssetService,
        private readonly storyboard: StoryboardService,
    ) {}

    /** 计算分镜链状态（用于 UI 展示与执行前预检） */
    async buildChainStatus(projectId: string, episode?: number): Promise<VideoChainStep[]> {
        const project = this.storyboard.getProject(projectId);
        if (!project) return [];
        const shots = this.storyboard
            .listShots(project.id)
            .filter((s) => (episode === undefined ? true : s.episode === episode));
        const byId = new Map(shots.map((s) => [s.id, s]));
        const stateById = new Map<string, VideoChainStep>();
        const steps: VideoChainStep[] = [];
        for (const shot of shots) {
            const resolved = resolveContinuation(shot, shots, project.memory);
            const prev = resolved.fromShotId ? byId.get(resolved.fromShotId) : undefined;
            let state: VideoChainStep["state"];
            let reason: string | undefined;
            if (shot.status === "failed" && !shot.videoAssetId) {
                state = "failed";
                reason = "本镜上次生成失败";
            } else if (resolved.fromShotId && resolved.mode !== "none") {
                const upstream = stateById.get(resolved.fromShotId);
                if (!upstream) {
                    state = "blocked";
                    reason = "上一镜不在当前分镜列表中";
                } else if (upstream.state !== "ready") {
                    state = "blocked";
                    reason = `上一镜「${upstream.title}」尚未成功出片，下游已阻断`;
                } else {
                    state = shot.videoAssetId ? "ready" : "pending";
                }
            } else {
                state = shot.videoAssetId ? "ready" : "pending";
            }
            let audioReference: VideoChainStep["audioReference"] = null;
            if (prev && resolved.mode !== "none") {
                if (prev.videoAssetId) {
                    const hasAudio = await this.previousVideoHasAudio(prev.videoAssetId);
                    audioReference = hasAudio
                        ? { available: true, note: "将提取上一镜成片音轨作为 audios 声线/环境音参考" }
                        : { available: false, note: "上一镜成片无音轨，已跳过音频参考（audios）" };
                } else {
                    audioReference = { available: false, note: "上一镜尚未出片，暂无音轨可参考" };
                }
            }
            const step: VideoChainStep = {
                shotId: shot.id,
                episode: shot.episode,
                scene: shot.scene,
                shot: shot.shot,
                title: shot.title,
                orderLabel: shotOrderLabel(shot),
                continuation:
                    prev && resolved.mode !== "none"
                        ? {
                              mode: resolved.mode,
                              fromShotId: prev.id,
                              fromTitle: prev.title,
                              source: resolved.source === "episode" ? "episode" : "explicit",
                          }
                        : null,
                state,
                reason,
                videoAssetId: shot.videoAssetId,
                episodeContinuous: resolved.episodeContinuous,
                audioReference,
            };
            stateById.set(shot.id, step);
            steps.push(step);
        }
        return steps;
    }

    private async previousVideoHasAudio(videoAssetId: string): Promise<boolean> {
        const cached = this.audioProbeCache.get(videoAssetId);
        if (cached !== undefined) return cached;
        const file = this.assets.getAssetFilePath(videoAssetId);
        if (!file) {
            this.audioProbeCache.set(videoAssetId, false);
            return false;
        }
        const probe = await probeMediaFile(file.filePath).catch(() => null);
        const hasAudio = Boolean(probe?.hasAudio);
        this.audioProbeCache.set(videoAssetId, hasAudio);
        return hasAudio;
    }

    /** 为单镜准备视频生成计划：普通镜头走固定参考重抽；续接镜头附加连续性约束/inputVideos/上一镜尾帧首帧 */
    async prepareVideoPlan(
        shot: StoryboardShotRecord,
        overrideVideoMode?: ShotVideoMode,
    ): Promise<{ plan: LockedRegeneratePlan; continuation: ContinuationInfo | null }> {
        const project = this.storyboard.getProject(shot.projectId);
        if (!project) throw new Error("PROJECT_NOT_FOUND");
        const allShots = this.storyboard.listShots(project.id);
        const resolved = resolveContinuation(shot, allShots, project.memory);
        const ctx = this.storyboard.buildReferenceContext(project.id);
        if (resolved.mode === "none" || !resolved.fromShotId) {
            return { plan: buildLockedRegeneratePlan(shot, "video", overrideVideoMode, ctx), continuation: null };
        }
        const prev = allShots.find((s) => s.id === resolved.fromShotId);
        if (!prev) {
            throw new ContinuationBlockedError("CONTINUATION_PREVIOUS_NOT_FOUND", "续接的上一镜不存在，已阻断本镜生成。");
        }
        if (!prev.videoAssetId || prev.status === "failed") {
            throw new ContinuationBlockedError(
                "CONTINUATION_UPSTREAM_NOT_READY",
                `上一镜「${shotOrderLabel(prev)} ${prev.title}」尚未成功出片或未确认，已阻断本镜续接生成。`,
            );
        }
        const prevAsset = this.assets.getAsset(prev.videoAssetId);
        const prevFile = this.assets.getAssetFilePath(prev.videoAssetId);
        if (!prevAsset || !prevFile) {
            throw new ContinuationBlockedError(
                "CONTINUATION_UPSTREAM_VIDEO_MISSING",
                `上一镜「${shotOrderLabel(prev)} ${prev.title}」成片资产文件缺失，已阻断本镜续接生成。`,
            );
        }
        // 提取上一镜成片音轨作为 audios 声线/环境音参考；上一镜无音轨时跳过并在 ContinuationInfo 中标记
        const audioRef = await this.ensurePreviousAudioAsset(prev, project.id).catch(() => null);
        let audioDataUrl: string | null = null;
        if (audioRef) {
            const audioFile = this.assets.getAssetFilePath(audioRef.asset.id);
            if (audioFile) {
                const audioBuffer = await readFile(audioFile.filePath).catch(() => null);
                if (audioBuffer && audioBuffer.length > 0) {
                    audioDataUrl = `data:${audioFile.mimeType};base64,${audioBuffer.toString("base64")}`;
                }
            }
        }
        const audioInfo: ContinuationAudioReference = audioDataUrl
            ? {
                  available: true,
                  audioAssetId: audioRef!.asset.id,
                  fromVideoAssetId: prev.videoAssetId,
                  format: audioRef!.format,
                  note: `已提取上一镜成片音轨（${audioRef!.format}）作为 audios[0] 声线/环境音参考`,
              }
            : {
                  available: false,
                  audioAssetId: null,
                  fromVideoAssetId: prev.videoAssetId,
                  note: "上一镜成片无音轨或音轨提取失败，已跳过音频参考（audios）",
              };

        if (resolved.mode === "extend") {
            const buffer = await readFile(prevFile.filePath);
            const dataUrl = `data:${prevFile.mimeType};base64,${buffer.toString("base64")}`;
            const base = buildLockedRegeneratePlan(shot, "video", overrideVideoMode ?? "extend", ctx);
            const params: Record<string, unknown> = { ...base.params, videoMode: "extend", inputVideos: [dataUrl] };
            if (audioDataUrl) params.inputAudios = [audioDataUrl];
            const prompt = buildContinuationPrompt(shot.prompt, {
                mode: "extend",
                prevShot: prev,
                audioReference: audioInfo.available,
                characterClause: buildCharacterConsistencyClause(ctx.characters ?? []),
            });
            const info: ContinuationInfo = {
                mode: "extend",
                fromShotId: prev.id,
                fromShotTitle: prev.title,
                fromVideoAssetId: prev.videoAssetId,
                source: resolved.source === "episode" ? "episode" : "explicit",
                audioReference: audioInfo,
                note: "上一镜成片作为 videos[0] + video_mode=extend 续拍，同时保留本镜角色/场景参考顺序。",
            };
            const plan: LockedRegeneratePlan = {
                ...base,
                prompt,
                params,
                lockedReferences: {
                    ...base.lockedReferences,
                    prompt,
                    videoMode: "extend",
                    note: `${base.lockedReferences.note} 续接模式：上一镜成片续拍（video_mode=extend）+ 自动附加连续性约束；${audioInfo.note}。`,
                    continuation: info,
                },
            };
            return { plan, continuation: info };
        }

        // last_frame：把上一镜尾帧作为本镜首帧（first_frame / image）传入
        const frame = await this.ensurePreviousLastFrameAsset(prev, project.id);
        const sceneAssetId = shot.sceneAssetId || null;
        const lastFrameAssetId = shot.lastFrameAssetId || null;
        const order = buildReferenceOrder({
            characters: ctx.characters ?? [],
            extraCharacterAssetIds: shot.characterAssetIds ?? [],
            sceneAssetId,
            firstFrameAssetId: frame.asset.id,
            lastFrameAssetId,
        });
        const referenceAssetIds = order.map((e) => e.assetId);
        const characterAssetIds = order.filter((e) => e.role === "character_main" || e.role === "character_view").map((e) => e.assetId);
        const params: Record<string, unknown> = {
            seconds: shot.durationSec,
            aspectRatio: shot.aspectRatio,
            useLastFrame: Boolean(lastFrameAssetId),
            firstFrameAssetId: frame.asset.id,
        };
        if (lastFrameAssetId) params.lastFrameAssetId = lastFrameAssetId;
        if (overrideVideoMode === "edit") params.videoMode = "edit";
        if (audioDataUrl) params.inputAudios = [audioDataUrl];
        const prompt = buildContinuationPrompt(shot.prompt, {
            mode: "last_frame",
            prevShot: prev,
            audioReference: audioInfo.available,
            characterClause: buildCharacterConsistencyClause(ctx.characters ?? []),
        });
        const info: ContinuationInfo = {
            mode: "last_frame",
            fromShotId: prev.id,
            fromShotTitle: prev.title,
            fromVideoAssetId: prev.videoAssetId,
            source: resolved.source === "episode" ? "episode" : "explicit",
            firstFrameSource: frame.source,
            audioReference: audioInfo,
            note: "上一镜尾帧作为本镜首帧（image）传入，同时保留本镜角色/场景/尾帧参考顺序。",
        };
        const plan: LockedRegeneratePlan = {
            kind: "video",
            prompt,
            aspectRatio: shot.aspectRatio,
            durationSec: shot.durationSec,
            params,
            referenceAssetIds,
            lockedReferences: {
                characterAssetIds,
                sceneAssetId,
                firstFrameAssetId: frame.asset.id,
                lastFrameAssetId,
                referenceAssetIds,
                referenceOrder: order,
                aspectRatio: shot.aspectRatio,
                durationSec: shot.durationSec,
                prompt,
                videoMode: (params.videoMode as ShotVideoMode | undefined) ?? "standard",
                note: `固定参考重抽：参考顺序统一为「${UNIFIED_REFERENCE_ORDER_LABEL}」，保持画幅、时长与锁定角色设定；续接模式：上一镜尾帧作为本镜首帧 + 自动附加连续性约束；${audioInfo.note}；不承诺 seed 确定性。`,
                continuation: info,
            },
        };
        return { plan, continuation: info };
    }

    /** 优先从上一镜成片本地 ffmpeg 抽尾帧；失败时回退到上一镜显式尾帧/分镜图资产 */
    async ensurePreviousLastFrameAsset(
        prev: StoryboardShotRecord,
        projectId: string,
    ): Promise<{ asset: StudioAssetRecord; source: NonNullable<ContinuationInfo["firstFrameSource"]> }> {
        const sourceVideoAssetId = prev.videoAssetId;
        if (!sourceVideoAssetId) {
            throw new ContinuationBlockedError("CONTINUATION_UPSTREAM_NOT_READY", "上一镜尚未出片，无法抽取尾帧。");
        }
        const existing = this.assets
            .listAssets({ category: "image" })
            .find(
                (a) =>
                    a.metadata?.role === "continuation_last_frame" &&
                    a.metadata?.sourceVideoAssetId === sourceVideoAssetId &&
                    a.metadata?.projectId === projectId,
            );
        if (existing) return { asset: existing, source: "previous_last_frame" };

        const file = this.assets.getAssetFilePath(sourceVideoAssetId);
        if (file) {
            const tmpDir = await mkdtemp(path.join(os.tmpdir(), "muse-cont-frame-"));
            try {
                const outPath = path.join(tmpDir, "last_frame.png");
                const probe = await probeMediaFile(file.filePath).catch(() => null);
                const attempts: string[][] = [];
                const seek = Math.max(0, (probe?.duration ?? 0) - 0.25);
                if (seek > 0) {
                    attempts.push(["-y", "-ss", String(seek), "-i", file.filePath, "-frames:v", "1", "-update", "1", outPath]);
                }
                attempts.push(["-y", "-sseof", "-0.5", "-i", file.filePath, "-frames:v", "1", "-update", "1", outPath]);
                for (const args of attempts) {
                    try {
                        await runCommand("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args]);
                        const buf = await readFile(outPath).catch(() => null);
                        if (buf && buf.length > 0) {
                            const saved = await this.assets.saveAssetFromBuffer(buf, "image/png", {
                                category: "image",
                                name: `${shotOrderLabel(prev)} ${prev.title} 尾帧（续接首帧）`,
                                tags: ["续接尾帧", "续接首帧", `项目:${projectId}`],
                                prompt: prev.prompt,
                                licenseStatus: "self_owned",
                                sourceNote: `由上一镜视频 ${sourceVideoAssetId} 本地 ffmpeg 抽帧得到，用作下一镜首帧`,
                                metadata: {
                                    projectId,
                                    sourceShotId: prev.id,
                                    sourceVideoAssetId,
                                    role: "continuation_last_frame",
                                },
                            });
                            return { asset: saved, source: "previous_last_frame" };
                        }
                    } catch {
                        // 尝试下一种抽帧方式
                    }
                }
            } finally {
                await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
            }
        }
        const fallbackId = prev.lastFrameAssetId || prev.imageAssetId;
        if (fallbackId) {
            const asset = this.assets.getAsset(fallbackId);
            if (asset) {
                return { asset, source: prev.lastFrameAssetId ? "previous_last_frame_asset" : "previous_image" };
            }
        }
        throw new ContinuationBlockedError(
            "CONTINUATION_LAST_FRAME_UNAVAILABLE",
            `无法从上一镜「${shotOrderLabel(prev)} ${prev.title}」视频抽取尾帧，且上一镜没有可回退的尾帧/分镜图资产。`,
        );
    }

    /**
     * 提取上一镜成片音轨并入库（mp3 优先，失败回退 wav）；同一成片资产会复用已提取的音轨资产。
     * 上一镜成片没有音频流时返回 null（调用方跳过 audios 并在 UI/提示词标明）。
     */
    async ensurePreviousAudioAsset(
        prev: StoryboardShotRecord,
        projectId: string,
    ): Promise<{ asset: StudioAssetRecord; format: string } | null> {
        const sourceVideoAssetId = prev.videoAssetId;
        if (!sourceVideoAssetId) return null;
        const existing = this.assets
            .listAssets({ category: "voice" })
            .find(
                (a) =>
                    a.metadata?.role === "continuation_audio" &&
                    a.metadata?.sourceVideoAssetId === sourceVideoAssetId &&
                    a.metadata?.projectId === projectId,
            );
        if (existing) {
            return { asset: existing, format: String(existing.metadata?.format ?? "audio") };
        }
        const file = this.assets.getAssetFilePath(sourceVideoAssetId);
        if (!file) return null;
        const probe = await probeMediaFile(file.filePath).catch(() => null);
        if (!probe?.hasAudio) {
            this.audioProbeCache.set(sourceVideoAssetId, false);
            return null;
        }
        const tmpDir = await mkdtemp(path.join(os.tmpdir(), "muse-cont-audio-"));
        try {
            const attempts: Array<{ ext: string; mime: string; format: string; args: string[] }> = [
                {
                    ext: "mp3",
                    mime: "audio/mpeg",
                    format: "mp3",
                    args: ["-c:a", "libmp3lame", "-b:a", "128k", "-ar", "44100"],
                },
                {
                    ext: "wav",
                    mime: "audio/wav",
                    format: "wav",
                    args: ["-c:a", "pcm_s16le", "-ar", "44100", "-ac", "1"],
                },
            ];
            for (const attempt of attempts) {
                const outPath = path.join(tmpDir, `prev_audio.${attempt.ext}`);
                try {
                    await runCommand("ffmpeg", [
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-y",
                        "-i",
                        file.filePath,
                        "-vn",
                        ...attempt.args,
                        outPath,
                    ]);
                    const buf = await readFile(outPath).catch(() => null);
                    if (buf && buf.length > 0) {
                        const saved = await this.assets.saveAssetFromBuffer(buf, attempt.mime, {
                            category: "voice",
                            name: `${shotOrderLabel(prev)} ${prev.title} 音轨（续接声线参考）`,
                            tags: ["续接声线参考", "上一镜音轨", `项目:${projectId}`],
                            prompt: prev.prompt,
                            licenseStatus: "self_owned",
                            sourceNote: `由上一镜视频 ${sourceVideoAssetId} 本地 ffmpeg 提取音轨，作为下一镜 muse2api audios 声线/环境音参考`,
                            metadata: {
                                projectId,
                                sourceShotId: prev.id,
                                sourceVideoAssetId,
                                role: "continuation_audio",
                                format: attempt.format,
                            },
                        });
                        return { asset: saved, format: attempt.format };
                    }
                } catch {
                    // 尝试下一种音频编码
                }
            }
            return null;
        } finally {
            await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        }
    }
}
