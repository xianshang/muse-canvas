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
import { mapPromptToShot } from "./prompt-apply.js";
import { mountStudio } from "../server/studio.js";

test("mapPromptToShot：@ImageN 按全项目统一参考顺序（角色主锚点→多视角→场景→首帧→尾帧）映射并附带清晰图例与越界提示", () => {
    const shot = {
        characterAssetIds: ["char-1", "char-2"],
        sceneAssetId: "scene-1",
        imageAssetId: "img-1",
        firstFrameAssetId: "first-1",
        lastFrameAssetId: "last-1",
    };
    const names = new Map([
        ["first-1", "首帧图"],
        ["last-1", "尾帧图"],
        ["char-1", "女主"],
        ["char-2", "男主"],
        ["scene-1", "雨夜街角"],
    ]);
    const mapped = mapPromptToShot(
        "@Image1 走向 @Image2，@Image3 与 @Image4 站在 @Image5，参考 @Image9",
        shot,
        "video",
        names,
    );
    assert.deepEqual(
        mapped.referenceOrder.map((s) => `${s.index}:${s.role}:${s.assetId}`),
        ["1:character:char-1", "2:character:char-2", "3:scene:scene-1", "4:first_frame:first-1", "5:last_frame:last-1"],
    );
    assert.equal(mapped.placeholders.length, 6);
    assert.equal(mapped.placeholders[0].placeholder, "@Image1");
    assert.equal(mapped.placeholders[0].slot?.roleLabel, "角色主锚点");
    assert.equal(mapped.placeholders[0].slot?.name, "女主");
    assert.equal(mapped.placeholders[1].slot?.roleLabel, "角色主锚点");
    assert.equal(mapped.placeholders[2].slot?.roleLabel, "场景");
    assert.equal(mapped.placeholders[4].slot?.roleLabel, "尾帧参考");
    assert.equal(mapped.placeholders[5].mapped, false);
    assert.equal(mapped.warnings.length, 1);
    assert.match(mapped.warnings[0], /@Image9/);
    assert.match(mapped.legend, /@Image1=角色主锚点「女主」/);
    assert.match(mapped.legend, /@Image3=场景「雨夜街角」/);
    assert.match(mapped.legend, /@Image4=首帧参考「首帧图」/);
    assert.match(mapped.legend, /@Image5=尾帧参考「尾帧图」/);
    assert.ok(mapped.prompt.startsWith("[参考图映射"));
    assert.ok(mapped.prompt.endsWith("@Image1 走向 @Image2，@Image3 与 @Image4 站在 @Image5，参考 @Image9"));
    assert.deepEqual(mapped.preserved, {
        characterAssetIds: ["char-1", "char-2"],
        sceneAssetId: "scene-1",
        firstFrameAssetId: "first-1",
        lastFrameAssetId: "last-1",
    });

    // 无占位符：原提示词原样写入，不附加图例
    const plain = mapPromptToShot("纯提示词，无参考图", shot, "video", names);
    assert.equal(plain.prompt, "纯提示词，无参考图");
    assert.equal(plain.legend, "");
    assert.equal(plain.placeholders.length, 0);

    // 没有绑定任何参考图：给出明确警告
    const emptyRefs = mapPromptToShot(
        "@Image1 特写",
        { characterAssetIds: [], sceneAssetId: null, imageAssetId: null, firstFrameAssetId: null, lastFrameAssetId: null },
        "video",
    );
    assert.equal(emptyRefs.warnings.length, 1);
    assert.match(emptyRefs.warnings[0], /尚未绑定任何参考图/);
    assert.equal(emptyRefs.placeholders[0].mapped, false);
});

test("POST /shots/:shotId/apply-prompt：写入提示词并保留角色/场景/首尾帧绑定；空提示词条目不可套用", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-prompt-apply-"));
    const storage = await FsStorage.open(dir);
    const providers = await ProviderManager.open(storage);
    const assets = new StudioAssetService(storage);
    const prompts = new PromptLibraryService(storage);
    const storyboard = new StoryboardService(storage, assets);
    const orchestrator = new AgentOrchestratorService(storage, providers, assets, storyboard);
    const audio = await SoundChannelService.open(storage, assets, providers);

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
        const char1 = await mkAsset("女主林晚", "character");
        const scene1 = await mkAsset("雨夜霓虹街角", "scene");
        const firstFrame = await mkAsset("首帧参考", "image");
        const lastFrame = await mkAsset("尾帧参考", "image");

        const project = await storyboard.createProject({ title: "提示词套用测试", logline: "测试", aspectRatio: "9:16" });
        const shot = await storyboard.upsertShot(project.id, {
            episode: 1,
            scene: 2,
            shot: 3,
            title: "雨夜回眸",
            prompt: "原始分镜提示词",
            dialogue: "",
            camera: "中景",
            durationSec: 6,
            aspectRatio: "9:16",
            characterAssetIds: [char1],
            sceneAssetId: scene1,
            firstFrameAssetId: firstFrame,
            lastFrameAssetId: lastFrame,
            videoMode: "standard",
        });

        const promptItem = prompts.upsertPrompt({
            title: "测试案例·雨夜霓虹 6s",
            category: "独立来源测试",
            durationLabel: "6s",
            durationSec: 6,
            tags: ["雨夜"],
            promptText: "@Image1 中女主 @Image2 回头，背景是 @Image3",
            requiresReference: true,
            models: ["Muse Video 2"],
            aspectRatio: "9:16",
        });

        const applyRes = await fetch(`${baseUrl}/api/studio/projects/${project.id}/shots/${shot.id}/apply-prompt`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ promptId: promptItem.id, kind: "video" }),
        });
        assert.equal(applyRes.status, 200);
        const applied = (await applyRes.json()) as {
            ok: boolean;
            shot: {
                prompt: string;
                characterAssetIds: string[];
                sceneAssetId: string | null;
                firstFrameAssetId: string | null;
                lastFrameAssetId: string | null;
                aspectRatio: string;
                durationSec: number;
            };
            mapping: {
                placeholders: Array<{ placeholder: string; mapped: boolean; slot: { roleLabel: string; name: string } | null }>;
                referenceOrder: Array<{ roleLabel: string; name: string }>;
                warnings: string[];
                preserved: { characterAssetIds: string[]; sceneAssetId: string | null; firstFrameAssetId: string | null; lastFrameAssetId: string | null };
            };
        };
        assert.equal(applied.ok, true);
        assert.match(applied.shot.prompt, /^\[参考图映射/);
        assert.match(applied.shot.prompt, /@Image1 中女主 @Image2 回头，背景是 @Image3$/);
        assert.match(applied.shot.prompt, /@Image1=角色主锚点「女主林晚」/);
        assert.match(applied.shot.prompt, /@Image2=场景「雨夜霓虹街角」/);
        assert.match(applied.shot.prompt, /@Image3=首帧参考「首帧参考」/);
        assert.equal(applied.mapping.placeholders.length, 3);
        assert.equal(applied.mapping.placeholders[0].slot?.roleLabel, "角色主锚点");
        assert.equal(applied.mapping.placeholders[2].slot?.name, "首帧参考");
        assert.deepEqual(applied.mapping.warnings, []);
        // 参考图绑定、画幅、时长保持不变
        assert.deepEqual(applied.shot.characterAssetIds, [char1]);
        assert.equal(applied.shot.sceneAssetId, scene1);
        assert.equal(applied.shot.firstFrameAssetId, firstFrame);
        assert.equal(applied.shot.lastFrameAssetId, lastFrame);
        assert.equal(applied.shot.aspectRatio, "9:16");
        assert.equal(applied.shot.durationSec, 6);
        assert.deepEqual(applied.mapping.preserved, {
            characterAssetIds: [char1],
            sceneAssetId: scene1,
            firstFrameAssetId: firstFrame,
            lastFrameAssetId: lastFrame,
        });
        const stored = storyboard.getShot(shot.id)!;
        assert.equal(stored.prompt, applied.shot.prompt);
        await storyboard.syncFromCanvas(project.id);
        assert.equal(storyboard.getShot(shot.id)!.prompt, applied.shot.prompt);

        // 插入一条独立来源（awesome_muse_v2）的无提示词条目与一条有提示词条目
        const now = new Date().toISOString();
        const insertAwesome = (id: string, externalId: string, promptText: string, authorName: string) => {
            storage.studioDb.db
                .prepare(
                    `INSERT INTO prompt_library
                     (id,title,category,scene_name,duration_label,tags_json,prompt_text,requires_reference,
                      models_json,duration_sec,aspect_ratio,source_url,notes,test_records_json,sample_asset_id,
                      created_at,updated_at,external_id,origin_type,author_name,author_url,original_url,
                      source_repo,poster_url,video_url)
                     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'[]',NULL,?,?,?,?,?,?,?,?,?,?)`,
                )
                .run(
                    id, `案例 ${externalId}`, "电影 / 剧情", `案例 ${externalId}`, "10s", '["awesome_muse_v2"]',
                    promptText, promptText ? 1 : 0, '["Muse Video 2"]', 10, "16:9",
                    "https://x.com/example/status/1", "独立来源测试", now, now,
                    externalId, "awesome_muse_v2", authorName, "https://x.com/example",
                    "https://x.com/example/status/1", "example/awesome-muse-video-2-prompts",
                    "https://example.com/poster.webp", "",
                );
        };
        insertAwesome("awesome_muse_v2_empty", "empty1", "", "@empty_author");
        insertAwesome("awesome_muse_v2_full", "full1", "@Image1 城市夜景推镜", "@full_author");

        // 来源 + 有完整提示词筛选 + 分页
        const yesRes = await fetch(`${baseUrl}/api/studio/prompts?originType=awesome_muse_v2&hasPrompt=yes&pageSize=10`);
        const yesJson = (await yesRes.json()) as {
            items: Array<{ id: string; originType: string; hasPrompt: boolean; authorName: string }>;
            total: number;
            totalAll: number;
            origins: Array<{ key: string; count: number }>;
        };
        assert.equal(yesJson.total, 1);
        assert.equal(yesJson.items[0].id, "awesome_muse_v2_full");
        assert.equal(yesJson.items[0].originType, "awesome_muse_v2");
        assert.equal(yesJson.items[0].hasPrompt, true);
        assert.equal(yesJson.items[0].authorName, "@full_author");
        assert.ok(yesJson.origins.some((o) => o.key === "awesome_muse_v2" && o.count === 2));
        assert.ok(yesJson.totalAll >= 3);

        const noRes = await fetch(`${baseUrl}/api/studio/prompts?originType=awesome_muse_v2&hasPrompt=no&pageSize=10`);
        const noJson = (await noRes.json()) as { items: Array<{ id: string; hasPrompt: boolean }>; total: number };
        assert.equal(noJson.total, 1);
        assert.equal(noJson.items[0].id, "awesome_muse_v2_empty");
        assert.equal(noJson.items[0].hasPrompt, false);

        // 搜索作者名
        const searchRes = await fetch(`${baseUrl}/api/studio/prompts?search=${encodeURIComponent("full_author")}`);
        const searchJson = (await searchRes.json()) as { items: Array<{ id: string }>; total: number };
        assert.equal(searchJson.total, 1);
        assert.equal(searchJson.items[0].id, "awesome_muse_v2_full");

        // 分页切片
        const pageRes = await fetch(`${baseUrl}/api/studio/prompts?originType=awesome_muse_v2&page=1&pageSize=1`);
        const pageJson = (await pageRes.json()) as { items: unknown[]; total: number; page: number; pageSize: number };
        assert.equal(pageJson.total, 2);
        assert.equal(pageJson.items.length, 1);
        assert.equal(pageJson.page, 1);
        assert.equal(pageJson.pageSize, 1);

        // 空提示词条目不可套用
        const emptyApply = await fetch(`${baseUrl}/api/studio/projects/${project.id}/shots/${shot.id}/apply-prompt`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ promptId: "awesome_muse_v2_empty", kind: "video" }),
        });
        assert.equal(emptyApply.status, 400);
        const emptyJson = (await emptyApply.json()) as { ok: boolean; error: { code: string } };
        assert.equal(emptyJson.ok, false);
        assert.equal(emptyJson.error.code, "PROMPT_EMPTY");
        // 且未改动分镜提示词
        assert.equal(storyboard.getShot(shot.id)!.prompt, applied.shot.prompt);

        // 空提示词条目不可插入画布
        const emptyInsert = await fetch(`${baseUrl}/api/studio/prompts/awesome_muse_v2_empty/insert-canvas`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ canvasProjectId: project.canvasProjectId, mode: "video" }),
        });
        assert.equal(emptyInsert.status, 400);
        const emptyInsertJson = (await emptyInsert.json()) as { error: { code: string } };
        assert.equal(emptyInsertJson.error.code, "PROMPT_EMPTY");

        // 有提示词的独立来源条目可套用
        const fullApply = await fetch(`${baseUrl}/api/studio/projects/${project.id}/shots/${shot.id}/apply-prompt`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ promptId: "awesome_muse_v2_full", kind: "video" }),
        });
        assert.equal(fullApply.status, 200);
        const fullJson = (await fullApply.json()) as { promptItem: { originType: string }; shot: { prompt: string } };
        assert.equal(fullJson.promptItem.originType, "awesome_muse_v2");
        assert.match(fullJson.shot.prompt, /@Image1 城市夜景推镜$/);
    } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await storage.close();
        await rm(dir, { recursive: true, force: true });
    }
});
