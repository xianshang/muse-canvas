import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { FsStorage } from "../storage/fs-storage.js";
import { ProviderManager } from "../providers/manager.js";
import { StudioAssetService } from "./assets.js";
import { SoundChannelService } from "./audio.js";
import { StudioAssistantService } from "./assistant.js";
import { StudioChatError, selectStudioChatTarget } from "./chat.js";
import { StudioIntakeService } from "./intake.js";
import { AgentOrchestratorService } from "./orchestrator.js";
import { PromptLibraryService } from "./prompts.js";
import { StoryboardService } from "./storyboard.js";
import { mountStudio } from "../server/studio.js";

async function startMockUpstream(
    handler: (req: http.IncomingMessage, body: Record<string, unknown>) => { status?: number; body: unknown },
) {
    const requests: Array<{ url?: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let body: Record<string, unknown> = {};
            try {
                body = JSON.parse(raw) as Record<string, unknown>;
            } catch {
                body = { raw };
            }
            requests.push({ url: req.url, headers: req.headers, body });
            const out = handler(req, body);
            const status = out.status ?? 200;
            res.writeHead(status, { "Content-Type": "application/json" });
            res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    return {
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

async function openStack(dir: string) {
    const storage = await FsStorage.open(dir);
    const providers = await ProviderManager.open(storage);
    const assets = new StudioAssetService(storage);
    const prompts = new PromptLibraryService(storage);
    const storyboard = new StoryboardService(storage, assets);
    const orchestrator = new AgentOrchestratorService(storage, providers, assets, storyboard);
    const audio = await SoundChannelService.open(storage, assets, providers);
    const intake = new StudioIntakeService(storage, assets, storyboard, orchestrator, audio);
    const assistant = new StudioAssistantService(storage, providers, assets, storyboard, orchestrator, intake);
    return { storage, providers, assets, prompts, storyboard, orchestrator, audio, assistant };
}

function channelsFor(baseUrl: string): ModelChannel[] {
    return [
        {
            id: "ch-other",
            name: "别的渠道",
            baseUrl: "https://api.example.com/v1",
            groups: [
                {
                    id: "g-other",
                    name: "默认",
                    apiKey: "key-other",
                    models: [{ name: "other-chat", capability: "text" }],
                },
            ],
        },
        {
            id: "ch-gw",
            name: "Muse2API 网关",
            baseUrl: `${baseUrl}/v1`,
            groups: [
                {
                    id: "g-gw",
                    name: "默认分组",
                    apiKey: "key-gw",
                    models: [
                        { name: "muse-image", capability: "image" },
                        { name: "muse-spark", capability: "text" },
                    ],
                },
            ],
        },
    ];
}

test("AI 对话：优先解析真实网关渠道（18610/muse2api）里的 muse-spark 文本模型", () => {
    const channels: ModelChannel[] = [
        {
            id: "ch-a",
            name: "别的渠道",
            baseUrl: "https://api.example.com/v1",
            groups: [{ id: "g-a", name: "默认", apiKey: "k-a", models: [{ name: "other-chat", capability: "text" }] }],
        },
        {
            id: "ch-img",
            name: "只生图",
            baseUrl: "http://127.0.0.1:18610/v1",
            groups: [{ id: "g-img", name: "生图", apiKey: "k-img", models: [{ name: "muse-image", capability: "image" }] }],
        },
        {
            id: "ch-gw",
            name: "Muse2API 网关",
            baseUrl: "http://127.0.0.1:18610/v1",
            groups: [
                {
                    id: "g-gw",
                    name: "默认分组",
                    apiKey: "k-gw",
                    models: [
                        { name: "muse-image", capability: "image" },
                        { name: "muse-spark", capability: "text" },
                    ],
                },
            ],
        },
    ];
    const target = selectStudioChatTarget(channels);
    assert.ok(target);
    assert.equal(target!.channel.id, "ch-gw");
    assert.equal(target!.group.id, "g-gw");
    assert.equal(target!.model, "muse-spark");
    // 只有图片模型 / 空 baseUrl 的渠道不能当作文本对话目标
    assert.equal(
        selectStudioChatTarget([
            {
                id: "only-image",
                name: "只生图",
                baseUrl: "http://127.0.0.1:18610/v1",
                groups: [{ id: "g1", name: "生图", apiKey: "k", models: [{ name: "muse-image", capability: "image" }] }],
            },
            {
                id: "empty-url",
                name: "空地址",
                baseUrl: "",
                groups: [{ id: "g2", name: "默认", apiKey: "k", models: [{ name: "muse-spark", capability: "text" }] }],
            },
        ]),
        null,
    );
});

test("AI 对话：按配置解析渠道/分组/模型并调用 /chat/completions（不写死 groupId）", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-chat-test-"));
    const upstream = await startMockUpstream(() => ({
        body: { choices: [{ message: { role: "assistant", content: "你好，我是工作台模型" } }] },
    }));
    try {
        const { storage, assistant } = await openStack(dir);
        await storage.save("privateChannels", "channels", channelsFor(upstream.url), "test-client");
        const reply = await assistant.directChat({ text: "你好" });
        assert.equal(reply.text, "你好，我是工作台模型");
        assert.equal(reply.model, "muse-spark");
        assert.equal(reply.channelName, "Muse2API 网关");
        assert.equal(reply.groupName, "默认分组");
        assert.equal(upstream.requests.length, 1);
        const sent = upstream.requests[0];
        assert.equal(sent.url, "/v1/chat/completions");
        assert.equal(sent.headers.authorization, "Bearer key-gw");
        assert.equal(sent.body.model, "muse-spark");
        assert.equal(sent.body.stream, false);
        assert.deepEqual(sent.body.messages, [{ role: "user", content: "你好" }]);
        await storage.close();
    } finally {
        await upstream.close();
        await rm(dir, { recursive: true, force: true });
    }
});

test("AI 对话：没有可用文本模型渠道时给出明确中文原因", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-chat-test-"));
    try {
        const { storage, assistant } = await openStack(dir);
        await storage.save(
            "privateChannels",
            "channels",
            [
                {
                    id: "only-image",
                    name: "只生图",
                    baseUrl: "http://127.0.0.1:18610/v1",
                    groups: [{ id: "g1", name: "生图", apiKey: "k", models: [{ name: "muse-image", capability: "image" }] }],
                },
            ],
            "test-client",
        );
        await assert.rejects(
            () => assistant.directChat({ text: "你好" }),
            (error: unknown) =>
                error instanceof StudioChatError &&
                error.code === "CHAT_CHANNEL_MISSING" &&
                /还没有可用的文本模型渠道/.test(error.message),
        );
        await storage.close();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("AI 对话：上游报错状态码与说明原样透传", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-chat-test-"));
    const upstream = await startMockUpstream(() => ({
        status: 500,
        body: { error: { message: "upstream quota exhausted" } },
    }));
    try {
        const { storage, assistant } = await openStack(dir);
        await storage.save("privateChannels", "channels", channelsFor(upstream.url), "test-client");
        await assert.rejects(
            () => assistant.directChat({ text: "你好" }),
            (error: unknown) =>
                error instanceof StudioChatError &&
                error.code === "CHAT_UPSTREAM_ERROR" &&
                error.httpStatus === 502 &&
                /HTTP 500/.test(error.message) &&
                /upstream quota exhausted/.test(error.message),
        );
        await storage.close();
    } finally {
        await upstream.close();
        await rm(dir, { recursive: true, force: true });
    }
});

test("POST /api/studio/chat：路由返回模型回复，缺渠道/上游报错时返回中文原因", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-chat-route-test-"));
    let failUpstream = false;
    const upstream = await startMockUpstream(() =>
        failUpstream
            ? { status: 429, body: { error: { message: "rate limited" } } }
            : { body: { choices: [{ message: { content: "路由回复" } }] } },
    );
    const stack = await openStack(dir);
    const app = express();
    mountStudio(app, {
        storage: stack.storage,
        providers: stack.providers,
        assets: stack.assets,
        prompts: stack.prompts,
        storyboard: stack.storyboard,
        orchestrator: stack.orchestrator,
        audio: stack.audio,
    });
    const server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const postChat = (text: string) =>
        fetch(`${base}/api/studio/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text }),
        });
    try {
        // 1) 未配置任何渠道 → 400 + 明确中文提示
        const missing = await postChat("你好");
        assert.equal(missing.status, 400);
        const missingJson = (await missing.json()) as { ok: boolean; error: { code: string; message: string } };
        assert.equal(missingJson.ok, false);
        assert.equal(missingJson.error.code, "CHAT_CHANNEL_MISSING");
        assert.match(missingJson.error.message, /文本模型渠道/);

        // 2) 配好渠道 → 200 + 真实回复（不依赖前端写死 groupId/model）
        await stack.storage.save("privateChannels", "channels", channelsFor(upstream.url), "test-client");
        const okRes = await postChat("你好");
        assert.equal(okRes.status, 200);
        const okJson = (await okRes.json()) as { ok: boolean; text: string; model: string };
        assert.equal(okJson.ok, true);
        assert.equal(okJson.text, "路由回复");
        assert.equal(okJson.model, "muse-spark");

        // 3) 上游 429 → 502，状态码与上游说明透传
        failUpstream = true;
        const badRes = await postChat("你好");
        assert.equal(badRes.status, 502);
        const badJson = (await badRes.json()) as { ok: boolean; error: { code: string; message: string } };
        assert.equal(badJson.ok, false);
        assert.equal(badJson.error.code, "CHAT_UPSTREAM_ERROR");
        assert.match(badJson.error.message, /HTTP 429/);
        assert.match(badJson.error.message, /rate limited/);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await stack.storage.close();
        await upstream.close();
        await rm(dir, { recursive: true, force: true });
    }
});
