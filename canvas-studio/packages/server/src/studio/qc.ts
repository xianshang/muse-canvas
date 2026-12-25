import { randomUUID } from "node:crypto";
import type { FsStorage } from "../storage/fs-storage.js";
import { runVideoQcFile, type VideoQcIssue, type VideoQcMetrics, type VideoQcOptions } from "../video/video-qc.js";
import type { StudioAssetService } from "./assets.js";
import type { StoryboardService } from "./storyboard.js";

export type ShotQcGenerationKind = "generate" | "regenerate" | "feedback_reroll" | "manual_qc" | "chain";

export interface ShotQcRecord {
    id: string;
    projectId: string;
    shotId: string;
    attemptNo: number;
    generationKind: ShotQcGenerationKind;
    videoAssetId: string | null;
    taskId: string | null;
    promptUsed: string;
    feedback: string;
    metrics: VideoQcMetrics | Record<string, unknown>;
    issues: VideoQcIssue[];
    passed: boolean;
    durationSec: number;
    createdAt: string;
}

export class ShotQcError extends Error {
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = "ShotQcError";
    }
}

export class ShotQcService {
    constructor(
        private readonly storage: FsStorage,
        private readonly assets: StudioAssetService,
        private readonly storyboard: StoryboardService,
    ) {}

    private rowToRecord(row: Record<string, unknown>): ShotQcRecord {
        let metrics: Record<string, unknown> = {};
        let issues: VideoQcIssue[] = [];
        try {
            metrics = JSON.parse(String(row.metrics_json || "{}"));
        } catch {
            metrics = {};
        }
        try {
            const parsed = JSON.parse(String(row.issues_json || "[]"));
            if (Array.isArray(parsed)) issues = parsed as VideoQcIssue[];
        } catch {
            issues = [];
        }
        return {
            id: String(row.id),
            projectId: String(row.project_id),
            shotId: String(row.shot_id),
            attemptNo: Number(row.attempt_no ?? 1),
            generationKind: String(row.generation_kind || "generate") as ShotQcGenerationKind,
            videoAssetId: row.video_asset_id ? String(row.video_asset_id) : null,
            taskId: row.task_id ? String(row.task_id) : null,
            promptUsed: String(row.prompt_used || ""),
            feedback: String(row.feedback || ""),
            metrics,
            issues,
            passed: Boolean(Number(row.passed ?? 0)),
            durationSec: Number(row.duration_sec ?? 0),
            createdAt: String(row.created_at),
        };
    }

    listRecords(shotId: string, limit = 30): ShotQcRecord[] {
        const rows = this.storage.studioDb.db
            .prepare("SELECT * FROM shot_qc_records WHERE shot_id = ? ORDER BY attempt_no DESC, created_at DESC LIMIT ?")
            .all(shotId, limit) as Array<Record<string, unknown>>;
        return rows.map((r) => this.rowToRecord(r));
    }

    listProjectRecords(projectId: string, limit = 300): ShotQcRecord[] {
        const rows = this.storage.studioDb.db
            .prepare("SELECT * FROM shot_qc_records WHERE project_id = ? ORDER BY attempt_no DESC, created_at DESC LIMIT ?")
            .all(projectId, limit) as Array<Record<string, unknown>>;
        return rows.map((r) => this.rowToRecord(r));
    }

    getLatest(shotId: string): ShotQcRecord | null {
        const row = this.storage.studioDb.db
            .prepare("SELECT * FROM shot_qc_records WHERE shot_id = ? ORDER BY attempt_no DESC, created_at DESC LIMIT 1")
            .get(shotId) as Record<string, unknown> | undefined;
        return row ? this.rowToRecord(row) : null;
    }

    /** 统计最近一次常规生成之后已经执行过多少次「带反馈重抽」，用于限制自动重试上限（默认 1） */
    countFeedbackRerollsSinceLastBase(shotId: string): number {
        const rows = this.storage.studioDb.db
            .prepare("SELECT generation_kind FROM shot_qc_records WHERE shot_id = ? ORDER BY attempt_no ASC, created_at ASC")
            .all(shotId) as Array<{ generation_kind?: string }>;
        let lastBaseIndex = -1;
        rows.forEach((r, idx) => {
            const kind = String(r.generation_kind || "");
            if (kind === "generate" || kind === "regenerate" || kind === "chain") lastBaseIndex = idx;
        });
        return rows.slice(lastBaseIndex + 1).filter((r) => String(r.generation_kind || "") === "feedback_reroll").length;
    }

    /** 对当前镜头成片执行一次纯本地 ffmpeg 质检并写入 SQLite 尝试/质检记录 */
    async analyzeShot(params: {
        projectId: string;
        shotId: string;
        videoAssetId?: string | null;
        generationKind?: ShotQcGenerationKind;
        taskId?: string | null;
        promptUsed?: string;
        feedback?: string;
        options?: VideoQcOptions;
    }): Promise<ShotQcRecord> {
        const shot = this.storyboard.getShot(params.shotId);
        if (!shot || shot.projectId !== params.projectId) throw new Error("SHOT_NOT_FOUND");
        const videoAssetId = params.videoAssetId || shot.videoAssetId;
        if (!videoAssetId) {
            throw new ShotQcError("VIDEO_NOT_READY", "该分镜还没有视频成片，请先生成或重抽视频后再质检。");
        }
        const asset = this.assets.getAsset(videoAssetId);
        const file = this.assets.getAssetFilePath(videoAssetId);
        if (!asset || !file) {
            throw new ShotQcError("VIDEO_ASSET_MISSING", "视频成片资产文件缺失，无法执行质检。");
        }
        let result;
        try {
            result = await runVideoQcFile(file.filePath, {
                targetDurationSec: shot.durationSec,
                ...(params.options ?? {}),
            });
        } catch (error) {
            throw new ShotQcError("QC_FAILED", `本地 ffmpeg 质检失败：${error instanceof Error ? error.message : String(error)}`);
        }
        const maxRow = this.storage.studioDb.db
            .prepare("SELECT MAX(attempt_no) AS m FROM shot_qc_records WHERE shot_id = ?")
            .get(shot.id) as { m: number | null };
        const attemptNo = Number(maxRow?.m ?? 0) + 1;
        const id = `qc_${randomUUID().slice(0, 10)}`;
        const now = new Date().toISOString();
        this.storage.studioDb.db
            .prepare(
                `INSERT INTO shot_qc_records (
                    id, project_id, shot_id, attempt_no, generation_kind, video_asset_id, task_id,
                    prompt_used, feedback, metrics_json, issues_json, passed, duration_sec, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                id,
                params.projectId,
                shot.id,
                attemptNo,
                params.generationKind ?? "manual_qc",
                videoAssetId,
                params.taskId ?? null,
                params.promptUsed ?? shot.prompt,
                params.feedback ?? "",
                JSON.stringify(result.metrics),
                JSON.stringify(result.issues),
                result.passed ? 1 : 0,
                Number(result.metrics.durationSec ?? 0),
                now,
            );
        return this.getLatest(shot.id)!;
    }
}
