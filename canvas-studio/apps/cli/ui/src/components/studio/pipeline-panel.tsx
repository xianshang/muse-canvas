import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
    Activity,
    AlertTriangle,
    CheckCircle2,
    Clapperboard,
    Clock,
    Download,
    Edit3,
    ExternalLink,
    Film,
    Image as ImageIcon,
    Link2,
    Loader2,
    Lock,
    Maximize2,
    Mic,
    Music,
    Plus,
    RefreshCw,
    RotateCcw,
    Save,
    ShieldCheck,
    Sparkles,
    Unlock,
    UserCheck,
    Video,
} from "lucide-react";
import { formatBytes } from "../../lib/studio-api";
import type {
    CenterViewMode,
    CharacterMemoryEntry,
    ExportJobItem,
    PipelineGates,
    StageIndex,
    StageStatus,
    StoryboardShot,
    StudioAsset,
    WorkspaceSnapshot,
} from "./types";
import { CharacterCastingPanel, type CastingAngle, type CharacterProfilePatch } from "./character-casting-panel";
interface StudioPipelinePanelProps {
    centerMode: CenterViewMode;
    onChangeCenterMode: (mode: CenterViewMode) => void;
    workspace: WorkspaceSnapshot | null;
    loading: boolean;
    focusedStage: StageIndex;
    onSelectStage: (stage: StageIndex) => void;
    selectedShotId: string | null;
    onSelectShot: (shotId: string) => void;
    busyAction: string | null;
    canvasRevision: number;
    onSyncCanvas: () => Promise<void>;
    onApproveGate: (gate: keyof PipelineGates, scriptOverride?: Record<string, unknown>) => Promise<void>;
    onGenerateCasting: () => Promise<void>;
    onRunBatchImages: () => Promise<void>;
    onRunBatchVideos: () => Promise<void>;
    onSaveShot: (shotId: string, patch: Partial<StoryboardShot>) => Promise<void>;
    onAddShot: () => Promise<void>;
    onRegenerateShot: (shotId: string, kind: "image" | "video") => Promise<void>;
    onToggleAssetLock: (asset: StudioAsset) => Promise<void>;
    onAssembleVideo: (options: { bgmAssetId?: string; burnSubtitles: boolean; presetId: string }) => Promise<void>;
    onToggleEpisodeContinuation?: (episode: number, enabled: boolean, mode?: "extend" | "last_frame") => Promise<void>;
    onRunShotQc?: (shotId: string) => Promise<void>;
    onFeedbackReroll?: (shotId: string, options?: { maxRetries?: number; feedback?: string }) => Promise<void>;
    onSaveTtsVoice?: (ttsVoice: string, characterVoices?: Array<{ name: string; voice: string }>) => Promise<void>;
    onSaveQcMaxRetries?: (maxRetries: number) => Promise<void>;
    onGenerateNarration?: (shotId: string) => Promise<void>;
    onSaveCharacterProfile?: (name: string, patch: CharacterProfilePatch) => Promise<void>;
    onGenerateCharacterViews?: (name: string, angles?: CastingAngle[]) => Promise<void>;
    onUploadCharacterView?: (name: string, angle: CastingAngle, file: File) => Promise<void>;
    onSetCharacterMain?: (name: string, versionId: string, lock?: boolean) => Promise<void>;
    onEliminateCharacterVersion?: (name: string, versionId: string) => Promise<void>;
    onRestoreCharacterVersion?: (name: string, versionId: string) => Promise<void>;
}

const CONTINUATION_MODE_LABEL: Record<string, string> = {
    none: "不续接",
    extend: "成片续拍 (extend)",
    last_frame: "尾帧作首帧 (last_frame)",
};

const CHAIN_STATE_BADGE: Record<string, { label: string; cls: string }> = {
    ready: { label: "链已就绪", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
    pending: { label: "待上游出片", cls: "bg-amber-50 text-amber-700 border-amber-200" },
    blocked: { label: "上游未就绪 · 已阻断", cls: "bg-rose-50 text-rose-700 border-rose-200" },
    failed: { label: "生成失败", cls: "bg-rose-50 text-rose-700 border-rose-200" },
};

const QC_KIND_LABEL: Record<string, string> = {
    generate: "生成",
    regenerate: "单镜重抽",
    chain: "批量出片",
    feedback_reroll: "带反馈重抽",
    manual_qc: "手动质检",
};

function computeQcUsage(records: Array<{ attemptNo: number; generationKind: string }> | undefined): { used: number; total: number } {
    const list = [...(records ?? [])].sort((a, b) => a.attemptNo - b.attemptNo);
    let lastBase = -1;
    list.forEach((r, idx) => {
        if (r.generationKind === "generate" || r.generationKind === "regenerate" || r.generationKind === "chain") lastBase = idx;
    });
    const used = list.slice(lastBase + 1).filter((r) => r.generationKind === "feedback_reroll").length;
    return { used, total: list.length };
}

const STAGE_META: Array<{ id: StageIndex; label: string; short: string }> = [
    { id: 1, label: "1. 剧本", short: "剧本定版" },
    { id: 2, label: "2. 角色定妆", short: "定妆锁版" },
    { id: 3, label: "3. 分镜图", short: "分镜出图" },
    { id: 4, label: "4. 分镜视频", short: "图生视频" },
    { id: 5, label: "5. 混音成片", short: "FFmpeg合片" },
];

const STATUS_BADGE: Record<StageStatus, { label: string; cls: string }> = {
    completed: { label: "已完成", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
    active: { label: "进行中", cls: "bg-sky-50 text-sky-700 border-sky-200" },
    waiting_confirm: { label: "等你确认", cls: "bg-amber-50 text-amber-700 border-amber-200" },
    not_started: { label: "未开始", cls: "bg-slate-100 text-slate-500 border-slate-200" },
};

export function computeStageStatuses(
    workspace: WorkspaceSnapshot | null,
    busyAction: string | null,
): Record<StageIndex, StageStatus> {
    if (!workspace) {
        return { 1: "not_started", 2: "not_started", 3: "not_started", 4: "not_started", 5: "not_started" };
    }
    const gates = workspace.pipeline?.gates;
    const shots = workspace.shots;
    const hasImages = shots.length > 0 && shots.some((s) => Boolean(s.imageAssetId));
    const hasVideos = shots.length > 0 && shots.some((s) => Boolean(s.videoAssetId));
    const hasExport = workspace.exports.some(
        (e) => e.status === "completed" && e.projectId === workspace.project.id,
    );

    const s1: StageStatus = gates?.scriptApproved
        ? "completed"
        : workspace.pipeline || shots.length > 0
          ? "waiting_confirm"
          : "not_started";

    const s2: StageStatus =
        busyAction === "generate_casting"
            ? "active"
            : gates?.castingLocked
              ? "completed"
              : s1 === "completed"
                ? "waiting_confirm"
                : "not_started";

    const s3: StageStatus =
        busyAction === "run_images"
            ? "active"
            : hasImages
              ? "completed"
              : s2 === "completed" || shots.length > 0
                ? "waiting_confirm"
                : "not_started";

    const s4: StageStatus =
        busyAction === "run_videos"
            ? "active"
            : hasVideos
              ? "completed"
              : s3 === "completed"
                ? "waiting_confirm"
                : "not_started";

    const s5: StageStatus =
        busyAction === "assemble_video"
            ? "active"
            : hasExport
              ? "completed"
              : hasVideos || hasImages
                ? "waiting_confirm"
                : "not_started";

    return { 1: s1, 2: s2, 3: s3, 4: s4, 5: s5 };
}

export function StudioPipelinePanel({
    centerMode,
    onChangeCenterMode,
    workspace,
    loading,
    focusedStage,
    onSelectStage,
    selectedShotId,
    onSelectShot,
    busyAction,
    canvasRevision,
    onSyncCanvas,
    onApproveGate,
    onGenerateCasting,
    onRunBatchImages,
    onRunBatchVideos,
    onSaveShot,
    onAddShot,
    onRegenerateShot,
    onToggleAssetLock,
    onAssembleVideo,
    onToggleEpisodeContinuation,
    onRunShotQc,
    onFeedbackReroll,
    onSaveTtsVoice,
    onSaveQcMaxRetries,
    onGenerateNarration,
    onSaveCharacterProfile,
    onGenerateCharacterViews,
    onUploadCharacterView,
    onSetCharacterMain,
    onEliminateCharacterVersion,
    onRestoreCharacterVersion,
}: StudioPipelinePanelProps) {
    const [editingShotId, setEditingShotId] = useState<string | null>(null);
    const [draftShot, setDraftShot] = useState<{
        title: string;
        camera: string;
        durationSec: number;
        prompt: string;
        dialogue: string;
    }>({ title: "", camera: "", durationSec: 5, prompt: "", dialogue: "" });

    const [scriptSynopsis, setScriptSynopsis] = useState("");
    const [burnSubtitles, setBurnSubtitles] = useState(true);
    const [selectedBgmAssetId, setSelectedBgmAssetId] = useState("");
    const [exportPreset, setExportPreset] = useState("portrait_9_16_hd");
    const [rerollMaxRetries, setRerollMaxRetries] = useState(1);
    const [ttsVoiceInput, setTtsVoiceInput] = useState("");
    const [charVoiceInputs, setCharVoiceInputs] = useState<Record<string, string>>({});
    useEffect(() => {
        setTtsVoiceInput(workspace?.project.memory.ttsVoice ?? "");
        const next: Record<string, string> = {};
        for (const c of workspace?.project.memory.characters ?? []) next[c.name] = c.voice ?? "";
        setCharVoiceInputs(next);
        setRerollMaxRetries(workspace?.project.memory.qcMaxRetries ?? 1);
    }, [workspace?.project.id, workspace?.project.memory.ttsVoice, workspace?.project.memory.characters]);
    useEffect(() => {
        if (typeof workspace?.project.memory.qcMaxRetries === "number") {
            setRerollMaxRetries(workspace.project.memory.qcMaxRetries);
        }
    }, [workspace?.project.id, workspace?.project.memory.qcMaxRetries]);

    useEffect(() => {
        setScriptSynopsis(workspace?.pipeline?.script?.synopsis ?? workspace?.project.logline ?? "");
        const ar = workspace?.project.aspectRatio;
        if (ar === "16:9") setExportPreset("landscape_16_9_hd");
        else if (ar === "1:1") setExportPreset("square_1_1");
        else setExportPreset("portrait_9_16_hd");
    }, [workspace?.project.id, workspace?.pipeline?.script?.synopsis, workspace?.project.aspectRatio, workspace?.project.logline]);

    const assetMap = useMemo(() => {
        const m = new Map<string, StudioAsset>();
        for (const a of workspace?.assets ?? []) m.set(a.id, a);
        return m;
    }, [workspace?.assets]);

    const stageStatuses = useMemo(() => computeStageStatuses(workspace, busyAction), [workspace, busyAction]);

    const chainMap = useMemo(() => {
        const m = new Map<string, NonNullable<WorkspaceSnapshot["videoChain"]>[number]>();
        for (const step of workspace?.videoChain ?? []) m.set(step.shotId, step);
        return m;
    }, [workspace?.videoChain]);

    const qcByShot = useMemo(() => {
        const m = new Map<string, NonNullable<WorkspaceSnapshot["qcRecords"]>>();
        for (const rec of workspace?.qcRecords ?? []) {
            const list = m.get(rec.shotId) ?? [];
            list.push(rec);
            m.set(rec.shotId, list);
        }
        for (const list of m.values()) list.sort((a, b) => b.attemptNo - a.attemptNo);
        return m;
    }, [workspace?.qcRecords]);

    const startEditing = (shot: StoryboardShot) => {
        setEditingShotId(shot.id);
        onSelectShot(shot.id);
        setDraftShot({
            title: shot.title,
            camera: shot.camera,
            durationSec: shot.durationSec,
            prompt: shot.prompt,
            dialogue: shot.dialogue,
        });
    };

    const commitEdit = async (shotId: string) => {
        await onSaveShot(shotId, draftShot);
        setEditingShotId(null);
    };

    // 模式 B：嵌入完整无限画布视图
    if (centerMode === "canvas") {
        if (!workspace?.project) {
            return (
                <main className="flex-1 min-w-0 flex items-center justify-center bg-[#f8f9fb] p-8">
                    <div className="text-center space-y-2">
                        <Maximize2 className="h-8 w-8 text-slate-300 mx-auto" />
                        <div className="text-sm font-medium text-slate-600">请先在左侧输入创意或选择一个项目</div>
                    </div>
                </main>
            );
        }
        return (
            <main className="flex-1 min-w-0 flex flex-col bg-[#f8f9fb] overflow-hidden">
                <div className="h-11 px-4 bg-white border-b border-slate-200/90 flex items-center justify-between gap-2 shrink-0">
                    <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-semibold text-slate-800 truncate">
                            无限画布 · {workspace.project.title}
                        </span>
                        <span className="text-[11px] text-slate-400">
                            {workspace.shots.length} 条分镜双向同步投影
                        </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                        <button
                            type="button"
                            disabled={busyAction === "sync_canvas"}
                            onClick={() => void onSyncCanvas()}
                            className="h-7 px-2.5 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-xs text-slate-700 inline-flex items-center gap-1 transition"
                        >
                            <RefreshCw className={`h-3 w-3 ${busyAction === "sync_canvas" ? "animate-spin" : ""}`} />
                            <span>同步分镜到画布</span>
                        </button>
                        <Link
                            to={`/canvas/${workspace.project.canvasProjectId}`}
                            className="h-7 px-2.5 rounded-md bg-slate-900 hover:bg-slate-800 text-white text-xs inline-flex items-center gap-1 transition"
                        >
                            <span>全屏打开</span>
                            <ExternalLink className="h-3 w-3" />
                        </Link>
                    </div>
                </div>
                <iframe
                    key={`${workspace.project.canvasProjectId}-${canvasRevision}`}
                    title={`无限画布 - ${workspace.project.title}`}
                    src={`/canvas-embed/${encodeURIComponent(workspace.project.canvasProjectId)}`}
                    className="flex-1 w-full border-0 bg-white"
                />
            </main>
        );
    }

    // 空状态（尚未选择或创建任何项目）
    if (loading && !workspace) {
        return (
            <main className="flex-1 min-w-0 flex items-center justify-center bg-[#f8f9fb]">
                <div className="inline-flex items-center gap-2 text-xs text-slate-500">
                    <Loader2 className="h-4 w-4 animate-spin text-indigo-600" />
                    <span>正在加载本地 SQLite 创作工作区...</span>
                </div>
            </main>
        );
    }

    if (!workspace) {
        return (
            <main className="flex-1 min-w-0 flex items-center justify-center bg-[#f8f9fb] p-8">
                <div className="max-w-md text-center space-y-3 bg-white border border-slate-200 rounded-2xl p-8 shadow-xs">
                    <div className="h-11 w-11 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center mx-auto">
                        <Clapperboard className="h-5 w-5" />
                    </div>
                    <h2 className="text-base font-semibold text-slate-900">从任意阶段直接开拍</h2>
                    <p className="text-xs text-slate-500 leading-relaxed">
                        在左侧对话框输入一句话创意、粘贴剧本或分镜表，或者直接拖入图片、视频、音频、半成品项目 .zip，系统会自动识别并在此展开 5 步可视化流水线。
                    </p>
                </div>
            </main>
        );
    }

    const { project, pipeline, shots, exports: exportsList } = workspace;
    const gates = pipeline?.gates;
    const planChars = pipeline?.assetPlan?.characters ?? [];
    const planCharByName = new Map(planChars.map((c) => [c.name, c]));
    // 角色以项目记忆（含结构化设定卡 / 三视图 / 主锚点 / 版本）为准，缺失时回退到阶段 2 资产计划
    const castingCharacters: CharacterMemoryEntry[] =
        project.memory.characters.length > 0
            ? project.memory.characters.map((c) => ({
                  ...c,
                  role: c.role || planCharByName.get(c.name)?.role || "项目角色",
              }))
            : planChars.map((c) => ({
                  name: c.name,
                  description: c.visualPrompt ?? "",
                  role: c.role,
                  assetId: c.assetId,
                  mainAssetId: c.mainAssetId,
                  locked: c.locked,
                  profile: c.profile,
                  profileConfirmed: c.profileConfirmed,
                  profileLocked: c.profileLocked,
                  profileDraft: c.profileDraft,
                  mainVersionId: c.mainVersionId,
                  views: c.views,
              }));
    const characterVersions = workspace.characterVersions ?? [];
    const castingScenes = pipeline?.assetPlan?.scenes ?? project.memory.scenes.map((s) => ({
        name: s.name,
        lighting: "电影光影",
        visualPrompt: s.description,
        assetId: s.assetId,
    }));

    const readyVideoShots = shots.filter((s) => Boolean(s.videoAssetId));
    const readyImageShots = shots.filter((s) => Boolean(s.imageAssetId));
    const episodes = [...new Set(shots.map((s) => s.episode))].sort((a, b) => a - b);
    const continuousEpisodes = project.memory.continuousEpisodes ?? [];
    const episodeContinuationMode: "extend" | "last_frame" =
        project.memory.continuousEpisodeMode === "last_frame" ? "last_frame" : "extend";
    const assembleCandidates = readyVideoShots.length > 0 ? readyVideoShots : readyImageShots;
    const audioAssets = workspace.assets.filter((a) => ["bgm", "voice", "sfx", "ambience"].includes(a.category));
    const latestExport: ExportJobItem | undefined = exportsList.find(
        (e) => e.status === "completed" && (!e.projectId || e.projectId === project.id),
    );

    return (
        <main className="flex-1 min-w-0 flex flex-col bg-[#f8f9fb] overflow-hidden">
            {/* 顶部 5 阶段可视化流水线步骤条 */}
            <div className="bg-white border-b border-slate-200/90 px-4 py-3 shrink-0 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex items-center gap-2">
                        <h1 className="text-sm font-semibold text-slate-900 truncate">{project.title}</h1>
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 shrink-0">
                            {project.aspectRatio} · {shots.length} 镜
                        </span>
                        <span className="hidden xl:inline-flex items-center gap-1 text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200/80 px-2 py-0.5 rounded-full shrink-0">
                            <ShieldCheck className="h-3 w-3" />
                            批量耗额前强制人工确认
                        </span>
                    </div>
                    <button
                        type="button"
                        onClick={() => onChangeCenterMode("canvas")}
                        className="h-7 px-2.5 rounded-lg border border-slate-200 hover:border-indigo-300 bg-white hover:bg-indigo-50/40 text-xs font-medium text-slate-700 hover:text-indigo-700 inline-flex items-center gap-1.5 transition shrink-0"
                    >
                        <Maximize2 className="h-3.5 w-3.5 text-violet-600" />
                        <span>切到无限画布</span>
                    </button>
                </div>

                {/* 5 个阶段卡片 */}
                <div className="grid grid-cols-5 gap-2">
                    {STAGE_META.map((st) => {
                        const status = stageStatuses[st.id];
                        const badge = STATUS_BADGE[status];
                        const focused = focusedStage === st.id;
                        return (
                            <button
                                key={st.id}
                                type="button"
                                onClick={() => onSelectStage(st.id)}
                                className={`text-left rounded-xl border px-2.5 py-2 transition relative ${
                                    focused
                                        ? "border-indigo-500 bg-indigo-50/50 ring-1 ring-indigo-500/20"
                                        : "border-slate-200 bg-white hover:border-slate-300"
                                }`}
                            >
                                <div className="text-xs font-semibold text-slate-900 truncate">{st.label}</div>
                                <div className="mt-1.5 flex items-center justify-between gap-1">
                                    <span
                                        className={`inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded-full border ${badge.cls}`}
                                    >
                                        {status === "active" && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
                                        {badge.label}
                                    </span>
                                </div>
                            </button>
                        );
                    })}
                </div>
            </div>

            {/* 中央滚动工作区 */}
            <div className="flex-1 overflow-y-auto p-4 space-y-4">
                {/* ─── 阶段 1：剧本定版 ─── */}
                {focusedStage === 1 && (
                    <div className="bg-white rounded-2xl border border-slate-200/90 p-4 space-y-4 shadow-2xs">
                        <div className="flex items-center justify-between gap-3">
                            <div>
                                <div className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                                    <span>阶段 1 · 剧本与剧情节拍</span>
                                    <span className={`text-[10px] px-2 py-0.5 rounded-full border ${STATUS_BADGE[stageStatuses[1]].cls}`}>
                                        {STATUS_BADGE[stageStatuses[1]].label}
                                    </span>
                                </div>
                                <div className="text-xs text-slate-500 mt-0.5">
                                    可在此微调故事梗概，确认后放行第 1 道闸门，进入角色定妆阶段。
                                </div>
                            </div>
                            {pipeline && (
                                <button
                                    type="button"
                                    disabled={busyAction !== null}
                                    onClick={() =>
                                        void onApproveGate("scriptApproved", {
                                            synopsis: scriptSynopsis,
                                            logline: scriptSynopsis.slice(0, 160),
                                        })
                                    }
                                    className="h-8 px-3.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-medium inline-flex items-center gap-1.5 shrink-0 transition"
                                >
                                    {busyAction === "approve_scriptApproved" ? (
                                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                    ) : (
                                        <CheckCircle2 className="h-3.5 w-3.5" />
                                    )}
                                    <span>{gates?.scriptApproved ? "已定版（保存修改）" : "确认剧本定版"}</span>
                                </button>
                            )}
                        </div>

                        <div className="space-y-1.5">
                            <label className="text-xs font-medium text-slate-700">剧情梗概 / 剧本正文</label>
                            <textarea
                                rows={4}
                                value={scriptSynopsis}
                                onChange={(e) => setScriptSynopsis(e.target.value)}
                                className="w-full rounded-xl border border-slate-200 bg-slate-50/50 focus:bg-white focus:border-indigo-400 focus:outline-none p-3 text-xs text-slate-800 leading-relaxed"
                            />
                        </div>

                        {pipeline?.script?.beats && pipeline.script.beats.length > 0 && (
                            <div className="space-y-2">
                                <div className="text-xs font-semibold text-slate-700">拆解场次节拍 ({pipeline.script.beats.length})</div>
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                                    {pipeline.script.beats.map((b, idx) => (
                                        <div key={idx} className="rounded-xl border border-slate-200/80 bg-slate-50/50 p-3 space-y-1">
                                            <div className="text-xs font-semibold text-slate-800">{b.heading}</div>
                                            <div className="text-[11px] text-slate-600 leading-relaxed">{b.action}</div>
                                            {b.dialogue && (
                                                <div className="text-[11px] text-indigo-700 font-medium pt-0.5">{b.dialogue}</div>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {/* ─── 阶段 2：角色定妆与锁版 ─── */}
                {focusedStage === 2 && (
                    <div className="bg-white rounded-2xl border border-slate-200/90 p-4 space-y-4 shadow-2xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                                <div className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                                    <span>阶段 2 · 角色定妆与锁版防换脸</span>
                                    <span className={`text-[10px] px-2 py-0.5 rounded-full border ${STATUS_BADGE[stageStatuses[2]].cls}`}>
                                        {STATUS_BADGE[stageStatuses[2]].label}
                                    </span>
                                </div>
                                <div className="text-xs text-slate-500 mt-0.5">
                                    先补全并确认结构化设定卡 → 生成三视图定妆 → 选一张为主锚点并锁版；锁定后所有分镜/重绘重抽/续集链原样引用设定卡，不再用兜底泛化描述。
                                </div>
                                <div className="mt-1.5 inline-flex flex-wrap items-center gap-1 text-[10px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-2 py-1">
                                    <span className="font-medium text-slate-700">全项目统一参考顺序</span>
                                    <span className="rounded bg-amber-100 text-amber-800 px-1 py-0.5">角色主锚点（按项目角色顺序）</span>
                                    <span className="text-slate-400">→</span>
                                    <span className="rounded bg-sky-100 text-sky-700 px-1 py-0.5">角色多视角参考</span>
                                    <span className="text-slate-400">→</span>
                                    <span className="rounded bg-emerald-100 text-emerald-700 px-1 py-0.5">场景</span>
                                    <span className="text-slate-400">→</span>
                                    <span className="rounded bg-violet-100 text-violet-700 px-1 py-0.5">首帧</span>
                                    <span className="text-slate-400">→</span>
                                    <span className="rounded bg-rose-100 text-rose-700 px-1 py-0.5">尾帧</span>
                                    <span className="text-slate-400">（批量生成 / 单镜重抽 / 提示词套用 / 续集链 / @ImageN 同一排序函数）</span>
                                </div>
                            </div>
                            <div className="flex items-center gap-2">
                                {pipeline && (
                                    <>
                                        <button
                                            type="button"
                                            disabled={busyAction !== null}
                                            onClick={() => void onGenerateCasting()}
                                            className="h-8 px-3 rounded-lg border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 disabled:opacity-50 text-indigo-700 text-xs font-medium inline-flex items-center gap-1.5 transition"
                                        >
                                            {busyAction === "generate_casting" ? (
                                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                            ) : (
                                                <Sparkles className="h-3.5 w-3.5" />
                                            )}
                                            <span>生成定妆与场景图</span>
                                        </button>
                                        <button
                                            type="button"
                                            disabled={busyAction !== null}
                                            onClick={() => void onApproveGate("castingLocked")}
                                            className="h-8 px-3.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-medium inline-flex items-center gap-1.5 transition"
                                        >
                                            {busyAction === "approve_castingLocked" ? (
                                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                            ) : (
                                                <Lock className="h-3.5 w-3.5" />
                                            )}
                                            <span>{gates?.castingLocked ? "已锁版" : "锁定定妆并绑定全部分镜"}</span>
                                        </button>
                                    </>
                                )}
                            </div>
                        </div>

                        {onSaveCharacterProfile && onGenerateCharacterViews && onUploadCharacterView && onSetCharacterMain && onEliminateCharacterVersion && onRestoreCharacterVersion ? (
                            <CharacterCastingPanel
                                characters={castingCharacters}
                                versions={characterVersions}
                                assetMap={assetMap}
                                busyAction={busyAction}
                                onSaveProfile={onSaveCharacterProfile}
                                onGenerateViews={onGenerateCharacterViews}
                                onUploadView={onUploadCharacterView}
                                onSetMain={onSetCharacterMain}
                                onEliminate={onEliminateCharacterVersion}
                                onRestore={onRestoreCharacterVersion}
                            />
                        ) : (
                            <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/60 p-4 text-xs text-slate-500">
                                角色定妆面板未接入：请刷新页面重试。
                            </div>
                        )}

                        {castingScenes.length > 0 && (
                            <div className="pt-1 space-y-2">
                                <div className="text-xs font-semibold text-slate-700">场景参考 ({castingScenes.length})</div>
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                                    {castingScenes.map((sc, idx) => {
                                        const asset = sc.assetId ? assetMap.get(sc.assetId) : undefined;
                                        return (
                                            <div key={`${sc.name}-${idx}`} className="rounded-xl border border-slate-200 bg-slate-50/40 p-2.5 flex gap-2.5 items-center">
                                                <div className="w-16 h-12 rounded-lg bg-slate-200/70 overflow-hidden shrink-0 flex items-center justify-center">
                                                    {asset ? (
                                                        <img src={asset.url} alt={sc.name} className="w-full h-full object-cover" />
                                                    ) : (
                                                        <ImageIcon className="h-4 w-4 text-slate-400" />
                                                    )}
                                                </div>
                                                <div className="min-w-0">
                                                    <div className="text-xs font-medium text-slate-800 truncate">{sc.name}</div>
                                                    <div className="text-[11px] text-slate-500 truncate">{sc.lighting}</div>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {/* ─── 阶段 5：混音成片（本地 FFmpeg 一键拼接导出） ─── */}
                {focusedStage === 5 && (
                    <div className="bg-white rounded-2xl border border-slate-200/90 p-4 space-y-4 shadow-2xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                                <div className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                                    <span>阶段 5 · 本地 FFmpeg 混音成片</span>
                                    <span className={`text-[10px] px-2 py-0.5 rounded-full border ${STATUS_BADGE[stageStatuses[5]].cls}`}>
                                        {STATUS_BADGE[stageStatuses[5]].label}
                                    </span>
                                </div>
                                <div className="text-xs text-slate-500 mt-0.5">
                                    将当前已就绪的 {assembleCandidates.length} 条分镜{readyVideoShots.length > 0 ? "视频" : "静态画面"}拼接转场、混入 BGM 与台词字幕并导出 MP4。
                                </div>
                            </div>
                            <button
                                type="button"
                                disabled={busyAction !== null || assembleCandidates.length === 0}
                                onClick={() =>
                                    void onAssembleVideo({
                                        bgmAssetId: selectedBgmAssetId || undefined,
                                        burnSubtitles,
                                        presetId: exportPreset,
                                    })
                                }
                                className="h-9 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-45 text-white text-xs font-semibold inline-flex items-center gap-1.5 shadow-xs transition"
                            >
                                {busyAction === "assemble_video" ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                    <Film className="h-3.5 w-3.5" />
                                )}
                                <span>一键 FFmpeg 混音成片</span>
                            </button>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 rounded-xl bg-slate-50 border border-slate-200/80 p-3">
                            <div className="space-y-1">
                                <label className="text-[11px] font-medium text-slate-600">导出画幅规格</label>
                                <select
                                    value={exportPreset}
                                    onChange={(e) => setExportPreset(e.target.value)}
                                    className="w-full h-8 px-2 rounded-lg border border-slate-200 bg-white text-xs text-slate-700"
                                >
                                    <option value="portrait_9_16_hd">9:16 竖屏短剧 (720×1280)</option>
                                    <option value="landscape_16_9_hd">16:9 横屏标准 (1280×720)</option>
                                    <option value="square_1_1">1:1 方形社媒 (1080×1080)</option>
                                </select>
                            </div>
                            <div className="space-y-1">
                                <label className="text-[11px] font-medium text-slate-600">背景音乐 / 音轨</label>
                                <select
                                    value={selectedBgmAssetId}
                                    onChange={(e) => setSelectedBgmAssetId(e.target.value)}
                                    className="w-full h-8 px-2 rounded-lg border border-slate-200 bg-white text-xs text-slate-700"
                                >
                                    <option value="">不叠加额外 BGM（保留原声）</option>
                                    {audioAssets.map((au) => (
                                        <option key={au.id} value={au.id}>
                                            {au.name} ({au.category})
                                        </option>
                                    ))}
                                </select>
                            </div>
                            <div className="flex items-end pb-1">
                                <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
                                    <input
                                        type="checkbox"
                                        checked={burnSubtitles}
                                        onChange={(e) => setBurnSubtitles(e.target.checked)}
                                        className="rounded border-slate-300 text-indigo-600"
                                    />
                                    <span>自动烧录分镜台词 ASS 字幕</span>
                                </label>
                            </div>
                        </div>

                        {latestExport?.outputUrl && (
                            <div className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-3 space-y-2">
                                <div className="flex items-center justify-between gap-2">
                                    <div className="text-xs font-semibold text-emerald-900 flex items-center gap-1.5">
                                        <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                                        <span>最新导出成片：{latestExport.title}</span>
                                        {latestExport.outputSizeBytes && (
                                            <span className="text-[11px] font-normal text-emerald-700">
                                                ({formatBytes(latestExport.outputSizeBytes)})
                                            </span>
                                        )}
                                    </div>
                                    {latestExport.downloadUrl && (
                                        <a
                                            href={latestExport.downloadUrl}
                                            download
                                            className="h-7 px-3 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium inline-flex items-center gap-1.5"
                                        >
                                            <Download className="h-3.5 w-3.5" />
                                            <span>一键下载成片</span>
                                        </a>
                                    )}
                                </div>
                                <video
                                    src={latestExport.outputUrl}
                                    controls
                                    preload="metadata"
                                    className="w-full max-h-64 rounded-lg bg-slate-950"
                                />
                            </div>
                        )}
                    </div>
                )}

                {/* ─── 分镜轨道卡片区（阶段 3 / 4 主视图，同时在全部阶段下方常驻可编辑） ─── */}
                <div className="bg-white rounded-2xl border border-slate-200/90 p-4 space-y-3.5 shadow-2xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                            <div className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                                <span>
                                    {focusedStage === 4
                                        ? "阶段 4 · 分镜视频轨道"
                                        : focusedStage === 3
                                          ? "阶段 3 · 分镜表与分镜图"
                                          : "分镜流水线卡片"}
                                </span>
                                <span className="text-[11px] font-normal text-slate-400">
                                    共 {shots.length} 镜 · 已出图 {readyImageShots.length} · 已出视频 {readyVideoShots.length}
                                </span>
                            </div>
                            <div className="text-[11px] text-slate-500 mt-0.5">
                                点击任意卡片可内联编辑提示词与台词；单镜重抽固定角色/场景/首帧参考（保持原提示词、画幅、时长与参考顺序，不承诺 seed 确定性）。
                            </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                            <button
                                type="button"
                                disabled={busyAction !== null}
                                onClick={() => void onAddShot()}
                                className="h-8 px-2.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-medium inline-flex items-center gap-1 transition"
                            >
                                <Plus className="h-3.5 w-3.5" />
                                <span>新增分镜</span>
                            </button>

                            {pipeline && (
                                <>
                                    <button
                                        type="button"
                                        disabled={busyAction !== null || shots.length === 0}
                                        onClick={() => void onRunBatchImages()}
                                        className="h-8 px-3 rounded-lg border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 disabled:opacity-45 text-indigo-700 text-xs font-medium inline-flex items-center gap-1.5 transition"
                                    >
                                        {busyAction === "run_images" ? (
                                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                        ) : (
                                            <ImageIcon className="h-3.5 w-3.5" />
                                        )}
                                        <span>确认并批量生成分镜图</span>
                                    </button>

                                    <button
                                        type="button"
                                        disabled={busyAction !== null || shots.length === 0}
                                        onClick={() => void onRunBatchVideos()}
                                        className="h-8 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-45 text-white text-xs font-medium inline-flex items-center gap-1.5 transition shadow-2xs"
                                    >
                                        {busyAction === "run_videos" ? (
                                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                        ) : (
                                            <Video className="h-3.5 w-3.5" />
                                        )}
                                        <span>确认并批量生成视频</span>
                                    </button>
                                </>
                            )}
                        </div>
                    </div>

                    {shots.length > 0 && (
                        <div className="rounded-xl border border-violet-200/80 bg-violet-50/40 p-3 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="text-xs font-semibold text-violet-900 flex items-center gap-1.5">
                                    <Link2 className="h-3.5 w-3.5" />
                                    <span>续集链 · 整集连续续接</span>
                                    <span className="text-[10px] font-normal text-violet-600">镜头接续 · 串行依赖执行</span>
                                </div>
                                <label className="inline-flex items-center gap-1 text-[11px] text-slate-600">
                                    <span>带反馈重抽最多重试</span>
                                    <select
                                        value={rerollMaxRetries}
                                        disabled={busyAction !== null || !onSaveQcMaxRetries}
                                        onChange={(e) => {
                                            const next = Number(e.target.value);
                                            setRerollMaxRetries(next);
                                            void onSaveQcMaxRetries?.(next);
                                        }}
                                        className="h-6 px-1 rounded border border-slate-200 bg-white text-[11px] text-slate-700"
                                    >
                                        {[1, 2, 3].map((n) => (
                                            <option key={n} value={n}>
                                                {n} 次
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-violet-200/70 bg-white/80 px-2.5 py-2">
                                <span className="text-[11px] font-medium text-violet-900 inline-flex items-center gap-1">
                                    <Mic className="h-3 w-3" />
                                    <span>固定 TTS 音色</span>
                                </span>
                                <label className="inline-flex items-center gap-1 text-[10px] text-slate-500">
                                    <span>项目旁白</span>
                                    <input
                                        value={ttsVoiceInput}
                                        disabled={busyAction !== null}
                                        onChange={(e) => setTtsVoiceInput(e.target.value)}
                                        placeholder="如 zh-CN-XiaoxiaoNeural / alloy"
                                        className="h-6 w-44 px-1.5 rounded border border-slate-200 bg-white text-[10px] text-slate-700"
                                    />
                                </label>
                                {project.memory.characters.map((c) => (
                                    <label key={c.name} className="inline-flex items-center gap-1 text-[10px] text-slate-500">
                                        <span className="max-w-[72px] truncate" title={c.name}>
                                            {c.name}
                                        </span>
                                        <input
                                            value={charVoiceInputs[c.name] ?? ""}
                                            disabled={busyAction !== null}
                                            onChange={(e) =>
                                                setCharVoiceInputs((prev) => ({ ...prev, [c.name]: e.target.value }))
                                            }
                                            placeholder="角色音色"
                                            className="h-6 w-28 px-1.5 rounded border border-slate-200 bg-white text-[10px] text-slate-700"
                                        />
                                    </label>
                                ))}
                                <button
                                    type="button"
                                    disabled={busyAction !== null || !onSaveTtsVoice}
                                    onClick={() =>
                                        void onSaveTtsVoice?.(
                                            ttsVoiceInput.trim(),
                                            project.memory.characters.map((c) => ({
                                                name: c.name,
                                                voice: (charVoiceInputs[c.name] ?? "").trim(),
                                            })),
                                        )
                                    }
                                    className="h-6 px-2 rounded-md border border-violet-200 bg-violet-50 hover:bg-violet-100 disabled:opacity-45 text-[10px] font-medium text-violet-800 inline-flex items-center gap-1"
                                >
                                    <Save className="h-2.5 w-2.5" />
                                    <span>保存音色</span>
                                </button>
                                <span className="text-[10px] text-slate-400">
                                    整条分镜旁白默认复用同一音色；台词以「角色名：」开头时优先用该角色固定音色
                                </span>
                            </div>
                            <div className="flex flex-wrap gap-2">
                                {episodes.map((ep) => {
                                    const enabled = continuousEpisodes.includes(ep);
                                    return (
                                        <div
                                            key={ep}
                                            className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 ${
                                                enabled ? "border-violet-300 bg-white" : "border-slate-200 bg-white/70"
                                            }`}
                                        >
                                            <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-700 cursor-pointer select-none">
                                                <input
                                                    type="checkbox"
                                                    checked={enabled}
                                                    disabled={busyAction !== null || !onToggleEpisodeContinuation}
                                                    onChange={(e) =>
                                                        void onToggleEpisodeContinuation?.(ep, e.target.checked, episodeContinuationMode)
                                                    }
                                                    className="rounded border-slate-300 text-violet-600"
                                                />
                                                <span>第 {ep} 集整集连续续接</span>
                                            </label>
                                            <select
                                                value={episodeContinuationMode}
                                                disabled={busyAction !== null || !onToggleEpisodeContinuation}
                                                onChange={(e) =>
                                                    void onToggleEpisodeContinuation?.(
                                                        ep,
                                                        enabled,
                                                        e.target.value as "extend" | "last_frame",
                                                    )
                                                }
                                                className="h-6 px-1 rounded border border-slate-200 bg-white text-[11px] text-slate-700"
                                            >
                                                <option value="extend">extend · 上一镜成片续拍</option>
                                                <option value="last_frame">last_frame · 上一镜尾帧作首帧</option>
                                            </select>
                                        </div>
                                    );
                                })}
                            </div>
                            <div className="text-[11px] text-slate-500 leading-relaxed">
                                开启后本集第 2 镜起自动续接同集上一镜（首镜不续接），批量出片按依赖顺序串行：上一镜失败或未成功出片时下游直接阻断，不调用 Provider、不消耗额度。也可在单镜卡片上单独指定续接方式与上一镜。
                            </div>
                        </div>
                    )}

                    {shots.length === 0 ? (
                        <div className="rounded-xl border border-dashed border-slate-200 py-10 text-center text-xs text-slate-400">
                            当前项目暂无分镜卡片，可在左栏输入创意/分镜表或点击上方「新增分镜」。
                        </div>
                    ) : (
                        <div className="space-y-3">
                            {shots.map((shot) => {
                                const isSelected = selectedShotId === shot.id;
                                const isEditing = editingShotId === shot.id;
                                const imgAsset = shot.imageAssetId ? assetMap.get(shot.imageAssetId) : undefined;
                                const vidAsset = shot.videoAssetId ? assetMap.get(shot.videoAssetId) : undefined;
                                const retryingImg = busyAction === `retry:${shot.id}:image`;
                                const retryingVid = busyAction === `retry:${shot.id}:video`;
                                const chainStep = chainMap.get(shot.id);
                                const qcRecords = qcByShot.get(shot.id) ?? [];
                                const latestQc = qcRecords[0];
                                const qcUsage = computeQcUsage(qcRecords);
                                const effectiveMaxRetries = Math.max(project.memory.qcMaxRetries ?? 1, rerollMaxRetries);
                                const runningQc = busyAction === `qc:${shot.id}`;
                                const runningReroll = busyAction === `reroll:${shot.id}`;
                                const contMode = (
                                    shot.continuationMode && shot.continuationMode !== "none" && ["extend", "last_frame"].includes(shot.continuationMode)
                                        ? shot.continuationMode
                                        : chainStep?.continuation?.mode ?? "none"
                                ) as "none" | "extend" | "last_frame";
                                const prevCandidates = shots.filter((s) => s.id !== shot.id).sort((a, b) => a.sortOrder - b.sortOrder);
                                const defaultPrev =
                                    shots
                                        .filter((s) => s.episode === shot.episode && s.sortOrder < shot.sortOrder)
                                        .sort((a, b) => b.sortOrder - a.sortOrder)[0] ??
                                    shots
                                        .filter((s) => s.sortOrder < shot.sortOrder)
                                        .sort((a, b) => b.sortOrder - a.sortOrder)[0] ??
                                    null;
                                const contPrevId = shot.continueFromShotId || defaultPrev?.id || "";
                                const contFromShot = chainStep?.continuation
                                    ? shots.find((s) => s.id === chainStep.continuation!.fromShotId)
                                    : undefined;

                                return (
                                    <div
                                        key={shot.id}
                                        onClick={() => onSelectShot(shot.id)}
                                        className={`rounded-xl border p-3 transition ${
                                            isSelected
                                                ? "border-indigo-400 bg-indigo-50/20 ring-1 ring-indigo-500/15"
                                                : "border-slate-200/90 bg-white hover:border-slate-300"
                                        }`}
                                    >
                                        <div className="flex flex-col lg:flex-row gap-3">
                                            {/* 左侧画面/视频预览缩略区 */}
                                            <div className="w-full lg:w-44 shrink-0 space-y-1.5">
                                                <div className="aspect-video lg:aspect-[4/3] rounded-lg bg-slate-100 border border-slate-200/80 overflow-hidden flex items-center justify-center relative">
                                                    {focusedStage === 4 && vidAsset ? (
                                                        <video
                                                            src={vidAsset.url}
                                                            poster={imgAsset?.url}
                                                            controls
                                                            preload="metadata"
                                                            className="w-full h-full object-cover bg-slate-950"
                                                        />
                                                    ) : imgAsset ? (
                                                        <img
                                                            src={imgAsset.url}
                                                            alt={shot.title}
                                                            className="w-full h-full object-cover"
                                                        />
                                                    ) : vidAsset ? (
                                                        <video
                                                            src={vidAsset.url}
                                                            controls
                                                            preload="metadata"
                                                            className="w-full h-full object-cover bg-slate-950"
                                                        />
                                                    ) : (
                                                        <div className="text-center px-2">
                                                            <ImageIcon className="h-5 w-5 text-slate-300 mx-auto" />
                                                            <div className="text-[10px] text-slate-400 mt-1">待生成画面</div>
                                                        </div>
                                                    )}
                                                    <span className="absolute top-1.5 left-1.5 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-900/75 text-white">
                                                        E{shot.episode}S{shot.scene}-镜{shot.shot}
                                                    </span>
                                                    {focusedStage !== 4 && vidAsset && (
                                                        <span className="absolute bottom-1.5 right-1.5 text-[9px] font-medium px-1.5 py-0.5 rounded bg-emerald-600/90 text-white">
                                                            视频已就绪
                                                        </span>
                                                    )}
                                                </div>

                                                {/* 单镜重试按钮 */}
                                                <div className="grid grid-cols-2 gap-1">
                                                    <button
                                                        type="button"
                                                        disabled={busyAction !== null}
                                                        title="固定角色/场景参考重绘（保持原提示词、画幅与参考顺序，不承诺 seed 确定性）"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            void onRegenerateShot(shot.id, "image");
                                                        }}
                                                        className="h-6 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-[10px] font-medium text-slate-600 inline-flex items-center justify-center gap-1 disabled:opacity-45"
                                                    >
                                                        {retryingImg ? (
                                                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                                        ) : (
                                                            <RotateCcw className="h-2.5 w-2.5" />
                                                        )}
                                                        <span>{imgAsset ? "固定参考重绘" : "固定参考生图"}</span>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        disabled={busyAction !== null}
                                                        title="固定角色/场景/首帧参考重抽视频（保持原提示词、画幅、时长与参考顺序，不承诺 seed 确定性）"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            void onRegenerateShot(shot.id, "video");
                                                        }}
                                                        className="h-6 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-[10px] font-medium text-slate-600 inline-flex items-center justify-center gap-1 disabled:opacity-45"
                                                    >
                                                        {retryingVid ? (
                                                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                                        ) : (
                                                            <Video className="h-2.5 w-2.5" />
                                                        )}
                                                        <span>{vidAsset ? "固定参考重抽" : "固定参考生视频"}</span>
                                                    </button>
                                                </div>
                                                {(shot.characterAssetIds.length > 0 || shot.sceneAssetId || shot.imageAssetId || shot.lastFrameAssetId) && (
                                                    <div
                                                        className="flex flex-wrap items-center gap-1 text-[9px] text-slate-500"
                                                        title="固定角色/场景/首帧参考重抽：保持原提示词、画幅、时长与参考顺序；不承诺 seed 确定性"
                                                    >
                                                        <span className="rounded border border-indigo-100 bg-indigo-50 px-1 py-0.5 text-indigo-600">
                                                            固定参考
                                                        </span>
                                                        {shot.characterAssetIds.length > 0 && <span>角色×{shot.characterAssetIds.length}</span>}
                                                        {shot.sceneAssetId && <span>场景</span>}
                                                        {shot.imageAssetId && <span>首帧</span>}
                                                        {shot.lastFrameAssetId && <span>尾帧</span>}
                                                    </div>
                                                )}
                                                {(workspace.shotCharacterVersions?.[shot.id] ?? []).length > 0 && (
                                                    <div
                                                        className="flex flex-wrap items-center gap-1 text-[9px]"
                                                        title="锁版后引用它的分镜显示引用版本：@ImageN 与统一参考顺序中的角色主锚点一一对应"
                                                    >
                                                        <span className="rounded border border-emerald-200 bg-emerald-50 px-1 py-0.5 text-emerald-700">
                                                            引用版本
                                                        </span>
                                                        {(workspace.shotCharacterVersions?.[shot.id] ?? []).map((ref, refIdx) => (
                                                            <span
                                                                key={`${ref.versionId}-${refIdx}`}
                                                                className={`rounded border px-1 py-0.5 ${
                                                                    ref.status === "locked"
                                                                        ? "border-emerald-200 bg-emerald-50/70 text-emerald-700"
                                                                        : "border-slate-200 bg-slate-50 text-slate-600"
                                                                }`}
                                                            >
                                                                @Image{refIdx + 1} {ref.label}
                                                            </span>
                                                        ))}
                                                    </div>
                                                )}
                                            </div>

                                            {/* 右侧内联编辑或展示区 */}
                                            <div className="flex-1 min-w-0 space-y-2">
                                                {isEditing ? (
                                                    <div className="space-y-2" onClick={(e) => e.stopPropagation()}>
                                                        <div className="grid grid-cols-12 gap-2">
                                                            <input
                                                                type="text"
                                                                value={draftShot.title}
                                                                onChange={(e) => setDraftShot((d) => ({ ...d, title: e.target.value }))}
                                                                placeholder="镜头标题"
                                                                className="col-span-6 h-7 px-2 rounded-md border border-slate-300 text-xs"
                                                            />
                                                            <input
                                                                type="text"
                                                                value={draftShot.camera}
                                                                onChange={(e) => setDraftShot((d) => ({ ...d, camera: e.target.value }))}
                                                                placeholder="景别/运镜"
                                                                className="col-span-4 h-7 px-2 rounded-md border border-slate-300 text-xs"
                                                            />
                                                            <input
                                                                type="number"
                                                                min={1}
                                                                max={30}
                                                                value={draftShot.durationSec}
                                                                onChange={(e) =>
                                                                    setDraftShot((d) => ({ ...d, durationSec: Number(e.target.value) || 5 }))
                                                                }
                                                                className="col-span-2 h-7 px-2 rounded-md border border-slate-300 text-xs"
                                                            />
                                                        </div>
                                                        <textarea
                                                            rows={2}
                                                            value={draftShot.prompt}
                                                            onChange={(e) => setDraftShot((d) => ({ ...d, prompt: e.target.value }))}
                                                            placeholder="画面提示词（支持 @Image1 角色锁定参考）"
                                                            className="w-full p-2 rounded-md border border-slate-300 text-xs leading-relaxed"
                                                        />
                                                        <input
                                                            type="text"
                                                            value={draftShot.dialogue}
                                                            onChange={(e) => setDraftShot((d) => ({ ...d, dialogue: e.target.value }))}
                                                            placeholder="台词 / 旁白（合片时自动转 ASS 字幕）"
                                                            className="w-full h-7 px-2 rounded-md border border-slate-300 text-xs"
                                                        />
                                                        <div className="flex items-center justify-end gap-1.5">
                                                            <button
                                                                type="button"
                                                                onClick={() => setEditingShotId(null)}
                                                                className="h-7 px-2.5 rounded-md border border-slate-200 text-xs text-slate-600 hover:bg-slate-50"
                                                            >
                                                                取消
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => void commitEdit(shot.id)}
                                                                className="h-7 px-3 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium inline-flex items-center gap-1"
                                                            >
                                                                <Save className="h-3 w-3" />
                                                                <span>保存分镜</span>
                                                            </button>
                                                        </div>
                                                    </div>
                                                ) : (
                                                    <>
                                                        <div className="flex items-start justify-between gap-2">
                                                            <div className="min-w-0">
                                                                <div className="text-xs font-semibold text-slate-900 flex flex-wrap items-center gap-1.5">
                                                                    <span>{shot.title}</span>
                                                                    <span className="text-[10px] font-normal px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                                                                        {shot.camera}
                                                                    </span>
                                                                    <span className="inline-flex items-center gap-0.5 text-[10px] font-normal text-slate-400">
                                                                        <Clock className="h-2.5 w-2.5" />
                                                                        {shot.durationSec}s
                                                                    </span>
                                                                </div>
                                                            </div>
                                                            <div className="flex items-center gap-1.5 shrink-0">
                                                                <span
                                                                    className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full border ${
                                                                        shot.videoAssetId
                                                                            ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                                                                            : shot.imageAssetId
                                                                              ? "bg-sky-50 text-sky-700 border-sky-200"
                                                                              : "bg-slate-100 text-slate-500 border-slate-200"
                                                                    }`}
                                                                >
                                                                    {shot.videoAssetId ? "视频就绪" : shot.imageAssetId ? "分镜图就绪" : "待生成"}
                                                                </span>
                                                                <button
                                                                    type="button"
                                                                    onClick={(e) => {
                                                                        e.stopPropagation();
                                                                        startEditing(shot);
                                                                    }}
                                                                    className="h-6 px-2 rounded-md border border-slate-200 hover:bg-slate-50 text-[11px] text-slate-600 inline-flex items-center gap-1"
                                                                >
                                                                    <Edit3 className="h-3 w-3" />
                                                                    <span>编辑</span>
                                                                </button>
                                                            </div>
                                                        </div>

                                                        <p className="text-xs text-slate-600 leading-relaxed line-clamp-3">
                                                            {shot.prompt || "暂无画面提示词，点击右侧「编辑」或从左栏提示词案例库一键填入。"}
                                                        </p>

                                                        {shot.dialogue && (
                                                            <div className="text-[11px] text-indigo-700 bg-indigo-50/60 border border-indigo-100 rounded-lg px-2.5 py-1 flex items-center gap-1.5">
                                                                <Music className="h-3 w-3 shrink-0" />
                                                                <span className="truncate flex-1">{shot.dialogue}</span>
                                                                <button
                                                                    type="button"
                                                                    disabled={busyAction !== null || !onGenerateNarration}
                                                                    onClick={(e) => {
                                                                        e.stopPropagation();
                                                                        void onGenerateNarration?.(shot.id);
                                                                    }}
                                                                    title="按项目/角色固定音色生成这句旁白 TTS，并绑定到本镜音轨"
                                                                    className="shrink-0 h-5 px-1.5 rounded border border-indigo-200 bg-white hover:bg-indigo-50 disabled:opacity-45 text-[10px] font-medium text-indigo-700 inline-flex items-center gap-1"
                                                                >
                                                                    {busyAction === `narration:${shot.id}` ? (
                                                                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                                                    ) : (
                                                                        <Mic className="h-2.5 w-2.5" />
                                                                    )}
                                                                    <span>生成旁白（固定音色）</span>
                                                                </button>
                                                            </div>
                                                        )}

                                                        {shot.referenceTags.length > 0 && (
                                                            <div className="flex flex-wrap gap-1 pt-0.5">
                                                                {shot.referenceTags.map((tag, i) => (
                                                                    <span
                                                                        key={i}
                                                                        className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200/70"
                                                                    >
                                                                        {tag}
                                                                    </span>
                                                                ))}
                                                            </div>
                                                        )}

                                                        {/* 续集链：单镜续接配置 + 链条状态 */}
                                                        <div
                                                            className="flex flex-wrap items-center gap-1.5 text-[10px] pt-1 border-t border-slate-100"
                                                            onClick={(e) => e.stopPropagation()}
                                                        >
                                                            <span className="inline-flex items-center gap-1 text-slate-500">
                                                                <Link2 className="h-3 w-3 text-violet-500" />
                                                                <span>续接上一镜</span>
                                                            </span>
                                                            <select
                                                                value={contMode}
                                                                disabled={busyAction !== null}
                                                                onChange={(e) => {
                                                                    const next = e.target.value as "none" | "extend" | "last_frame";
                                                                    void onSaveShot(shot.id, {
                                                                        continuationMode: next,
                                                                        continueFromShotId:
                                                                            next === "none" ? null : shot.continueFromShotId || defaultPrev?.id || null,
                                                                    });
                                                                }}
                                                                className="h-6 px-1 rounded border border-slate-200 bg-white text-[10px] text-slate-700"
                                                            >
                                                                <option value="none">不续接</option>
                                                                <option value="extend">成片续拍 extend</option>
                                                                <option value="last_frame">尾帧作首帧 last_frame</option>
                                                            </select>
                                                            {contMode !== "none" && (
                                                                <select
                                                                    value={contPrevId}
                                                                    disabled={busyAction !== null}
                                                                    onChange={(e) =>
                                                                        void onSaveShot(shot.id, {
                                                                            continueFromShotId: e.target.value || null,
                                                                            continuationMode: contMode,
                                                                        })
                                                                    }
                                                                    className="h-6 px-1 rounded border border-slate-200 bg-white text-[10px] text-slate-700 max-w-[190px]"
                                                                >
                                                                    <option value="">选择上一镜…</option>
                                                                    {prevCandidates.map((s) => (
                                                                        <option key={s.id} value={s.id}>
                                                                            E{s.episode}S{s.scene}-镜{s.shot} {s.title}
                                                                        </option>
                                                                    ))}
                                                                </select>
                                                            )}
                                                            {chainStep?.continuation && (
                                                                <span
                                                                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border ${
                                                                        CHAIN_STATE_BADGE[chainStep.state]?.cls ??
                                                                        "bg-slate-100 text-slate-600 border-slate-200"
                                                                    }`}
                                                                    title={
                                                                        chainStep.reason ||
                                                                        `续接自 ${chainStep.continuation.fromTitle}（${
                                                                            chainStep.continuation.source === "episode"
                                                                                ? "整集连续续接"
                                                                                : "单镜指定"
                                                                        }）`
                                                                    }
                                                                >
                                                                    {CHAIN_STATE_BADGE[chainStep.state]?.label ?? chainStep.state} · 续接自{" "}
                                                                    {contFromShot
                                                                        ? `E${contFromShot.episode}S${contFromShot.scene}-镜${contFromShot.shot}`
                                                                        : ""}
                                                                    「{chainStep.continuation.fromTitle}」
                                                                    {chainStep.continuation.source === "episode" ? "（整集）" : ""}
                                                                </span>
                                                            )}
                                                            {chainStep?.reason && chainStep.state !== "ready" && (
                                                                <span className="text-rose-600">{chainStep.reason}</span>
                                                            )}
                                                            {chainStep?.continuation && chainStep.audioReference && (
                                                                <span
                                                                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border ${
                                                                        chainStep.audioReference.available
                                                                            ? "bg-sky-50 text-sky-700 border-sky-200"
                                                                            : "bg-slate-100 text-slate-500 border-slate-200"
                                                                    }`}
                                                                    title={chainStep.audioReference.note}
                                                                >
                                                                    <Mic className="h-2.5 w-2.5" />
                                                                    <span>
                                                                        {chainStep.audioReference.available
                                                                            ? "声线参考：上一镜音轨 audios"
                                                                            : "上一镜无音轨 · 已跳过声线参考"}
                                                                    </span>
                                                                </span>
                                                            )}
                                                        </div>

                                                        {/* 自动质检与带反馈重抽 */}
                                                        <div
                                                            className="rounded-lg border border-slate-200 bg-slate-50/60 px-2.5 py-2 space-y-1.5"
                                                            onClick={(e) => e.stopPropagation()}
                                                        >
                                                            <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                                                                <span className="inline-flex items-center gap-1 font-medium text-slate-600">
                                                                    <Activity className="h-3 w-3 text-emerald-600" />
                                                                    <span>本地质检</span>
                                                                </span>
                                                                {latestQc ? (
                                                                    <span
                                                                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border ${
                                                                            latestQc.passed
                                                                                ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                                                                                : "bg-rose-50 text-rose-700 border-rose-200"
                                                                        }`}
                                                                    >
                                                                        {latestQc.passed ? (
                                                                            <CheckCircle2 className="h-2.5 w-2.5" />
                                                                        ) : (
                                                                            <AlertTriangle className="h-2.5 w-2.5" />
                                                                        )}
                                                                        <span>
                                                                            第 {latestQc.attemptNo} 次尝试 ·{" "}
                                                                            {latestQc.passed
                                                                                ? "全部通过"
                                                                                : `未通过（${latestQc.issues.length} 项）`}
                                                                        </span>
                                                                    </span>
                                                                ) : (
                                                                    <span className="text-slate-400">尚未质检</span>
                                                                )}
                                                                <span className="text-slate-400">
                                                                    历史 {qcUsage.total} 条 · 带反馈重抽已用 {qcUsage.used}/
                                                                    {effectiveMaxRetries}
                                                                </span>
                                                                <button
                                                                    type="button"
                                                                    disabled={busyAction !== null || !shot.videoAssetId || !onRunShotQc}
                                                                    onClick={() => void onRunShotQc?.(shot.id)}
                                                                    title={
                                                                        shot.videoAssetId
                                                                            ? "用纯本地 ffmpeg 检测时长/黑场/曝光/模糊/静帧并写入质检记录"
                                                                            : "先生成视频成片后再质检"
                                                                    }
                                                                    className="ml-auto h-6 px-2 rounded-md border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-45 text-[10px] font-medium text-slate-700 inline-flex items-center gap-1"
                                                                >
                                                                    {runningQc ? (
                                                                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                                                    ) : (
                                                                        <Activity className="h-2.5 w-2.5" />
                                                                    )}
                                                                    <span>质检</span>
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    disabled={
                                                                        busyAction !== null ||
                                                                        !shot.videoAssetId ||
                                                                        !latestQc ||
                                                                        latestQc.passed ||
                                                                        qcUsage.used >= effectiveMaxRetries ||
                                                                        !onFeedbackReroll
                                                                    }
                                                                    title={
                                                                        !shot.videoAssetId
                                                                            ? "先生成视频成片"
                                                                            : !latestQc
                                                                              ? "先点击「质检」生成本地质检结果"
                                                                              : latestQc.passed
                                                                                ? "最近一次质检已通过，无需重抽"
                                                                                : qcUsage.used >= effectiveMaxRetries
                                                                                  ? "已达带反馈重抽上限，系统不会自动继续扣额度"
                                                                                  : "把具体质检问题拼进提示词重抽（点击后需人工确认额度消耗）"
                                                                    }
                                                                    onClick={() =>
                                                                        void onFeedbackReroll?.(shot.id, {
                                                                            maxRetries: effectiveMaxRetries,
                                                                        })
                                                                    }
                                                                    className="h-6 px-2 rounded-md border border-amber-200 bg-amber-50 hover:bg-amber-100 disabled:opacity-45 text-[10px] font-medium text-amber-800 inline-flex items-center gap-1"
                                                                >
                                                                    {runningReroll ? (
                                                                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                                                    ) : (
                                                                        <RefreshCw className="h-2.5 w-2.5" />
                                                                    )}
                                                                    <span>带反馈重抽</span>
                                                                </button>
                                                            </div>
                                                            {latestQc && latestQc.issues.length > 0 && (
                                                                <div className="flex flex-wrap gap-1">
                                                                    {latestQc.issues.map((issue, i) => (
                                                                        <span
                                                                            key={i}
                                                                            className="text-[10px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200/70"
                                                                            title={issue.detail}
                                                                        >
                                                                            {issue.label}
                                                                        </span>
                                                                    ))}
                                                                </div>
                                                            )}
                                                            {latestQc && (
                                                                <div
                                                                    className={`text-[10px] ${
                                                                        latestQc.passed ? "text-emerald-700" : "text-slate-500"
                                                                    }`}
                                                                >
                                                                    最近一次尝试 #{latestQc.attemptNo}（
                                                                    {QC_KIND_LABEL[latestQc.generationKind] ?? latestQc.generationKind}）·{" "}
                                                                    {latestQc.createdAt.slice(0, 19).replace("T", " ")}
                                                                    {latestQc.passed
                                                                        ? " · 时长/黑场/曝光/模糊/静帧均达标"
                                                                        : " · 可点击「带反馈重抽」按问题修正"}
                                                                </div>
                                                            )}
                                                        </div>
                                                    </>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>
        </main>
    );
}
