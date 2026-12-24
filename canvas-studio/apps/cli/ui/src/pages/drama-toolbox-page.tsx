import { useCallback, useEffect, useState } from "react";
import {
    AlertTriangle,
    CheckCircle2,
    ClipboardCheck,
    Download,
    FileText,
    Image as ImageIcon,
    Layers,
    Lock,
    Mic,
    Plus,
    RefreshCw,
    ShieldAlert,
    Sparkles,
    Volume2,
} from "lucide-react";

type TabKey = "scenes" | "covers" | "pack" | "todos" | "voices";

interface SceneVersion {
    id: number;
    version: number;
    asset_id: string;
    note: string;
    status: string;
}

interface SceneCard {
    id: number;
    name: string;
    location: string;
    time_of_day: string;
    lighting: string;
    mood: string;
    description: string;
    locked: SceneVersion | null;
    history: SceneVersion[];
    bound_shot_ids: number[];
}

interface ShotSummary {
    id: number;
    shot_no: number;
    description: string;
    dialogue: string;
    character_name: string;
    status: string;
    ref_asset_id: string;
    scene_binding: { scene_name: string; scene_version: number | null; include_scene: number } | null;
    composed_prompt: string;
}

interface CoverItem {
    id: number;
    project_id: number;
    episode: number;
    asset_id: string;
    size_name: string;
    title: string;
    background_source: string;
    preview_url: string;
}

interface TodoItem {
    id: number;
    title: string;
    project_id: number | null;
    episode: number | null;
    shot_id: number | null;
    gate: string;
    gate_label?: string;
    assignee: string;
    due_text: string;
    overdue: boolean;
    status: string;
    note: string;
}

interface VoiceVersion {
    id: number;
    version: number;
    voice_id: string;
    tts_provider: string;
    reference_asset_id: string;
    authorization?: string;
    reference_text?: string;
    provider_type?: string;
    status: string;
    note: string;
}

interface VoiceProfile {
    id: number;
    character_name: string;
    age: string;
    pitch: string;
    pace: string;
    accent: string;
    emotion_baseline: string;
    description: string;
    locked: VoiceVersion | null;
    history: VoiceVersion[];
}

interface TtsPlanItem {
    shot_id: number;
    character: string;
    dialogue: string;
    mode: string;
    voice_id?: string;
    voice_version?: number;
    tts_provider?: string;
    note: string;
}

export default function DramaToolboxPage() {
    const [tab, setTab] = useState<TabKey>("scenes");
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [busy, setBusy] = useState(false);

    // Scenes state
    const [scenes, setScenes] = useState<SceneCard[]>([]);
    const [shots, setShots] = useState<ShotSummary[]>([]);
    const [sceneName, setSceneName] = useState("");
    const [sceneLoc, setSceneLoc] = useState("");
    const [sceneTime, setSceneTime] = useState("");
    const [sceneLight, setSceneLight] = useState("");
    const [sceneMood, setSceneMood] = useState("");
    const [sceneDesc, setSceneDesc] = useState("");
    const [bindShotId, setBindShotId] = useState<number>(1);
    const [bindSceneName, setBindSceneName] = useState<string>("");
    const [bindInclude, setBindInclude] = useState(true);
    const [bindApplyRef, setBindApplyRef] = useState(false);

    // Covers state
    const [covers, setCovers] = useState<CoverItem[]>([]);
    const [coverTitle, setCoverTitle] = useState("便利店门口的平安果");
    const [coverSubtitle, setCoverSubtitle] = useState("平安夜特别篇 · 竖屏封面");
    const [coverSize, setCoverSize] = useState<"vertical_9_16" | "square_1_1">("vertical_9_16");
    const [coverPrompt, setCoverPrompt] = useState("冬夜雪景便利店暖光街头");

    // Prompt pack state
    const [packData, setPackData] = useState<{
        pack: Record<string, unknown>;
        markdown: string;
        validation: { ok: boolean; problems: string[]; shots: number; episode: number };
    } | null>(null);

    // Todos state
    const [todos, setTodos] = useState<{ todos: TodoItem[]; pending: number; overdue: number }>({
        todos: [],
        pending: 0,
        overdue: 0,
    });
    const [todoTitle, setTodoTitle] = useState("");
    const [todoAssignee, setTodoAssignee] = useState("Alejandro");
    const [todoGate, setTodoGate] = useState("");
    const [todoNote, setTodoNote] = useState("");

    // Voices state
    const [voices, setVoices] = useState<VoiceProfile[]>([]);
    const [ttsPlan, setTtsPlan] = useState<TtsPlanItem[]>([]);
    const [vChar, setVChar] = useState("林辰");
    const [vRefText, setVRefText] = useState("放心吧，这颗平安果我一直留着。");
    const [vAuth, setVAuth] = useState("fictional");
    const [vAge, setVAge] = useState("24岁青年男性");
    const [vPitch, setVPitch] = useState("中低音沉稳");
    const [vPace, setVPace] = useState("自然舒缓");
    const [vEmotion, setVEmotion] = useState("温和坚定");
    const [synthChar, setSynthChar] = useState("小满");
    const [synthText, setSynthText] = useState("平安夜这么冷，你总算来了。");
    const [synthAudio, setSynthAudio] = useState<{ audio_url: string; voice_id: string; note: string; asset_id: string } | null>(null);

    const loadTab = useCallback(async (active: TabKey) => {
        setError("");
        try {
            if (active === "scenes") {
                const res = await fetch("/api/muse-py/ext/features/scenes?project_id=1&episode=1");
                const data = await res.json();
                if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
                setScenes(data.scenes || []);
                setShots(data.shots || []);
                if (data.scenes?.length && !bindSceneName) setBindSceneName(data.scenes[0].name);
            } else if (active === "covers") {
                const res = await fetch("/api/muse-py/ext/features/covers");
                const data = await res.json();
                if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
                setCovers(data.covers || []);
            } else if (active === "pack") {
                const res = await fetch("/api/muse-py/ext/features/prompt-pack?project_id=1&episode=1");
                const data = await res.json();
                if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
                setPackData(data);
            } else if (active === "todos") {
                const res = await fetch("/api/muse-py/todos");
                const data = await res.json();
                if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
                setTodos(data);
            } else if (active === "voices") {
                const res = await fetch("/api/muse-py/ext/features/voices?project_id=1&episode=1");
                const data = await res.json();
                if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
                setVoices(data.profiles || []);
                setTtsPlan(data.dialogue_tts_plan || []);
                if (data.profiles?.length) setSynthChar(data.profiles[0].character_name);
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    }, [bindSceneName]);

    useEffect(() => {
        void loadTab(tab);
    }, [tab, loadTab]);

    const createScene = async () => {
        if (!sceneName.trim()) return setError("请填写场景卡名称");
        setBusy(true);
        setError("");
        try {
            const res = await fetch("/api/muse-py/ext/features/scenes", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    name: sceneName,
                    location: sceneLoc,
                    time_of_day: sceneTime,
                    lighting: sceneLight,
                    mood: sceneMood,
                    description: sceneDesc,
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            setSceneName("");
            setSceneLoc("");
            setSceneTime("");
            setSceneLight("");
            setSceneMood("");
            setSceneDesc("");
            setNotice(`已创建场景卡「${data.scene.name}」`);
            await loadTab("scenes");
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const lockSceneVersion = async (name: string) => {
        setBusy(true);
        setError("");
        try {
            const res = await fetch("/api/muse-py/ext/features/scenes/lock", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name, note: `界面锁定换版 (${new Date().toLocaleTimeString("zh-CN")})` }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            setNotice(`场景卡「${name}」已锁定 v${data.scene.locked?.version}（旧版本自动保留为 superseded）`);
            await loadTab("scenes");
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const bindSceneToShot = async () => {
        if (!bindSceneName) return setError("请先选择场景卡");
        setBusy(true);
        setError("");
        try {
            const res = await fetch("/api/muse-py/ext/features/scenes/bind", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    shot_id: bindShotId,
                    scene_name: bindSceneName,
                    include_scene: bindInclude,
                    apply_ref_asset: bindApplyRef,
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            setNotice(
                `已将场景「${bindSceneName}」绑定到镜头 #${bindShotId}（镜头状态：${data.binding.shot_status}${
                    data.binding.applied_ref_asset_id ? ` · 已套用场景参考资产 ${data.binding.applied_ref_asset_id}` : ""
                }）`,
            );
            await loadTab("scenes");
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const generateCover = async () => {
        setBusy(true);
        setError("");
        try {
            const res = await fetch("/api/muse-py/ext/features/covers", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    project_id: 1,
                    episode: 1,
                    title: coverTitle,
                    subtitle: coverSubtitle,
                    size_name: coverSize,
                    generated_prompt: coverPrompt,
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            setCovers(data.covers || []);
            setNotice(`PIL 封面已合成并入资产库（${data.cover.width}×${data.cover.height}，资产 ID: ${data.cover.asset_id}）`);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const createTodo = async () => {
        if (!todoTitle.trim()) return setError("请填写待确认事项标题");
        setBusy(true);
        setError("");
        try {
            const res = await fetch("/api/muse-py/todos", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    title: todoTitle,
                    assignee: todoAssignee,
                    project_id: 1,
                    episode: 1,
                    gate: todoGate,
                    note: todoNote,
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            setTodoTitle("");
            setTodoNote("");
            setNotice("已创建待确认指派事项");
            await loadTab("todos");
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const decideTodo = async (id: number, status: "approved" | "rejected") => {
        setBusy(true);
        setError("");
        try {
            const res = await fetch(`/api/muse-py/todos/${id}/decide`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ status, note: status === "approved" ? "工作台人工批准" : "工作台人工驳回" }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            setNotice(`事项 #${id} 已拍板：${status}`);
            await loadTab("todos");
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const enrollVoice = async () => {
        setBusy(true);
        setError("");
        setNotice("");
        try {
            const res = await fetch("/api/muse-py/ext/features/voices/enroll", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    character_name: vChar,
                    reference_text: vRefText,
                    authorization: vAuth,
                    provider_type: "mock",
                    use_demo_ref_audio: true,
                    age: vAge,
                    pitch: vPitch,
                    pace: vPace,
                    accent: "普通话",
                    emotion_baseline: vEmotion,
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            setVoices(data.overview?.profiles || []);
            setTtsPlan(data.overview?.dialogue_tts_plan || []);
            setNotice(
                `角色「${vChar}」克隆授权校验通过（${data.enrolled.authorization_label}），锁定 voice_id=${data.enrolled.locked?.voice_id}`,
            );
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const synthesizeVoice = async () => {
        setBusy(true);
        setError("");
        try {
            const res = await fetch("/api/muse-py/ext/features/voices/synthesize", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    character_name: synthChar,
                    text: synthText,
                    emotion: "温柔克制",
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            setSynthAudio(data.synthesis);
            setNotice(`已用锁定音色 ${data.synthesis.voice_id} 合成对白并入资产库 (${data.synthesis.asset_id})`);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const tabs: Array<{ key: TabKey; label: string; icon: typeof Layers }> = [
        { key: "scenes", label: "场景卡与拼词", icon: Layers },
        { key: "covers", label: "封面生成 (PIL)", icon: ImageIcon },
        { key: "pack", label: "每集提示词包", icon: FileText },
        { key: "todos", label: `待确认指派${todos.pending ? ` (${todos.pending})` : ""}`, icon: ClipboardCheck },
        { key: "voices", label: "声音锁定与克隆授权", icon: Mic },
    ];

    return (
        <div className="h-full overflow-y-auto bg-zinc-50/70 px-6 py-6 text-zinc-900">
            <div className="mx-auto max-w-6xl space-y-5">
                {/* Header */}
                <div className="flex flex-wrap items-start justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2">
                            <Sparkles className="h-5 w-5 text-amber-600" />
                            <h1 className="text-xl font-semibold tracking-tight">短剧工具箱</h1>
                            <span className="rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-800">
                                Python features/ 实时驱动
                            </span>
                        </div>
                        <p className="mt-1 text-sm text-zinc-500">
                            统一接入场景卡锁版与拼词、本地 PIL 封面排版渲染、每集 Markdown/JSON 提示词包回读校验、四道确认门待办指派，以及强制授权门控的声音锁定/克隆接口。
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={() => void loadTab(tab)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-sm font-medium text-zinc-700 hover:bg-zinc-50"
                    >
                        <RefreshCw className="h-4 w-4" />
                        刷新当前页签
                    </button>
                </div>

                {/* Tab bar */}
                <div className="flex flex-wrap gap-2 border-b border-zinc-200 pb-3">
                    {tabs.map((t) => {
                        const Icon = t.icon;
                        const active = tab === t.key;
                        return (
                            <button
                                key={t.key}
                                type="button"
                                onClick={() => {
                                    setNotice("");
                                    setError("");
                                    setTab(t.key);
                                }}
                                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-medium transition ${
                                    active
                                        ? "bg-zinc-900 text-white shadow-xs"
                                        : "border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
                                }`}
                            >
                                <Icon className="h-4 w-4" />
                                {t.label}
                            </button>
                        );
                    })}
                </div>

                {error && (
                    <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                        <span>{error}</span>
                    </div>
                )}
                {notice && (
                    <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                        <span>{notice}</span>
                    </div>
                )}

                {/* TAB 1: SCENE CARDS */}
                {tab === "scenes" && (
                    <div className="space-y-4">
                        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                            <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                                <h2 className="text-sm font-semibold">新建场景卡</h2>
                                <div className="mt-3 grid grid-cols-2 gap-2.5">
                                    <input
                                        value={sceneName}
                                        onChange={(e) => setSceneName(e.target.value)}
                                        placeholder="场景名（如 地铁站出口雪夜）"
                                        className="col-span-2 rounded-lg border border-zinc-200 px-3 py-1.5 text-sm"
                                    />
                                    <input value={sceneLoc} onChange={(e) => setSceneLoc(e.target.value)} placeholder="地点" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                    <input value={sceneTime} onChange={(e) => setSceneTime(e.target.value)} placeholder="时间（如 深夜）" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                    <input value={sceneLight} onChange={(e) => setSceneLight(e.target.value)} placeholder="光线（如 暖黄招牌光）" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                    <input value={sceneMood} onChange={(e) => setSceneMood(e.target.value)} placeholder="氛围" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                    <input
                                        value={sceneDesc}
                                        onChange={(e) => setSceneDesc(e.target.value)}
                                        placeholder="场景细节补充描述"
                                        className="col-span-2 rounded-lg border border-zinc-200 px-3 py-1.5 text-sm"
                                    />
                                </div>
                                <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void createScene()}
                                    className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-zinc-800 disabled:opacity-50"
                                >
                                    <Plus className="h-4 w-4" />
                                    创建场景卡
                                </button>
                            </div>

                            <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                                <h2 className="text-sm font-semibold">绑定场景卡到镜头 & 实例化拼词</h2>
                                <p className="mt-0.5 text-xs text-zinc-500">
                                    勾选「作为必须参考图来源」后，可将场景锁定参考图绑定到处于 <code>blocked</code> 的镜头以显式放行。
                                </p>
                                <div className="mt-3 grid grid-cols-2 gap-2.5">
                                    <label className="text-xs text-zinc-600">
                                        选择镜头
                                        <select
                                            value={bindShotId}
                                            onChange={(e) => setBindShotId(Number(e.target.value))}
                                            className="mt-1 w-full rounded-lg border border-zinc-200 px-2.5 py-1.5 text-sm text-zinc-900"
                                        >
                                            {shots.map((s) => (
                                                <option key={s.id} value={s.id}>
                                                    镜头 #{s.id}（{s.status}）{s.description.slice(0, 14)}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                    <label className="text-xs text-zinc-600">
                                        选择场景卡
                                        <select
                                            value={bindSceneName}
                                            onChange={(e) => setBindSceneName(e.target.value)}
                                            className="mt-1 w-full rounded-lg border border-zinc-200 px-2.5 py-1.5 text-sm text-zinc-900"
                                        >
                                            {scenes.map((sc) => (
                                                <option key={sc.id} value={sc.name}>
                                                    {sc.name} {sc.locked ? `(v${sc.locked.version})` : "(未锁定)"}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                </div>
                                <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-zinc-700">
                                    <label className="flex items-center gap-1.5">
                                        <input type="checkbox" checked={bindInclude} onChange={(e) => setBindInclude(e.target.checked)} />
                                        拼词包含场景片段
                                    </label>
                                    <label className="flex items-center gap-1.5">
                                        <input type="checkbox" checked={bindApplyRef} onChange={(e) => setBindApplyRef(e.target.checked)} />
                                        显式套用场景参考图 (apply_ref_asset)
                                    </label>
                                </div>
                                <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void bindSceneToShot()}
                                    className="mt-3 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                                >
                                    执行绑定并刷新拼词
                                </button>
                            </div>
                        </div>

                        {/* Scene Card list */}
                        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                            {scenes.map((sc) => (
                                <div key={sc.id} className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                                    <div className="flex items-start justify-between gap-2">
                                        <div>
                                            <h3 className="font-semibold text-zinc-900">{sc.name}</h3>
                                            <p className="mt-0.5 text-xs text-zinc-500">
                                                {[sc.location, sc.time_of_day, sc.lighting, sc.mood].filter(Boolean).join(" · ") || "暂无标签"}
                                            </p>
                                        </div>
                                        <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => void lockSceneVersion(sc.name)}
                                            className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100"
                                        >
                                            <Lock className="h-3.5 w-3.5" />
                                            {sc.locked ? `换版锁定 v${sc.locked.version + 1}` : "锁定 v1"}
                                        </button>
                                    </div>
                                    {sc.description && <p className="mt-2 text-xs text-zinc-600">{sc.description}</p>}
                                    {sc.locked && (
                                        <div className="mt-3 flex items-center gap-3 rounded-lg bg-zinc-50 p-2.5">
                                            <img
                                                src={`/api/muse-py/ext/assets/${sc.locked.asset_id}`}
                                                alt={sc.name}
                                                className="h-14 w-20 rounded border border-zinc-200 object-cover"
                                            />
                                            <div className="text-xs">
                                                <div className="font-medium text-emerald-700">
                                                    当前锁定 v{sc.locked.version} · 资产 {sc.locked.asset_id}
                                                </div>
                                                <div className="text-zinc-500">
                                                    历史版本：{sc.history.map((h) => `v${h.version}(${h.status})`).join(" → ")}
                                                </div>
                                                <div className="text-zinc-500">
                                                    已绑镜头：{sc.bound_shot_ids.length ? sc.bound_shot_ids.map((id) => `#${id}`).join("、") : "无"}
                                                </div>
                                            </div>
                                        </div>
                                    )}
                                </div>
                            ))}
                        </div>

                        {/* Composed prompts preview */}
                        <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                            <h3 className="text-sm font-semibold">镜头实例化拼词实时预览（项目 1 · 第 1 集）</h3>
                            <div className="mt-3 space-y-2">
                                {shots.map((s) => (
                                    <div key={s.id} className="rounded-lg border border-zinc-100 bg-zinc-50 p-3 text-xs">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <span className="font-semibold text-zinc-800">
                                                镜头 #{s.id} · {s.character_name || "群像"} · 状态 {s.status}
                                            </span>
                                            <span className="text-zinc-500">
                                                {s.scene_binding ? `已绑场景：${s.scene_binding.scene_name} (v${s.scene_binding.scene_version ?? "-"})` : "未绑场景卡"}
                                            </span>
                                        </div>
                                        <pre className="mt-1.5 whitespace-pre-wrap font-mono text-[11px] text-zinc-700">{s.composed_prompt}</pre>
                                    </div>
                                ))}
                            </div>
                        </div>
                    </div>
                )}

                {/* TAB 2: COVERS */}
                {tab === "covers" && (
                    <div className="space-y-4">
                        <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                            <h2 className="text-sm font-semibold">生成短剧封面（PIL 本地真渲染并入资产库）</h2>
                            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-4">
                                <input value={coverTitle} onChange={(e) => setCoverTitle(e.target.value)} placeholder="主标题" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                <input value={coverSubtitle} onChange={(e) => setCoverSubtitle(e.target.value)} placeholder="副标题" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                <select
                                    value={coverSize}
                                    onChange={(e) => setCoverSize(e.target.value as "vertical_9_16" | "square_1_1")}
                                    className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm"
                                >
                                    <option value="vertical_9_16">竖屏 9:16 (1080×1920)</option>
                                    <option value="square_1_1">方图 1:1 (1080×1080)</option>
                                </select>
                                <input value={coverPrompt} onChange={(e) => setCoverPrompt(e.target.value)} placeholder="底图意象提示词（mock 光斑）" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                            </div>
                            <button
                                type="button"
                                disabled={busy}
                                onClick={() => void generateCover()}
                                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-4 py-1.5 text-sm font-medium text-white hover:bg-zinc-800 disabled:opacity-50"
                            >
                                <ImageIcon className="h-4 w-4" />
                                立即合成 PNG 封面
                            </button>
                        </div>

                        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                            {covers.map((c) => (
                                <div key={c.id} className="overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-xs">
                                    <div className="flex h-72 items-center justify-center bg-zinc-900 p-2">
                                        <img src={c.preview_url} alt={c.title} className="max-h-full max-w-full rounded object-contain shadow" />
                                    </div>
                                    <div className="space-y-1 p-3 text-xs">
                                        <div className="flex items-center justify-between">
                                            <span className="font-semibold text-zinc-900">{c.title}</span>
                                            <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-zinc-600">{c.size_name}</span>
                                        </div>
                                        <div className="text-zinc-500">
                                            项目 {c.project_id} · 第 {c.episode} 集 · 资产 <code className="font-mono">{c.asset_id}</code>
                                        </div>
                                        <div className="truncate text-zinc-500">底图来源：{c.background_source}</div>
                                        <a
                                            href={c.preview_url}
                                            download={`cover-${c.asset_id}.png`}
                                            className="mt-1 inline-flex items-center gap-1 font-medium text-indigo-600 hover:underline"
                                        >
                                            <Download className="h-3.5 w-3.5" />
                                            下载高清 PNG
                                        </a>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                )}

                {/* TAB 3: PROMPT PACK */}
                {tab === "pack" && (
                    <div className="space-y-4">
                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                            <div>
                                <div className="flex items-center gap-2">
                                    <h2 className="text-sm font-semibold">《便利店门口的平安果》第 1 集提示词包</h2>
                                    {packData?.validation?.ok && (
                                        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
                                            <CheckCircle2 className="h-3.5 w-3.5" />
                                            回读校验通过 ({packData.validation.shots} 镜头)
                                        </span>
                                    )}
                                </div>
                                <p className="mt-1 font-mono text-xs text-zinc-500">
                                    SHA-256 校验和：{String((packData?.pack as { checksum?: string } | undefined)?.checksum || "加载中…")}
                                </p>
                            </div>
                            <div className="flex gap-2">
                                <a
                                    href="/api/muse-py/ext/features/prompt-pack/export?project_id=1&episode=1&format=md"
                                    className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-zinc-800"
                                >
                                    <Download className="h-4 w-4" />
                                    导出 Markdown (.md)
                                </a>
                                <a
                                    href="/api/muse-py/ext/features/prompt-pack/export?project_id=1&episode=1&format=json"
                                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-1.5 text-sm font-medium text-zinc-700 hover:bg-zinc-50"
                                >
                                    <Download className="h-4 w-4" />
                                    导出 JSON (.json)
                                </a>
                            </div>
                        </div>

                        <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">Markdown 提示词包全文预览</h3>
                            <pre className="max-h-[560px] overflow-auto rounded-lg bg-zinc-950 p-4 font-mono text-xs leading-relaxed text-zinc-100 whitespace-pre-wrap">
                                {packData?.markdown || "加载中…"}
                            </pre>
                        </div>
                    </div>
                )}

                {/* TAB 4: PENDING TODOS */}
                {tab === "todos" && (
                    <div className="space-y-4">
                        <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                            <h2 className="text-sm font-semibold">新增待确认指派（可关联 P3 四道确认门）</h2>
                            <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-4">
                                <input value={todoTitle} onChange={(e) => setTodoTitle(e.target.value)} placeholder="事项标题（如 确认第1集封面文案）" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm sm:col-span-2" />
                                <input value={todoAssignee} onChange={(e) => setTodoAssignee(e.target.value)} placeholder="指派人" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                <select value={todoGate} onChange={(e) => setTodoGate(e.target.value)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm">
                                    <option value="">不绑定确认门</option>
                                    <option value="script">script · 剧本定版</option>
                                    <option value="look">look · 定妆锁版</option>
                                    <option value="storyboard">storyboard · 分镜确认</option>
                                    <option value="release">release · 出片确认</option>
                                </select>
                                <input value={todoNote} onChange={(e) => setTodoNote(e.target.value)} placeholder="补充说明" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm sm:col-span-3" />
                                <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void createTodo()}
                                    className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-zinc-800 disabled:opacity-50"
                                >
                                    新增指派
                                </button>
                            </div>
                        </div>

                        <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                            <div className="mb-3 flex items-center gap-3 text-xs">
                                <span className="font-semibold text-zinc-800">待拍板：{todos.pending}</span>
                                <span className="font-semibold text-rose-600">已逾期：{todos.overdue}</span>
                            </div>
                            <div className="overflow-x-auto">
                                <table className="w-full text-left text-xs">
                                    <thead>
                                        <tr className="border-b border-zinc-200 text-zinc-500">
                                            <th className="py-2 pr-2">#</th>
                                            <th className="py-2 pr-2">事项与关联</th>
                                            <th className="py-2 pr-2">指派人 / 截止</th>
                                            <th className="py-2 pr-2">状态</th>
                                            <th className="py-2 text-right">拍板</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {todos.todos.map((t) => (
                                            <tr key={t.id} className="border-b border-zinc-100">
                                                <td className="py-2 pr-2 font-mono text-zinc-500">{t.id}</td>
                                                <td className="py-2 pr-2">
                                                    <div className="font-medium text-zinc-900">{t.title}</div>
                                                    <div className="text-zinc-500">
                                                        {t.project_id ? `项目 ${t.project_id} 第 ${t.episode} 集` : ""}
                                                        {t.gate_label ? ` · ${t.gate_label}` : ""}
                                                        {t.note ? ` · ${t.note}` : ""}
                                                    </div>
                                                </td>
                                                <td className="py-2 pr-2">
                                                    <div>{t.assignee || "未指派"}</div>
                                                    <div className={t.overdue ? "font-semibold text-rose-600" : "text-zinc-500"}>
                                                        {t.due_text || "无截止"}
                                                        {t.overdue ? "（已逾期）" : ""}
                                                    </div>
                                                </td>
                                                <td className="py-2 pr-2">
                                                    <span
                                                        className={`rounded-full px-2 py-0.5 font-medium ${
                                                            t.status === "approved"
                                                                ? "bg-emerald-50 text-emerald-700"
                                                                : t.status === "rejected"
                                                                  ? "bg-rose-50 text-rose-700"
                                                                  : "bg-amber-50 text-amber-800"
                                                        }`}
                                                    >
                                                        {t.status}
                                                    </span>
                                                </td>
                                                <td className="py-2 text-right">
                                                    {t.status === "pending" ? (
                                                        <div className="inline-flex gap-1.5">
                                                            <button
                                                                type="button"
                                                                disabled={busy}
                                                                onClick={() => void decideTodo(t.id, "approved")}
                                                                className="rounded border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-medium text-emerald-700 hover:bg-emerald-100"
                                                            >
                                                                批准
                                                            </button>
                                                            <button
                                                                type="button"
                                                                disabled={busy}
                                                                onClick={() => void decideTodo(t.id, "rejected")}
                                                                className="rounded border border-rose-200 bg-rose-50 px-2.5 py-1 font-medium text-rose-700 hover:bg-rose-100"
                                                            >
                                                                驳回
                                                            </button>
                                                        </div>
                                                    ) : (
                                                        <span className="text-zinc-400">已结项</span>
                                                    )}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    </div>
                )}

                {/* TAB 5: VOICE LOCK & CLONE CONSENT */}
                {tab === "voices" && (
                    <div className="space-y-4">
                        <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-2.5 text-xs text-amber-900">
                            <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600" />
                            <span>
                                <strong>声音克隆强制授权门：</strong>
                                注册声音克隆前必须显式声明授权类型（<code>self</code> 本人 / <code>authorized</code> 已获授权 / <code>fictional</code> 虚构音色）并提供参考音频逐字稿，未声明授权将被后端直接拒绝。
                            </span>
                        </div>

                        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                            <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                                <h2 className="text-sm font-semibold">声音克隆注册与授权声明校验</h2>
                                <div className="mt-3 grid grid-cols-2 gap-2.5">
                                    <input value={vChar} onChange={(e) => setVChar(e.target.value)} placeholder="角色名" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                    <select value={vAuth} onChange={(e) => setVAuth(e.target.value)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm">
                                        <option value="fictional">fictional · 虚构音色（非真人）</option>
                                        <option value="self">self · 本人声音</option>
                                        <option value="authorized">authorized · 已获授权</option>
                                        <option value="">（留空 — 测试授权门拒绝拦截）</option>
                                    </select>
                                    <input value={vRefText} onChange={(e) => setVRefText(e.target.value)} placeholder="参考音频对应逐字稿（必填）" className="col-span-2 rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                    <input value={vAge} onChange={(e) => setVAge(e.target.value)} placeholder="年龄感" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                    <input value={vPitch} onChange={(e) => setVPitch(e.target.value)} placeholder="音高音色" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                    <input value={vPace} onChange={(e) => setVPace(e.target.value)} placeholder="语速" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                    <input value={vEmotion} onChange={(e) => setVEmotion(e.target.value)} placeholder="情绪基线" className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm" />
                                </div>
                                <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void enrollVoice()}
                                    className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-zinc-800 disabled:opacity-50"
                                >
                                    <Mic className="h-4 w-4" />
                                    校验授权并锁定克隆音色 (mock)
                                </button>
                            </div>

                            <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                                <h2 className="text-sm font-semibold">锁定音色对白合成试听</h2>
                                <p className="mt-0.5 text-xs text-zinc-500">使用已锁定 voice_id 合成 WAV 对白资产并入库（mock 占位波形，真实流程走独立对白轨替换视频原声）。</p>
                                <div className="mt-3 space-y-2.5">
                                    <select value={synthChar} onChange={(e) => setSynthChar(e.target.value)} className="w-full rounded-lg border border-zinc-200 px-3 py-1.5 text-sm">
                                        {voices.map((v) => (
                                            <option key={v.id} value={v.character_name}>
                                                {v.character_name} · {v.locked?.voice_id || "未锁定"}
                                            </option>
                                        ))}
                                    </select>
                                    <textarea
                                        rows={2}
                                        value={synthText}
                                        onChange={(e) => setSynthText(e.target.value)}
                                        className="w-full rounded-lg border border-zinc-200 px-3 py-1.5 text-sm"
                                    />
                                    <button
                                        type="button"
                                        disabled={busy || !voices.length}
                                        onClick={() => void synthesizeVoice()}
                                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                                    >
                                        <Volume2 className="h-4 w-4" />
                                        合成对白音频
                                    </button>
                                    {synthAudio && (
                                        <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 text-xs">
                                            <div className="mb-1.5 font-medium text-zinc-700">
                                                voice_id: <code>{synthAudio.voice_id}</code> · 资产 <code>{synthAudio.asset_id}</code>
                                            </div>
                                            <audio controls src={synthAudio.audio_url} className="w-full" />
                                            {synthAudio.note && <div className="mt-1 text-zinc-500">{synthAudio.note}</div>}
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>

                        {/* Profiles list */}
                        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                            {voices.map((v) => (
                                <div key={v.id} className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs text-xs">
                                    <div className="flex items-center justify-between">
                                        <h3 className="text-sm font-semibold text-zinc-900">{v.character_name}</h3>
                                        {v.locked && (
                                            <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-emerald-700">
                                                v{v.locked.version} · {v.locked.voice_id}
                                            </span>
                                        )}
                                    </div>
                                    <p className="mt-1 text-zinc-600">
                                        {[v.age, v.pitch, v.pace, v.accent, v.emotion_baseline].filter(Boolean).join(" · ")}
                                    </p>
                                    {v.locked?.authorization && (
                                        <p className="mt-1 text-zinc-500">
                                            授权声明：<strong className="text-zinc-800">{v.locked.authorization}</strong> · Provider：{v.locked.provider_type || v.locked.tts_provider}
                                        </p>
                                    )}
                                    <p className="mt-1 text-zinc-500">
                                        版本历史：{v.history.map((h) => `v${h.version}(${h.status})`).join(" → ")}
                                    </p>
                                </div>
                            ))}
                        </div>

                        {/* Dialogue TTS Plan */}
                        <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                            <h3 className="text-sm font-semibold">第 1 集合片对白轨 TTS 计划 (dialogue_tts_plan)</h3>
                            <div className="mt-2.5 space-y-2 text-xs">
                                {ttsPlan.map((item) => (
                                    <div key={item.shot_id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-zinc-50 p-2.5">
                                        <div>
                                            <span className="font-semibold">镜头 #{item.shot_id} · {item.character || "未指定角色"}</span>
                                            <span className="ml-2 text-zinc-700">「{item.dialogue}」</span>
                                            <div className="mt-0.5 text-zinc-500">{item.note}</div>
                                        </div>
                                        <span
                                            className={`rounded-full px-2.5 py-0.5 font-mono ${
                                                item.mode === "tts_locked_voice"
                                                    ? "bg-emerald-50 text-emerald-700"
                                                    : "bg-amber-50 text-amber-800"
                                            }`}
                                        >
                                            {item.mode === "tts_locked_voice" ? `TTS ${item.voice_id} (v${item.voice_version})` : "保留原声 (漂移风险)"}
                                        </span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
