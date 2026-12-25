import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { FsStorage } from "../storage/fs-storage.js";
import type { StudioAssetService } from "../studio/assets.js";

export interface MediaProbeInfo {
    duration: number;
    width: number;
    height: number;
    fps: number;
    hasVideo: boolean;
    hasAudio: boolean;
    videoCodec: string | null;
    audioCodec: string | null;
    sizeBytes: number;
    formatName: string | null;
}

export interface UploadedClipRecord {
    fileId: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    createdAt: string;
    probe: MediaProbeInfo;
}

export const EXPORT_PRESETS = {
    "portrait_9_16_hd": { id: "portrait_9_16_hd", label: "9:16 竖屏短剧 · 720×1280", width: 720, height: 1280, fps: 30, crf: 22, preset: "fast" as const },
    "portrait_9_16_fhd": { id: "portrait_9_16_fhd", label: "9:16 竖屏高清 · 1080×1920", width: 1080, height: 1920, fps: 30, crf: 20, preset: "fast" as const },
    "landscape_16_9_hd": { id: "landscape_16_9_hd", label: "16:9 横屏标准 · 1280×720", width: 1280, height: 720, fps: 30, crf: 22, preset: "fast" as const },
    "landscape_16_9_fhd": { id: "landscape_16_9_fhd", label: "16:9 横屏高清 · 1920×1080", width: 1920, height: 1080, fps: 30, crf: 20, preset: "fast" as const },
    "square_1_1": { id: "square_1_1", label: "1:1 方形社媒 · 1080×1080", width: 1080, height: 1080, fps: 30, crf: 22, preset: "fast" as const },
} as const;
export type ExportPresetId = keyof typeof EXPORT_PRESETS;

export const clipSourceSchema = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("asset"),
        collection: z.enum(["media", "images"]),
        key: z.string().min(1),
    }),
    z.object({
        type: z.literal("studio_asset"),
        assetId: z.string().min(1),
    }),
    z.object({
        type: z.literal("upload"),
        fileId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    }),
    z.object({
        type: z.literal("url"),
        url: z.string().url().refine((u) => /^https?:\/\//i.test(u), "仅支持 http/https URL"),
    }),
]);
export type ClipSource = z.infer<typeof clipSourceSchema>;

export const videoClipInputSchema = z.object({
    source: clipSourceSchema,
    label: z.string().max(120).optional(),
    trimStart: z.number().min(0).optional(),
    trimEnd: z.number().positive().optional(),
    duration: z.number().min(0.2).max(600).optional(),
    volume: z.number().min(0).max(3).default(1),
    mute: z.boolean().default(false),
});
export type VideoClipInput = z.infer<typeof videoClipInputSchema>;

export const subtitleCueSchema = z.object({
    start: z.number().min(0),
    end: z.number().positive(),
    text: z.string().trim().min(1).max(300),
    speaker: z.string().max(40).optional(),
});
export type SubtitleCueInput = z.infer<typeof subtitleCueSchema>;

export const videoExportRequestSchema = z.object({
    projectId: z.string().trim().optional(),
    title: z.string().trim().min(1).max(120).default("画布视频导出"),
    clips: z.array(videoClipInputSchema).min(1, "至少需要 1 个视频或图片片段").max(50),
    presetId: z.enum(["portrait_9_16_hd", "portrait_9_16_fhd", "landscape_16_9_hd", "landscape_16_9_fhd", "square_1_1"]).optional(),
    width: z.number().int().min(160).max(3840).optional(),
    height: z.number().int().min(160).max(2160).optional(),
    fps: z.number().int().min(12).max(60).optional(),
    format: z.enum(["mp4", "webm"]).default("mp4"),
    preset: z.enum(["ultrafast", "veryfast", "fast", "medium"]).optional(),
    crf: z.number().int().min(14).max(36).optional(),
    qualityTier: z.enum(["draft", "standard", "high"]).optional(),
    fitMode: z.enum(["contain", "cover"]).default("contain"),
    transition: z.enum(["none", "fade"]).default("none"),
    transitionDuration: z.number().min(0.1).max(3).default(0.5),
    subtitles: z.array(subtitleCueSchema).default([]),
    subtitleMode: z.enum(["none", "burn_ass"]).default("burn_ass"),
    watermarkText: z.string().trim().max(60).optional(),
    bgm: z
        .object({
            source: clipSourceSchema,
            volume: z.number().min(0).max(2).default(0.35),
            loop: z.boolean().default(true),
        })
        .optional(),
    saveToWorkspace: z.boolean().default(true),
    sync: z.boolean().default(false),
});
export type VideoExportRequest = z.infer<typeof videoExportRequestSchema>;

export interface VideoExportJob {
    id: string;
    projectId?: string;
    title: string;
    status: "queued" | "processing" | "completed" | "failed" | "cancelled";
    progress: number;
    stage: string;
    presetId?: string;
    clipsCount: number;
    width: number;
    height: number;
    fps: number;
    format: "mp4" | "webm";
    transition: "none" | "fade";
    subtitleCount: number;
    createdAt: string;
    updatedAt: string;
    completedAt?: string;
    outputFile?: string;
    outputUrl?: string;
    workspaceAssetKey?: string;
    studioAssetId?: string;
    probe?: MediaProbeInfo;
    error?: string;
}

const MIME_TO_EXT: Record<string, string> = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
    "video/x-matroska": "mkv",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
    "audio/ogg": "ogg",
    "audio/mp4": "m4a",
    "audio/aac": "aac",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
};

export function runCommand(
    command: string,
    args: string[],
    options?: { onStderrLine?: (line: string) => void; onSpawn?: (proc: ChildProcess) => void; signal?: AbortSignal },
): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        if (options?.signal?.aborted) {
            reject(new Error("JOB_CANCELLED"));
            return;
        }
        const proc = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
        options?.onSpawn?.(proc);
        let stdout = "";
        let stderr = "";
        let lineBuf = "";
        const onAbort = () => {
            proc.kill("SIGKILL");
        };
        options?.signal?.addEventListener("abort", onAbort, { once: true });

        proc.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
        proc.stderr.on("data", (chunk: Buffer) => {
            const text = chunk.toString("utf8");
            stderr += text;
            if (options?.onStderrLine) {
                lineBuf += text;
                const lines = lineBuf.split(/\r?\n|\r/);
                lineBuf = lines.pop() ?? "";
                for (const line of lines) options.onStderrLine(line);
            }
        });
        proc.once("error", (err) => {
            options?.signal?.removeEventListener("abort", onAbort);
            reject(err);
        });
        proc.once("close", (code) => {
            options?.signal?.removeEventListener("abort", onAbort);
            if (options?.onStderrLine && lineBuf) options.onStderrLine(lineBuf);
            if (options?.signal?.aborted) reject(new Error("JOB_CANCELLED"));
            else if (code === 0) resolve({ stdout, stderr });
            else reject(new Error(`${command} exited with code ${code}: ${stderr.slice(-800)}`));
        });
    });
}

function parseFrameRate(raw?: string): number {
    if (!raw || raw === "0/0") return 30;
    const parts = raw.split("/");
    if (parts.length === 2) {
        const num = Number(parts[0]);
        const den = Number(parts[1]);
        if (num > 0 && den > 0) return Math.round((num / den) * 100) / 100;
    }
    const direct = Number(raw);
    return Number.isFinite(direct) && direct > 0 ? direct : 30;
}

function parseFfmpegTimeSeconds(line: string): number | null {
    const match = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
    if (!match) return null;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function formatAssTimestamp(sec: number): string {
    const clamped = Math.max(0, sec);
    const hours = Math.floor(clamped / 3600);
    const mins = Math.floor((clamped % 3600) / 60);
    const secs = Math.floor(clamped % 60);
    const cs = Math.floor((clamped - Math.floor(clamped)) * 100);
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

export function buildAssSubtitleDocument(cues: SubtitleCueInput[], width: number, height: number): string {
    const fontSize = Math.max(22, Math.round(Math.min(width, height) * 0.048));
    const marginV = Math.max(36, Math.round(height * 0.08));
    const header = [
        "[Script Info]",
        "ScriptType: v4.00+",
        `PlayResX: ${width}`,
        `PlayResY: ${height}`,
        "WrapStyle: 0",
        "ScaledBorderAndShadow: yes",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        `Style: Default,Noto Sans CJK SC,${fontSize},&H00FFFFFF,&H0000FFFF,&H00101010,&H80000000,-1,0,0,0,100,100,1,0,1,2.4,1.2,2,28,28,${marginV},1`,
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ];
    const events = cues
        .filter((c) => c.end > c.start && c.text.trim())
        .map((c) => {
            const safeText = c.text.replace(/\r?\n/g, "\\N").replace(/[{}]/g, "");
            const prefix = c.speaker?.trim() ? `${c.speaker.trim()}：` : "";
            return `Dialogue: 0,${formatAssTimestamp(c.start)},${formatAssTimestamp(c.end)},Default,${c.speaker ?? ""},0,0,0,,${prefix}${safeText}`;
        });
    return `${[...header, ...events].join("\n")}\n`;
}

function escapeFfmpegFilterPath(p: string): string {
    return p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

export async function checkFfmpegHealth(): Promise<{ available: boolean; ffmpegVersion: string | null; ffprobeVersion: string | null; error?: string }> {
    try {
        const [ff, fp] = await Promise.all([runCommand("ffmpeg", ["-version"]), runCommand("ffprobe", ["-version"])]);
        return {
            available: true,
            ffmpegVersion: ff.stdout.split("\n")[0]?.trim() ?? null,
            ffprobeVersion: fp.stdout.split("\n")[0]?.trim() ?? null,
        };
    } catch (error) {
        return {
            available: false,
            ffmpegVersion: null,
            ffprobeVersion: null,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

export async function probeMediaFile(filePath: string): Promise<MediaProbeInfo> {
    const info = await stat(filePath);
    const { stdout } = await runCommand("ffprobe", [
        "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath,
    ]);
    const data = JSON.parse(stdout) as {
        format?: { duration?: string; format_name?: string };
        streams?: Array<{
            codec_type?: string; codec_name?: string; width?: number; height?: number;
            r_frame_rate?: string; avg_frame_rate?: string; duration?: string;
        }>;
    };
    const streams = data.streams ?? [];
    const videoStream = streams.find((s) => s.codec_type === "video");
    const audioStream = streams.find((s) => s.codec_type === "audio");
    const rawDuration = Number(data.format?.duration ?? videoStream?.duration ?? audioStream?.duration ?? 0);
    return {
        duration: Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration * 1000) / 1000 : 0,
        width: videoStream?.width ?? 0,
        height: videoStream?.height ?? 0,
        fps: parseFrameRate(videoStream?.avg_frame_rate !== "0/0" ? videoStream?.avg_frame_rate : videoStream?.r_frame_rate),
        hasVideo: Boolean(videoStream),
        hasAudio: Boolean(audioStream),
        videoCodec: videoStream?.codec_name ?? null,
        audioCodec: audioStream?.codec_name ?? null,
        sizeBytes: info.size,
        formatName: data.format?.format_name ?? null,
    };
}

export class VideoStudioService {
    private readonly baseDir: string;
    private readonly uploadsDir: string;
    private readonly exportsDir: string;
    private readonly tmpDir: string;
    private readonly jobs = new Map<string, VideoExportJob>();
    private readonly uploads = new Map<string, UploadedClipRecord>();
    private readonly activeControllers = new Map<string, AbortController>();

    private constructor(
        private readonly storage: FsStorage,
        private readonly studioAssets?: StudioAssetService,
    ) {
        this.baseDir = path.join(storage.directory, "video-studio");
        this.uploadsDir = path.join(this.baseDir, "uploads");
        this.exportsDir = path.join(this.baseDir, "exports");
        this.tmpDir = path.join(this.baseDir, "tmp");
    }

    static async open(storage: FsStorage, studioAssets?: StudioAssetService): Promise<VideoStudioService> {
        const service = new VideoStudioService(storage, studioAssets);
        await Promise.all([
            mkdir(service.uploadsDir, { recursive: true, mode: 0o700 }),
            mkdir(service.exportsDir, { recursive: true, mode: 0o700 }),
            mkdir(service.tmpDir, { recursive: true, mode: 0o700 }),
        ]);
        await service.loadPersistedState();
        return service;
    }

    private async loadPersistedState() {
        const rows = this.storage.studioDb.db
            .prepare("SELECT payload_json FROM video_export_jobs ORDER BY created_at DESC")
            .all() as Array<{ payload_json: string }>;
        for (const r of rows) {
            try {
                const job = JSON.parse(r.payload_json) as VideoExportJob;
                if (job?.id) {
                    if (job.status === "queued" || job.status === "processing") {
                        job.status = "failed";
                        job.error = "服务重启导致导出任务中断。";
                        this.persistJobToSqlite(job);
                    }
                    this.jobs.set(job.id, job);
                }
            } catch {
                // ignore
            }
        }

        const files = await readdir(this.uploadsDir).catch(() => []);
        for (const name of files) {
            if (!name.endsWith(".meta.json")) continue;
            try {
                const record = JSON.parse(await readFile(path.join(this.uploadsDir, name), "utf8")) as UploadedClipRecord;
                if (record?.fileId) this.uploads.set(record.fileId, record);
            } catch {
                // ignore
            }
        }
    }

    private persistJobToSqlite(job: VideoExportJob) {
        this.storage.studioDb.db
            .prepare(
                `INSERT INTO video_export_jobs (id, project_id, title, status, progress, stage, preset_id, payload_json, created_at, updated_at, completed_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    status = excluded.status,
                    progress = excluded.progress,
                    stage = excluded.stage,
                    payload_json = excluded.payload_json,
                    updated_at = excluded.updated_at,
                    completed_at = excluded.completed_at`,
            )
            .run(
                job.id,
                job.projectId ?? null,
                job.title,
                job.status,
                job.progress,
                job.stage,
                job.presetId ?? null,
                JSON.stringify(job),
                job.createdAt,
                job.updatedAt,
                job.completedAt ?? null,
            );
    }

    listPresets() {
        return Object.values(EXPORT_PRESETS);
    }

    listJobs(): VideoExportJob[] {
        return [...this.jobs.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    }

    getJob(jobId: string): VideoExportJob | null {
        return this.jobs.get(jobId) ?? null;
    }

    getExportFilePath(jobId: string): string | null {
        const job = this.jobs.get(jobId);
        if (!job || job.status !== "completed" || !job.outputFile) return null;
        return path.join(this.exportsDir, path.basename(job.outputFile));
    }

    cancelJob(jobId: string): VideoExportJob | null {
        const job = this.jobs.get(jobId);
        if (!job) return null;
        const controller = this.activeControllers.get(jobId);
        if (controller) {
            controller.abort();
            this.activeControllers.delete(jobId);
        }
        if (job.status === "queued" || job.status === "processing") {
            job.status = "cancelled";
            job.stage = "已手动取消";
            job.updatedAt = new Date().toISOString();
            this.persistJobToSqlite(job);
        }
        return job;
    }

    async deleteJob(jobId: string): Promise<boolean> {
        this.cancelJob(jobId);
        const job = this.jobs.get(jobId);
        if (!job) return false;
        this.jobs.delete(jobId);
        this.storage.studioDb.db.prepare("DELETE FROM video_export_jobs WHERE id = ?").run(jobId);
        if (job.outputFile) {
            await rm(path.join(this.exportsDir, path.basename(job.outputFile)), { force: true }).catch(() => undefined);
        }
        return true;
    }

    listUploads(): UploadedClipRecord[] {
        return [...this.uploads.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    }

    async saveUpload(filename: string, mimeType: string, source: Readable | Buffer): Promise<UploadedClipRecord> {
        const fileId = `clip_${randomUUID().slice(0, 10)}`;
        const cleanMime = mimeType.split(";")[0]?.trim().toLowerCase() || "video/mp4";
        const ext = MIME_TO_EXT[cleanMime] ?? (path.extname(filename).replace(/^\./, "").toLowerCase() || "mp4");
        const safeExt = /^[a-z0-9]{1,8}$/.test(ext) ? ext : "mp4";
        const dataPath = path.join(this.uploadsDir, `${fileId}.${safeExt}`);

        if (Buffer.isBuffer(source)) {
            await writeFile(dataPath, source, { mode: 0o600 });
        } else {
            await pipeline(source, createWriteStream(dataPath, { mode: 0o600 }));
        }

        try {
            const probe = await probeMediaFile(dataPath);
            const record: UploadedClipRecord = {
                fileId,
                filename: path.basename(filename || `${fileId}.${safeExt}`),
                mimeType: cleanMime,
                sizeBytes: probe.sizeBytes,
                createdAt: new Date().toISOString(),
                probe,
            };
            await writeFile(path.join(this.uploadsDir, `${fileId}.meta.json`), JSON.stringify(record, null, 2), { mode: 0o600 });
            this.uploads.set(fileId, record);
            return record;
        } catch (error) {
            await rm(dataPath, { force: true });
            throw error;
        }
    }

    async deleteUpload(fileId: string): Promise<boolean> {
        if (!this.uploads.has(fileId)) return false;
        this.uploads.delete(fileId);
        const files = await readdir(this.uploadsDir).catch(() => []);
        for (const f of files) {
            if (f.startsWith(`${fileId}.`)) {
                await rm(path.join(this.uploadsDir, f), { force: true }).catch(() => undefined);
            }
        }
        return true;
    }

    async listWorkspaceAssets() {
        const [mediaRows, imageRows] = await Promise.all([
            this.storage.inspectEntries("media").catch(() => []),
            this.storage.inspectEntries("images").catch(() => []),
        ]);
        const studioAssets = this.studioAssets ? this.studioAssets.listAssets() : [];
        return {
            media: mediaRows.map((entry) => ({
                collection: "media" as const,
                key: entry.key,
                name: entry.name,
                bytes: entry.bytes,
                mimeType: entry.mimeType,
                url: `/api/assets/media/${encodeURIComponent(entry.key)}`,
            })),
            images: imageRows.map((entry) => ({
                collection: "images" as const,
                key: entry.key,
                name: entry.name,
                bytes: entry.bytes,
                mimeType: entry.mimeType,
                url: `/api/assets/images/${encodeURIComponent(entry.key)}`,
            })),
            studioAssets,
            uploads: this.listUploads(),
            presets: this.listPresets(),
        };
    }

    private async findUploadPath(fileId: string): Promise<{ filePath: string; mimeType: string }> {
        const record = this.uploads.get(fileId);
        if (!record) throw new Error(`UPLOAD_NOT_FOUND:${fileId}`);
        const files = await readdir(this.uploadsDir);
        const found = files.find((f) => f.startsWith(`${fileId}.`) && !f.endsWith(".meta.json"));
        if (!found) throw new Error(`UPLOAD_FILE_MISSING:${fileId}`);
        return { filePath: path.join(this.uploadsDir, found), mimeType: record.mimeType };
    }

    private async stageSourceToFile(source: ClipSource, workDir: string, prefix: string): Promise<{ filePath: string; mimeType: string }> {
        if (source.type === "upload") return this.findUploadPath(source.fileId);
        if (source.type === "studio_asset") {
            if (!this.studioAssets) throw new Error("STUDIO_ASSETS_UNAVAILABLE");
            const info = this.studioAssets.getAssetFilePath(source.assetId);
            if (!info) throw new Error(`STUDIO_ASSET_NOT_FOUND:${source.assetId}`);
            return { filePath: info.filePath, mimeType: info.mimeType };
        }
        if (source.type === "asset") {
            const asset = await this.storage.openAsset(source.collection, source.key);
            if (!asset) throw new Error(`ASSET_NOT_FOUND:${source.collection}/${source.key}`);
            const ext = MIME_TO_EXT[asset.mime] ?? "bin";
            const dest = path.join(workDir, `${prefix}.${ext}`);
            try {
                await pipeline(asset.handle.createReadStream({ start: 0 }), createWriteStream(dest, { mode: 0o600 }));
                return { filePath: dest, mimeType: asset.mime };
            } finally {
                await asset.handle.close();
            }
        }
        const response = await fetch(source.url, { signal: AbortSignal.timeout(60_000) });
        if (!response.ok || !response.body) throw new Error(`URL_FETCH_FAILED:${response.status}`);
        const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "video/mp4";
        const ext = MIME_TO_EXT[mime] ?? "mp4";
        const dest = path.join(workDir, `${prefix}.${ext}`);
        await pipeline(Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream), createWriteStream(dest, { mode: 0o600 }));
        return { filePath: dest, mimeType: mime };
    }

    async probeSource(source: ClipSource): Promise<MediaProbeInfo> {
        const workDir = path.join(this.tmpDir, `probe_${randomUUID().slice(0, 8)}`);
        await mkdir(workDir, { recursive: true, mode: 0o700 });
        try {
            const staged = await this.stageSourceToFile(source, workDir, "input");
            return await probeMediaFile(staged.filePath);
        } finally {
            await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    async submitExport(rawInput: unknown): Promise<VideoExportJob> {
        const parsed = videoExportRequestSchema.parse(rawInput);
        const presetMeta = parsed.presetId ? EXPORT_PRESETS[parsed.presetId] : undefined;
        const width = parsed.width ?? presetMeta?.width ?? 1280;
        const height = parsed.height ?? presetMeta?.height ?? 720;
        const fps = parsed.fps ?? presetMeta?.fps ?? 30;
        const tierCrf = parsed.qualityTier === "draft" ? 28 : parsed.qualityTier === "high" ? 18 : 22;
        const crf = parsed.crf ?? presetMeta?.crf ?? tierCrf;
        const preset = parsed.preset ?? presetMeta?.preset ?? (parsed.qualityTier === "draft" ? "ultrafast" : "fast");

        const resolvedRequest = { ...parsed, width, height, fps, crf, preset };
        const jobId = `exp_${randomUUID().slice(0, 10)}`;
        const now = new Date().toISOString();
        const job: VideoExportJob = {
            id: jobId,
            projectId: parsed.projectId,
            title: parsed.title,
            status: "queued",
            progress: 0,
            stage: "等待处理",
            presetId: parsed.presetId,
            clipsCount: parsed.clips.length,
            width,
            height,
            fps,
            format: parsed.format,
            transition: parsed.transition,
            subtitleCount: parsed.subtitles.length,
            createdAt: now,
            updatedAt: now,
        };
        this.jobs.set(jobId, job);
        this.persistJobToSqlite(job);

        const controller = new AbortController();
        this.activeControllers.set(jobId, controller);
        const runner = this.executeExportJob(job, resolvedRequest, controller.signal).finally(() => {
            this.activeControllers.delete(jobId);
        });

        if (parsed.sync) {
            return await runner;
        }
        return job;
    }

    private async executeExportJob(
        job: VideoExportJob,
        request: VideoExportRequest & { width: number; height: number; fps: number; crf: number; preset: "ultrafast" | "veryfast" | "fast" | "medium" },
        signal: AbortSignal,
    ): Promise<VideoExportJob> {
        const workDir = path.join(this.tmpDir, job.id);
        await mkdir(workDir, { recursive: true, mode: 0o700 });

        const update = (patch: Partial<VideoExportJob>) => {
            Object.assign(job, patch, { updatedAt: new Date().toISOString() });
            this.persistJobToSqlite(job);
        };

        try {
            update({ status: "processing", stage: "标准化视频与图片片段", progress: 5 });
            const normalizedClips: Array<{ filePath: string; duration: number }> = [];

            const scaleFilter =
                request.fitMode === "cover"
                    ? `scale=${request.width}:${request.height}:force_original_aspect_ratio=increase,crop=${request.width}:${request.height},setsar=1,fps=${request.fps},format=yuv420p`
                    : `scale=${request.width}:${request.height}:force_original_aspect_ratio=decrease,pad=${request.width}:${request.height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${request.fps},format=yuv420p`;

            for (let i = 0; i < request.clips.length; i += 1) {
                if (signal.aborted) throw new Error("JOB_CANCELLED");
                const clip = request.clips[i];
                const staged = await this.stageSourceToFile(clip.source, workDir, `src_${i}`);
                const probe = await probeMediaFile(staged.filePath);
                const isStillImage =
                    staged.mimeType.startsWith("image/") ||
                    (probe.hasVideo && !probe.hasAudio && (probe.duration === 0 || probe.formatName?.includes("image") || probe.formatName?.includes("png") || probe.formatName?.includes("jpeg")));

                const normPath = path.join(workDir, `norm_${i}.mp4`);
                const ffArgs: string[] = ["-y"];

                if (isStillImage) {
                    const imgDuration = clip.duration ?? 3;
                    ffArgs.push(
                        "-loop", "1", "-t", String(imgDuration), "-i", staged.filePath,
                        "-f", "lavfi", "-t", String(imgDuration), "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
                        "-vf", scaleFilter,
                        "-c:v", "libx264", "-preset", request.preset, "-crf", String(request.crf), "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-shortest", normPath,
                    );
                } else {
                    const trimStart = clip.trimStart ?? 0;
                    const effectiveDuration =
                        clip.trimEnd !== undefined && clip.trimEnd > trimStart
                            ? clip.trimEnd - trimStart
                            : clip.duration !== undefined
                              ? clip.duration
                              : Math.max(0.2, probe.duration - trimStart);

                    if (trimStart > 0) ffArgs.push("-ss", String(trimStart));
                    ffArgs.push("-i", staged.filePath);
                    if (effectiveDuration > 0 && (clip.trimEnd !== undefined || clip.duration !== undefined)) {
                        ffArgs.push("-t", String(effectiveDuration));
                    }

                    if (probe.hasAudio && !clip.mute) {
                        const volFilter = clip.volume !== 1 ? `,volume=${clip.volume}` : "";
                        ffArgs.push(
                            "-vf", scaleFilter,
                            "-af", `aresample=48000:async=1,aformat=sample_fmts=fltp:channel_layouts=stereo${volFilter}`,
                            "-c:v", "libx264", "-preset", request.preset, "-crf", String(request.crf), "-pix_fmt", "yuv420p",
                            "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", normPath,
                        );
                    } else {
                        ffArgs.push(
                            "-f", "lavfi", "-t", String(Math.max(effectiveDuration, 0.5)), "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
                            "-map", "0:v:0", "-map", "1:a:0", "-vf", scaleFilter,
                            "-c:v", "libx264", "-preset", request.preset, "-crf", String(request.crf), "-pix_fmt", "yuv420p",
                            "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-shortest", normPath,
                        );
                    }
                }

                await runCommand("ffmpeg", ffArgs, { signal });
                const normProbe = await probeMediaFile(normPath);
                normalizedClips.push({ filePath: normPath, duration: Math.max(0.2, normProbe.duration) });
                update({
                    progress: Math.round(10 + ((i + 1) / request.clips.length) * 40),
                    stage: `已完成片段标准化 (${i + 1}/${request.clips.length})`,
                });
            }

            // 准备可选 ASS 字幕和文字水印滤镜
            const postVideoFilters: string[] = [];
            if (request.subtitles.length > 0 && request.subtitleMode === "burn_ass") {
                const assPath = path.join(workDir, "subtitles.ass");
                await writeFile(assPath, buildAssSubtitleDocument(request.subtitles, request.width, request.height), "utf8");
                postVideoFilters.push(`ass='${escapeFfmpegFilterPath(assPath)}'`);
            }
            if (request.watermarkText?.trim()) {
                const safeText = request.watermarkText.trim().replace(/[':\\]/g, "");
                postVideoFilters.push(`drawtext=text='${safeText}':fontcolor=white@0.55:fontsize=20:x=w-tw-24:y=24`);
            }

            update({ stage: "拼接时间线与转场/字幕渲染", progress: 55 });
            const outputExt = request.format === "webm" ? "webm" : "mp4";
            const outputFilename = `${job.id}.${outputExt}`;
            const outputPath = path.join(this.exportsDir, outputFilename);
            const stitchedPath = request.bgm ? path.join(workDir, `stitched.${outputExt}`) : outputPath;

            const totalExpectedDuration = normalizedClips.reduce((sum, c) => sum + c.duration, 0);
            const videoCodecArgs =
                request.format === "webm"
                    ? ["-c:v", "libvpx-vp9", "-crf", String(request.crf), "-b:v", "0", "-c:a", "libopus", "-b:a", "128k"]
                    : ["-c:v", "libx264", "-preset", request.preset, "-crf", String(request.crf), "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"];

            const postVfChain = postVideoFilters.length > 0 ? `,${postVideoFilters.join(",")}` : "";

            if (normalizedClips.length === 1) {
                const vfArgs = postVideoFilters.length > 0 ? ["-vf", postVideoFilters.join(",")] : [];
                await runCommand("ffmpeg", ["-y", "-i", normalizedClips[0].filePath, ...vfArgs, ...videoCodecArgs, stitchedPath], { signal });
            } else if (request.transition === "fade") {
                const inputs: string[] = [];
                for (const c of normalizedClips) inputs.push("-i", c.filePath);

                const vFilters: string[] = [];
                const aFilters: string[] = [];
                let currentV = "[0:v]";
                let currentA = "[0:a]";
                let timelineDuration = normalizedClips[0].duration;

                for (let i = 1; i < normalizedClips.length; i += 1) {
                    const nextClip = normalizedClips[i];
                    const td = Math.min(request.transitionDuration, timelineDuration * 0.4, nextClip.duration * 0.4);
                    const safeTd = Math.max(0.1, Math.round(td * 1000) / 1000);
                    const offset = Math.max(0, Math.round((timelineDuration - safeTd) * 1000) / 1000);
                    const outV = i === normalizedClips.length - 1 ? "[vpre]" : `[vx${i}]`;
                    const outA = i === normalizedClips.length - 1 ? "[aout]" : `[ax${i}]`;
                    vFilters.push(`${currentV}[${i}:v]xfade=transition=fade:duration=${safeTd}:offset=${offset}${outV}`);
                    aFilters.push(`${currentA}[${i}:a]acrossfade=d=${safeTd}${outA}`);
                    currentV = outV;
                    currentA = outA;
                    timelineDuration = timelineDuration + nextClip.duration - safeTd;
                }
                vFilters.push(`[vpre]null${postVfChain}[vout]`);

                const filterComplex = `${vFilters.join(";")};${aFilters.join(";")}`;
                await runCommand(
                    "ffmpeg",
                    ["-y", ...inputs, "-filter_complex", filterComplex, "-map", "[vout]", "-map", "[aout]", ...videoCodecArgs, stitchedPath],
                    {
                        signal,
                        onStderrLine: (line) => {
                            const sec = parseFfmpegTimeSeconds(line);
                            if (sec !== null && timelineDuration > 0) {
                                const pct = Math.min(88, 55 + Math.round((sec / timelineDuration) * 32));
                                update({ progress: pct });
                            }
                        },
                    },
                );
            } else {
                const inputs: string[] = [];
                const concatInputs: string[] = [];
                for (let i = 0; i < normalizedClips.length; i += 1) {
                    inputs.push("-i", normalizedClips[i].filePath);
                    concatInputs.push(`[${i}:v][${i}:a]`);
                }
                const filterComplex = `${concatInputs.join("")}concat=n=${normalizedClips.length}:v=1:a=1[vpre][aout];[vpre]null${postVfChain}[vout]`;
                await runCommand(
                    "ffmpeg",
                    ["-y", ...inputs, "-filter_complex", filterComplex, "-map", "[vout]", "-map", "[aout]", ...videoCodecArgs, stitchedPath],
                    {
                        signal,
                        onStderrLine: (line) => {
                            const sec = parseFfmpegTimeSeconds(line);
                            if (sec !== null && totalExpectedDuration > 0) {
                                const pct = Math.min(88, 55 + Math.round((sec / totalExpectedDuration) * 32));
                                update({ progress: pct });
                            }
                        },
                    },
                );
            }

            if (request.bgm) {
                update({ stage: "混入背景音乐/混音轨", progress: 90 });
                const bgmStaged = await this.stageSourceToFile(request.bgm.source, workDir, "bgm");
                const bgmArgs: string[] = ["-y", "-i", stitchedPath];
                if (request.bgm.loop) bgmArgs.push("-stream_loop", "-1");
                bgmArgs.push(
                    "-i", bgmStaged.filePath,
                    "-filter_complex", `[0:a]volume=1.0[a0];[1:a]aresample=48000,volume=${request.bgm.volume}[a1];[a0][a1]amix=inputs=2:duration=first:dropout_transition=2[amix]`,
                    "-map", "0:v:0", "-map", "[amix]", "-c:v", "copy",
                    ...(request.format === "webm" ? ["-c:a", "libopus", "-b:a", "128k"] : ["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]),
                    "-shortest", outputPath,
                );
                await runCommand("ffmpeg", bgmArgs, { signal });
            }

            const finalProbe = await probeMediaFile(outputPath);

            let workspaceAssetKey: string | undefined;
            let studioAssetId: string | undefined;
            if (request.saveToWorkspace) {
                update({ stage: "成片写回本地资产库与画布", progress: 95 });
                workspaceAssetKey = `video-export:${job.id}`;
                const mime = request.format === "webm" ? "video/webm" : "video/mp4";
                await this.storage.saveAsset("media", workspaceAssetKey, createReadStream(outputPath), mime, "video-studio");
                if (this.studioAssets) {
                    const saved = await this.studioAssets.saveAssetFromFile(outputPath, mime, {
                        category: "final_video",
                        name: request.title,
                        tags: ["成片导出", `${request.width}x${request.height}`, ...(request.subtitles.length > 0 ? ["含ASS字幕"] : [])],
                        licenseStatus: "self_owned",
                        sourceNote: `合片台导出任务 ${job.id}`,
                        metadata: { exportJobId: job.id, probe: finalProbe },
                    });
                    studioAssetId = saved.id;
                }
            }

            update({
                status: "completed",
                progress: 100,
                stage: "导出完成",
                completedAt: new Date().toISOString(),
                outputFile: outputFilename,
                outputUrl: `/api/video/exports/${job.id}/file`,
                workspaceAssetKey,
                studioAssetId,
                probe: finalProbe,
            });
            return job;
        } catch (error) {
            const isCancelled = signal.aborted || (error instanceof Error && error.message === "JOB_CANCELLED");
            update({
                status: isCancelled ? "cancelled" : "failed",
                stage: isCancelled ? "已手动取消" : "导出失败",
                error: isCancelled ? "任务已由用户取消" : error instanceof Error ? error.message : String(error),
            });
            return job;
        } finally {
            await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
        }
    }
}
