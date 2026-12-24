import { useCallback, useEffect, useState } from "react";
import {
    BookOpen,
    CheckCircle2,
    Copy,
    Download,
    Plus,
    PlusCircle,
    Search,
    Star,
    Trash2,
    Upload,
} from "lucide-react";
import { studioFetch } from "../lib/studio-api";

interface PromptTestRecord {
    id: string;
    model: string;
    rating: number;
    note: string;
    testedAt: string;
}

interface PromptItem {
    id: string;
    title: string;
    category: string;
    sceneName: string;
    durationLabel: string;
    tags: string[];
    promptText: string;
    requiresReference: boolean;
    models: string[];
    durationSec: number;
    aspectRatio: string;
    notes: string;
    testRecords: PromptTestRecord[];
}

interface StudioProject {
    id: string;
    canvasProjectId: string;
    title: string;
}

export default function PromptLibraryPage() {
    const [items, setItems] = useState<PromptItem[]>([]);
    const [categories, setCategories] = useState<string[]>([]);
    const [projects, setProjects] = useState<StudioProject[]>([]);
    const [targetCanvasId, setTargetCanvasId] = useState("");

    const [category, setCategory] = useState("all");
    const [refFilter, setRefFilter] = useState<"all" | "pure" | "ref">("all");
    const [search, setSearch] = useState("");

    const [showCreate, setShowCreate] = useState(false);
    const [newTitle, setNewTitle] = useState("");
    const [newCat, setNewCat] = useState("短剧悬疑");
    const [newTags, setNewTags] = useState("雨夜 推镜头 电影感");
    const [newPrompt, setNewPrompt] = useState("");
    const [newReqRef, setNewReqRef] = useState(false);
    const [newDuration, setNewDuration] = useState(5);

    const [testingId, setTestingId] = useState<string | null>(null);
    const [testModel, setTestModel] = useState("muse-video-2");
    const [testRating, setTestRating] = useState(5);
    const [testNote, setTestNote] = useState("");

    const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);

    const load = useCallback(async () => {
        const qs = new URLSearchParams();
        if (category !== "all") qs.set("category", category);
        if (refFilter !== "all") qs.set("requiresReference", refFilter);
        if (search.trim()) qs.set("search", search.trim());

        const [pRes, projRes] = await Promise.all([
            studioFetch<{ items: PromptItem[]; categories: string[] }>(`/api/studio/prompts?${qs.toString()}`),
            studioFetch<{ projects: StudioProject[] }>("/api/studio/projects"),
        ]);
        if (pRes.ok && pRes.data) {
            setItems(pRes.data.items);
            setCategories(pRes.data.categories);
        }
        if (projRes.ok && projRes.data) {
            setProjects(projRes.data.projects);
            if (!targetCanvasId && projRes.data.projects.length > 0) {
                setTargetCanvasId(projRes.data.projects[0].canvasProjectId);
            }
        }
    }, [category, refFilter, search, targetCanvasId]);

    useEffect(() => {
        void load();
    }, [load]);

    const createPrompt = async () => {
        if (!newTitle.trim() || !newPrompt.trim()) {
            setNotice({ type: "err", text: "请填写标题和提示词内容。" });
            return;
        }
        const res = await studioFetch("/api/studio/prompts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                title: newTitle.trim(),
                category: newCat.trim(),
                durationLabel: `${newDuration}s`,
                durationSec: newDuration,
                tags: newTags,
                promptText: newPrompt.trim(),
                requiresReference: newReqRef,
            }),
        });
        if (res.ok) {
            setNewTitle("");
            setNewPrompt("");
            setShowCreate(false);
            setNotice({ type: "ok", text: "新提示词已写入本地 SQLite 提示词库。" });
            await load();
        } else {
            setNotice({ type: "err", text: res.error || "保存失败" });
        }
    };

    const submitTestRecord = async (promptId: string) => {
        const res = await studioFetch(`/api/studio/prompts/${encodeURIComponent(promptId)}/test-records`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: testModel, rating: testRating, note: testNote.trim() || "实测通过" }),
        });
        if (res.ok) {
            setTestingId(null);
            setTestNote("");
            setNotice({ type: "ok", text: "实测评价已写回提示词档案。" });
            await load();
        }
    };

    const handleImportFile = async (file: File | null) => {
        if (!file) return;
        try {
            const parsed = JSON.parse(await file.text());
            const res = await studioFetch<{ imported: number }>("/api/studio/prompts/import", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(parsed),
            });
            if (res.ok && res.data) {
                setNotice({ type: "ok", text: `成功导入 ${res.data.imported} 条提示词案例（兼容标准 JSON 与中文键名）。` });
                await load();
            } else {
                setNotice({ type: "err", text: res.error || "导入失败" });
            }
        } catch {
            setNotice({ type: "err", text: "JSON 文件格式解析失败，请确认文件内容为有效 JSON。" });
        }
    };

    const handleExportJson = async () => {
        const res = await studioFetch<{ items: PromptItem[] }>("/api/studio/prompts/export");
        if (res.ok && res.data) {
            const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `muse-prompt-library-${Date.now()}.json`;
            a.click();
            URL.revokeObjectURL(url);
        }
    };

    const insertToCanvas = async (item: PromptItem) => {
        if (!targetCanvasId) {
            setNotice({ type: "err", text: "请先在「分镜道」或「创作编排」创建一个项目画布。" });
            return;
        }
        const res = await studioFetch(`/api/studio/prompts/${encodeURIComponent(item.id)}/insert-canvas`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ canvasProjectId: targetCanvasId, mode: "video" }),
        });
        if (res.ok) {
            setNotice({ type: "ok", text: `已将提示词「${item.title}」一键插入画布并创建视频节点。` });
        } else {
            setNotice({ type: "err", text: res.error || "插入画布失败" });
        }
    };

    const removeItem = async (id: string) => {
        await studioFetch(`/api/studio/prompts/${encodeURIComponent(id)}`, { method: "DELETE" });
        await load();
    };

    return (
        <div className="h-full overflow-y-auto bg-zinc-50/70 px-6 py-6 text-zinc-900">
            <div className="mx-auto max-w-6xl space-y-5">
                <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-200 bg-white p-5">
                    <div>
                        <h1 className="inline-flex items-center gap-2 text-lg font-semibold text-zinc-950">
                            <BookOpen className="h-5 w-5 text-amber-600" />
                            本地提示词库 · 分类·场景+时长 & 案例导入
                        </h1>
                        <p className="mt-1 text-xs text-zinc-600">
                            内置 8 套精选视频/短剧提示词模板，支持空格多标签搜索、纯提示词/需参考图筛选、实测记录回写、一键插入画布，以及 JSON 批量导入导出（直接兼容 96 条视频提示词案例库）。
                        </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50">
                            <Upload className="h-3.5 w-3.5" />
                            导入 JSON 案例库
                            <input type="file" accept=".json,application/json" className="hidden" onChange={(e) => void handleImportFile(e.target.files?.[0] ?? null)} />
                        </label>
                        <button
                            onClick={() => void handleExportJson()}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50"
                        >
                            <Download className="h-3.5 w-3.5" />
                            导出 JSON
                        </button>
                        <button
                            onClick={() => setShowCreate((v) => !v)}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-950 px-3.5 py-2 text-xs font-medium text-white hover:bg-zinc-800"
                        >
                            <Plus className="h-3.5 w-3.5" />
                            新建提示词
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

                {showCreate && (
                    <section className="space-y-3 rounded-2xl border border-amber-200 bg-white p-4">
                        <div className="text-xs font-semibold text-zinc-900">新增本地提示词模板（规范：分类·场景+时长）</div>
                        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-4">
                            <input
                                value={newTitle}
                                onChange={(e) => setNewTitle(e.target.value)}
                                placeholder="标题（例：短剧悬疑·雨巷回眸 5s）"
                                className="md:col-span-2 rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                            />
                            <input
                                value={newCat}
                                onChange={(e) => setNewCat(e.target.value)}
                                placeholder="分类"
                                className="rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                            />
                            <input
                                value={newTags}
                                onChange={(e) => setNewTags(e.target.value)}
                                placeholder="空格分隔标签"
                                className="rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                            />
                        </div>
                        <textarea
                            rows={3}
                            value={newPrompt}
                            onChange={(e) => setNewPrompt(e.target.value)}
                            placeholder="完整提示词（需要参考图时可使用 @Image1 / [图1]）"
                            className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                        />
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-4 text-xs text-zinc-700">
                                <label className="inline-flex items-center gap-1.5">
                                    <input type="checkbox" checked={newReqRef} onChange={(e) => setNewReqRef(e.target.checked)} />
                                    需要参考图 (@Image1)
                                </label>
                                <label className="inline-flex items-center gap-1.5">
                                    时长(秒)
                                    <input
                                        type="number"
                                        min={1}
                                        max={30}
                                        value={newDuration}
                                        onChange={(e) => setNewDuration(Number(e.target.value) || 5)}
                                        className="w-16 rounded border border-zinc-200 px-2 py-1 text-xs"
                                    />
                                </label>
                            </div>
                            <button
                                onClick={() => void createPrompt()}
                                className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-medium text-white hover:bg-amber-500"
                            >
                                保存到本地词库
                            </button>
                        </div>
                    </section>
                )}

                {/* 筛选与搜索栏 */}
                <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-200 bg-white p-3.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                        <button
                            onClick={() => setCategory("all")}
                            className={`rounded-full border px-3 py-1 text-xs font-medium ${
                                category === "all" ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-200 bg-white text-zinc-700"
                            }`}
                        >
                            全部分类
                        </button>
                        {categories.map((c) => (
                            <button
                                key={c}
                                onClick={() => setCategory(c)}
                                className={`rounded-full border px-3 py-1 text-xs font-medium ${
                                    category === c ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-200 bg-white text-zinc-700"
                                }`}
                            >
                                {c}
                            </button>
                        ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <select
                            value={refFilter}
                            onChange={(e) => setRefFilter(e.target.value as "all" | "pure" | "ref")}
                            className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs"
                        >
                            <option value="all">全部类型</option>
                            <option value="pure">仅纯提示词</option>
                            <option value="ref">仅需参考图</option>
                        </select>
                        <select
                            value={targetCanvasId}
                            onChange={(e) => setTargetCanvasId(e.target.value)}
                            className="rounded-lg border border-indigo-200 bg-indigo-50/60 px-2.5 py-1.5 text-xs text-indigo-900"
                        >
                            <option value="">一键插画布目标...</option>
                            {projects.map((p) => (
                                <option key={p.id} value={p.canvasProjectId}>插入：{p.title}</option>
                            ))}
                        </select>
                        <div className="relative">
                            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-400" />
                            <input
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                placeholder="空格分隔多关键词检索..."
                                className="w-52 rounded-lg border border-zinc-200 bg-white py-1.5 pl-8 pr-3 text-xs"
                            />
                        </div>
                    </div>
                </section>

                {/* 提示词卡片列表 */}
                <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    {items.map((item) => (
                        <div key={item.id} className="flex flex-col justify-between rounded-2xl border border-zinc-200 bg-white p-4">
                            <div>
                                <div className="flex items-start justify-between gap-2">
                                    <div>
                                        <div className="flex flex-wrap items-center gap-1.5">
                                            <span className="rounded-md bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                                                {item.category}
                                            </span>
                                            <span className="rounded-md bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-600">
                                                {item.durationLabel} · {item.aspectRatio}
                                            </span>
                                            <span
                                                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                                    item.requiresReference
                                                        ? "bg-violet-50 text-violet-700"
                                                        : "bg-emerald-50 text-emerald-700"
                                                }`}
                                            >
                                                {item.requiresReference ? "需参考图" : "纯提示词"}
                                            </span>
                                        </div>
                                        <h3 className="mt-2 text-sm font-semibold text-zinc-950">{item.title}</h3>
                                    </div>
                                    <button
                                        onClick={() => void removeItem(item.id)}
                                        className="rounded-lg p-1.5 text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
                                        title="删除"
                                    >
                                        <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                </div>

                                <p className="mt-2 rounded-xl bg-zinc-50 p-3 text-xs leading-5 text-zinc-700">{item.promptText}</p>

                                <div className="mt-2.5 flex flex-wrap gap-1">
                                    {item.tags.map((t) => (
                                        <button
                                            key={t}
                                            onClick={() => setSearch(t)}
                                            className="rounded bg-zinc-100 px-2 py-0.5 text-[10px] text-zinc-600 hover:bg-zinc-200"
                                        >
                                            #{t}
                                        </button>
                                    ))}
                                </div>

                                {item.testRecords.length > 0 && (
                                    <div className="mt-3 space-y-1 rounded-xl border border-emerald-100 bg-emerald-50/40 p-2.5 text-[11px]">
                                        <div className="font-medium text-emerald-900">实测记录 ({item.testRecords.length})</div>
                                        {item.testRecords.slice(0, 2).map((r) => (
                                            <div key={r.id} className="flex items-center justify-between text-zinc-700">
                                                <span className="truncate">
                                                    [{r.model}] {r.note}
                                                </span>
                                                <span className="shrink-0 font-semibold text-amber-600">★ {r.rating}</span>
                                            </div>
                                        ))}
                                    </div>
                                )}

                                {testingId === item.id && (
                                    <div className="mt-3 space-y-2 rounded-xl border border-zinc-200 bg-zinc-50 p-2.5 text-xs">
                                        <div className="flex gap-2">
                                            <input
                                                value={testModel}
                                                onChange={(e) => setTestModel(e.target.value)}
                                                placeholder="实测模型"
                                                className="flex-1 rounded border border-zinc-200 bg-white px-2 py-1 text-xs"
                                            />
                                            <select
                                                value={testRating}
                                                onChange={(e) => setTestRating(Number(e.target.value))}
                                                className="rounded border border-zinc-200 bg-white px-2 py-1 text-xs"
                                            >
                                                {[5, 4, 3, 2, 1].map((n) => (
                                                    <option key={n} value={n}>{n} 分</option>
                                                ))}
                                            </select>
                                        </div>
                                        <div className="flex gap-2">
                                            <input
                                                value={testNote}
                                                onChange={(e) => setTestNote(e.target.value)}
                                                placeholder="实测结论（如：首帧稳定、无崩脸）"
                                                className="flex-1 rounded border border-zinc-200 bg-white px-2 py-1 text-xs"
                                            />
                                            <button
                                                onClick={() => void submitTestRecord(item.id)}
                                                className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white"
                                            >
                                                <CheckCircle2 className="h-3 w-3" />
                                                写回
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>

                            <div className="mt-3 flex items-center gap-1.5 border-t border-zinc-100 pt-3">
                                <button
                                    onClick={() => {
                                        void navigator.clipboard?.writeText(item.promptText);
                                        setNotice({ type: "ok", text: `已复制提示词「${item.title}」。` });
                                    }}
                                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50"
                                >
                                    <Copy className="h-3 w-3" />
                                    复制
                                </button>
                                <button
                                    onClick={() => setTestingId(testingId === item.id ? null : item.id)}
                                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50"
                                >
                                    <Star className="h-3 w-3" />
                                    写回实测
                                </button>
                                <button
                                    onClick={() => void insertToCanvas(item)}
                                    className="ml-auto inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-indigo-500"
                                >
                                    <PlusCircle className="h-3 w-3" />
                                    一键插入画布
                                </button>
                            </div>
                        </div>
                    ))}
                </section>
            </div>
        </div>
    );
}
