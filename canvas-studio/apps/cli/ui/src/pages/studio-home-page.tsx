import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, X } from "lucide-react";
import { StudioAssetDrawer } from "../components/studio/asset-drawer";
import { StudioChatPanel } from "../components/studio/chat-panel";
import { computeStageStatuses, StudioPipelinePanel } from "../components/studio/pipeline-panel";
import type { CastingAngle, CharacterProfilePatch } from "../components/studio/character-casting-panel";
import { StudioTopBar } from "../components/studio/top-bar";
import type {
    AssetDrawerTab,
    AssistantQuestion,
    AssistantQuestionOption,
    CenterViewMode,
    ChatMessage,
    ConfirmationAction,
    ConfirmationCardData,
    IntakeMode,
    OverviewSnapshot,
    PipelineGates,
    StageIndex,
    StoryboardShot,
    StudioAsset,
    StudioProject,
    WorkspaceSnapshot,
} from "../components/studio/types";
import { studioFetch } from "../lib/studio-api";

const STORAGE_KEY_PROJECT = "muse_studio_active_project_v2";
const STORAGE_KEY_ACTIVE_SHOT = "muse_studio_active_shot_v1";
interface StoredActiveShot {
    projectId: string;
    shotId: string;
    projectTitle?: string;
    shotTitle?: string;
    episode?: number;
    scene?: number;
    shot?: number;
    updatedAt?: number;
}
function readStoredActiveShot(): StoredActiveShot | null {
    try {
        const raw = window.localStorage.getItem(STORAGE_KEY_ACTIVE_SHOT);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<StoredActiveShot>;
        if (typeof parsed.projectId === "string" && typeof parsed.shotId === "string") {
            return parsed as StoredActiveShot;
        }
        return null;
    } catch {
        return null;
    }
}

interface IntakeApiResponse {
    ok: boolean;
    mode: IntakeMode;
    modeLabel: string;
    resumedStage: StageIndex;
    resumedStageLabel: string;
    project: StudioProject;
    pipeline: WorkspaceSnapshot["pipeline"];
    shots: StoryboardShot[];
    ingestedAssets: StudioAsset[];
    skippedFiles: Array<{ filename: string; reason: string }>;
    summary: string;
    confirmationCard: ConfirmationCardData;
}
interface AssistantApiResponse {
    ok: boolean;
    kind: "intake" | "question" | "script_draft" | "stage_card" | "reply";
    reply: string;
    modeLabel?: string;
    resumedStage?: StageIndex;
    resumedStageLabel?: string;
    project?: StudioProject;
    pipeline?: WorkspaceSnapshot["pipeline"];
    shots?: StoryboardShot[];
    ingestedAssets?: StudioAsset[];
    skippedFiles?: Array<{ filename: string; reason: string }>;
    confirmationCard?: ConfirmationCardData;
    questions?: AssistantQuestion[];
    brief?: { missing?: string[] };
    engine?: "llm" | "rule";
}

function nowTime(): string {
    return new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function uid(prefix: string): string {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function pickInitialStage(ws: WorkspaceSnapshot | null): StageIndex {
    if (!ws) return 1;
    const statuses = computeStageStatuses(ws, null);
    for (const stage of [1, 2, 3, 4, 5] as StageIndex[]) {
        if (statuses[stage] === "waiting_confirm" || statuses[stage] === "active") {
            return stage;
        }
    }
    for (const stage of [1, 2, 3, 4, 5] as StageIndex[]) {
        if (statuses[stage] !== "completed") return stage;
    }
    return 5;
}

function buildNextCardFromWorkspace(ws: WorkspaceSnapshot): ConfirmationCardData | null {
    const pipeline = ws.pipeline;
    if (!pipeline) return null;
    const shots = ws.shots;
    const hasImages = shots.some((s) => Boolean(s.imageAssetId));
    const hasVideos = shots.some((s) => Boolean(s.videoAssetId));
    const hasFinals = ws.exports.some((e) => e.status === "completed" && e.projectId === ws.project.id);
    const assetMap = new Map(ws.assets.map((a) => [a.id, a]));

    const collectThumbs = (ids: string[]) =>
        ids
            .map((id) => assetMap.get(id))
            .filter((a): a is StudioAsset => Boolean(a))
            .slice(0, 4)
            .map((a) => ({
                assetId: a.id,
                name: a.name,
                url: a.url,
                category: a.category,
                mimeType: a.mimeType,
            }));

    if (!pipeline.gates.scriptApproved) {
        return {
            title: `第 1 步确认 · 剧本《${pipeline.script?.title || ws.project.title}》`,
            description: "剧本与分场大纲已就绪。确认后将进入角色与场景定妆阶段（不会消耗批量出图额度）。",
            highlights: [
                `角色规划：${(pipeline.assetPlan?.characters ?? []).map((c) => c.name).join("、") || "待生成"}`,
                `当前分镜数：${shots.length} 镜`,
            ],
            thumbnails: [],
            pipelineId: pipeline.id,
            projectId: ws.project.id,
            action: {
                type: "approve_gate",
                gate: "scriptApproved",
                label: "确认剧本并继续",
            },
        };
    }

    const castIds = [
        ...(pipeline.assetPlan?.characters ?? []).map((c) => c.assetId).filter((x): x is string => Boolean(x)),
        ...(pipeline.assetPlan?.scenes ?? []).map((s) => s.assetId).filter((x): x is string => Boolean(x)),
    ];

    if (castIds.length === 0) {
        return {
            title: "第 2 步 · 生成角色与场景定妆图",
            description: "剧本已确认。点击下方按钮为角色与场景生成定妆参考图，供后续分镜锁定一致性。",
            highlights: [
                `待定妆角色：${pipeline.assetPlan?.characters.length ?? 0} 个`,
                `待定妆场景：${pipeline.assetPlan?.scenes.length ?? 0} 个`,
            ],
            thumbnails: [],
            pipelineId: pipeline.id,
            projectId: ws.project.id,
            action: {
                type: "generate_casting",
                label: "生成定妆参考图",
            },
        };
    }

    if (!pipeline.gates.castingLocked) {
        return {
            title: "第 2 步确认 · 锁定角色定妆版",
            description: "定妆参考图已入库。确认锁版后将作为后续所有分镜的锚点资产。",
            highlights: [`已生成定妆资产：${castIds.length} 份`],
            thumbnails: collectThumbs(castIds),
            pipelineId: pipeline.id,
            projectId: ws.project.id,
            action: {
                type: "approve_gate",
                gate: "castingLocked",
                label: "锁定定妆并继续",
            },
        };
    }

    if (!hasImages) {
        if (!pipeline.gates.storyboardApproved) {
            return {
                title: `第 3 步确认 · 审核 ${shots.length} 组分镜并出图`,
                description: "请在中栏检查分镜提示词与台词；确认后即可批量生成分镜关键帧（需人工确认才触发额度消耗）。",
                highlights: [
                    `待出图分镜：${shots.length} 镜`,
                    `画幅比例：${ws.project.aspectRatio}`,
                ],
                thumbnails: collectThumbs(castIds),
                pipelineId: pipeline.id,
                projectId: ws.project.id,
                action: {
                    type: "approve_gate",
                    gate: "storyboardApproved",
                    label: "确认分镜表",
                    secondaryType: "run_images",
                    secondaryLabel: "直接批量生成分镜图",
                },
            };
        }
        return {
            title: `第 3 步 · 批量生成 ${shots.length} 张分镜图`,
            description: "分镜表已确认。点击确认开始批量生成分镜关键帧，完成后自动同步至无限画布与右侧资产抽屉。",
            highlights: [`待生成：${shots.filter((s) => !s.imageAssetId).length} 张`],
            thumbnails: collectThumbs(castIds),
            pipelineId: pipeline.id,
            projectId: ws.project.id,
            action: {
                type: "run_images",
                label: "确认并批量生成分镜图",
            },
        };
    }

    if (!hasVideos) {
        const imgIds = shots.map((s) => s.imageAssetId).filter((x): x is string => Boolean(x));
        return {
            title: `第 4 步 · 为 ${shots.length} 个分镜生成动态视频`,
            description: "分镜关键帧已就绪。确认后将按当前模型配置批量图生视频（支持随时单镜重试）。",
            highlights: [
                `已就绪分镜图：${imgIds.length}/${shots.length}`,
                `待生成视频：${shots.filter((s) => !s.videoAssetId).length} 镜`,
            ],
            thumbnails: collectThumbs(imgIds),
            pipelineId: pipeline.id,
            projectId: ws.project.id,
            action: {
                type: "run_videos",
                label: "确认并批量生成分镜视频",
                secondaryType: "assemble_video",
                secondaryLabel: "直接用分镜图合片",
            },
        };
    }

    if (!hasFinals) {
        const vidIds = shots.map((s) => s.videoAssetId || s.imageAssetId).filter((x): x is string => Boolean(x));
        return {
            title: "第 5 步 · FFmpeg 混音与成片导出",
            description: "所有分镜视频已就绪，点击下方按钮立即使用本地 FFmpeg 合成带淡入淡出与字幕的最终成片。",
            highlights: [`可用分镜视频：${shots.filter((s) => Boolean(s.videoAssetId)).length}/${shots.length}`],
            thumbnails: collectThumbs(vidIds),
            pipelineId: pipeline.id,
            projectId: ws.project.id,
            action: {
                type: "assemble_video",
                label: "立即混音并导出成片",
            },
        };
    }

    return null;
}

function buildWelcomeMessage(ws: WorkspaceSnapshot | null): ChatMessage {
    if (!ws) {
        return {
            id: uid("welcome"),
            role: "assistant",
            text: "欢迎来到创作工作台。这里是「边问边做」：先说说你的故事想法，我会问几个关键问题并给出可点选项，信息齐了马上生成剧本草案和确认卡。任何出图、出视频都要你点确认，不会自动消耗额度。也可以直接粘贴剧本/分镜表或拖入素材、项目 .zip。",
            timestamp: nowTime(),
        };
    }
    const imgCount = ws.shots.filter((s) => Boolean(s.imageAssetId)).length;
    const vidCount = ws.shots.filter((s) => Boolean(s.videoAssetId)).length;
    const nextCard = buildNextCardFromWorkspace(ws);
    return {
        id: uid("welcome"),
        role: "assistant",
        text: `已加载项目《${ws.project.title}》（${ws.shots.length} 镜 · 分镜图 ${imgCount} · 视频 ${vidCount}）。我会跟着当前流水线阶段和闸门走：你可以直接点下方卡片确认下一步，或告诉我要改哪里（例如「主角改成女记者苏晚」）。生成动作仍然要你点确认，不会自动消耗额度。`,
        confirmationCard: nextCard ?? undefined,
        timestamp: nowTime(),
    };
}

export default function StudioHomePage() {
    const [overview, setOverview] = useState<OverviewSnapshot | null>(null);
    const [projects, setProjects] = useState<StudioProject[]>([]);
    const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
    const [workspace, setWorkspace] = useState<WorkspaceSnapshot | null>(null);
    const [loadingWorkspace, setLoadingWorkspace] = useState(true);

    const [centerMode, setCenterMode] = useState<CenterViewMode>("pipeline");
    const [focusedStage, setFocusedStage] = useState<StageIndex>(1);
    const [selectedShotId, setSelectedShotId] = useState<string | null>(null);
    const [assetTab, setAssetTab] = useState<AssetDrawerTab>("casting");
    const [aspectRatio, setAspectRatio] = useState<"9:16" | "16:9" | "1:1">("9:16");
    const [canvasRevision, setCanvasRevision] = useState(0);

    const [messagesByProject, setMessagesByProject] = useState<Record<string, ChatMessage[]>>({});
    const [sendingIntake, setSendingIntake] = useState(false);
    const [chatMode, setChatMode] = useState<"intake" | "chat">("intake");
    const [confirmingMessageId, setConfirmingMessageId] = useState<string | null>(null);
    const [busyAction, setBusyAction] = useState<string | null>(null);
    const [uploadingDrawer, setUploadingDrawer] = useState(false);

    const [newProjectModalOpen, setNewProjectModalOpen] = useState(false);
    const [newProjectTitle, setNewProjectTitle] = useState("");
    const [newProjectLogline, setNewProjectLogline] = useState("");
    const [newProjectAspect, setNewProjectAspect] = useState<"9:16" | "16:9" | "1:1">("9:16");
    const [creatingProject, setCreatingProject] = useState(false);

    const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
    const toastTimerRef = useRef<number | null>(null);

    const showToast = useCallback((kind: "ok" | "err", text: string) => {
        setToast({ kind, text });
        if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = window.setTimeout(() => setToast(null), 3600);
    }, []);

    const activeChatKey = activeProjectId ?? "__default__";
    const activeMessages = messagesByProject[activeChatKey] ?? [];

    const appendMessages = useCallback((projectKey: string, items: ChatMessage[]) => {
        setMessagesByProject((prev) => ({
            ...prev,
            [projectKey]: [...(prev[projectKey] ?? []), ...items],
        }));
    }, []);

    const markCardConfirmed = useCallback((projectKey: string, messageId: string, note: string) => {
        setMessagesByProject((prev) => ({
            ...prev,
            [projectKey]: (prev[projectKey] ?? []).map((m) =>
                m.id === messageId && m.confirmationCard
                    ? { ...m, confirmationCard: { ...m.confirmationCard, confirmed: true, confirmedNote: note } }
                    : m,
            ),
        }));
    }, []);

    const loadOverview = useCallback(async () => {
        const res = await studioFetch<OverviewSnapshot>("/api/studio/overview");
        if (res.ok && res.data) {
            setOverview(res.data);
        }
    }, []);

    const loadProjects = useCallback(async (): Promise<StudioProject[]> => {
        const res = await studioFetch<{ projects: StudioProject[] }>("/api/studio/projects");
        if (res.ok && res.data) {
            setProjects(res.data.projects);
            return res.data.projects;
        }
        return [];
    }, []);

    const loadWorkspace = useCallback(
        async (
            projectId: string,
            options?: { autoStage?: boolean; seedWelcomeIfEmpty?: boolean },
        ): Promise<WorkspaceSnapshot | null> => {
            setLoadingWorkspace(true);
            try {
                const res = await studioFetch<WorkspaceSnapshot & { ok: boolean }>(
                    `/api/studio/projects/${encodeURIComponent(projectId)}/workspace`,
                );
                if (!res.ok || !res.data) {
                    showToast("err", res.error || "加载项目工作台失败");
                    return null;
                }
                const ws: WorkspaceSnapshot = {
                    project: res.data.project,
                    pipeline: res.data.pipeline,
                    shots: res.data.shots,
                    tasks: res.data.tasks,
                    projectAssetIds: res.data.projectAssetIds,
                    assets: res.data.assets,
                    audioTracks: res.data.audioTracks,
                    exports: res.data.exports,
                    qcRecords: res.data.qcRecords,
                    videoChain: res.data.videoChain,
                    characterVersions: res.data.characterVersions ?? [],
                    shotCharacterVersions: res.data.shotCharacterVersions ?? {},
                };
                setWorkspace(ws);
                if (
                    ws.project.aspectRatio === "9:16" ||
                    ws.project.aspectRatio === "16:9" ||
                    ws.project.aspectRatio === "1:1"
                ) {
                    setAspectRatio(ws.project.aspectRatio);
                }
                if (ws.shots.length > 0) {
                    const storedShot = readStoredActiveShot();
                    setSelectedShotId((prev) => {
                        if (prev && ws.shots.some((s) => s.id === prev)) return prev;
                        if (storedShot && storedShot.projectId === projectId && ws.shots.some((s) => s.id === storedShot.shotId)) {
                            return storedShot.shotId;
                        }
                        return ws.shots[0].id;
                    });
                } else {
                    setSelectedShotId(null);
                }
                if (options?.autoStage) {
                    setFocusedStage(pickInitialStage(ws));
                }
                if (options?.seedWelcomeIfEmpty) {
                    setMessagesByProject((prev) => {
                        if (prev[projectId] && prev[projectId].length > 0) return prev;
                        return { ...prev, [projectId]: [buildWelcomeMessage(ws)] };
                    });
                }
                return ws;
            } finally {
                setLoadingWorkspace(false);
            }
        },
        [showToast],
    );

    useEffect(() => {
        let cancelled = false;
        (async () => {
            const [, list] = await Promise.all([loadOverview(), loadProjects()]);
            if (cancelled) return;
            const savedId = window.localStorage.getItem(STORAGE_KEY_PROJECT);
            const chosen =
                (savedId && list.find((p) => p.id === savedId)) ||
                list.find((p) => (p.shotCount ?? 0) > 0) ||
                list[0] ||
                null;
            if (chosen) {
                setActiveProjectId(chosen.id);
                window.localStorage.setItem(STORAGE_KEY_PROJECT, chosen.id);
                await loadWorkspace(chosen.id, { autoStage: true, seedWelcomeIfEmpty: true });
            } else {
                setLoadingWorkspace(false);
                setMessagesByProject({ __default__: [buildWelcomeMessage(null)] });
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [loadOverview, loadProjects, loadWorkspace]);

    // 持久化当前选中分镜，供提示词库「套用到当前分镜」读取（仅浏览器本地，不发送到外部）
    useEffect(() => {
        if (!activeProjectId || !workspace) return;
        if (!selectedShotId) {
            window.localStorage.removeItem(STORAGE_KEY_ACTIVE_SHOT);
            return;
        }
        const shot = workspace.shots.find((s) => s.id === selectedShotId);
        if (!shot) return;
        window.localStorage.setItem(
            STORAGE_KEY_ACTIVE_SHOT,
            JSON.stringify({
                projectId: activeProjectId,
                shotId: shot.id,
                projectTitle: workspace.project.title,
                shotTitle: shot.title,
                episode: shot.episode,
                scene: shot.scene,
                shot: shot.shot,
                updatedAt: Date.now(),
            } satisfies StoredActiveShot),
        );
    }, [activeProjectId, selectedShotId, workspace]);

    const handleSelectProject = useCallback(
        async (projectId: string) => {
            setActiveProjectId(projectId);
            window.localStorage.setItem(STORAGE_KEY_PROJECT, projectId);
            await loadWorkspace(projectId, { autoStage: true, seedWelcomeIfEmpty: true });
        },
        [loadWorkspace],
    );

    const handleCreateProjectSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!newProjectTitle.trim()) return;
        setCreatingProject(true);
        try {
            const res = await studioFetch<{ project: StudioProject }>("/api/studio/projects", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    title: newProjectTitle.trim(),
                    logline: newProjectLogline.trim(),
                    aspectRatio: newProjectAspect,
                }),
            });
            if (!res.ok || !res.data?.project) {
                showToast("err", res.error || "新建项目失败");
                return;
            }
            const created = res.data.project;
            await loadProjects();
            await loadOverview();
            setNewProjectModalOpen(false);
            setNewProjectTitle("");
            setNewProjectLogline("");
            setActiveProjectId(created.id);
            window.localStorage.setItem(STORAGE_KEY_PROJECT, created.id);
            await loadWorkspace(created.id, { autoStage: true, seedWelcomeIfEmpty: true });
            showToast("ok", `已新建项目《${created.title}》`);
        } finally {
            setCreatingProject(false);
        }
    };

    /** 统一落地「边问边做」响应：问题卡片 / 剧本草案 / 当前阶段确认卡 / 五模式导入 */
    const applyAssistantResult = useCallback(
        async (data: AssistantApiResponse, userMsg: ChatMessage, originKey: string) => {
            const targetProjectId = data.project?.id;
            const assistantMsg: ChatMessage = {
                id: uid("ast"),
                role: "assistant",
                text: data.reply,
                modeLabel: data.modeLabel,
                resumedStageLabel: data.resumedStageLabel,
                questions: data.questions && data.questions.length > 0 ? data.questions : undefined,
                confirmationCard: data.confirmationCard
                    ? {
                          ...data.confirmationCard,
                          pipelineId: data.pipeline?.id,
                          projectId: targetProjectId,
                      }
                    : undefined,
                timestamp: nowTime(),
            };
            setMessagesByProject((prev) => {
                if (targetProjectId && targetProjectId !== originKey) {
                    return {
                        ...prev,
                        [targetProjectId]: [...(prev[targetProjectId] ?? []), userMsg, assistantMsg],
                    };
                }
                const key = targetProjectId ?? originKey;
                return { ...prev, [key]: [...(prev[key] ?? []), assistantMsg] };
            });

            if (targetProjectId && targetProjectId !== activeProjectId) {
                setActiveProjectId(targetProjectId);
                window.localStorage.setItem(STORAGE_KEY_PROJECT, targetProjectId);
            }
            if (data.pipeline && targetProjectId) {
                await Promise.all([loadProjects(), loadOverview()]);
                await loadWorkspace(targetProjectId, { autoStage: false, seedWelcomeIfEmpty: false });
                if (data.resumedStage) setFocusedStage(data.resumedStage);
                setCanvasRevision((r) => r + 1);
            }
            if (data.kind === "intake") {
                if (data.ingestedAssets && data.ingestedAssets.length > 0) {
                    const cats = new Set(data.ingestedAssets.map((a) => a.category));
                    if (cats.has("final_video")) setAssetTab("finals");
                    else if (cats.has("video") || cats.has("bgm") || cats.has("voice") || cats.has("sfx")) setAssetTab("media");
                    else if (cats.has("image")) setAssetTab("images");
                    else setAssetTab("casting");
                }
                showToast("ok", `${data.modeLabel ?? "智能导入"}已接力至「${data.resumedStageLabel ?? "当前阶段"}」`);
            } else if (data.kind === "script_draft") {
                showToast("ok", "剧本草案已生成，请在卡片中确认");
            } else if (data.kind === "stage_card") {
                showToast("ok", `已定位当前阶段：${data.resumedStageLabel ?? "流水线"}`);
            }
        },
        [activeProjectId, loadOverview, loadProjects, loadWorkspace, showToast],
    );

    const handleSendIntake = useCallback(
        async ({ text, files }: { text: string; files: File[] }) => {
            const cleanText = text.trim();
            if (!cleanText && files.length === 0) return;

            const userMsg: ChatMessage = {
                id: uid("usr"),
                role: "user",
                text: cleanText || `已拖入 ${files.length} 个文件进行智能识别`,
                files: files.map((f) => ({ name: f.name, size: f.size })),
                timestamp: nowTime(),
            };
            appendMessages(activeChatKey, [userMsg]);
            setSendingIntake(true);

            try {
                if (files.length > 0) {
                    // 带文件仍走原五模式智能导入（ZIP/剧本/分镜表/素材）
                    const form = new FormData();
                    if (cleanText) form.append("text", cleanText);
                    if (activeProjectId) form.append("projectId", activeProjectId);
                    form.append("aspectRatio", aspectRatio);
                    for (const f of files) {
                        form.append("files", f, f.name);
                    }
                    const res = await studioFetch<IntakeApiResponse>("/api/studio/intake", {
                        method: "POST",
                        body: form,
                    });
                    if (!res.ok || !res.data) {
                        appendMessages(activeChatKey, [
                            {
                                id: uid("err"),
                                role: "assistant",
                                text: `解析未通过：${res.error || "请检查输入内容或文件格式后重试。"}`,
                                timestamp: nowTime(),
                            },
                        ]);
                        showToast("err", res.error || "智能导入失败");
                        return;
                    }
                    const intakeData = res.data;
                    await applyAssistantResult(
                        {
                            ok: true,
                            kind: "intake",
                            reply: intakeData.summary,
                            modeLabel: intakeData.modeLabel,
                            resumedStage: intakeData.resumedStage,
                            resumedStageLabel: intakeData.resumedStageLabel,
                            project: intakeData.project,
                            pipeline: intakeData.pipeline,
                            shots: intakeData.shots,
                            ingestedAssets: intakeData.ingestedAssets,
                            skippedFiles: intakeData.skippedFiles,
                            confirmationCard: intakeData.confirmationCard,
                        },
                        userMsg,
                        activeChatKey,
                    );
                } else {
                    // 纯文本：走「边问边做」对话推进（信息不足先问可点选项，够了出草案/阶段确认卡）
                    const res = await studioFetch<AssistantApiResponse>("/api/studio/assistant/chat", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            text: cleanText,
                            projectId: activeProjectId ?? undefined,
                            conversationId: activeChatKey,
                            aspectRatio,
                        }),
                    });
                    if (!res.ok || !res.data) {
                        appendMessages(activeChatKey, [
                            {
                                id: uid("err"),
                                role: "assistant",
                                text: `没接住这一步：${res.error || "请稍后重试，或检查输入内容。"}`,
                                timestamp: nowTime(),
                            },
                        ]);
                        showToast("err", res.error || "创作助手暂时不可用");
                        return;
                    }
                    await applyAssistantResult(res.data, userMsg, activeChatKey);
                }
            } finally {
                setSendingIntake(false);
            }
        },
        [activeChatKey, activeProjectId, appendMessages, applyAssistantResult, aspectRatio, showToast],
    );

    /** 点击问题卡片里的可点选项：带上 questionId/optionId 提交，原消息收起并继续推进 */
    const handleAnswerOption = useCallback(
        async (messageId: string, question: AssistantQuestion, option: AssistantQuestionOption) => {
            if (sendingIntake) return;
            const userMsg: ChatMessage = {
                id: uid("usr"),
                role: "user",
                text: option.label,
                timestamp: nowTime(),
            };
            setMessagesByProject((prev) => ({
                ...prev,
                [activeChatKey]: [
                    ...(prev[activeChatKey] ?? []).map((m) =>
                        m.id === messageId ? { ...m, questions: undefined, answeredLabel: option.label } : m,
                    ),
                    userMsg,
                ],
            }));
            setSendingIntake(true);
            try {
                const res = await studioFetch<AssistantApiResponse>("/api/studio/assistant/chat", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        text: option.label,
                        projectId: activeProjectId ?? undefined,
                        conversationId: activeChatKey,
                        aspectRatio,
                        option: { questionId: question.id, optionId: option.id },
                    }),
                });
                if (!res.ok || !res.data) {
                    appendMessages(activeChatKey, [
                        {
                            id: uid("err"),
                            role: "assistant",
                            text: `没接住这一步：${res.error || "请再点一次，或直接在输入框里回答。"}`,
                            timestamp: nowTime(),
                        },
                    ]);
                    showToast("err", res.error || "提交选项失败");
                    return;
                }
                await applyAssistantResult(res.data, userMsg, activeChatKey);
            } finally {
                setSendingIntake(false);
            }
        },
        [activeChatKey, activeProjectId, appendMessages, applyAssistantResult, aspectRatio, sendingIntake, showToast],
    );

    /** AI 对话模式：直接把问题送进已配好的 Muse2API 网关渠道，模型回复直接落在左栏对话里。 */
    const handleSendChat = useCallback(
        async (text: string) => {
            const cleanText = text.trim();
            if (!cleanText) return;
            appendMessages(activeChatKey, [
                { id: uid("usr"), role: "user", text: cleanText, timestamp: nowTime() },
            ]);
            setSendingIntake(true);
            try {
                const res = await studioFetch<{ choices?: Array<{ message?: { content?: string } }> }>(
                    "/api/models/agent",
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            groupId: "gateway-default",
                            model: "muse-spark",
                            protocol: "chat-completions",
                            protocolHeaders: {},
                            stream: false,
                            body: { messages: [{ role: "user", content: cleanText }], stream: false },
                        }),
                    },
                );
                const answer = res.ok
                    ? res.data?.choices?.[0]?.message?.content?.trim() || "（模型返回了空内容）"
                    : `模型调用失败：${res.error || "未知错误"}`;
                appendMessages(activeChatKey, [
                    { id: uid("ai"), role: "assistant", text: answer, timestamp: nowTime() },
                ]);
            } finally {
                setSendingIntake(false);
            }
        },
        [activeChatKey, appendMessages],
    );

    const runApproveGate = useCallback(
        async (
            gate: keyof PipelineGates,
            scriptOverride?: Record<string, unknown>,
            explicitPipelineId?: string,
            explicitProjectId?: string,
        ): Promise<WorkspaceSnapshot | null> => {
            const pipelineId = explicitPipelineId || workspace?.pipeline?.id;
            const projectId = explicitProjectId || activeProjectId;
            if (!pipelineId || !projectId) {
                showToast("err", "当前项目尚未创建编排流水线，请先在左侧对话框输入创意或剧本");
                return null;
            }
            setBusyAction(`gate:${gate}`);
            try {
                const res = await studioFetch(`/api/studio/pipelines/${encodeURIComponent(pipelineId)}/approve-gate`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ gate, approved: true, ...(scriptOverride ? { scriptOverride } : {}) }),
                });
                if (!res.ok) {
                    showToast("err", res.error || "门禁确认失败");
                    return null;
                }
                const updated = await loadWorkspace(projectId, { autoStage: false });
                if (gate === "scriptApproved") setFocusedStage(2);
                else if (gate === "castingLocked") setFocusedStage(3);
                else if (gate === "storyboardApproved") setFocusedStage(3);
                else if (gate === "renderApproved") setFocusedStage(4);
                setCanvasRevision((r) => r + 1);
                showToast("ok", "门禁已确认，已进入下一环节");
                return updated;
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadWorkspace, showToast, workspace?.pipeline?.id],
    );

    const runGenerateCasting = useCallback(
        async (explicitPipelineId?: string, explicitProjectId?: string): Promise<WorkspaceSnapshot | null> => {
            const pipelineId = explicitPipelineId || workspace?.pipeline?.id;
            const projectId = explicitProjectId || activeProjectId;
            if (!pipelineId || !projectId) return null;
            setBusyAction("casting");
            try {
                const res = await studioFetch(`/api/studio/pipelines/${encodeURIComponent(pipelineId)}/generate-casting`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({}),
                });
                if (!res.ok) {
                    showToast("err", res.error || "生成定妆参考图失败");
                    return null;
                }
                const updated = await loadWorkspace(projectId, { autoStage: false });
                await loadOverview();
                setFocusedStage(2);
                setAssetTab("casting");
                setCanvasRevision((r) => r + 1);
                showToast("ok", "角色与场景定妆图已生成并入库");
                return updated;
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadOverview, loadWorkspace, showToast, workspace?.pipeline?.id],
    );

    const runBatchImages = useCallback(
        async (explicitPipelineId?: string, explicitProjectId?: string): Promise<WorkspaceSnapshot | null> => {
            const pipelineId = explicitPipelineId || workspace?.pipeline?.id;
            const projectId = explicitProjectId || activeProjectId;
            if (!pipelineId || !projectId) return null;
            setBusyAction("images");
            try {
                // Ensure prerequisite gates are open when user clicks confirm
                const gates = workspace?.pipeline?.gates;
                if (gates && !gates.storyboardApproved) {
                    await studioFetch(`/api/studio/pipelines/${encodeURIComponent(pipelineId)}/approve-gate`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ gate: "storyboardApproved", approved: true }),
                    });
                }
                const res = await studioFetch(`/api/studio/pipelines/${encodeURIComponent(pipelineId)}/run-images`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({}),
                });
                if (!res.ok) {
                    showToast("err", res.error || "批量生成分镜图失败");
                    return null;
                }
                const updated = await loadWorkspace(projectId, { autoStage: false });
                await loadOverview();
                setFocusedStage(3);
                setAssetTab("images");
                setCanvasRevision((r) => r + 1);
                showToast("ok", "分镜关键帧批量生成完成");
                return updated;
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadOverview, loadWorkspace, showToast, workspace?.pipeline?.gates, workspace?.pipeline?.id],
    );

    const runBatchVideos = useCallback(
        async (explicitPipelineId?: string, explicitProjectId?: string): Promise<WorkspaceSnapshot | null> => {
            const pipelineId = explicitPipelineId || workspace?.pipeline?.id;
            const projectId = explicitProjectId || activeProjectId;
            if (!pipelineId || !projectId) return null;
            setBusyAction("run_videos");
            try {
                const gates = workspace?.pipeline?.gates;
                if (gates && !gates.renderApproved) {
                    await studioFetch(`/api/studio/pipelines/${encodeURIComponent(pipelineId)}/approve-gate`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ gate: "renderApproved", approved: true }),
                    });
                }
                const res = await studioFetch(`/api/studio/pipelines/${encodeURIComponent(pipelineId)}/run-videos`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({}),
                });
                if (!res.ok) {
                    showToast("err", res.error || "批量生成分镜视频失败");
                    return null;
                }
                const updated = await loadWorkspace(projectId, { autoStage: false });
                await loadOverview();
                setFocusedStage(4);
                setAssetTab("media");
                setCanvasRevision((r) => r + 1);
                const data = res.data as
                    | { chain?: Array<{ state: string; reason?: string }> }
                    | undefined;
                const chain = data?.chain ?? [];
                const doneCount = chain.filter((s) => s.state === "completed").length;
                const blockedCount = chain.filter((s) => s.state === "blocked").length;
                const failedCount = chain.filter((s) => s.state === "failed").length;
                if (chain.length > 0 && doneCount === 0) {
                    showToast("err", `分镜视频未成功出片：失败 ${failedCount} 镜，下游阻断 ${blockedCount} 镜（未自动继续调用 Provider）`);
                } else {
                    showToast(
                        "ok",
                        `分镜视频批量生成完成：成功 ${doneCount || chain.length} 镜${blockedCount ? `，续接下游阻断 ${blockedCount} 镜` : ""}${
                            failedCount ? `，失败 ${failedCount} 镜` : ""
                        }（已自动写入本地质检记录）`,
                    );
                }
                return updated;
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadOverview, loadWorkspace, showToast, workspace?.pipeline?.gates, workspace?.pipeline?.id],
    );

    const runAssembleVideo = useCallback(
        async (
            options: { bgmAssetId?: string; burnSubtitles: boolean; presetId: string },
            explicitProjectId?: string,
        ): Promise<WorkspaceSnapshot | null> => {
            const projectId = explicitProjectId || activeProjectId;
            if (!projectId || !workspace) return null;
            const clips = workspace.shots
                .map((s) => {
                    const assetId = s.videoAssetId || s.imageAssetId;
                    if (!assetId) return null;
                    return {
                        source: { type: "studio_asset", assetId },
                        duration: Math.max(2, s.durationSec || 4),
                        label: `镜${s.shot} ${s.title}`,
                    };
                })
                .filter((c): c is NonNullable<typeof c> => Boolean(c));

            if (clips.length === 0) {
                showToast("err", "当前没有可合片的分镜图或视频，请先完成第 3 或第 4 阶段");
                return null;
            }

            let cursor = 0;
            const subtitles = options.burnSubtitles
                ? workspace.shots
                      .filter((s) => Boolean(s.videoAssetId || s.imageAssetId))
                      .map((s) => {
                          const dur = Math.max(2, s.durationSec || 4);
                          const item = {
                              startSec: cursor,
                              endSec: cursor + dur - 0.15,
                              text: (s.dialogue || s.title).slice(0, 64),
                          };
                          cursor += dur;
                          return item;
                      })
                      .filter((item) => item.text.trim().length > 0)
                : [];

            setBusyAction("assemble");
            try {
                const body: Record<string, unknown> = {
                    projectId,
                    title: `${workspace.project.title} · 混音成片`,
                    clips,
                    presetId: options.presetId,
                    transition: "fade",
                    transitionDurationSec: 0.4,
                    subtitleMode: options.burnSubtitles && subtitles.length > 0 ? "burn" : "none",
                    subtitles,
                };
                if (options.bgmAssetId) {
                    body.bgm = {
                        source: { type: "studio_asset", assetId: options.bgmAssetId },
                        volume: 0.35,
                        loop: true,
                    };
                }
                const res = await studioFetch("/api/video/export?sync=true", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(body),
                });
                if (!res.ok) {
                    showToast("err", res.error || "FFmpeg 合片失败");
                    return null;
                }
                const updated = await loadWorkspace(projectId, { autoStage: false });
                await loadOverview();
                setFocusedStage(5);
                setAssetTab("finals");
                showToast("ok", "最终成片导出完成，可在中栏或右侧「最终成片」预览下载");
                return updated;
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadOverview, loadWorkspace, showToast, workspace],
    );

    const handleConfirmCard = useCallback(
        async (
            messageId: string,
            action: ConfirmationAction,
            meta: { pipelineId?: string; projectId?: string },
        ) => {
            const targetProjectId = meta.projectId || activeProjectId;
            if (!targetProjectId) return;
            setConfirmingMessageId(messageId);
            try {
                let updated: WorkspaceSnapshot | null = null;
                let note = "已确认执行";

                if (action.type === "approve_gate" && action.gate) {
                    updated = await runApproveGate(action.gate, undefined, meta.pipelineId, targetProjectId);
                    note = `已确认门禁（${action.label}）`;
                } else if (action.type === "generate_casting") {
                    updated = await runGenerateCasting(meta.pipelineId, targetProjectId);
                    note = "定妆参考图已生成";
                } else if (action.type === "run_images") {
                    updated = await runBatchImages(meta.pipelineId, targetProjectId);
                    note = "分镜关键帧已批量生成";
                } else if (action.type === "run_videos") {
                    updated = await runBatchVideos(meta.pipelineId, targetProjectId);
                    note = "分镜视频已批量生成";
                } else if (action.type === "assemble_video") {
                    const presetId =
                        aspectRatio === "16:9"
                            ? "landscape_16_9_hd"
                            : aspectRatio === "1:1"
                              ? "square_1_1"
                              : "portrait_9_16_hd";
                    updated = await runAssembleVideo({ burnSubtitles: true, presetId }, targetProjectId);
                    note = "FFmpeg 成片已导出";
                }

                if (updated) {
                    markCardConfirmed(targetProjectId, messageId, note);
                    const nextCard = buildNextCardFromWorkspace(updated);
                    appendMessages(targetProjectId, [
                        {
                            id: uid("step"),
                            role: "assistant",
                            text: nextCard
                                ? `${note}，中栏流水线与右侧资产抽屉已同步更新。请确认下一步操作：`
                                : `${note}！当前项目 5 个阶段已全部完成，你可以在右侧「最终成片」直接播放或一键下载。`,
                            confirmationCard: nextCard ?? undefined,
                            timestamp: nowTime(),
                        },
                    ]);
                }
            } finally {
                setConfirmingMessageId(null);
            }
        },
        [
            activeProjectId,
            appendMessages,
            aspectRatio,
            markCardConfirmed,
            runApproveGate,
            runAssembleVideo,
            runBatchImages,
            runBatchVideos,
            runGenerateCasting,
        ],
    );

    const handleSaveShot = useCallback(
        async (shotId: string, patch: Partial<StoryboardShot>) => {
            if (!activeProjectId) return;
            setBusyAction(`save:${shotId}`);
            try {
                const res = await studioFetch(
                    `/api/studio/projects/${encodeURIComponent(activeProjectId)}/shots/${encodeURIComponent(shotId)}`,
                    {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(patch),
                    },
                );
                if (!res.ok) {
                    showToast("err", res.error || "保存分镜失败");
                    return;
                }
                await loadWorkspace(activeProjectId, { autoStage: false });
                setCanvasRevision((r) => r + 1);
                showToast("ok", "分镜已保存并同步至无限画布");
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadWorkspace, showToast],
    );

    const handleAddShot = useCallback(async () => {
        if (!activeProjectId || !workspace) return;
        const nextNum = workspace.shots.length + 1;
        setBusyAction("add_shot");
        try {
            const res = await studioFetch(`/api/studio/projects/${encodeURIComponent(activeProjectId)}/shots`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    episode: workspace.pipeline?.episodeNumber ?? 1,
                    scene: 1,
                    shot: nextNum,
                    title: `新分镜 ${nextNum}`,
                    prompt: "中景推进，延续当前项目光影与角色服装一致性",
                    dialogue: "",
                    camera: "中景缓推",
                    durationSec: 4,
                    aspectRatio: workspace.project.aspectRatio,
                }),
            });
            if (!res.ok) {
                showToast("err", res.error || "新增分镜失败");
                return;
            }
            await loadWorkspace(activeProjectId, { autoStage: false });
            setCanvasRevision((r) => r + 1);
            showToast("ok", `已新增镜 ${nextNum}`);
        } finally {
            setBusyAction(null);
        }
    }, [activeProjectId, loadWorkspace, showToast, workspace]);

    const handleRegenerateShot = useCallback(
        async (shotId: string, kind: "image" | "video") => {
            if (!activeProjectId) return;
            setBusyAction(`regen:${shotId}:${kind}`);
            try {
                const res = await studioFetch(
                    `/api/studio/projects/${encodeURIComponent(activeProjectId)}/shots/${encodeURIComponent(shotId)}/regenerate`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ kind }),
                    },
                );
                if (!res.ok) {
                    showToast("err", res.error || "单镜重抽失败");
                    return;
                }
                await loadWorkspace(activeProjectId, { autoStage: false });
                await loadOverview();
                setAssetTab(kind === "video" ? "media" : "images");
                setCanvasRevision((r) => r + 1);
                const data = res.data as
                    | {
                          qc?: { passed: boolean; attemptNo: number; issues?: Array<{ label: string }> } | null;
                          continuation?: { mode: string; fromShotTitle: string } | null;
                      }
                    | undefined;
                if (kind === "video") {
                    const cont = data?.continuation;
                    const qc = data?.qc;
                    let msg = cont
                        ? `续集链续接重抽完成（${cont.mode === "extend" ? "上一镜成片续拍 extend" : "上一镜尾帧作首帧 last_frame"}，续接自「${cont.fromShotTitle}」）`
                        : "单镜视频重抽完成（已固定角色/场景/首帧参考，不承诺 seed 确定性）";
                    if (qc) {
                        msg += qc.passed
                            ? ` · 本地质检通过（第 ${qc.attemptNo} 次尝试）`
                            : ` · 本地质检发现问题：${(qc.issues ?? []).map((i) => i.label).join("、")}（可点击「带反馈重抽」修正）`;
                    }
                    showToast(qc && !qc.passed ? "err" : "ok", msg);
                } else {
                    showToast("ok", "单镜分镜图重绘完成（已固定角色/场景参考）");
                }
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadOverview, loadWorkspace, showToast],
    );

    const handleToggleEpisodeContinuation = useCallback(
        async (episode: number, enabled: boolean, mode?: "extend" | "last_frame") => {
            if (!activeProjectId) return;
            setBusyAction(`continuation:${episode}`);
            try {
                const res = await studioFetch(`/api/studio/projects/${encodeURIComponent(activeProjectId)}/continuation`, {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ episode, enabled, ...(mode ? { mode } : {}) }),
                });
                if (!res.ok) {
                    showToast("err", res.error || "更新整集连续续接失败");
                    return;
                }
                await loadWorkspace(activeProjectId, { autoStage: false });
                setCanvasRevision((r) => r + 1);
                showToast(
                    "ok",
                    enabled
                        ? `第 ${episode} 集已开启整集连续续接（${mode === "last_frame" ? "上一镜尾帧作首帧" : "上一镜成片续拍"}），第 2 镜起自动续接上一镜`
                        : `第 ${episode} 集已关闭整集连续续接`,
                );
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadWorkspace, showToast],
    );

    const handleRunShotQc = useCallback(
        async (shotId: string) => {
            if (!activeProjectId) return;
            setBusyAction(`qc:${shotId}`);
            try {
                const res = await studioFetch(
                    `/api/studio/projects/${encodeURIComponent(activeProjectId)}/shots/${encodeURIComponent(shotId)}/qc`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({}),
                    },
                );
                if (!res.ok) {
                    showToast("err", res.error || "本地质检失败");
                    return;
                }
                const data = res.data as
                    | { record?: { passed: boolean; attemptNo: number; issues?: Array<{ label: string }> } }
                    | undefined;
                await loadWorkspace(activeProjectId, { autoStage: false });
                const rec = data?.record;
                if (rec) {
                    showToast(
                        rec.passed ? "ok" : "err",
                        rec.passed
                            ? `本地质检通过（第 ${rec.attemptNo} 次尝试）：时长/黑场/曝光/模糊/静帧全部达标`
                            : `本地质检未通过（第 ${rec.attemptNo} 次尝试）：${(rec.issues ?? []).map((i) => i.label).join("、")}。可点击「带反馈重抽」按问题修正。`,
                    );
                }
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadWorkspace, showToast],
    );

    const handleFeedbackReroll = useCallback(
        async (shotId: string, options?: { maxRetries?: number; feedback?: string }) => {
            if (!activeProjectId || !workspace) return;
            const shot = workspace.shots.find((s) => s.id === shotId);
            const records = (workspace.qcRecords ?? [])
                .filter((r) => r.shotId === shotId)
                .sort((a, b) => b.attemptNo - a.attemptNo);
            const latest = records[0];
            if (!latest) {
                showToast("err", "请先点击「质检」生成本地质检结果，再带反馈重抽");
                return;
            }
            const labels = latest.issues.map((i) => i.label).join("、") || "未通过";
            const maxRetries = options?.maxRetries ?? workspace.project.memory.qcMaxRetries ?? 1;
            const confirmed = window.confirm(
                `即将调用上游模型重抽「${shot?.title ?? shotId}」的视频，会消耗模型额度。\n\n将把以下质检问题拼入提示词：${labels}\n最多允许带反馈重抽 ${maxRetries} 次，旧版本视频资产保留不覆盖。\n\n确认继续吗？`,
            );
            if (!confirmed) return;
            setBusyAction(`reroll:${shotId}`);
            try {
                const res = await studioFetch(
                    `/api/studio/projects/${encodeURIComponent(activeProjectId)}/shots/${encodeURIComponent(shotId)}/qc-reroll`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            confirm: true,
                            maxRetries,
                            ...(options?.feedback ? { feedback: options.feedback } : {}),
                        }),
                    },
                );
                if (!res.ok) {
                    showToast("err", res.error || "带反馈重抽失败");
                    return;
                }
                const data = res.data as
                    | { qc?: { passed: boolean; attemptNo: number; issues?: Array<{ label: string }> } | null }
                    | undefined;
                await loadWorkspace(activeProjectId, { autoStage: false });
                await loadOverview();
                setCanvasRevision((r) => r + 1);
                const qc = data?.qc;
                if (qc) {
                    showToast(
                        qc.passed ? "ok" : "err",
                        qc.passed
                            ? `带反馈重抽完成，第 ${qc.attemptNo} 次尝试本地质检通过（旧版本资产已保留）`
                            : `带反馈重抽完成，第 ${qc.attemptNo} 次尝试仍有问题：${(qc.issues ?? []).map((i) => i.label).join("、")}（旧版本资产已保留）`,
                    );
                } else {
                    showToast("ok", "带反馈重抽完成（旧版本资产已保留，未覆盖）");
                }
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadOverview, loadWorkspace, showToast, workspace],
    );

    const handleSaveTtsVoice = useCallback(
        async (ttsVoice: string, characterVoices?: Array<{ name: string; voice: string }>) => {
            if (!activeProjectId) return;
            setBusyAction("voice");
            try {
                const res = await studioFetch(`/api/studio/projects/${encodeURIComponent(activeProjectId)}/voice`, {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        ttsVoice: ttsVoice.trim() ? ttsVoice.trim() : null,
                        ...(characterVoices && characterVoices.length > 0 ? { characters: characterVoices } : {}),
                    }),
                });
                if (!res.ok) {
                    showToast("err", res.error || "保存固定 TTS 音色失败");
                    return;
                }
                await loadWorkspace(activeProjectId, { autoStage: false });
                showToast(
                    "ok",
                    ttsVoice.trim()
                        ? `已保存项目固定旁白音色：${ttsVoice.trim()}（整条分镜旁白默认复用同一音色）`
                        : "已保存固定 TTS 音色设置（项目旁白音色已清空，将回退默认音色）",
                );
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadWorkspace, showToast],
    );

    const handleSaveQcMaxRetries = useCallback(
        async (maxRetries: number) => {
            if (!activeProjectId) return;
            setBusyAction("qc-max-retries");
            try {
                const res = await studioFetch(`/api/studio/projects/${encodeURIComponent(activeProjectId)}/voice`, {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ qcMaxRetries: maxRetries }),
                });
                if (!res.ok) {
                    showToast("err", res.error || "保存带反馈重抽重试上限失败");
                    return;
                }
                await loadWorkspace(activeProjectId, { autoStage: false });
                showToast("ok", `带反馈重抽最多重试已设为 ${maxRetries} 次（每次重抽仍需人工确认，不会自动扣额度）`);
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadWorkspace, showToast],
    );

    const handleGenerateNarration = useCallback(
        async (shotId: string) => {
            if (!activeProjectId) return;
            setBusyAction(`narration:${shotId}`);
            try {
                const res = await studioFetch(
                    `/api/studio/projects/${encodeURIComponent(activeProjectId)}/shots/${encodeURIComponent(shotId)}/narration`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({}),
                    },
                );
                if (!res.ok) {
                    showToast("err", res.error || "生成旁白配音失败");
                    return;
                }
                const data = res.data as
                    | { voice?: string; voiceSource?: string; model?: string; text?: string }
                    | undefined;
                const sourceLabel =
                    data?.voiceSource === "project"
                        ? "项目固定旁白音色"
                        : data?.voiceSource === "character"
                          ? "角色固定音色"
                          : data?.voiceSource === "explicit"
                            ? "手动指定"
                            : "默认音色";
                await loadWorkspace(activeProjectId, { autoStage: false });
                await loadOverview();
                setCanvasRevision((r) => r + 1);
                showToast(
                    "ok",
                    `旁白配音已生成并绑定本镜（音色 ${data?.voice ?? "?"} · ${sourceLabel}${data?.model ? ` · ${data.model}` : ""}）`,
                );
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, loadOverview, loadWorkspace, showToast],
    );

    // ─── 角色设计：结构化设定卡 / 三视图定妆 / 版本管理 ───
    const characterApiBase = useCallback(
        (name: string) =>
            `/api/studio/projects/${encodeURIComponent(activeProjectId ?? "")}/characters/${encodeURIComponent(name)}`,
        [activeProjectId],
    );

    const handleSaveCharacterProfile = useCallback(
        async (name: string, patch: CharacterProfilePatch) => {
            if (!activeProjectId) return;
            setBusyAction(`character:${name}`);
            try {
                const res = await studioFetch(characterApiBase(name), {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(patch),
                });
                if (!res.ok) {
                    showToast("err", res.error || "保存角色设定卡失败");
                    return;
                }
                await loadWorkspace(activeProjectId, { autoStage: false });
                setCanvasRevision((r) => r + 1);
                if (patch.unlock) {
                    showToast("ok", `角色「${name}」设定卡已解锁，可继续编辑`);
                } else if (patch.lock) {
                    showToast("ok", `角色「${name}」设定卡已锁定：定妆 / 分镜 / 重绘重抽 / 续集链都会原样引用这 8 项设定`);
                } else if (patch.confirm) {
                    showToast("ok", `角色「${name}」设定卡已确认，可生成三视图定妆`);
                } else {
                    showToast("ok", `角色「${name}」设定卡已保存（修改后需重新确认）`);
                }
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, characterApiBase, loadWorkspace, showToast],
    );

    const handleGenerateCharacterViews = useCallback(
        async (name: string, angles?: CastingAngle[]) => {
            if (!activeProjectId) return;
            setBusyAction(`character:${name}`);
            try {
                const res = await studioFetch(`${characterApiBase(name)}/views`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(angles && angles.length > 0 ? { angles } : {}),
                });
                if (!res.ok) {
                    showToast("err", res.error || "生成三视图定妆失败");
                    return;
                }
                await loadWorkspace(activeProjectId, { autoStage: false });
                setCanvasRevision((r) => r + 1);
                showToast(
                    "ok",
                    angles && angles.length > 0
                        ? `角色「${name}」已重抽 ${angles.length} 个视角（旧版本保留在抽卡历史中）`
                        : `角色「${name}」三视图定妆已生成（正面 / 侧面 / 四分之三侧面，旧版本保留）`,
                );
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, characterApiBase, loadWorkspace, showToast],
    );

    const handleUploadCharacterView = useCallback(
        async (name: string, angle: CastingAngle, file: File) => {
            if (!activeProjectId) return;
            setBusyAction(`character:${name}`);
            try {
                const base64 = await new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => {
                        const raw = String(reader.result ?? "");
                        const idx = raw.indexOf(",");
                        resolve(idx >= 0 ? raw.slice(idx + 1) : raw);
                    };
                    reader.onerror = () => reject(new Error("读取本地图片失败"));
                    reader.readAsDataURL(file);
                });
                const res = await studioFetch(`${characterApiBase(name)}/views/upload`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        angle,
                        filename: file.name,
                        mimeType: file.type || "image/png",
                        base64,
                    }),
                });
                if (!res.ok) {
                    showToast("err", res.error || "上传参考图失败");
                    return;
                }
                await loadWorkspace(activeProjectId, { autoStage: false });
                setCanvasRevision((r) => r + 1);
                showToast("ok", `已上传参考图替换角色「${name}」的该视角（保留为新版本）`);
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, characterApiBase, loadWorkspace, showToast],
    );

    const handleSetCharacterMain = useCallback(
        async (name: string, versionId: string, lock?: boolean) => {
            if (!activeProjectId) return;
            setBusyAction(`character:${name}`);
            try {
                const res = await studioFetch(
                    `${characterApiBase(name)}/versions/${encodeURIComponent(versionId)}/main`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ lock: lock !== false }),
                    },
                );
                if (!res.ok) {
                    showToast("err", res.error || "设置主锚点失败");
                    return;
                }
                await loadWorkspace(activeProjectId, { autoStage: false });
                setCanvasRevision((r) => r + 1);
                showToast("ok", `角色「${name}」已设为主锚点并锁版，引用它的分镜会显示引用版本`);
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, characterApiBase, loadWorkspace, showToast],
    );

    const handleEliminateCharacterVersion = useCallback(
        async (name: string, versionId: string) => {
            if (!activeProjectId) return;
            setBusyAction(`character:${name}`);
            try {
                const res = await studioFetch(
                    `${characterApiBase(name)}/versions/${encodeURIComponent(versionId)}/eliminate`,
                    { method: "POST" },
                );
                if (!res.ok) {
                    showToast("err", res.error || "淘汰版本失败");
                    return;
                }
                await loadWorkspace(activeProjectId, { autoStage: false });
                showToast("ok", `角色「${name}」已淘汰该版本（保留记录，不再作为参考）`);
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, characterApiBase, loadWorkspace, showToast],
    );

    const handleRestoreCharacterVersion = useCallback(
        async (name: string, versionId: string) => {
            if (!activeProjectId) return;
            setBusyAction(`character:${name}`);
            try {
                const res = await studioFetch(
                    `${characterApiBase(name)}/versions/${encodeURIComponent(versionId)}/restore`,
                    { method: "POST" },
                );
                if (!res.ok) {
                    showToast("err", res.error || "恢复版本失败");
                    return;
                }
                await loadWorkspace(activeProjectId, { autoStage: false });
                showToast("ok", `角色「${name}」已恢复该版本为待选`);
            } finally {
                setBusyAction(null);
            }
        },
        [activeProjectId, characterApiBase, loadWorkspace, showToast],
    );

    const handleSyncCanvas = useCallback(async () => {
        if (!activeProjectId) return;
        setBusyAction("sync_canvas");
        try {
            const res = await studioFetch(`/api/studio/projects/${encodeURIComponent(activeProjectId)}/sync-canvas`, {
                method: "POST",
            });
            if (!res.ok) {
                showToast("err", res.error || "同步画布失败");
                return;
            }
            setCanvasRevision((r) => r + 1);
            showToast("ok", "已将当前分镜与资产同步到无限画布");
        } finally {
            setBusyAction(null);
        }
    }, [activeProjectId, showToast]);

    const handleToggleAssetLock = useCallback(
        async (asset: StudioAsset) => {
            const endpoint = asset.locked ? "unlock" : "lock";
            const res = await studioFetch(`/api/studio/assets/${encodeURIComponent(asset.id)}/${endpoint}`, {
                method: "POST",
            });
            if (!res.ok) {
                showToast("err", res.error || "切换锁版状态失败");
                return;
            }
            if (activeProjectId) {
                await loadWorkspace(activeProjectId, { autoStage: false });
            }
            showToast("ok", asset.locked ? `已解锁「${asset.name}」` : `已锁定「${asset.name}」为项目锚点`);
        },
        [activeProjectId, loadWorkspace, showToast],
    );

    const handleReuseAsset = useCallback(
        async (asset: StudioAsset) => {
            if (!activeProjectId) {
                showToast("err", "请先选择一个项目");
                return;
            }
            const res = await studioFetch(`/api/studio/projects/${encodeURIComponent(activeProjectId)}/attach-asset`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    assetId: asset.id,
                    ...(selectedShotId ? { shotId: selectedShotId } : {}),
                }),
            });
            if (!res.ok) {
                showToast("err", res.error || "复用资产到当前工作流失败");
                return;
            }
            await loadWorkspace(activeProjectId, { autoStage: false });
            setCanvasRevision((r) => r + 1);
            showToast("ok", `已将「${asset.name}」接入当前工作流`);
        },
        [activeProjectId, loadWorkspace, selectedShotId, showToast],
    );

    const handleDrawerUploadFiles = useCallback(
        async (files: File[]) => {
            if (files.length === 0) return;
            setUploadingDrawer(true);
            try {
                const form = new FormData();
                form.append("modeHint", "assets");
                if (activeProjectId) form.append("projectId", activeProjectId);
                form.append("aspectRatio", aspectRatio);
                for (const f of files) {
                    form.append("files", f, f.name);
                }
                const res = await studioFetch<IntakeApiResponse>("/api/studio/intake", {
                    method: "POST",
                    body: form,
                });
                if (!res.ok || !res.data) {
                    showToast("err", res.error || "上传资产失败");
                    return;
                }
                const targetId = res.data.project.id;
                if (targetId !== activeProjectId) {
                    setActiveProjectId(targetId);
                    window.localStorage.setItem(STORAGE_KEY_PROJECT, targetId);
                }
                await Promise.all([loadProjects(), loadOverview()]);
                await loadWorkspace(targetId, { autoStage: false });
                showToast("ok", `已入库 ${res.data.ingestedAssets.length} 份新资产`);
            } finally {
                setUploadingDrawer(false);
            }
        },
        [activeProjectId, aspectRatio, loadOverview, loadProjects, loadWorkspace, showToast],
    );

    const handleApplyPromptToShot = useCallback(
        async (promptText: string) => {
            if (!selectedShotId || !workspace) return;
            const shot = workspace.shots.find((s) => s.id === selectedShotId);
            if (!shot) return;
            const merged = shot.prompt ? `${shot.prompt}\n${promptText}` : promptText;
            await handleSaveShot(selectedShotId, { prompt: merged });
        },
        [handleSaveShot, selectedShotId, workspace],
    );

    return (
        <div className="h-screen w-screen flex flex-col overflow-hidden bg-[#f8fafc] text-slate-900">
            <StudioTopBar
                projects={projects}
                activeProjectId={activeProjectId}
                onSelectProject={handleSelectProject}
                onCreateProject={() => setNewProjectModalOpen(true)}
                centerMode={centerMode}
                onChangeCenterMode={setCenterMode}
                overview={overview}
            />

            <div className="flex-1 min-h-0 flex overflow-hidden relative">
                {/* 左栏：WorkBuddy 对话与智能 5 模式导入 */}
                <StudioChatPanel
                    messages={activeMessages}
                    sending={sendingIntake}
                    confirmingMessageId={confirmingMessageId}
                    aspectRatio={aspectRatio}
                    onChangeAspectRatio={setAspectRatio}
                    onSendIntake={handleSendIntake}
                    onAnswerOption={handleAnswerOption}
                    chatMode={chatMode}
                    onChangeChatMode={setChatMode}
                    onSendChat={handleSendChat}
                    onConfirmCard={handleConfirmCard}
                    onClearChat={() =>
                        setMessagesByProject((prev) => ({
                            ...prev,
                            [activeChatKey]: [buildWelcomeMessage(workspace)],
                        }))
                    }
                    selectedShotId={selectedShotId}
                    onApplyPromptToShot={handleApplyPromptToShot}
                />

                {/* 中栏：5 阶段可视流水线 / 一键切换无限画布 */}
                <main className="flex-1 min-w-0 flex flex-col min-h-0 bg-[#f8fafc] relative">
                    {toast && (
                        <div
                            className={`absolute top-3 right-4 z-40 flex items-center gap-2 px-3 py-2 rounded-lg border shadow-md text-xs font-medium transition-all ${
                                toast.kind === "ok"
                                    ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                                    : "bg-rose-50 border-rose-200 text-rose-800"
                            }`}
                        >
                            {toast.kind === "ok" ? (
                                <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-600" />
                            ) : (
                                <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-600" />
                            )}
                            <span>{toast.text}</span>
                            <button
                                type="button"
                                onClick={() => setToast(null)}
                                className="ml-1 opacity-60 hover:opacity-100"
                            >
                                <X className="w-3 h-3" />
                            </button>
                        </div>
                    )}

                    <StudioPipelinePanel
                        centerMode={centerMode}
                        onChangeCenterMode={setCenterMode}
                        workspace={workspace}
                        loading={loadingWorkspace}
                        focusedStage={focusedStage}
                        onSelectStage={setFocusedStage}
                        selectedShotId={selectedShotId}
                        onSelectShot={setSelectedShotId}
                        busyAction={busyAction}
                        canvasRevision={canvasRevision}
                        onSyncCanvas={handleSyncCanvas}
                        onApproveGate={async (gate, scriptOverride) => {
                            await runApproveGate(gate, scriptOverride);
                        }}
                        onGenerateCasting={async () => {
                            await runGenerateCasting();
                        }}
                        onRunBatchImages={async () => {
                            await runBatchImages();
                        }}
                        onRunBatchVideos={async () => {
                            await runBatchVideos();
                        }}
                        onSaveShot={handleSaveShot}
                        onAddShot={handleAddShot}
                        onRegenerateShot={handleRegenerateShot}
                        onToggleAssetLock={handleToggleAssetLock}
                        onAssembleVideo={async (opts) => {
                            await runAssembleVideo(opts);
                        }}
                        onToggleEpisodeContinuation={handleToggleEpisodeContinuation}
                        onRunShotQc={handleRunShotQc}
                        onFeedbackReroll={handleFeedbackReroll}
                        onSaveTtsVoice={handleSaveTtsVoice}
                        onSaveQcMaxRetries={handleSaveQcMaxRetries}
                        onGenerateNarration={handleGenerateNarration}
                        onSaveCharacterProfile={handleSaveCharacterProfile}
                        onGenerateCharacterViews={handleGenerateCharacterViews}
                        onUploadCharacterView={handleUploadCharacterView}
                        onSetCharacterMain={handleSetCharacterMain}
                        onEliminateCharacterVersion={handleEliminateCharacterVersion}
                        onRestoreCharacterVersion={handleRestoreCharacterVersion}
                    />
                </main>

                {/* 右栏：4 标签项目资产抽屉 */}
                <StudioAssetDrawer
                    activeTab={assetTab}
                    onChangeTab={setAssetTab}
                    assets={workspace?.assets ?? []}
                    projectAssetIds={workspace?.projectAssetIds ?? []}
                    exportsList={workspace?.exports ?? []}
                    activeProjectId={activeProjectId}
                    selectedShotId={selectedShotId}
                    onToggleLock={handleToggleAssetLock}
                    onReuseAsset={handleReuseAsset}
                    onUploadFiles={handleDrawerUploadFiles}
                    uploading={uploadingDrawer}
                />
            </div>

            {/* 新建项目轻量弹窗 */}
            {newProjectModalOpen && (
                <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-[1px] flex items-center justify-center p-4">
                    <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-md overflow-hidden">
                        <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
                            <h3 className="text-sm font-semibold text-slate-900">新建短剧 / 视频项目</h3>
                            <button
                                type="button"
                                onClick={() => setNewProjectModalOpen(false)}
                                className="p-1 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>
                        <form onSubmit={handleCreateProjectSubmit} className="p-5 space-y-3.5">
                            <div>
                                <label className="block text-xs font-medium text-slate-700 mb-1">项目名称</label>
                                <input
                                    type="text"
                                    required
                                    value={newProjectTitle}
                                    onChange={(e) => setNewProjectTitle(e.target.value)}
                                    placeholder="例如：霓虹暗潮 · 第一集"
                                    className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
                                />
                            </div>
                            <div>
                                <label className="block text-xs font-medium text-slate-700 mb-1">一句话梗概（可选）</label>
                                <textarea
                                    rows={2}
                                    value={newProjectLogline}
                                    onChange={(e) => setNewProjectLogline(e.target.value)}
                                    placeholder="也可以留空，建好后直接在左侧对话框拖入剧本、分镜或素材包"
                                    className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 resize-none"
                                />
                            </div>
                            <div>
                                <label className="block text-xs font-medium text-slate-700 mb-1">默认画幅</label>
                                <div className="grid grid-cols-3 gap-2">
                                    {(["9:16", "16:9", "1:1"] as const).map((ar) => (
                                        <button
                                            key={ar}
                                            type="button"
                                            onClick={() => setNewProjectAspect(ar)}
                                            className={`py-1.5 rounded-lg border text-xs font-medium transition-colors ${
                                                newProjectAspect === ar
                                                    ? "bg-indigo-600 text-white border-indigo-600"
                                                    : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
                                            }`}
                                        >
                                            {ar === "9:16" ? "9:16 竖屏" : ar === "16:9" ? "16:9 横屏" : "1:1 方形"}
                                        </button>
                                    ))}
                                </div>
                            </div>
                            <div className="flex items-center justify-end gap-2 pt-2">
                                <button
                                    type="button"
                                    onClick={() => setNewProjectModalOpen(false)}
                                    className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-600 hover:bg-slate-50"
                                >
                                    取消
                                </button>
                                <button
                                    type="submit"
                                    disabled={creatingProject || !newProjectTitle.trim()}
                                    className="px-4 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 disabled:opacity-50"
                                >
                                    {creatingProject ? "创建中..." : "创建并进入工作台"}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}
