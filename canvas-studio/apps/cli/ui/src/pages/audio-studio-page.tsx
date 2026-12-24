import { useCallback, useEffect, useState } from "react";
import {
    AudioLines,
    CheckCircle2,
    FileAudio,
    Loader2,
    Mic,
    Music,
    Sliders,
    Sparkles,
    Volume2,
} from "lucide-react";
import { LICENSE_LABELS, studioFetch } from "../lib/studio-api";

interface AudioTrack {
    id: string;
    title: string;
    assetId: string;
    assetUrl: string;
    kind: "bgm" | "sfx" | "ambience" | "voice";
    mood: string;
    sceneTag: string;
    licenseStatus: string;
    sourceAttribution: string;
    durationSec: number;
}

interface AudioMixJob {
    id: string;
    title: string;
    status: string;
    outputAssetId: string | null;
    outputUrl: string | null;
    durationSec?: number;
    duckingEnabled: boolean;
    loudnormEnabled: boolean;
    error: string | null;
    createdAt: string;
}

export default function AudioStudioPage() {
    const [tracks, setTracks] = useState<AudioTrack[]>([]);
    const [mixJobs, setMixJobs] = useState<AudioMixJob[]>([]);
    const [kindFilter, setKindFilter] = useState("all");

    const [mixTitle, setMixTitle] = useState("短剧第一集多轨闪避混音");
    const [dlgAssetId, setDlgAssetId] = useState("");
    const [bgmAssetId, setBgmAssetId] = useState("");
    const [sfxAssetId, setSfxAssetId] = useState("");
    const [bgmVolume, setBgmVolume] = useState(0.45);
    const [ducking, setDucking] = useState(true);
    const [loudnorm, setLoudnorm] = useState(true);
    const [mixing, setMixing] = useState(false);

    const [ttsText, setTtsText] = useState("雨夜的霓虹灯下，这枚怀表的时间码竟然指向明天。");
    const [ttsVoice, setTtsVoice] = useState("zh-CN-female");
    const [ttsRunning, setTtsRunning] = useState(false);

    const [asrAssetId, setAsrAssetId] = useState("");
    const [asrResult, setAsrResult] = useState<Array<{ start: number; end: number; text: string }>>([]);
    const [asrRunning, setAsrRunning] = useState(false);

    const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);

    const load = useCallback(async () => {
        const qs = kindFilter !== "all" ? `?kind=${encodeURIComponent(kindFilter)}` : "";
        const res = await studioFetch<{ tracks: AudioTrack[]; mixJobs: AudioMixJob[] }>(`/api/studio/audio/tracks${qs}`);
        if (res.ok && res.data) {
            setTracks(res.data.tracks);
            setMixJobs(res.data.mixJobs);
            if (!dlgAssetId) {
                const v = res.data.tracks.find((t) => t.kind === "voice");
                if (v) {
                    setDlgAssetId(v.assetId);
                    setAsrAssetId(v.assetId);
                }
            }
            if (!bgmAssetId) {
                const b = res.data.tracks.find((t) => t.kind === "bgm");
                if (b) setBgmAssetId(b.assetId);
            }
            if (!sfxAssetId) {
                const s = res.data.tracks.find((t) => t.kind === "sfx");
                if (s) setSfxAssetId(s.assetId);
            }
        }
    }, [kindFilter, dlgAssetId, bgmAssetId, sfxAssetId]);

    useEffect(() => {
        void load();
    }, [load]);

    const runMix = async () => {
        setMixing(true);
        setNotice(null);
        const res = await studioFetch<{ job: AudioMixJob }>("/api/studio/audio/mix", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                title: mixTitle.trim() || "多轨混音导出",
                dialogueTracks: dlgAssetId ? [{ assetId: dlgAssetId, volume: 1.1, startOffsetSec: 0 }] : [],
                bgmTrack: bgmAssetId ? { assetId: bgmAssetId, volume: bgmVolume, fadeInSec: 0.4, fadeOutSec: 0.5, loop: true } : undefined,
                sfxTracks: sfxAssetId ? [{ assetId: sfxAssetId, volume: 0.85, startOffsetSec: 0.4 }] : [],
                ducking: { enabled: ducking },
                loudnorm: { enabled: loudnorm },
                outputFormat: "mp3",
            }),
        });
        setMixing(false);
        if (res.ok && res.data?.job) {
            setNotice({
                type: "ok",
                text: `多轨混音完成（BGM 自动闪避：${res.data.job.duckingEnabled ? "已生效" : "未启用"}，EBU R128 响度归一：${res.data.job.loudnormEnabled ? "已生效" : "关闭"}），成品已入资产库，可直接在合片台选为音轨！`,
            });
            await load();
        } else {
            setNotice({ type: "err", text: res.error || "混音失败" });
        }
    };

    const runTts = async () => {
        setTtsRunning(true);
        const res = await studioFetch<{ track: AudioTrack }>("/api/studio/audio/tts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: ttsText, voice: ttsVoice }),
        });
        setTtsRunning(false);
        if (res.ok && res.data?.track) {
            setDlgAssetId(res.data.track.assetId);
            setAsrAssetId(res.data.track.assetId);
            setNotice({ type: "ok", text: `TTS 配音「${res.data.track.title}」已生成并加入音源频道与资产库。` });
            await load();
        } else {
            setNotice({ type: "err", text: res.error || "TTS 生成失败" });
        }
    };

    const runAsr = async () => {
        if (!asrAssetId) return;
        setAsrRunning(true);
        const res = await studioFetch<{ cues: Array<{ start: number; end: number; text: string }> }>("/api/studio/audio/asr", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ assetId: asrAssetId, language: "zh" }),
        });
        setAsrRunning(false);
        if (res.ok && res.data) {
            setAsrResult(res.data.cues);
            setNotice({ type: "ok", text: `ASR 识别完成，提取到 ${res.data.cues.length} 条带时间轴的字幕片段。` });
        } else {
            setNotice({ type: "err", text: res.error || "ASR 识别失败" });
        }
    };

    const kindLabel: Record<string, string> = { all: "全部音源", bgm: "BGM 配乐", sfx: "音效", ambience: "环境声", voice: "人声/配音" };

    return (
        <div className="h-full overflow-y-auto bg-zinc-50/70 px-6 py-6 text-zinc-900">
            <div className="mx-auto max-w-6xl space-y-5">
                <header className="rounded-2xl border border-zinc-200 bg-white p-5">
                    <h1 className="inline-flex items-center gap-2 text-lg font-semibold text-zinc-950">
                        <Music className="h-5 w-5 text-sky-600" />
                        音源频道 · 版权标记音源库 + FFmpeg 多轨闪避混音 + TTS/ASR
                    </h1>
                    <p className="mt-1 text-xs text-zinc-600">
                        统一管理自带版权来源标记的 BGM / 音效 / 环境声 / 人声素材；内置本地 FFmpeg 多轨混音（对白触发 BGM 自动闪避 sidechaincompress + EBU R128 响度归一 loudnorm），并支持可替换 TTS 与 ASR Provider。
                    </p>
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

                {/* FFmpeg 多轨闪避混音台 */}
                <section className="space-y-4 rounded-2xl border border-zinc-200 bg-white p-5">
                    <div className="flex items-center justify-between">
                        <h2 className="inline-flex items-center gap-2 text-sm font-semibold text-zinc-950">
                            <Sliders className="h-4 w-4 text-sky-600" />
                            FFmpeg 多轨混音台（对白 / BGM / 音效）
                        </h2>
                        <span className="rounded-full bg-sky-50 px-2.5 py-0.5 text-[11px] font-medium text-sky-700">
                            sidechaincompress 自动闪避 + EBU R128
                        </span>
                    </div>

                    <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
                        <div>
                            <label className="mb-1 block text-[11px] font-medium text-zinc-600">混音成品标题</label>
                            <input
                                value={mixTitle}
                                onChange={(e) => setMixTitle(e.target.value)}
                                className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                            />
                        </div>
                        <div>
                            <label className="mb-1 block text-[11px] font-medium text-zinc-600">对白 / 人声轨（闪避触发源）</label>
                            <select
                                value={dlgAssetId}
                                onChange={(e) => setDlgAssetId(e.target.value)}
                                className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-xs"
                            >
                                <option value="">不选对白轨</option>
                                {tracks.map((t) => (
                                    <option key={t.id} value={t.assetId}>[{kindLabel[t.kind]}] {t.title}</option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <label className="mb-1 block text-[11px] font-medium text-zinc-600">BGM 配乐轨（音量 {bgmVolume}）</label>
                            <select
                                value={bgmAssetId}
                                onChange={(e) => setBgmAssetId(e.target.value)}
                                className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-xs"
                            >
                                <option value="">不选 BGM</option>
                                {tracks.map((t) => (
                                    <option key={t.id} value={t.assetId}>[{kindLabel[t.kind]}] {t.title}</option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <label className="mb-1 block text-[11px] font-medium text-zinc-600">音效 / 环境声轨</label>
                            <select
                                value={sfxAssetId}
                                onChange={(e) => setSfxAssetId(e.target.value)}
                                className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-xs"
                            >
                                <option value="">不选音效</option>
                                {tracks.map((t) => (
                                    <option key={t.id} value={t.assetId}>[{kindLabel[t.kind]}] {t.title}</option>
                                ))}
                            </select>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-100 pt-3">
                        <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-700">
                            <label className="inline-flex items-center gap-1.5">
                                <input type="checkbox" checked={ducking} onChange={(e) => setDucking(e.target.checked)} />
                                启用 BGM 自动闪避 (Ducking)
                            </label>
                            <label className="inline-flex items-center gap-1.5">
                                <input type="checkbox" checked={loudnorm} onChange={(e) => setLoudnorm(e.target.checked)} />
                                启用 EBU R128 响度归一 (loudnorm)
                            </label>
                            <label className="inline-flex items-center gap-2">
                                <Volume2 className="h-3.5 w-3.5 text-zinc-500" />
                                BGM 电平
                                <input
                                    type="range"
                                    min={0.1}
                                    max={1.2}
                                    step={0.05}
                                    value={bgmVolume}
                                    onChange={(e) => setBgmVolume(Number(e.target.value))}
                                    className="w-24"
                                />
                            </label>
                        </div>
                        <button
                            onClick={() => void runMix()}
                            disabled={mixing}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-60"
                        >
                            {mixing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <AudioLines className="h-3.5 w-3.5" />}
                            执行本地多轨混音
                        </button>
                    </div>

                    {mixJobs.length > 0 && (
                        <div className="space-y-2 pt-2">
                            <div className="text-xs font-semibold text-zinc-700">最近混音成品（自动入库，合片台可直接调用）</div>
                            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                                {mixJobs.slice(0, 4).map((j) => (
                                    <div key={j.id} className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 text-xs">
                                        <div className="flex items-center justify-between">
                                            <span className="font-semibold text-zinc-900">{j.title}</span>
                                            <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700">
                                                <CheckCircle2 className="h-3 w-3" />
                                                {j.duckingEnabled ? "闪避" : ""} {j.loudnormEnabled ? "R128" : ""}
                                            </span>
                                        </div>
                                        {j.outputUrl && <audio src={j.outputUrl} controls className="mt-2 h-8 w-full" />}
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </section>

                {/* 可替换 TTS 配音 + ASR 自动字幕工作区 */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <section className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-4">
                        <h2 className="inline-flex items-center gap-1.5 text-sm font-semibold text-zinc-950">
                            <Mic className="h-4 w-4 text-violet-600" />
                            可替换 TTS 配音生成
                        </h2>
                        <textarea
                            rows={2}
                            value={ttsText}
                            onChange={(e) => setTtsText(e.target.value)}
                            className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-xs"
                        />
                        <div className="flex items-center justify-between gap-2">
                            <select
                                value={ttsVoice}
                                onChange={(e) => setTtsVoice(e.target.value)}
                                className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs"
                            >
                                <option value="zh-CN-female">中文女声 · 悬疑叙事</option>
                                <option value="zh-CN-male">中文男声 · 低沉旁白</option>
                                <option value="alloy">Alloy (OpenAI 兼容音色)</option>
                            </select>
                            <button
                                onClick={() => void runTts()}
                                disabled={ttsRunning}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-950 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-800"
                            >
                                {ttsRunning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                                生成配音并入库
                            </button>
                        </div>
                    </section>

                    <section className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-4">
                        <h2 className="inline-flex items-center gap-1.5 text-sm font-semibold text-zinc-950">
                            <FileAudio className="h-4 w-4 text-emerald-600" />
                            ASR 语音转时间轴字幕
                        </h2>
                        <div className="flex items-center gap-2">
                            <select
                                value={asrAssetId}
                                onChange={(e) => setAsrAssetId(e.target.value)}
                                className="flex-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-xs"
                            >
                                <option value="">选择需要识别的音频资产...</option>
                                {tracks.map((t) => (
                                    <option key={t.id} value={t.assetId}>{t.title}</option>
                                ))}
                            </select>
                            <button
                                onClick={() => void runAsr()}
                                disabled={asrRunning || !asrAssetId}
                                className="rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                            >
                                {asrRunning ? "识别中..." : "提取字幕"}
                            </button>
                        </div>
                        {asrResult.length > 0 && (
                            <div className="space-y-1 rounded-xl bg-zinc-50 p-2.5 text-xs">
                                {asrResult.map((c, idx) => (
                                    <div key={idx} className="flex items-center gap-2">
                                        <span className="font-mono text-[11px] text-zinc-500">
                                            {c.start.toFixed(1)}s - {c.end.toFixed(1)}s
                                        </span>
                                        <span className="text-zinc-800">{c.text}</span>
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>
                </div>

                {/* 音源库列表（带版权来源标签） */}
                <section className="space-y-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                        {Object.entries(kindLabel).map(([k, label]) => (
                            <button
                                key={k}
                                onClick={() => setKindFilter(k)}
                                className={`rounded-full border px-3 py-1 text-xs font-medium ${
                                    kindFilter === k ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-200 bg-white text-zinc-700"
                                }`}
                            >
                                {label}
                            </button>
                        ))}
                    </div>

                    <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                        {tracks.map((t) => {
                            const lic = LICENSE_LABELS[t.licenseStatus] ?? LICENSE_LABELS.unknown;
                            return (
                                <div key={t.id} className="rounded-2xl border border-zinc-200 bg-white p-4 text-xs">
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="rounded bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700">
                                            {kindLabel[t.kind] || t.kind} · {t.durationSec.toFixed(1)}s
                                        </span>
                                        <span className={`rounded-full border px-2 py-0.5 text-[10px] ${lic.color}`}>{lic.label}</span>
                                    </div>
                                    <h3 className="mt-2 font-semibold text-zinc-950">{t.title}</h3>
                                    <div className="mt-1 text-[11px] text-zinc-500">
                                        {t.mood} · {t.sceneTag} · 来源：{t.sourceAttribution}
                                    </div>
                                    <audio src={t.assetUrl} controls className="mt-3 h-8 w-full" />
                                </div>
                            );
                        })}
                    </div>
                </section>
            </div>
        </div>
    );
}
