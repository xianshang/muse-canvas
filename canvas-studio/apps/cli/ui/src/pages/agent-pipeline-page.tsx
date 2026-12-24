import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
    AlertTriangle,
    CheckCircle2,
    Clapperboard,
    FastForward,
    Film,
    Image as ImageIcon,
    Loader2,
    Lock,
    Play,
    RotateCcw,
    ShieldAlert,
    Sparkles,
    Wand2,
} from "lucide-react";
import { ERROR_CATEGORY_LABELS, studioFetch } from "../lib/studio-api";

interface PipelineGates {
    scriptApproved: boolean;
    castingLocked: boolean;
    storyboardApproved: boolean;
    renderApproved: boolean;
}

interface AgentPipeline {
    id: string;
    projectId: string;
    canvasProjectId: string;
    episodeNumber: number;
    idea: string;
    stage: string;
    gates: PipelineGates;
    script: {
        title: string;
        synopsis: string;
        beats: Array<{ scene: number; heading: string; action: string; dialogue: string }>;
    } | null;
    assetPlan: {
        characters: Array<{ name: string; role: string; visualPrompt: string; assetId?: string; locked?: boolean }>;
        scenes: Array<{ name: string; lighting: string; visualPrompt: string; assetId?: string }>;
    } | null;
    updatedAt: string;
}

interface TaskRecord {
    id: string;
    idempotencyKey: string;
    kind: string;
    model: string;
    prompt: string;
    status: string;
    errorCategory: string | null;
    errorMessage: string | null;
    degradations: Array<{ param: string; reason: string }>;
    attempts: number;
}

export default function AgentPipelinePage() {
    const [params] = useSearchParams();
    const [pipelines, setPipelines] = useState<AgentPipeline[]>([]);
    const [selectedId, setSelectedId] = useState<string>(params.get("pipeline") ?? "");
    const [detail, setDetail] = useState<{ pipeline: AgentPipeline; tasks: TaskRecord[] } | null>(null);

    const [idea, setIdea] = useState("雨夜霓虹街角，女侦探林雾发现一枚显示明天日期的加密记忆芯片");
    const [shotCount, setShotCount] = useState(4);
    const [aspectRatio, setAspectRatio] = useState("9:16");
    const [sequelIdea, setSequelIdea] = useState("");
    const [busy, setBusy] = useState<string | null>(null);
    const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);

    const loadList = useCallback(async () => {
        const res = await studioFetch<{ pipelines: AgentPipeline[] }>("/api/studio/pipelines");
        if (res.ok && res.data) {
            setPipelines(res.data.pipelines);
            if (!selectedId && res.data.pipelines.length > 0) {
                setSelectedId(res.data.pipelines[0].id);
            }
        }
    }, [selectedId]);

    const loadDetail = useCallback(async (id: string) => {
        if (!id) return;
        const res = await studioFetch<{ pipeline: AgentPipeline; tasks: TaskRecord[] }>(
            `/api/studio/pipelines/${encodeURIComponent(id)}`,
        );
        if (res.ok && res.data) setDetail(res.data);
    }, []);

    useEffect(() => {
        void loadList();
    }, [loadList]);

    useEffect(() => {
        if (selectedId) void loadDetail(selectedId);
    }, [selectedId, loadDetail]);

    const createPipeline = async () => {
        setBusy("start");
        setNotice(null);
        const res = await studioFetch<{ pipeline: AgentPipeline }>("/api/studio/pipelines", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ idea, shotCount, aspectRatio }),
        });
        setBusy(null);
        if (res.ok && res.data?.pipeline) {
            setNotice({ type: "ok", text: "已生成剧本、定妆资产清单与分镜草案，当前停在闸门 1 等待人工剧本定版（零批量生图/视频耗额）。" });
            await loadList();
            setSelectedId(res.data.pipeline.id);
        } else {
            setNotice({ type: "err", text: res.error || "启动流水线失败" });
        }
    };

    const approveGate = async (gate: keyof PipelineGates) => {
        if (!selectedId) return;
        setBusy(gate);
        const res = await studioFetch(`/api/studio/pipelines/${encodeURIComponent(selectedId)}/approve-gate`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ gate, approved: true }),
        });
        setBusy(null);
        if (res.ok) {
            setNotice({ type: "ok", text: `已确认通过闸门「${gate}」。` });
            await loadDetail(selectedId);
            await loadList();
        } else {
            setNotice({ type: "err", text: res.error || "闸门确认失败" });
        }
    };

    const runAction = async (endpoint: string, label: string) => {
        if (!selectedId) return;
        setBusy(endpoint);
        setNotice(null);
        const res = await studioFetch(`/api/studio/pipelines/${encodeURIComponent(selectedId)}/${endpoint}`, {
            method: "POST",
        });
        setBusy(null);
        if (res.ok) {
            setNotice({ type: "ok", text: `${label}已完成，产出已自动入库并同步到分镜道与无限画布。` });
            await loadDetail(selectedId);
            await loadList();
        } else {
            setNotice({ type: "err", text: res.error || `${label}被拦截或执行失败` });
        }
    };

    const retryTask = async (taskId: string) => {
        setBusy(taskId);
        const res = await studioFetch(`/api/studio/tasks/${encodeURIComponent(taskId)}/retry`, { method: "POST" });
        setBusy(null);
        if (res.ok) {
            setNotice({ type: "ok", text: `已执行任务 ${taskId} 单条重试。` });
            if (selectedId) await loadDetail(selectedId);
        } else {
            setNotice({ type: "err", text: res.error || "单条重试失败" });
        }
    };

    const continueNextEpisode = async () => {
        if (!selectedId) return;
        setBusy("continue");
        const res = await studioFetch<{ pipeline: AgentPipeline }>(
            `/api/studio/pipelines/${encodeURIComponent(selectedId)}/continue`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ idea: sequelIdea.trim() || "承接上集悬念，深入地下服务器揭露真相" }),
            },
        );
        setBusy(null);
        if (res.ok && res.data?.pipeline) {
            setSequelIdea("");
            setNotice({ type: "ok", text: `已创建第 ${res.data.pipeline.episodeNumber} 集续集流水线，自动继承锁定角色与项目记忆。` });
            await loadList();
            setSelectedId(res.data.pipeline.id);
        } else {
            setNotice({ type: "err", text: res.error || "续写下一集失败" });
        }
    };

    const p = detail?.pipeline;
    const gateDefs: Array<{ key: keyof PipelineGates; idx: number; title: string; desc: string }> = [
        { key: "scriptApproved", idx: 1, title: "闸门 1 · 剧本定版", desc: "确认大纲与对白节奏后才允许生成定妆" },
        { key: "castingLocked", idx: 2, title: "闸门 2 · 定妆锁版", desc: "锁定角色三视图版本并自动绑定至全部分镜" },
        { key: "storyboardApproved", idx: 3, title: "闸门 3 · 分镜确认", desc: "确认分镜与画布连线后放行批量分镜图" },
        { key: "renderApproved", idx: 4, title: "闸门 4 · 出片确认", desc: "人工确认高耗额批量图生视频任务" },
    ];

    return (
        <div className="h-full overflow-y-auto bg-zinc-50/70 px-6 py-6 text-zinc-900">
            <div className="mx-auto max-w-6xl space-y-5">
                <header className="rounded-2xl border border-zinc-200 bg-white p-5">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                            <h1 className="inline-flex items-center gap-2 text-lg font-semibold text-zinc-950">
                                <Wand2 className="h-5 w-5 text-violet-600" />
                                Agent 创作编排 · 四道人工确认闸门
                            </h1>
                            <p className="mt-1 text-xs text-zinc-600">
                                一句话拆解为剧本 → 定妆资产 → 分镜表 → 批量分镜图 → 批量图生视频；任何高耗额批量任务均需过闸人工确认，带幂等键防重扣并支持失败单条重试。
                            </p>
                        </div>
                        {p && (
                            <div className="flex items-center gap-2">
                                <Link
                                    to="/storyboard"
                                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-3 py-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
                                >
                                    <Clapperboard className="h-3.5 w-3.5" />
                                    查看分镜道
                                </Link>
                                <Link
                                    to={`/canvas/${encodeURIComponent(p.canvasProjectId)}`}
                                    className="inline-flex items-center gap-1 rounded-lg bg-zinc-950 px-3 py-2 text-xs font-medium text-white hover:bg-zinc-800"
                                >
                                    打开关联无限画布
                                </Link>
                            </div>
                        )}
                    </div>

                    {/* 启动新流水线 */}
                    <div className="mt-4 grid grid-cols-1 gap-2.5 rounded-xl border border-zinc-200 bg-zinc-50 p-3 md:grid-cols-12">
                        <input
                            value={idea}
                            onChange={(e) => setIdea(e.target.value)}
                            placeholder="输入一句话创意或剧本主题..."
                            className="md:col-span-6 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs"
                        />
                        <select
                            value={aspectRatio}
                            onChange={(e) => setAspectRatio(e.target.value)}
                            className="md:col-span-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs"
                        >
                            <option value="9:16">9:16 竖屏短剧</option>
                            <option value="16:9">16:9 横屏电影</option>
                            <option value="1:1">1:1 方形短片</option>
                        </select>
                        <select
                            value={shotCount}
                            onChange={(e) => setShotCount(Number(e.target.value))}
                            className="md:col-span-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs"
                        >
                            <option value={2}>2 镜快速验证</option>
                            <option value={4}>4 镜标准短剧</option>
                            <option value={6}>6 镜完整剧情</option>
                        </select>
                        <button
                            onClick={() => void createPipeline()}
                            disabled={busy === "start"}
                            className="md:col-span-2 inline-flex items-center justify-center gap-1.5 rounded-lg bg-violet-600 px-3 py-2 text-xs font-medium text-white hover:bg-violet-500 disabled:opacity-60"
                        >
                            {busy === "start" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                            新建创作流水线
                        </button>
                    </div>
                </header>

                {notice && (
                    <div
                        className={`rounded-xl border px-4 py-2.5 text-xs ${
                            notice.type === "ok"
                                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                                : "border-amber-300 bg-amber-50 text-amber-900"
                        }`}
                    >
                        {notice.text}
                    </div>
                )}

                {/* 已有流水线选择 */}
                {pipelines.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                        {pipelines.map((item) => (
                            <button
                                key={item.id}
                                onClick={() => setSelectedId(item.id)}
                                className={`rounded-full border px-3 py-1.5 text-xs font-medium transition ${
                                    item.id === selectedId
                                        ? "border-violet-600 bg-violet-600 text-white"
                                        : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
                                }`}
                            >
                                第{item.episodeNumber}集 · {item.script?.title || item.idea.slice(0, 12)}
                            </button>
                        ))}
                    </div>
                )}

                {p && (
                    <>
                        {/* 四道人工确认闸门 */}
                        <section className="grid grid-cols-1 gap-3 md:grid-cols-4">
                            {gateDefs.map((g) => {
                                const approved = p.gates[g.key];
                                return (
                                    <div
                                        key={g.key}
                                        className={`flex flex-col justify-between rounded-2xl border p-4 ${
                                            approved
                                                ? "border-emerald-200 bg-emerald-50/50"
                                                : "border-zinc-200 bg-white"
                                        }`}
                                    >
                                        <div>
                                            <div className="flex items-center justify-between">
                                                <span className="text-xs font-semibold text-zinc-900">{g.title}</span>
                                                {approved ? (
                                                    <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                                                ) : (
                                                    <ShieldAlert className="h-4 w-4 text-amber-500" />
                                                )}
                                            </div>
                                            <p className="mt-1.5 text-[11px] leading-4 text-zinc-600">{g.desc}</p>
                                        </div>
                                        <button
                                            onClick={() => void approveGate(g.key)}
                                            disabled={approved || busy === g.key}
                                            className={`mt-3 w-full rounded-lg px-3 py-1.5 text-xs font-medium ${
                                                approved
                                                    ? "bg-emerald-100 text-emerald-800"
                                                    : "bg-zinc-900 text-white hover:bg-zinc-800 disabled:opacity-50"
                                            }`}
                                        >
                                            {approved ? "已人工确认放行" : busy === g.key ? "确认中..." : `确认通过闸门 ${g.idx}`}
                                        </button>
                                    </div>
                                );
                            })}
                        </section>

                        {/* 分步执行控制台 */}
                        <section className="flex flex-wrap items-center gap-3 rounded-2xl border border-zinc-200 bg-white p-4">
                            <button
                                onClick={() => void runAction("generate-casting", "角色与场景定妆生成")}
                                disabled={busy !== null}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-xs font-medium text-indigo-800 hover:bg-indigo-100 disabled:opacity-50"
                            >
                                {busy === "generate-casting" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ImageIcon className="h-3.5 w-3.5" />}
                                1. 生成角色/场景定妆（需过闸门 1）
                            </button>
                            <button
                                onClick={() => void runAction("run-images", "批量分镜图生成")}
                                disabled={busy !== null}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-violet-200 bg-violet-50 px-3.5 py-2 text-xs font-medium text-violet-800 hover:bg-violet-100 disabled:opacity-50"
                            >
                                {busy === "run-images" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                                2. 批量生成分镜图（需过闸门 3）
                            </button>
                            <button
                                onClick={() => void runAction("run-videos", "批量图生视频")}
                                disabled={busy !== null}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-950 px-3.5 py-2 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50"
                            >
                                {busy === "run-videos" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Film className="h-3.5 w-3.5" />}
                                3. 批量图生视频（需过闸门 4）
                            </button>
                            <div className="ml-auto flex items-center gap-2">
                                <input
                                    value={sequelIdea}
                                    onChange={(e) => setSequelIdea(e.target.value)}
                                    placeholder="输入下集剧情方向..."
                                    className="w-48 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs"
                                />
                                <button
                                    onClick={() => void continueNextEpisode()}
                                    disabled={busy !== null}
                                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-800 hover:bg-emerald-100"
                                >
                                    <FastForward className="h-3.5 w-3.5" />
                                    续写下一集
                                </button>
                            </div>
                        </section>

                        {/* 剧本 & 定妆清单 */}
                        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                            <section className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-4">
                                <h2 className="text-sm font-semibold text-zinc-950">剧本大纲 · 第 {p.episodeNumber} 集</h2>
                                <p className="text-xs leading-5 text-zinc-600">{p.script?.synopsis}</p>
                                <div className="space-y-2">
                                    {p.script?.beats.map((b) => (
                                        <div key={b.scene} className="rounded-xl bg-zinc-50 p-3 text-xs">
                                            <div className="font-semibold text-zinc-900">{b.heading}</div>
                                            <div className="mt-1 text-zinc-600">{b.action}</div>
                                            <div className="mt-1 font-medium text-indigo-700">{b.dialogue}</div>
                                        </div>
                                    ))}
                                </div>
                            </section>

                            <section className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-4">
                                <h2 className="text-sm font-semibold text-zinc-950">定妆资产表（自动复用锁定版本防漂移）</h2>
                                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                                    {p.assetPlan?.characters.map((c) => (
                                        <div key={c.name} className="rounded-xl border border-zinc-200 p-2.5 text-xs">
                                            <div className="flex items-center justify-between">
                                                <span className="font-semibold text-zinc-900">{c.name} · {c.role}</span>
                                                {c.locked && (
                                                    <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
                                                        <Lock className="h-2.5 w-2.5" />
                                                        已锁版
                                                    </span>
                                                )}
                                            </div>
                                            {c.assetId && (
                                                <img
                                                    src={`/api/studio/assets/${encodeURIComponent(c.assetId)}/file`}
                                                    alt={c.name}
                                                    className="mt-2 h-24 w-full rounded-lg object-cover"
                                                />
                                            )}
                                            <p className="mt-1.5 line-clamp-2 text-[11px] text-zinc-500">{c.visualPrompt}</p>
                                        </div>
                                    ))}
                                </div>
                            </section>
                        </div>

                        {/* 幂等任务队列（含失败分类 + 降级提示 + 单条重试） */}
                        <section className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-4">
                            <h2 className="text-sm font-semibold text-zinc-950">
                                幂等任务队列（{detail?.tasks.length ?? 0} 条 · 重启不重复扣费）
                            </h2>
                            {(detail?.tasks.length ?? 0) === 0 ? (
                                <div className="text-xs text-zinc-500">尚未触发模型生成任务。确认对应闸门后点击上方步骤执行。</div>
                            ) : (
                                <div className="space-y-2">
                                    {detail?.tasks.map((t) => {
                                        const errBadge = t.errorCategory ? ERROR_CATEGORY_LABELS[t.errorCategory] : null;
                                        return (
                                            <div key={t.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-zinc-50/70 p-3 text-xs">
                                                <div className="min-w-0 flex-1 space-y-1">
                                                    <div className="flex flex-wrap items-center gap-2">
                                                        <span className="rounded bg-zinc-200 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-zinc-800">
                                                            {t.kind}
                                                        </span>
                                                        <span className="font-mono text-[11px] text-zinc-500">{t.model}</span>
                                                        <span
                                                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                                                t.status === "completed"
                                                                    ? "bg-emerald-50 text-emerald-700"
                                                                    : t.status === "failed" || t.status === "interrupted"
                                                                      ? "bg-rose-50 text-rose-700"
                                                                      : "bg-sky-50 text-sky-700"
                                                            }`}
                                                        >
                                                            {t.status} (尝试 {t.attempts} 次)
                                                        </span>
                                                        {errBadge && (
                                                            <span className={`rounded-full border px-2 py-0.5 text-[10px] ${errBadge.color}`}>
                                                                {errBadge.label}
                                                            </span>
                                                        )}
                                                    </div>
                                                    <div className="truncate text-zinc-700">{t.prompt}</div>
                                                    {t.errorMessage && <div className="text-[11px] text-rose-700">{t.errorMessage}</div>}
                                                    {t.degradations?.length > 0 && (
                                                        <div className="inline-flex items-center gap-1 text-[11px] text-amber-700">
                                                            <AlertTriangle className="h-3 w-3" />
                                                            降级提示：{t.degradations.map((d) => `${d.param}: ${d.reason}`).join("；")}
                                                        </div>
                                                    )}
                                                </div>
                                                <button
                                                    onClick={() => void retryTask(t.id)}
                                                    disabled={busy === t.id}
                                                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-[11px] font-medium text-zinc-800 hover:bg-zinc-50"
                                                >
                                                    <RotateCcw className="h-3 w-3" />
                                                    单条重试
                                                </button>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </section>
                    </>
                )}
            </div>
        </div>
    );
}
