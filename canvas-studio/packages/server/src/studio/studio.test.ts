import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FsStorage } from "../storage/fs-storage.js";
import { ProviderManager } from "../providers/manager.js";
import { StudioAssetService } from "./assets.js";
import { CharacterService, type CharacterProfileFields } from "./characters.js";
import { PromptLibraryService } from "./prompts.js";
import { StoryboardService } from "./storyboard.js";
import { AgentOrchestratorService, GateBlockedError } from "./orchestrator.js";
import { SoundChannelService } from "./audio.js";
import { VideoStudioService } from "../video/ffmpeg.js";

test("全栈本地创作内核集成测试：SQLite+CAS去重、角色锁版、分镜画布双向同步、四道确认闸门、提示词导入导出、ASS合片与多轨闪避混音", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-studio-e2e-"));
    try {
        const storage = await FsStorage.open(dir);
        const providers = await ProviderManager.open(storage);
        const assets = new StudioAssetService(storage);
        const prompts = new PromptLibraryService(storage);
        const storyboard = new StoryboardService(storage, assets);
        const orchestrator = new AgentOrchestratorService(storage, providers, assets, storyboard);
        const audio = await SoundChannelService.open(storage, assets, providers);
        const video = await VideoStudioService.open(storage, assets);

        // 1. 验证 SQLite + CAS 内容寻址去重 + 角色定妆锁版
        const samplePng = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
            "base64",
        );
        const a1 = await assets.saveAssetFromBuffer(samplePng, "image/png", {
            category: "character",
            name: "林雾 v1",
            tags: ["主角", "赛博"],
            lockImmediately: true,
        });
        const a1Dup = await assets.saveAssetFromBuffer(samplePng, "image/png", {
            category: "character",
            name: "林雾 v1 重复导入",
        });
        assert.equal(a1.sha256, a1Dup.sha256);
        assert.equal(a1Dup.deduplicated, true);

        const a2 = await assets.saveAssetFromBuffer(Buffer.concat([samplePng, Buffer.from("v2")]), "image/png", {
            category: "character",
            name: "林雾 v2",
            parentAssetId: a1.id,
        });
        assert.equal(a2.lineageId, a1.lineageId);
        assert.equal(a2.version, 2);
        // 锁定 v2 时自动解除 v1 锁定
        assets.lockVersion(a2.id);
        assert.equal(assets.getAsset(a1.id)?.locked, false);
        assert.equal(assets.getAsset(a2.id)?.locked, true);
        assert.equal(assets.resolveLockedAsset(a1.id)?.id, a2.id);

        // 2. 验证提示词库预置模板 + 测试记录写回 + 96条案例兼容 JSON 导入/导出
        const seeded = prompts.listPrompts();
        assert.ok(seeded.length >= 8);
        const imported = prompts.importJson({
            items: [
                {
                    分类: "商业短片",
                    场景: "极速咖啡萃取特写",
                    时长: 5,
                    标签: "微距 升格 商业质感",
                    纯提示词: false,
                    提示词: "极速咖啡液滴落微距升格镜头 @Image1，温暖背光与蒸汽缭绕",
                },
            ],
        });
        assert.equal(imported.imported, 1);
        const searchHit = prompts.listPrompts({ search: "咖啡萃取", requiresReference: "ref" });
        assert.equal(searchHit.length, 1);
        const withTest = prompts.appendTestRecord(searchHit[0].id, {
            model: "mock-video-v1",
            rating: 5,
            note: "Mock 实测通过，画质稳定",
        });
        assert.equal(withTest?.testRecords.length, 1);

        // 3. 验证 Agent 创作流水线 + 四道人工确认闸门强制生效
        const started = await orchestrator.startPipeline({
            title: "霓虹归途",
            idea: "雨夜女侦探追踪失窃记忆芯片",
            genre: "赛博悬疑短剧",
            shotCount: 2,
        });
        assert.equal(started.shots.length, 2);

        // 未过闸门 1 时严禁执行定妆生成
        await assert.rejects(() => orchestrator.generateCastingAssets(started.pipeline.id), GateBlockedError);
        await orchestrator.approveGate(started.pipeline.id, { gate: "scriptApproved" });

        // 新流程：角色先补全并锁定结构化设定卡（导入/拆解只给草稿，确认前拦截定妆生成）
        const characterService = new CharacterService(storage, assets, providers, storyboard);
        const draftChars = storyboard.getProject(started.pipeline.projectId)!.memory.characters;
        assert.ok(draftChars.length >= 2);
        await assert.rejects(
            () => orchestrator.generateCastingAssets(started.pipeline.id),
            (err: unknown) => (err as { code?: string }).code === "PROFILE_NOT_CONFIRMED",
        );
        const profile: CharacterProfileFields = {
            age: "26 岁",
            face: "鹅蛋脸、清冷杏眼、高鼻梁",
            hair: "及肩黑直发、微湿质感",
            costume: "深灰双排扣风衣、黑色高领内搭",
            accessories: "银色腕表",
            build: "身形修长挺拔",
            temperament: "冷静克制",
            signature: "左腕旧铜色时间码怀表",
        };
        for (const c of draftChars) {
            await characterService.updateProfile(started.pipeline.projectId, c.name, { profile, confirm: true, lock: true });
        }

        // 闸门 1 通过后可执行三视图定妆生成并锁版
        const casting = await orchestrator.generateCastingAssets(started.pipeline.id);
        assert.ok(casting.tasks.length >= 3 * draftChars.length);
        for (const c of storyboard.getProject(started.pipeline.projectId)!.memory.characters) {
            assert.equal(characterService.listProjectVersions(started.pipeline.projectId, c.name).length, 3);
            assert.equal(c.views?.length, 2);
        }

        // 未过闸门 2/3/4 时严禁批量出图
        await assert.rejects(() => orchestrator.runBatchImages(started.pipeline.id), GateBlockedError);
        await orchestrator.approveGate(started.pipeline.id, { gate: "castingLocked" });
        const afterLock = orchestrator.getPipeline(started.pipeline.id)!;
        assert.ok(afterLock.assetPlan!.characters.every((c) => c.locked && Boolean(c.assetId)));
        await orchestrator.approveGate(started.pipeline.id, { gate: "storyboardApproved" });
        await orchestrator.approveGate(started.pipeline.id, { gate: "renderApproved" });

        // 四道闸门全部确认后批量出图 -> 批量图生视频
        const imgRun = await orchestrator.runBatchImages(started.pipeline.id);
        assert.equal(imgRun.tasks.length, 2);
        assert.ok(imgRun.shots.every((s) => Boolean(s.imageAssetId)));

        const vidRun = await orchestrator.runBatchVideos(started.pipeline.id);
        assert.equal(vidRun.tasks.length, 2);
        assert.ok(vidRun.shots.every((s) => Boolean(s.videoAssetId)));

        // 验证分镜道 <-> 原生无限画布双向同步（CanvasDocument 节点和连线已写入 Storage）
        const canvasDoc = await storyboard.syncToCanvas(started.pipeline.projectId);
        assert.ok(canvasDoc.nodes.length >= 2);
        const syncedBack = await storyboard.syncFromCanvas(started.pipeline.projectId);
        assert.equal(syncedBack.shots.length, 2);

        // 校验续集创作复用记忆与锁定资产
        const sequel = await orchestrator.continueEpisode(started.pipeline.id, "第二集：深入地下服务器");
        assert.equal(sequel.pipeline.episodeNumber, 2);
        assert.ok(sequel.shots.length >= 2);

        // 4. 验证音源频道：预置无版权示范音源 + TTS + ASR + FFmpeg 多轨混音(BGM自动闪避 ducking + loudnorm)
        const tracks = audio.listTracks();
        assert.ok(tracks.length >= 3);
        const ttsOut = await audio.generateTts({ text: "雨夜的霓虹灯下，记忆芯片开始发光。", voice: "zh-CN-female" });
        assert.ok(ttsOut.track.assetId);
        const asrOut = await audio.transcribeAsset(ttsOut.track.assetId, "zh");
        assert.ok(asrOut.cues.length >= 1);

        const bgmTrack = tracks.find((t) => t.kind === "bgm")!;
        const sfxTrack = tracks.find((t) => t.kind === "sfx")!;
        const mixJob = await audio.mixTracks({
            title: "第一集多轨闪避混音",
            dialogueTracks: [{ assetId: ttsOut.track.assetId, volume: 1.1, startOffsetSec: 0 }],
            bgmTrack: { assetId: bgmTrack.assetId, volume: 0.45, fadeInSec: 0.3, fadeOutSec: 0.4, loop: true },
            sfxTracks: [{ assetId: sfxTrack.assetId, volume: 0.8, startOffsetSec: 0.5 }],
            ducking: { enabled: true },
            loudnorm: { enabled: true },
        });
        assert.equal(mixJob.status, "completed");
        assert.equal(mixJob.duckingEnabled, true);
        assert.equal(mixJob.loudnormEnabled, true);
        assert.ok(mixJob.outputAssetId);

        // 5. 验证合片台：studio_asset 来源 + 9:16 预设 + xfade + ASS 中文字幕烧录 + 混音 BGM + 写回 final_video 资产库
        const shotVideos = vidRun.shots.map((s) => ({
            source: { type: "studio_asset" as const, assetId: s.videoAssetId! },
            label: s.title,
        }));
        const exportJob = await video.submitExport({
            projectId: started.pipeline.projectId,
            title: "霓虹归途_EP01_竖屏成片",
            presetId: "portrait_9_16_hd",
            transition: "fade",
            transitionDuration: 0.3,
            clips: shotVideos,
            subtitles: asrOut.cues.map((c) => ({ start: c.start, end: c.end, text: c.text, speaker: "林雾" })),
            subtitleMode: "burn_ass",
            watermarkText: "Muse Studio",
            bgm: {
                source: { type: "studio_asset", assetId: mixJob.outputAssetId! },
                volume: 0.8,
                loop: false,
            },
            saveToWorkspace: true,
            sync: true,
        });
        assert.equal(exportJob.status, "completed");
        assert.equal(exportJob.width, 720);
        assert.equal(exportJob.height, 1280);
        assert.ok(exportJob.studioAssetId);
        const finalAsset = assets.getAsset(exportJob.studioAssetId!);
        assert.equal(finalAsset?.category, "final_video");

        await storage.close();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
