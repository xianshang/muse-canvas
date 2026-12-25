import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { FsStorage } from "../storage/fs-storage.js";
import type { ProviderManager } from "../providers/manager.js";
import type { SubtitleCue } from "../providers/types.js";
import { probeMediaFile } from "../video/ffmpeg.js";
import { LICENSE_STATUSES, type AssetLicenseStatus, type StudioAssetService } from "./assets.js";
import type { StoryboardService } from "./storyboard.js";

export const AUDIO_TRACK_KINDS = ["bgm", "sfx", "ambience", "voice"] as const;
export type AudioTrackKind = (typeof AUDIO_TRACK_KINDS)[number];

export interface AudioTrackRecord {
    id: string;
    projectId: string | null;
    title: string;
    assetId: string;
    assetUrl: string;
    kind: AudioTrackKind;
    mood: string;
    sceneTag: string;
    licenseStatus: AssetLicenseStatus;
    sourceAttribution: string;
    durationSec: number;
    metadata: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
}

export interface AudioMixJobRecord {
    id: string;
    title: string;
    status: "completed" | "failed";
    outputAssetId: string | null;
    outputUrl: string | null;
    durationSec?: number;
    duckingEnabled: boolean;
    loudnormEnabled: boolean;
    error: string | null;
    createdAt: string;
}

export const registerAudioTrackSchema = z.object({
    title: z.string().trim().min(1).max(120),
    assetId: z.string().min(1),
    projectId: z.string().optional(),
    kind: z.enum(AUDIO_TRACK_KINDS).default("bgm"),
    mood: z.string().trim().max(60).default("中性"),
    sceneTag: z.string().trim().max(60).default("通用"),
    licenseStatus: z.enum(LICENSE_STATUSES).default("royalty_free"),
    sourceAttribution: z.string().trim().max(200).default("本地自有/免版税"),
    metadata: z.record(z.string(), z.unknown()).default({}),
});

export const audioMixRequestSchema = z.object({
    title: z.string().trim().min(1).max(120).default("多轨混音成品"),
    dialogueTracks: z
        .array(
            z.object({
                assetId: z.string().min(1),
                volume: z.number().min(0).max(3).default(1),
                startOffsetSec: z.number().min(0).default(0),
            }),
        )
        .default([]),
    bgmTrack: z
        .object({
            assetId: z.string().min(1),
            volume: z.number().min(0).max(2).default(0.45),
            loop: z.boolean().default(true),
            fadeInSec: z.number().min(0).max(10).default(0.8),
            fadeOutSec: z.number().min(0).max(10).default(1.2),
        })
        .optional(),
    sfxTracks: z
        .array(
            z.object({
                assetId: z.string().min(1),
                volume: z.number().min(0).max(3).default(0.85),
                startOffsetSec: z.number().min(0).default(0),
            }),
        )
        .default([]),
    ducking: z
        .object({
            enabled: z.boolean().default(true),
            threshold: z.number().min(0.001).max(0.5).default(0.025),
            ratio: z.number().min(1.5).max(20).default(8),
            attackMs: z.number().min(5).max(500).default(25),
            releaseMs: z.number().min(50).max(2000).default(320),
        })
        .default({}),
    loudnorm: z
        .object({
            enabled: z.boolean().default(true),
            targetI: z.number().min(-24).max(-10).default(-16),
            targetTP: z.number().min(-5).max(-0.5).default(-1.5),
            targetLRA: z.number().min(3).max(20).default(11),
        })
        .default({}),
    durationSec: z.number().min(1).max(600).optional(),
    outputFormat: z.enum(["mp3", "wav"]).default("mp3"),
});

export const ttsRequestSchema = z.object({
    text: z.string().trim().min(1).max(1000),
    title: z.string().trim().max(120).optional(),
    voice: z.string().trim().optional(),
    speed: z.number().min(0.5).max(2).default(1),
    shotId: z.string().trim().optional(),
    projectId: z.string().trim().optional(),
});

export type TtsVoiceSource = "explicit" | "character" | "project" | "default";

/** 解析 TTS 音色：显式指定 > 台词角色固定音色 > 项目固定旁白音色 > 默认 alloy */
export function resolveTtsVoice(opts: {
    voice?: string;
    dialogue?: string;
    shot?: { dialogue?: string } | null;
    project?: { memory: { characters: Array<{ name: string; voice?: string }>; ttsVoice?: string } } | null;
}): { voice: string; source: TtsVoiceSource; characterName?: string } {
    const explicit = opts.voice?.trim();
    if (explicit) return { voice: explicit, source: "explicit" };
    const project = opts.project;
    if (project) {
        const dialogue = (opts.dialogue ?? opts.shot?.dialogue ?? "").trim();
        const match = /^([^：:\s]{1,16})[：:]/.exec(dialogue);
        if (match) {
            const character = project.memory.characters.find((c) => c.name === match[1] && c.voice && c.voice.trim());
            if (character?.voice) {
                return { voice: character.voice.trim(), source: "character", characterName: character.name };
            }
        }
        if (project.memory.ttsVoice && project.memory.ttsVoice.trim()) {
            return { voice: project.memory.ttsVoice.trim(), source: "project" };
        }
    }
    return { voice: "alloy", source: "default" };
}

/** 从台词中提取用于 TTS 的纯文本（去掉已知角色名/旁白前缀与包裹引号） */
export function extractNarrationText(rawDialogue: string, characterNames: string[] = []): string {
    let text = rawDialogue.trim();
    const match = /^([^：:\s]{1,16})[：:]\s*(.*)$/.exec(text);
    if (match && (match[1] === "旁白" || characterNames.includes(match[1]))) {
        text = match[2].trim();
    }
    return text.replace(/^[「“"']+/, "").replace(/[」”"']+$/, "").trim();
}

function runFfmpeg(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        const proc = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
        let stderr = "";
        proc.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
        proc.once("error", reject);
        proc.once("close", (code) => {
            if (code === 0) resolve(stderr);
            else reject(new Error(`ffmpeg audio exited ${code}: ${stderr.slice(-600)}`));
        });
    });
}

export class SoundChannelService {
    private readonly tmpDir: string;

    private constructor(
        private readonly storage: FsStorage,
        private readonly assets: StudioAssetService,
        private readonly providers: ProviderManager,
        private readonly storyboard: StoryboardService,
    ) {
        this.tmpDir = path.join(storage.directory, "audio-studio-tmp");
    }

    static async open(
        storage: FsStorage,
        assets: StudioAssetService,
        providers: ProviderManager,
        storyboard: StoryboardService,
    ): Promise<SoundChannelService> {
        const svc = new SoundChannelService(storage, assets, providers, storyboard);
        await mkdir(svc.tmpDir, { recursive: true, mode: 0o700 });
        await svc.seedDemoLibraryIfEmpty();
        return svc;
    }

    /** 首次启动时用本地 FFmpeg 合成 3 条免版税演示音源（BGM / 对白 / 音效），便于开箱即测多轨闪避混音 */
    private async seedDemoLibraryIfEmpty() {
        const count = (this.storage.studioDb.db.prepare("SELECT COUNT(*) AS c FROM audio_tracks").get() as { c: number })?.c ?? 0;
        if (count > 0) return;

        const work = path.join(this.tmpDir, `seed_${randomUUID().slice(0, 6)}`);
        await mkdir(work, { recursive: true, mode: 0o700 });
        try {
            const bgmPath = path.join(work, "demo_bgm.mp3");
            const voicePath = path.join(work, "demo_dialogue.wav");
            const sfxPath = path.join(work, "demo_sfx.wav");

            await Promise.all([
                // 柔和电影氛围和弦垫音 BGM (6s)
                runFfmpeg([
                    "-y",
                    "-f", "lavfi", "-i", "sine=frequency=196:sample_rate=48000:duration=6",
                    "-f", "lavfi", "-i", "sine=frequency=246.94:sample_rate=48000:duration=6",
                    "-f", "lavfi", "-i", "sine=frequency=293.66:sample_rate=48000:duration=6",
                    "-filter_complex", "[0:a][1:a][2:a]amix=inputs=3:normalize=0,volume=0.22,afade=t=in:d=0.6,afade=t=out:st=5.2:d=0.8",
                    "-ac", "2", "-c:a", "libmp3lame", "-b:a", "192k", bgmPath,
                ]),
                // 模拟人声对白频段脉冲 (3.2s)
                runFfmpeg([
                    "-y",
                    "-f", "lavfi", "-i", "sine=frequency=320:sample_rate=48000:duration=3.2",
                    "-af", "tremolo=f=5:d=0.75,volume=0.55",
                    "-ac", "2", voicePath,
                ]),
                // 转场嗖声氛围音效 (1.2s)
                runFfmpeg([
                    "-y",
                    "-f", "lavfi", "-i", "anoisesrc=color=pink:sample_rate=48000:duration=1.2",
                    "-af", "lowpass=f=1800,afade=t=in:d=0.2,afade=t=out:st=0.7:d=0.5,volume=0.35",
                    "-ac", "2", sfxPath,
                ]),
            ]);

            const bgmAsset = await this.assets.saveAssetFromFile(bgmPath, "audio/mpeg", {
                category: "bgm",
                name: "悬疑夜雨氛围和弦 BGM（内置免版税）",
                tags: ["悬疑", "雨夜", "氛围", "BGM"],
                licenseStatus: "royalty_free",
                sourceNote: "本地 FFmpeg 合成免版税演示音源（可商用测试）",
            });
            await this.registerTrack({
                title: bgmAsset.name,
                assetId: bgmAsset.id,
                kind: "bgm",
                mood: "悬疑·低沉",
                sceneTag: "雨夜暗巷",
                licenseStatus: "royalty_free",
                sourceAttribution: "本地合成 · CC0 / 免版税",
            });

            const voiceAsset = await this.assets.saveAssetFromFile(voicePath, "audio/wav", {
                category: "voice",
                name: "主角独白测试音轨（人声频段样本）",
                tags: ["对白", "独白", "测试"],
                licenseStatus: "self_owned",
                sourceNote: "本地合成人声对白演示轨，用于验证 BGM 自动闪避 Ducking",
            });
            await this.registerTrack({
                title: voiceAsset.name,
                assetId: voiceAsset.id,
                kind: "voice",
                mood: "冷静·克制",
                sceneTag: "开场独白",
                licenseStatus: "self_owned",
                sourceAttribution: "工作台本地合成",
            });

            const sfxAsset = await this.assets.saveAssetFromFile(sfxPath, "audio/wav", {
                category: "sfx",
                name: "镜头转场风声 Whoosh（内置免版税）",
                tags: ["转场", "风声", "音效"],
                licenseStatus: "royalty_free",
                sourceNote: "本地 FFmpeg 合成免版税转场音效",
            });
            await this.registerTrack({
                title: sfxAsset.name,
                assetId: sfxAsset.id,
                kind: "sfx",
                mood: "紧张·过渡",
                sceneTag: "分镜转场",
                licenseStatus: "royalty_free",
                sourceAttribution: "本地合成 · CC0 / 免版税",
            });
        } catch {
            // 忽略种子异常，不阻塞服务启动
        } finally {
            await rm(work, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    private rowToTrack(row: Record<string, unknown>): AudioTrackRecord {
        const assetId = String(row.asset_id);
        return {
            id: String(row.id),
            projectId: row.project_id ? String(row.project_id) : null,
            title: String(row.title),
            assetId,
            assetUrl: `/api/studio/assets/${encodeURIComponent(assetId)}/file`,
            kind: String(row.kind) as AudioTrackKind,
            mood: String(row.mood || ""),
            sceneTag: String(row.scene_tag || ""),
            licenseStatus: String(row.license_status || "unknown") as AssetLicenseStatus,
            sourceAttribution: String(row.source_attribution || ""),
            durationSec: Number(row.duration_sec ?? 0),
            metadata: JSON.parse(String(row.metadata_json || "{}")),
            createdAt: String(row.created_at),
            updatedAt: String(row.updated_at),
        };
    }

    listTracks(filter?: { kind?: string; licenseStatus?: string; search?: string }): AudioTrackRecord[] {
        const rows = this.storage.studioDb.db
            .prepare("SELECT * FROM audio_tracks ORDER BY updated_at DESC")
            .all() as Array<Record<string, unknown>>;
        return rows
            .map((r) => this.rowToTrack(r))
            .filter((t) => {
                if (filter?.kind && filter.kind !== "all" && t.kind !== filter.kind) return false;
                if (filter?.licenseStatus && filter.licenseStatus !== "all" && t.licenseStatus !== filter.licenseStatus) return false;
                if (filter?.search?.trim()) {
                    const q = filter.search.trim().toLowerCase();
                    const hay = `${t.title} ${t.mood} ${t.sceneTag} ${t.sourceAttribution}`.toLowerCase();
                    if (!hay.includes(q)) return false;
                }
                return true;
            });
    }

    async registerTrack(raw: z.input<typeof registerAudioTrackSchema>): Promise<AudioTrackRecord> {
        const parsed = registerAudioTrackSchema.parse(raw);
        const fileInfo = this.assets.getAssetFilePath(parsed.assetId);
        let durationSec = 0;
        if (fileInfo) {
            const probe = await probeMediaFile(fileInfo.filePath).catch(() => null);
            durationSec = probe?.duration ?? 0;
        }
        const id = `aud_${randomUUID().slice(0, 10)}`;
        const now = new Date().toISOString();
        this.storage.studioDb.db
            .prepare(
                `INSERT INTO audio_tracks (
                    id, project_id, title, asset_id, kind, mood, scene_tag,
                    license_status, source_attribution, duration_sec, metadata_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                id,
                parsed.projectId ?? null,
                parsed.title,
                parsed.assetId,
                parsed.kind,
                parsed.mood,
                parsed.sceneTag,
                parsed.licenseStatus,
                parsed.sourceAttribution,
                durationSec,
                JSON.stringify(parsed.metadata ?? {}),
                now,
                now,
            );
        const row = this.storage.studioDb.db.prepare("SELECT * FROM audio_tracks WHERE id = ?").get(id) as Record<string, unknown>;
        return this.rowToTrack(row);
    }

    deleteTrack(id: string): boolean {
        const res = this.storage.studioDb.db.prepare("DELETE FROM audio_tracks WHERE id = ?").run(id);
        return Number(res.changes ?? 0) > 0;
    }

    listMixJobs(): AudioMixJobRecord[] {
        const rows = this.storage.studioDb.db
            .prepare("SELECT * FROM audio_mix_jobs ORDER BY created_at DESC LIMIT 30")
            .all() as Array<Record<string, unknown>>;
        return rows.map((r) => {
            const payload = JSON.parse(String(r.payload_json || "{}"));
            return {
                id: String(r.id),
                title: String(r.title),
                status: String(r.status) as "completed" | "failed",
                outputAssetId: r.output_asset_id ? String(r.output_asset_id) : null,
                outputUrl: r.output_url ? String(r.output_url) : null,
                durationSec: payload.durationSec,
                duckingEnabled: Boolean(payload.duckingEnabled),
                loudnormEnabled: Boolean(payload.loudnormEnabled),
                error: r.error ? String(r.error) : null,
                createdAt: String(r.created_at),
            };
        });
    }

    /**
     * FFmpeg 多轨混音：对白 / BGM / 音效分轨 + BGM 自动闪避 (sidechaincompress) + EBU R128 响度归一 (loudnorm) + 淡入淡出
     */
    async mixTracks(raw: z.input<typeof audioMixRequestSchema>): Promise<AudioMixJobRecord> {
        const req = audioMixRequestSchema.parse(raw);
        if (req.dialogueTracks.length === 0 && !req.bgmTrack && req.sfxTracks.length === 0) {
            throw new Error("至少需要选择一条对白、BGM 或音效轨道进行混音。");
        }

        const jobId = `mix_${randomUUID().slice(0, 10)}`;
        const workDir = path.join(this.tmpDir, jobId);
        await mkdir(workDir, { recursive: true, mode: 0o700 });
        const now = new Date().toISOString();

        try {
            const inputs: string[] = [];
            const filters: string[] = [];
            let inputIndex = 0;
            let maxEndSec = req.durationSec ?? 0;

            const addTrackInput = async (assetId: string, loop = false) => {
                const file = this.assets.getAssetFilePath(assetId);
                if (!file) throw new Error(`AUDIO_ASSET_NOT_FOUND:${assetId}`);
                const probe = await probeMediaFile(file.filePath);
                if (loop) inputs.push("-stream_loop", "-1");
                inputs.push("-i", file.filePath);
                const idx = inputIndex;
                inputIndex += 1;
                return { idx, duration: probe.duration || 3 };
            };

            // 1. 对白轨集合 -> [dlg_bus]
            const dlgLabels: string[] = [];
            for (let i = 0; i < req.dialogueTracks.length; i += 1) {
                const tr = req.dialogueTracks[i];
                const { idx, duration } = await addTrackInput(tr.assetId);
                maxEndSec = Math.max(maxEndSec, tr.startOffsetSec + duration);
                const delayMs = Math.round(tr.startOffsetSec * 1000);
                const label = `[dlg_${i}]`;
                const delayFilter = delayMs > 0 ? `,adelay=${delayMs}|${delayMs}` : "";
                filters.push(`[${idx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${tr.volume}${delayFilter}${label}`);
                dlgLabels.push(label);
            }

            let hasDialogue = false;
            if (dlgLabels.length === 1) {
                filters.push(`${dlgLabels[0]}asplit=2[dlg_mix][dlg_sc]`);
                hasDialogue = true;
            } else if (dlgLabels.length > 1) {
                filters.push(`${dlgLabels.join("")}amix=inputs=${dlgLabels.length}:duration=longest:normalize=0,asplit=2[dlg_mix][dlg_sc]`);
                hasDialogue = true;
            }

            // 2. 音效轨集合 -> [sfx_bus]
            const sfxLabels: string[] = [];
            for (let i = 0; i < req.sfxTracks.length; i += 1) {
                const tr = req.sfxTracks[i];
                const { idx, duration } = await addTrackInput(tr.assetId);
                maxEndSec = Math.max(maxEndSec, tr.startOffsetSec + duration);
                const delayMs = Math.round(tr.startOffsetSec * 1000);
                const label = `[sfx_${i}]`;
                const delayFilter = delayMs > 0 ? `,adelay=${delayMs}|${delayMs}` : "";
                filters.push(`[${idx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${tr.volume}${delayFilter}${label}`);
                sfxLabels.push(label);
            }

            let hasSfx = false;
            if (sfxLabels.length === 1) {
                filters.push(`${sfxLabels[0]}anull[sfx_mix]`);
                hasSfx = true;
            } else if (sfxLabels.length > 1) {
                filters.push(`${sfxLabels.join("")}amix=inputs=${sfxLabels.length}:duration=longest:normalize=0[sfx_mix]`);
                hasSfx = true;
            }

            // 3. BGM 轨 + 淡入淡出 + 自动闪避 (sidechaincompress)
            let hasBgm = false;
            let bgmDurationFallback = 6;
            if (req.bgmTrack) {
                const { idx, duration } = await addTrackInput(req.bgmTrack.assetId, req.bgmTrack.loop);
                bgmDurationFallback = duration;
                const targetDur = Math.max(1.5, req.durationSec ?? (maxEndSec > 0 ? maxEndSec + 0.6 : duration));
                maxEndSec = Math.max(maxEndSec, targetDur);
                const fadeOutStart = Math.max(0, Math.round((targetDur - req.bgmTrack.fadeOutSec) * 1000) / 1000);
                const fadeIn = req.bgmTrack.fadeInSec > 0 ? `,afade=t=in:st=0:d=${req.bgmTrack.fadeInSec}` : "";
                const fadeOut = req.bgmTrack.fadeOutSec > 0 ? `,afade=t=out:st=${fadeOutStart}:d=${req.bgmTrack.fadeOutSec}` : "";
                filters.push(
                    `[${idx}:a]atrim=0:${targetDur},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${req.bgmTrack.volume}${fadeIn}${fadeOut}[bgm_pre]`,
                );

                if (hasDialogue && req.ducking.enabled) {
                    filters.push(
                        `[bgm_pre][dlg_sc]sidechaincompress=threshold=${req.ducking.threshold}:ratio=${req.ducking.ratio}:attack=${req.ducking.attackMs}:release=${req.ducking.releaseMs}:makeup=1[bgm_mix]`,
                    );
                } else {
                    filters.push(`[bgm_pre]anull[bgm_mix]`);
                }
                hasBgm = true;
            }

            if (hasDialogue && !(hasBgm && req.ducking.enabled)) {
                filters.push(`[dlg_sc]anullsink`);
            }

            const finalBuses: string[] = [];
            if (hasDialogue) finalBuses.push("[dlg_mix]");
            if (hasBgm) finalBuses.push("[bgm_mix]");
            if (hasSfx) finalBuses.push("[sfx_mix]");

            const masterDur = Math.max(1.5, maxEndSec || bgmDurationFallback);
            const normFilter = req.loudnorm.enabled
                ? `,loudnorm=I=${req.loudnorm.targetI}:TP=${req.loudnorm.targetTP}:LRA=${req.loudnorm.targetLRA}`
                : "";

            if (finalBuses.length === 1) {
                filters.push(`${finalBuses[0]}atrim=0:${masterDur}${normFilter}[master]`);
            } else {
                filters.push(`${finalBuses.join("")}amix=inputs=${finalBuses.length}:duration=longest:normalize=0,atrim=0:${masterDur}${normFilter}[master]`);
            }

            const ext = req.outputFormat === "wav" ? "wav" : "mp3";
            const mimeType = req.outputFormat === "wav" ? "audio/wav" : "audio/mpeg";
            const outPath = path.join(workDir, `mix.${ext}`);
            const codecArgs = req.outputFormat === "wav" ? ["-c:a", "pcm_s16le"] : ["-c:a", "libmp3lame", "-b:a", "192k"];

            await runFfmpeg(["-y", ...inputs, "-filter_complex", filters.join(";"), "-map", "[master]", "-ar", "48000", "-ac", "2", ...codecArgs, outPath]);
            const probe = await probeMediaFile(outPath);

            const savedAsset = await this.assets.saveAssetFromFile(outPath, mimeType, {
                category: "bgm",
                name: `${req.title}（多轨混音）`,
                tags: ["多轨混音", ...(req.ducking.enabled && hasDialogue && hasBgm ? ["BGM自动闪避"] : []), ...(req.loudnorm.enabled ? ["EBU-R128响度归一"] : [])],
                licenseStatus: "self_owned",
                sourceNote: `由音源频道混音生成（ducking=${req.ducking.enabled}, loudnorm=${req.loudnorm.enabled}）`,
            });

            const payload = {
                durationSec: probe.duration,
                duckingEnabled: Boolean(req.ducking.enabled && hasDialogue && hasBgm),
                loudnormEnabled: Boolean(req.loudnorm.enabled),
            };
            this.storage.studioDb.db
                .prepare(
                    `INSERT INTO audio_mix_jobs (id, title, status, output_asset_id, output_url, payload_json, error, created_at, updated_at)
                     VALUES (?, ?, 'completed', ?, ?, ?, NULL, ?, ?)`,
                )
                .run(jobId, req.title, savedAsset.id, savedAsset.url, JSON.stringify(payload), now, now);

            return {
                id: jobId,
                title: req.title,
                status: "completed",
                outputAssetId: savedAsset.id,
                outputUrl: savedAsset.url,
                durationSec: probe.duration,
                duckingEnabled: payload.duckingEnabled,
                loudnormEnabled: payload.loudnormEnabled,
                error: null,
                createdAt: now,
            };
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            this.storage.studioDb.db
                .prepare(
                    `INSERT INTO audio_mix_jobs (id, title, status, output_asset_id, output_url, payload_json, error, created_at, updated_at)
                     VALUES (?, ?, 'failed', NULL, NULL, '{}', ?, ?, ?)`,
                )
                .run(jobId, req.title, msg, now, now);
            return {
                id: jobId,
                title: req.title,
                status: "failed",
                outputAssetId: null,
                outputUrl: null,
                duckingEnabled: req.ducking.enabled,
                loudnormEnabled: req.loudnorm.enabled,
                error: msg,
                createdAt: now,
            };
        } finally {
            await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    /** 可替换 TTS 配音 Provider -> 写入资产库 & 音源频道，并可绑定分镜 */
    async generateTts(
        raw: z.input<typeof ttsRequestSchema>,
    ): Promise<{ track: AudioTrackRecord; model: string; voice: string; voiceSource: TtsVoiceSource }> {
        const parsed = ttsRequestSchema.parse(raw);
        const adapter = this.providers.getTtsAdapter();
        const shot = parsed.shotId ? this.storyboard.getShot(parsed.shotId) : null;
        const projectId = parsed.projectId || shot?.projectId;
        const project = projectId ? this.storyboard.getProject(projectId) : null;
        const resolvedVoice = resolveTtsVoice({ voice: parsed.voice, shot, project });
        const voice = resolvedVoice.voice;
        const voiceSourceLabel =
            resolvedVoice.source === "explicit"
                ? "手动指定"
                : resolvedVoice.source === "character"
                  ? `角色固定音色（${resolvedVoice.characterName}）`
                  : resolvedVoice.source === "project"
                    ? "项目固定旁白音色"
                    : "默认音色";
        const res = await adapter.generateSpeech({
            text: parsed.text,
            voice,
            speed: parsed.speed,
            format: "wav",
            idempotencyKey: `tts_${randomUUID()}`,
        });
        const title = parsed.title?.trim() || `配音 · ${parsed.text.slice(0, 18)}`;
        const asset = await this.assets.saveAssetFromBuffer(res.buffer, res.mimeType, {
            category: "voice",
            name: title,
            tags: [
                "TTS配音",
                voice,
                ...(resolvedVoice.source === "project" ? ["项目固定音色"] : []),
                ...(resolvedVoice.source === "character" && resolvedVoice.characterName
                    ? [`角色音色:${resolvedVoice.characterName}`]
                    : []),
            ],
            prompt: parsed.text,
            licenseStatus: "self_owned",
            sourceNote: `TTS Provider (${adapter.name} / ${res.model}) · 音色 ${voice}（${voiceSourceLabel}）`,
            metadata: {
                ttsVoice: voice,
                voiceSource: resolvedVoice.source,
                characterName: resolvedVoice.characterName ?? null,
                shotId: parsed.shotId ?? null,
                projectId: projectId ?? null,
            },
        });
        const track = await this.registerTrack({
            title,
            assetId: asset.id,
            projectId: projectId,
            kind: "voice",
            mood: "配音",
            sceneTag: parsed.shotId ? `绑定分镜:${parsed.shotId}` : "配音对白",
            licenseStatus: "self_owned",
            sourceAttribution: `${adapter.name} · ${res.model} · 音色 ${voice}（${voiceSourceLabel}）`,
            metadata: {
                ttsVoice: voice,
                voiceSource: resolvedVoice.source,
                characterName: resolvedVoice.characterName ?? null,
                shotId: parsed.shotId ?? null,
                projectId: projectId ?? null,
            },
        });

        if (parsed.shotId) {
            const shot = this.storyboard.getShot(parsed.shotId);
            if (shot) {
                await this.storyboard.upsertShot(shot.projectId, { ...shot, audioAssetId: asset.id });
            }
        }
        return { track, model: res.model, voice, voiceSource: resolvedVoice.source };
    }

    /** 为分镜台词/旁白生成配音：默认复用项目/角色固定音色，保证整条分镜旁白声线一致 */
    async generateShotNarration(
        projectId: string,
        shotId: string,
        opts?: { voice?: string; speed?: number },
    ): Promise<{ track: AudioTrackRecord; model: string; voice: string; voiceSource: TtsVoiceSource; text: string }> {
        const shot = this.storyboard.getShot(shotId);
        if (!shot || shot.projectId !== projectId) throw new Error("SHOT_NOT_FOUND");
        const raw = shot.dialogue?.trim();
        if (!raw) throw new Error("SHOT_DIALOGUE_EMPTY");
        const project = this.storyboard.getProject(projectId);
        const text = extractNarrationText(
            raw,
            (project?.memory.characters ?? []).map((c) => c.name),
        );
        if (!text) throw new Error("SHOT_DIALOGUE_EMPTY");
        const res = await this.generateTts({
            text,
            title: `E${shot.episode}S${shot.scene}-镜${shot.shot} 旁白 · ${shot.title}`,
            voice: opts?.voice,
            speed: opts?.speed ?? 1,
            shotId: shot.id,
            projectId,
        });
        return { ...res, text };
    }

    /** 可替换 ASR 字幕识别 Provider -> 返回带时间戳字幕列表，可直接用于合片台 ASS 烧录 */
    async transcribeAsset(assetId: string, language = "zh"): Promise<{ text: string; cues: SubtitleCue[]; model: string }> {
        const file = this.assets.getAssetFilePath(assetId);
        if (!file) throw new Error("AUDIO_ASSET_NOT_FOUND");
        const buffer = await readFile(file.filePath);
        const adapter = this.providers.getAsrAdapter();
        const out = await adapter.transcribeAudio({
            audioBuffer: buffer,
            mimeType: file.mimeType,
            filename: path.basename(file.filePath),
            language,
            idempotencyKey: `asr_${assetId}_${Date.now()}`,
        });
        return { text: out.text, cues: out.cues, model: out.model };
    }
}
