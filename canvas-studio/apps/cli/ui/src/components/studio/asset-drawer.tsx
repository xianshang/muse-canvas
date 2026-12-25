import { useRef, useState } from "react";
import {
    ArrowUpRight,
    CheckCircle2,
    Download,
    Film,
    Image as ImageIcon,
    Loader2,
    Lock,
    Music,
    Unlock,
    Upload,
    UserCheck,
} from "lucide-react";
import { CATEGORY_LABELS, formatBytes } from "../../lib/studio-api";
import type { AssetDrawerTab, ExportJobItem, StudioAsset } from "./types";

interface StudioAssetDrawerProps {
    activeTab: AssetDrawerTab;
    onChangeTab: (tab: AssetDrawerTab) => void;
    assets: StudioAsset[];
    projectAssetIds: string[];
    exportsList: ExportJobItem[];
    activeProjectId: string | null;
    selectedShotId: string | null;
    onToggleLock: (asset: StudioAsset) => Promise<void>;
    onReuseAsset: (asset: StudioAsset) => Promise<void>;
    onUploadFiles: (files: File[]) => Promise<void>;
    uploading: boolean;
}

const TABS: Array<{ id: AssetDrawerTab; label: string }> = [
    { id: "casting", label: "角色定妆" },
    { id: "images", label: "分镜图" },
    { id: "media", label: "视频音轨" },
    { id: "finals", label: "最终成片" },
];

export function StudioAssetDrawer({
    activeTab,
    onChangeTab,
    assets,
    projectAssetIds,
    exportsList,
    activeProjectId,
    selectedShotId,
    onToggleLock,
    onReuseAsset,
    onUploadFiles,
    uploading,
}: StudioAssetDrawerProps) {
    const [scope, setScope] = useState<"project" | "all">("all");
    const [busyId, setBusyId] = useState<string | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    const projectSet = new Set(projectAssetIds);
    const scopedAssets =
        scope === "project" && projectAssetIds.length > 0
            ? assets.filter((a) => projectSet.has(a.id))
            : assets;

    const castingAssets = scopedAssets.filter((a) => a.category === "character" || a.category === "scene");
    const imageAssets = scopedAssets.filter((a) => a.category === "image" || a.category === "prop" || a.category === "costume");
    const mediaAssets = scopedAssets.filter(
        (a) => a.category === "video" || a.category === "bgm" || a.category === "voice" || a.category === "sfx" || a.category === "ambience",
    );
    const finalAssets = scopedAssets.filter((a) => a.category === "final_video");
    const completedExports = exportsList.filter((e) => e.status === "completed" && e.outputUrl);

    const counts: Record<AssetDrawerTab, number> = {
        casting: castingAssets.length,
        images: imageAssets.length,
        media: mediaAssets.length,
        finals: completedExports.length + finalAssets.length,
    };

    const runAction = async (id: string, fn: () => Promise<void>) => {
        setBusyId(id);
        try {
            await fn();
        } finally {
            setBusyId(null);
        }
    };

    return (
        <aside className="w-[318px] xl:w-[336px] shrink-0 bg-white border-l border-slate-200/90 flex flex-col h-full overflow-hidden">
            {/* 头部 */}
            <div className="px-3.5 py-3 border-b border-slate-200/80 flex items-center justify-between gap-2 shrink-0">
                <div>
                    <div className="text-[13px] font-semibold text-slate-900">项目资产抽屉</div>
                    <div className="text-[11px] text-slate-400">SQLite + CAS 去重 · 一键复用</div>
                </div>
                <div className="flex items-center gap-1.5">
                    <button
                        type="button"
                        onClick={() => setScope((s) => (s === "all" ? "project" : "all"))}
                        className="h-7 px-2 rounded-md border border-slate-200 text-[11px] text-slate-600 hover:bg-slate-50 transition"
                        title="切换仅看当前项目或全部本地资产"
                    >
                        {scope === "project" ? "本项目" : "全部"}
                    </button>
                    <button
                        type="button"
                        disabled={uploading}
                        onClick={() => fileInputRef.current?.click()}
                        className="h-7 px-2.5 rounded-md bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-[11px] font-medium inline-flex items-center gap-1 transition"
                    >
                        {uploading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />}
                        <span>上传</span>
                    </button>
                    <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        accept=".png,.jpg,.jpeg,.webp,.mp4,.mov,.webm,.mp3,.wav,.m4a"
                        className="hidden"
                        onChange={(e) => {
                            const list = Array.from(e.target.files ?? []);
                            e.target.value = "";
                            if (list.length > 0) void onUploadFiles(list);
                        }}
                    />
                </div>
            </div>

            {/* 4 个清晰标签页 */}
            <div className="grid grid-cols-4 gap-1 p-1.5 bg-slate-50/90 border-b border-slate-200/80 shrink-0">
                {TABS.map((t) => {
                    const active = activeTab === t.id;
                    return (
                        <button
                            key={t.id}
                            type="button"
                            onClick={() => onChangeTab(t.id)}
                            className={`py-1.5 px-1 rounded-md text-[11px] font-medium transition text-center truncate ${
                                active
                                    ? "bg-white text-indigo-700 shadow-xs border border-slate-200/70"
                                    : "text-slate-500 hover:text-slate-800"
                            }`}
                        >
                            {t.label}
                            <span className={`ml-0.5 text-[10px] ${active ? "text-indigo-500" : "text-slate-400"}`}>
                                {counts[t.id]}
                            </span>
                        </button>
                    );
                })}
            </div>

            {/* 列表区 */}
            <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
                {/* Tab 1: 角色定妆（带锁版标识与一键锁/解锁） */}
                {activeTab === "casting" && (
                    <>
                        {castingAssets.length === 0 ? (
                            <EmptyHint
                                icon={<UserCheck className="h-6 w-6 text-slate-300" />}
                                title="暂无角色定妆或场景图"
                                desc="在左栏拖入角色参考图，或在中间流水线第 2 步生成定妆照。"
                            />
                        ) : (
                            <div className="grid grid-cols-2 gap-2.5">
                                {castingAssets.map((a) => {
                                    const isProj = projectSet.has(a.id);
                                    return (
                                        <div
                                            key={a.id}
                                            className={`rounded-xl border overflow-hidden bg-white flex flex-col transition ${
                                                a.locked
                                                    ? "border-emerald-300 ring-1 ring-emerald-100"
                                                    : "border-slate-200 hover:border-slate-300"
                                            }`}
                                        >
                                            <div className="relative aspect-[4/3] bg-slate-100 overflow-hidden">
                                                <img
                                                    src={a.url}
                                                    alt={a.name}
                                                    className="w-full h-full object-cover"
                                                    loading="lazy"
                                                />
                                                <span
                                                    className={`absolute top-1.5 left-1.5 text-[10px] font-medium px-1.5 py-0.5 rounded-full backdrop-blur-xs ${
                                                        a.locked
                                                            ? "bg-emerald-600/90 text-white"
                                                            : "bg-slate-900/65 text-white"
                                                    }`}
                                                >
                                                    {a.locked ? "已锁版" : CATEGORY_LABELS[a.category] || a.category}
                                                </span>
                                                {isProj && (
                                                    <span className="absolute top-1.5 right-1.5 text-[9px] px-1.5 py-0.5 rounded-full bg-indigo-600/90 text-white">
                                                        本项目
                                                    </span>
                                                )}
                                            </div>
                                            <div className="p-2 flex-1 flex flex-col justify-between gap-1.5">
                                                <div>
                                                    <div className="text-xs font-medium text-slate-800 truncate" title={a.name}>
                                                        {a.name}
                                                    </div>
                                                    <div className="text-[10px] text-slate-400">
                                                        v{a.version} · {formatBytes(a.sizeBytes)}
                                                    </div>
                                                </div>
                                                <div className="flex items-center gap-1">
                                                    <button
                                                        type="button"
                                                        disabled={busyId === a.id}
                                                        onClick={() => void runAction(a.id, () => onToggleLock(a))}
                                                        className={`flex-1 h-6 rounded-md text-[10px] font-medium inline-flex items-center justify-center gap-1 border transition ${
                                                            a.locked
                                                                ? "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                                                                : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                                                        }`}
                                                    >
                                                        {a.locked ? <Unlock className="h-2.5 w-2.5" /> : <Lock className="h-2.5 w-2.5" />}
                                                        <span>{a.locked ? "解锁" : "锁版"}</span>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        disabled={!activeProjectId || busyId === a.id}
                                                        onClick={() => void runAction(a.id, () => onReuseAsset(a))}
                                                        className="h-6 px-1.5 rounded-md bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-[10px] font-medium inline-flex items-center gap-0.5 disabled:opacity-40 transition"
                                                        title="一键绑定到当前项目分镜"
                                                    >
                                                        <span>复用</span>
                                                        <ArrowUpRight className="h-2.5 w-2.5" />
                                                    </button>
                                                </div>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </>
                )}

                {/* Tab 2: 分镜图 */}
                {activeTab === "images" && (
                    <>
                        {imageAssets.length === 0 ? (
                            <EmptyHint
                                icon={<ImageIcon className="h-6 w-6 text-slate-300" />}
                                title="暂无分镜图素材"
                                desc="在中间第 3 步批量出图，或直接上传分镜图片即可一键挂接到分镜。"
                            />
                        ) : (
                            <div className="grid grid-cols-2 gap-2.5">
                                {imageAssets.map((a) => (
                                    <div
                                        key={a.id}
                                        className="rounded-xl border border-slate-200 hover:border-slate-300 overflow-hidden bg-white flex flex-col"
                                    >
                                        <div className="relative aspect-[4/3] bg-slate-100 overflow-hidden">
                                            <img src={a.url} alt={a.name} className="w-full h-full object-cover" loading="lazy" />
                                            {projectSet.has(a.id) && (
                                                <span className="absolute top-1.5 right-1.5 text-[9px] px-1.5 py-0.5 rounded-full bg-indigo-600/90 text-white">
                                                    本项目
                                                </span>
                                            )}
                                        </div>
                                        <div className="p-2 flex flex-col gap-1.5">
                                            <div className="text-xs font-medium text-slate-800 truncate" title={a.name}>
                                                {a.name}
                                            </div>
                                            <button
                                                type="button"
                                                disabled={!activeProjectId || busyId === a.id}
                                                onClick={() => void runAction(a.id, () => onReuseAsset(a))}
                                                className="w-full h-6 rounded-md bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-[10px] font-medium inline-flex items-center justify-center gap-1 disabled:opacity-40 transition"
                                            >
                                                <span>{selectedShotId ? "应用到选中镜" : "应用到分镜"}</span>
                                                <ArrowUpRight className="h-2.5 w-2.5" />
                                            </button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </>
                )}

                {/* Tab 3: 视频与音轨（内置直接播放） */}
                {activeTab === "media" && (
                    <>
                        {mediaAssets.length === 0 ? (
                            <EmptyHint
                                icon={<Music className="h-6 w-6 text-slate-300" />}
                                title="暂无视频片段或音轨"
                                desc="拖入 .mp4/.mov/.mp3/.wav 文件，或在第 4 步批量图生视频后即可在此试播。"
                            />
                        ) : (
                            <div className="space-y-2.5">
                                {mediaAssets.map((a) => {
                                    const isVideo = a.mimeType.startsWith("video/") || a.category === "video";
                                    return (
                                        <div
                                            key={a.id}
                                            className="rounded-xl border border-slate-200 bg-white p-2.5 space-y-2"
                                        >
                                            <div className="flex items-center justify-between gap-2">
                                                <div className="min-w-0">
                                                    <div className="text-xs font-medium text-slate-800 truncate" title={a.name}>
                                                        {a.name}
                                                    </div>
                                                    <div className="text-[10px] text-slate-400">
                                                        {CATEGORY_LABELS[a.category] || a.category} · {formatBytes(a.sizeBytes)}
                                                    </div>
                                                </div>
                                                <button
                                                    type="button"
                                                    disabled={!activeProjectId || busyId === a.id}
                                                    onClick={() => void runAction(a.id, () => onReuseAsset(a))}
                                                    className="shrink-0 h-6 px-2 rounded-md bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-[10px] font-medium inline-flex items-center gap-0.5 disabled:opacity-40 transition"
                                                >
                                                    <span>复用</span>
                                                    <ArrowUpRight className="h-2.5 w-2.5" />
                                                </button>
                                            </div>
                                            {isVideo ? (
                                                <video
                                                    src={a.url}
                                                    controls
                                                    preload="metadata"
                                                    className="w-full max-h-36 rounded-lg bg-slate-950"
                                                />
                                            ) : (
                                                <audio src={a.url} controls preload="metadata" className="w-full h-8" />
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </>
                )}

                {/* Tab 4: 最终成片（可播 + 一键下载） */}
                {activeTab === "finals" && (
                    <>
                        {completedExports.length === 0 && finalAssets.length === 0 ? (
                            <EmptyHint
                                icon={<Film className="h-6 w-6 text-slate-300" />}
                                title="尚未导出最终成片"
                                desc="进入中间第 5 步「混音成片」点击一键 FFmpeg 合片，完成后在此预览与下载。"
                            />
                        ) : (
                            <div className="space-y-3">
                                {completedExports.map((exp) => (
                                    <div
                                        key={exp.id}
                                        className="rounded-xl border border-emerald-200 bg-emerald-50/30 p-2.5 space-y-2"
                                    >
                                        <div className="flex items-start justify-between gap-2">
                                            <div className="min-w-0">
                                                <div className="text-xs font-semibold text-slate-900 truncate flex items-center gap-1">
                                                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 shrink-0" />
                                                    <span className="truncate">{exp.title}</span>
                                                </div>
                                                <div className="text-[10px] text-slate-500 mt-0.5">
                                                    {exp.format.toUpperCase()}
                                                    {exp.durationSec ? ` · ${exp.durationSec.toFixed(1)}s` : ""}
                                                    {exp.outputSizeBytes ? ` · ${formatBytes(exp.outputSizeBytes)}` : ""}
                                                </div>
                                            </div>
                                            {exp.downloadUrl && (
                                                <a
                                                    href={exp.downloadUrl}
                                                    download
                                                    className="shrink-0 h-7 px-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-medium inline-flex items-center gap-1 transition"
                                                >
                                                    <Download className="h-3 w-3" />
                                                    <span>下载</span>
                                                </a>
                                            )}
                                        </div>
                                        {exp.outputUrl && (
                                            <video
                                                src={exp.outputUrl}
                                                controls
                                                preload="metadata"
                                                className="w-full max-h-44 rounded-lg bg-slate-950"
                                            />
                                        )}
                                    </div>
                                ))}

                                {finalAssets.map((a) => (
                                    <div
                                        key={a.id}
                                        className="rounded-xl border border-slate-200 bg-white p-2.5 space-y-2"
                                    >
                                        <div className="flex items-center justify-between gap-2">
                                            <div className="min-w-0">
                                                <div className="text-xs font-medium text-slate-800 truncate">{a.name}</div>
                                                <div className="text-[10px] text-slate-400">
                                                    导入成片 · {formatBytes(a.sizeBytes)}
                                                </div>
                                            </div>
                                            <a
                                                href={a.url}
                                                download={a.name}
                                                className="shrink-0 h-7 px-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-medium inline-flex items-center gap-1 transition"
                                            >
                                                <Download className="h-3 w-3" />
                                                <span>下载</span>
                                            </a>
                                        </div>
                                        <video
                                            src={a.url}
                                            controls
                                            preload="metadata"
                                            className="w-full max-h-44 rounded-lg bg-slate-950"
                                        />
                                    </div>
                                ))}
                            </div>
                        )}
                    </>
                )}
            </div>
        </aside>
    );
}

function EmptyHint({ icon, title, desc }: { icon: React.ReactNode; title: string; desc: string }) {
    return (
        <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/50 py-8 px-4 text-center flex flex-col items-center gap-2">
            {icon}
            <div className="text-xs font-medium text-slate-600">{title}</div>
            <div className="text-[11px] text-slate-400 leading-relaxed">{desc}</div>
        </div>
    );
}
