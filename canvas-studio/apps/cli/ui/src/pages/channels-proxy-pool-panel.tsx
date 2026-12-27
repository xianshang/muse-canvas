import { useCallback, useEffect, useMemo, useState } from "react";
import {
    Activity,
    AlertTriangle,
    CheckCircle2,
    Globe2,
    Link2,
    Loader2,
    Lock,
    MapPin,
    Network,
    Play,
    RefreshCw,
    Server,
    ShieldCheck,
    Timer,
    Trash2,
    Unlink,
    Upload,
} from "lucide-react";

interface PoolChannel {
    id: string;
    name: string;
    branch: string;
}

interface ProxyLine {
    id: string;
    name: string;
    protocol: string;
    host: string;
    port: number;
    server: string;
    username: string;
    has_password: boolean;
    allow_local: boolean;
    health: "untested" | "ok" | "failed" | string;
    exit_ip: string;
    country: string;
    region: string;
    latency_ms: number | null;
    last_test_at: number | null;
    last_error: string;
    bound_account_id: string;
    bound_account_label: string;
    bound_channel_id: string;
    bound_channel_name: string;
    created_at: number;
    updated_at: number;
}

interface ProxySummary {
    total: number;
    ok: number;
    failed: number;
    untested: number;
    bound: number;
    local_entries: number;
}

interface ProxyPoolResponse {
    ok: boolean;
    proxies: ProxyLine[];
    summary: ProxySummary;
    policy_note?: string;
    import_hint?: string;
    echo_endpoint_host?: string;
    echo_endpoint_custom?: boolean;
    fetched_at?: number;
}

interface ImportResult {
    ok: boolean;
    added: ProxyLine[];
    added_count: number;
    skipped: { line: number; raw: string; reason: string }[];
    skipped_count: number;
    errors: { line: number; raw: string; code: string; message: string }[];
    error_count: number;
}

interface ChannelAccount {
    id: string;
    label?: string;
    display_status?: string;
    busy?: boolean;
    ok?: boolean;
    proxy_host?: string;
}

interface AccountPoolResponse {
    ok: boolean;
    status: string;
    accounts: ChannelAccount[];
    error?: string;
}

const HEALTH_BADGES: Record<string, { label: string; cls: string }> = {
    ok: { label: "健康", cls: "border-emerald-200 bg-emerald-50 text-emerald-700" },
    failed: { label: "失败", cls: "border-rose-200 bg-rose-50 text-rose-700" },
    untested: { label: "未测试", cls: "border-zinc-200 bg-zinc-50 text-zinc-600" },
};

const PROTOCOL_BADGES: Record<string, string> = {
    http: "border-sky-200 bg-sky-50 text-sky-700",
    socks5: "border-violet-200 bg-violet-50 text-violet-700",
    socks5h: "border-fuchsia-200 bg-fuchsia-50 text-fuchsia-700",
};

function fmtDateTime(sec: number | null | undefined): string {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return "—";
    const ms = sec > 1e12 ? sec : sec * 1000;
    return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await fetch(url, init);
    let data: unknown = null;
    try {
        data = await res.json();
    } catch {
        data = null;
    }
    if (!res.ok) {
        const errObj = (data as { error?: { category?: string; message?: string } } | null)?.error;
        const err = new Error(errObj?.message || `HTTP ${res.status}`) as Error & {
            category?: string;
            status?: number;
        };
        err.category = errObj?.category;
        err.status = res.status;
        throw err;
    }
    return data as T;
}

function postJson<T>(url: string, body: unknown): Promise<T> {
    return apiJson<T>(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
}

const IMPORT_PLACEHOLDER = [
    "http://user:pass@1.2.3.4:8080",
    "socks5://user:pass@proxy.example.com:1080",
    "socks5h://proxy.example.com:1081",
    "user:pass@host.example.net:3128",
    "host.example.net:3128:user:pass",
    "203.0.113.9:8080",
].join("\n");

const CHANNEL_PREF_KEY = "muse-canvas:preferred-channel-id";

/** 与账号池保持同一渠道偏好：默认真实网关 G，用户手动选择后记住。 */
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

export default function ProxyPoolPanel({ channels }: { channels: PoolChannel[] }) {
    const [pool, setPool] = useState<ProxyPoolResponse | null>(null);
    const [loading, setLoading] = useState(false);
    const [errText, setErrText] = useState("");

    const [importText, setImportText] = useState("");
    const [allowLocal, setAllowLocal] = useState(false);
    const [importing, setImporting] = useState(false);
    const [importResult, setImportResult] = useState<ImportResult | null>(null);

    const [testingId, setTestingId] = useState<string>("");
    const [batchTesting, setBatchTesting] = useState(false);
    const [busyKey, setBusyKey] = useState<string>("");
    const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

    const [channelId, setChannelId] = useState<string>(() => preferredChannelId(channels));
    const [accounts, setAccounts] = useState<ChannelAccount[]>([]);
    const [accountsStatus, setAccountsStatus] = useState<string>("");
    const [accountsErr, setAccountsErr] = useState("");
    const [accountsLoading, setAccountsLoading] = useState(false);
    const [bindSel, setBindSel] = useState<Record<string, string>>({});

    const activeChannelId = channelId || preferredChannelId(channels);

    useEffect(() => {
        if (!channelId && channels.length > 0) {
            setChannelId(preferredChannelId(channels));
        }
    }, [channels, channelId]);

    const loadPool = useCallback(async () => {
        setLoading(true);
        setErrText("");
        try {
            const data = await apiJson<ProxyPoolResponse>("/api/muse-py/ext/channels/proxy-pool");
            setPool(data);
        } catch (err) {
            setErrText(err instanceof Error ? err.message : String(err));
        } finally {
            setLoading(false);
        }
    }, []);

    const loadAccounts = useCallback(async (cid: string) => {
        if (!cid) return;
        setAccountsLoading(true);
        setAccountsErr("");
        try {
            const data = await apiJson<AccountPoolResponse>(
                `/api/muse-py/ext/channels/${encodeURIComponent(cid)}/account-pool?tasks=0`,
            );
            setAccounts(data.accounts || []);
            setAccountsStatus(data.status || "");
            if (data.status !== "ok") {
                setAccountsErr(data.error || `账号池状态：${data.status}`);
            }
        } catch (err) {
            setAccounts([]);
            setAccountsStatus("error");
            setAccountsErr(err instanceof Error ? err.message : String(err));
        } finally {
            setAccountsLoading(false);
        }
    }, []);

    useEffect(() => {
        void loadPool();
    }, [loadPool]);

    useEffect(() => {
        if (activeChannelId) {
            void loadAccounts(activeChannelId);
        }
    }, [activeChannelId, loadAccounts]);

    const proxies = pool?.proxies || [];
    const summary = pool?.summary;
    const channelName = useMemo(
        () => channels.find((c) => c.id === activeChannelId)?.name || activeChannelId,
        [channels, activeChannelId],
    );
    const boundForChannel = useMemo(() => {
        const map: Record<string, ProxyLine> = {};
        for (const p of proxies) {
            if (p.bound_account_id && p.bound_channel_id === activeChannelId) {
                map[p.bound_account_id] = p;
            }
        }
        return map;
    }, [proxies, activeChannelId]);

    const handleImport = async () => {
        if (!importText.trim()) {
            setNotice({ kind: "error", text: "请先粘贴至少一行代理线路" });
            return;
        }
        setImporting(true);
        setNotice(null);
        try {
            const data = await postJson<ImportResult>("/api/muse-py/ext/channels/proxy-pool/import", {
                text: importText,
                allowLocal,
            });
            setImportResult(data);
            if (data.added_count > 0) {
                setImportText("");
            }
            setNotice({
                kind: "ok",
                text: `导入完成：新增 ${data.added_count} 条，跳过 ${data.skipped_count} 条，错误 ${data.error_count} 条`,
            });
            await loadPool();
        } catch (err) {
            setNotice({ kind: "error", text: `导入失败：${err instanceof Error ? err.message : String(err)}` });
        } finally {
            setImporting(false);
        }
    };

    const handleTest = async (id: string) => {
        setTestingId(id);
        setNotice(null);
        try {
            const data = await postJson<{
                ok: boolean;
                proxy: ProxyLine;
                result: { ok: boolean; exit_ip: string; country: string; region: string; latency_ms: number | null; error: string };
            }>("/api/muse-py/ext/channels/proxy-pool/test", { id, timeoutMs: 8000 });
            if (data.ok) {
                setNotice({
                    kind: "ok",
                    text: `连通性通过：出口 ${data.result.exit_ip}${data.result.country ? `（${data.result.country}）` : ""}，延迟 ${data.result.latency_ms ?? "—"} ms`,
                });
            } else {
                setNotice({ kind: "error", text: `连通性测试失败：${data.result.error || "未知错误"}` });
            }
            await loadPool();
        } catch (err) {
            setNotice({ kind: "error", text: `测试失败：${err instanceof Error ? err.message : String(err)}` });
        } finally {
            setTestingId("");
        }
    };

    const handleTestAll = async () => {
        setBatchTesting(true);
        setNotice(null);
        try {
            const data = await postJson<{
                ok: boolean;
                tested: number;
                ok_count: number;
                failed_count: number;
            }>("/api/muse-py/ext/channels/proxy-pool/test-batch", { timeoutMs: 8000 });
            setNotice({
                kind: data.failed_count > 0 ? "error" : "ok",
                text: `并发测试完成：共 ${data.tested} 条，通过 ${data.ok_count} 条，失败 ${data.failed_count} 条`,
            });
            await loadPool();
        } catch (err) {
            setNotice({ kind: "error", text: `批量测试失败：${err instanceof Error ? err.message : String(err)}` });
        } finally {
            setBatchTesting(false);
        }
    };

    const handleBind = async (line: ProxyLine) => {
        const accountId = bindSel[line.id];
        if (!activeChannelId) {
            setNotice({ kind: "error", text: "请先选择要绑定的 muse2api 渠道" });
            return;
        }
        if (!accountId) {
            setNotice({ kind: "error", text: "请先在下拉框选择要绑定的账号" });
            return;
        }
        const acc = accounts.find((a) => a.id === accountId);
        setBusyKey(`bind:${line.id}`);
        setNotice(null);
        try {
            const data = await postJson<{
                ok: boolean;
                proxy: ProxyLine;
                account: { id: string; label: string };
                replaced: string[];
            }>("/api/muse-py/ext/channels/proxy-pool/bind", {
                channelId: activeChannelId,
                proxyId: line.id,
                accountId,
                accountLabel: acc?.label || accountId,
            });
            setNotice({
                kind: "ok",
                text: `已把线路「${line.name}」固定绑定到账号 ${data.account.label}（${data.account.id}）${
                    data.replaced.length ? `，并替换了该账号原线路：${data.replaced.join("、")}` : ""
                }`,
            });
            await Promise.all([loadPool(), loadAccounts(activeChannelId)]);
        } catch (err) {
            setNotice({ kind: "error", text: `绑定失败：${err instanceof Error ? err.message : String(err)}` });
        } finally {
            setBusyKey("");
        }
    };

    const handleUnbind = async (line: ProxyLine) => {
        const cid = line.bound_channel_id || activeChannelId;
        if (!cid) return;
        setBusyKey(`unbind:${line.id}`);
        setNotice(null);
        try {
            await postJson<{ ok: boolean }>("/api/muse-py/ext/channels/proxy-pool/unbind", {
                channelId: cid,
                proxyId: line.id,
            });
            setNotice({ kind: "ok", text: `已解绑线路「${line.name}」，并调用 muse2api 移除该账号代理（proxy: null）` });
            await Promise.all([loadPool(), loadAccounts(activeChannelId)]);
        } catch (err) {
            setNotice({ kind: "error", text: `解绑失败：${err instanceof Error ? err.message : String(err)}` });
        } finally {
            setBusyKey("");
        }
    };

    const handleDelete = async (line: ProxyLine) => {
        setBusyKey(`delete:${line.id}`);
        setNotice(null);
        try {
            await postJson<{ ok: boolean }>("/api/muse-py/ext/channels/proxy-pool/delete", { id: line.id });
            setNotice({ kind: "ok", text: `已删除线路「${line.name}」` });
            await loadPool();
        } catch (err) {
            setNotice({ kind: "error", text: `删除失败：${err instanceof Error ? err.message : String(err)}` });
        } finally {
            setBusyKey("");
        }
    };

    return (
        <div className="space-y-4">
            {/* Header */}
            <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-xs text-indigo-900">
                <div className="flex max-w-3xl items-start gap-2">
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" />
                    <div>
                        <div className="font-semibold">代理线路池（muse2api 账号层出口 · 固定绑定）</div>
                        <p className="mt-0.5 leading-relaxed text-indigo-800">
                            {pool?.policy_note ||
                                "一条代理线路固定绑定一个 muse2api 账号（按账号固定出口，不按请求轮换）；同一条线路再绑定其他账号会被拒绝，请先解绑。"}
                        </p>
                        <p className="mt-1 leading-relaxed text-indigo-700/90">
                            绑定通过 muse2api <code>PATCH /admin/accounts/&#123;aid&#125;</code> 写入该账号代理，解绑发送{" "}
                            <code>proxy: null</code>；鉴权只用渠道的 <code>api_key_env</code> 环境变量。密码本地加密保存，接口与页面永不回显明文。
                        </p>
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={() => {
                            void loadPool();
                            if (activeChannelId) void loadAccounts(activeChannelId);
                        }}
                        disabled={loading}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-sm font-medium text-zinc-700 shadow-xs hover:bg-zinc-50 disabled:opacity-50"
                    >
                        <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
                        刷新
                    </button>
                    <button
                        type="button"
                        onClick={() => void handleTestAll()}
                        disabled={batchTesting || proxies.length === 0}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50"
                    >
                        {batchTesting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Activity className="h-4 w-4" />}
                        并发测试全部
                    </button>
                </div>
            </div>

            {errText && (
                <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>读取代理池失败：{errText}</span>
                </div>
            )}

            {notice && (
                <div
                    className={`flex items-start gap-2 rounded-xl border px-4 py-3 text-sm ${
                        notice.kind === "ok"
                            ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                            : "border-rose-200 bg-rose-50 text-rose-700"
                    }`}
                >
                    {notice.kind === "ok" ? (
                        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                    ) : (
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    )}
                    <span className="break-all">{notice.text}</span>
                </div>
            )}

            {/* Summary */}
            {summary && (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                    {[
                        { label: "线路总数", value: summary.total, cls: "text-zinc-900" },
                        { label: "健康", value: summary.ok, cls: "text-emerald-700" },
                        { label: "失败", value: summary.failed, cls: "text-rose-700" },
                        { label: "未测试", value: summary.untested, cls: "text-zinc-600" },
                        { label: "已绑定账号", value: summary.bound, cls: "text-indigo-700" },
                        { label: "本地入口", value: summary.local_entries, cls: "text-amber-700" },
                    ].map((s) => (
                        <div key={s.label} className="rounded-xl border border-zinc-200 bg-white px-3 py-2.5 shadow-xs">
                            <div className="text-[11px] text-zinc-500">{s.label}</div>
                            <div className={`mt-0.5 text-xl font-semibold ${s.cls}`}>{s.value}</div>
                        </div>
                    ))}
                </div>
            )}

            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
                {/* Import card */}
                <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                    <div className="flex items-center gap-2 text-sm font-semibold">
                        <Upload className="h-4 w-4 text-indigo-600" />
                        批量导入线路
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-zinc-500">
                        每行一条，自动识别 <code>scheme://user:pass@host:port</code>、<code>user:pass@host:port</code>、
                        <code>host:port:user:pass</code>、<code>host:port</code>；支持 <code>http://</code>、
                        <code>socks5://</code>、<code>socks5h://</code>，行尾可加 <code># 备注名</code>。
                    </p>
                    <textarea
                        value={importText}
                        onChange={(e) => setImportText(e.target.value)}
                        rows={7}
                        spellCheck={false}
                        placeholder={IMPORT_PLACEHOLDER}
                        className="mt-3 w-full rounded-lg border border-zinc-200 bg-zinc-50/50 p-3 font-mono text-xs leading-relaxed text-zinc-800 outline-none focus:border-indigo-300 focus:bg-white"
                    />
                    <label className="mt-2 flex items-start gap-2 text-xs text-zinc-600">
                        <input
                            type="checkbox"
                            checked={allowLocal}
                            onChange={(e) => setAllowLocal(e.target.checked)}
                            className="mt-0.5 h-3.5 w-3.5 rounded border-zinc-300"
                        />
                        <span>
                            允许本地回环入口（<code>127.0.0.1</code> / <code>localhost</code>）：仅用于本机 xray/sing-box
                            转出的本地 SOCKS5/HTTP 端口，导入后会标注「本地入口」；私网段、云元数据地址（如{" "}
                            <code>169.254.169.254</code>）始终拒绝。
                        </span>
                    </label>
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                        <p className="max-w-md text-[11px] leading-relaxed text-amber-700">
                            {pool?.import_hint ||
                                "VLESS/Trojan/Hysteria2/Shadowsocks 及订阅链接不会被直接解析：请先在本机用 xray/sing-box 转为本地 SOCKS5 或 HTTP 端口再导入。"}
                        </p>
                        <button
                            type="button"
                            onClick={() => void handleImport()}
                            disabled={importing}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3.5 py-1.5 text-sm font-medium text-white shadow-xs hover:bg-zinc-800 disabled:opacity-50"
                        >
                            {importing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                            导入线路
                        </button>
                    </div>
                    {importResult && (importResult.error_count > 0 || importResult.skipped_count > 0) && (
                        <div className="mt-3 space-y-1.5 rounded-lg border border-zinc-200 bg-zinc-50 p-2.5 text-[11px]">
                            {importResult.errors.slice(0, 8).map((e, i) => (
                                <div key={`e-${i}`} className="text-rose-700">
                                    第 {e.line} 行被跳过（{e.code}）：{e.message}
                                </div>
                            ))}
                            {importResult.skipped.slice(0, 5).map((s, i) => (
                                <div key={`s-${i}`} className="text-zinc-500">
                                    第 {s.line} 行：{s.reason}
                                </div>
                            ))}
                            {importResult.error_count + importResult.skipped_count > 13 && (
                                <div className="text-zinc-400">…其余条目已省略</div>
                            )}
                        </div>
                    )}
                </div>

                {/* Channel & accounts card */}
                <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                    <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2 text-sm font-semibold">
                            <Network className="h-4 w-4 text-indigo-600" />
                            绑定目标渠道与账号
                        </div>
                        {pool?.echo_endpoint_host && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10px] text-zinc-500">
                                <Globe2 className="h-3 w-3" />
                                出口检测：{pool.echo_endpoint_host}
                                {pool.echo_endpoint_custom ? "（自定义）" : ""}
                            </span>
                        )}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <span className="text-xs text-zinc-500">渠道：</span>
                        {channels.map((ch) => (
                            <button
                                key={ch.id}
                                type="button"
                                onClick={() => { setChannelId(ch.id); rememberChannel(ch.id); }}
                                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                                    ch.id === activeChannelId
                                        ? "border-indigo-300 bg-indigo-50 text-indigo-700"
                                        : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50"
                                }`}
                            >
                                <span className="inline-flex h-4 w-4 items-center justify-center rounded bg-zinc-900 text-[9px] font-bold text-white">
                                    {ch.id}
                                </span>
                                {ch.name}
                            </button>
                        ))}
                        {channels.length === 0 && <span className="text-xs text-zinc-400">暂无已登记渠道</span>}
                        {activeChannelId && (
                            <button
                                type="button"
                                onClick={() => void loadAccounts(activeChannelId)}
                                disabled={accountsLoading}
                                className="ml-auto inline-flex items-center gap-1 rounded-md border border-zinc-200 px-2 py-1 text-[11px] text-zinc-600 hover:bg-zinc-50 disabled:opacity-50"
                            >
                                <RefreshCw className={`h-3 w-3 ${accountsLoading ? "animate-spin" : ""}`} />
                                刷新账号
                            </button>
                        )}
                    </div>
                    <p className="mt-2 text-[11px] leading-relaxed text-zinc-500">
                        账号来自所选渠道的只读账号池（<code>GET /admin/accounts</code>，已剥离 cookie 等敏感字段）。
                        一条线路固定绑一个号，不做按请求轮换；账号已有其他线路时，新绑定会替换旧线路。
                    </p>
                    {accountsErr && accountsStatus !== "ok" && (
                        <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-800">
                            账号池不可用（{accountsStatus}）：{accountsErr}
                        </div>
                    )}
                    <div className="mt-2 max-h-44 space-y-1.5 overflow-auto">
                        {accounts.map((acc) => {
                            const bound = boundForChannel[acc.id];
                            return (
                                <div
                                    key={acc.id}
                                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-100 bg-zinc-50/60 px-2.5 py-1.5 text-xs"
                                >
                                    <div className="flex items-center gap-1.5">
                                        <span className="font-medium text-zinc-800">{acc.label || acc.id}</span>
                                        <span className="font-mono text-[10px] text-zinc-400">{acc.id}</span>
                                        {acc.busy && (
                                            <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-700">
                                                忙碌
                                            </span>
                                        )}
                                    </div>
                                    <div className="text-[11px]">
                                        {bound ? (
                                            <span className="inline-flex items-center gap-1 text-indigo-700">
                                                <Link2 className="h-3 w-3" />
                                                {bound.name}
                                                {bound.exit_ip && (
                                                    <span className="font-mono text-zinc-500">
                                                        · {bound.exit_ip}
                                                        {bound.country ? ` ${bound.country}` : ""}
                                                    </span>
                                                )}
                                            </span>
                                        ) : (
                                            <span className="text-zinc-400">
                                                未绑定线路
                                                {acc.proxy_host ? `（上游代理主机：${acc.proxy_host}）` : ""}
                                            </span>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                        {accounts.length === 0 && !accountsLoading && (
                            <div className="rounded-lg border border-dashed border-zinc-200 px-3 py-4 text-center text-[11px] text-zinc-400">
                                {activeChannelId ? "暂无账号（上游不可达或该渠道未启用账号池）" : "请先选择渠道"}
                            </div>
                        )}
                    </div>
                </div>
            </div>

            {/* Lines */}
            <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                        <h3 className="text-sm font-semibold">线路列表</h3>
                        <p className="mt-0.5 text-xs text-zinc-500">
                            先测试连通性（真实经代理请求出口 IP 查询接口），健康后才可绑定账号；延迟为实测总耗时。
                        </p>
                    </div>
                    <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2.5 py-0.5 text-xs text-zinc-600">
                        共 {proxies.length} 条 · 当前渠道 {channelName || "—"}
                    </span>
                </div>

                {proxies.length === 0 && !loading && (
                    <div className="mt-4 rounded-xl border border-dashed border-zinc-200 p-8 text-center text-sm text-zinc-400">
                        还没有代理线路。在上方粘贴多行代理地址并点击「导入线路」。
                    </div>
                )}

                <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2 2xl:grid-cols-3">
                    {proxies.map((line) => {
                        const hb = HEALTH_BADGES[line.health] || HEALTH_BADGES.untested;
                        const isBound = Boolean(line.bound_account_id);
                        const testBusy = testingId === line.id;
                        const bindBusy = busyKey === `bind:${line.id}`;
                        const unbindBusy = busyKey === `unbind:${line.id}`;
                        const deleteBusy = busyKey === `delete:${line.id}`;
                        const canBind = line.health === "ok" && !isBound && activeChannelId;
                        return (
                            <div
                                key={line.id}
                                className={`rounded-xl border p-3.5 shadow-xs ${
                                    isBound ? "border-indigo-200 bg-indigo-50/30" : "border-zinc-200 bg-white"
                                }`}
                            >
                                <div className="flex items-start justify-between gap-2">
                                    <div className="min-w-0">
                                        <div className="flex flex-wrap items-center gap-1.5">
                                            <span className="truncate text-sm font-semibold text-zinc-900">
                                                {line.name}
                                            </span>
                                            <span
                                                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                                                    PROTOCOL_BADGES[line.protocol] ||
                                                    "border-zinc-200 bg-zinc-50 text-zinc-600"
                                                }`}
                                            >
                                                {line.protocol.toUpperCase()}
                                            </span>
                                            {line.allow_local && (
                                                <span className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-700">
                                                    本地入口
                                                </span>
                                            )}
                                        </div>
                                        <div className="mt-1 flex items-center gap-1 font-mono text-[11px] text-zinc-500">
                                            <Server className="h-3 w-3 shrink-0" />
                                            <span className="truncate">{line.server}</span>
                                        </div>
                                    </div>
                                    <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium ${hb.cls}`}>
                                        {hb.label}
                                    </span>
                                </div>

                                <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-zinc-600">
                                    <div className="flex items-center gap-1 truncate">
                                        <Lock className="h-3 w-3 shrink-0 text-zinc-400" />
                                        {line.username ? (
                                            <span className="truncate">
                                                用户 <span className="font-mono">{line.username}</span>
                                                {line.has_password ? " · 密码已加密保存" : " · 无密码"}
                                            </span>
                                        ) : (
                                            <span className="text-zinc-400">无认证</span>
                                        )}
                                    </div>
                                    <div className="flex items-center gap-1">
                                        <Timer className="h-3 w-3 shrink-0 text-zinc-400" />
                                        {line.latency_ms !== null ? (
                                            <span className="font-medium text-zinc-700">{line.latency_ms} ms</span>
                                        ) : (
                                            <span className="text-zinc-400">延迟 —</span>
                                        )}
                                    </div>
                                    <div className="flex items-center gap-1 truncate">
                                        <Globe2 className="h-3 w-3 shrink-0 text-zinc-400" />
                                        {line.exit_ip ? (
                                            <span className="font-mono text-zinc-700">{line.exit_ip}</span>
                                        ) : (
                                            <span className="text-zinc-400">出口 IP —</span>
                                        )}
                                    </div>
                                    <div className="flex items-center gap-1 truncate">
                                        <MapPin className="h-3 w-3 shrink-0 text-zinc-400" />
                                        {line.country || line.region ? (
                                            <span className="truncate text-zinc-700">
                                                {[line.country, line.region].filter(Boolean).join(" · ")}
                                            </span>
                                        ) : (
                                            <span className="text-zinc-400">国家/地区 —</span>
                                        )}
                                    </div>
                                </div>

                                <div className="mt-1 text-[10px] text-zinc-400">
                                    最近测试：{fmtDateTime(line.last_test_at)}
                                </div>
                                {line.health === "failed" && line.last_error && (
                                    <div className="mt-1.5 rounded-md border border-rose-100 bg-rose-50 px-2 py-1 text-[11px] text-rose-700">
                                        {line.last_error}
                                    </div>
                                )}

                                {/* Binding area */}
                                <div className="mt-2.5 border-t border-zinc-100 pt-2.5">
                                    {isBound ? (
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div className="text-[11px] text-indigo-800">
                                                <span className="inline-flex items-center gap-1 font-medium">
                                                    <Link2 className="h-3 w-3" />
                                                    已固定绑定：{line.bound_account_label || line.bound_account_id}
                                                </span>
                                                <div className="mt-0.5 text-[10px] text-zinc-500">
                                                    {line.bound_channel_id} · {line.bound_channel_name} ·{" "}
                                                    <span className="font-mono">{line.bound_account_id}</span>
                                                </div>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => void handleUnbind(line)}
                                                disabled={unbindBusy}
                                                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
                                            >
                                                {unbindBusy ? (
                                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                                ) : (
                                                    <Unlink className="h-3.5 w-3.5" />
                                                )}
                                                解绑
                                            </button>
                                        </div>
                                    ) : (
                                        <div className="flex flex-wrap items-center gap-1.5">
                                            <select
                                                value={bindSel[line.id] || ""}
                                                onChange={(e) =>
                                                    setBindSel((prev) => ({ ...prev, [line.id]: e.target.value }))
                                                }
                                                className="min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-2 py-1 text-xs text-zinc-700 outline-none focus:border-indigo-300"
                                            >
                                                <option value="">
                                                    {accounts.length ? "选择要绑定的账号…" : "（无可用账号）"}
                                                </option>
                                                {accounts.map((acc) => (
                                                    <option key={acc.id} value={acc.id}>
                                                        {acc.label || acc.id}（{acc.id}）
                                                    </option>
                                                ))}
                                            </select>
                                            <button
                                                type="button"
                                                onClick={() => void handleBind(line)}
                                                disabled={!canBind || bindBusy || !bindSel[line.id]}
                                                title={
                                                    line.health !== "ok"
                                                        ? "需先测试连通性并通过后才能绑定"
                                                        : "固定绑定到所选账号"
                                                }
                                                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
                                            >
                                                {bindBusy ? (
                                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                                ) : (
                                                    <Link2 className="h-3.5 w-3.5" />
                                                )}
                                                绑定
                                            </button>
                                        </div>
                                    )}
                                    {!isBound && line.health !== "ok" && (
                                        <div className="mt-1 text-[10px] text-amber-700">
                                            需先「测试」连通性通过（健康）后才可绑定账号
                                        </div>
                                    )}
                                </div>

                                {/* Actions */}
                                <div className="mt-2.5 flex items-center justify-end gap-1.5">
                                    <button
                                        type="button"
                                        onClick={() => void handleTest(line.id)}
                                        disabled={testBusy}
                                        className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
                                    >
                                        {testBusy ? (
                                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                        ) : (
                                            <Play className="h-3.5 w-3.5" />
                                        )}
                                        测试连通性
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => void handleDelete(line)}
                                        disabled={isBound || deleteBusy}
                                        title={isBound ? "已绑定账号的线路需先解绑再删除" : "删除线路"}
                                        className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-500 hover:bg-rose-50 hover:text-rose-700 disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                        {deleteBusy ? (
                                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                        ) : (
                                            <Trash2 className="h-3.5 w-3.5" />
                                        )}
                                        删除
                                    </button>
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}
