import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
    ArrowRight,
    ArrowRightLeft,
    BookOpen,
    CheckCircle2,
    Clapperboard,
    Cpu,
    Database,
    ExternalLink,
    Film,
    HardDrive,
    Images,
    Layers,
    Maximize2,
    Music,
    Plug,
    RefreshCw,
    ShieldCheck,
    Sparkles,
    Wand2,
    Wrench,
} from "lucide-react";
import { formatBytes, studioFetch } from "../lib/studio-api";

interface OverviewResponse {
    stats: {
        projects: number;
        shots: number;
        assets: number;
        prompts: number;
        tasks: number;
        pipelines: number;
        videoExports: number;
        audioTracks: number;
        casBlobs: number;
    };
    cas: { uniqueBlobs: number; uniqueBytes: number; totalRefs: number; dedupedRefs: number };
    provider: {
        activeProviderId: "mock" | "openai-compatible";
        name: string;
        baseUrl: string;
        hasApiKey: boolean;
    };
    capabilities: {
        healthy: boolean;
        mode: "normal" | "degraded_readonly";
        models: string[];
        probeMessage?: string;
        imageTagFormat: string;
        multipartVideo: boolean;
        firstLastFrame: boolean;
    };
    ffmpeg: { available: boolean; ffmpegVersion: string | null };
}

export default function StudioHomePage() {
    const navigate = useNavigate();
    const [overview, setOverview] = useState<OverviewResponse | null>(null);
    const [loading, setLoading] = useState(true);
    const [quickIdea, setQuickIdea] = useState("");
    const [launching, setLaunching] = useState(false);

    const load = useCallback(async () => {
        setLoading(true);
        const res = await studioFetch<OverviewResponse>("/api/studio/overview");
        if (res.ok && res.data) setOverview(res.data);
        setLoading(false);
    }, []);

    useEffect(() => {
        void load();
    }, [load]);

    const launchQuickPipeline = async () => {
        const idea = quickIdea.trim() || "雨夜赛博街角，女侦探林雾收到一枚指向明天的加密记忆芯片";
        setLaunching(true);
        const res = await studioFetch<{ pipeline: { id: string } }>("/api/studio/pipelines", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ idea, shotCount: 4, aspectRatio: "9:16" }),
        });
        setLaunching(false);
        if (res.ok && res.data?.pipeline?.id) {
            navigate(`/studio-create?pipeline=${encodeURIComponent(res.data.pipeline.id)}`);
        }
    };

    const modules = [
        {
            to: "/storyboard",
            icon: Clapperboard,
            accent: "bg-indigo-50 text-indigo-700 border-indigo-200",
            title: "画布 & 分镜道",
            tag: `${overview?.stats.projects ?? 0} 项目 · ${overview?.stats.shots ?? 0} 分镜`,
            desc: "按集 / 场 / 镜组织分镜轨道，与原生无限画布双向同步投影，自动按连线顺序维护 @Image1/[图1] 角色绑定。",
        },
        {
            to: "/studio-create",
            icon: Wand2,
            accent: "bg-violet-50 text-violet-700 border-violet-200",
            title: "Agent 创作编排",
            tag: `${overview?.stats.pipelines ?? 0} 流水线 · 四道闸门`,
            desc: "一句话生成剧本、定妆表与分镜草案，内置剧本定版 / 定妆锁版 / 分镜确认 / 出片确认四道人工确认闸门，支持续集延续。",
        },
        {
            to: "/studio-assets",
            icon: Images,
            accent: "bg-emerald-50 text-emerald-700 border-emerald-200",
            title: "本地资产库",
            tag: `${overview?.stats.assets ?? 0} 资产 · SHA-256 去重`,
            desc: "角色、场景、道具、服装、音频与成片统一入库；内容寻址自动去重，支持角色定妆版本锁定防换脸漂移，一键插画布。",
        },
        {
            to: "/prompt-library",
            icon: BookOpen,
            accent: "bg-amber-50 text-amber-700 border-amber-200",
            title: "本地提示词库",
            tag: `${overview?.stats.prompts ?? 0} 模板 · 支持 JSON 导库`,
            desc: "「分类·场景+时长」规范整理、空格标签检索、纯提示词/需参考图筛选、实测记录回写，直接兼容导入 96 条视频案例库。",
        },
        {
            to: "/video-studio",
            icon: Film,
            accent: "bg-rose-50 text-rose-700 border-rose-200",
            title: "本地 FFmpeg 合片台",
            tag: `${overview?.stats.videoExports ?? 0} 导出任务 · ASS 字幕`,
            desc: "时间线排序裁剪、xfade 淡入转场、Noto Sans CJK SC 中文字幕烧录、9:16/16:9/1:1 一键预设、实时进度取消与成片自动入库。",
        },
        {
            to: "/audio-studio",
            icon: Music,
            accent: "bg-sky-50 text-sky-700 border-sky-200",
            title: "音源频道 & 混音台",
            tag: `${overview?.stats.audioTracks ?? 0} 音源 · 闪避混音`,
            desc: "带版权来源标签的 BGM / 音效 / 环境声库，内置 FFmpeg 对白+BGM 自动闪避（sidechaincompress）与 EBU R128 响度归一，支持 TTS/ASR。",
        },
        {
            to: "/channels",
            icon: ArrowRightLeft,
            accent: "bg-teal-50 text-teal-700 border-teal-200",
            title: "多渠道能力调度",
            tag: "Python channels/ · 同集亲和",
            desc: "接入 xianshang/muse-canvas 渠道调度引擎：同集角色画风亲和、可重试故障自动切换、额度耗尽即停不绕过账号池限制。",
        },
        {
            to: "/toolbox",
            icon: Wrench,
            accent: "bg-orange-50 text-orange-700 border-orange-200",
            title: "短剧工具箱",
            tag: "Python features/ · 5 大实用件",
            desc: "场景卡一致性锁、封面 PIL 生成预览、每集分镜提示词包导出、人物/分镜待确认指派，以及声音锁定与真人克隆授权声明校验。",
        },
        {
            to: "/mcp-tools",
            icon: Plug,
            accent: "bg-purple-50 text-purple-700 border-purple-200",
            title: "MCP 连接器 & P5 控制台",
            tag: "14 个工具 · stdio JSON-RPC",
            desc: "在线浏览并测试 Python mcp/ 的 14 个工具（含敏感词与确认闸门拦截），一键复制 Claude/Cursor stdio 配置，直通原生 P5 调度台。",
        },
    ];

    return (
        <div className="h-full overflow-y-auto bg-zinc-50/70 px-6 py-6 text-zinc-900">
            <div className="mx-auto max-w-6xl space-y-6">
                {/* 顶部工作台 Hero */}
                <section className="rounded-2xl border border-zinc-200 bg-white p-6 shadow-xs">
                    <div className="flex flex-wrap items-start justify-between gap-4">
                        <div className="space-y-2">
                            <div className="inline-flex items-center gap-2 rounded-full border border-indigo-200 bg-indigo-50 px-3 py-1 text-xs font-medium text-indigo-700">
                                <Sparkles className="h-3.5 w-3.5" />
                                Muse 画布工作台 · 本地 SQLite + 内容寻址二开版
                            </div>
                            <h1 className="text-2xl font-semibold tracking-tight text-zinc-950">
                                以本地项目为权威，一站式串联画布、分镜、定妆、混音与成片
                            </h1>
                            <p className="max-w-3xl text-sm leading-6 text-zinc-600">
                                基于 MIT 协议开源无限画布内核升级：项目数据与二进制素材全部由本地 SQLite + SHA-256 内容寻址统一托管，模型通道采用单账号显式配置与可替换 Provider 适配层，任何批量额度消耗均需人工确认。
                            </p>
                        </div>
                        <div className="flex items-center gap-2">
                            <Link
                                to="/canvas"
                                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50"
                            >
                                <Maximize2 className="h-3.5 w-3.5" />
                                进入原生无限画布
                            </Link>
                            <a
                                href="/py-console/"
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50"
                            >
                                <ExternalLink className="h-3.5 w-3.5" />
                                原生 P5 调度台
                            </a>
                            <button
                                onClick={() => void load()}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
                            >
                                <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                                刷新状态
                            </button>
                        </div>
                    </div>

                    {/* 一句话快速开拍入口 */}
                    <div className="mt-5 flex flex-col gap-2 rounded-xl border border-zinc-200 bg-zinc-50 p-3 sm:flex-row sm:items-center">
                        <input
                            value={quickIdea}
                            onChange={(e) => setQuickIdea(e.target.value)}
                            placeholder="输入一句话创意（例如：雨夜赛博街角，女侦探林雾发现指向明天的加密怀表）..."
                            className="flex-1 rounded-lg border border-zinc-200 bg-white px-3.5 py-2.5 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-indigo-400 focus:outline-none"
                        />
                        <button
                            onClick={() => void launchQuickPipeline()}
                            disabled={launching}
                            className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-zinc-950 px-4 py-2.5 text-sm font-medium text-white hover:bg-zinc-800 disabled:opacity-60"
                        >
                            <Wand2 className="h-4 w-4" />
                            {launching ? "正在拆解剧本..." : "一句话启动创作编排"}
                        </button>
                    </div>
                </section>

                {/* 核心架构健康状态条 */}
                <section className="grid grid-cols-1 gap-3 md:grid-cols-4">
                    <div className="rounded-xl border border-zinc-200 bg-white p-4">
                        <div className="flex items-center justify-between text-xs text-zinc-500">
                            <span className="inline-flex items-center gap-1.5 font-medium text-zinc-700">
                                <Database className="h-3.5 w-3.5 text-indigo-600" />
                                本地 SQLite 权威库
                            </span>
                            <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">在线</span>
                        </div>
                        <div className="mt-2 text-lg font-semibold text-zinc-950">
                            {overview?.stats.assets ?? 0} 资产 / {overview?.stats.tasks ?? 0} 任务
                        </div>
                        <div className="mt-0.5 text-xs text-zinc-500">StorageAdapter 统一接管，无双份漂移</div>
                    </div>

                    <div className="rounded-xl border border-zinc-200 bg-white p-4">
                        <div className="flex items-center justify-between text-xs text-zinc-500">
                            <span className="inline-flex items-center gap-1.5 font-medium text-zinc-700">
                                <HardDrive className="h-3.5 w-3.5 text-emerald-600" />
                                内容寻址存储 (CAS)
                            </span>
                            <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-700">SHA-256</span>
                        </div>
                        <div className="mt-2 text-lg font-semibold text-zinc-950">
                            {overview?.cas.uniqueBlobs ?? 0} 对象 · {formatBytes(overview?.cas.uniqueBytes ?? 0)}
                        </div>
                        <div className="mt-0.5 text-xs text-zinc-500">同哈希自动去重，历史版本可追溯</div>
                    </div>

                    <Link to="/providers" className="group rounded-xl border border-zinc-200 bg-white p-4 transition hover:border-indigo-300">
                        <div className="flex items-center justify-between text-xs text-zinc-500">
                            <span className="inline-flex items-center gap-1.5 font-medium text-zinc-700">
                                <Cpu className="h-3.5 w-3.5 text-violet-600" />
                                模型 Provider 适配层
                            </span>
                            <span
                                className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                    overview?.capabilities.healthy
                                        ? "bg-emerald-50 text-emerald-700"
                                        : "bg-amber-50 text-amber-700"
                                }`}
                            >
                                {overview?.provider.activeProviderId === "mock" ? "内置 Mock" : overview?.capabilities.healthy ? "已连通" : "只读降级"}
                            </span>
                        </div>
                        <div className="mt-2 truncate text-base font-semibold text-zinc-950">
                            {overview?.provider.activeProviderId === "mock" ? "内置离线 Mock Provider" : overview?.provider.name || "单账号兼容端点"}
                        </div>
                        <div className="mt-0.5 flex items-center justify-between text-xs text-zinc-500">
                            <span>标签：{overview?.capabilities.imageTagFormat ?? "both"}</span>
                            <span className="text-indigo-600 group-hover:underline">配置 / 探测 →</span>
                        </div>
                    </Link>

                    <Link to="/video-studio" className="group rounded-xl border border-zinc-200 bg-white p-4 transition hover:border-rose-300">
                        <div className="flex items-center justify-between text-xs text-zinc-500">
                            <span className="inline-flex items-center gap-1.5 font-medium text-zinc-700">
                                <ShieldCheck className="h-3.5 w-3.5 text-rose-600" />
                                本地 FFmpeg 引擎
                            </span>
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                                <CheckCircle2 className="h-3 w-3" />
                                {overview?.ffmpeg.available ? "已就绪" : "缺失"}
                            </span>
                        </div>
                        <div className="mt-2 truncate text-sm font-semibold text-zinc-950">
                            ASS 中文字幕 + xfade + 闪避混音
                        </div>
                        <div className="mt-0.5 truncate text-xs text-zinc-500">
                            {overview?.ffmpeg.ffmpegVersion?.split(" Copyright")[0] || "本地零上传音视频后期"}
                        </div>
                    </Link>
                </section>

                {/* 九大核心模块卡片 */}
                <section className="space-y-3">
                    <div className="flex items-center justify-between">
                        <h2 className="inline-flex items-center gap-2 text-sm font-semibold text-zinc-800">
                            <Layers className="h-4 w-4 text-indigo-600" />
                            工作台核心模块（画布 + Python 后端统一集成）
                        </h2>
                        <Link to="/providers" className="text-xs font-medium text-indigo-600 hover:underline">
                            查看 Provider 能力探测矩阵与单账号凭证设置 →
                        </Link>
                    </div>
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                        {modules.map((m) => {
                            const Icon = m.icon;
                            return (
                                <Link
                                    key={m.to}
                                    to={m.to}
                                    className="group flex flex-col justify-between rounded-2xl border border-zinc-200 bg-white p-5 transition hover:border-zinc-400 hover:shadow-sm"
                                >
                                    <div>
                                        <div className="flex items-center justify-between gap-2">
                                            <span className={`inline-flex h-9 w-9 items-center justify-center rounded-xl border ${m.accent}`}>
                                                <Icon className="h-4 w-4" />
                                            </span>
                                            <span className="rounded-full bg-zinc-100 px-2.5 py-0.5 text-[11px] font-medium text-zinc-700">
                                                {m.tag}
                                            </span>
                                        </div>
                                        <h3 className="mt-4 text-base font-semibold text-zinc-950">{m.title}</h3>
                                        <p className="mt-1.5 text-xs leading-5 text-zinc-600">{m.desc}</p>
                                    </div>
                                    <div className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-zinc-900 group-hover:text-indigo-600">
                                        进入模块
                                        <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                                    </div>
                                </Link>
                            );
                        })}
                    </div>
                </section>
            </div>
        </div>
    );
}
