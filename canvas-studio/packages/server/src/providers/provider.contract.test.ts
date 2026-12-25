import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FsStorage } from "../storage/fs-storage.js";
import { ProviderManager } from "./manager.js";
import { MockProvider } from "./mock-provider.js";
import { OpenAICompatibleProvider } from "./openai-provider.js";
import {
    buildTaggedPrompt,
    mapProviderHttpError,
    translateImageRequest,
    translateVideoRequest,
} from "./translator.js";
import type { ProviderCapabilities } from "./types.js";

test("参数翻译与降级提示：@Image1/[图1] 双写与能力缺失显式降级", () => {
    const tagged = buildTaggedPrompt(
        "雨夜街头女侦探特写",
        [
            { mimeType: "image/png", buffer: Buffer.from([1]), label: "主角林雾" },
            { mimeType: "image/png", buffer: Buffer.from([2]), label: "赛博雨巷" },
        ],
        "both",
    );
    assert.match(tagged.prompt, /@Image1\/\[图1\]/);
    assert.match(tagged.prompt, /@Image2\/\[图2\]/);

    const limitedCaps: ProviderCapabilities = {
        chat: true,
        images: true,
        videos: true,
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
        asyncVideoPolling: true,
        models: ["demo-model"],
        probedAt: new Date().toISOString(),
        healthy: true,
        mode: "normal",
    };

    const imgRes = translateImageRequest(
        {
            prompt: "雨夜霓虹街角",
            n: 3,
            seed: 42,
            size: "1024x1024",
            idempotencyKey: "k-img-tr",
            references: [
                { mimeType: "image/png", buffer: Buffer.from([1]) },
                { mimeType: "image/png", buffer: Buffer.from([2]) },
            ],
        },
        limitedCaps,
    );
    assert.equal(imgRes.n, 1);
    assert.equal(imgRes.seed, undefined);
    assert.equal(imgRes.references.length, 1);
    assert.ok(imgRes.degradations.some((d) => d.param === "n"));
    assert.ok(imgRes.degradations.some((d) => d.param === "seed"));
    assert.ok(imgRes.degradations.some((d) => d.param === "size"));
    assert.ok(imgRes.degradations.some((d) => d.param === "image[]"));

    const vidRes = translateVideoRequest(
        {
            prompt: "镜头推向人物特写",
            seconds: 6,
            size: "1280x720",
            seed: 7,
            idempotencyKey: "k-vid-tr",
            firstFrame: { mimeType: "image/png", buffer: Buffer.from([1]) },
            lastFrame: { mimeType: "image/png", buffer: Buffer.from([2]) },
            references: [{ mimeType: "image/png", buffer: Buffer.from([3]) }],
        },
        limitedCaps,
    );
    assert.equal(vidRes.size, undefined);
    assert.equal(vidRes.seed, undefined);
    assert.equal(vidRes.useMultipart, false);
    assert.equal(vidRes.lastFrame, undefined);
    assert.ok(vidRes.degradations.some((d) => d.param === "seconds"));
    assert.ok(vidRes.degradations.some((d) => d.param === "size"));
    assert.ok(vidRes.degradations.some((d) => d.param === "first_frame/last_frame"));
    assert.ok(vidRes.degradations.some((d) => d.param === "multipart"));
});

test("结构化错误映射：401/429/内容审核/协议变更/503 分类准确", () => {
    assert.equal(mapProviderHttpError(401, "invalid api key").category, "auth");
    assert.equal(mapProviderHttpError(429, "quota exceeded").category, "quota");
    assert.equal(mapProviderHttpError(400, "content_policy_violation safety").category, "content");
    assert.equal(mapProviderHttpError(404, "unsupported endpoint").category, "protocol");
    assert.equal(mapProviderHttpError(503, "gateway timeout").category, "network");
});

test("MockProvider 全契约验证：probe + text + image + video + TTS + ASR", async () => {
    const mock = new MockProvider();
    const caps = await mock.probeCapabilities();
    assert.equal(caps.healthy, true);
    assert.equal(caps.images, true);
    assert.equal(caps.videos, true);

    const text = await mock.generateText({
        prompt: "写一个雨夜赛博朋克短片",
        idempotencyKey: "k-text-1",
    });
    assert.ok(text.text.length > 20);

    const img = await mock.generateImages({
        prompt: "雨夜霓虹街角定妆照",
        n: 1,
        size: "512x512",
        idempotencyKey: "k-img-1",
    });
    assert.equal(img.images.length, 1);
    assert.equal(img.images[0].buffer.subarray(0, 4).toString("hex"), "89504e47");

    const vid = await mock.createVideoTask({
        prompt: "镜头推向赛博女侦探",
        seconds: 2,
        size: "640x360",
        idempotencyKey: "k-vid-1",
    });
    const polled = await mock.pollVideoTask(vid.upstreamTaskId);
    assert.equal(polled.status, "completed");
    assert.ok(polled.videoBuffer && polled.videoBuffer.byteLength > 1000);

    const tts = await mock.generateSpeech({ text: "测试中文配音输出", voice: "zh-CN-female", idempotencyKey: "k-tts-1" });
    assert.equal(tts.buffer.subarray(0, 4).toString("ascii"), "RIFF");

    const asr = await mock.transcribeAudio({
        audioBuffer: tts.buffer,
        filename: "test.wav",
        mimeType: "audio/wav",
        idempotencyKey: "k-asr-1",
    });
    assert.ok(asr.cues.length >= 1);
});

test("OpenAICompatibleProvider 本地兼容 Stub：/v1/models 探测 + Idempotency-Key + 生图 + 429 分类", async () => {
    let seenIdempotencyKey: string | undefined;
    let force429 = false;

    const stub = http.createServer((req, res) => {
        if (req.url === "/v1/models") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: [{ id: "gpt-4o-mini" }, { id: "seedream-4" }, { id: "seedance-2" }] }));
            return;
        }
        if (req.url === "/v1/images/generations") {
            seenIdempotencyKey = req.headers["idempotency-key"] as string | undefined;
            if (force429) {
                res.writeHead(429, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: { message: "rate limit quota exceeded" } }));
                return;
            }
            const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: [{ b64_json: pngB64 }] }));
            return;
        }
        res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
    const port = (stub.address() as { port: number }).port;

    try {
        const provider = new OpenAICompatibleProvider({
            activeProviderId: "openai-compatible",
            driverMode: "protocol",
            name: "本地兼容端 Stub",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: "mock-single-account-token",
            defaultChatModel: "gpt-4o-mini",
            defaultImageModel: "seedream-4",
            defaultVideoModel: "seedance-2",
            defaultTtsModel: "tts-1",
            defaultAsrModel: "whisper-1",
        });

        const caps = await provider.probeCapabilities();
        assert.equal(caps.healthy, true);
        assert.deepEqual(caps.models, ["gpt-4o-mini", "seedream-4", "seedance-2"]);

        const img = await provider.generateImages({
            prompt: "测试生图",
            idempotencyKey: "idem-stub-001",
        });
        assert.equal(seenIdempotencyKey, "idem-stub-001");
        assert.equal(img.images.length, 1);

        force429 = true;
        await assert.rejects(
            () => provider.generateImages({ prompt: "触发限流", idempotencyKey: "idem-stub-429" }),
            (err: unknown) => {
                const e = err as { category?: string };
                return e.category === "quota";
            },
        );
    } finally {
        stub.close();
    }
});

test("ProviderManager：AES-256-GCM 单账号凭证加密持久化 + 幂等任务队列去重", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-provider-mgr-"));
    try {
        const storage = await FsStorage.open(dir);
        const manager = await ProviderManager.open(storage);

        const updated = await manager.updateConfig({
            activeProviderId: "mock",
            name: "Muse 单账号测试配置",
            baseUrl: "https://api.example.com/v1",
            apiKey: "mock-super-token-single-key-9999",
        });
        assert.equal(updated.config.hasApiKey, true);
        assert.ok(!updated.config.apiKeyMasked.includes("super-token"));

        const rawRow = storage.studioDb.db
            .prepare("SELECT encrypted_payload FROM provider_settings WHERE id = 'default'")
            .get() as { encrypted_payload: string };
        assert.ok(rawRow.encrypted_payload && !rawRow.encrypted_payload.includes("super-token"));

        const first = await manager.submitTask(
            { idempotencyKey: "same-key-001", kind: "text", prompt: "生成测试文本" },
            { sync: true },
        );
        assert.equal(first.deduplicated, false);
        assert.equal(first.task.status, "completed");

        const second = await manager.submitTask(
            { idempotencyKey: "same-key-001", kind: "text", prompt: "生成测试文本" },
            { sync: true },
        );
        assert.equal(second.deduplicated, true);
        assert.equal(second.task.id, first.task.id);

        await storage.close();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});


test("compat_endpoint 强制 muse2api 语义，并在重试中轮询视频、保存 videoBuffer 资产", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-provider-compat-retry-"));
    const videoBodies: Array<Record<string, unknown>> = [];
    let postCount = 0;
    let pollCount = 0;
    const videoBytes = Buffer.from("fake-mp4-from-stub");
    const stub = http.createServer(async (req, res) => {
        if (req.url === "/v1/models") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: [{ id: "seedance-video" }] }));
            return;
        }
        if (req.url === "/v1/videos" && req.method === "POST") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            videoBodies.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
            postCount += 1;
            if (postCount === 1) {
                res.writeHead(500, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: { message: "temporary stub failure" } }));
                return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: "stub-video-1", status: "queued" }));
            return;
        }
        if (req.url === "/v1/videos/stub-video-1" && req.method === "GET") {
            pollCount += 1;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: "stub-video-1", status: pollCount === 1 ? "processing" : "completed", model: "seedance-video" }));
            return;
        }
        if (req.url === "/v1/videos/stub-video-1/content" && req.method === "GET") {
            res.writeHead(200, { "Content-Type": "video/mp4" });
            res.end(videoBytes);
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const port = (stub.address() as { port: number }).port;

    try {
        const provider = new OpenAICompatibleProvider({
            activeProviderId: "openai-compatible",
            driverMode: "compat_endpoint",
            name: "compat stub",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            defaultChatModel: "gpt-4o-mini",
            defaultImageModel: "seedream-4",
            defaultVideoModel: "seedance-video",
            defaultTtsModel: "tts-1",
            defaultAsrModel: "whisper-1",
            capabilityOverrides: { nativeLastFrame: true, muse2apiCompat: false },
        });
        const caps = await provider.probeCapabilities();
        assert.equal(caps.muse2apiCompat, true);
        assert.equal(caps.nativeLastFrame, false);

        const storage = await FsStorage.open(dir);
        const manager = await ProviderManager.open(storage);
        await manager.updateConfig({
            activeProviderId: "openai-compatible",
            driverMode: "compat_endpoint",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            defaultVideoModel: "seedance-video",
            capabilityOverrides: { multipartVideo: false },
        });
        const saved: Buffer[] = [];
        const input = {
            idempotencyKey: "regenerate-compat-stub",
            kind: "video" as const,
            model: "seedance-video",
            prompt: "固定参考重抽",
            params: { seconds: 4, aspectRatio: "16:9", useLastFrame: true, videoMode: "edit" },
            referenceAssetIds: ["first", "last"],
            resolveReferences: async () => [
                { assetId: "first", mimeType: "image/png", buffer: Buffer.from("first") },
                { assetId: "last", mimeType: "image/png", buffer: Buffer.from("last") },
            ],
            onBinaryOutput: async (items: Array<{ buffer: Buffer }>) => {
                saved.push(...items.map((item) => item.buffer));
                return ["asset-video-1"];
            },
        };
        const first = await manager.submitTask(input, { sync: true });
        assert.equal(first.task.status, "failed");
        await storage.close();
        const reopenedStorage = await FsStorage.open(dir);
        const retryManager = await ProviderManager.open(reopenedStorage);
        const retried = await retryManager.retryTask(first.task.id, {
            resolveReferences: input.resolveReferences,
            onBinaryOutput: input.onBinaryOutput,
        });
        assert.equal(retried?.status, "completed");
        assert.deepEqual(retried?.resultAssetIds, ["asset-video-1"]);
        assert.deepEqual(saved, [videoBytes]);
        assert.equal(pollCount, 2);

        const body = videoBodies[1];
        assert.ok(typeof body.image === "string");
        assert.ok(Array.isArray(body.images));
        assert.equal(body.video_mode, "edit");
        assert.equal("first_frame" in body, false);
        assert.equal("last_frame" in body, false);
        await reopenedStorage.close();
    } finally {
        await new Promise<void>((resolve) => stub.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
    }
});
