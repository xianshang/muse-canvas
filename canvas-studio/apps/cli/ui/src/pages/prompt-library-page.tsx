import { useCallback, useEffect, useState } from "react";
import {
    AlertTriangle,
    BookOpen,
    CheckCircle2,
    ChevronLeft,
    ChevronRight,
    Copy,
    Download,
    ExternalLink,
    ImageOff,
    Link2,
    Plus,
    PlusCircle,
    RefreshCw,
    Search,
    Star,
    Trash2,
    Upload,
    User,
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
    externalId: string;
    originType: string;
    authorName: string;
    authorUrl: string;
    originalUrl: string;
    sourceRepo: string;
    posterUrl: string;
    videoUrl: string;
    hasPrompt: boolean;
}

interface StudioProject {
    id: string;
    canvasProjectId: string;
    title: string;
}

interface ShotRecord {
    id: string;
    projectId: string;
    episode: number;
    scene: number;
    shot: number;
    title: string;
    prompt: string;
    aspectRatio: string;
    durationSec: number;
    characterAssetIds: string[];
    sceneAssetId: string | null;
    imageAssetId: string | null;
    firstFrameAssetId: string | null;
    lastFrameAssetId: string | null;
}

interface CurrentShotInfo {
    projectId: string;
    projectTitle: string;
    shotId: string;
    shotTitle: string;
    episode: number;
    scene: number;
    shot: number;
    aspectRatio: string;
    durationSec: number;
    characterCount: number;
    hasScene: boolean;
    hasFirstFrame: boolean;
    hasLastFrame: boolean;
    referenceOrder: string[];
}

interface PlaceholderMapping {
    placeholder: string;
    index: number;
    mapped: boolean;
    note: string;
    slot: { roleLabel: string; name: string; assetId: string } | null;
}

interface ApplyResponse {
    ok: boolean;
    shot: ShotRecord;
    promptItem: {
        id: string;
        title: string;
        originType: string;
        externalId: string;
        authorName: string;
        originalUrl: string;
        sourceRepo: string;
    };
    mapping: {
        kind: "video" | "image";
        prompt: string;
        rawPrompt: string;
        legend: string;
        referenceOrder: Array<{ index: number; roleLabel: string; name: string; assetId: string }>;
        placeholders: PlaceholderMapping[];
        warnings: string[];
        preserved: {
            characterAssetIds: string[];
            sceneAssetId: string | null;
            firstFrameAssetId: string | null;
            lastFrameAssetId: string | null;
        };
    };
}

const STORAGE_KEY_ACTIVE_SHOT = "muse_studio_active_shot_v1";
const PAGE_SIZE = 24;
const ORIGIN_LABELS: Record<string, string> = {
    muse_space: "Muse Space 案例库（原有）",
    awesome_muse_v2: "awesome-muse-video-2-prompts（独立来源）",
};
function originLabel(key: string): string {
    return ORIGIN_LABELS[key] ?? key;
}
function safeUrl(url: string): string {
    return /^https?:\/\//i.test(url || "") ? url : "";
}

function PosterThumb({ url, title }: { url: string; title: string }) {
    const [failed, setFailed] = useState(false);
    if (!url || failed) {
        return (
            <div className="flex h-20 w-28 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-400">
                <ImageOff className="h-4 w-4" />
            </div>
        );
    }
    return (
        <img
            src={url}
            alt={title}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setFailed(true)}
            className="h-20 w-28 shrink-0 rounded-lg bg-zinc-100 object-cover"
        />
    );
}

export default function PromptLibraryPage() {
    const [items, setItems] = useState<PromptItem[]>([]);
    const [categories, setCategories] = useState<string[]>([]);
    const [categoryCounts, setCategoryCounts] = useState<Array<{ name: string; count: number }>>([]);
    const [origins, setOrigins] = useState<Array<{ key: string; count: number }>>([]);
    const [total, setTotal] = useState(0);
    const [totalAll, setTotalAll] = useState(0);
    const [page, setPage] = useState(1);
    const [loading, setLoading] = useState(false);
    const [projects, setProjects] = useState<StudioProject[]>([]);
    const [targetCanvasId, setTargetCanvasId] = useState("");

    const [originFilter, setOriginFilter] = useState("all");
    const [category, setCategory] = useState("all");
    const [hasPromptFilter, setHasPromptFilter] = useState<"all" | "yes" | "no">("all");
    const [refFilter, setRefFilter] = useState<"all" | "pure" | "ref">("all");
    const [search, setSearch] = useState("");

    const [currentShot, setCurrentShot] = useState<CurrentShotInfo | null>(null);
    const [loadingShot, setLoadingShot] = useState(false);
    const [applyResult, setApplyResult] = useState<ApplyResponse | null>(null);
    const [applyingId, setApplyingId] = useState<string | null>(null);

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

    const loadCurrentShot = useCallback(async (): Promise<CurrentShotInfo | null> => {
        setLoadingShot(true);
        try {
            const raw = window.localStorage.getItem(STORAGE_KEY_ACTIVE_SHOT);
            if (!raw) {
                setCurrentShot(null);
                return null;
            }
            let stored: { projectId?: string; shotId?: string };
            try {
                stored = JSON.parse(raw) as { projectId?: string; shotId?: string };
            } catch {
                setCurrentShot(null);
                return null;
            }
            if (!stored.projectId || !stored.shotId) {
                setCurrentShot(null);
                return null;
            }
            const res = await studioFetch<{
                project: { id: string; title: string };
                shots: ShotRecord[];
                assets: Array<{ id: string; name: string }>;
            }>(`/api/studio/projects/${encodeURIComponent(stored.projectId)}/workspace`);
            if (!res.ok || !res.data) {
                setCurrentShot(null);
                return null;
            }
            const shot = res.data.shots.find((s) => s.id === stored.shotId);
            if (!shot) {
                setCurrentShot(null);
                return null;
            }
            const assetNames = new Map(res.data.assets.map((a) => [a.id, a.name]));
            const nameOf = (id: string) => assetNames.get(id) || id;
            const order: string[] = [];
            const seen = new Set<string>();
            const addReference = (id: string | null | undefined, role: string) => {
                if (!id || seen.has(id)) return;
                seen.add(id);
                order.push(`@Image${order.length + 1} ${role}「${nameOf(id)}」`);
            };
            const firstFrame = shot.firstFrameAssetId || shot.imageAssetId || "";
            addReference(firstFrame, "首帧");
            addReference(shot.lastFrameAssetId, "尾帧");
            for (const id of shot.characterAssetIds || []) {
                addReference(id, "角色定妆");
            }
            addReference(shot.sceneAssetId, "场景");
            const info: CurrentShotInfo = {
                projectId: res.data.project.id,
                projectTitle: res.data.project.title,
                shotId: shot.id,
                shotTitle: shot.title,
                episode: shot.episode,
                scene: shot.scene,
                shot: shot.shot,
                aspectRatio: shot.aspectRatio,
                durationSec: shot.durationSec,
                characterCount: (shot.characterAssetIds || []).length,
                hasScene: Boolean(shot.sceneAssetId),
                hasFirstFrame: Boolean(firstFrame),
                hasLastFrame: Boolean(shot.lastFrameAssetId),
                referenceOrder: order,
            };
            setCurrentShot(info);
            return info;
        } finally {
            setLoadingShot(false);
        }
    }, []);

    const load = useCallback(async () => {
        setLoading(true);
        const qs = new URLSearchParams();
        qs.set("page", String(page));
        qs.set("pageSize", String(PAGE_SIZE));
        if (originFilter !== "all") qs.set("originType", originFilter);
        if (category !== "all") qs.set("category", category);
        if (hasPromptFilter !== "all") qs.set("hasPrompt", hasPromptFilter);
        if (refFilter !== "all") qs.set("requiresReference", refFilter);
        if (search.trim()) qs.set("search", search.trim());

        const [pRes, projRes] = await Promise.all([
            studioFetch<{
                items: PromptItem[];
                categories: string[];
                categoryCounts: Array<{ name: string; count: number }>;
                origins: Array<{ key: string; count: number }>;
                total: number;
                totalAll: number;
            }>(`/api/studio/prompts?${qs.toString()}`),
            studioFetch<{ projects: StudioProject[] }>("/api/studio/projects"),
        ]);
        if (pRes.ok && pRes.data) {
            setItems(pRes.data.items);
            setCategories(pRes.data.categories);
            setCategoryCounts(pRes.data.categoryCounts || []);
            setOrigins(pRes.data.origins || []);
            setTotal(pRes.data.total);
            setTotalAll(pRes.data.totalAll);
        } else {
            setNotice({ type: "err", text: pRes.error || "加载提示词库失败" });
        }
        if (projRes.ok && projRes.data) {
            setProjects(projRes.data.projects);
            setTargetCanvasId((prev) => prev || projRes.data?.projects[0]?.canvasProjectId || "");
        }
        setLoading(false);
    }, [originFilter, category, hasPromptFilter, refFilter, search, page]);

    useEffect(() => {
        void load();
    }, [load]);

    useEffect(() => {
        void loadCurrentShot();
        const onFocus = () => {
            void loadCurrentShot();
        };
        window.addEventListener("focus", onFocus);
        return () => window.removeEventListener("focus", onFocus);
    }, [loadCurrentShot]);

    useEffect(() => {
        const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
        if (page > pages) setPage(pages);
    }, [total, page]);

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
        if (!item.hasPrompt) {
            setNotice({ type: "err", text: "该条目仅标题/原帖，没有提示词，不能插入画布。" });
            return;
        }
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

    const applyToCurrentShot = async (item: PromptItem) => {
        if (!item.hasPrompt) {
            setNotice({ type: "err", text: "该条目仅标题/原帖，没有提示词，不能套用到分镜。" });
            return;
        }
        const info = await loadCurrentShot();
        if (!info) {
            setNotice({ type: "err", text: "还没有选中分镜：请先到首页流水线点选一个分镜，再回来点「套用到当前分镜」。" });
            return;
        }
        setApplyingId(item.id);
        try {
            const res = await studioFetch<ApplyResponse>(
                `/api/studio/projects/${encodeURIComponent(info.projectId)}/shots/${encodeURIComponent(info.shotId)}/apply-prompt`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ promptId: item.id, kind: "video" }),
                },
            );
            if (res.ok && res.data) {
                setApplyResult(res.data);
                setNotice({
                    type: "ok",
                    text: `已将「${item.title}」写入分镜「${info.shotTitle}」的提示词，角色/场景/首尾帧参考保持不变。`,
                });
                await loadCurrentShot();
            } else {
                setNotice({ type: "err", text: res.error || "套用到分镜失败" });
            }
        } finally {
            setApplyingId(null);
        }
    };

    const removeItem = async (id: string) => {
        await studioFetch(`/api/studio/prompts/${encodeURIComponent(id)}`, { method: "DELETE" });
        await load();
    };

    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const originOptions = [{ key: "all", count: totalAll }, ...origins];

    return (
        <div className="h-full overflow-y-auto bg-zinc-50/70 px-6 py-6 text-zinc-900">
            <div className="mx-auto max-w-6xl space-y-5">
                <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-200 bg-white p-5">
                    <div>
                        <h1 className="inline-flex items-center gap-2 text-lg font-semibold text-zinc-950">
                            <BookOpen className="h-5 w-5 text-amber-600" />
                            本地提示词库 · 多来源 · 署名 · 套用到当前分镜
                        </h1>
                        <p className="mt-1 max-w-3xl text-xs leading-5 text-zinc-600">
                            支持按来源、分类、「有完整提示词」筛选与搜索；保留作者、原帖与来源仓库署名。选中带完整提示词的案例后可一键套用到当前选中分镜，
                            将替换该分镜原提示词，并按参考图顺序映射 @Image1/@Image2 等占位符（不改动角色定妆图、场景图、首尾帧绑定）。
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

                {/* 当前选中分镜 */}
                <section
                    data-testid="current-shot-bar"
                    className={`rounded-2xl border p-4 ${
                        currentShot ? "border-indigo-200 bg-indigo-50/60" : "border-amber-200 bg-amber-50/70"
                    }`}
                >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1">
                            {currentShot ? (
                                <>
                                    <div className="text-xs font-semibold text-indigo-950">
                                        当前选中分镜：{currentShot.projectTitle} · 第 {currentShot.episode} 集 第 {currentShot.scene} 场 第 {currentShot.shot} 镜「{currentShot.shotTitle}」
                                    </div>
                                    <div className="text-[11px] text-indigo-900/80">
                                        已绑定参考：角色定妆 {currentShot.characterCount} 个 / 场景 {currentShot.hasScene ? "已绑定" : "未绑定"} / 首帧 {currentShot.hasFirstFrame ? "已绑定" : "未绑定"} / 尾帧 {currentShot.hasLastFrame ? "已绑定" : "未绑定"}（套用提示词不会改动这些绑定）
                                    </div>
                                    <div className="text-[11px] text-indigo-900/70">
                                        视频参考顺序：{currentShot.referenceOrder.length > 0 ? currentShot.referenceOrder.join(" → ") : "未绑定参考图"}
                                    </div>
                                </>
                            ) : (
                                <div className="text-xs font-medium text-amber-900">
                                    尚未选中分镜：请先在首页流水线点选一个分镜，再回到本页点击「套用到当前分镜」。{loadingShot ? "（正在读取…）" : ""}
                                </div>
                            )}
                        </div>
                        <button
                            onClick={() => void loadCurrentShot()}
                            className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-indigo-800 hover:bg-indigo-50"
                        >
                            <RefreshCw className="h-3 w-3" />
                            刷新当前分镜
                        </button>
                    </div>
                </section>

                {/* 套用结果与占位符映射 */}
                {applyResult && (
                    <section data-testid="apply-result" className="space-y-2 rounded-2xl border border-emerald-200 bg-emerald-50/60 p-4 text-xs">
                        <div className="flex items-start justify-between gap-2">
                            <div className="font-semibold text-emerald-950">
                                已套用到分镜：{applyResult.shot.title}（{applyResult.promptItem.title}）
                            </div>
                            <button onClick={() => setApplyResult(null)} className="text-[11px] text-zinc-500 hover:text-zinc-800">
                                关闭
                            </button>
                        </div>
                        <div className="text-emerald-900/90">
                            参考图顺序（视频）：{applyResult.mapping.referenceOrder.length > 0
                                ? applyResult.mapping.referenceOrder.map((s) => `@Image${s.index}=${s.roleLabel}「${s.name}」`).join(" → ")
                                : "未绑定参考图"}
                        </div>
                        {applyResult.mapping.placeholders.length > 0 && (
                            <div className="space-y-1 rounded-xl border border-emerald-200 bg-white/80 p-2.5">
                                <div className="font-medium text-emerald-900">占位符映射</div>
                                {applyResult.mapping.placeholders.map((p) => (
                                    <div key={p.placeholder} className={p.mapped ? "text-zinc-700" : "text-amber-800"}>
                                        {p.placeholder} → {p.slot ? `第 ${p.index} 张参考图：${p.slot.roleLabel}「${p.slot.name}」` : `未绑定（当前分镜只有 ${applyResult.mapping.referenceOrder.length} 张参考图）`}
                                    </div>
                                ))}
                            </div>
                        )}
                        {applyResult.mapping.warnings.map((w, idx) => (
                            <div key={idx} className="flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 p-2 text-amber-900">
                                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>{w}</span>
                            </div>
                        ))}
                        <div className="text-[11px] text-zinc-600">
                            已保留绑定：角色定妆 {applyResult.mapping.preserved.characterAssetIds.length} 个 / 场景{" "}
                            {applyResult.mapping.preserved.sceneAssetId ? "已绑定" : "未绑定"} / 首帧{" "}
                            {applyResult.mapping.preserved.firstFrameAssetId ? "已绑定" : "未绑定"} / 尾帧{" "}
                            {applyResult.mapping.preserved.lastFrameAssetId ? "已绑定" : "未绑定"}；写入分镜的提示词开头已附带参考图映射说明。
                        </div>
                    </section>
                )}

                {showCreate && (
                    <section className="space-y-3 rounded-2xl border border-amber-200 bg-white p-4">
                        <div className="text-xs font-semibold text-zinc-900">新增本地提示词模板（规范：分类·场景+时长）</div>
                        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-4">
                            <input
                                value={newTitle}
                                onChange={(e) => setNewTitle(e.target.value)}
                                placeholder="标题（例：短剧悬疑·雨巷回眸 5s）"
                                className="rounded-lg border border-zinc-200 px-3 py-2 text-xs md:col-span-2"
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

                {/* 来源筛选 */}
                <section className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-3.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                        <span className="mr-1 text-[11px] font-medium text-zinc-500">来源</span>
                        {originOptions.map((o) => (
                            <button
                                key={o.key}
                                data-testid={`origin-filter-${o.key}`}
                                onClick={() => {
                                    setOriginFilter(o.key);
                                    setPage(1);
                                }}
                                className={`rounded-full border px-3 py-1 text-xs font-medium ${
                                    originFilter === o.key
                                        ? "border-zinc-900 bg-zinc-900 text-white"
                                        : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
                                }`}
                            >
                                {o.key === "all" ? "全部来源" : originLabel(o.key)}（{o.count}）
                            </button>
                        ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <select
                            value={category}
                            onChange={(e) => {
                                setCategory(e.target.value);
                                setPage(1);
                            }}
                            className="max-w-[220px] rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs"
                        >
                            <option value="all">全部分类（{totalAll}）</option>
                            {(categoryCounts.length > 0 ? categoryCounts : categories.map((c) => ({ name: c, count: 0 }))).map((c) => (
                                <option key={c.name} value={c.name}>
                                    {c.name}{c.count ? `（${c.count}）` : ""}
                                </option>
                            ))}
                        </select>
                        <select
                            value={hasPromptFilter}
                            onChange={(e) => {
                                setHasPromptFilter(e.target.value as "all" | "yes" | "no");
                                setPage(1);
                            }}
                            className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs"
                        >
                            <option value="all">全部提示词状态</option>
                            <option value="yes">仅有完整提示词</option>
                            <option value="no">仅标题/原帖，无提示词</option>
                        </select>
                        <select
                            value={refFilter}
                            onChange={(e) => {
                                setRefFilter(e.target.value as "all" | "pure" | "ref");
                                setPage(1);
                            }}
                            className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs"
                        >
                            <option value="all">全部参考图类型</option>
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
                        <div className="relative ml-auto">
                            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-400" />
                            <input
                                value={search}
                                onChange={(e) => {
                                    setSearch(e.target.value);
                                    setPage(1);
                                }}
                                placeholder="搜索标题/提示词/作者/仓库..."
                                className="w-56 rounded-lg border border-zinc-200 bg-white py-1.5 pl-8 pr-3 text-xs"
                            />
                        </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 pt-2.5 text-[11px] text-zinc-500">
                        <span>
                            共 {total} 条（全库 {totalAll} 条）· 第 {page} / {pages} 页{loading ? " · 加载中…" : ""}
                        </span>
                        <div className="flex items-center gap-1.5">
                            <button
                                disabled={page <= 1 || loading}
                                onClick={() => setPage((p) => Math.max(1, p - 1))}
                                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
                            >
                                <ChevronLeft className="h-3 w-3" />
                                上一页
                            </button>
                            <button
                                disabled={page >= pages || loading}
                                onClick={() => setPage((p) => Math.min(pages, p + 1))}
                                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
                            >
                                下一页
                                <ChevronRight className="h-3 w-3" />
                            </button>
                        </div>
                    </div>
                </section>

                {/* 提示词卡片列表 */}
                <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    {items.map((item) => {
                        const authorHref = safeUrl(item.authorUrl) || safeUrl(item.originalUrl);
                        const originalHref = safeUrl(item.originalUrl);
                        const repoHref = item.sourceRepo ? `https://github.com/${item.sourceRepo}` : "";
                        const isAwesome = item.originType === "awesome_muse_v2";
                        return (
                            <div
                                key={item.id}
                                data-testid={`prompt-card-${item.id}`}
                                data-origin={item.originType}
                                className="flex flex-col justify-between rounded-2xl border border-zinc-200 bg-white p-4"
                            >
                                <div>
                                    <div className="flex items-start gap-3">
                                        <PosterThumb url={safeUrl(item.posterUrl)} title={item.title} />
                                        <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <span
                                                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${
                                                        isAwesome
                                                            ? "bg-sky-50 text-sky-800"
                                                            : "bg-amber-50 text-amber-800"
                                                    }`}
                                                >
                                                    {isAwesome ? "独立来源 · awesome_muse_v2" : "Muse Space 案例库"}
                                                </span>
                                                <span className="rounded-md bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-600">
                                                    {item.category}
                                                </span>
                                                <span
                                                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                                        item.hasPrompt
                                                            ? "bg-emerald-50 text-emerald-700"
                                                            : "bg-amber-100 text-amber-800"
                                                    }`}
                                                >
                                                    {item.hasPrompt ? "有完整提示词" : "仅标题/原帖，无提示词"}
                                                </span>
                                            </div>
                                            <h3 className="mt-1.5 break-words text-sm font-semibold text-zinc-950">{item.title}</h3>
                                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500">
                                                <span>时长 {item.durationLabel || "未标注"}</span>
                                                <span>· 画幅 {item.aspectRatio || "未标注"}</span>
                                                <span>· 模型 {item.models[0] || "未标注"}</span>
                                                <span
                                                    className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                                                        item.requiresReference
                                                            ? "bg-violet-50 text-violet-700"
                                                            : "bg-emerald-50 text-emerald-700"
                                                    }`}
                                                >
                                                    {item.requiresReference ? "需参考图" : "纯提示词"}
                                                </span>
                                            </div>
                                        </div>
                                        <button
                                            onClick={() => void removeItem(item.id)}
                                            className="rounded-lg p-1.5 text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
                                            title="删除"
                                        >
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </button>
                                    </div>

                                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
                                        {item.authorName &&
                                            (authorHref ? (
                                                <a
                                                    href={authorHref}
                                                    target="_blank"
                                                    rel="noreferrer"
                                                    className="inline-flex items-center gap-1 hover:text-indigo-600"
                                                >
                                                    <User className="h-3 w-3" />
                                                    作者：{item.authorName}
                                                </a>
                                            ) : (
                                                <span className="inline-flex items-center gap-1">
                                                    <User className="h-3 w-3" />
                                                    作者：{item.authorName}
                                                </span>
                                            ))}
                                        {originalHref && (
                                            <a
                                                href={originalHref}
                                                target="_blank"
                                                rel="noreferrer"
                                                className="inline-flex items-center gap-1 hover:text-indigo-600"
                                            >
                                                <ExternalLink className="h-3 w-3" />
                                                原帖
                                            </a>
                                        )}
                                        {repoHref && (
                                            <a
                                                href={repoHref}
                                                target="_blank"
                                                rel="noreferrer"
                                                className="inline-flex items-center gap-1 hover:text-indigo-600"
                                            >
                                                <Link2 className="h-3 w-3" />
                                                {item.sourceRepo}
                                            </a>
                                        )}
                                        {item.externalId && <span className="text-zinc-400">#{item.externalId}</span>}
                                    </div>

                                    {item.hasPrompt ? (
                                        <p className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap rounded-xl bg-zinc-50 p-3 text-xs leading-5 text-zinc-700">
                                            {item.promptText}
                                        </p>
                                    ) : (
                                        <div className="mt-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                                            仅标题 / 原帖，无提示词 —— 不可套用到分镜，可点击上方「原帖」查看原视频与说明。
                                        </div>
                                    )}

                                    <div className="mt-2.5 flex flex-wrap gap-1">
                                        {item.tags.map((t) => (
                                            <button
                                                key={t}
                                                onClick={() => {
                                                    setSearch(t);
                                                    setPage(1);
                                                }}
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

                                <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-zinc-100 pt-3">
                                    <button
                                        disabled={!item.hasPrompt}
                                        onClick={() => {
                                            if (!item.hasPrompt) return;
                                            void navigator.clipboard?.writeText(item.promptText);
                                            setNotice({ type: "ok", text: `已复制提示词「${item.title}」。` });
                                        }}
                                        title={item.hasPrompt ? "复制提示词" : "仅标题/原帖，无提示词"}
                                        className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                        <Copy className="h-3 w-3" />
                                        复制
                                    </button>
                                    {item.hasPrompt && (
                                        <button
                                            onClick={() => setTestingId(testingId === item.id ? null : item.id)}
                                            className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50"
                                        >
                                            <Star className="h-3 w-3" />
                                            写回实测
                                        </button>
                                    )}
                                    <button
                                        disabled={!item.hasPrompt || applyingId === item.id}
                                        onClick={() => void applyToCurrentShot(item)}
                                        title={
                                            !item.hasPrompt
                                                ? "仅标题/原帖，无提示词，不可套用"
                                                : currentShot
                                                  ? `套用到分镜「${currentShot.shotTitle}」`
                                                  : "请先在首页流水线选中分镜"
                                        }
                                        className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                        <CheckCircle2 className="h-3 w-3" />
                                        {applyingId === item.id ? "套用中…" : "套用到当前分镜"}
                                    </button>
                                    <button
                                        disabled={!item.hasPrompt}
                                        onClick={() => void insertToCanvas(item)}
                                        title={item.hasPrompt ? "一键插入画布" : "仅标题/原帖，无提示词"}
                                        className="ml-auto inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-[11px] font-medium text-indigo-800 hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                        <PlusCircle className="h-3 w-3" />
                                        一键插入画布
                                    </button>
                                </div>
                            </div>
                        );
                    })}
                </section>
                {!loading && items.length === 0 && (
                    <div className="rounded-2xl border border-dashed border-zinc-300 bg-white p-8 text-center text-xs text-zinc-500">
                        当前筛选条件下没有匹配的提示词案例。
                    </div>
                )}
            </div>
        </div>
    );
}
