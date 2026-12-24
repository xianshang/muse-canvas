import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rm, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { translateImageRequest, translateVideoRequest } from "./translator.js";
import type {
    ImageGenerationRequest,
    ImageGenerationResult,
    ProviderAdapter,
    ProviderCapabilities,
    SpeechGenerationRequest,
    SpeechGenerationResult,
    TextGenerationRequest,
    TextGenerationResult,
    TranscriptionRequest,
    TranscriptionResult,
    VideoGenerationRequest,
    VideoTaskHandle,
} from "./types.js";

function crc32(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
        crc ^= buf[i];
        for (let j = 0; j < 8; j += 1) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** 生成带有确定性渐变色板与几何构图的真实 PNG 图片，用于离线/零 Key 演示与契约测试。 */
export function renderSyntheticPng(seedText: string, width = 320, height = 180): Buffer {
    const hash = createHash("sha256").update(seedText).digest();
    const r1 = 30 + (hash[0] % 160);
    const g1 = 40 + (hash[1] % 160);
    const b1 = 60 + (hash[2] % 170);
    const r2 = 20 + (hash[3] % 140);
    const g2 = 60 + (hash[4] % 160);
    const b2 = 90 + (hash[5] % 150);

    const raw = Buffer.alloc((width * 4 + 1) * height);
    for (let y = 0; y < height; y += 1) {
        const rowStart = y * (width * 4 + 1);
        raw[rowStart] = 0;
        const ty = y / Math.max(1, height - 1);
        for (let x = 0; x < width; x += 1) {
            const tx = x / Math.max(1, width - 1);
            const px = rowStart + 1 + x * 4;
            const cx = x - width * 0.5;
            const cy = y - height * 0.45;
            const dist = Math.sqrt(cx * cx + cy * cy);
            const ring = dist < Math.min(width, height) * 0.28 ? 35 : 0;
            const grid = x % 40 === 0 || y % 40 === 0 ? 18 : 0;
            raw[px] = Math.min(255, Math.round(r1 * (1 - tx) + r2 * tx + ring + grid));
            raw[px + 1] = Math.min(255, Math.round(g1 * (1 - ty) + g2 * ty + ring));
            raw[px + 2] = Math.min(255, Math.round(b1 * (1 - (tx + ty) / 2) + b2 * ((tx + ty) / 2) + ring));
            raw[px + 3] = 255;
        }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk("IHDR", ihdr),
        pngChunk("IDAT", deflateSync(raw, { level: 3 })),
        pngChunk("IEND", Buffer.alloc(0)),
    ]);
}

function runFfmpeg(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
        const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        proc.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
        proc.once("error", reject);
        proc.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg mock failed (${code}): ${stderr.slice(-400)}`))));
    });
}

async function generateSyntheticMp4(seedText: string, width: number, height: number, seconds: number): Promise<Buffer> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-mock-vid-"));
    try {
        const out = path.join(dir, "clip.mp4");
        const hash = createHash("sha256").update(seedText).digest();
        const freq = 260 + (hash[0] % 340);
        const colorHex = `${(40 + (hash[1] % 140)).toString(16).padStart(2, "0")}${(50 + (hash[2] % 140)).toString(16).padStart(2, "0")}${(70 + (hash[3] % 150)).toString(16).padStart(2, "0")}`;
        const dur = Math.max(1, Math.min(8, seconds));
        await runFfmpeg([
            "-y",
            "-f", "lavfi", "-i", `color=c=0x${colorHex}:s=${width}x${height}:r=24:d=${dur},drawbox=x=iw*0.1:y=ih*0.1:w=iw*0.8:h=ih*0.8:color=white@0.25:t=4`,
            "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=${dur}`,
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-shortest", "-movflags", "+faststart",
            out,
        ]);
        return await readFile(out);
    } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
}

async function generateSyntheticWav(text: string, durationSec: number): Promise<Buffer> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-mock-wav-"));
    try {
        const out = path.join(dir, "speech.wav");
        const hash = createHash("sha256").update(text).digest();
        const baseFreq = 220 + (hash[0] % 220);
        const dur = Math.max(1.2, Math.min(10, durationSec));
        await runFfmpeg([
            "-y",
            "-f", "lavfi",
            "-i", `sine=frequency=${baseFreq}:sample_rate=48000:duration=${dur}`,
            "-af", "tremolo=f=4.5:d=0.6,volume=0.45",
            "-ac", "2",
            out,
        ]);
        return await readFile(out);
    } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
}

export class MockProvider implements ProviderAdapter {
    readonly id = "mock";
    readonly name = "内置本地 Mock Provider（离线联调与契约测试）";
    readonly kind = "mock" as const;

    private readonly videoTasks = new Map<string, VideoTaskHandle>();
    private capabilityOverrides: Partial<ProviderCapabilities> = {};

    constructor(overrides?: Partial<ProviderCapabilities>) {
        if (overrides) this.capabilityOverrides = overrides;
    }

    setCapabilityOverrides(overrides: Partial<ProviderCapabilities>) {
        this.capabilityOverrides = overrides;
    }

    async probeCapabilities(): Promise<ProviderCapabilities> {
        return {
            chat: true,
            images: true,
            videos: true,
            audioTts: true,
            audioAsr: true,
            multipartVideo: true,
            firstLastFrame: true,
            multiReferenceImage: true,
            imageTagFormat: "both",
            multipleN: true,
            nativeSeconds: true,
            nativeSize: true,
            nativeSeed: true,
            asyncVideoPolling: true,
            models: [
                "mock-director-chat",
                "mock-muse-image-1",
                "mock-muse-video-2",
                "mock-tts-zh",
                "mock-whisper-zh",
            ],
            probedAt: new Date().toISOString(),
            healthy: true,
            mode: "normal",
            probeMessage: "内置 Mock Provider 就绪，可零额度离线跑通全链路与契约测试。",
            ...this.capabilityOverrides,
        };
    }

    async generateText(req: TextGenerationRequest): Promise<TextGenerationResult> {
        const model = req.model || "mock-director-chat";
        if (req.jsonMode) {
            return {
                text: JSON.stringify({
                    ok: true,
                    idea: req.prompt.slice(0, 120),
                    note: "mock-structured-response",
                }),
                model,
                degradations: [],
            };
        }
        return {
            text: `【Mock 编剧输出】围绕「${req.prompt.slice(0, 60)}」生成的标准结构化文本。`,
            model,
            degradations: [],
        };
    }

    async generateImages(req: ImageGenerationRequest): Promise<ImageGenerationResult> {
        const caps = await this.probeCapabilities();
        const translated = translateImageRequest(req, caps);
        const [wRaw, hRaw] = translated.size.split("x").map(Number);
        const aspect = wRaw && hRaw ? wRaw / hRaw : 16 / 9;
        const width = aspect < 1 ? 270 : 384;
        const height = aspect < 1 ? 480 : aspect === 1 ? 320 : 216;
        const images = Array.from({ length: translated.n }, (_, i) => ({
            buffer: renderSyntheticPng(`${translated.effectivePrompt}|${translated.seed ?? 0}|${i}|${req.idempotencyKey}`, width, height),
            mimeType: "image/png",
            width,
            height,
        }));
        return {
            images,
            model: req.model || "mock-muse-image-1",
            effectivePrompt: translated.effectivePrompt,
            degradations: translated.degradations,
        };
    }

    async createVideoTask(req: VideoGenerationRequest): Promise<VideoTaskHandle> {
        const caps = await this.probeCapabilities();
        const translated = translateVideoRequest(req, caps);
        const [wRaw, hRaw] = (translated.size ?? "720x1280").split("x").map(Number);
        const isPortrait = (hRaw ?? 1280) > (wRaw ?? 720);
        const width = isPortrait ? 360 : (wRaw === hRaw ? 360 : 640);
        const height = isPortrait ? 640 : 360;
        const duration = translated.seconds ?? 3;
        const upstreamTaskId = `mock_vid_${randomUUID().slice(0, 10)}`;

        const buffer = await generateSyntheticMp4(`${translated.effectivePrompt}|${req.idempotencyKey}`, width, height, Math.min(duration, 3));
        const handle: VideoTaskHandle = {
            upstreamTaskId,
            status: "completed",
            progress: 100,
            model: req.model || "mock-muse-video-2",
            effectivePrompt: translated.effectivePrompt,
            degradations: translated.degradations,
            videoBuffer: buffer,
            mimeType: "video/mp4",
        };
        this.videoTasks.set(upstreamTaskId, handle);
        return handle;
    }

    async pollVideoTask(upstreamTaskId: string): Promise<VideoTaskHandle> {
        const task = this.videoTasks.get(upstreamTaskId);
        if (!task) {
            return {
                upstreamTaskId,
                status: "failed",
                progress: 0,
                model: "mock-muse-video-2",
                effectivePrompt: "",
                degradations: [],
                errorCategory: "protocol",
                errorMessage: `Mock task not found: ${upstreamTaskId}`,
            };
        }
        return task;
    }

    async cancelVideoTask(upstreamTaskId: string): Promise<boolean> {
        const task = this.videoTasks.get(upstreamTaskId);
        if (!task) return false;
        task.status = "cancelled";
        return true;
    }

    async generateSpeech(req: SpeechGenerationRequest): Promise<SpeechGenerationResult> {
        const estDuration = Math.max(1.8, Math.min(8, Math.round((req.text.length / 6) * 10) / 10));
        const buffer = await generateSyntheticWav(req.text, estDuration);
        return {
            buffer,
            mimeType: "audio/wav",
            durationSec: estDuration,
            model: req.model || "mock-tts-zh",
            degradations: [],
        };
    }

    async transcribeAudio(req: TranscriptionRequest): Promise<TranscriptionResult> {
        const cues = [
            { start: 0.2, end: 2.0, text: "雨夜霓虹倒映在湿漉漉的柏油路面上。", speaker: "旁白" },
            { start: 2.2, end: 4.4, text: "主角回头望向暗巷深处，脚步声越来越近。", speaker: "旁白" },
        ];
        return {
            text: cues.map((c) => c.text).join(" "),
            cues,
            model: req.model || "mock-whisper-zh",
            degradations: [],
        };
    }
}
