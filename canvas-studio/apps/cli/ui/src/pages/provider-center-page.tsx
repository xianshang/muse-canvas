import { useCallback, useEffect, useState } from "react";
import {
    AlertTriangle,
    CheckCircle2,
    Cpu,
    Lock,
    RefreshCw,
    Save,
    ShieldCheck,
} from "lucide-react";
import { studioFetch } from "../lib/studio-api";

interface ProviderConfig {
    activeProviderId: "mock" | "openai-compatible";
    driverMode: "protocol" | "compat_endpoint";
    name: string;
    baseUrl: string;
    hasApiKey: boolean;
    apiKeyMasked: string;
    defaultChatModel: string;
    defaultImageModel: string;
    defaultVideoModel: string;
    defaultTtsModel: string;
    defaultAsrModel: string;
    capabilityOverrides?: {
        multipartVideo?: boolean;
        firstLastFrame?: boolean;
        nativeLastFrame?: boolean;
        muse2apiCompat?: boolean;
        multiReferenceImage?: boolean;
        imageTagFormat?: "@Image1" | "[图1]" | "both";
        multipleN?: boolean;
        nativeSeconds?: boolean;
        nativeSize?: boolean;
        nativeSeed?: boolean;
    };
}

interface ProviderCapabilities {
    chat: boolean;
    images: boolean;
    videos: boolean;
    audioTts: boolean;
    audioAsr: boolean;
    multipartVideo: boolean;
    firstLastFrame: boolean;
    nativeLastFrame?: boolean;
    muse2apiCompat?: boolean;
    multiReferenceImage: boolean;
    imageTagFormat: string;
    multipleN: boolean;
    nativeSeconds: boolean;
    nativeSize: boolean;
    nativeSeed: boolean;
    asyncVideoPolling: boolean;
    models: string[];
    probedAt: string;
    healthy: boolean;
    mode: "normal" | "degraded_readonly";
    probeMessage?: string;
}

export default function ProviderCenterPage() {
    const [config, setConfig] = useState<ProviderConfig | null>(null);
    const [caps, setCaps] = useState<ProviderCapabilities | null>(null);
    const [apiKeyInput, setApiKeyInput] = useState("");
    const [saving, setSaving] = useState(false);
    const [probing, setProbing] = useState(false);
    const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);

    const load = useCallback(async () => {
        const res = await studioFetch<{ config: ProviderConfig; capabilities: ProviderCapabilities }>("/api/studio/provider");
        if (res.ok && res.data) {
            setConfig(res.data.config);
            setCaps(res.data.capabilities);
        }
    }, []);

    useEffect(() => {
        void load();
    }, [load]);

    const saveConfig = async () => {
        if (!config) return;
        setSaving(true);
        setNotice(null);
        const payload: Record<string, unknown> = {
            activeProviderId: config.activeProviderId,
            driverMode: config.driverMode,
            name: config.name,
            baseUrl: config.baseUrl,
            defaultChatModel: config.defaultChatModel,
            defaultImageModel: config.defaultImageModel,
            defaultVideoModel: config.defaultVideoModel,
            defaultTtsModel: config.defaultTtsModel,
            defaultAsrModel: config.defaultAsrModel,
            capabilityOverrides: config.capabilityOverrides,
        };
        if (apiKeyInput.trim()) payload.apiKey = apiKeyInput.trim();

        const res = await studioFetch<{ config: ProviderConfig; capabilities: ProviderCapabilities }>("/api/studio/provider", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        });
        setSaving(false);
        if (res.ok && res.data) {
            setConfig(res.data.config);
            setCaps(res.data.capabilities);
            setApiKeyInput("");
            setNotice({ type: "ok", text: "单账号 Provider 配置已通过 AES-256-GCM 加密写入本地 SQLite，并完成实时能力探测。" });
        } else {
            setNotice({ type: "err", text: res.error || "保存失败" });
        }
    };

    const runProbe = async () => {
        setProbing(true);
        const res = await studioFetch<{ config: ProviderConfig; capabilities: ProviderCapabilities }>("/api/studio/provider/probe", {
            method: "POST",
        });
        setProbing(false);
        if (res.ok && res.data) {
            setConfig(res.data.config);
            setCaps(res.data.capabilities);
            setNotice({
                type: res.data.capabilities.healthy ? "ok" : "err",
                text: res.data.capabilities.probeMessage || (res.data.capabilities.healthy ? "能力探测正常" : "上游不可达，已进入本地只读保护模式"),
            });
        }
    };

    if (!config) return <div className="p-6 text-xs text-zinc-500">正在加载 Provider 配置...</div>;

    const capItems: Array<{ label: string; ok: boolean; hint: string }> = caps
        ? [
              { label: "对话/剧本 (/v1/chat/completions)", ok: caps.chat, hint: "剧本与分镜拆解" },
              { label: "图像生成 (/v1/images/generations)", ok: caps.images, hint: "定妆照与分镜图" },
              { label: "异步视频生成 (/v1/videos)", ok: caps.videos, hint: "图生视频与状态轮询" },
              { label: "Multipart 视频素材上传", ok: caps.multipartVideo, hint: "不支持时降级 base64 JSON" },
              {
                  label: caps.muse2apiCompat ? "尾帧参考图适配（muse2api）" : "原生首尾帧 (first_frame / last_frame)",
                  ok: caps.firstLastFrame,
                  hint: caps.muse2apiCompat ? "尾帧追加至 images 最后并写入提示词，不是原生 last_frame" : "上游原生透传 last_frame",
              },
              { label: "多参考图数组 (image[])", ok: caps.multiReferenceImage, hint: "不支持时仅保留首张锁定参考" },
              { label: "单次多图输出 (n > 1)", ok: caps.multipleN, hint: "不支持时显式降级为 n=1" },
              { label: "原生时长/画幅/种子 (seconds/size/seed)", ok: caps.nativeSeconds && caps.nativeSize && caps.nativeSeed, hint: "seed 仅作为上游参数，界面不承诺结果确定性；不支持时明确提示" },
              { label: "TTS 语音合成 (/v1/audio/speech)", ok: caps.audioTts, hint: "音源频道配音" },
              { label: "ASR 字幕识别 (/v1/audio/transcriptions)", ok: caps.audioAsr, hint: "自动生成字幕时间轴" },
          ]
        : [];

    return (
        <div className="h-full overflow-y-auto bg-zinc-50/70 px-6 py-6 text-zinc-900">
            <div className="mx-auto max-w-5xl space-y-5">
                <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-200 bg-white p-5">
                    <div>
                        <h1 className="inline-flex items-center gap-2 text-lg font-semibold text-zinc-950">
                            <Cpu className="h-5 w-5 text-violet-600" />
                            可替换 Provider 适配中心（单账号显式配置）
                        </h1>
                        <p className="mt-1 text-xs text-zinc-600">
                            严格遵守单账号/显式配置原则（绝不做多账号池轮换或额度绕过）。支持一键在内置 Mock Provider 与任意官方/自建 OpenAI-compatible 端点之间无缝切换。
                        </p>
                    </div>
                    <button
                        onClick={() => void runProbe()}
                        disabled={probing}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50"
                    >
                        <RefreshCw className={`h-3.5 w-3.5 ${probing ? "animate-spin" : ""}`} />
                        重新执行能力探测
                    </button>
                </header>

                {notice && (
                    <div
                        className={`rounded-xl border px-4 py-2.5 text-xs ${
                            notice.type === "ok"
                                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                                : "border-amber-300 bg-amber-50 text-amber-900"
                        }`}
                    >
                        {notice.text}
                    </div>
                )}

                {/* 单账号配置表单 */}
                <section className="space-y-4 rounded-2xl border border-zinc-200 bg-white p-5">
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                        <button
                            onClick={() => setConfig({ ...config, activeProviderId: "mock" })}
                            className={`rounded-xl border p-4 text-left transition ${
                                config.activeProviderId === "mock"
                                    ? "border-violet-600 bg-violet-50/50"
                                    : "border-zinc-200 hover:bg-zinc-50"
                            }`}
                        >
                            <div className="text-sm font-semibold text-zinc-950">内置 Mock Provider（免额度离线全链路）</div>
                            <div className="mt-1 text-xs text-zinc-600">
                                真实输出 PNG 定妆图、FFmpeg 合成 MP4 片段、WAV 配音与时间轴字幕，适合开发与 0 成本联调。
                            </div>
                        </button>
                        <button
                            onClick={() => setConfig({ ...config, activeProviderId: "openai-compatible" })}
                            className={`rounded-xl border p-4 text-left transition ${
                                config.activeProviderId === "openai-compatible"
                                    ? "border-violet-600 bg-violet-50/50"
                                    : "border-zinc-200 hover:bg-zinc-50"
                            }`}
                        >
                            <div className="text-sm font-semibold text-zinc-950">单账号 OpenAI / Muse 兼容协议端点</div>
                            <div className="mt-1 text-xs text-zinc-600">
                                接入您本人合法配置的官方或自建兼容服务，自动发送 Idempotency-Key 与探测能力。
                            </div>
                        </button>
                    </div>

                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                        <div>
                            <label className="mb-1 block text-xs font-medium text-zinc-700">Provider 显示名称</label>
                            <input
                                value={config.name}
                                onChange={(e) => setConfig({ ...config, name: e.target.value })}
                                className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                            />
                        </div>
                        <div>
                            <label className="mb-1 block text-xs font-medium text-zinc-700">Base URL（含 /v1）</label>
                            <input
                                value={config.baseUrl}
                                onChange={(e) => setConfig({ ...config, baseUrl: e.target.value })}
                                placeholder="https://api.example.com/v1"
                                className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-xs font-mono"
                            />
                        </div>
                        <div>
                            <label className="mb-1 block text-xs font-medium text-zinc-700">视频驱动模式</label>
                            <select
                                value={config.driverMode}
                                onChange={(e) => setConfig({ ...config, driverMode: e.target.value as ProviderConfig["driverMode"] })}
                                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs"
                            >
                                <option value="protocol">协议探测（按上游能力决定尾帧语义）</option>
                                <option value="compat_endpoint">OpenAI-compatible / muse2api 适配（强制 image/images/video_mode）</option>
                            </select>
                            <p className="mt-1 text-[11px] text-zinc-500">适配模式不会把视频模型名误判为原生尾帧；尾帧作为 images 的最后一张参考图并追加提示词说明。</p>
                        </div>
                        <div>
                            <label className="mb-1 flex items-center justify-between text-xs font-medium text-zinc-700">
                                <span>单账号 API Key（AES-256-GCM 加密存储）</span>
                                {config.hasApiKey && (
                                    <span className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-700">
                                        <Lock className="h-3 w-3" />
                                        已保存 {config.apiKeyMasked}
                                    </span>
                                )}
                            </label>
                            <input
                                type="password"
                                value={apiKeyInput}
                                onChange={(e) => setApiKeyInput(e.target.value)}
                                placeholder={config.hasApiKey ? "留空保持现有加密密钥不变" : "输入本人有效 API Key"}
                                className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                            />
                        </div>
                        <div>
                            <label className="mb-1 block text-xs font-medium text-zinc-700">参考图引用标签格式</label>
                            <select
                                value={config.capabilityOverrides?.imageTagFormat ?? "both"}
                                onChange={(e) =>
                                    setConfig({
                                        ...config,
                                        capabilityOverrides: {
                                            ...config.capabilityOverrides,
                                            imageTagFormat: e.target.value as "@Image1" | "[图1]" | "both",
                                        },
                                    })
                                }
                                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs"
                            >
                                <option value="both">双写兼容：@Image1/[图1]（推荐）</option>
                                <option value="@Image1">仅 @Image1</option>
                                <option value="[图1]">仅 [图1]</option>
                            </select>
                        </div>
                    </div>

                    <div className="grid grid-cols-1 gap-3 md:grid-cols-5">
                        <div>
                            <label className="mb-1 block text-[11px] text-zinc-600">对话模型</label>
                            <input
                                value={config.defaultChatModel}
                                onChange={(e) => setConfig({ ...config, defaultChatModel: e.target.value })}
                                className="w-full rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs font-mono"
                            />
                        </div>
                        <div>
                            <label className="mb-1 block text-[11px] text-zinc-600">图像模型</label>
                            <input
                                value={config.defaultImageModel}
                                onChange={(e) => setConfig({ ...config, defaultImageModel: e.target.value })}
                                className="w-full rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs font-mono"
                            />
                        </div>
                        <div>
                            <label className="mb-1 block text-[11px] text-zinc-600">视频模型</label>
                            <input
                                value={config.defaultVideoModel}
                                onChange={(e) => setConfig({ ...config, defaultVideoModel: e.target.value })}
                                className="w-full rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs font-mono"
                            />
                        </div>
                        <div>
                            <label className="mb-1 block text-[11px] text-zinc-600">TTS 模型</label>
                            <input
                                value={config.defaultTtsModel}
                                onChange={(e) => setConfig({ ...config, defaultTtsModel: e.target.value })}
                                className="w-full rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs font-mono"
                            />
                        </div>
                        <div>
                            <label className="mb-1 block text-[11px] text-zinc-600">ASR 模型</label>
                            <input
                                value={config.defaultAsrModel}
                                onChange={(e) => setConfig({ ...config, defaultAsrModel: e.target.value })}
                                className="w-full rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs font-mono"
                            />
                        </div>
                    </div>

                    <div className="flex items-center justify-between border-t border-zinc-100 pt-3">
                        <div className="inline-flex items-center gap-1.5 text-xs text-zinc-500">
                            <ShieldCheck className="h-4 w-4 text-emerald-600" />
                            凭据仅在本地主密钥下加密保存，绝不回传明文，绝不轮换多账号。
                        </div>
                        <button
                            onClick={() => void saveConfig()}
                            disabled={saving}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-950 px-4 py-2 text-xs font-medium text-white hover:bg-zinc-800"
                        >
                            <Save className="h-3.5 w-3.5" />
                            {saving ? "保存并探测中..." : "保存配置并立即探测"}
                        </button>
                    </div>
                </section>

                {/* 实时能力探测矩阵 */}
                {caps && (
                    <section className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <h2 className="text-sm font-semibold text-zinc-950">实时能力探测矩阵 & 显式降级策略</h2>
                            <span
                                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                                    caps.healthy ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"
                                }`}
                            >
                                {caps.healthy ? <CheckCircle2 className="h-3.5 w-3.5" /> : <AlertTriangle className="h-3.5 w-3.5" />}
                                {caps.healthy ? "正常在线" : "上游不可达（已切入本地只读保护）"}
                            </span>
                        </div>
                        {caps.probeMessage && <div className="text-xs text-zinc-600">{caps.probeMessage}</div>}
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                            {capItems.map((c) => (
                                <div key={c.label} className="flex items-start justify-between gap-2 rounded-xl border border-zinc-200 bg-zinc-50/70 p-3 text-xs">
                                    <div>
                                        <div className="font-medium text-zinc-900">{c.label}</div>
                                        <div className="mt-0.5 text-[11px] text-zinc-500">{c.hint}</div>
                                    </div>
                                    <span
                                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                            c.ok ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"
                                        }`}
                                    >
                                        {c.ok ? "原生支持" : "自动降级提示"}
                                    </span>
                                </div>
                            ))}
                        </div>
                        {caps.models.length > 0 && (
                            <div className="pt-2 text-xs text-zinc-600">
                                <span className="font-medium text-zinc-800">探测到的可用模型：</span>
                                <span className="font-mono text-[11px]">{caps.models.join(", ")}</span>
                            </div>
                        )}
                    </section>
                )}
            </div>
        </div>
    );
}
