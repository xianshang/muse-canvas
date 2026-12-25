import { useCallback, useEffect, useState } from "react";
import {
    HardDrive,
    Images,
    Lock,
    PlusCircle,
    Search,
    Trash2,
    Unlock,
    Upload,
} from "lucide-react";
import { CATEGORY_LABELS, formatBytes, LICENSE_LABELS, studioFetch } from "../lib/studio-api";

interface StudioAsset {
    id: string;
    category: string;
    name: string;
    sha256: string;
    mimeType: string;
    sizeBytes: number;
    tags: string[];
    version: number;
    lineageId: string;
    locked: boolean;
    licenseStatus: string;
    sourceNote: string;
    prompt: string;
    url: string;
    createdAt: string;
}

interface StudioProject {
    id: string;
    canvasProjectId: string;
    title: string;
}

export default function StudioAssetsPage() {
    const [assets, setAssets] = useState<StudioAsset[]>([]);
    const [cas, setCas] = useState<{ uniqueBlobs: number; uniqueBytes: number; dedupedRefs: number }>({ uniqueBlobs: 0, uniqueBytes: 0, dedupedRefs: 0 });
    const [projects, setProjects] = useState<StudioProject[]>([]);
    const [targetCanvasId, setTargetCanvasId] = useState("");
    const [category, setCategory] = useState("all");
    const [search, setSearch] = useState("");
    const [lockedOnly, setLockedOnly] = useState(false);

    const [uploadCategory, setUploadCategory] = useState("character");
    const [uploadLicense, setUploadLicense] = useState("self_owned");
    const [uploadTags, setUploadTags] = useState("定妆 主角");
    const [uploading, setUploading] = useState(false);
    const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);

    const load = useCallback(async () => {
        const qs = new URLSearchParams();
        if (category !== "all") qs.set("category", category);
        if (search.trim()) qs.set("search", search.trim());
        if (lockedOnly) qs.set("locked", "1");

        const [aRes, pRes] = await Promise.all([
            studioFetch<{ assets: StudioAsset[]; cas: { uniqueBlobs: number; uniqueBytes: number; dedupedRefs: number } }>(`/api/studio/assets?${qs.toString()}`),
            studioFetch<{ projects: StudioProject[] }>("/api/studio/projects"),
        ]);
        if (aRes.ok && aRes.data) {
            setAssets(aRes.data.assets);
            setCas(aRes.data.cas);
        }
        if (pRes.ok && pRes.data) {
            setProjects(pRes.data.projects);
            if (!targetCanvasId && pRes.data.projects.length > 0) {
                setTargetCanvasId(pRes.data.projects[0].canvasProjectId);
            }
        }
    }, [category, search, lockedOnly, targetCanvasId]);

    useEffect(() => {
        void load();
    }, [load]);

    const handleUpload = async (file: File | null) => {
        if (!file) return;
        setUploading(true);
        const qs = new URLSearchParams({
            category: uploadCategory,
            licenseStatus: uploadLicense,
            tags: uploadTags,
            sourceNote: `本地上传：${file.name}`,
        });
        const res = await studioFetch<{ asset: StudioAsset; deduplicated: boolean }>(
            `/api/studio/assets/upload?${qs.toString()}`,
            {
                method: "POST",
                headers: {
                    "Content-Type": file.type || "application/octet-stream",
                    "X-File-Name": encodeURIComponent(file.name),
                },
                body: file,
            },
        );
        setUploading(false);
        if (res.ok && res.data) {
            setNotice({
                type: "ok",
                text: res.data.deduplicated
                    ? `已命中 SHA-256 内容寻址去重！复用已有底层文件（${res.data.asset.sha256.slice(0, 12)}...），零额外磁盘占用。`
                    : `已入库资产「${res.data.asset.name}」（SHA-256: ${res.data.asset.sha256.slice(0, 12)}...）。`,
            });
            await load();
        } else {
            setNotice({ type: "err", text: res.error || "上传失败" });
        }
    };

    const toggleLock = async (asset: StudioAsset) => {
        const endpoint = asset.locked ? "unlock" : "lock";
        const res = await studioFetch(`/api/studio/assets/${encodeURIComponent(asset.id)}/${endpoint}`, { method: "POST" });
        if (res.ok) {
            setNotice({
                type: "ok",
                text: asset.locked
                    ? `已解除「${asset.name}」v${asset.version} 锁定。`
                    : `已锁定「${asset.name}」v${asset.version} 为该角色/资产谱系的唯一权威版本，后续分镜与续集自动复用此定妆。`,
            });
            await load();
        }
    };

    const insertToCanvas = async (asset: StudioAsset) => {
        if (!targetCanvasId) {
            setNotice({ type: "err", text: "请先在「分镜道」或「创作编排」创建一个项目画布。" });
            return;
        }
        const res = await studioFetch(`/api/studio/assets/${encodeURIComponent(asset.id)}/insert-canvas`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ canvasProjectId: targetCanvasId }),
        });
        if (res.ok) {
            setNotice({ type: "ok", text: `已将「${asset.name}」一键插入目标画布，可直接拖线为 @Image 参考节点。` });
        } else {
            setNotice({ type: "err", text: res.error || "插入画布失败" });
        }
    };

    const removeAsset = async (asset: StudioAsset) => {
        await studioFetch(`/api/studio/assets/${encodeURIComponent(asset.id)}`, { method: "DELETE" });
        await load();
    };

    const tabs = ["all", "character", "scene", "prop", "costume", "image", "video", "final_video", "bgm", "sfx", "voice"];

    return (
        <div className="h-full overflow-y-auto bg-zinc-50/70 px-6 py-6 text-zinc-900">
            <div className="mx-auto max-w-6xl space-y-5">
                <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-200 bg-white p-5">
                    <div>
                        <h1 className="inline-flex items-center gap-2 text-lg font-semibold text-zinc-950">
                            <Images className="h-5 w-5 text-emerald-600" />
                            本地资产库 · 内容寻址去重 & 角色定妆锁版
                        </h1>
                        <p className="mt-1 text-xs text-zinc-600">
                            所有图片、角色三视图、视频片段、音频与成片统一按 SHA-256 哈希去重存储，支持角色定妆版本锁定防换脸漂移与一键插入画布。
                        </p>
                    </div>
                    <div className="inline-flex items-center gap-2 rounded-xl border border-zinc-200 bg-zinc-50 px-3.5 py-2 text-xs">
                        <HardDrive className="h-4 w-4 text-emerald-600" />
                        <span>CAS 去重池：{cas.uniqueBlobs} 物理对象 · 已去重 {cas.dedupedRefs} 次引用 · {formatBytes(cas.uniqueBytes)}</span>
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

                {/* 上传 & 一键插入目标画布栏 */}
                <section className="grid grid-cols-1 gap-3 rounded-2xl border border-zinc-200 bg-white p-4 md:grid-cols-12">
                    <select
                        value={uploadCategory}
                        onChange={(e) => setUploadCategory(e.target.value)}
                        className="md:col-span-2 rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-xs"
                    >
                        {tabs.filter((t) => t !== "all").map((t) => (
                            <option key={t} value={t}>{CATEGORY_LABELS[t] || t}</option>
                        ))}
                    </select>
                    <select
                        value={uploadLicense}
                        onChange={(e) => setUploadLicense(e.target.value)}
                        className="md:col-span-2 rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-xs"
                    >
                        {Object.entries(LICENSE_LABELS).map(([k, v]) => (
                            <option key={k} value={k}>{v.label}</option>
                        ))}
                    </select>
                    <input
                        value={uploadTags}
                        onChange={(e) => setUploadTags(e.target.value)}
                        placeholder="空格分隔标签"
                        className="md:col-span-3 rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                    />
                    <label className="md:col-span-2 inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-zinc-950 px-3 py-2 text-xs font-medium text-white hover:bg-zinc-800">
                        <Upload className="h-3.5 w-3.5" />
                        {uploading ? "上传中..." : "上传本地素材"}
                        <input type="file" className="hidden" onChange={(e) => void handleUpload(e.target.files?.[0] ?? null)} />
                    </label>
                    <select
                        value={targetCanvasId}
                        onChange={(e) => setTargetCanvasId(e.target.value)}
                        className="md:col-span-3 rounded-lg border border-indigo-200 bg-indigo-50/60 px-2.5 py-2 text-xs text-indigo-900"
                    >
                        <option value="">一键插画布目标项目...</option>
                        {projects.map((p) => (
                            <option key={p.id} value={p.canvasProjectId}>插入到：{p.title}</option>
                        ))}
                    </select>
                </section>

                {/* 分类过滤与搜索 */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                        {tabs.map((t) => (
                            <button
                                key={t}
                                onClick={() => setCategory(t)}
                                className={`rounded-full border px-3 py-1 text-xs font-medium ${
                                    category === t
                                        ? "border-zinc-900 bg-zinc-900 text-white"
                                        : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
                                }`}
                            >
                                {CATEGORY_LABELS[t] || t}
                            </button>
                        ))}
                    </div>
                    <div className="flex items-center gap-2">
                        <label className="inline-flex items-center gap-1.5 text-xs text-zinc-700">
                            <input type="checkbox" checked={lockedOnly} onChange={(e) => setLockedOnly(e.target.checked)} />
                            仅看已锁版
                        </label>
                        <div className="relative">
                            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-400" />
                            <input
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                placeholder="搜索名称 / 标签 / 提示词..."
                                className="w-52 rounded-lg border border-zinc-200 bg-white py-1.5 pl-8 pr-3 text-xs"
                            />
                        </div>
                    </div>
                </div>

                {/* 资产卡片网格 */}
                <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    {assets.length === 0 ? (
                        <div className="col-span-full rounded-2xl border border-dashed border-zinc-300 bg-white p-10 text-center text-xs text-zinc-500">
                            暂无匹配资产。上传本地素材或从「创作编排 / 合片台 / 音源频道」生成的素材会自动入库于此。
                        </div>
                    ) : (
                        assets.map((a) => {
                            const lic = LICENSE_LABELS[a.licenseStatus] ?? LICENSE_LABELS.unknown;
                            return (
                                <div key={a.id} className="flex flex-col justify-between rounded-2xl border border-zinc-200 bg-white p-4">
                                    <div>
                                        <div className="mb-2 flex items-center justify-between gap-2">
                                            <span className="rounded-md bg-zinc-100 px-2 py-0.5 text-[11px] font-medium text-zinc-700">
                                                {CATEGORY_LABELS[a.category] || a.category} · v{a.version}
                                            </span>
                                            <div className="flex items-center gap-1">
                                                {a.locked && (
                                                    <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-800">
                                                        <Lock className="h-2.5 w-2.5" />
                                                        定妆锁版
                                                    </span>
                                                )}
                                                <span className={`rounded-full border px-2 py-0.5 text-[10px] ${lic.color}`}>{lic.label}</span>
                                            </div>
                                        </div>

                                        {a.mimeType.startsWith("image/") ? (
                                            <img src={a.url} alt={a.name} className="h-40 w-full rounded-xl border border-zinc-100 object-cover" />
                                        ) : a.mimeType.startsWith("video/") ? (
                                            <video src={a.url} controls className="h-40 w-full rounded-xl bg-black object-cover" />
                                        ) : a.mimeType.startsWith("audio/") ? (
                                            <div className="flex h-24 items-center justify-center rounded-xl bg-sky-50/70 px-3">
                                                <audio src={a.url} controls className="w-full" />
                                            </div>
                                        ) : (
                                            <div className="flex h-24 items-center justify-center rounded-xl bg-zinc-100 text-xs text-zinc-500">
                                                {a.mimeType}
                                            </div>
                                        )}

                                        <h3 className="mt-3 truncate text-sm font-semibold text-zinc-950">{a.name}</h3>
                                        <div className="mt-1 flex items-center justify-between text-[11px] text-zinc-500">
                                            <span className="font-mono">SHA256: {a.sha256.slice(0, 10)}</span>
                                            <span>{formatBytes(a.sizeBytes)}</span>
                                        </div>
                                        {a.tags.length > 0 && (
                                            <div className="mt-2 flex flex-wrap gap-1">
                                                {a.tags.map((t) => (
                                                    <span key={t} className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-600">
                                                        #{t}
                                                    </span>
                                                ))}
                                            </div>
                                        )}
                                    </div>

                                    <div className="mt-3 flex items-center gap-1.5 border-t border-zinc-100 pt-3">
                                        <button
                                            onClick={() => void toggleLock(a)}
                                            className={`inline-flex flex-1 items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium ${
                                                a.locked
                                                    ? "border-emerald-300 bg-emerald-50 text-emerald-800"
                                                    : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
                                            }`}
                                        >
                                            {a.locked ? <Unlock className="h-3 w-3" /> : <Lock className="h-3 w-3" />}
                                            {a.locked ? "解除锁版" : "定妆锁版"}
                                        </button>
                                        <button
                                            onClick={() => void insertToCanvas(a)}
                                            className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-indigo-600 px-2 py-1.5 text-[11px] font-medium text-white hover:bg-indigo-500"
                                        >
                                            <PlusCircle className="h-3 w-3" />
                                            插入画布
                                        </button>
                                        <button
                                            onClick={() => void removeAsset(a)}
                                            className="rounded-lg border border-rose-200 p-1.5 text-rose-600 hover:bg-rose-50"
                                            title="删除资产记录"
                                        >
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </button>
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
