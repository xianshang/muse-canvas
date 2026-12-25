import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { FsStorage } from "../storage/fs-storage.js";
import { ProviderManager } from "../providers/manager.js";
import { StudioAssetService } from "./assets.js";
import { PromptLibraryService } from "./prompts.js";
import { StoryboardService } from "./storyboard.js";
import { AgentOrchestratorService } from "./orchestrator.js";
import { SoundChannelService } from "./audio.js";
import { buildLockedRegeneratePlan } from "./regenerate.js";
import { mountStudio } from "../server/studio.js";

test("固定参考重抽计划：锁定角色/场景/首尾帧顺序与提示词、画幅、时长参数", () => {
    const baseShot = {
        prompt: "雨夜霓虹中女主回头望向镜头",
        aspectRatio: "16:9",
        durationSec: 9,
        characterAssetIds: ["char-1", "char-2", "char-1"],
        sceneAssetId: "scene-1",
        imageAssetId: "img-1",
        firstFrameAssetId: "first-1",
        lastFrameAssetId: "last-1",
        videoMode: "extend" as const,
    };

    const videoPlan = buildLockedRegeneratePlan(baseShot, "video");
    assert.equal(videoPlan.prompt, baseShot.prompt);
    assert.equal(videoPlan.aspectRatio, "16:9");
    assert.equal(videoPlan.durationSec, 9);
    // 全项目统一参考顺序：角色主锚点 → 角色多视角参考 → 场景 → 首帧 → 尾帧
    assert.deepEqual(videoPlan.referenceAssetIds, ["char-1", "char-2", "scene-1", "first-1", "last-1"]);
    assert.equal(videoPlan.params.seconds, 9);
    assert.equal(videoPlan.params.aspectRatio, "16:9");
    assert.equal(videoPlan.params.useLastFrame, true);
    assert.equal(videoPlan.params.videoMode, "extend");
    assert.equal(videoPlan.params.firstFrameAssetId, "first-1");
    assert.equal(videoPlan.params.lastFrameAssetId, "last-1");
    assert.equal(videoPlan.lockedReferences.firstFrameAssetId, "first-1");
    assert.equal(videoPlan.lockedReferences.lastFrameAssetId, "last-1");
    assert.deepEqual(videoPlan.lockedReferences.referenceAssetIds, videoPlan.referenceAssetIds);
    assert.deepEqual(
        videoPlan.lockedReferences.referenceOrder.map((r) => `${r.role}:${r.assetId}`),
        ["character_main:char-1", "character_main:char-2", "scene:scene-1", "first_frame:first-1", "last_frame:last-1"],
    );
    assert.match(videoPlan.lockedReferences.note, /不承诺 seed 确定性/);

    // 未显式提供 firstFrameAssetId 时，以 imageAssetId 作为视频首帧
    const fallbackFirst = buildLockedRegeneratePlan(
        { ...baseShot, firstFrameAssetId: null, lastFrameAssetId: null, videoMode: "standard" },
        "video",
    );
    assert.deepEqual(fallbackFirst.referenceAssetIds, ["char-1", "char-2", "scene-1", "img-1"]);
    assert.equal(fallbackFirst.params.firstFrameAssetId, "img-1");
    assert.equal(fallbackFirst.params.useLastFrame, false);
    assert.equal("videoMode" in fallbackFirst.params, false);

    // image 重绘：角色（按原顺序去重）+ 场景 + 可选首/尾帧
    const imagePlan = buildLockedRegeneratePlan(baseShot, "image");
    assert.deepEqual(imagePlan.referenceAssetIds, ["char-1", "char-2", "scene-1", "first-1", "last-1"]);
    assert.equal(imagePlan.params.aspectRatio, "16:9");
    assert.equal(imagePlan.params.n, 1);
    assert.equal(imagePlan.prompt, baseShot.prompt);
});

test("POST /shots/:shotId/regenerate：HTTP 路由固定参考顺序、提示词、画幅、时长与首尾帧", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-regenerate-lock-"));
    const storage = await FsStorage.open(dir);
    const providers = await ProviderManager.open(storage);
    const assets = new StudioAssetService(storage);
    const prompts = new PromptLibraryService(storage);
    const storyboard = new StoryboardService(storage, assets);
    const orchestrator = new AgentOrchestratorService(storage, providers, assets, storyboard);
    const audio = await SoundChannelService.open(storage, assets, providers, storyboard);

    const app = express();
    mountStudio(app, { storage, providers, assets, prompts, storyboard, orchestrator, audio });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
        const png = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
            "base64",
        );
        const mkAsset = async (name: string, category: "character" | "scene" | "image") => {
            const a = await assets.saveAssetFromBuffer(Buffer.concat([png, Buffer.from(name)]), "image/png", {
                category,
                name,
            });
            return a.id;
        };
        const char1 = await mkAsset("女主", "character");
        const char2 = await mkAsset("男主", "character");
        const scene1 = await mkAsset("雨夜街角", "scene");
        const image1 = await mkAsset("首帧分镜图", "image");
        const firstFrame = await mkAsset("显式首帧", "image");
        const lastFrame = await mkAsset("目标尾帧", "image");

        const project = await storyboard.createProject({ title: "固定参考重抽测试", logline: "测试", aspectRatio: "16:9" });
        const shot = await storyboard.upsertShot(project.id, {
            episode: 1,
            scene: 1,
            shot: 1,
            title: "雨夜回头",
            prompt: "雨夜霓虹中女主回头望向镜头",
            dialogue: "",
            camera: "中景",
            durationSec: 9,
            aspectRatio: "16:9",
            characterAssetIds: [char1, char2],
            sceneAssetId: scene1,
            imageAssetId: image1,
            firstFrameAssetId: firstFrame,
            lastFrameAssetId: lastFrame,
            videoMode: "extend",
        });
        assert.equal(shot.firstFrameAssetId, firstFrame);
        assert.equal(shot.lastFrameAssetId, lastFrame);
        assert.equal(shot.videoMode, "extend");

        // 视频固定参考重抽
        const videoRes = await fetch(`${baseUrl}/api/studio/projects/${project.id}/shots/${shot.id}/regenerate`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ kind: "video" }),
        });
        assert.equal(videoRes.status, 200);
        const videoJson = (await videoRes.json()) as {
            ok: boolean;
            shot: { videoAssetId: string | null; firstFrameAssetId: string; lastFrameAssetId: string };
            task: { id: string; prompt: string; params: Record<string, unknown>; referenceAssetIds: string[] };
            lockedReferences: { referenceAssetIds: string[]; note: string; videoMode: string };
        };
        assert.equal(videoJson.ok, true);
        assert.deepEqual(videoJson.lockedReferences.referenceAssetIds, [char1, char2, scene1, firstFrame, lastFrame]);
        assert.deepEqual(videoJson.task.referenceAssetIds, [char1, char2, scene1, firstFrame, lastFrame]);
        assert.equal(videoJson.task.prompt, "雨夜霓虹中女主回头望向镜头");
        assert.equal(videoJson.task.params.seconds, 9);
        assert.equal(videoJson.task.params.aspectRatio, "16:9");
        assert.equal(videoJson.task.params.useLastFrame, true);
        assert.equal(videoJson.task.params.videoMode, "extend");
        assert.equal(videoJson.task.params.firstFrameAssetId, firstFrame);
        assert.equal(videoJson.task.params.lastFrameAssetId, lastFrame);
        assert.ok(videoJson.shot.videoAssetId);
        assert.equal(videoJson.shot.firstFrameAssetId, firstFrame);
        assert.equal(videoJson.shot.lastFrameAssetId, lastFrame);

        // 图片固定参考重绘
        const imageRes = await fetch(`${baseUrl}/api/studio/projects/${project.id}/shots/${shot.id}/regenerate`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ kind: "image" }),
        });
        assert.equal(imageRes.status, 200);
        const imageJson = (await imageRes.json()) as {
            ok: boolean;
            task: { prompt: string; params: Record<string, unknown>; referenceAssetIds: string[] };
            lockedReferences: { referenceAssetIds: string[] };
        };
        assert.equal(imageJson.ok, true);
        assert.deepEqual(imageJson.lockedReferences.referenceAssetIds, [char1, char2, scene1, firstFrame, lastFrame]);
        assert.deepEqual(imageJson.task.referenceAssetIds, [char1, char2, scene1, firstFrame, lastFrame]);
        assert.equal(imageJson.task.prompt, "雨夜霓虹中女主回头望向镜头");
        assert.equal(imageJson.task.params.aspectRatio, "16:9");
        assert.equal(imageJson.task.params.n, 1);
    } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await storage.close();
        await rm(dir, { recursive: true, force: true });
    }
});
