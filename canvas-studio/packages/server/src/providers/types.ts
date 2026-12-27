import { z } from "zod";

export type ProviderErrorCategory =
    | "auth"
    | "quota"
    | "protocol"
    | "content"
    | "network"
    | "validation";

export class ProviderError extends Error {
    constructor(
        readonly category: ProviderErrorCategory,
        message: string,
        readonly httpStatus?: number,
        readonly detail?: string,
    ) {
        super(message);
        this.name = "ProviderError";
    }
}

export interface DegradationNotice {
    param: string;
    requested: unknown;
    applied: unknown;
    reason: string;
}

export interface ProviderCapabilities {
    chat: boolean;
    images: boolean;
    videos: boolean;
    audioTts: boolean;
    audioAsr: boolean;
    multipartVideo: boolean;
    firstLastFrame: boolean;
    /** 上游是否原生支持 last_frame 字段；false 表示 muse2api 兼容协议（尾帧需参考图适配） */
    nativeLastFrame?: boolean;
    /** 是否为 muse2api 兼容端点（image / images / videos / video_mode，无 first_frame / last_frame） */
    muse2apiCompat?: boolean;
    multiReferenceImage: boolean;
    imageTagFormat: "@Image1" | "[图1]" | "both";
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

export interface ReferenceImageInput {
    assetId?: string;
    label?: string;
    mimeType: string;
    buffer: Buffer;
}

export interface TextGenerationRequest {
    model?: string;
    systemPrompt?: string;
    prompt: string;
    temperature?: number;
    jsonMode?: boolean;
    idempotencyKey: string;
    /** 覆盖默认 90s 超时（对话助手用短超时，避免网关卡住） */
    timeoutMs?: number;
}

export interface TextGenerationResult {
    text: string;
    model: string;
    degradations: DegradationNotice[];
}

export interface ImageGenerationRequest {
    model?: string;
    prompt: string;
    n?: number;
    size?: string;
    aspectRatio?: string;
    seed?: number;
    references?: ReferenceImageInput[];
    idempotencyKey: string;
}

export interface ImageGenerationResult {
    images: Array<{ buffer: Buffer; mimeType: string; width?: number; height?: number }>;
    model: string;
    effectivePrompt: string;
    degradations: DegradationNotice[];
}

export interface VideoGenerationRequest {
    model?: string;
    prompt: string;
    seconds?: number;
    size?: string;
    aspectRatio?: string;
    seed?: number;
    firstFrame?: ReferenceImageInput;
    lastFrame?: ReferenceImageInput;
    references?: ReferenceImageInput[];
    /** muse2api 兼容视频模式：extend 延长 / edit 编辑（仅 muse2api 兼容端点发送） */
    videoMode?: "extend" | "edit";
    /** 可选输入视频（data URL 或视频链接），配合 video_mode: "extend" 做续接 */
    inputVideos?: string[];
    /** 可选输入音频参考（data URL，muse2api 兼容通道的 audios 字段），用于上一镜声线/音色/环境音延续 */
    inputAudios?: string[];
    idempotencyKey: string;
}

export interface VideoTaskHandle {
    upstreamTaskId: string;
    status: "queued" | "processing" | "completed" | "failed" | "cancelled";
    progress: number;
    model: string;
    effectivePrompt: string;
    degradations: DegradationNotice[];
    videoBuffer?: Buffer;
    mimeType?: string;
    videoUrl?: string;
    errorCategory?: ProviderErrorCategory;
    errorMessage?: string;
}

export interface SpeechGenerationRequest {
    model?: string;
    text: string;
    voice?: string;
    speed?: number;
    format?: "wav" | "mp3";
    idempotencyKey: string;
}

export interface SpeechGenerationResult {
    buffer: Buffer;
    mimeType: string;
    durationSec: number;
    model: string;
    degradations: DegradationNotice[];
}

export interface TranscriptionRequest {
    model?: string;
    audioBuffer: Buffer;
    mimeType: string;
    filename: string;
    language?: string;
    idempotencyKey: string;
}

export interface SubtitleCue {
    start: number;
    end: number;
    text: string;
    speaker?: string;
}

export interface TranscriptionResult {
    text: string;
    cues: SubtitleCue[];
    model: string;
    degradations: DegradationNotice[];
}

export interface ProviderAdapter {
    readonly id: string;
    readonly name: string;
    readonly kind: "mock" | "openai-compatible";
    probeCapabilities(): Promise<ProviderCapabilities>;
    generateText(req: TextGenerationRequest): Promise<TextGenerationResult>;
    generateImages(req: ImageGenerationRequest): Promise<ImageGenerationResult>;
    createVideoTask(req: VideoGenerationRequest): Promise<VideoTaskHandle>;
    pollVideoTask(upstreamTaskId: string): Promise<VideoTaskHandle>;
    cancelVideoTask(upstreamTaskId: string): Promise<boolean>;
    generateSpeech(req: SpeechGenerationRequest): Promise<SpeechGenerationResult>;
    transcribeAudio(req: TranscriptionRequest): Promise<TranscriptionResult>;
}

export const singleProviderConfigSchema = z.object({
    activeProviderId: z.enum(["mock", "openai-compatible"]).default("mock"),
    driverMode: z.enum(["protocol", "compat_endpoint"]).default("protocol"),
    name: z.string().trim().min(1).max(80).default("自定义 OpenAI / Muse 兼容端点"),
    baseUrl: z.string().trim().default("http://127.0.0.1:8000/v1"),
    apiKey: z.string().optional(),
    defaultChatModel: z.string().trim().default("gpt-4o-mini"),
    defaultImageModel: z.string().trim().default("muse-image-1"),
    defaultVideoModel: z.string().trim().default("muse-video-2"),
    defaultTtsModel: z.string().trim().default("tts-1"),
    defaultAsrModel: z.string().trim().default("whisper-1"),
    /** 可选覆盖探测到的能力，便于测试降级提示或适配特定自建端点 */
    capabilityOverrides: z
        .object({
            multipartVideo: z.boolean().optional(),
            firstLastFrame: z.boolean().optional(),
            nativeLastFrame: z.boolean().optional(),
            muse2apiCompat: z.boolean().optional(),
            multiReferenceImage: z.boolean().optional(),
            imageTagFormat: z.enum(["@Image1", "[图1]", "both"]).optional(),
            multipleN: z.boolean().optional(),
            nativeSeconds: z.boolean().optional(),
            nativeSize: z.boolean().optional(),
            nativeSeed: z.boolean().optional(),
        })
        .optional(),
    ttsProvider: z
        .object({
            mode: z.enum(["inherit", "mock", "openai-compatible"]).default("inherit"),
            baseUrl: z.string().trim().optional(),
            apiKey: z.string().optional(),
            model: z.string().trim().optional(),
            defaultVoice: z.string().trim().default("alloy"),
        })
        .optional(),
    asrProvider: z
        .object({
            mode: z.enum(["inherit", "mock", "openai-compatible"]).default("inherit"),
            baseUrl: z.string().trim().optional(),
            apiKey: z.string().optional(),
            model: z.string().trim().optional(),
        })
        .optional(),
});

export type SingleProviderConfig = z.infer<typeof singleProviderConfigSchema>;
