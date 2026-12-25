import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { OpenAICompatibleProvider } from "./openai-provider.js";
import { translateVideoRequest, usesMuse2ApiVideoSchema } from "./translator.js";
import { singleProviderConfigSchema, type ProviderCapabilities } from "./types.js";

function baseCaps(overrides: Partial<ProviderCapabilities> = {}): ProviderCapabilities {
    return {
        chat: true,
        images: true,
        videos: true,
        audioTts: false,
        audioAsr: false,
        multipartVideo: false,
        firstLastFrame: true,
        nativeLastFrame: true,
        muse2apiCompat: false,
        multiReferenceImage: true,
        imageTagFormat: "both",
        multipleN: true,
        nativeSeconds: true,
        nativeSize: true,
        nativeSeed: false,
        asyncVideoPolling: true,
        models: ["muse-video-2.0"],
        probedAt: new Date().toISOString(),
        healthy: true,
        mode: "normal",
        ...overrides,
    };
}

test("muse2api 适配：first_frame→image，last_frame 追加为 images 最后参考图并写入尾帧提示词", () => {
    const caps = baseCaps({ muse2apiCompat: true, nativeLastFrame: false });
    assert.equal(usesMuse2ApiVideoSchema(caps), true);

    const first = Buffer.from([1, 1, 1]);
    const mid = Buffer.from([2, 2, 2]);
    const last = Buffer.from([3, 3, 3]);
    const res = translateVideoRequest(
        {
            prompt: "雨夜霓虹中女主回头",
            seconds: 8,
            aspectRatio: "9:16",
            videoMode: "extend",
            firstFrame: { mimeType: "image/png", buffer: first },
            lastFrame: { mimeType: "image/png", buffer: last },
            references: [{ mimeType: "image/png", buffer: mid, label: "女主定妆" }],
            idempotencyKey: "k-muse2api-1",
        },
        caps,
    );

    assert.equal(res.muse2apiSchema, true);
    // firstFrame 仍作为 image 字段（由 provider 发送）
    assert.ok(res.firstFrame);
    assert.deepEqual([...res.firstFrame!.buffer], [...first]);
    // lastFrame 不再作为原生 last_frame 透传，而是追加到 references 末尾
    assert.equal(res.lastFrame, undefined);
    assert.equal(res.references.length, 2);
    assert.deepEqual([...res.references[0].buffer], [...mid]);
    assert.deepEqual([...res.references[1].buffer], [...last]);
    assert.equal(res.references[1].label, "尾帧");
    // 提示词包含 @Image3/[图3] 尾帧说明
    assert.match(res.effectivePrompt, /@Image3\/\[图3\]/);
    assert.match(res.effectivePrompt, /尾帧/);
    assert.match(res.effectivePrompt, /最后一张参考图/);
    // 降级说明真实标明并非原生尾帧
    const deg = res.degradations.find((d) => d.param === "last_frame");
    assert.ok(deg);
    assert.equal(deg!.applied, "images_last_reference + prompt_instruction");
    assert.match(deg!.reason, /muse2api/);
    // video_mode 透传
    assert.equal(res.videoMode, "extend");
});

test("原生尾帧上游：first_frame/last_frame 原样透传，不触发 muse2api 适配", () => {
    const caps = baseCaps({ firstLastFrame: true, nativeLastFrame: true, muse2apiCompat: false });
    assert.equal(usesMuse2ApiVideoSchema(caps), false);

    const first = Buffer.from([9, 9]);
    const last = Buffer.from([8, 8]);
    const res = translateVideoRequest(
        {
            prompt: "原生首尾帧镜头",
            firstFrame: { mimeType: "image/png", buffer: first },
            lastFrame: { mimeType: "image/png", buffer: last },
            references: [{ mimeType: "image/png", buffer: Buffer.from([7]) }],
            videoMode: "extend",
            idempotencyKey: "k-native-1",
        },
        caps,
    );

    assert.equal(res.muse2apiSchema, false);
    assert.ok(res.firstFrame);
    assert.ok(res.lastFrame);
    assert.deepEqual([...res.lastFrame!.buffer], [...last]);
    assert.equal(res.references.length, 1);
    assert.equal(res.degradations.some((d) => d.param === "last_frame"), false);
    // 非 muse2api 上游不发送 video_mode，并给出真实降级提示
    assert.equal(res.videoMode, undefined);
    assert.ok(res.degradations.some((d) => d.param === "video_mode"));
});

test("OpenAICompatibleProvider 提交 muse2api 视频：发送 image/images/video_mode，绝不发送 first_frame/last_frame", async () => {
    const captured: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            if (req.url === "/v1/models") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                    JSON.stringify({
                        data: [{ id: "muse-video-2.0" }],
                        x_capabilities: { muse2api: true, last_frame: false, image_array: true, multipartVideo: false },
                    }),
                );
                return;
            }
            if (req.url === "/v1/videos" && req.method === "POST") {
                let parsed: Record<string, unknown> = {};
                try {
                    parsed = JSON.parse(raw || "{}") as Record<string, unknown>;
                } catch {
                    parsed = { __raw: raw.slice(0, 80) };
                }
                captured.push({ path: req.url, body: parsed });
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ id: "upstream-vid-1", status: "completed" }));
                return;
            }
            res.writeHead(404).end();
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
        const cfg = singleProviderConfigSchema.parse({
            activeProviderId: "openai-compatible",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            defaultVideoModel: "muse-video-2.0",
        });
        const provider = new OpenAICompatibleProvider(cfg);
        const caps = await provider.probeCapabilities();
        assert.equal(caps.muse2apiCompat, true);
        assert.equal(caps.nativeLastFrame, false);

        const first = Buffer.from("FIRST");
        const mid = Buffer.from("MID");
        const last = Buffer.from("LAST");
        await provider.createVideoTask({
            prompt: "尾帧适配测试",
            seconds: 8,
            aspectRatio: "9:16",
            videoMode: "extend",
            firstFrame: { mimeType: "image/png", buffer: first },
            lastFrame: { mimeType: "image/png", buffer: last },
            references: [{ mimeType: "image/png", buffer: mid }],
            idempotencyKey: "k-provider-muse2api",
        });

        assert.equal(captured.length, 1);
        const body = captured[0].body;
        assert.equal(typeof body.image, "string");
        assert.match(String(body.image), /^data:image\/png;base64,/);
        assert.ok(Array.isArray(body.images));
        assert.equal((body.images as string[]).length, 2);
        assert.equal((body.images as string[])[1], `data:image/png;base64,${last.toString("base64")}`);
        assert.equal(body.video_mode, "extend");
        assert.match(String(body.prompt), /尾帧/);
        assert.equal("first_frame" in body, false);
        assert.equal("last_frame" in body, false);
    } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("OpenAICompatibleProvider 原生尾帧上游：透传 first_frame/last_frame，不发送 video_mode", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            if (req.url === "/v1/models") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                    JSON.stringify({
                        data: [{ id: "muse-video-2.0" }],
                        x_capabilities: { last_frame: true, image_array: true, multipartVideo: false },
                    }),
                );
                return;
            }
            if (req.url === "/v1/videos" && req.method === "POST") {
                let parsed: Record<string, unknown> = {};
                try {
                    parsed = JSON.parse(raw || "{}") as Record<string, unknown>;
                } catch {
                    parsed = { __raw: raw.slice(0, 80) };
                }
                captured.push(parsed);
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ id: "upstream-vid-2", status: "completed" }));
                return;
            }
            res.writeHead(404).end();
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
        const cfg = singleProviderConfigSchema.parse({
            activeProviderId: "openai-compatible",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            defaultVideoModel: "muse-video-2.0",
        });
        const provider = new OpenAICompatibleProvider(cfg);
        const caps = await provider.probeCapabilities();
        assert.equal(caps.nativeLastFrame, true);
        assert.equal(caps.muse2apiCompat, false);

        const first = Buffer.from("F1");
        const last = Buffer.from("L1");
        await provider.createVideoTask({
            prompt: "原生尾帧测试",
            videoMode: "extend",
            firstFrame: { mimeType: "image/png", buffer: first },
            lastFrame: { mimeType: "image/png", buffer: last },
            idempotencyKey: "k-provider-native",
        });

        assert.equal(captured.length, 1);
        const body = captured[0];
        assert.equal(body.first_frame, `data:image/png;base64,${first.toString("base64")}`);
        assert.equal(body.last_frame, `data:image/png;base64,${last.toString("base64")}`);
        assert.equal("video_mode" in body, false);
        assert.equal("images" in body, false);
    } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});
