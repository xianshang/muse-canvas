import { useEffect, useState } from "react";
import {
    AlertTriangle,
    CheckCircle2,
    Image as ImageIcon,
    Loader2,
    Lock,
    RefreshCw,
    RotateCcw,
    Save,
    Sparkles,
    Star,
    Trash2,
    Unlock,
    Upload,
    UserCheck,
} from "lucide-react";
import type {
    CharacterMemoryEntry,
    CharacterProfileFieldKey,
    CharacterProfileFields,
    CharacterVersionRecord,
    StudioAsset,
} from "./types";

export type CastingAngle = "front" | "side" | "three_quarter";

export interface CharacterProfilePatch {
    profile?: Partial<CharacterProfileFields>;
    confirm?: boolean;
    lock?: boolean;
    unlock?: boolean;
}

interface CharacterCastingPanelProps {
    characters: CharacterMemoryEntry[];
    versions: CharacterVersionRecord[];
    assetMap: Map<string, StudioAsset>;
    busyAction: string | null;
    onSaveProfile: (name: string, patch: CharacterProfilePatch) => Promise<void>;
    onGenerateViews: (name: string, angles?: CastingAngle[]) => Promise<void>;
    onUploadView: (name: string, angle: CastingAngle, file: File) => Promise<void>;
    onSetMain: (name: string, versionId: string, lock?: boolean) => Promise<void>;
    onEliminate: (name: string, versionId: string) => Promise<void>;
    onRestore: (name: string, versionId: string) => Promise<void>;
}

const PROFILE_FIELDS: Array<{ key: CharacterProfileFieldKey; label: string; hint: string }> = [
    { key: "age", label: "年龄感", hint: "如 26 岁 / 二十出头" },
    { key: "face", label: "脸型与五官特征", hint: "如 鹅蛋脸、清冷杏眼、高鼻梁、薄唇" },
    { key: "hair", label: "发型发色", hint: "如 及肩黑直发、微湿质感、中分" },
    { key: "costume", label: "服装", hint: "如 深灰双排扣风衣、黑色高领内搭" },
    { key: "accessories", label: "配饰", hint: "如 银色腕表、细框耳饰（没有可填「无」）" },
    { key: "build", label: "体态", hint: "如 身形修长挺拔、肩线利落" },
    { key: "temperament", label: "气质", hint: "如 冷静克制、目光锐利" },
    { key: "signature", label: "标志物", hint: "如 左腕旧铜色时间码怀表" },
];

const EMPTY_PROFILE: CharacterProfileFields = {
    age: "",
    face: "",
    hair: "",
    costume: "",
    accessories: "",
    build: "",
    temperament: "",
    signature: "",
};

const ANGLES: CastingAngle[] = ["front", "side", "three_quarter"];
const ANGLE_LABEL: Record<string, string> = {
    front: "正面",
    side: "侧面",
    three_quarter: "四分之三侧面",
    custom: "自定义参考",
};

const VERSION_STATUS_BADGE: Record<string, { label: string; cls: string }> = {
    candidate: { label: "待选", cls: "bg-slate-100 text-slate-600 border-slate-200" },
    locked: { label: "已锁版", cls: "bg-emerald-100 text-emerald-700 border-emerald-200" },
    eliminated: { label: "已淘汰", cls: "bg-rose-50 text-rose-500 border-rose-200 line-through" },
};

function formatTime(iso: string): string {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function resolveUrl(version: CharacterVersionRecord, assetMap: Map<string, StudioAsset>): string {
    return assetMap.get(version.assetId)?.url || version.assetUrl || `/api/studio/assets/${encodeURIComponent(version.assetId)}/file`;
}

function snapshotSummary(v: CharacterVersionRecord): string {
    const snap = v.profileSnapshot ?? EMPTY_PROFILE;
    const parts = PROFILE_FIELDS.map((f) => snap[f.key]).filter((s) => Boolean(s && s.trim()));
    return parts.length > 0 ? parts.join("；") : "（设定卡快照为空）";
}

interface CharacterCardProps {
    ch: CharacterMemoryEntry;
    versions: CharacterVersionRecord[];
    assetMap: Map<string, StudioAsset>;
    busy: boolean;
    busyAction: string | null;
    onSaveProfile: (name: string, patch: CharacterProfilePatch) => Promise<void>;
    onGenerateViews: (name: string, angles?: CastingAngle[]) => Promise<void>;
    onUploadView: (name: string, angle: CastingAngle, file: File) => Promise<void>;
    onSetMain: (name: string, versionId: string, lock?: boolean) => Promise<void>;
    onEliminate: (name: string, versionId: string) => Promise<void>;
    onRestore: (name: string, versionId: string) => Promise<void>;
}

function CharacterCard({
    ch,
    versions,
    assetMap,
    busy,
    busyAction,
    onSaveProfile,
    onGenerateViews,
    onUploadView,
    onSetMain,
    onEliminate,
    onRestore,
}: CharacterCardProps) {
    const [draft, setDraft] = useState<CharacterProfileFields>(() => ({ ...EMPTY_PROFILE, ...(ch.profile ?? {}) }));
    const [dirty, setDirty] = useState(false);
    const [historyOpen, setHistoryOpen] = useState(true);
    const serverProfileKey = JSON.stringify(ch.profile ?? {});

    // 服务端设定卡发生变化（保存/确认/锁定/重新加载）时同步本地草稿
    useEffect(() => {
        setDraft({ ...EMPTY_PROFILE, ...(ch.profile ?? {}) });
        setDirty(false);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [serverProfileKey]);

    const locked = Boolean(ch.profileLocked);
    const confirmed = Boolean(ch.profileConfirmed);
    const missing = PROFILE_FIELDS.filter((f) => !(draft[f.key] ?? "").trim());
    const charVersions = versions
        .filter((v) => v.characterName === ch.name)
        .slice()
        .sort((a, b) => b.versionNo - a.versionNo);
    const mainVersion = charVersions.find((v) => v.isMain) ?? (ch.mainVersionId ? charVersions.find((v) => v.id === ch.mainVersionId) : undefined);
    const views = ch.views ?? [];
    const generating = busyAction === `character:${ch.name}`;

    const slotFor = (angle: CastingAngle): { version: CharacterVersionRecord; isMain: boolean } | null => {
        if (mainVersion && mainVersion.viewAngle === angle && mainVersion.status !== "eliminated") {
            return { version: mainVersion, isMain: true };
        }
        const ref = views.find((v) => v.angle === angle);
        if (ref?.versionId) {
            const hit = charVersions.find((v) => v.id === ref.versionId);
            if (hit && hit.status !== "eliminated") return { version: hit, isMain: false };
        }
        const latest = charVersions.find((v) => v.viewAngle === angle && v.status !== "eliminated");
        return latest ? { version: latest, isMain: false } : null;
    };

    const setField = (key: CharacterProfileFieldKey, value: string) => {
        setDraft((prev) => ({ ...prev, [key]: value }));
        setDirty(true);
    };

    return (
        <div
            className={`rounded-xl border p-3.5 space-y-3 ${
                locked ? "border-emerald-200 bg-emerald-50/30" : confirmed ? "border-indigo-200 bg-indigo-50/20" : "border-amber-200 bg-amber-50/20"
            }`}
            data-testid={`character-card-${ch.name}`}
        >
            {/* 角色头 */}
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                    <span className="text-sm font-semibold text-slate-900 truncate">{ch.name}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-slate-200/70 text-slate-600 shrink-0">
                        {ch.role || "项目角色"}
                    </span>
                    {locked ? (
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700 border border-emerald-200 inline-flex items-center gap-1">
                            <Lock className="h-2.5 w-2.5" />
                            设定已锁定
                        </span>
                    ) : confirmed ? (
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-700 border border-sky-200 inline-flex items-center gap-1">
                            <CheckCircle2 className="h-2.5 w-2.5" />
                            设定已确认
                        </span>
                    ) : (
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200 inline-flex items-center gap-1">
                            <AlertTriangle className="h-2.5 w-2.5" />
                            草稿待补全
                        </span>
                    )}
                </div>
                <div className="text-[10px] text-slate-400">
                    版本 {charVersions.length} 个 · 已淘汰 {charVersions.filter((v) => v.status === "eliminated").length}
                </div>
            </div>

            {!confirmed && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-800 flex gap-1.5 leading-relaxed">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-500" />
                    <span>
                        {ch.profileDraft
                            ? "导入剧本只识别到角色名，系统已生成结构化草稿：请补全 8 项设定并确认，确认前不会生成定妆图，也不会用泛化描述盲生。"
                            : "设定卡尚未确认：请补全并确认后再生成三视图定妆，确认前不会用泛化描述盲生。"}
                        {missing.length > 0 && (
                            <span className="font-medium"> 还缺 {missing.length} 项：{missing.map((f) => f.label).join("、")}</span>
                        )}
                    </span>
                </div>
            )}
            {locked && (
                <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-2.5 py-1.5 text-[11px] text-emerald-800">
                    设定已锁定：定妆生成、分镜提示词、单镜重绘重抽、续集链都会原样引用以下 8 项固定设定，不再使用兜底泛化描述。
                </div>
            )}

            {/* 结构化设定卡 8 字段 */}
            <div>
                <div className="flex items-center justify-between mb-1.5">
                    <div className="text-xs font-semibold text-slate-800">结构化角色设定卡（8 项固定字段）</div>
                    <div className="text-[10px] text-slate-400">{locked ? "只读 · 解锁后可编辑" : "每个字段都可手改"}</div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {PROFILE_FIELDS.map((f) => (
                        <label key={f.key} className="block">
                            <span className="text-[10px] font-medium text-slate-500 flex items-center gap-1">
                                {f.label}
                                {!(draft[f.key] ?? "").trim() && <span className="text-amber-600">缺</span>}
                            </span>
                            <input
                                type="text"
                                value={draft[f.key] ?? ""}
                                readOnly={locked}
                                onChange={(e) => setField(f.key, e.target.value)}
                                placeholder={f.hint}
                                title={f.hint}
                                className={`mt-0.5 w-full h-7 px-2 rounded-md border text-[11px] ${
                                    locked
                                        ? "border-emerald-200 bg-emerald-50/60 text-slate-700"
                                        : "border-slate-200 bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/25 focus:border-indigo-400"
                                }`}
                            />
                        </label>
                    ))}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 mt-2">
                    <button
                        type="button"
                        disabled={busy || locked || !dirty}
                        onClick={async () => {
                            await onSaveProfile(ch.name, { profile: draft });
                            setDirty(false);
                        }}
                        className="h-7 px-2.5 rounded-md border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-45 text-[11px] font-medium text-slate-700 inline-flex items-center gap-1"
                    >
                        <Save className="h-3 w-3" />
                        <span>保存设定卡</span>
                    </button>
                    <button
                        type="button"
                        disabled={busy || locked || missing.length > 0}
                        onClick={async () => {
                            await onSaveProfile(ch.name, { profile: draft, confirm: true });
                            setDirty(false);
                        }}
                        title={missing.length > 0 ? `还缺 ${missing.length} 项设定，补全后才能确认` : "确认设定卡后才能生成三视图定妆"}
                        className="h-7 px-2.5 rounded-md border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 disabled:opacity-45 text-[11px] font-medium text-indigo-700 inline-flex items-center gap-1"
                    >
                        <CheckCircle2 className="h-3 w-3" />
                        <span>{confirmed ? "重新确认设定卡" : "确认设定卡"}</span>
                    </button>
                    {locked ? (
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => void onSaveProfile(ch.name, { unlock: true })}
                            className="h-7 px-2.5 rounded-md border border-emerald-200 bg-white hover:bg-emerald-50 disabled:opacity-45 text-[11px] font-medium text-emerald-700 inline-flex items-center gap-1"
                        >
                            <Unlock className="h-3 w-3" />
                            <span>解锁设定卡</span>
                        </button>
                    ) : (
                        <button
                            type="button"
                            disabled={busy || missing.length > 0}
                            onClick={async () => {
                                await onSaveProfile(ch.name, { profile: draft, confirm: true, lock: true });
                                setDirty(false);
                            }}
                            title={missing.length > 0 ? "8 项设定补全后才能锁定" : "锁定后所有定妆/分镜/重抽/续集链原样引用，不再使用泛化描述"}
                            className="h-7 px-2.5 rounded-md border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 disabled:opacity-45 text-[11px] font-medium text-emerald-700 inline-flex items-center gap-1"
                        >
                            <Lock className="h-3 w-3" />
                            <span>锁定设定卡</span>
                        </button>
                    )}
                    {dirty && <span className="text-[10px] text-amber-600">有未保存修改</span>}
                </div>
            </div>

            {/* 三视图定妆板 */}
            <div className="rounded-lg border border-slate-200 bg-white/80 p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div>
                        <div className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
                            <UserCheck className="h-3.5 w-3.5 text-indigo-600" />
                            <span>三视图定妆板</span>
                            <span className="text-[10px] font-normal text-slate-400">同一设定卡提示词 + 统一画风光线</span>
                        </div>
                        <div className="text-[10px] text-slate-500 mt-0.5">
                            正面 / 侧面 / 四分之三侧面；选一张为主锚点后，其余自动存为该角色多视角参考图。
                        </div>
                    </div>
                    <button
                        type="button"
                        disabled={busy || !confirmed}
                        title={!confirmed ? "请先确认设定卡，再生成三视图定妆" : "按锁定设定卡生成/重抽整套三视图（每个视角各一张）"}
                        onClick={() => void onGenerateViews(ch.name)}
                        className="h-7 px-2.5 rounded-md bg-indigo-600 hover:bg-indigo-700 disabled:opacity-45 text-white text-[11px] font-medium inline-flex items-center gap-1"
                    >
                        {generating ? <Loader2 className="h-3 w-3 animate-spin" /> : charVersions.length > 0 ? <RefreshCw className="h-3 w-3" /> : <Sparkles className="h-3 w-3" />}
                        <span>{charVersions.length > 0 ? "重抽整套三视图" : "生成三视图"}</span>
                    </button>
                </div>
                <div className="grid grid-cols-3 gap-2.5">
                    {ANGLES.map((angle) => {
                        const slot = slotFor(angle);
                        const v = slot?.version;
                        return (
                            <div key={angle} className="space-y-1">
                                <div
                                    className={`aspect-[3/4] rounded-lg overflow-hidden relative border flex items-center justify-center ${
                                        slot?.isMain
                                            ? "border-amber-400 ring-2 ring-amber-200 bg-amber-50"
                                            : v
                                              ? "border-slate-200 bg-slate-100"
                                              : "border-dashed border-slate-200 bg-slate-50"
                                    }`}
                                >
                                    {v ? (
                                        <img
                                            src={resolveUrl(v, assetMap)}
                                            alt={`${ch.name} ${ANGLE_LABEL[angle] ?? angle} v${v.versionNo}`}
                                            className="w-full h-full object-cover"
                                        />
                                    ) : (
                                        <div className="text-center px-1">
                                            <ImageIcon className="h-5 w-5 text-slate-300 mx-auto" />
                                            <div className="text-[10px] text-slate-400 mt-1">未生成</div>
                                        </div>
                                    )}
                                    <span className="absolute top-1 left-1 text-[9px] font-medium px-1 py-0.5 rounded bg-slate-900/70 text-white">
                                        {ANGLE_LABEL[angle]}
                                    </span>
                                    {slot?.isMain && (
                                        <span className="absolute top-1 right-1 text-[9px] font-semibold px-1.5 py-0.5 rounded bg-amber-500 text-white inline-flex items-center gap-0.5 shadow-xs">
                                            <Star className="h-2.5 w-2.5 fill-white" />
                                            主锚点
                                        </span>
                                    )}
                                    {v && (
                                        <span className="absolute bottom-1 left-1 text-[9px] px-1 py-0.5 rounded bg-slate-900/70 text-white">
                                            v{v.versionNo}
                                            {v.status === "locked" ? " · 已锁版" : ""}
                                        </span>
                                    )}
                                </div>
                                <div className="flex flex-wrap items-center gap-1">
                                    <button
                                        type="button"
                                        disabled={busy || !confirmed}
                                        onClick={() => void onGenerateViews(ch.name, [angle])}
                                        title={`按同一设定卡重抽${ANGLE_LABEL[angle]}（保留旧版本，不覆盖）`}
                                        className="h-6 px-1.5 rounded border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-45 text-[10px] text-slate-600 inline-flex items-center gap-0.5"
                                    >
                                        <RotateCcw className="h-2.5 w-2.5" />
                                        <span>{v ? "重抽" : "生成"}</span>
                                    </button>
                                    {v && !slot?.isMain && (
                                        <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => void onSetMain(ch.name, v.id, true)}
                                            title="设为主锚点并锁版：锁定后引用它的分镜会显示引用版本"
                                            className="h-6 px-1.5 rounded border border-amber-200 bg-amber-50 hover:bg-amber-100 disabled:opacity-45 text-[10px] text-amber-800 inline-flex items-center gap-0.5"
                                        >
                                            <Star className="h-2.5 w-2.5" />
                                            <span>设为主锚点</span>
                                        </button>
                                    )}
                                    <label className="h-6 px-1.5 rounded border border-slate-200 bg-white hover:bg-slate-50 text-[10px] text-slate-600 inline-flex items-center gap-0.5 cursor-pointer">
                                        <Upload className="h-2.5 w-2.5" />
                                        <span>上传替换</span>
                                        <input
                                            type="file"
                                            accept="image/*"
                                            className="hidden"
                                            onChange={(e) => {
                                                const file = e.target.files?.[0];
                                                if (file) void onUploadView(ch.name, angle, file);
                                                e.target.value = "";
                                            }}
                                        />
                                    </label>
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>

            {/* 抽卡版本历史 */}
            <div className="rounded-lg border border-slate-200 bg-white/80">
                <button
                    type="button"
                    onClick={() => setHistoryOpen((o) => !o)}
                    className="w-full px-2.5 py-2 flex items-center justify-between text-xs font-semibold text-slate-800"
                >
                    <span className="flex items-center gap-1.5">
                        <span>抽卡版本历史</span>
                        <span className="text-[10px] font-normal text-slate-400">
                            每次生成/重抽都保留旧版本（版本号 · 设定卡快照 · 时间 · 状态），不覆盖
                        </span>
                    </span>
                    <span className="text-[10px] font-normal text-slate-400">{historyOpen ? "收起" : "展开"}</span>
                </button>
                {historyOpen && (
                    <div className="px-2.5 pb-2.5 space-y-1.5 max-h-64 overflow-y-auto">
                        {charVersions.length === 0 && (
                            <div className="text-[11px] text-slate-400 py-2 text-center">
                                尚无版本：确认设定卡后点击「生成三视图」，每次抽卡都会记录在这里。
                            </div>
                        )}
                        {charVersions.map((v) => {
                            const badge = VERSION_STATUS_BADGE[v.status] ?? VERSION_STATUS_BADGE.candidate;
                            const eliminated = v.status === "eliminated";
                            return (
                                <div
                                    key={v.id}
                                    className={`flex items-center gap-2 rounded-lg border px-2 py-1.5 ${
                                        v.isMain
                                            ? "border-amber-300 bg-amber-50/50"
                                            : eliminated
                                              ? "border-slate-200 bg-slate-50/70 opacity-70"
                                              : "border-slate-200 bg-white"
                                    }`}
                                >
                                    <div className="w-9 h-11 rounded-md overflow-hidden bg-slate-100 shrink-0 border border-slate-200">
                                        <img
                                            src={resolveUrl(v, assetMap)}
                                            alt={`${ch.name} v${v.versionNo}`}
                                            className={`w-full h-full object-cover ${eliminated ? "grayscale" : ""}`}
                                        />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-center gap-1 text-[11px]">
                                            <span className="font-semibold text-slate-800">v{v.versionNo}</span>
                                            <span className="text-slate-500">{v.viewAngleLabel || ANGLE_LABEL[v.viewAngle] || v.viewAngle}</span>
                                            <span className={`text-[10px] px-1.5 py-0.5 rounded-full border ${badge.cls}`}>{badge.label}</span>
                                            {v.isMain && (
                                                <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-amber-500 text-white inline-flex items-center gap-0.5">
                                                    <Star className="h-2.5 w-2.5 fill-white" />
                                                    主锚点
                                                </span>
                                            )}
                                            <span className="text-[10px] text-slate-400">{formatTime(v.createdAt)}</span>
                                        </div>
                                        <div className="text-[10px] text-slate-400 truncate mt-0.5" title={v.promptUsed || snapshotSummary(v)}>
                                            设定卡快照：{snapshotSummary(v)}
                                        </div>
                                    </div>
                                    <div className="flex items-center gap-1 shrink-0">
                                        {!v.isMain && !eliminated && (
                                            <button
                                                type="button"
                                                disabled={busy}
                                                onClick={() => void onSetMain(ch.name, v.id, true)}
                                                className="h-6 px-1.5 rounded border border-amber-200 bg-amber-50 hover:bg-amber-100 disabled:opacity-45 text-[10px] text-amber-800 inline-flex items-center gap-0.5"
                                            >
                                                <Star className="h-2.5 w-2.5" />
                                                <span>设为主锚点并锁版</span>
                                            </button>
                                        )}
                                        {!v.isMain && !eliminated && (
                                            <button
                                                type="button"
                                                disabled={busy}
                                                onClick={() => void onEliminate(ch.name, v.id)}
                                                title="淘汰坏版本（保留记录，不再作为参考）"
                                                className="h-6 px-1.5 rounded border border-rose-200 bg-rose-50 hover:bg-rose-100 disabled:opacity-45 text-[10px] text-rose-700 inline-flex items-center gap-0.5"
                                            >
                                                <Trash2 className="h-2.5 w-2.5" />
                                                <span>淘汰</span>
                                            </button>
                                        )}
                                        {eliminated && (
                                            <button
                                                type="button"
                                                disabled={busy}
                                                onClick={() => void onRestore(ch.name, v.id)}
                                                className="h-6 px-1.5 rounded border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-45 text-[10px] text-slate-600 inline-flex items-center gap-0.5"
                                            >
                                                <RotateCcw className="h-2.5 w-2.5" />
                                                <span>恢复</span>
                                            </button>
                                        )}
                                        {v.isMain && (
                                            <span className="text-[10px] text-emerald-700 inline-flex items-center gap-0.5">
                                                <Lock className="h-2.5 w-2.5" />
                                                {v.status === "locked" ? "已锁版引用中" : "主锚点"}
                                            </span>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        </div>
    );
}

export function CharacterCastingPanel({
    characters,
    versions,
    assetMap,
    busyAction,
    onSaveProfile,
    onGenerateViews,
    onUploadView,
    onSetMain,
    onEliminate,
    onRestore,
}: CharacterCastingPanelProps) {
    const busy = busyAction !== null;
    if (characters.length === 0) {
        return (
            <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/60 p-6 text-center text-xs text-slate-500">
                尚无角色：在左侧导入剧本或创意后，系统会为每个角色建立结构化设定卡草稿，补全并确认后再生成三视图定妆。
            </div>
        );
    }
    return (
        <div className="space-y-3">
            {characters.map((ch) => (
                <CharacterCard
                    key={ch.name}
                    ch={ch}
                    versions={versions}
                    assetMap={assetMap}
                    busy={busy}
                    busyAction={busyAction}
                    onSaveProfile={onSaveProfile}
                    onGenerateViews={onGenerateViews}
                    onUploadView={onUploadView}
                    onSetMain={onSetMain}
                    onEliminate={onEliminate}
                    onRestore={onRestore}
                />
            ))}
        </div>
    );
}
