import {
    classifyThrownError,
    mapProviderHttpError,
    translateImageRequest,
    translateVideoRequest,
    usesMuse2ApiVideoSchema,
} from "./translator.js";
import {
    ProviderError,
    type ImageGenerationRequest,
    type ImageGenerationResult,
    type ProviderAdapter,
    type ProviderCapabilities,
    type SingleProviderConfig,
    type SpeechGenerationRequest,
    type SpeechGenerationResult,
    type TextGenerationRequest,
    type TextGenerationResult,
    type TranscriptionRequest,
    type TranscriptionResult,
    type VideoGenerationRequest,
    type VideoTaskHandle,
} from "./types.js";

function normalizeBaseUrl(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/, "");
    return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

export class OpenAICompatibleProvider implements ProviderAdapter {
    readonly id = "openai-compatible";
    readonly kind = "openai-compatible" as const;
    private cachedCapabilities: ProviderCapabilities | null = null;

    constructor(private readonly config: SingleProviderConfig) {}

    get name(): string {
        return this.config.name || "OpenAI / Muse 兼容单账号端点";
    }

    private headers(idempotencyKey?: string, extra?: Record<string, string>): Record<string, string> {
        const h: Record<string, string> = { ...extra };
        if (this.config.apiKey?.trim()) {
            h.Authorization = `Bearer ${this.config.apiKey.trim()}`;
        }
        if (idempotencyKey) {
            h["Idempotency-Key"] = idempotencyKey;
            h["X-Idempotency-Key"] = idempotencyKey;
        }
        return h;
    }

    private endpoint(subPath: string): string {
        return `${normalizeBaseUrl(this.config.baseUrl)}/${subPath.replace(/^\/+/, "")}`;
    }

    async probeCapabilities(): Promise<ProviderCapabilities> {
        const now = new Date().toISOString();
        const overrides = this.config.capabilityOverrides ?? {};
        const fallbackDegraded = (probeMessage: string): ProviderCapabilities => ({
            chat: false,
            images: false,
            videos: false,
            audioTts: false,
            audioAsr: false,
            multipartVideo: false,
            firstLastFrame: false,
            multiReferenceImage: false,
            imageTagFormat: "both",
            multipleN: false,
            nativeSeconds: false,
            nativeSize: false,
            nativeSeed: false,
            asyncVideoPolling: false,
            models: [],
            probedAt: now,
            healthy: false,
            mode: "degraded_readonly",
            probeMessage,
            ...overrides,
        });

        try {
            const res = await fetch(this.endpoint("models"), {
                method: "GET",
                headers: this.headers(),
                signal: AbortSignal.timeout(8_000),
            });
            if (!res.ok) {
                const body = await res.text().catch(() => "");
                const mapped = mapProviderHttpError(res.status, body);
                this.cachedCapabilities = fallbackDegraded(`${mapped.category}: ${mapped.message}`);
                return this.cachedCapabilities;
            }
            const data = (await res.json()) as {
                data?: Array<{ id?: string; capabilities?: Record<string, unknown>; x_capabilities?: Record<string, unknown> }>;
                capabilities?: Record<string, unknown>;
                x_capabilities?: Record<string, unknown>;
            };
            const models = (data.data ?? []).map((m) => String(m.id ?? "")).filter(Boolean);
            const lowerModels = models.map((m) => m.toLowerCase());
            const hasVideoModel = lowerModels.some((m) => /video|muse|veo|sora|kling|runway|seedance|minimax/.test(m));
            const hasImageModel = lowerModels.some((m) => /image|flux|dall|muse|seedream|gpt-image|banana/.test(m)) || models.length > 0;
            const hasTtsModel = lowerModels.some((m) => /tts|speech|voice/.test(m));
            const hasAsrModel = lowerModels.some((m) => /whisper|transcribe|asr/.test(m));
            // 兼容标准 capabilities 与 muse2api 返回的 x_capabilities
            const serverCaps = (data.capabilities ?? data.x_capabilities ?? data.data?.[0]?.capabilities ?? data.data?.[0]?.x_capabilities ?? {}) as Record<string, unknown>;
            const forcedCompatEndpoint = this.config.driverMode === "compat_endpoint";

            // 尾帧能力语义：
            // - 上游明确 last_frame: true / nativeLastFrame: true -> 原生 last_frame 原样透传
            // - 上游明确 muse2api: true 或 last_frame: false / nativeLastFrame: false -> muse2api 兼容模式（尾帧追加为 images 最后参考图 + 提示词尾帧说明）
            const nativeLastFrame = forcedCompatEndpoint
                ? false
                : typeof serverCaps.nativeLastFrame === "boolean"
                    ? serverCaps.nativeLastFrame
                    : typeof serverCaps.last_frame === "boolean"
                      ? serverCaps.last_frame
                      : typeof serverCaps.muse2api === "boolean" && serverCaps.muse2api
                        ? false
                        : typeof serverCaps.firstLastFrame === "boolean"
                          ? serverCaps.firstLastFrame
                          : hasVideoModel;
            const muse2apiCompat = forcedCompatEndpoint
                ? true
                : typeof serverCaps.muse2api === "boolean"
                    ? serverCaps.muse2api
                    : serverCaps.last_frame === false || serverCaps.nativeLastFrame === false;

            const caps: ProviderCapabilities = {
                chat: true,
                images: hasImageModel,
                videos: hasVideoModel || Boolean(serverCaps.videos),
                audioTts: hasTtsModel || Boolean(serverCaps.audioTts),
                audioAsr: hasAsrModel || Boolean(serverCaps.audioAsr),
                multipartVideo: typeof serverCaps.multipartVideo === "boolean" ? serverCaps.multipartVideo : true,
                firstLastFrame: typeof serverCaps.firstLastFrame === "boolean" ? serverCaps.firstLastFrame : hasVideoModel || nativeLastFrame || muse2apiCompat,
                nativeLastFrame,
                muse2apiCompat,
                multiReferenceImage: typeof serverCaps.multiReferenceImage === "boolean" ? serverCaps.multiReferenceImage : true,
                imageTagFormat: (serverCaps.imageTagFormat as ProviderCapabilities["imageTagFormat"]) ?? "both",
                multipleN: typeof serverCaps.multipleN === "boolean" ? serverCaps.multipleN : true,
                nativeSeconds: typeof serverCaps.nativeSeconds === "boolean" ? serverCaps.nativeSeconds : hasVideoModel,
                nativeSize: typeof serverCaps.nativeSize === "boolean" ? serverCaps.nativeSize : true,
                nativeSeed: typeof serverCaps.nativeSeed === "boolean" ? serverCaps.nativeSeed : false,
                asyncVideoPolling: typeof serverCaps.asyncVideoPolling === "boolean" ? serverCaps.asyncVideoPolling : hasVideoModel,
                models,
                probedAt: now,
                healthy: true,
                mode: "normal",
                probeMessage: `已连通 ${this.config.baseUrl}，探测到 ${models.length} 个可用模型。`,
                ...overrides,
            };
            // 显式驱动模式优先于探测结果和 capability override：compat_endpoint
            // 永远使用 image/images/video_mode 适配，尾帧只是最后一张参考图。
            if (forcedCompatEndpoint) {
                caps.muse2apiCompat = true;
                caps.nativeLastFrame = false;
                caps.firstLastFrame = true;
            }
            this.cachedCapabilities = caps;
            return caps;
        } catch (error) {
            const info = classifyThrownError(error);
            this.cachedCapabilities = fallbackDegraded(info.message);
            return this.cachedCapabilities;
        }
    }

    private async ensureCapabilities(): Promise<ProviderCapabilities> {
        return this.cachedCapabilities ?? this.probeCapabilities();
    }

    async generateText(req: TextGenerationRequest): Promise<TextGenerationResult> {
        const model = req.model || this.config.defaultChatModel || "gpt-4o-mini";
        const messages: Array<{ role: string; content: string }> = [];
        if (req.systemPrompt) messages.push({ role: "system", content: req.systemPrompt });
        messages.push({ role: "user", content: req.prompt });

        const body: Record<string, unknown> = {
            model,
            messages,
            temperature: req.temperature ?? 0.7,
        };
        if (req.jsonMode) {
            body.response_format = { type: "json_object" };
        }

        const res = await fetch(this.endpoint("chat/completions"), {
            method: "POST",
            headers: this.headers(req.idempotencyKey, { "Content-Type": "application/json" }),
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(req.timeoutMs ?? 90_000),
        });
        if (!res.ok) throw mapProviderHttpError(res.status, await res.text().catch(() => ""));
        const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const text = json.choices?.[0]?.message?.content;
        if (typeof text !== "string") {
            throw new ProviderError("protocol", "上游 /v1/chat/completions 返回结构缺少 choices[0].message.content。");
        }
        return { text, model, degradations: [] };
    }

    async generateImages(req: ImageGenerationRequest): Promise<ImageGenerationResult> {
        const caps = await this.ensureCapabilities();
        const translated = translateImageRequest(req, caps);
        const model = req.model || this.config.defaultImageModel || "muse-image-1";

        let res: Response;
        if (translated.references.length > 0) {
            const form = new FormData();
            form.set("model", model);
            form.set("prompt", translated.effectivePrompt);
            form.set("n", String(translated.n));
            form.set("size", translated.size);
            form.set("response_format", "b64_json");
            if (translated.seed !== undefined) form.set("seed", String(translated.seed));
            translated.references.forEach((ref, i) => {
                const ext = ref.mimeType.includes("png") ? "png" : "jpg";
                form.append("image[]", new Blob([new Uint8Array(ref.buffer)], { type: ref.mimeType }), `ref_${i + 1}.${ext}`);
            });
            res = await fetch(this.endpoint("images/edits"), {
                method: "POST",
                headers: this.headers(req.idempotencyKey),
                body: form,
                signal: AbortSignal.timeout(120_000),
            });
        } else {
            const payload: Record<string, unknown> = {
                model,
                prompt: translated.effectivePrompt,
                n: translated.n,
                size: translated.size,
                response_format: "b64_json",
            };
            if (translated.seed !== undefined) payload.seed = translated.seed;
            res = await fetch(this.endpoint("images/generations"), {
                method: "POST",
                headers: this.headers(req.idempotencyKey, { "Content-Type": "application/json" }),
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(120_000),
            });
        }

        if (!res.ok) throw mapProviderHttpError(res.status, await res.text().catch(() => ""));
        const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
        const items = json.data ?? [];
        if (items.length === 0) {
            throw new ProviderError("protocol", "上游图片接口未返回 data 列表。");
        }

        const images: ImageGenerationResult["images"] = [];
        for (const item of items) {
            if (item.b64_json) {
                images.push({ buffer: Buffer.from(item.b64_json, "base64"), mimeType: "image/png" });
            } else if (item.url) {
                const dl = await fetch(item.url, { signal: AbortSignal.timeout(60_000) });
                if (!dl.ok) throw mapProviderHttpError(dl.status, "下载上游返回图片失败");
                const mime = dl.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
                images.push({ buffer: Buffer.from(await dl.arrayBuffer()), mimeType: mime });
            }
        }

        return {
            images,
            model,
            effectivePrompt: translated.effectivePrompt,
            degradations: translated.degradations,
        };
    }

    async createVideoTask(req: VideoGenerationRequest): Promise<VideoTaskHandle> {
        const caps = await this.ensureCapabilities();
        const translated = translateVideoRequest(req, caps);
        const model = req.model || this.config.defaultVideoModel || "muse-video-2";
        const muse2apiSchema = usesMuse2ApiVideoSchema(caps);
        // muse2api 兼容通道的续接链（videos/audios 数组）通过 JSON data-url 透传；multipart 分支不携带这两个字段
        const hasInputVideos = Boolean(req.inputVideos && req.inputVideos.length > 0);
        const hasInputAudios = Boolean(req.inputAudios && req.inputAudios.length > 0);
        if (muse2apiSchema && (hasInputVideos || hasInputAudios) && translated.useMultipart) {
            translated.useMultipart = false;
            translated.degradations.push({
                param: hasInputVideos ? "videos" : "audios",
                requested: hasInputVideos ? req.inputVideos!.length : req.inputAudios!.length,
                applied: "json_data_url",
                reason: "续接链需要透传上一镜成片 videos[] 与声线参考 audios[]，已从 multipart 切换为 JSON data-url 请求以确保字段送达。",
            });
        }

        let res: Response;
        if (translated.useMultipart) {
            const form = new FormData();
            form.set("model", model);
            form.set("prompt", translated.effectivePrompt);
            if (translated.seconds !== undefined) form.set("seconds", String(translated.seconds));
            if (translated.size) form.set("size", translated.size);
            if (translated.seed !== undefined) form.set("seed", String(translated.seed));
            if (muse2apiSchema) {
                // muse2api 兼容：仅使用 image（首帧）/ images（有序参考图，尾帧在最后）/ video_mode
                if (translated.videoMode) form.set("video_mode", translated.videoMode);
                if (translated.firstFrame) {
                    form.append("image", new Blob([new Uint8Array(translated.firstFrame.buffer)], { type: translated.firstFrame.mimeType }), "first_frame.png");
                }
                translated.references.forEach((ref, i) => {
                    form.append("images", new Blob([new Uint8Array(ref.buffer)], { type: ref.mimeType }), `ref_${i + 1}.png`);
                });
            } else {
                if (translated.firstFrame) {
                    form.append("first_frame", new Blob([new Uint8Array(translated.firstFrame.buffer)], { type: translated.firstFrame.mimeType }), "first_frame.png");
                }
                if (translated.lastFrame) {
                    form.append("last_frame", new Blob([new Uint8Array(translated.lastFrame.buffer)], { type: translated.lastFrame.mimeType }), "last_frame.png");
                }
                translated.references.forEach((ref, i) => {
                    form.append("image[]", new Blob([new Uint8Array(ref.buffer)], { type: ref.mimeType }), `ref_${i + 1}.png`);
                });
            }
            res = await fetch(this.endpoint("videos"), {
                method: "POST",
                headers: this.headers(req.idempotencyKey),
                body: form,
                signal: AbortSignal.timeout(120_000),
            });
        } else {
            const payload: Record<string, unknown> = {
                model,
                prompt: translated.effectivePrompt,
            };
            if (translated.seconds !== undefined) payload.seconds = translated.seconds;
            if (translated.size) payload.size = translated.size;
            if (translated.seed !== undefined) payload.seed = translated.seed;
            if (muse2apiSchema) {
                // muse2api 兼容：image=首帧，images=有序参考图（尾帧在最后），videos/video_mode 可选
                if (translated.videoMode) payload.video_mode = translated.videoMode;
                if (req.inputVideos && req.inputVideos.length > 0) payload.videos = req.inputVideos;
                if (req.inputAudios && req.inputAudios.length > 0) payload.audios = req.inputAudios;
                if (translated.firstFrame) {
                    payload.image = `data:${translated.firstFrame.mimeType};base64,${translated.firstFrame.buffer.toString("base64")}`;
                }
                if (translated.references.length > 0) {
                    payload.images = translated.references.map((r) => `data:${r.mimeType};base64,${r.buffer.toString("base64")}`);
                }
            } else {
                if (translated.firstFrame) {
                    payload.first_frame = `data:${translated.firstFrame.mimeType};base64,${translated.firstFrame.buffer.toString("base64")}`;
                }
                if (translated.lastFrame) {
                    payload.last_frame = `data:${translated.lastFrame.mimeType};base64,${translated.lastFrame.buffer.toString("base64")}`;
                }
                if (translated.references.length > 0) {
                    payload.image = translated.references.map((r) => `data:${r.mimeType};base64,${r.buffer.toString("base64")}`);
                }
            }
            res = await fetch(this.endpoint("videos"), {
                method: "POST",
                headers: this.headers(req.idempotencyKey, { "Content-Type": "application/json" }),
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(120_000),
            });
        }

        if (!res.ok) throw mapProviderHttpError(res.status, await res.text().catch(() => ""));
        const json = (await res.json()) as {
            id?: string;
            status?: string;
            progress?: number;
            url?: string;
            video_url?: string;
            b64_json?: string;
        };
        const upstreamTaskId = String(json.id ?? req.idempotencyKey);
        const rawStatus = (json.status ?? "queued").toLowerCase();
        const status: VideoTaskHandle["status"] =
            rawStatus === "completed" || rawStatus === "succeeded"
                ? "completed"
                : rawStatus === "failed"
                  ? "failed"
                  : rawStatus === "cancelled"
                    ? "cancelled"
                    : rawStatus === "in_progress" || rawStatus === "processing"
                      ? "processing"
                      : "queued";

        let videoBuffer: Buffer | undefined;
        if (json.b64_json) {
            videoBuffer = Buffer.from(json.b64_json, "base64");
        } else if (status === "completed" && (json.url || json.video_url)) {
            const dl = await fetch(json.url ?? json.video_url!, { signal: AbortSignal.timeout(90_000) });
            if (dl.ok) videoBuffer = Buffer.from(await dl.arrayBuffer());
        }

        return {
            upstreamTaskId,
            status,
            progress: json.progress ?? (status === "completed" ? 100 : 15),
            model,
            effectivePrompt: translated.effectivePrompt,
            degradations: translated.degradations,
            videoBuffer,
            mimeType: "video/mp4",
            videoUrl: json.url ?? json.video_url,
        };
    }

    async pollVideoTask(upstreamTaskId: string): Promise<VideoTaskHandle> {
        const res = await fetch(this.endpoint(`videos/${encodeURIComponent(upstreamTaskId)}`), {
            method: "GET",
            headers: this.headers(),
            signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) throw mapProviderHttpError(res.status, await res.text().catch(() => ""));
        const json = (await res.json()) as {
            id?: string;
            status?: string;
            progress?: number;
            model?: string;
            url?: string;
            video_url?: string;
            error?: { message?: string };
        };
        const rawStatus = (json.status ?? "processing").toLowerCase();
        const status: VideoTaskHandle["status"] =
            rawStatus === "completed" || rawStatus === "succeeded"
                ? "completed"
                : rawStatus === "failed"
                  ? "failed"
                  : rawStatus === "cancelled"
                    ? "cancelled"
                    : "processing";

        let videoBuffer: Buffer | undefined;
        if (status === "completed") {
            const contentUrl = json.url ?? json.video_url ?? this.endpoint(`videos/${encodeURIComponent(upstreamTaskId)}/content`);
            const dl = await fetch(contentUrl, { headers: this.headers(), signal: AbortSignal.timeout(120_000) });
            if (dl.ok) videoBuffer = Buffer.from(await dl.arrayBuffer());
        }
        return {
            upstreamTaskId,
            status,
            progress: json.progress ?? (status === "completed" ? 100 : 50),
            model: json.model || this.config.defaultVideoModel,
            effectivePrompt: "",
            degradations: [],
            videoBuffer,
            mimeType: "video/mp4",
            videoUrl: json.url ?? json.video_url,
            errorMessage: json.error?.message,
        };
    }

    async cancelVideoTask(upstreamTaskId: string): Promise<boolean> {
        const res = await fetch(this.endpoint(`videos/${encodeURIComponent(upstreamTaskId)}`), {
            method: "DELETE",
            headers: this.headers(),
            signal: AbortSignal.timeout(15_000),
        }).catch(() => null);
        return Boolean(res && res.ok);
    }

    async generateSpeech(req: SpeechGenerationRequest): Promise<SpeechGenerationResult> {
        const model = req.model || this.config.defaultTtsModel || "tts-1";
        const format = req.format ?? "mp3";
        const res = await fetch(this.endpoint("audio/speech"), {
            method: "POST",
            headers: this.headers(req.idempotencyKey, { "Content-Type": "application/json" }),
            body: JSON.stringify({
                model,
                input: req.text,
                voice: req.voice || "alloy",
                speed: req.speed ?? 1,
                response_format: format,
            }),
            signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) throw mapProviderHttpError(res.status, await res.text().catch(() => ""));
        const buffer = Buffer.from(await res.arrayBuffer());
        const mimeType = format === "wav" ? "audio/wav" : "audio/mpeg";
        return { buffer, mimeType, durationSec: Math.max(1, req.text.length / 6), model, degradations: [] };
    }

    async transcribeAudio(req: TranscriptionRequest): Promise<TranscriptionResult> {
        const model = req.model || this.config.defaultAsrModel || "whisper-1";
        const form = new FormData();
        form.set("model", model);
        form.set("response_format", "verbose_json");
        if (req.language) form.set("language", req.language);
        form.append("file", new Blob([new Uint8Array(req.audioBuffer)], { type: req.mimeType }), req.filename);

        const res = await fetch(this.endpoint("audio/transcriptions"), {
            method: "POST",
            headers: this.headers(req.idempotencyKey),
            body: form,
            signal: AbortSignal.timeout(90_000),
        });
        if (!res.ok) throw mapProviderHttpError(res.status, await res.text().catch(() => ""));
        const json = (await res.json()) as {
            text?: string;
            segments?: Array<{ start?: number; end?: number; text?: string }>;
        };
        const cues = (json.segments ?? []).map((seg) => ({
            start: Number(seg.start ?? 0),
            end: Number(seg.end ?? 2),
            text: String(seg.text ?? "").trim(),
        })).filter((c) => c.text.length > 0);
        return {
            text: json.text ?? cues.map((c) => c.text).join(" "),
            cues,
            model,
            degradations: [],
        };
    }
}
