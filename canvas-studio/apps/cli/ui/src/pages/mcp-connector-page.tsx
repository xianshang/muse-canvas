import { useCallback, useEffect, useState } from "react";
import {
    AlertTriangle,
    Check,
    Copy,
    ExternalLink,
    Play,
    Plug,
    ShieldCheck,
    Terminal,
} from "lucide-react";

interface McpToolDef {
    name: string;
    description: string;
    inputSchema: {
        type: string;
        properties?: Record<string, { type?: string; enum?: string[]; minimum?: number; maximum?: number }>;
        required?: string[];
    };
}

interface McpInfo {
    serverInfo: { name: string; version: string };
    protocolVersions: string[];
    toolCount: number;
    tools: McpToolDef[];
    securityBoundaries: string[];
    stdioConfig: Record<string, unknown>;
    cliCommand: string;
}

const TOOL_EXAMPLES: Record<string, Record<string, unknown>> = {
    search_prompts: { keyword: "摩天轮", ref_requirement: "optional", limit: 5 },
    create_episode: { brief: "冬夜地铁站口，男生把围巾系在女生脖子上", aspect: "9:16" },
    bind_shots: { project_id: 1, episode: 1, include_recommendations: true },
    gate_status: { project_id: 1, episode: 1 },
    approve_gate: { project_id: 1, episode: 1, gate: "storyboard", confirm: false, note: "测试 confirm=false 人工门拦截" },
    reject_gate: { project_id: 1, episode: 1, gate: "storyboard", confirm: false, note: "测试驳回门拦截" },
    run_queue: { project_id: 1, episode: 1, probe_channels: true },
    channel_status: { probe: true },
    compose_episode: { project_id: 1, episode: 1, preset: "preview", allow_partial: false },
    project_status: { project_id: 1 },
    scene_card: { action: "list" },
    make_cover: { project_id: 1, episode: 1, title: "MCP 触发封面", subtitle: "测试生成", size_name: "square_1_1" },
    export_prompt_pack: { project_id: 1, episode: 1 },
    list_todos: { status: "pending" },
};

export default function McpConnectorPage() {
    const [info, setInfo] = useState<McpInfo | null>(null);
    const [selectedTool, setSelectedTool] = useState<string>("search_prompts");
    const [argsText, setArgsText] = useState<string>(JSON.stringify(TOOL_EXAMPLES.search_prompts, null, 2));
    const [running, setRunning] = useState(false);
    const [result, setResult] = useState<Record<string, unknown> | null>(null);
    const [error, setError] = useState("");
    const [copied, setCopied] = useState<"" | "json" | "cli">("");

    const loadInfo = useCallback(async () => {
        setError("");
        try {
            const res = await fetch("/api/muse-py/ext/mcp/info");
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            setInfo(data as McpInfo);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    }, []);

    useEffect(() => {
        void loadInfo();
    }, [loadInfo]);

    const selectTool = (name: string) => {
        setSelectedTool(name);
        const sample = TOOL_EXAMPLES[name] || {};
        setArgsText(JSON.stringify(sample, null, 2));
        setResult(null);
        setError("");
    };

    const runTool = async (overrideName?: string, overrideArgs?: Record<string, unknown>) => {
        const toolName = overrideName || selectedTool;
        setRunning(true);
        setError("");
        try {
            const parsedArgs = overrideArgs ?? JSON.parse(argsText || "{}");
            const res = await fetch("/api/muse-py/ext/mcp/call", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: toolName, arguments: parsedArgs }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
            setResult(data);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setRunning(false);
        }
    };

    const copyText = async (kind: "json" | "cli", text: string) => {
        try {
            await navigator.clipboard.writeText(text);
            setCopied(kind);
            setTimeout(() => setCopied(""), 2000);
        } catch {
            setError("剪贴板不可用，请手动复制下方配置。");
        }
    };

    const activeToolDef = info?.tools.find((t) => t.name === selectedTool);

    return (
        <div className="h-full overflow-y-auto bg-zinc-50/70 px-6 py-6 text-zinc-900">
            <div className="mx-auto max-w-6xl space-y-5">
                {/* Header */}
                <div className="flex flex-wrap items-start justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2">
                            <Plug className="h-5 w-5 text-violet-600" />
                            <h1 className="text-xl font-semibold tracking-tight">MCP 生产调度连接器</h1>
                            <span className="rounded-full border border-violet-200 bg-violet-50 px-2.5 py-0.5 text-xs font-medium text-violet-700">
                                {info ? `${info.toolCount} 个标准 JSON-RPC 2.0 工具` : "加载中…"}
                            </span>
                        </div>
                        <p className="mt-1 text-sm text-zinc-500">
                            与无限画布自带节点 MCP 分工协作：画布 MCP 负责节点编辑，本连接器（<code>{info?.serverInfo.name || "muse-canvas-scheduler"}</code>）负责提示词检索、建集分镜、四道确认门、渠道派单、短剧工具箱与合片导出。
                        </p>
                    </div>
                    <a
                        href="/py-console/"
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3.5 py-2 text-sm font-medium text-white hover:bg-zinc-800"
                    >
                        打开原生 Python P5 调度台
                        <ExternalLink className="h-4 w-4" />
                    </a>
                </div>

                {/* Security Boundaries */}
                {info && (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4">
                        <div className="flex items-center gap-2 text-xs font-semibold text-emerald-900">
                            <ShieldCheck className="h-4 w-4 text-emerald-600" />
                            MCP 安全边界（协议版本：{info.protocolVersions.join(" / ")}）
                        </div>
                        <div className="mt-2 grid grid-cols-1 gap-1.5 text-xs text-emerald-800 sm:grid-cols-2">
                            {info.securityBoundaries.map((rule, i) => (
                                <div key={i}>• {rule}</div>
                            ))}
                        </div>
                    </div>
                )}

                {error && (
                    <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                        <span>{error}</span>
                    </div>
                )}

                {/* 14 Tools Catalog + Live Runner */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                    <div className="rounded-xl border border-zinc-200 bg-white p-3 shadow-xs lg:col-span-5">
                        <div className="mb-2 flex items-center justify-between px-1">
                            <h2 className="text-sm font-semibold">全部 14 个 MCP 工具</h2>
                            <span className="text-xs text-zinc-400">点击选择测试</span>
                        </div>
                        <div className="max-h-[540px] space-y-1.5 overflow-auto pr-1">
                            {info?.tools.map((tool, idx) => {
                                const active = tool.name === selectedTool;
                                return (
                                    <button
                                        key={tool.name}
                                        type="button"
                                        onClick={() => selectTool(tool.name)}
                                        className={`w-full rounded-lg border p-2.5 text-left transition ${
                                            active
                                                ? "border-violet-400 bg-violet-50/70"
                                                : "border-zinc-100 bg-zinc-50/50 hover:border-zinc-200 hover:bg-zinc-50"
                                        }`}
                                    >
                                        <div className="flex items-center justify-between gap-2">
                                            <span className="font-mono text-xs font-semibold text-zinc-900">
                                                {String(idx + 1).padStart(2, "0")}. {tool.name}
                                            </span>
                                            {tool.inputSchema.required && tool.inputSchema.required.length > 0 && (
                                                <span className="rounded bg-white px-1.5 py-0.5 font-mono text-[10px] text-zinc-500 border border-zinc-200">
                                                    必填: {tool.inputSchema.required.join(", ")}
                                                </span>
                                            )}
                                        </div>
                                        <p className="mt-1 line-clamp-2 text-xs text-zinc-600">{tool.description}</p>
                                    </button>
                                );
                            })}
                        </div>
                    </div>

                    <div className="space-y-4 lg:col-span-7">
                        <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div>
                                    <h2 className="font-mono text-sm font-semibold text-violet-700">tools/call → {selectedTool}</h2>
                                    <p className="mt-0.5 text-xs text-zinc-500">{activeToolDef?.description}</p>
                                </div>
                            </div>

                            <div className="mt-3">
                                <label className="text-xs font-medium text-zinc-600">arguments (JSON)</label>
                                <textarea
                                    rows={6}
                                    value={argsText}
                                    onChange={(e) => setArgsText(e.target.value)}
                                    className="mt-1 w-full rounded-lg border border-zinc-200 bg-zinc-950 p-3 font-mono text-xs text-zinc-100"
                                />
                            </div>

                            <div className="mt-3 flex flex-wrap gap-2">
                                <button
                                    type="button"
                                    disabled={running}
                                    onClick={() => void runTool()}
                                    className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-violet-500 disabled:opacity-50"
                                >
                                    <Play className="h-3.5 w-3.5" />
                                    {running ? "调用中…" : "实时执行工具"}
                                </button>
                                <button
                                    type="button"
                                    disabled={running}
                                    onClick={() => {
                                        setSelectedTool("search_prompts");
                                        const bad = { keyword: "摩天轮", api_key: "demo-plaintext-key-should-be-blocked" };
                                        setArgsText(JSON.stringify(bad, null, 2));
                                        void runTool("search_prompts", bad);
                                    }}
                                    className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100"
                                >
                                    安全测试：拦截明文 api_key
                                </button>
                                <button
                                    type="button"
                                    disabled={running}
                                    onClick={() => {
                                        setSelectedTool("approve_gate");
                                        const bad = { project_id: 1, episode: 1, gate: "storyboard", confirm: false };
                                        setArgsText(JSON.stringify(bad, null, 2));
                                        void runTool("approve_gate", bad);
                                    }}
                                    className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100"
                                >
                                    安全测试：confirm=false 拒绝越权拍板
                                </button>
                            </div>

                            {result && (
                                <div className="mt-4">
                                    <div className="mb-1 text-xs font-semibold text-zinc-600">JSON-RPC 2.0 实时响应</div>
                                    <pre className="max-h-72 overflow-auto rounded-lg bg-zinc-950 p-3 font-mono text-xs text-zinc-100 whitespace-pre-wrap break-all">
                                        {JSON.stringify(result.response, null, 2)}
                                    </pre>
                                </div>
                            )}
                        </div>

                        {/* Ready-to-copy stdio MCP Config */}
                        {info && (
                            <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex items-center gap-2">
                                        <Terminal className="h-4 w-4 text-zinc-700" />
                                        <h3 className="text-sm font-semibold">标准 stdio MCP 客户端配置（可直接复制到 Claude Code / Codex / Cursor）</h3>
                                    </div>
                                    <div className="flex gap-2">
                                        <button
                                            type="button"
                                            onClick={() => void copyText("json", JSON.stringify(info.stdioConfig, null, 2))}
                                            className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-100"
                                        >
                                            {copied === "json" ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                                            {copied === "json" ? "已复制 JSON" : "复制 JSON"}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => void copyText("cli", info.cliCommand)}
                                            className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-100"
                                        >
                                            {copied === "cli" ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                                            {copied === "cli" ? "已复制命令" : "复制启动命令"}
                                        </button>
                                    </div>
                                </div>
                                <pre className="mt-2.5 max-h-56 overflow-auto rounded-lg bg-zinc-950 p-3 font-mono text-xs text-zinc-100 whitespace-pre-wrap break-all">
                                    {JSON.stringify(info.stdioConfig, null, 2)}
                                </pre>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
