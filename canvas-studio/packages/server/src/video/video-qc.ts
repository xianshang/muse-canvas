import { probeMediaFile, runCommand } from "./ffmpeg.js";

export type VideoQcIssueCode = "duration" | "black" | "underexposed" | "overexposed" | "blur" | "freeze" | "invalid";

export interface VideoQcIssue {
    code: VideoQcIssueCode;
    label: string;
    detail: string;
    startSec?: number;
    endSec?: number;
}

export interface VideoQcSegment {
    startSec: number;
    endSec: number;
    durationSec: number;
}

export interface VideoQcMetrics {
    engine: "ffmpeg-local";
    durationSec: number;
    targetDurationSec: number;
    durationToleranceSec: number;
    width: number;
    height: number;
    fps: number;
    hasAudio: boolean;
    videoCodec: string | null;
    luma: {
        avg: number | null;
        min: number | null;
        max: number | null;
        frames: number;
    };
    blur: {
        mean: number | null;
        max: number | null;
        frames: number;
    };
    blackSegments: VideoQcSegment[];
    freezeSegments: VideoQcSegment[];
}

export interface VideoQcOptions {
    targetDurationSec?: number;
    durationToleranceSec?: number;
    blackMinDurationSec?: number;
    freezeMinDurationSec?: number;
    darkLumaThreshold?: number;
    brightLumaThreshold?: number;
    blurThreshold?: number;
}

export interface VideoQcResult {
    passed: boolean;
    metrics: VideoQcMetrics;
    issues: VideoQcIssue[];
    checkedAt: string;
}

export const DEFAULT_QC_THRESHOLDS = {
    /** 目标时长允许偏差：max(0.5s, 目标时长 × 20%) */
    durationToleranceRatio: 0.2,
    durationToleranceMinSec: 0.5,
    blackMinDurationSec: 0.2,
    blackPixelThreshold: 0.1,
    freezeMinDurationSec: 0.5,
    darkLumaThreshold: 38,
    brightLumaThreshold: 210,
    /** ffmpeg blurdetect 平均模糊度（越大越糊；清晰画面通常 < 10，重度模糊 > 25） */
    blurThreshold: 25,
};

function round2(n: number): number {
    return Math.round(n * 100) / 100;
}

/** 解析 blackdetect 日志：black_start:0 black_end:1.95833 black_duration:1.95833 */
export function parseBlackdetect(stderr: string): VideoQcSegment[] {
    const out: VideoQcSegment[] = [];
    const re = /black_start:([0-9.]+)\s+black_end:([0-9.]+)\s+black_duration:([0-9.]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(stderr))) {
        const startSec = round2(Number(m[1]));
        const endSec = round2(Number(m[2]));
        const durationSec = round2(Number(m[3]));
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue;
        if (out.some((s) => Math.abs(s.startSec - startSec) < 0.01 && Math.abs(s.endSec - endSec) < 0.01)) continue;
        out.push({ startSec, endSec, durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : round2(endSec - startSec) });
    }
    return out;
}

/**
 * 解析 freezedetect 日志：
 * - 运动恢复时会输出 freeze_start / freeze_end / freeze_duration
 * - 整段静止到文件结尾时 ffmpeg 只输出 freeze_start，需用视频总时长补全结束时间
 */
export function parseFreezedetect(stderr: string, totalDurationSec = 0): VideoQcSegment[] {
    const out: VideoQcSegment[] = [];
    const re = /freeze_(start|end|duration):\s*([0-9.]+)/g;
    let currentStart: number | null = null;
    let m: RegExpExecArray | null;
    const pushSegment = (start: number, end: number) => {
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
        const s = round2(start);
        const e = round2(end);
        if (out.some((seg) => Math.abs(seg.startSec - s) < 0.01 && Math.abs(seg.endSec - e) < 0.01)) return;
        out.push({ startSec: s, endSec: e, durationSec: round2(e - s) });
    };
    while ((m = re.exec(stderr))) {
        const kind = m[1];
        const value = Number(m[2]);
        if (!Number.isFinite(value)) continue;
        if (kind === "start") {
            if (currentStart !== null && totalDurationSec > currentStart) pushSegment(currentStart, totalDurationSec);
            currentStart = value;
        } else if (kind === "end" || kind === "duration") {
            if (currentStart === null) continue;
            if (kind === "end") {
                pushSegment(currentStart, value);
                currentStart = null;
            } else if (value > 0) {
                pushSegment(currentStart, currentStart + value);
                currentStart = null;
            }
        }
    }
    if (currentStart !== null && totalDurationSec > currentStart) {
        pushSegment(currentStart, totalDurationSec);
    }
    return out;
}

/** 解析 signalstats + metadata=print 输出的逐帧亮度统计 */
export function parseSignalstats(stdout: string): { avg: number | null; min: number | null; max: number | null; frames: number } {
    const yavg: number[] = [];
    const ymin: number[] = [];
    const ymax: number[] = [];
    for (const line of stdout.split(/\r?\n/)) {
        const m = /lavfi\.signalstats\.(YAVG|YMIN|YMAX)=([0-9.]+)/.exec(line);
        if (!m) continue;
        const v = Number(m[2]);
        if (!Number.isFinite(v)) continue;
        if (m[1] === "YAVG") yavg.push(v);
        else if (m[1] === "YMIN") ymin.push(v);
        else ymax.push(v);
    }
    const mean = (arr: number[]) => (arr.length === 0 ? null : round2(arr.reduce((a, b) => a + b, 0) / arr.length));
    return {
        avg: mean(yavg),
        min: ymin.length ? Math.min(...ymin) : null,
        max: ymax.length ? Math.max(...ymax) : null,
        frames: yavg.length,
    };
}

/** 解析 blurdetect 的 lavfi.blur 逐帧输出（纯色画面输出 nan，自动忽略） */
export function parseBlurdetect(stdout: string): { mean: number | null; max: number | null; frames: number } {
    const values: number[] = [];
    for (const line of stdout.split(/\r?\n/)) {
        const m = /lavfi\.blur=([^\s]+)/.exec(line);
        if (!m) continue;
        const v = Number(m[1]);
        if (Number.isFinite(v)) values.push(v);
    }
    if (values.length === 0) return { mean: null, max: null, frames: 0 };
    return {
        mean: round2(values.reduce((a, b) => a + b, 0) / values.length),
        max: round2(Math.max(...values)),
        frames: values.length,
    };
}

/**
 * 纯函数：根据本地 ffmpeg 采集到的原始指标判定是否通过，并生成中文问题列表。
 */
export function evaluateVideoQc(
    input: {
        durationSec: number;
        width: number;
        height: number;
        fps: number;
        hasAudio: boolean;
        videoCodec: string | null;
        luma: { avg: number | null; min: number | null; max: number | null; frames: number };
        blur: { mean: number | null; max: number | null; frames: number };
        blackSegments: VideoQcSegment[];
        freezeSegments: VideoQcSegment[];
    },
    options: VideoQcOptions = {},
): VideoQcResult {
    const targetDurationSec = options.targetDurationSec ?? input.durationSec;
    const durationToleranceSec =
        options.durationToleranceSec ??
        Math.max(
            DEFAULT_QC_THRESHOLDS.durationToleranceMinSec,
            round2(targetDurationSec * DEFAULT_QC_THRESHOLDS.durationToleranceRatio),
        );
    const darkThreshold = options.darkLumaThreshold ?? DEFAULT_QC_THRESHOLDS.darkLumaThreshold;
    const brightThreshold = options.brightLumaThreshold ?? DEFAULT_QC_THRESHOLDS.brightLumaThreshold;
    const blurThreshold = options.blurThreshold ?? DEFAULT_QC_THRESHOLDS.blurThreshold;
    const freezeMin = options.freezeMinDurationSec ?? DEFAULT_QC_THRESHOLDS.freezeMinDurationSec;
    const blackMin = options.blackMinDurationSec ?? DEFAULT_QC_THRESHOLDS.blackMinDurationSec;

    const issues: VideoQcIssue[] = [];
    if (!input.width || !input.height || input.durationSec <= 0) {
        issues.push({ code: "invalid", label: "视频无法解析", detail: "ffprobe 未读取到有效的视频流或时长。" });
    }
    if (input.durationSec > 0 && targetDurationSec > 0) {
        const diff = Math.abs(input.durationSec - targetDurationSec);
        if (diff > durationToleranceSec + 0.001) {
            issues.push({
                code: "duration",
                label: input.durationSec < targetDurationSec ? "时长不足" : "时长超出",
                detail: `实际 ${round2(input.durationSec)}s，目标 ${round2(targetDurationSec)}s（允许偏差 ±${durationToleranceSec}s）。`,
            });
        }
    }
    for (const seg of input.blackSegments) {
        if (seg.durationSec >= blackMin) {
            issues.push({
                code: "black",
                label: `黑场 ${seg.startSec.toFixed(1)}–${seg.endSec.toFixed(1)}s`,
                detail: `检测到 ${seg.durationSec.toFixed(2)}s 连续黑场（pix_th=${DEFAULT_QC_THRESHOLDS.blackPixelThreshold}）。`,
                startSec: seg.startSec,
                endSec: seg.endSec,
            });
        }
    }
    if (input.luma.avg !== null) {
        if (input.luma.avg < darkThreshold) {
            issues.push({
                code: "underexposed",
                label: "画面过暗/欠曝",
                detail: `平均亮度 YAVG=${input.luma.avg}（阈值 ≥ ${darkThreshold}）。`,
            });
        } else if (input.luma.avg > brightThreshold) {
            issues.push({
                code: "overexposed",
                label: "画面过曝",
                detail: `平均亮度 YAVG=${input.luma.avg}（阈值 ≤ ${brightThreshold}）。`,
            });
        }
    }
    if (input.blur.frames > 0 && input.blur.mean !== null && input.blur.mean > blurThreshold) {
        issues.push({
            code: "blur",
            label: "画面模糊",
            detail: `blurdetect 平均模糊度 ${input.blur.mean}（阈值 ≤ ${blurThreshold}）。`,
        });
    }
    for (const seg of input.freezeSegments) {
        if (seg.durationSec >= freezeMin) {
            issues.push({
                code: "freeze",
                label: `静帧 ${seg.startSec.toFixed(1)}–${seg.endSec.toFixed(1)}s`,
                detail: `检测到 ${seg.durationSec.toFixed(2)}s 画面静止（freezedetect n=-60dB d=${freezeMin}s）。`,
                startSec: seg.startSec,
                endSec: seg.endSec,
            });
        }
    }

    return {
        passed: issues.length === 0,
        issues,
        checkedAt: new Date().toISOString(),
        metrics: {
            engine: "ffmpeg-local",
            durationSec: round2(input.durationSec),
            targetDurationSec: round2(targetDurationSec),
            durationToleranceSec,
            width: input.width,
            height: input.height,
            fps: input.fps,
            hasAudio: input.hasAudio,
            videoCodec: input.videoCodec,
            luma: input.luma,
            blur: input.blur,
            blackSegments: input.blackSegments,
            freezeSegments: input.freezeSegments,
        },
    };
}

/**
 * 纯本地 ffmpeg/ffprobe 质检：时长、黑场、过曝/欠曝、模糊、静帧。
 * 不调用任何外部视觉 Provider，不做人脸相似度漂移检测。
 */
export async function runVideoQcFile(filePath: string, options: VideoQcOptions = {}): Promise<VideoQcResult> {
    const probe = await probeMediaFile(filePath);
    if (!probe.hasVideo) {
        return evaluateVideoQc(
            {
                durationSec: probe.duration,
                width: probe.width,
                height: probe.height,
                fps: probe.fps,
                hasAudio: probe.hasAudio,
                videoCodec: probe.videoCodec,
                luma: { avg: null, min: null, max: null, frames: 0 },
                blur: { mean: null, max: null, frames: 0 },
                blackSegments: [],
                freezeSegments: [],
            },
            options,
        );
    }
    const blackMin = options.blackMinDurationSec ?? DEFAULT_QC_THRESHOLDS.blackMinDurationSec;
    const freezeMin = options.freezeMinDurationSec ?? DEFAULT_QC_THRESHOLDS.freezeMinDurationSec;
    const filter = [
        `blackdetect=d=${blackMin}:pix_th=${DEFAULT_QC_THRESHOLDS.blackPixelThreshold}`,
        `freezedetect=n=-60dB:d=${freezeMin}`,
        "blurdetect=block_width=32:block_height=32",
        "signalstats",
        "metadata=print:file=-",
    ].join(",");
    const { stdout, stderr } = await runCommand("ffmpeg", [
        "-hide_banner",
        "-nostats",
        "-loglevel",
        "info",
        "-i",
        filePath,
        "-an",
        "-vf",
        filter,
        "-f",
        "null",
        "-",
    ]);
    const blackSegments = parseBlackdetect(stderr);
    const freezeSegments = parseFreezedetect(stderr, probe.duration);
    const luma = parseSignalstats(stdout);
    const blur = parseBlurdetect(stdout);
    return evaluateVideoQc(
        {
            durationSec: probe.duration,
            width: probe.width,
            height: probe.height,
            fps: probe.fps,
            hasAudio: probe.hasAudio,
            videoCodec: probe.videoCodec,
            luma,
            blur,
            blackSegments,
            freezeSegments,
        },
        options,
    );
}

/** 把质检问题拼成「带问题反馈重抽」的附加修正说明，拼在原提示词之后。 */
export function buildFeedbackRerollPrompt(
    basePrompt: string,
    issues: Array<Pick<VideoQcIssue, "label" | "detail"> | string>,
    extraFeedback?: string,
): string {
    const lines = issues
        .map((it) => (typeof it === "string" ? it : it.detail ? `${it.label}：${it.detail}` : it.label))
        .filter((s) => s.trim().length > 0);
    const base = basePrompt.trim();
    const extra = extraFeedback?.trim();
    if (lines.length === 0 && !extra) return base;
    const parts = [base, "【质检问题修正要求】上一次生成存在以下问题，请针对性修正后重新生成："];
    lines.forEach((line, idx) => parts.push(`${idx + 1}. ${line}`));
    if (extra) parts.push(`补充修正要求：${extra}`);
    parts.push("修正时保持人物身份与服装、场景陈设、参考图顺序不变，并确保时长、曝光、清晰度与运动连贯性达到要求。");
    return parts.join("\n");
}

export function summarizeQcIssues(issues: VideoQcIssue[]): string {
    if (issues.length === 0) return "全部指标通过";
    return issues.map((i) => i.label).join("；");
}
