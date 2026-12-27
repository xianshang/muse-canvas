import { useCallback, useEffect, useState } from "react";
import {
    Activity,
    AlertTriangle,
    ArrowRightLeft,
    CheckCircle2,
    ExternalLink,
    Play,
    Plus,
    RefreshCw,
    RotateCcw,
    ShieldAlert,
    ShieldCheck,
} from "lucide-react";
import AccountPoolPanel from "./channels-account-pool-panel";
import ProxyPoolPanel from "./channels-proxy-pool-panel";

interface ChannelCapabilities {
    multi_reference?: boolean;
    single_reference?: boolean;
    last_frame?: boolean;
    last_frame_mode?: "native" | "image_append" | "none" | string;
    muse2api_compat?: boolean;
    max_n?: number;
    seconds_min?: number;
    seconds_max?: number;
    models?: string[];
}

interface ChannelItem {
    id: string;
    name: string;
    branch: string;
    concurrency: number;
    in_flight: number;
    capabilities: ChannelCapabilities;
    status: string;
    effective_status: string;
    status_note: string;
    today_usage: number;
}

interface UsageStats {
    submitted: number;
    completed: number;
    failed: number;
    waiting_quota: number;
    blocked: number;
    failovers: number;
    errors: Record<string, number>;
}

interface AffinityRow {
    episode_key: string;
    channel_id: string;
    updated: number;
}

interface LedgerRow {
    id: number;
    ts: number;
    day: string;
    channel_id: string | null;
    episode_key: string;
    shot_ref: string;
    task_id: string;
    idempotency_key: string;
    action: string;
    result: string;
    error_category: string;
    reason: string;
    duration_s: number | null;
}

interface AccountPoolSnapshot {
    ok: boolean;
    reachable: boolean;
    channel_id: string;
    channel_name: string;
    accounts: Array<{ id: string; label: string; display_status?: string; enabled?: boolean }>;
    stats: {
        total: number;
        enabled: number;
        disabled: number;
        healthy: number;
        error: number;
        expiring: number;
        expired: number;
        cooling: number;
    };
}

interface ChannelsDetail {
    channels: ChannelItem[];
    probes: Array<Record<string, unknown>>;
    usage: { day: string; channels: Record<string, UsageStats> };
    affinity: AffinityRow[];
    ledger: LedgerRow[];
    alerts: string[];
    note: string;
    policy?: {
        no_account_pool_rotation: boolean;
        quota_behavior: string;
        failover_categories: string[];
        failover_idempotency: string;
    };
}

const STATUS_BADGES: Record<string, { label: string; cls: string }> = {
    available: { label: "可用 (available)", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
    busy: { label: "并发满载 (busy)", cls: "bg-amber-50 text-amber-700 border-amber-200" },
    quota_exhausted: { label: "额度耗尽·已停派", cls: "bg-rose-50 text-rose-700 border-rose-200" },
    auth_expired: { label: "登录失效 (auth_expired)", cls: "bg-orange-50 text-orange-700 border-orange-200" },
    down: { label: "探测离线 (down)", cls: "bg-zinc-100 text-zinc-700 border-zinc-300" },
};

function fmtTime(ts: number) {
    if (!ts) return "—";
    return new Date(ts * 1000).toLocaleTimeString("zh-CN", { hour12: false });
}

export default function ChannelsSchedulerPage() {
    const [detail, setDetail] = useState<ChannelsDetail | null>(null);
    const [loading, setLoading] = useState(true);
    const [probing, setProbing] = useState(false);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [viewTab, setViewTab] = useState<"overview" | "accounts" | "proxies">(() => {
        try {
            const saved = window.localStorage.getItem("muse-canvas:channels-tab");
            if (saved === "overview" || saved === "accounts" || saved === "proxies") return saved;
        } catch { /* ignore */ }
        return "accounts";
    });
    const [poolSnapshot, setPoolSnapshot] = useState<AccountPoolSnapshot | null>(null);

    const switchTab = (tab: "overview" | "accounts" | "proxies") => {
        setViewTab(tab);
        try { window.localStorage.setItem("muse-canvas:channels-tab", tab); } catch { /* ignore */ }
    };

    // Dispatch simulator state
    const [multiRef, setMultiRef] = useState(false);
    const [lastFrame, setLastFrame] = useState(false);
    const [episodeKey, setEpisodeKey] = useState("1:ep1");
    const [shotRef, setShotRef] = useState("shot-demo-1");
    const [seconds, setSeconds] = useState(8);
    const [nCount, setNCount] = useState(1);
    const [dispatching, setDispatching] = useState(false);
    const [dispatchResult, setDispatchResult] = useState<Record<string, unknown> | null>(null);

    // Register channel form
    const [showRegister, setShowRegister] = useState(false);
    const [regId, setRegId] = useState("C");
    const [regName, setRegName] = useState("自定义协议实例");
    const [regBranch, setRegBranch] = useState("yonglanws");
    const [regUrl, setRegUrl] = useState("http://127.0.0.1:18711/v1");
    const [regKeyEnv, setRegKeyEnv] = useState("ADAPTER_API_KEY");
    const [regConc, setRegConc] = useState(1);
    const [regMultiRef, setRegMultiRef] = useState(false);
    const [regLastFrame, setRegLastFrame] = useState(false);
    const [regLastFrameMode, setRegLastFrameMode] = useState<"native" | "image_append">("image_append");

    const loadDetail = useCallback(async (probe = false) => {
        if (probe) setProbing(true);
        else setLoading(true);
        setError("");
        try {
            const res = await fetch(`/api/muse-py/ext/channels/detail${probe ? "?probe=1" : ""}`);
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            setDetail(data as ChannelsDetail);
            if (probe) setNotice(`已完成 ${data.probes?.length || 0} 个渠道实时健康探测`);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setLoading(false);
            setProbing(false);
        }
    }, []);

    const loadAccountSnapshot = useCallback(async () => {
        try {
            const res = await fetch("/api/muse-py/ext/channels/G/account-pool?tasks=0");
            const data = await res.json();
            if (res.ok && data?.ok) setPoolSnapshot(data as AccountPoolSnapshot);
        } catch { /* 速览失败不阻塞主页面 */ }
    }, []);

    useEffect(() => {
        void loadDetail(false);
        void loadAccountSnapshot();
    }, [loadDetail, loadAccountSnapshot]);

    const runDispatch = async (simulateFault = "", faultChannel = "") => {
        setDispatching(true);
        setError("");
        setNotice("");
        try {
            const res = await fetch("/api/muse-py/ext/channels/dispatch-test", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    multi_reference: multiRef,
                    last_frame: lastFrame,
                    episode_key: episodeKey,
                    shot_ref: shotRef,
                    seconds,
                    n: nCount,
                    simulate_fault: simulateFault,
                    fault_channel: faultChannel,
                }),
            });
            const data = await res.json();
            if (!res.ok && !data.response) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            setDispatchResult(data);
            if (data.detail) setDetail(data.detail);
            if (data.response?.x_waiting_quota) {
                setNotice(data.response.x_alert || "渠道额度耗尽：已停派告警，任务进入 waiting_quota，不换号续跑。");
            } else if (data.ok) {
                const xch = data.response?.x_channel;
                setNotice(`派单成功 → 渠道 ${xch?.id || "?"}（${xch?.reason || "匹配成功"}）${simulateFault ? ` · 已完成 ${simulateFault} 故障改派` : ""}`);
            } else {
                setNotice(`派单返回 HTTP ${data.http_status}：${data.response?.error?.message || "阻塞"}`);
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setDispatching(false);
        }
    };

    const setChannelStatus = async (channelId: string, status: string, note: string) => {
        setError("");
        try {
            const res = await fetch(`/api/muse-py/ext/channels/${encodeURIComponent(channelId)}/status`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ status, note }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            if (data.detail) setDetail(data.detail);
            setNotice(`渠道 ${channelId} 状态已更新为 ${status}`);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    };

    const clearChannel = async (channelId: string) => {
        setError("");
        try {
            const res = await fetch(`/api/muse-py/ext/channels/${encodeURIComponent(channelId)}/clear`, {
                method: "POST",
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            if (data.detail) setDetail(data.detail);
            setNotice(`渠道 ${channelId} 已人工恢复为 available`);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    };

    const registerChannel = async () => {
        setError("");
        try {
            const res = await fetch("/api/muse-py/ext/channels/register", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    id: regId,
                    name: regName,
                    branch: regBranch,
                    base_url: regUrl,
                    api_key_env: regKeyEnv,
                    concurrency: regConc,
                    capabilities: {
                        multi_reference: regMultiRef,
                        last_frame: regLastFrame,
                        last_frame_mode: regLastFrame ? regLastFrameMode : "none",
                        muse2api_compat: regLastFrame && regLastFrameMode === "image_append",
                        single_reference: true,
                        max_n: 4,
                        seconds_min: 4,
                        seconds_max: 30,
                        models: ["muse-video-2.0"],
                    },
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            if (data.detail) setDetail(data.detail);
            setShowRegister(false);
            setNotice(`已登记渠道 ${regId}（仅保存环境变量名 ${regKeyEnv}，不存明文密钥）`);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    };

    return (
        <div className="h-full overflow-y-auto bg-zinc-50/70 px-6 py-6 text-zinc-900">
            <div className="mx-auto max-w-6xl space-y-5">
                {/* Header */}
                <div className="flex flex-wrap items-start justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2">
                            <ArrowRightLeft className="h-5 w-5 text-indigo-600" />
                            <h1 className="text-xl font-semibold tracking-tight">渠道调度中心</h1>
                            <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700">
                                Python channels/ 实时驱动
                            </span>
                        </div>
                        <p className="mt-1 text-sm text-zinc-500">
                            按能力匹配（单/多参考图、尾帧语义：原生尾帧透传 / muse2api 尾帧参考图适配、时长）、同集亲和、故障改派（同幂等键）与分渠道记账；启用 <code>account_rotation</code> 的网关渠道（如 G）由账号池内多账号轮询、额度耗尽自动切号，单账号实例仍停派留队列。另提供「账号池」标签页批量导入账号、查看状态与配置账号级代理。
                        </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            onClick={() => void loadDetail(true)}
                            disabled={probing}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-sm font-medium text-zinc-700 shadow-xs hover:bg-zinc-50 disabled:opacity-50"
                        >
                            <RefreshCw className={`h-4 w-4 ${probing ? "animate-spin" : ""}`} />
                            探测全部渠道
                        </button>
                        <button
                            type="button"
                            onClick={() => setShowRegister((v) => !v)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-sm font-medium text-zinc-700 shadow-xs hover:bg-zinc-50"
                        >
                            <Plus className="h-4 w-4" />
                            登记新渠道
                        </button>
                        <a
                            href="/py-console/"
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-800"
                        >
                            打开原生 P5 调度台
                            <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                    </div>
                </div>

                {/* Hard policy banner */}
                <div className="flex flex-wrap items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-2.5 text-xs text-emerald-900">
                    <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-600" />
                    <span>
                        <strong>调度策略：</strong>
                        单渠道对应一个 muse2api 实例，本地密钥只存环境变量名（<code>api_key_env</code>）；
                        <code>auth_expired / protocol_error</code> 保持相同 <code>Idempotency-Key</code> 改派；
                        启用 <code>account_rotation</code> 的网关由账号池内轮询切号，单账号实例 <code>quota_exhausted</code> 停派 + 告警 + <code>waiting_quota</code> 留队列。
                    </span>
                </div>

                {error && (
                    <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                        <span>{error}</span>
                    </div>
                )}
                {notice && (
                    <div className="flex items-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-800">
                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                        <span>{notice}</span>
                    </div>
                )}

                {detail?.alerts && detail.alerts.length > 0 && (
                    <div className="space-y-1.5 rounded-xl border border-rose-200 bg-rose-50/80 p-3.5">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-rose-800">
                            <ShieldAlert className="h-4 w-4" />
                            额度停派告警（共 {detail.alerts.length} 条）
                        </div>
                        {detail.alerts.slice(-3).reverse().map((a, idx) => (
                            <div key={idx} className="text-xs text-rose-700">
                                {a}
                            </div>
                        ))}
                    </div>
                )}

                {/* 真实账号池速览：直接读 G 网关 /admin/accounts，避免总览页只剩 mock 埋点 */}
                {poolSnapshot && (
                    <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-4">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex items-center gap-2 text-sm font-semibold text-indigo-900">
                                <Activity className="h-4 w-4 text-indigo-600" />
                                G 网关真实账号池
                                <span className="rounded-full border border-indigo-300 bg-white px-2 py-0.5 text-xs font-normal text-indigo-700">
                                    只读 · 实时
                                </span>
                            </div>
                            <button
                                type="button"
                                onClick={() => switchTab("accounts")}
                                className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                            >
                                查看全部账号 →
                            </button>
                        </div>
                        <div className="mt-3 flex flex-wrap gap-2 text-xs">
                            {[
                                ["账号总数", poolSnapshot.stats.total],
                                ["已启用", poolSnapshot.stats.enabled],
                                ["冷却中", poolSnapshot.stats.cooling],
                                ["异常", poolSnapshot.stats.error],
                            ].map(([label, value]) => (
                                <div key={String(label)} className="rounded-lg border border-indigo-200 bg-white px-3 py-2 text-center min-w-[86px]">
                                    <div className="text-lg font-semibold text-indigo-700">{value}</div>
                                    <div className="text-[11px] text-zinc-500">{label}</div>
                                </div>
                            ))}
                        </div>
                        <div className="mt-3 flex flex-wrap gap-1.5">
                            {poolSnapshot.accounts.slice(0, 6).map((a) => (
                                <span key={a.id} className="rounded-md border border-indigo-200 bg-white px-2 py-1 text-[11px] text-zinc-600">
                                    {a.label}
                                </span>
                            ))}
                            {poolSnapshot.accounts.length > 6 && (
                                <span className="rounded-md border border-indigo-200 bg-white px-2 py-1 text-[11px] text-indigo-600">
                                    +{poolSnapshot.accounts.length - 6} 个…
                                </span>
                            )}
                        </div>
                        <p className="mt-2 text-[11px] text-indigo-700/80">
                            上方「调度总览」的计数与流水来自本地派单模拟（A/B 为 mock 实例）；真实 50 个账号只在这里与「账号池（轮询）」标签展示。
                        </p>
                    </div>
                )}

                {/* View tabs: 调度总览 / 只读账号池 */}
                <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-zinc-200 bg-white p-1 shadow-xs">
                    <button
                        type="button"
                        onClick={() => switchTab("overview")}
                        className={`rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors ${
                            viewTab === "overview"
                                ? "bg-zinc-900 text-white"
                                : "text-zinc-600 hover:bg-zinc-100"
                        }`}
                    >
                        调度总览
                    </button>
                    <button
                        type="button"
                        onClick={() => switchTab("accounts")}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors ${
                            viewTab === "accounts"
                                ? "bg-zinc-900 text-white"
                                : "text-zinc-600 hover:bg-zinc-100"
                        }`}
                    >
                        账号池（轮询）
                        <span className="rounded-full border border-current/30 px-1.5 py-0.5 text-[10px] font-normal opacity-80">
                            Muse2API
                        </span>
                    </button>
                    <button
                        type="button"
                        onClick={() => switchTab("proxies")}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors ${
                            viewTab === "proxies"
                                ? "bg-zinc-900 text-white"
                                : "text-zinc-600 hover:bg-zinc-100"
                        }`}
                    >
                        代理池
                        <span className="rounded-full border border-current/30 px-1.5 py-0.5 text-[10px] font-normal opacity-80">
                            账号层出口
                        </span>
                    </button>
                </div>

                {viewTab === "accounts" ? (
                    <AccountPoolPanel channels={detail?.channels || []} />
                ) : viewTab === "proxies" ? (
                    <ProxyPoolPanel channels={detail?.channels || []} />
                ) : (
                    <>

                {/* Register Channel Form */}
                {showRegister && (
                    <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                        <h2 className="mb-3 text-sm font-semibold">登记外部/自托管 muse2api 渠道（仅保存环境变量名）</h2>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                            <input
                                value={regId}
                                onChange={(e) => setRegId(e.target.value)}
                                placeholder="渠道 ID（如 C）"
                                className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm"
                            />
                            <input
                                value={regName}
                                onChange={(e) => setRegName(e.target.value)}
                                placeholder="名称"
                                className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm"
                            />
                            <select
                                value={regBranch}
                                onChange={(e) => setRegBranch(e.target.value)}
                                className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm"
                            >
                                <option value="yonglanws">yonglanws</option>
                                <option value="czg">czg</option>
                                <option value="other">other</option>
                            </select>
                            <input
                                value={regUrl}
                                onChange={(e) => setRegUrl(e.target.value)}
                                placeholder="Base URL（含 /v1）"
                                className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm sm:col-span-2"
                            />
                            <input
                                value={regKeyEnv}
                                onChange={(e) => setRegKeyEnv(e.target.value)}
                                placeholder="环境变量名 api_key_env"
                                className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm"
                            />
                        </div>
                        <div className="mt-3 flex flex-wrap items-center gap-4 text-sm">
                            <label className="flex items-center gap-1.5">
                                并发上限
                                <input
                                    type="number"
                                    min={1}
                                    max={8}
                                    value={regConc}
                                    onChange={(e) => setRegConc(Number(e.target.value) || 1)}
                                    className="w-16 rounded border border-zinc-200 px-2 py-1 text-sm"
                                />
                            </label>
                            <label className="flex items-center gap-1.5">
                                <input type="checkbox" checked={regMultiRef} onChange={(e) => setRegMultiRef(e.target.checked)} />
                                支持多参考图
                            </label>
                            <label className="flex items-center gap-1.5">
                                <input type="checkbox" checked={regLastFrame} onChange={(e) => setRegLastFrame(e.target.checked)} />
                                支持尾帧
                            </label>
                            {regLastFrame && (
                                <label className="flex items-center gap-1.5 text-xs text-zinc-600">
                                    尾帧语义
                                    <select
                                        value={regLastFrameMode}
                                        onChange={(e) =>
                                            setRegLastFrameMode(e.target.value as "native" | "image_append")
                                        }
                                        className="rounded border border-zinc-200 px-2 py-1 text-xs"
                                    >
                                        <option value="native">原生尾帧（透传 last_frame）</option>
                                        <option value="image_append">尾帧参考图适配（muse2api：images 追加尾帧 + 提示词说明）</option>
                                    </select>
                                </label>
                            )}
                            <button
                                type="button"
                                onClick={() => void registerChannel()}
                                className="ml-auto rounded-lg bg-indigo-600 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-indigo-500"
                            >
                                保存渠道
                            </button>
                        </div>
                    </div>
                )}

                {/* Channel Cards */}
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    {loading && !detail ? (
                        <div className="col-span-2 rounded-xl border border-zinc-200 bg-white p-8 text-center text-sm text-zinc-500">
                            正在连接 Python 渠道调度层…
                        </div>
                    ) : (
                        detail?.channels.map((ch) => {
                            const badge = STATUS_BADGES[ch.effective_status] || {
                                label: ch.effective_status,
                                cls: "bg-zinc-100 text-zinc-700 border-zinc-200",
                            };
                            const usage = detail.usage?.channels?.[ch.id];
                            const caps = ch.capabilities || {};
                            return (
                                <div key={ch.id} className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                                    <div className="flex items-start justify-between gap-2">
                                        <div>
                                            <div className="flex items-center gap-2">
                                                <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-zinc-900 text-xs font-bold text-white">
                                                    {ch.id}
                                                </span>
                                                <h3 className="text-base font-semibold">{ch.name}</h3>
                                                <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-xs text-zinc-600">{ch.branch}</span>
                                            </div>
                                            {ch.status_note && (
                                                <p className="mt-1 text-xs text-zinc-500">状态备注：{ch.status_note}</p>
                                            )}
                                        </div>
                                        <span className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${badge.cls}`}>
                                            {badge.label}
                                        </span>
                                    </div>

                                    {/* Capabilities */}
                                    <div className="mt-3 flex flex-wrap gap-1.5 text-xs">
                                        <span className={`rounded-md border px-2 py-0.5 ${caps.multi_reference ? "border-indigo-200 bg-indigo-50 text-indigo-700" : "border-zinc-200 bg-zinc-50 text-zinc-600"}`}>
                                            {caps.multi_reference ? "多参考图 ✓" : "单参考图"}
                                        </span>
                                        <span className={`rounded-md border px-2 py-0.5 ${caps.last_frame ? "border-indigo-200 bg-indigo-50 text-indigo-700" : "border-zinc-200 bg-zinc-50 text-zinc-500"}`}>
                                            {caps.last_frame
                                                ? caps.last_frame_mode === "image_append"
                                                    ? "尾帧参考图适配 ✓"
                                                    : "原生尾帧 ✓"
                                                : "无尾帧"}
                                        </span>
                                        <span className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-zinc-600">
                                            并发 {ch.in_flight}/{ch.concurrency}
                                        </span>
                                        <span className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-zinc-600">
                                            n ≤ {caps.max_n ?? 1} · {caps.seconds_min ?? 4}-{caps.seconds_max ?? 30}s
                                        </span>
                                    </div>

                                    {/* Per-channel daily accounting */}
                                    <div className="mt-3 grid grid-cols-5 gap-2 rounded-lg bg-zinc-50 p-2.5 text-center text-xs">
                                        <div>
                                            <div className="text-zinc-500">提交</div>
                                            <div className="mt-0.5 font-semibold text-zinc-900">{usage?.submitted ?? ch.today_usage ?? 0}</div>
                                        </div>
                                        <div>
                                            <div className="text-zinc-500">完成</div>
                                            <div className="mt-0.5 font-semibold text-emerald-700">{usage?.completed ?? 0}</div>
                                        </div>
                                        <div>
                                            <div className="text-zinc-500">改派</div>
                                            <div className="mt-0.5 font-semibold text-indigo-700">{usage?.failovers ?? 0}</div>
                                        </div>
                                        <div>
                                            <div className="text-zinc-500">待额度</div>
                                            <div className="mt-0.5 font-semibold text-rose-700">{usage?.waiting_quota ?? 0}</div>
                                        </div>
                                        <div>
                                            <div className="text-zinc-500">失败</div>
                                            <div className="mt-0.5 font-semibold text-amber-700">{usage?.failed ?? 0}</div>
                                        </div>
                                    </div>

                                    {/* Manual status controls */}
                                    <div className="mt-3 flex flex-wrap gap-2">
                                        {ch.status !== "available" ? (
                                            <button
                                                type="button"
                                                onClick={() => void clearChannel(ch.id)}
                                                className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100"
                                            >
                                                <RotateCcw className="h-3.5 w-3.5" />
                                                恢复可用 (clear_status)
                                            </button>
                                        ) : (
                                            <>
                                                <button
                                                    type="button"
                                                    onClick={() => void setChannelStatus(ch.id, "quota_exhausted", "人工标记额度耗尽停派")}
                                                    className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-100"
                                                >
                                                    标记额度耗尽
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => void setChannelStatus(ch.id, "auth_expired", "人工标记登录失效")}
                                                    className="rounded-lg border border-orange-200 bg-orange-50 px-2.5 py-1 text-xs font-medium text-orange-700 hover:bg-orange-100"
                                                >
                                                    标记登录失效
                                                </button>
                                            </>
                                        )}
                                    </div>
                                </div>
                            );
                        })
                    )}
                </div>

                {/* Live Dispatch & Failover / Quota Simulator */}
                <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs">
                    <div className="flex items-center gap-2">
                        <Activity className="h-4 w-4 text-indigo-600" />
                        <h2 className="text-base font-semibold">实时派单与故障演练台</h2>
                    </div>
                    <p className="mt-1 text-xs text-zinc-500">
                        直接调用 <code>ScheduledClient.submit()</code> 演练能力匹配（多参考/尾帧自动路由到 B，普通镜头优先 A 且记录同集亲和）、故障改派与额度耗尽停派策略。
                    </p>

                    <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-6">
                        <label className="text-xs text-zinc-600">
                            同集亲和键
                            <input
                                value={episodeKey}
                                onChange={(e) => setEpisodeKey(e.target.value)}
                                className="mt-1 w-full rounded-lg border border-zinc-200 px-2.5 py-1.5 text-sm text-zinc-900"
                            />
                        </label>
                        <label className="text-xs text-zinc-600">
                            镜头标识
                            <input
                                value={shotRef}
                                onChange={(e) => setShotRef(e.target.value)}
                                className="mt-1 w-full rounded-lg border border-zinc-200 px-2.5 py-1.5 text-sm text-zinc-900"
                            />
                        </label>
                        <label className="text-xs text-zinc-600">
                            时长(秒)
                            <input
                                type="number"
                                min={4}
                                max={30}
                                value={seconds}
                                onChange={(e) => setSeconds(Number(e.target.value) || 8)}
                                className="mt-1 w-full rounded-lg border border-zinc-200 px-2.5 py-1.5 text-sm text-zinc-900"
                            />
                        </label>
                        <label className="text-xs text-zinc-600">
                            候选数 n
                            <input
                                type="number"
                                min={1}
                                max={4}
                                value={nCount}
                                onChange={(e) => setNCount(Number(e.target.value) || 1)}
                                className="mt-1 w-full rounded-lg border border-zinc-200 px-2.5 py-1.5 text-sm text-zinc-900"
                            />
                        </label>
                        <label className="flex items-center gap-2 pt-5 text-sm text-zinc-700">
                            <input type="checkbox" checked={multiRef} onChange={(e) => setMultiRef(e.target.checked)} />
                            多参考图
                        </label>
                        <label className="flex items-center gap-2 pt-5 text-sm text-zinc-700">
                            <input type="checkbox" checked={lastFrame} onChange={(e) => setLastFrame(e.target.checked)} />
                            尾帧控制
                        </label>
                    </div>

                    <div className="mt-4 flex flex-wrap gap-2">
                        <button
                            type="button"
                            disabled={dispatching}
                            onClick={() => void runDispatch("")}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                        >
                            <Play className="h-3.5 w-3.5" />
                            执行能力匹配派单
                        </button>
                        <button
                            type="button"
                            disabled={dispatching}
                            onClick={() => void runDispatch("auth_expired", "A")}
                            className="rounded-lg border border-orange-200 bg-orange-50 px-3 py-1.5 text-sm font-medium text-orange-800 hover:bg-orange-100 disabled:opacity-50"
                        >
                            演练 auth_expired 自动改派 (A→B)
                        </button>
                        <button
                            type="button"
                            disabled={dispatching}
                            onClick={() => void runDispatch("protocol_error", "A")}
                            className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-sm font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                        >
                            演练 protocol_error 改派
                        </button>
                        <button
                            type="button"
                            disabled={dispatching}
                            onClick={() => void runDispatch("quota_exhausted", "A")}
                            className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-sm font-medium text-rose-800 hover:bg-rose-100 disabled:opacity-50"
                        >
                            演练 quota_exhausted 停派不换号
                        </button>
                    </div>

                    {dispatchResult && (
                        <div className="mt-4 rounded-lg border border-zinc-200 bg-zinc-950 p-3 text-xs text-zinc-100">
                            <div className="mb-1.5 flex items-center justify-between text-zinc-400">
                                <span>派单返回（Idempotency-Key: {String(dispatchResult.idempotency_key || "")}）</span>
                                <span>HTTP {String(dispatchResult.http_status || "")}</span>
                            </div>
                            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono">
                                {JSON.stringify(
                                    {
                                        ok: dispatchResult.ok,
                                        injected_fault: dispatchResult.injected_fault,
                                        response: dispatchResult.response,
                                        finished: dispatchResult.finished,
                                    },
                                    null,
                                    2,
                                )}
                            </pre>
                        </div>
                    )}
                </div>

                {/* Affinity & Ledger Tables */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
                    <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                        <h3 className="text-sm font-semibold">同集亲和映射 (affinity)</h3>
                        <p className="mt-0.5 text-xs text-zinc-500">同一集优先复用同一渠道以减少画风/模型漂移</p>
                        <div className="mt-3 overflow-x-auto">
                            <table className="w-full text-left text-xs">
                                <thead>
                                    <tr className="border-b border-zinc-200 text-zinc-500">
                                        <th className="py-1.5">集标识</th>
                                        <th className="py-1.5">亲和渠道</th>
                                        <th className="py-1.5">更新时间</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {detail?.affinity?.length ? (
                                        detail.affinity.map((row) => (
                                            <tr key={row.episode_key} className="border-b border-zinc-100">
                                                <td className="py-1.5 font-mono">{row.episode_key}</td>
                                                <td className="py-1.5 font-semibold text-indigo-700">渠道 {row.channel_id}</td>
                                                <td className="py-1.5 text-zinc-500">{fmtTime(row.updated)}</td>
                                            </tr>
                                        ))
                                    ) : (
                                        <tr>
                                            <td colSpan={3} className="py-4 text-center text-zinc-400">
                                                暂无亲和记录（执行一次派单即写入）
                                            </td>
                                        </tr>
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>

                    <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs lg:col-span-2">
                        <div className="flex items-center justify-between">
                            <div>
                                <h3 className="text-sm font-semibold">分渠道实时记账流水 (ledger)</h3>
                                <p className="mt-0.5 text-xs text-zinc-500">
                                    记账日期：{detail?.usage?.day || "今日"} · 最近 {detail?.ledger?.length || 0} 条记录
                                </p>
                            </div>
                        </div>
                        <div className="mt-3 max-h-72 overflow-auto">
                            <table className="w-full text-left text-xs">
                                <thead className="sticky top-0 bg-white">
                                    <tr className="border-b border-zinc-200 text-zinc-500">
                                        <th className="py-1.5 pr-2">时间</th>
                                        <th className="py-1.5 pr-2">渠道</th>
                                        <th className="py-1.5 pr-2">动作</th>
                                        <th className="py-1.5 pr-2">镜头/集</th>
                                        <th className="py-1.5">原因 / 分类</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {detail?.ledger?.length ? (
                                        detail.ledger.map((row) => (
                                            <tr key={row.id} className="border-b border-zinc-100">
                                                <td className="py-1.5 pr-2 whitespace-nowrap text-zinc-500">{fmtTime(row.ts)}</td>
                                                <td className="py-1.5 pr-2 font-semibold">{row.channel_id || "—"}</td>
                                                <td className="py-1.5 pr-2">
                                                    <span
                                                        className={`rounded px-1.5 py-0.5 font-mono ${
                                                            row.action === "waiting_quota" || row.action === "failed"
                                                                ? "bg-rose-50 text-rose-700"
                                                                : row.action === "failover"
                                                                  ? "bg-amber-50 text-amber-800"
                                                                  : "bg-emerald-50 text-emerald-700"
                                                        }`}
                                                    >
                                                        {row.action}
                                                    </span>
                                                </td>
                                                <td className="py-1.5 pr-2 font-mono text-zinc-600">
                                                    {row.episode_key || "—"} / {row.shot_ref || "—"}
                                                </td>
                                                <td className="py-1.5 text-zinc-600">
                                                    {row.error_category ? `[${row.error_category}] ` : ""}
                                                    {row.reason || row.result}
                                                </td>
                                            </tr>
                                        ))
                                    ) : (
                                        <tr>
                                            <td colSpan={5} className="py-6 text-center text-zinc-400">
                                                暂无派单流水，点击上方按钮执行一次实时派单即可查看记账。
                                            </td>
                                        </tr>
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </div>
                    </>
                )}
            </div>
        </div>
    );
}
