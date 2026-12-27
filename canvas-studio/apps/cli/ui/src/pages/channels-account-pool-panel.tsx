import { useCallback, useEffect, useState } from "react";
import {
    AlertTriangle,
    CheckCircle2,
    Clock,
    Link2,
    RefreshCw,
    ShieldCheck,
    Upload,
    UserRound,
    X,
} from "lucide-react";

interface PoolChannel {
    id: string;
    name: string;
    branch: string;
}

interface PoolAccount {
    id: string;
    label?: string;
    enabled?: boolean;
    ok?: boolean;
    status?: string;
    display_status?: string;
    note?: string;
    error?: string;
    expires_at?: string | number | null;
    weekly_reset?: string | number | null;
    weekly_used_pct?: number | null;
    extra_left?: number | null;
    video_cooldown_until?: string | number | null;
    video_cooldown_reason?: string | null;
    last_used?: string | number | null;
    busy?: boolean;
    current_task_id?: string;
    proxy_host?: string;
    quota?: Record<string, unknown>;
    [key: string]: unknown;
}

interface PoolTask {
    id?: string;
    task_id?: string;
    type?: string;
    kind?: string;
    model?: string;
    status?: string;
    progress?: number;
    account_id?: string;
    account_label?: string;
    created_at?: string | number | null;
    started_at?: string | number | null;
    finished_at?: string | number | null;
    duration_s?: number | null;
    video_mode?: string;
    [key: string]: unknown;
}

interface AccountPoolResponse {
    ok: boolean;
    read_only: boolean;
    reachable: boolean;
    status: string;
    channel_id: string;
    channel_name?: string;
    admin_root?: string;
    api_key_env?: string;
    fetched_at?: number;
    accounts: PoolAccount[];
    stats?: Record<string, unknown>;
    tasks?: PoolTask[];
    error?: string;
    http_status?: number;
    policy_note?: string;
}

interface ProxyLine {
    id: string;
    name: string;
    protocol: string;
    server: string;
    health: string;
    exit_ip: string;
    country: string;
    region: string;
    latency_ms: number | null;
    last_test_at: number | null;
    bound_account_id: string;
    bound_account_label: string;
    bound_channel_id: string;
    bound_channel_name: string;
}

interface ProxyPoolResponse {
    ok: boolean;
    proxies: ProxyLine[];
}

interface AccountImportResult {
    ok: boolean;
    channel_id: string;
    upstream_http_status: number;
    submitted_lines: number;
    comment_lines: number;
    added: number;
    labels: string[];
    account_ids: string[];
    essential_missing: string[] | string;
    warning: string;
    proxy: { id: string; name: string; server: string; username: string; has_password: boolean } | null;
    note?: string;
}

const PROXY_HEALTH_BADGES: Record<string, { label: string; cls: string }> = {
    ok: { label: "健康", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
    failed: { label: "不可用", cls: "bg-rose-50 text-rose-700 border-rose-200" },
    untested: { label: "未测试", cls: "bg-zinc-100 text-zinc-600 border-zinc-300" },
};

const DISPLAY_STATUS_BADGES: Record<string, { label: string; cls: string }> = {
    available: { label: "可用", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
    busy: { label: "忙碌", cls: "bg-amber-50 text-amber-700 border-amber-200" },
    cooldown: { label: "冷却中", cls: "bg-orange-50 text-orange-700 border-orange-200" },
    error: { label: "异常", cls: "bg-rose-50 text-rose-700 border-rose-200" },
    disabled: { label: "已停用", cls: "bg-zinc-100 text-zinc-600 border-zinc-300" },
};

const POOL_STATUS_BANNER: Record<string, { label: string; cls: string }> = {
    ok: { label: "只读连接正常", cls: "border-emerald-200 bg-emerald-50/70 text-emerald-900" },
    unconfigured: { label: "未配置密钥环境变量", cls: "border-amber-200 bg-amber-50/70 text-amber-900" },
    auth_failed: { label: "上游鉴权失败", cls: "border-rose-200 bg-rose-50/70 text-rose-900" },
    unsupported: { label: "上游未提供只读管理接口", cls: "border-amber-200 bg-amber-50/70 text-amber-900" },
    unreachable: { label: "上游不可达或超时", cls: "border-rose-200 bg-rose-50/70 text-rose-900" },
    error: { label: "读取账号池出错", cls: "border-rose-200 bg-rose-50/70 text-rose-900" },
};

function toMs(v: string | number | null | undefined): number | null {
    if (v === null || v === undefined || v === "") return null;
    if (typeof v === "number") return v > 1e12 ? v : v * 1000;
    const n = Number(v);
    if (Number.isFinite(n)) return n > 1e12 ? n : n * 1000;
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) ? parsed : null;
}

function fmtDateTime(v: string | number | null | undefined): string {
    const ms = toMs(v);
    if (ms === null) return "—";
    return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

function fmtRelative(v: string | number | null | undefined): string {
    const ms = toMs(v);
    if (ms === null) return "—";
    const diff = Date.now() - ms;
    if (diff >= 0 && diff < 60_000) return "刚刚";
    if (diff >= 0 && diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff >= 0 && diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    if (diff < 0 && -diff < 86_400_000) return `${Math.ceil(-diff / 3_600_000)} 小时后`;
    return fmtDateTime(ms);
}

function quotaBarColor(pct: number): string {
    if (pct >= 90) return "bg-rose-500";
    if (pct >= 70) return "bg-amber-500";
    return "bg-emerald-500";
}

const CHANNEL_PREF_KEY = "muse-canvas:preferred-channel-id";

/** 默认落到真实网关渠道 G（50 账号轮询池），而不是 mock 渠道 A；用户手动选择后记住偏好。 */
function preferredChannelId(channels: PoolChannel[]): string {
    if (!channels.length) return "";
    try {
        const saved = window.localStorage.getItem(CHANNEL_PREF_KEY) || "";
        if (saved && channels.some((c) => c.id === saved)) return saved;
    } catch { /* localStorage 不可用时忽略 */ }
    const gateway = channels.find((c) => c.id === "G" || /muse2api|18610/i.test(`${c.id} ${c.name} ${c.branch}`));
    return gateway?.id || channels[0].id;
}

function rememberChannel(id: string) {
    try { window.localStorage.setItem(CHANNEL_PREF_KEY, id); } catch { /* ignore */ }
}

export default function AccountPoolPanel({ channels }: { channels: PoolChannel[] }) {
    const [selectedId, setSelectedId] = useState<string>(() => preferredChannelId(channels));
    const [pool, setPool] = useState<Record<string, AccountPoolResponse>>({});
    const [loading, setLoading] = useState<Record<string, boolean>>({});
    const [loaded, setLoaded] = useState<Record<string, boolean>>({});
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [proxyLines, setProxyLines] = useState<ProxyLine[]>([]);
    const [showImport, setShowImport] = useState(false);
    const [importText, setImportText] = useState("");
    const [importProxyId, setImportProxyId] = useState("");
    const [importProxyText, setImportProxyText] = useState("");
    const [importAllowLocal, setImportAllowLocal] = useState(false);
    const [importing, setImporting] = useState(false);
    const [importError, setImportError] = useState("");
    const [importResult, setImportResult] = useState<AccountImportResult | null>(null);
    // 邮箱验证码批量登录
    const [showCredLogin, setShowCredLogin] = useState(false);
    const [credMode, setCredMode] = useState<"email_code" | "password_totp">("email_code");
    const [credRaw, setCredRaw] = useState("");
    const [credJob, setCredJob] = useState<Record<string, unknown> | null>(null);
    const [credError, setCredError] = useState("");
    const [credStarting, setCredStarting] = useState(false);
    const [credCodes, setCredCodes] = useState<Record<number, string>>({});
    const [credSubmitting, setCredSubmitting] = useState<number | null>(null);

    const activeId = selectedId || preferredChannelId(channels);

    useEffect(() => {
        if (!selectedId && channels.length > 0) {
            setSelectedId(preferredChannelId(channels));
        }
    }, [channels, selectedId]);

    const loadProxyLines = useCallback(async () => {
        try {
            const res = await fetch("/api/muse-py/ext/channels/proxy-pool");
            if (!res.ok) return;
            const data = (await res.json()) as ProxyPoolResponse;
            if (Array.isArray(data?.proxies)) {
                setProxyLines(data.proxies);
            }
        } catch {
            // 代理池为辅助展示，读取失败不影响账号池只读视图
        }
    }, []);

    const loadPool = useCallback(
        async (channelId: string) => {
            if (!channelId) return;
            setLoading((prev) => ({ ...prev, [channelId]: true }));
            setErrors((prev) => ({ ...prev, [channelId]: "" }));
            void loadProxyLines();
            try {
                const res = await fetch(
                    `/api/muse-py/ext/channels/${encodeURIComponent(channelId)}/account-pool`,
                );
                const data = await res.json();
                if (!res.ok) {
                    throw new Error(data?.error?.message || `HTTP ${res.status}`);
                }
                setPool((prev) => ({ ...prev, [channelId]: data as AccountPoolResponse }));
            } catch (err) {
                setErrors((prev) => ({
                    ...prev,
                    [channelId]: err instanceof Error ? err.message : String(err),
                }));
            } finally {
                setLoading((prev) => ({ ...prev, [channelId]: false }));
                setLoaded((prev) => ({ ...prev, [channelId]: true }));
            }
        },
        [loadProxyLines],
    );

    useEffect(() => {
        if (activeId && !loaded[activeId] && !loading[activeId]) {
            void loadPool(activeId);
        }
    }, [activeId, loaded, loading, loadPool]);

    const handleAccountImport = async () => {
        if (!activeId) return;
        if (!importText.trim()) {
            setImportError("请先粘贴至少一行账号（每行 标签 | cookie串）");
            return;
        }
        setImporting(true);
        setImportError("");
        setImportResult(null);
        try {
            const res = await fetch(
                `/api/muse-py/ext/channels/${encodeURIComponent(activeId)}/account-import`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        batch: importText,
                        proxyId: importProxyId || undefined,
                        proxyText: importProxyId ? undefined : importProxyText.trim() || undefined,
                        allowLocal: importAllowLocal,
                    }),
                },
            );
            const data = await res.json();
            if (!res.ok) {
                throw new Error(data?.error?.message || `HTTP ${res.status}`);
            }
            setImportResult(data as AccountImportResult);
            setImportText("");
            setImportProxyText("");
            void loadPool(activeId);
        } catch (err) {
            setImportError(err instanceof Error ? err.message : String(err));
        } finally {
            setImporting(false);
        }
    };

    const credBase = `/api/muse-py/ext/channels/${encodeURIComponent(activeId)}/credential-imports`;

    const refreshCredJob = useCallback(async (jobId: string) => {
        try {
            const res = await fetch(`${credBase}/${encodeURIComponent(jobId)}`);
            const data = await res.json();
            if (res.ok && data?.job) {
                setCredJob(data.job as Record<string, unknown>);
                const items = (data.job as { items?: Array<{ state: string }> }).items || [];
                if (items.some((it) => it.state === "ok")) {
                    void loadPool(activeId);
                }
            }
        } catch {
            // 轮询失败不打断界面
        }
    }, [credBase, activeId, loadPool]);

    useEffect(() => {
        const jobId = (credJob as { id?: string } | null)?.id;
        const status = (credJob as { status?: string } | null)?.status;
        if (!showCredLogin || !jobId || !status || status === "completed" || status === "failed") return;
        const timer = window.setInterval(() => void refreshCredJob(jobId), 2000);
        return () => window.clearInterval(timer);
    }, [showCredLogin, credJob, refreshCredJob]);

    const handleCredStart = async () => {
        if (!activeId) return;
        if (!credRaw.trim()) {
            setCredError("请先填写至少一行邮箱");
            return;
        }
        setCredStarting(true);
        setCredError("");
        setCredJob(null);
        setCredCodes({});
        try {
            const res = await fetch(credBase, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ mode: credMode, raw: credRaw }),
            });
            const data = await res.json();
            if (!res.ok) {
                throw new Error(data?.error?.message || `HTTP ${res.status}`);
            }
            setCredJob((data?.job || {}) as Record<string, unknown>);
        } catch (err) {
            setCredError(err instanceof Error ? err.message : String(err));
        } finally {
            setCredStarting(false);
        }
    };

    const handleCredCode = async (index: number) => {
        const jobId = (credJob as { id?: string } | null)?.id;
        const code = (credCodes[index] || "").trim();
        if (!jobId || !/^\d{4,8}$/.test(code)) {
            setCredError("验证码须为 4-8 位数字");
            return;
        }
        setCredSubmitting(index);
        setCredError("");
        try {
            const res = await fetch(`${credBase}/${encodeURIComponent(jobId)}/code`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ index, code }),
            });
            const data = await res.json();
            if (!res.ok) {
                throw new Error(data?.error?.message || `HTTP ${res.status}`);
            }
            setCredCodes((prev) => ({ ...prev, [index]: "" }));
            void refreshCredJob(jobId);
        } catch (err) {
            setCredError(err instanceof Error ? err.message : String(err));
        } finally {
            setCredSubmitting(null);
        }
    };

    const current = activeId ? pool[activeId] : undefined;
    const isLoading = activeId ? Boolean(loading[activeId]) : false;
    const errText = activeId ? errors[activeId] : "";
    const accounts = current?.accounts || [];
    const tasks = current?.tasks || [];
    const proxyByAccount: Record<string, ProxyLine> = {};
    for (const line of proxyLines) {
        if (line.bound_account_id && line.bound_channel_id === activeId) {
            proxyByAccount[line.bound_account_id] = line;
        }
    }
    const statusInfo = current
        ? POOL_STATUS_BANNER[current.status] || {
              label: current.status,
              cls: "border-zinc-200 bg-zinc-50 text-zinc-700",
          }
        : null;

    return (
        <div className="space-y-4">
            {/* Policy & Refresh Header */}
            <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-3 text-xs text-emerald-900">
                <div className="flex max-w-3xl items-start gap-2">
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                    <div>
                        <div className="font-semibold">多账号轮询池（Muse2API 管理接口代理）</div>
                        <p className="mt-0.5 leading-relaxed text-emerald-800">
                            选择启用 <code>account_rotation</code> 的网关渠道（如 <code>G</code>），
                            多账号轮询、额度耗尽自动切号与账号级代理均由网关内部执行；本页通过后端代理请求{" "}
                            <code>GET /admin/accounts</code> 与 <code>GET /admin/tasks</code>，
                            密钥只按渠道 <code>api_key_env</code> 环境变量名读取，不落盘、不回显、不写日志，
                            响应已强制剥离 <code>cookies</code>、<code>cookie_header</code>、<code>proxy</code>{" "}
                            凭据、密码、Token 等敏感字段。写入动作为显式的「批量导入账号」（透传 muse2api{" "}
                            <code>POST /admin/accounts</code>，Cookie 不落库、不回显）与「代理池」按号绑定独立出口。
                        </p>
                    </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={() => {
                            setShowImport(true);
                            setImportError("");
                            setImportResult(null);
                        }}
                        disabled={!activeId}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-3 py-1.5 text-sm font-medium text-indigo-700 shadow-xs hover:bg-indigo-50 disabled:opacity-50"
                    >
                        <Upload className="h-4 w-4" />
                        批量导入账号
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            setShowCredLogin(true);
                            setCredError("");
                        }}
                        disabled={!activeId}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-white px-3 py-1.5 text-sm font-medium text-emerald-700 shadow-xs hover:bg-emerald-50 disabled:opacity-50"
                    >
                        <Upload className="h-4 w-4" />
                        邮箱验证码批量登录
                    </button>
                    <button
                        type="button"
                        onClick={() => activeId && void loadPool(activeId)}
                        disabled={!activeId || isLoading}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-sm font-medium text-zinc-700 shadow-xs hover:bg-zinc-50 disabled:opacity-50"
                    >
                        <RefreshCw className={`h-4 w-4 ${isLoading ? "animate-spin" : ""}`} />
                        刷新账号池
                    </button>
                </div>
            </div>

            {/* Channel selector */}
            <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-zinc-500">选择渠道：</span>
                {channels.map((ch) => (
                    <button
                        key={ch.id}
                        type="button"
                        onClick={() => { setSelectedId(ch.id); rememberChannel(ch.id); }}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                            ch.id === activeId
                                ? "border-indigo-300 bg-indigo-50 text-indigo-700"
                                : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50"
                        }`}
                    >
                        <span className="inline-flex h-5 w-5 items-center justify-center rounded bg-zinc-900 text-[10px] font-bold text-white">
                            {ch.id}
                        </span>
                        {ch.name}
                        <span className="text-[10px] text-zinc-400">{ch.branch}</span>
                    </button>
                ))}
                {channels.length === 0 && (
                    <span className="text-xs text-zinc-400">暂无已登记渠道</span>
                )}
            </div>

            {errText && (
                <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>读取失败：{errText}</span>
                </div>
            )}

            {current && statusInfo && (
                <div className={`rounded-xl border px-4 py-3 text-xs ${statusInfo.cls}`}>
                    <div className="flex flex-wrap items-center gap-2 font-semibold">
                        <span>{statusInfo.label}</span>
                        <span className="font-mono text-[11px] opacity-80">
                            GET {current.admin_root}/admin/accounts
                        </span>
                        {current.api_key_env && (
                            <span className="rounded border border-current/20 bg-white/60 px-1.5 py-0.5 font-mono text-[10px]">
                                env: {current.api_key_env}
                            </span>
                        )}
                        {current.fetched_at && (
                            <span className="opacity-70">
                                刷新于 {fmtDateTime(current.fetched_at)}
                            </span>
                        )}
                    </div>
                    {current.status !== "ok" && current.error && (
                        <p className="mt-1.5 leading-relaxed">{current.error}</p>
                    )}
                </div>
            )}

            {isLoading && !current && (
                <div className="rounded-xl border border-zinc-200 bg-white p-8 text-center text-sm text-zinc-500">
                    正在通过后端只读代理读取账号池…
                </div>
            )}

            {current && current.status === "ok" && (
                <>
                    {/* Stats summary */}
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                        {[
                            {
                                label: "账号总数",
                                value: current.stats?.total ?? accounts.length,
                                cls: "text-zinc-900",
                            },
                            {
                                label: "可用",
                                value:
                                    current.stats?.ok ??
                                    accounts.filter((a) => a.display_status === "available").length,
                                cls: "text-emerald-700",
                            },
                            {
                                label: "忙碌",
                                value:
                                    current.stats?.busy ??
                                    accounts.filter((a) => a.display_status === "busy").length,
                                cls: "text-amber-700",
                            },
                            {
                                label: "冷却中",
                                value:
                                    current.stats?.cooldown ??
                                    accounts.filter((a) => a.display_status === "cooldown").length,
                                cls: "text-orange-700",
                            },
                            {
                                label: "异常",
                                value:
                                    current.stats?.error ??
                                    accounts.filter((a) => a.display_status === "error").length,
                                cls: "text-rose-700",
                            },
                        ].map((s) => (
                            <div
                                key={s.label}
                                className="rounded-xl border border-zinc-200 bg-white px-3 py-2.5 text-center shadow-xs"
                            >
                                <div className="text-xs text-zinc-500">{s.label}</div>
                                <div className={`mt-0.5 text-lg font-semibold ${s.cls}`}>
                                    {String(s.value)}
                                </div>
                            </div>
                        ))}
                    </div>

                    {/* Account cards */}
                    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                        {accounts.length === 0 && (
                            <div className="col-span-2 rounded-xl border border-zinc-200 bg-white p-8 text-center text-sm text-zinc-500">
                                上游 /admin/accounts 返回空账号列表
                            </div>
                        )}
                        {accounts.map((acc) => {
                            const badge =
                                DISPLAY_STATUS_BADGES[acc.display_status || "available"] || {
                                    label: acc.display_status || "未知",
                                    cls: "bg-zinc-100 text-zinc-700 border-zinc-300",
                                };
                            const pct =
                                typeof acc.weekly_used_pct === "number"
                                    ? Math.max(0, Math.min(100, acc.weekly_used_pct))
                                    : null;
                            const boundLine = proxyByAccount[acc.id];
                            const proxyBadge = boundLine
                                ? PROXY_HEALTH_BADGES[boundLine.health] || PROXY_HEALTH_BADGES.untested
                                : null;
                            const hasCooldown =
                                acc.video_cooldown_until !== null &&
                                acc.video_cooldown_until !== undefined &&
                                acc.video_cooldown_until !== "" &&
                                (acc.display_status === "cooldown" ||
                                    Boolean(acc.video_cooldown_reason));
                            return (
                                <div
                                    key={acc.id}
                                    className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs"
                                >
                                    <div className="flex items-start justify-between gap-2">
                                        <div className="flex items-start gap-2">
                                            <span className="mt-0.5 inline-flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
                                                <UserRound className="h-4 w-4" />
                                            </span>
                                            <div>
                                                <div className="text-sm font-semibold text-zinc-900">
                                                    {acc.label || acc.id}
                                                </div>
                                                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                                                    <span className="font-mono">{acc.id}</span>
                                                    {acc.status && (
                                                        <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-zinc-600">
                                                            status: {acc.status}
                                                        </span>
                                                    )}
                                                    {acc.ok !== undefined && (
                                                        <span
                                                            className={`rounded px-1.5 py-0.5 ${
                                                                acc.ok
                                                                    ? "bg-emerald-50 text-emerald-700"
                                                                    : "bg-rose-50 text-rose-700"
                                                            }`}
                                                        >
                                                            ok: {String(acc.ok)}
                                                        </span>
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                        <span
                                            className={`shrink-0 rounded-full border px-2.5 py-0.5 text-xs font-medium ${badge.cls}`}
                                        >
                                            {badge.label}
                                        </span>
                                    </div>

                                    {acc.note && (
                                        <p className="mt-2 rounded-lg bg-zinc-50 px-2.5 py-1.5 text-xs text-zinc-600">
                                            备注：{acc.note}
                                        </p>
                                    )}

                                    {/* Weekly quota snapshot */}
                                    <div className="mt-3 rounded-lg border border-zinc-100 bg-zinc-50/70 p-2.5">
                                        <div className="flex items-center justify-between text-xs">
                                            <span className="font-medium text-zinc-600">
                                                周额度快照
                                            </span>
                                            <span className="font-semibold text-zinc-900">
                                                {pct !== null ? `已用 ${pct}%` : "—"}
                                            </span>
                                        </div>
                                        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-zinc-200">
                                            {pct !== null && (
                                                <div
                                                    className={`h-full rounded-full ${quotaBarColor(pct)}`}
                                                    style={{ width: `${pct}%` }}
                                                />
                                            )}
                                        </div>
                                        <div className="mt-2 grid grid-cols-3 gap-2 text-[11px] text-zinc-600">
                                            <div>
                                                <div className="text-zinc-400">重置时间</div>
                                                <div className="mt-0.5 font-medium text-zinc-700">
                                                    {fmtDateTime(acc.weekly_reset)}
                                                </div>
                                            </div>
                                            <div>
                                                <div className="text-zinc-400">额外次数</div>
                                                <div className="mt-0.5 font-medium text-zinc-700">
                                                    {acc.extra_left ?? "—"}
                                                </div>
                                            </div>
                                            <div>
                                                <div className="text-zinc-400">账号到期</div>
                                                <div className="mt-0.5 font-medium text-zinc-700">
                                                    {fmtDateTime(acc.expires_at)}
                                                </div>
                                            </div>
                                        </div>
                                    </div>

                                    {/* Video cooldown & last used */}
                                    <div className="mt-3 grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                                        <div
                                            className={`rounded-lg border px-2.5 py-2 ${
                                                hasCooldown
                                                    ? "border-orange-200 bg-orange-50/70"
                                                    : "border-zinc-100 bg-white"
                                            }`}
                                        >
                                            <div className="flex items-center gap-1 font-medium text-zinc-600">
                                                <Clock className="h-3.5 w-3.5" />
                                                视频冷却
                                            </div>
                                            {hasCooldown ? (
                                                <>
                                                    <div className="mt-1 font-medium text-orange-800">
                                                        截止 {fmtDateTime(acc.video_cooldown_until)}
                                                    </div>
                                                    <div className="mt-0.5 text-[11px] text-orange-700">
                                                        原因：{acc.video_cooldown_reason || "—"}
                                                    </div>
                                                </>
                                            ) : (
                                                <div className="mt-1 text-zinc-400">无视频冷却</div>
                                            )}
                                        </div>
                                        <div className="rounded-lg border border-zinc-100 bg-white px-2.5 py-2">
                                            <div className="font-medium text-zinc-600">
                                                最近使用时间
                                            </div>
                                            <div className="mt-1 font-medium text-zinc-800">
                                                {fmtDateTime(acc.last_used)}
                                            </div>
                                            <div className="mt-0.5 text-[11px] text-zinc-400">
                                                {fmtRelative(acc.last_used)}
                                            </div>
                                        </div>
                                    </div>

                                    {(acc.busy || acc.current_task_id) && (
                                        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
                                            {acc.busy && (
                                                <span className="rounded bg-amber-50 px-1.5 py-0.5 text-amber-700">
                                                    执行中（忙碌）
                                                </span>
                                            )}
                                            {acc.current_task_id && (
                                                <span className="font-mono">
                                                    当前任务：{acc.current_task_id}
                                                </span>
                                            )}
                                        </div>
                                    )}

                                    {/* Bound proxy line (local proxy pool, keyed by channel + account id) */}
                                    <div className="mt-3 rounded-lg border border-zinc-100 bg-zinc-50/70 px-2.5 py-2 text-xs">
                                        <div className="flex items-center justify-between gap-2">
                                            <span className="flex items-center gap-1 font-medium text-zinc-600">
                                                <Link2 className="h-3.5 w-3.5" />
                                                代理线路（账号层固定出口）
                                            </span>
                                            {boundLine && proxyBadge ? (
                                                <span
                                                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${proxyBadge.cls}`}
                                                >
                                                    {proxyBadge.label}
                                                </span>
                                            ) : (
                                                <span className="text-[11px] text-zinc-400">未绑定线路</span>
                                            )}
                                        </div>
                                        {boundLine ? (
                                            <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px] text-zinc-600 sm:grid-cols-4">
                                                <div className="min-w-0">
                                                    <div className="text-zinc-400">线路</div>
                                                    <div className="truncate font-medium text-zinc-800">
                                                        {boundLine.name}
                                                    </div>
                                                    <div className="truncate font-mono text-[10px] text-zinc-400">
                                                        {boundLine.server}
                                                    </div>
                                                </div>
                                                <div className="min-w-0">
                                                    <div className="text-zinc-400">出口 IP</div>
                                                    <div className="truncate font-mono font-medium text-zinc-800">
                                                        {boundLine.exit_ip || "—"}
                                                    </div>
                                                </div>
                                                <div className="min-w-0">
                                                    <div className="text-zinc-400">国家 / 地区</div>
                                                    <div className="truncate font-medium text-zinc-800">
                                                        {[boundLine.country, boundLine.region]
                                                            .filter(Boolean)
                                                            .join(" · ") || "—"}
                                                    </div>
                                                </div>
                                                <div className="min-w-0">
                                                    <div className="text-zinc-400">延迟 / 最近测试</div>
                                                    <div className="truncate font-medium text-zinc-800">
                                                        {boundLine.latency_ms !== null
                                                            ? `${boundLine.latency_ms} ms`
                                                            : "—"}{" "}
                                                        · {fmtRelative(boundLine.last_test_at)}
                                                    </div>
                                                </div>
                                            </div>
                                        ) : (
                                            <div className="mt-1 text-[11px] leading-relaxed text-zinc-500">
                                                {acc.proxy_host ? (
                                                    <>
                                                        上游账号已配置代理：
                                                        <span className="font-mono">{acc.proxy_host}</span>
                                                        （未在工作台代理池登记）
                                                    </>
                                                ) : (
                                                    "该账号当前直连（未配置代理出口）；可在「代理池」页签绑定一条固定线路。"
                                                )}
                                            </div>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>

                    {/* Recent tasks */}
                    <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                        <div className="flex items-center justify-between">
                            <div>
                                <h3 className="text-sm font-semibold">最近任务与账号使用记录</h3>
                                <p className="mt-0.5 text-xs text-zinc-500">
                                    来自上游 <code>GET /admin/tasks</code>（最多展示最近 50 条，只读）
                                </p>
                            </div>
                            <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2.5 py-0.5 text-xs text-zinc-600">
                                共 {tasks.length} 条
                            </span>
                        </div>
                        <div className="mt-3 max-h-80 overflow-auto">
                            <table className="w-full text-left text-xs">
                                <thead className="sticky top-0 bg-white">
                                    <tr className="border-b border-zinc-200 text-zinc-500">
                                        <th className="py-1.5 pr-2">任务 ID</th>
                                        <th className="py-1.5 pr-2">类型 / 模型</th>
                                        <th className="py-1.5 pr-2">状态</th>
                                        <th className="py-1.5 pr-2">使用账号</th>
                                        <th className="py-1.5 pr-2">创建时间</th>
                                        <th className="py-1.5">耗时</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {tasks.length > 0 ? (
                                        tasks.map((t, idx) => (
                                            <tr key={`${t.id || t.task_id || idx}`} className="border-b border-zinc-100">
                                                <td className="py-1.5 pr-2 font-mono text-zinc-700">
                                                    {t.id || t.task_id || "—"}
                                                </td>
                                                <td className="py-1.5 pr-2 text-zinc-600">
                                                    {t.type || t.kind || "—"}
                                                    {t.model ? ` · ${t.model}` : ""}
                                                    {t.video_mode ? ` · ${t.video_mode}` : ""}
                                                </td>
                                                <td className="py-1.5 pr-2">
                                                    <span
                                                        className={`rounded px-1.5 py-0.5 font-mono ${
                                                            t.status === "completed"
                                                                ? "bg-emerald-50 text-emerald-700"
                                                                : t.status === "failed" || t.status === "error"
                                                                  ? "bg-rose-50 text-rose-700"
                                                                  : "bg-amber-50 text-amber-800"
                                                        }`}
                                                    >
                                                        {t.status || "—"}
                                                    </span>
                                                </td>
                                                <td className="py-1.5 pr-2 text-zinc-700">
                                                    {t.account_label || t.account_id || "—"}
                                                    {t.account_label && t.account_id && (
                                                        <span className="ml-1 font-mono text-[10px] text-zinc-400">
                                                            ({t.account_id})
                                                        </span>
                                                    )}
                                                </td>
                                                <td className="py-1.5 pr-2 text-zinc-500">
                                                    {fmtDateTime(t.created_at)}
                                                </td>
                                                <td className="py-1.5 text-zinc-500">
                                                    {t.duration_s !== undefined && t.duration_s !== null
                                                        ? `${t.duration_s}s`
                                                        : "—"}
                                                </td>
                                            </tr>
                                        ))
                                    ) : (
                                        <tr>
                                            <td colSpan={6} className="py-6 text-center text-zinc-400">
                                                暂无任务记录（或上游未提供 /admin/tasks）
                                            </td>
                                        </tr>
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>

                    {current.policy_note && (
                        <div className="flex items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-[11px] text-zinc-500">
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                            <span>{current.policy_note}</span>
                        </div>
                    )}
                </>
            )}

            {showImport && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
                    <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-zinc-200 bg-white p-5 shadow-xl">
                        <div className="flex items-start justify-between gap-3">
                            <div>
                                <h3 className="text-base font-semibold text-zinc-900">
                                    批量导入账号（写入 muse2api）
                                </h3>
                                <p className="mt-1 text-xs text-zinc-500">
                                    渠道{" "}
                                    <span className="font-medium text-zinc-700">
                                        {activeId} · {channels.find((c) => c.id === activeId)?.name || "—"}
                                    </span>
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowImport(false)}
                                className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
                                aria-label="关闭"
                            >
                                <X className="h-4 w-4" />
                            </button>
                        </div>

                        <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-[11px] leading-relaxed text-amber-900">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>
                                本导入动作会写入 muse2api（<code>POST /admin/accounts</code>），支持每行{" "}
                                <code>标签 | cookie串</code> 一次批量导入多个账号；导入后由网关账号池自动轮询、
                                额度耗尽切号。Cookie 文本只透传给本渠道 muse2api，
                                <b>不落库、不写日志、不回显</b>；响应只返回 added 数量、标签、essential_missing、warning
                                等非敏感摘要。
                            </span>
                        </div>

                        <div className="mt-4">
                            <label className="text-xs font-medium text-zinc-600">
                                批量文本（每行 <code>标签 | cookie串</code>，标签可省略；<code>#</code> 开头为注释）
                            </label>
                            <textarea
                                value={importText}
                                onChange={(e) => setImportText(e.target.value)}
                                rows={7}
                                spellCheck={false}
                                placeholder={"# 注释行，可留空行\n合成账号 A | sid=...; token=...\n合成账号 B | sid=...; token=..."}
                                className="mt-1 w-full rounded-lg border border-zinc-200 bg-zinc-50 p-2.5 font-mono text-xs text-zinc-800 outline-none focus:border-indigo-300 focus:bg-white"
                            />
                        </div>

                        <div className="mt-3 grid grid-cols-1 gap-3">
                            <div>
                                <label className="text-xs font-medium text-zinc-600">
                                    附带代理线路（可选，作为该批次 <code>proxy</code> 对象）
                                </label>
                                <select
                                    value={importProxyId}
                                    onChange={(e) => setImportProxyId(e.target.value)}
                                    className="mt-1 w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-xs text-zinc-800 outline-none focus:border-indigo-300"
                                >
                                    <option value="">不附带代理（使用 muse2api 默认）</option>
                                    {proxyLines.map((line) => (
                                        <option
                                            key={line.id}
                                            value={line.id}
                                            disabled={Boolean(line.bound_account_id)}
                                        >
                                            {line.name} · {line.server} ·{" "}
                                            {line.health === "ok" ? "健康" : line.health === "failed" ? "不可用" : "未测试"}
                                            {line.bound_account_id
                                                ? ` · 已绑定 ${line.bound_account_label || line.bound_account_id}`
                                                : ""}
                                        </option>
                                    ))}
                                </select>
                                {proxyLines.length === 0 && (
                                    <p className="mt-1 text-[11px] text-zinc-400">
                                        代理池暂无线路，可留空或在下方粘贴一条新线路。
                                    </p>
                                )}
                            </div>
                            {!importProxyId && (
                                <div>
                                    <label className="text-xs font-medium text-zinc-600">
                                        或粘贴一条新线路（可选，先按代理池规则校验并入库）
                                    </label>
                                    <input
                                        type="text"
                                        value={importProxyText}
                                        onChange={(e) => setImportProxyText(e.target.value)}
                                        spellCheck={false}
                                        placeholder="http://user:pass@host:port # 备注 或 socks5://host:port"
                                        className="mt-1 w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 font-mono text-xs text-zinc-800 outline-none focus:border-indigo-300 focus:bg-white"
                                    />
                                    <label className="mt-1.5 inline-flex items-center gap-1.5 text-[11px] text-zinc-600">
                                        <input
                                            type="checkbox"
                                            checked={importAllowLocal}
                                            onChange={(e) => setImportAllowLocal(e.target.checked)}
                                            className="h-3.5 w-3.5 rounded border-zinc-300"
                                        />
                                        允许本地回环入口（127.0.0.1 等，仅用于本机 xray/sing-box 转出的本地端口）
                                    </label>
                                    <p className="mt-1 text-[11px] leading-relaxed text-zinc-400">
                                        新线路会先入库代理池并标记「未测试」，需先在「代理池」页签测试连通性，通过后再导入账号。
                                    </p>
                                </div>
                            )}
                        </div>

                        {importError && (
                            <div className="mt-3 flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>{importError}</span>
                            </div>
                        )}

                        {importResult && (
                            <div className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2.5 text-xs text-emerald-900">
                                <div className="flex items-center gap-1.5 font-semibold">
                                    <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                                    已导入 {importResult.added} 个账号
                                    <span className="font-normal text-emerald-700">
                                        （提交 {importResult.submitted_lines} 行
                                        {importResult.comment_lines ? `，注释 ${importResult.comment_lines} 行` : ""}
                                        ，上游 HTTP {importResult.upstream_http_status}）
                                    </span>
                                </div>
                                {importResult.labels.length > 0 && (
                                    <div className="mt-1.5 flex flex-wrap gap-1">
                                        {importResult.labels.map((label, i) => (
                                            <span
                                                key={`${label}-${i}`}
                                                className="rounded-full border border-emerald-200 bg-white px-2 py-0.5 text-[11px] text-emerald-800"
                                            >
                                                {label}
                                            </span>
                                        ))}
                                    </div>
                                )}
                                {importResult.proxy && (
                                    <div className="mt-1.5 text-[11px] text-emerald-800">
                                        附带代理：{importResult.proxy.name || importResult.proxy.server}（
                                        <span className="font-mono">{importResult.proxy.server}</span>）
                                    </div>
                                )}
                                {Array.isArray(importResult.essential_missing) &&
                                    importResult.essential_missing.length > 0 && (
                                        <div className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900">
                                            essential_missing：
                                            {importResult.essential_missing.join("；")}
                                        </div>
                                    )}
                                {typeof importResult.essential_missing === "string" &&
                                    importResult.essential_missing && (
                                        <div className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900">
                                            essential_missing：{importResult.essential_missing}
                                        </div>
                                    )}
                                {importResult.warning && (
                                    <div className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900">
                                        warning：{importResult.warning}
                                    </div>
                                )}
                                {importResult.note && (
                                    <div className="mt-1.5 text-[11px] text-emerald-700">
                                        {importResult.note}
                                    </div>
                                )}
                            </div>
                        )}

                        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
                            <button
                                type="button"
                                onClick={() => {
                                    setShowImport(false);
                                    setImportResult(null);
                                    setImportError("");
                                }}
                                className="rounded-lg border border-zinc-200 bg-white px-3.5 py-1.5 text-sm font-medium text-zinc-600 hover:bg-zinc-50"
                            >
                                {importResult ? "完成并关闭" : "取消"}
                            </button>
                            <button
                                type="button"
                                onClick={() => void handleAccountImport()}
                                disabled={importing || !importText.trim()}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-zinc-800 disabled:opacity-50"
                            >
                                <Upload className="h-4 w-4" />
                                {importing ? "导入中…" : "导入账号（写入 muse2api）"}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {showCredLogin && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
                    <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-zinc-200 bg-white p-5 shadow-xl">
                        <div className="flex items-start justify-between gap-3">
                            <div>
                                <h3 className="text-base font-semibold text-zinc-900">
                                    邮箱验证码批量登录（写入 muse2api）
                                </h3>
                                <p className="mt-1 text-xs text-zinc-500">
                                    渠道 <span className="font-medium text-zinc-700">{activeId}</span>
                                    {" · "}由网关自动打开 muse.ai 登录、收验证码并把 Cookie 回写账号池
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowCredLogin(false)}
                                className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
                                aria-label="关闭"
                            >
                                <X className="h-4 w-4" />
                            </button>
                        </div>

                        <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-[11px] leading-relaxed text-amber-900">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>
                                登录页需能访问 <code>muse.ai</code>；邮箱、密码、验证码仅透传给上游内存任务，
                                <b>不落库、不写日志、不回显</b>。登录成功后 Cookie 自动写入账号池参与轮询。
                                若上游页面改版导致定位不到输入框，可在网关 <code>.env</code> 配置
                                <code> MUSE2API_LOGIN_*_SELECTOR</code> 校准。邮箱后可用 <code>----</code> 附收件链接
                                （发号平台给的验证码收取地址，URL 支持 <code>{"{email}"}</code> 占位），网关会自动轮询取码并填入；
                                也可在 <code>.env</code> 设 <code>MUSE2API_INBOX_URL_TEMPLATE</code> 作为全局模板。
                                若用发号平台的「取件站点」收码，直接写 <code>邮箱----取件站密码</code>（如{" "}
                                <code>user@412559.xyz----密码</code>），网关会登录取件站、只认本次登录后的新邮件并自动取码；
                                站点地址可用 <code>MUSE2API_INBOX_MAIL_API</code> 配置。
                            </span>
                        </div>

                        <div className="mt-4 flex gap-2">
                            {(["email_code", "password_totp"] as const).map((m) => (
                                <button
                                    key={m}
                                    type="button"
                                    onClick={() => setCredMode(m)}
                                    className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                                        credMode === m
                                            ? "bg-emerald-600 text-white"
                                            : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200"
                                    }`}
                                >
                                    {m === "email_code" ? "邮箱 + 验证码" : "邮箱 + 密码 + 2FA"}
                                </button>
                            ))}
                        </div>

                        <div className="mt-3">
                            <label className="text-xs font-medium text-zinc-600">
                                {credMode === "email_code"
                                    ? "邮箱列表（每行：邮箱 或 邮箱----取件站密码 或 邮箱----收件链接；# 注释，每批 ≤50）"
                                    : "账号列表（每行：邮箱----密码----2FA链接）"}
                            </label>
                            <textarea
                                value={credRaw}
                                onChange={(e) => setCredRaw(e.target.value)}
                                rows={6}
                                spellCheck={false}
                                placeholder={
                                    credMode === "email_code"
                                        ? "# 每行一个邮箱；附取件站密码或收件链接可自动取码\nuser1@example.com\nuser2@412559.xyz----取件站密码\nuser3@example.com----https://xxx/inbox?email={email}"
                                        : "user@example.com----密码----https://2fa.live/tok/..."
                                }
                                className="mt-1 w-full rounded-lg border border-zinc-200 bg-zinc-50 p-2.5 font-mono text-xs text-zinc-800 outline-none focus:border-emerald-300 focus:bg-white"
                            />
                        </div>

                        <div className="mt-3 flex justify-end">
                            <button
                                type="button"
                                onClick={() => void handleCredStart()}
                                disabled={credStarting || !credRaw.trim()}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                            >
                                <Upload className="h-4 w-4" />
                                {credStarting ? "提交中…" : "发起批量登录"}
                            </button>
                        </div>

                        {credError && (
                            <div className="mt-3 flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>{credError}</span>
                            </div>
                        )}

                        {credJob && (credJob.items as Array<Record<string, unknown>> | undefined) && (
                            <div className="mt-4 rounded-xl border border-zinc-200 bg-zinc-50/70 p-3">
                                <div className="flex items-center justify-between text-xs font-semibold text-zinc-800">
                                    <span>登录任务 {String(credJob.id || "")}</span>
                                    <span className="font-normal text-zinc-500">
                                        状态：{String(credJob.status || "")} · {String(credJob.total || 0)} 个账号
                                    </span>
                                </div>
                                <div className="mt-2 space-y-2">
                                    {(credJob.items as Array<Record<string, unknown>>).map((it) => {
                                        const idx = Number(it.index);
                                        const state = String(it.state || "");
                                        return (
                                            <div
                                                key={idx}
                                                className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-xs"
                                            >
                                                <span className="font-medium text-zinc-800">{String(it.email || "")}</span>
                                                <span
                                                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                                        state === "ok"
                                                            ? "bg-emerald-100 text-emerald-700"
                                                            : state === "failed"
                                                            ? "bg-rose-100 text-rose-700"
                                                            : state === "awaiting_code"
                                                            ? "bg-amber-100 text-amber-800"
                                                            : "bg-zinc-100 text-zinc-600"
                                                    }`}
                                                >
                                                    {state}
                                                </span>
                                                {String(it.error || "") && (
                                                    <span className="text-[11px] text-rose-600">{String(it.error)}</span>
                                                )}
                                                {state === "awaiting_code" && (
                                                    <div className="ml-auto flex items-center gap-1.5">
                                                        <input
                                                            type="text"
                                                            inputMode="numeric"
                                                            value={credCodes[idx] || ""}
                                                            onChange={(e) =>
                                                                setCredCodes((prev) => ({ ...prev, [idx]: e.target.value }))
                                                            }
                                                            placeholder="6 位验证码"
                                                            className="w-28 rounded-md border border-zinc-200 px-2 py-1 font-mono text-xs outline-none focus:border-emerald-300"
                                                        />
                                                        <button
                                                            type="button"
                                                            onClick={() => void handleCredCode(idx)}
                                                            disabled={credSubmitting === idx}
                                                            className="rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                                                        >
                                                            {credSubmitting === idx ? "提交中" : "提交"}
                                                        </button>
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
