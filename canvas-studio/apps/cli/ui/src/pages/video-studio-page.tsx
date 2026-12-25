import { useCallback, useEffect, useState } from "react";
import {
    ArrowDown,
    ArrowUp,
    CheckCircle2,
    Download,
    Film,
    Loader2,
    Music,
    Plus,
    RefreshCw,
    StopCircle,
    Subtitles,
    Trash2,
    Upload,
    Video,
} from "lucide-react";
import { CATEGORY_LABELS, formatBytes, studioFetch } from "../lib/studio-api";

interface MediaProbe {
    duration: number;
    width: number;
    height: number;
    fps: number;
    hasVideo: boolean;
    hasAudio: boolean;
    sizeBytes: number;
}

interface StudioAsset {
    id: string;
    category: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
    url: string;
}

interface UploadedClip {
    fileId: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    probe: MediaProbe;
}

interface VideoPreset {
    id: string;
    label: string;
    aspectRatio: string;
    width: number;
    height: number;
    fps: number;
}

interface TimelineClip {
    uid: string;
    label: string;
    source:
        | { type: "studio_asset"; assetId: string }
        | { type: "upload"; fileId: string };
    trimStart?: number;
    trimEnd?: number;
    duration?: number;
    mute: boolean;
    isImage: boolean;
}

interface SubtitleCue {
    uid: string;
    start: number;
    end: number;
    speaker: string;
    text: string;
}

interface ExportJob {
    id: string;
    title: string;
    status: "queued" | "processing" | "completed" | "failed" | "cancelled";
    progress: number;
    stage: string;
    clipsCount: number;
    width: number;
    height: number;
    fps: number;
    presetId?: string;
    qualityTier?: string;
    createdAt: string;
    outputUrl?: string;
    studioAssetId?: string;
    probe?: MediaProbe;
    error?: string;
}

export default function VideoStudioPage() {
    const [ffmpeg, setFfmpeg] = useState<{ available: boolean; ffmpegVersion: string | null } | null>(null);
    const [presets, setPresets] = useState<VideoPreset[]>([]);
    const [visualAssets, setVisualAssets] = useState<StudioAsset[]>([]);
    const [audioAssets, setAudioAssets] = useState<StudioAsset[]>([]);
    const [uploads, setUploads] = useState<UploadedClip[]>([]);
    const [jobs, setJobs] = useState<ExportJob[]>([]);
    const [timeline, setTimeline] = useState<TimelineClip[]>([]);

    const [title, setTitle] = useState("Muse 竖屏短剧成片");
    const [presetId, setPresetId] = useState("portrait_9_16_hd");
    const [qualityTier, setQualityTier] = useState<"draft" | "standard" | "high">("standard");
    const [transition, setTransition] = useState<"none" | "fade">("fade");
    const [transitionDuration, setTransitionDuration] = useState(0.5);
    const [subtitleMode, setSubtitleMode] = useState<"burn_ass" | "none">("burn_ass");
    const [subtitles, setSubtitles] = useState<SubtitleCue[]>([
        { uid: "sub_1", start: 0.2, end: 2.2, speaker: "苏晚", text: "雨夜霓虹里，时间码指向了明天。" },
    ]);
    const [watermarkText, setWatermarkText] = useState("");
    const [bgmAssetId, setBgmAssetId] = useState("");
    const [bgmVolume, setBgmVolume] = useState(0.4);
    const [saveToWorkspace, setSaveToWorkspace] = useState(true);
    const [uploading, setUploading] = useState(false);
    const [exporting, setExporting] = useState(false);
    const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);

    const refresh = useCallback(async () => {
        const [hRes, pRes, aRes, sRes, jRes] = await Promise.all([
            studioFetch<{ available: boolean; ffmpegVersion: string | null }>("/api/video/health"),
            studioFetch<{ presets: VideoPreset[] }>("/api/video/presets"),
            studioFetch<{ uploads: UploadedClip[] }>("/api/video/assets"),
            studioFetch<{ assets: StudioAsset[] }>("/api/studio/assets"),
            studioFetch<{ jobs: ExportJob[] }>("/api/video/jobs"),
        ]);
        if (hRes.ok && hRes.data) setFfmpeg(hRes.data);
        if (pRes.ok && pRes.data) setPresets(pRes.data.presets);
        if (aRes.ok && aRes.data) setUploads(aRes.data.uploads ?? []);
        if (sRes.ok && sRes.data) {
            setVisualAssets(
                sRes.data.assets.filter((a) => a.mimeType.startsWith("video/") || a.mimeType.startsWith("image/")),
            );
            setAudioAssets(sRes.data.assets.filter((a) => a.mimeType.startsWith("audio/")));
        }
        if (jRes.ok && jRes.data) setJobs(jRes.data.jobs ?? []);
    }, []);

    useEffect(() => {
        void refresh();
        const timer = window.setInterval(() => void refresh(), 3000);
        return () => window.clearInterval(timer);
    }, [refresh]);

    const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const files = event.target.files;
        if (!files || files.length === 0) return;
        setUploading(true);
        setNotice(null);
        try {
            for (const file of Array.from(files)) {
                const res = await fetch("/api/video/upload", {
                    method: "POST",
                    headers: {
                        "content-type": file.type || "video/mp4",
                        "x-file-name": encodeURIComponent(file.name),
                    },
                    body: file,
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data?.error?.message ?? `上传 ${file.name} 失败`);
                const clip = data.clip as UploadedClip;
                setTimeline((prev) => [
                    ...prev,
                    {
                        uid: `${clip.fileId}_${Date.now()}`,
                        label: clip.filename,
                        source: { type: "upload", fileId: clip.fileId },
                        duration: clip.mimeType.startsWith("image/") ? 3 : undefined,
                        mute: false,
                        isImage: clip.mimeType.startsWith("image/"),
                    },
                ]);
            }
            setNotice({ type: "ok", text: "本地素材已上传并自动加入合片时间线。" });
            await refresh();
        } catch (error) {
            setNotice({ type: "err", text: error instanceof Error ? error.message : "上传失败" });
        } finally {
            setUploading(false);
            event.target.value = "";
        }
    };

    const addStudioAsset = (asset: StudioAsset) => {
        const isImage = asset.mimeType.startsWith("image/");
        setTimeline((prev) => [
            ...prev,
            {
                uid: `${asset.id}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                label: asset.name,
                source: { type: "studio_asset", assetId: asset.id },
                duration: isImage ? 2.5 : undefined,
                mute: false,
                isImage,
            },
        ]);
    };

    const addUploadClip = (clip: UploadedClip) => {
        setTimeline((prev) => [
            ...prev,
            {
                uid: `${clip.fileId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                label: clip.filename,
                source: { type: "upload", fileId: clip.fileId },
                duration: clip.mimeType.startsWith("image/") ? 2.5 : undefined,
                mute: false,
                isImage: clip.mimeType.startsWith("image/"),
            },
        ]);
    };

    const moveClip = (idx: number, delta: -1 | 1) => {
        setTimeline((prev) => {
            const target = idx + delta;
            if (target < 0 || target >= prev.length) return prev;
            const next = [...prev];
            [next[idx], next[target]] = [next[target], next[idx]];
            return next;
        });
    };

    const addSubtitleCue = () => {
        const lastEnd = subtitles.length > 0 ? subtitles[subtitles.length - 1].end : 0;
        setSubtitles((prev) => [
            ...prev,
            { uid: `sub_${Date.now()}`, start: Number((lastEnd + 0.2).toFixed(1)), end: Number((lastEnd + 2.2).toFixed(1)), speaker: "", text: "新字幕内容" },
        ]);
    };

    const startExport = async () => {
        if (timeline.length === 0) {
            setNotice({ type: "err", text: "请先从左侧资产库或上传区加入至少 1 个视频/图片片段。" });
            return;
        }
        setExporting(true);
        setNotice(null);
        const body: Record<string, unknown> = {
            title: title.trim() || "Muse 成片导出",
            presetId,
            qualityTier,
            format: "mp4",
            transition,
            transitionDuration: Number(transitionDuration) || 0.5,
            subtitleMode,
            subtitles: subtitleMode === "burn_ass"
                ? subtitles
                      .filter((s) => s.text.trim())
                      .map((s) => ({
                          start: Number(s.start) || 0,
                          end: Math.max((Number(s.start) || 0) + 0.3, Number(s.end) || 2),
                          speaker: s.speaker.trim() || undefined,
                          text: s.text.trim(),
                      }))
                : [],
            watermarkText: watermarkText.trim() || undefined,
            bgm: bgmAssetId ? { source: { type: "studio_asset", assetId: bgmAssetId }, volume: bgmVolume, loop: true } : undefined,
            saveToWorkspace,
            clips: timeline.map((c) => ({
                source: c.source,
                label: c.label,
                trimStart: c.trimStart,
                trimEnd: c.trimEnd,
                duration: c.duration,
                mute: c.mute,
            })),
        };

        const res = await studioFetch<{ job: ExportJob }>("/api/video/export", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        setExporting(false);
        if (res.ok && res.data) {
            setNotice({ type: "ok", text: `合片任务 ${res.data.job.id} 已启动，完成后自动以「成片 (final_video)」写回本地资产库。` });
            await refresh();
        } else {
            setNotice({ type: "err", text: res.error || "导出任务提交失败" });
        }
    };

    const cancelJob = async (jobId: string) => {
        await studioFetch(`/api/video/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST" });
        await refresh();
    };

    const deleteJob = async (jobId: string) => {
        await studioFetch(`/api/video/jobs/${encodeURIComponent(jobId)}`, { method: "DELETE" });
        await refresh();
    };

    return (
        <div className="h-full overflow-y-auto bg-zinc-50/70 px-6 py-6 text-zinc-900">
            <div className="mx-auto max-w-6xl space-y-5">
                <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-200 bg-white p-5">
                    <div>
                        <div className="flex items-center gap-2">
                            <Film className="h-5 w-5 text-rose-600" />
                            <h1 className="text-lg font-semibold text-zinc-950">本地合片台 · FFmpeg 多预设成片 + 中文字幕烧录</h1>
                            <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700">
                                {ffmpeg?.available ? "FFmpeg + Noto Sans CJK 就绪" : "检测中"}
                            </span>
                        </div>
                        <p className="mt-1 text-xs text-zinc-600">
                            支持竖屏 9:16 / 横屏 16:9 / 方形 1:1 预设、转场 xfade、中文字幕 ASS 烧录、混音轨/BGM 叠加、实时取消与 final_video 自动写回资产库。
                        </p>
                    </div>
                    <div className="flex items-center gap-2">
                        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-zinc-950 px-3.5 py-2 text-xs font-medium text-white hover:bg-zinc-800">
                            {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                            上传本地片段
                            <input type="file" accept="video/*,image/*" multiple className="hidden" onChange={(e) => void handleFileUpload(e)} />
                        </label>
                        <button
                            onClick={() => void refresh()}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs font-medium hover:bg-zinc-50"
                        >
                            <RefreshCw className="h-3.5 w-3.5" />
                            刷新
                        </button>
                    </div>
                </header>

                {notice && (
                    <div
                        className={`rounded-xl border px-4 py-2.5 text-xs ${
                            notice.type === "ok"
                                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                                : "border-rose-200 bg-rose-50 text-rose-800"
                        }`}
                    >
                        {notice.text}
                    </div>
                )}

                <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                    {/* 左侧：Studio 资产库 + 本地上传 */}
                    <section className="space-y-4 rounded-2xl border border-zinc-200 bg-white p-4 lg:col-span-5">
                        <h2 className="text-sm font-semibold text-zinc-950">素材池（本地资产库 & 已上传）</h2>
                        <div className="space-y-2">
                            <div className="text-[11px] font-medium text-zinc-500">本地资产库视频/图片 ({visualAssets.length})</div>
                            <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
                                {visualAssets.length === 0 ? (
                                    <div className="rounded-lg border border-dashed border-zinc-200 p-4 text-center text-xs text-zinc-400">
                                        暂无视觉资产，先去「创作编排」生成分镜视频或上传本地文件。
                                    </div>
                                ) : (
                                    visualAssets.map((a) => (
                                        <div key={a.id} className="flex items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-2 text-xs">
                                            <div className="min-w-0">
                                                <div className="truncate font-medium text-zinc-900">{a.name}</div>
                                                <div className="text-[11px] text-zinc-500">
                                                    {CATEGORY_LABELS[a.category] || a.category} · {formatBytes(a.sizeBytes)}
                                                </div>
                                            </div>
                                            <button
                                                onClick={() => addStudioAsset(a)}
                                                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-white border border-zinc-200 px-2 py-1 text-[11px] font-medium text-zinc-800 hover:bg-zinc-100"
                                            >
                                                <Plus className="h-3 w-3" />
                                                加入
                                            </button>
                                        </div>
                                    ))
                                )}
                            </div>
                        </div>

                        {uploads.length > 0 && (
                            <div className="space-y-2 border-t border-zinc-100 pt-3">
                                <div className="text-[11px] font-medium text-zinc-500">临时上传片段 ({uploads.length})</div>
                                <div className="max-h-36 space-y-1.5 overflow-y-auto">
                                    {uploads.map((u) => (
                                        <div key={u.fileId} className="flex items-center justify-between gap-2 rounded-xl border border-zinc-200 px-3 py-2 text-xs">
                                            <div className="min-w-0">
                                                <div className="truncate font-medium">{u.filename}</div>
                                                <div className="text-[11px] text-zinc-500">
                                                    {u.probe.width}x{u.probe.height} · {u.probe.duration.toFixed(1)}s
                                                </div>
                                            </div>
                                            <button
                                                onClick={() => addUploadClip(u)}
                                                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-zinc-200 px-2 py-1 text-[11px]"
                                            >
                                                <Plus className="h-3 w-3" />
                                                加入
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}
                    </section>

                    {/* 右侧：时间线 + 字幕 + 预设导出 */}
                    <section className="space-y-4 rounded-2xl border border-zinc-200 bg-white p-4 lg:col-span-7">
                        <div className="flex items-center justify-between">
                            <h2 className="text-sm font-semibold text-zinc-950">拼接时间线 ({timeline.length} 片段)</h2>
                            {timeline.length > 0 && (
                                <button onClick={() => setTimeline([])} className="text-xs text-zinc-500 hover:text-rose-600">
                                    清空时间线
                                </button>
                            )}
                        </div>

                        {timeline.length === 0 ? (
                            <div className="rounded-xl border border-dashed border-zinc-200 py-8 text-center text-xs text-zinc-400">
                                点击左侧资产的「加入」开始排片，支持视频与图片混拼。
                            </div>
                        ) : (
                            <div className="space-y-2">
                                {timeline.map((c, idx) => (
                                    <div key={c.uid} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-zinc-50/70 p-2.5 text-xs">
                                        <div className="flex min-w-0 items-center gap-2">
                                            <span className="grid h-5 w-5 shrink-0 place-items-center rounded bg-rose-100 font-mono text-[11px] font-semibold text-rose-700">
                                                {idx + 1}
                                            </span>
                                            <span className="truncate font-medium text-zinc-900">{c.label}</span>
                                        </div>
                                        <div className="flex items-center gap-1.5">
                                            {c.isImage ? (
                                                <label className="inline-flex items-center gap-1 text-[11px] text-zinc-600">
                                                    时长
                                                    <input
                                                        type="number"
                                                        step="0.5"
                                                        min="0.5"
                                                        value={c.duration ?? 2.5}
                                                        onChange={(e) =>
                                                            setTimeline((prev) =>
                                                                prev.map((x) => (x.uid === c.uid ? { ...x, duration: Number(e.target.value) } : x)),
                                                            )
                                                        }
                                                        className="w-14 rounded border border-zinc-200 bg-white px-1.5 py-0.5 text-xs"
                                                    />
                                                    s
                                                </label>
                                            ) : (
                                                <label className="inline-flex items-center gap-1 text-[11px] text-zinc-600">
                                                    裁剪
                                                    <input
                                                        type="number"
                                                        step="0.5"
                                                        min="0"
                                                        placeholder="起"
                                                        value={c.trimStart ?? ""}
                                                        onChange={(e) =>
                                                            setTimeline((prev) =>
                                                                prev.map((x) =>
                                                                    x.uid === c.uid ? { ...x, trimStart: e.target.value ? Number(e.target.value) : undefined } : x,
                                                                ),
                                                            )
                                                        }
                                                        className="w-12 rounded border border-zinc-200 bg-white px-1 py-0.5 text-xs"
                                                    />
                                                    -
                                                    <input
                                                        type="number"
                                                        step="0.5"
                                                        min="0.2"
                                                        placeholder="止"
                                                        value={c.trimEnd ?? ""}
                                                        onChange={(e) =>
                                                            setTimeline((prev) =>
                                                                prev.map((x) =>
                                                                    x.uid === c.uid ? { ...x, trimEnd: e.target.value ? Number(e.target.value) : undefined } : x,
                                                                ),
                                                            )
                                                        }
                                                        className="w-12 rounded border border-zinc-200 bg-white px-1 py-0.5 text-xs"
                                                    />
                                                </label>
                                            )}
                                            <button onClick={() => moveClip(idx, -1)} className="rounded border border-zinc-200 bg-white p-1 hover:bg-zinc-100">
                                                <ArrowUp className="h-3 w-3" />
                                            </button>
                                            <button onClick={() => moveClip(idx, 1)} className="rounded border border-zinc-200 bg-white p-1 hover:bg-zinc-100">
                                                <ArrowDown className="h-3 w-3" />
                                            </button>
                                            <button
                                                onClick={() => setTimeline((prev) => prev.filter((x) => x.uid !== c.uid))}
                                                className="rounded border border-zinc-200 bg-white p-1 text-rose-600 hover:bg-rose-50"
                                            >
                                                <Trash2 className="h-3 w-3" />
                                            </button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}

                        {/* 导出预设与质量 */}
                        <div className="grid grid-cols-1 gap-3 border-t border-zinc-100 pt-3 sm:grid-cols-2">
                            <div>
                                <label className="mb-1 block text-[11px] font-medium text-zinc-600">成片标题</label>
                                <input value={title} onChange={(e) => setTitle(e.target.value)} className="w-full rounded-lg border border-zinc-200 px-3 py-1.5 text-xs" />
                            </div>
                            <div>
                                <label className="mb-1 block text-[11px] font-medium text-zinc-600">画幅与分辨率预设</label>
                                <select value={presetId} onChange={(e) => setPresetId(e.target.value)} className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs">
                                    {(presets.length > 0
                                        ? presets
                                        : [
                                              { id: "portrait_9_16_hd", label: "竖屏短剧 9:16 (720×1280 30fps)" },
                                              { id: "portrait_9_16_fhd", label: "竖屏高清 9:16 (1080×1920 30fps)" },
                                              { id: "landscape_16_9_hd", label: "横屏标准 16:9 (1280×720 30fps)" },
                                              { id: "landscape_16_9_fhd", label: "横屏高清 16:9 (1920×1080 30fps)" },
                                              { id: "square_1_1", label: "社媒方形 1:1 (1080×1080 30fps)" },
                                          ]
                                    ).map((p) => (
                                        <option key={p.id} value={p.id}>{p.label}</option>
                                    ))}
                                </select>
                            </div>
                            <div>
                                <label className="mb-1 block text-[11px] font-medium text-zinc-600">转场与质量档</label>
                                <div className="flex gap-1.5">
                                    <select
                                        value={transition}
                                        onChange={(e) => setTransition(e.target.value as "none" | "fade")}
                                        className="flex-1 rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-xs"
                                    >
                                        <option value="fade">淡入淡出 (xfade)</option>
                                        <option value="none">硬切直连</option>
                                    </select>
                                    {transition === "fade" && (
                                        <input
                                            type="number"
                                            step="0.1"
                                            min="0.1"
                                            max="2"
                                            value={transitionDuration}
                                            onChange={(e) => setTransitionDuration(Number(e.target.value))}
                                            className="w-16 rounded-lg border border-zinc-200 px-2 py-1.5 text-xs"
                                        />
                                    )}
                                    <select
                                        value={qualityTier}
                                        onChange={(e) => setQualityTier(e.target.value as "draft" | "standard" | "high")}
                                        className="rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-xs"
                                    >
                                        <option value="draft">草稿</option>
                                        <option value="standard">标准</option>
                                        <option value="high">高画质</option>
                                    </select>
                                </div>
                            </div>
                            <div>
                                <label className="mb-1 inline-flex items-center gap-1 text-[11px] font-medium text-zinc-600">
                                    <Music className="h-3 w-3 text-sky-600" />
                                    叠加混音轨 / BGM（来自音源频道）
                                </label>
                                <div className="flex gap-1.5">
                                    <select
                                        value={bgmAssetId}
                                        onChange={(e) => setBgmAssetId(e.target.value)}
                                        className="flex-1 rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-xs"
                                    >
                                        <option value="">不叠加额外音轨</option>
                                        {audioAssets.map((a) => (
                                            <option key={a.id} value={a.id}>{a.name}</option>
                                        ))}
                                    </select>
                                    {bgmAssetId && (
                                        <input
                                            type="number"
                                            step="0.1"
                                            min="0.1"
                                            max="1.5"
                                            value={bgmVolume}
                                            onChange={(e) => setBgmVolume(Number(e.target.value))}
                                            className="w-16 rounded-lg border border-zinc-200 px-2 py-1.5 text-xs"
                                            title="音轨音量"
                                        />
                                    )}
                                </div>
                            </div>
                        </div>

                        {/* ASS 中文字幕烧录编辑器 */}
                        <div className="space-y-2 rounded-xl border border-zinc-200 bg-zinc-50/70 p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-800">
                                    <Subtitles className="h-3.5 w-3.5 text-indigo-600" />
                                    <input
                                        type="checkbox"
                                        checked={subtitleMode === "burn_ass"}
                                        onChange={(e) => setSubtitleMode(e.target.checked ? "burn_ass" : "none")}
                                    />
                                    启用 ASS 中文字幕烧录（Noto Sans CJK SC）
                                </label>
                                {subtitleMode === "burn_ass" && (
                                    <button onClick={addSubtitleCue} className="rounded border border-zinc-200 bg-white px-2 py-0.5 text-[11px] hover:bg-zinc-100">
                                        + 添加字幕条
                                    </button>
                                )}
                            </div>
                            {subtitleMode === "burn_ass" && (
                                <div className="space-y-1.5">
                                    {subtitles.map((s) => (
                                        <div key={s.uid} className="grid grid-cols-12 gap-1.5 text-xs">
                                            <input
                                                type="number"
                                                step="0.1"
                                                value={s.start}
                                                onChange={(e) =>
                                                    setSubtitles((prev) => prev.map((x) => (x.uid === s.uid ? { ...x, start: Number(e.target.value) } : x)))
                                                }
                                                className="col-span-2 rounded border border-zinc-200 bg-white px-1.5 py-1"
                                                placeholder="起(s)"
                                            />
                                            <input
                                                type="number"
                                                step="0.1"
                                                value={s.end}
                                                onChange={(e) =>
                                                    setSubtitles((prev) => prev.map((x) => (x.uid === s.uid ? { ...x, end: Number(e.target.value) } : x)))
                                                }
                                                className="col-span-2 rounded border border-zinc-200 bg-white px-1.5 py-1"
                                                placeholder="止(s)"
                                            />
                                            <input
                                                value={s.speaker}
                                                onChange={(e) =>
                                                    setSubtitles((prev) => prev.map((x) => (x.uid === s.uid ? { ...x, speaker: e.target.value } : x)))
                                                }
                                                className="col-span-2 rounded border border-zinc-200 bg-white px-1.5 py-1"
                                                placeholder="角色"
                                            />
                                            <input
                                                value={s.text}
                                                onChange={(e) =>
                                                    setSubtitles((prev) => prev.map((x) => (x.uid === s.uid ? { ...x, text: e.target.value } : x)))
                                                }
                                                className="col-span-5 rounded border border-zinc-200 bg-white px-2 py-1"
                                                placeholder="字幕内容"
                                            />
                                            <button
                                                onClick={() => setSubtitles((prev) => prev.filter((x) => x.uid !== s.uid))}
                                                className="col-span-1 flex items-center justify-center rounded border border-zinc-200 bg-white text-rose-600"
                                            >
                                                <Trash2 className="h-3 w-3" />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                            <input
                                value={watermarkText}
                                onChange={(e) => setWatermarkText(e.target.value)}
                                placeholder="可选成片文字水印（留空不加水印）"
                                className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs"
                            />
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                            <label className="inline-flex items-center gap-1.5 text-xs text-zinc-700">
                                <input type="checkbox" checked={saveToWorkspace} onChange={(e) => setSaveToWorkspace(e.target.checked)} />
                                完成后自动写回资产库（final_video）
                            </label>
                            <button
                                disabled={exporting || timeline.length === 0}
                                onClick={() => void startExport()}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-5 py-2 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-50"
                            >
                                {exporting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Video className="h-3.5 w-3.5" />}
                                开始本地合片导出 MP4
                            </button>
                        </div>
                    </section>
                </div>

                {/* 导出任务队列 */}
                <section className="rounded-2xl border border-zinc-200 bg-white p-5">
                    <h2 className="text-sm font-semibold text-zinc-950">成片导出队列（SQLite 持久化）({jobs.length})</h2>
                    {jobs.length === 0 ? (
                        <div className="py-6 text-center text-xs text-zinc-400">暂无导出任务。</div>
                    ) : (
                        <div className="mt-3 space-y-3">
                            {jobs.map((job) => (
                                <div key={job.id} className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-4 text-xs">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div>
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span className="font-semibold text-zinc-950">{job.title}</span>
                                                <span className="rounded bg-zinc-200/70 px-1.5 py-0.5 font-mono text-[10px]">{job.id}</span>
                                                {job.status === "completed" ? (
                                                    <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                                                        <CheckCircle2 className="h-3.5 w-3.5" /> 已完成
                                                    </span>
                                                ) : job.status === "failed" || job.status === "cancelled" ? (
                                                    <span className="text-rose-600">{job.status === "cancelled" ? "已取消" : `失败：${job.error}`}</span>
                                                ) : (
                                                    <span className="inline-flex items-center gap-1 text-indigo-700">
                                                        <Loader2 className="h-3.5 w-3.5 animate-spin" /> {job.stage} ({job.progress}%)
                                                    </span>
                                                )}
                                                {job.studioAssetId && (
                                                    <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-medium text-emerald-800">
                                                        已写回资产库 ({job.studioAssetId})
                                                    </span>
                                                )}
                                            </div>
                                            <div className="mt-1 text-[11px] text-zinc-500">
                                                {job.clipsCount} 片段 · {job.width}×{job.height} · {job.fps}fps
                                                {job.probe ? ` · 时长 ${job.probe.duration.toFixed(2)}s · ${formatBytes(job.probe.sizeBytes)}` : ""}
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-1.5">
                                            {(job.status === "queued" || job.status === "processing") && (
                                                <button
                                                    onClick={() => void cancelJob(job.id)}
                                                    className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] text-amber-800"
                                                >
                                                    <StopCircle className="h-3 w-3" /> 取消
                                                </button>
                                            )}
                                            {job.status === "completed" && job.outputUrl && (
                                                <a
                                                    href={`${job.outputUrl}?download=1`}
                                                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-medium text-zinc-800 hover:bg-zinc-100"
                                                >
                                                    <Download className="h-3 w-3" /> 下载 MP4
                                                </a>
                                            )}
                                            <button onClick={() => void deleteJob(job.id)} className="rounded-lg border border-zinc-200 bg-white p-1 text-zinc-500 hover:text-rose-600">
                                                <Trash2 className="h-3.5 w-3.5" />
                                            </button>
                                        </div>
                                    </div>
                                    {job.status === "completed" && job.outputUrl && (
                                        <video src={job.outputUrl} controls className="mt-3 max-h-72 w-full rounded-xl bg-black" />
                                    )}
                                </div>
                            ))}
                        </div>
                    )}
                </section>
            </div>
        </div>
    );
}
