import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
    ArrowDown,
    ArrowUp,
    Clapperboard,
    ExternalLink,
    Lock,
    Plus,
    RefreshCw,
    Save,
    Trash2,
} from "lucide-react";
import { studioFetch } from "../lib/studio-api";

interface StudioProject {
    id: string;
    canvasProjectId: string;
    title: string;
    logline: string;
    aspectRatio: string;
    updatedAt: string;
}

interface StoryboardShot {
    id: string;
    episode: number;
    scene: number;
    shot: number;
    title: string;
    prompt: string;
    dialogue: string;
    camera: string;
    durationSec: number;
    aspectRatio: string;
    characterAssetIds: string[];
    sceneAssetId: string | null;
    imageAssetId: string | null;
    videoAssetId: string | null;
    status: string;
    sortOrder: number;
}

interface StudioAsset {
    id: string;
    category: string;
    name: string;
    locked: boolean;
    url: string;
}

export default function StoryboardPage() {
    const [projects, setProjects] = useState<StudioProject[]>([]);
    const [activeProjectId, setActiveProjectId] = useState<string>("");
    const [activeProject, setActiveProject] = useState<StudioProject | null>(null);
    const [shots, setShots] = useState<StoryboardShot[]>([]);
    const [assets, setAssets] = useState<StudioAsset[]>([]);
    const [newProjectTitle, setNewProjectTitle] = useState("");
    const [newShotTitle, setNewShotTitle] = useState("");
    const [newShotPrompt, setNewShotPrompt] = useState("");
    const [newShotDialogue, setNewShotDialogue] = useState("");
    const [newShotCamera, setNewShotCamera] = useState("中景推镜头 · 35mm");
    const [newShotDuration, setNewShotDuration] = useState(5);
    const [selectedCharId, setSelectedCharId] = useState("");
    const [selectedSceneId, setSelectedSceneId] = useState("");
    const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);
    const [syncing, setSyncing] = useState(false);

    const loadProjects = useCallback(async () => {
        const [pRes, aRes] = await Promise.all([
            studioFetch<{ projects: StudioProject[] }>("/api/studio/projects"),
            studioFetch<{ assets: StudioAsset[] }>("/api/studio/assets"),
        ]);
        if (aRes.ok && aRes.data) setAssets(aRes.data.assets);
        if (pRes.ok && pRes.data) {
            setProjects(pRes.data.projects);
            if (!activeProjectId && pRes.data.projects.length > 0) {
                setActiveProjectId(pRes.data.projects[0].id);
            }
        }
    }, [activeProjectId]);

    const loadStoryboard = useCallback(async (projectId: string) => {
        if (!projectId) return;
        const res = await studioFetch<{ project: StudioProject; shots: StoryboardShot[] }>(
            `/api/studio/projects/${encodeURIComponent(projectId)}/storyboard`,
        );
        if (res.ok && res.data) {
            setActiveProject(res.data.project);
            setShots(res.data.shots);
        }
    }, []);

    useEffect(() => {
        void loadProjects();
    }, [loadProjects]);

    useEffect(() => {
        if (activeProjectId) void loadStoryboard(activeProjectId);
    }, [activeProjectId, loadStoryboard]);

    const createProject = async () => {
        const title = newProjectTitle.trim() || `短片分镜项目 ${projects.length + 1}`;
        const res = await studioFetch<{ project: StudioProject }>("/api/studio/projects", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title, aspectRatio: "9:16" }),
        });
        if (res.ok && res.data?.project) {
            setNewProjectTitle("");
            setNotice({ type: "ok", text: `已创建项目「${res.data.project.title}」并建立 1:1 关联原生画布。` });
            await loadProjects();
            setActiveProjectId(res.data.project.id);
        } else {
            setNotice({ type: "err", text: res.error || "创建项目失败" });
        }
    };

    const addShot = async () => {
        if (!activeProjectId) return;
        const res = await studioFetch<{ shot: StoryboardShot }>(
            `/api/studio/projects/${encodeURIComponent(activeProjectId)}/shots`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    episode: 1,
                    scene: 1,
                    shot: shots.length + 1,
                    title: newShotTitle.trim() || `镜 ${shots.length + 1}`,
                    prompt: newShotPrompt.trim() || "电影级广角镜头，光影层次清晰",
                    dialogue: newShotDialogue.trim(),
                    camera: newShotCamera,
                    durationSec: newShotDuration,
                    aspectRatio: activeProject?.aspectRatio || "9:16",
                    characterAssetIds: selectedCharId ? [selectedCharId] : [],
                    sceneAssetId: selectedSceneId || null,
                }),
            },
        );
        if (res.ok) {
            setNewShotTitle("");
            setNewShotPrompt("");
            setNewShotDialogue("");
            setNotice({ type: "ok", text: "分镜已添加并自动同步投影到原生无限画布节点。" });
            await loadStoryboard(activeProjectId);
        } else {
            setNotice({ type: "err", text: res.error || "添加分镜失败" });
        }
    };

    const reorder = async (index: number, delta: -1 | 1) => {
        const next = index + delta;
        if (next < 0 || next >= shots.length || !activeProjectId) return;
        const copy = [...shots];
        const [moved] = copy.splice(index, 1);
        copy.splice(next, 0, moved);
        setShots(copy);
        await studioFetch(`/api/studio/projects/${encodeURIComponent(activeProjectId)}/shots/reorder`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ shotIds: copy.map((s) => s.id) }),
        });
        setNotice({ type: "ok", text: "分镜顺序已更新并同步刷新画布连线。" });
    };

    const removeShot = async (shotId: string) => {
        if (!activeProjectId) return;
        await studioFetch(`/api/studio/projects/${encodeURIComponent(activeProjectId)}/shots/${encodeURIComponent(shotId)}`, {
            method: "DELETE",
        });
        await loadStoryboard(activeProjectId);
    };

    const syncToCanvas = async () => {
        if (!activeProjectId) return;
        setSyncing(true);
        const res = await studioFetch<{ nodeCount: number; edgeCount: number }>(
            `/api/studio/projects/${encodeURIComponent(activeProjectId)}/sync-canvas`,
            { method: "POST" },
        );
        setSyncing(false);
        if (res.ok && res.data) {
            setNotice({
                type: "ok",
                text: `已将分镜道双向投影至原生无限画布（${res.data.nodeCount} 个节点，${res.data.edgeCount} 条 @Image 依赖连线）。`,
            });
        }
    };

    const characters = assets.filter((a) => a.category === "character");
    const scenes = assets.filter((a) => a.category === "scene");
    const assetMap = new Map(assets.map((a) => [a.id, a]));

    return (
        <div className="h-full overflow-y-auto bg-zinc-50/70 px-6 py-6 text-zinc-900">
            <div className="mx-auto max-w-6xl space-y-5">
                <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-200 bg-white p-5">
                    <div>
                        <h1 className="inline-flex items-center gap-2 text-lg font-semibold text-zinc-950">
                            <Clapperboard className="h-5 w-5 text-indigo-600" />
                            分镜道 · 画布双向投影视图
                        </h1>
                        <p className="mt-1 text-xs text-zinc-600">
                            分镜道与无限画布共享同一份 SQLite 项目源数据：按「集 / 场 / 镜」顺序管理镜头，画布节点编辑与分镜道调整实时双向对齐。
                        </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        {activeProject && (
                            <>
                                <button
                                    onClick={() => void syncToCanvas()}
                                    disabled={syncing}
                                    className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                                >
                                    <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
                                    立即同步画布投影
                                </button>
                                <Link
                                    to={`/canvas/${encodeURIComponent(activeProject.canvasProjectId)}`}
                                    className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-950 px-3.5 py-2 text-xs font-medium text-white hover:bg-zinc-800"
                                >
                                    <ExternalLink className="h-3.5 w-3.5" />
                                    在无限画布中打开
                                </Link>
                            </>
                        )}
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

                {/* 项目切换 + 新建项目 */}
                <section className="flex flex-wrap items-center gap-3 rounded-2xl border border-zinc-200 bg-white p-4">
                    <select
                        value={activeProjectId}
                        onChange={(e) => setActiveProjectId(e.target.value)}
                        className="min-w-56 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-900"
                    >
                        {projects.length === 0 && <option value="">暂无项目，请先新建或从创作编排生成</option>}
                        {projects.map((p) => (
                            <option key={p.id} value={p.id}>
                                {p.title} ({p.aspectRatio})
                            </option>
                        ))}
                    </select>
                    <div className="flex flex-1 items-center gap-2">
                        <input
                            value={newProjectTitle}
                            onChange={(e) => setNewProjectTitle(e.target.value)}
                            placeholder="新分镜项目名称..."
                            className="flex-1 rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                        />
                        <button
                            onClick={() => void createProject()}
                            className="inline-flex items-center gap-1 rounded-lg border border-zinc-300 bg-zinc-50 px-3 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-100"
                        >
                            <Plus className="h-3.5 w-3.5" />
                            新建分镜项目
                        </button>
                    </div>
                </section>

                {/* 新增镜头表单 */}
                {activeProject && (
                    <section className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-4">
                        <div className="text-xs font-semibold text-zinc-800">新增分镜镜头（自动写入画布节点与 @Image 连线）</div>
                        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-4">
                            <input
                                value={newShotTitle}
                                onChange={(e) => setNewShotTitle(e.target.value)}
                                placeholder="镜头标题（如：雨巷开场定调）"
                                className="rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                            />
                            <input
                                value={newShotCamera}
                                onChange={(e) => setNewShotCamera(e.target.value)}
                                placeholder="景别与运镜"
                                className="rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                            />
                            <select
                                value={selectedCharId}
                                onChange={(e) => setSelectedCharId(e.target.value)}
                                className="rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs"
                            >
                                <option value="">绑定锁定角色 (@Image1)...</option>
                                {characters.map((c) => (
                                    <option key={c.id} value={c.id}>
                                        {c.locked ? "🔒 " : ""}
                                        {c.name}
                                    </option>
                                ))}
                            </select>
                            <select
                                value={selectedSceneId}
                                onChange={(e) => setSelectedSceneId(e.target.value)}
                                className="rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs"
                            >
                                <option value="">绑定场景参考 (@Image2)...</option>
                                {scenes.map((s) => (
                                    <option key={s.id} value={s.id}>
                                        {s.name}
                                    </option>
                                ))}
                            </select>
                        </div>
                        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-4">
                            <input
                                value={newShotPrompt}
                                onChange={(e) => setNewShotPrompt(e.target.value)}
                                placeholder="分镜画面提示词（支持 @Image1 / [图1] 绑定角色）"
                                className="md:col-span-2 rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                            />
                            <input
                                value={newShotDialogue}
                                onChange={(e) => setNewShotDialogue(e.target.value)}
                                placeholder="对白 / 字幕文案"
                                className="rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                            />
                            <div className="flex items-center gap-2">
                                <input
                                    type="number"
                                    min={1}
                                    max={15}
                                    value={newShotDuration}
                                    onChange={(e) => setNewShotDuration(Number(e.target.value) || 5)}
                                    className="w-20 rounded-lg border border-zinc-200 px-2.5 py-2 text-xs"
                                />
                                <span className="text-xs text-zinc-500">秒</span>
                                <button
                                    onClick={() => void addShot()}
                                    className="ml-auto inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-500"
                                >
                                    <Save className="h-3.5 w-3.5" />
                                    加入分镜道
                                </button>
                            </div>
                        </div>
                    </section>
                )}

                {/* 分镜轨道列表 */}
                <section className="space-y-3">
                    {shots.length === 0 ? (
                        <div className="rounded-2xl border border-dashed border-zinc-300 bg-white p-10 text-center text-xs text-zinc-500">
                            当前项目暂无分镜。可在上方手动新增镜头，或前往「创作编排」由一句话自动生成完整分镜表。
                        </div>
                    ) : (
                        shots.map((s, idx) => {
                            const imgAsset = s.imageAssetId ? assetMap.get(s.imageAssetId) : undefined;
                            const vidAsset = s.videoAssetId ? assetMap.get(s.videoAssetId) : undefined;
                            return (
                                <div key={s.id} className="grid grid-cols-1 gap-4 rounded-2xl border border-zinc-200 bg-white p-4 md:grid-cols-12">
                                    <div className="md:col-span-3 space-y-2">
                                        <div className="flex items-center justify-between">
                                            <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                                                E{s.episode} · 场{s.scene} · 镜{s.shot}
                                            </span>
                                            <span className="text-[11px] text-zinc-500">{s.durationSec}s · {s.aspectRatio}</span>
                                        </div>
                                        {vidAsset ? (
                                            <video src={vidAsset.url} controls className="h-32 w-full rounded-lg bg-black object-cover" />
                                        ) : imgAsset ? (
                                            <img src={imgAsset.url} alt={s.title} className="h-32 w-full rounded-lg border border-zinc-200 object-cover" />
                                        ) : (
                                            <div className="flex h-32 items-center justify-center rounded-lg border border-dashed border-zinc-200 bg-zinc-50 text-[11px] text-zinc-400">
                                                待生成关键帧 / 视频
                                            </div>
                                        )}
                                    </div>

                                    <div className="md:col-span-7 space-y-2">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <h3 className="text-sm font-semibold text-zinc-950">{s.title}</h3>
                                            <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-600">{s.camera}</span>
                                            <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] text-emerald-700">{s.status}</span>
                                        </div>
                                        <p className="rounded-lg bg-zinc-50 p-2.5 text-xs leading-5 text-zinc-700">{s.prompt}</p>
                                        {s.dialogue && (
                                            <div className="text-xs text-zinc-600">
                                                <span className="font-medium text-zinc-800">对白/字幕：</span>
                                                {s.dialogue}
                                            </div>
                                        )}
                                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                                            {s.characterAssetIds.map((cid, i) => {
                                                const ca = assetMap.get(cid);
                                                return (
                                                    <span
                                                        key={cid}
                                                        className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] text-emerald-800"
                                                    >
                                                        {ca?.locked && <Lock className="h-3 w-3" />}
                                                        @Image{i + 1}: {ca?.name || cid}
                                                    </span>
                                                );
                                            })}
                                            {s.sceneAssetId && (
                                                <span className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] text-sky-800">
                                                    场景: {assetMap.get(s.sceneAssetId)?.name || s.sceneAssetId}
                                                </span>
                                            )}
                                        </div>
                                    </div>

                                    <div className="flex flex-row items-center justify-end gap-1.5 md:col-span-2 md:flex-col md:items-end md:justify-between">
                                        <div className="flex items-center gap-1">
                                            <button
                                                onClick={() => void reorder(idx, -1)}
                                                disabled={idx === 0}
                                                className="rounded-lg border border-zinc-200 p-1.5 text-zinc-600 hover:bg-zinc-50 disabled:opacity-40"
                                                title="上移镜头"
                                            >
                                                <ArrowUp className="h-3.5 w-3.5" />
                                            </button>
                                            <button
                                                onClick={() => void reorder(idx, 1)}
                                                disabled={idx === shots.length - 1}
                                                className="rounded-lg border border-zinc-200 p-1.5 text-zinc-600 hover:bg-zinc-50 disabled:opacity-40"
                                                title="下移镜头"
                                            >
                                                <ArrowDown className="h-3.5 w-3.5" />
                                            </button>
                                            <button
                                                onClick={() => void removeShot(s.id)}
                                                className="rounded-lg border border-rose-200 p-1.5 text-rose-600 hover:bg-rose-50"
                                                title="删除镜头"
                                            >
                                                <Trash2 className="h-3.5 w-3.5" />
                                            </button>
                                        </div>
                                        {vidAsset && (
                                            <Link
                                                to="/video-studio"
                                                className="text-[11px] font-medium text-indigo-600 hover:underline"
                                            >
                                                送入合片台 →
                                            </Link>
                                        )}
                                    </div>
                                </div>
                            );
                        })
                    )}
                </section>
            </div>
        </div>
    );
}
