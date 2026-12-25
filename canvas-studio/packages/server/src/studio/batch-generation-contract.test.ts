import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FsStorage } from "../storage/fs-storage.js";
import { ProviderManager } from "../providers/manager.js";
import { StudioAssetService } from "./assets.js";
import { CharacterService, type CharacterProfileFields } from "./characters.js";
import { AgentOrchestratorService } from "./orchestrator.js";
import { buildLockedRegeneratePlan } from "./regenerate.js";
import { StoryboardService } from "./storyboard.js";

const FULL_PROFILE: CharacterProfileFields = {
    age: "28 岁",
    face: "鹅蛋脸、清冷杏眼、高鼻梁",
    hair: "及肩黑直发、微湿质感",
    costume: "深灰双排扣风衣、黑色高领内搭",
    accessories: "银色腕表",
    build: "身形修长挺拔、肩线利落",
    temperament: "冷静克制",
    signature: "左腕旧铜色时间码怀表",
};

/**
 * 批量生成契约测试：默认 Provider 为本地 Mock，不访问外部服务或产生费用。
 * 通过已落库的 generation_tasks 检查实际提交给 Provider manager 的参数。
 */
test("批量生成复用单镜参考计划：三视图定妆后图片顺序与视频首尾帧参数保持一致", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-batch-generation-contract-"));
    try {
        const storage = await FsStorage.open(dir);
        const providers = await ProviderManager.open(storage);
        const assets = new StudioAssetService(storage);
        const storyboard = new StoryboardService(storage, assets);
        const characterService = new CharacterService(storage, assets, providers, storyboard);
        const orchestrator = new AgentOrchestratorService(storage, providers, assets, storyboard);

        const started = await orchestrator.startPipeline({
            title: "批量引用顺序契约",
            idea: "验证分镜批量生成的参考图顺序",
            aspectRatio: "16:9",
            shotCount: 2,
        });
        await orchestrator.approveGate(started.pipeline.id, { gate: "scriptApproved" });

        // 新流程：导入/拆解出的角色只有结构化草稿（待确认），确认前不允许生成定妆，避免泛化盲生。
        const draftChars = storyboard.getProject(started.pipeline.projectId)!.memory.characters;
        assert.ok(draftChars.length >= 2);
        assert.ok(draftChars.every((c) => c.profileDraft === true && !c.profileConfirmed && !c.profileLocked));
        await assert.rejects(
            () => orchestrator.generateCastingAssets(started.pipeline.id),
            (err: unknown) => (err as { code?: string }).code === "PROFILE_NOT_CONFIRMED",
        );

        for (const c of draftChars) {
            const saved = await characterService.updateProfile(started.pipeline.projectId, c.name, {
                profile: FULL_PROFILE,
                confirm: true,
                lock: true,
            });
            assert.equal(saved.character.profileConfirmed, true);
            assert.equal(saved.character.profileLocked, true);
        }

        // 每个角色生成三视图（正面/侧面/四分之三侧面），首张正面为暂定主锚点，其余两张为多视角参考。
        const casting = await orchestrator.generateCastingAssets(started.pipeline.id);
        assert.equal(casting.tasks.length, draftChars.length * 3 + (casting.pipeline.assetPlan?.scenes.length ?? 0));
        assert.ok((casting.pipeline.assetPlan?.scenes.length ?? 0) >= 1);
        const projectAfterCasting = storyboard.getProject(started.pipeline.projectId)!;
        for (const c of projectAfterCasting.memory.characters) {
            const versions = characterService.listProjectVersions(started.pipeline.projectId, c.name);
            assert.equal(versions.length, 3);
            assert.deepEqual(versions.map((v) => v.viewAngle).sort(), ["front", "side", "three_quarter"]);
            assert.equal(versions.filter((v) => v.isMain).length, 1);
            assert.ok(c.mainAssetId);
            assert.equal(c.views?.length, 2);
            assert.ok(c.views?.every((v) => v.assetId !== c.mainAssetId));
        }

        await orchestrator.approveGate(started.pipeline.id, { gate: "castingLocked" });

        const lockedShots = storyboard.listShots(started.pipeline.projectId).filter((shot) => shot.episode === started.pipeline.episodeNumber);
        const project = storyboard.getProject(started.pipeline.projectId)!;
        const memChars = project.memory.characters;
        const character = lockedShots[0].characterAssetIds[0];
        const secondCharacter = lockedShots[0].characterAssetIds[1];
        const scene = lockedShots[0].sceneAssetId;
        assert.ok(character && secondCharacter && scene);
        assert.equal(character, memChars[0].mainAssetId);
        assert.equal(secondCharacter, memChars[1].mainAssetId);
        assert.deepEqual(lockedShots[0].characterAssetIds, [character, secondCharacter]);

        // 全项目统一参考顺序：角色主锚点（按角色顺序）→ 各角色多视角参考 → 场景 → 首帧 → 尾帧，按 assetId 去重。
        const expectedOrder: string[] = [];
        for (const c of memChars) if (c.mainAssetId && !expectedOrder.includes(c.mainAssetId)) expectedOrder.push(c.mainAssetId);
        for (const c of memChars) {
            for (const v of c.views ?? []) {
                if (v.assetId && v.assetId !== c.mainAssetId && !expectedOrder.includes(v.assetId)) expectedOrder.push(v.assetId);
            }
        }
        expectedOrder.push(scene);
        assert.equal(expectedOrder.length, 2 + 4 + 1);

        // 显式首帧/尾帧分别与角色主锚点/场景重复，验证计划 builder 的全局去重与稳定顺序。
        for (const shot of lockedShots) {
            await storyboard.upsertShot(started.pipeline.projectId, {
                ...shot,
                firstFrameAssetId: character,
                lastFrameAssetId: scene,
                videoMode: "extend",
            });
        }
        await orchestrator.approveGate(started.pipeline.id, { gate: "storyboardApproved" });
        await orchestrator.approveGate(started.pipeline.id, { gate: "renderApproved" });

        // 单镜参考计划与批量任务使用同一个排序函数
        const singleShot = storyboard.listShots(started.pipeline.projectId).find((s) => s.id === lockedShots[0].id)!;
        const refCtx = storyboard.buildReferenceContext(started.pipeline.projectId);
        const imagePlan = buildLockedRegeneratePlan(singleShot, "image", undefined, refCtx);
        assert.deepEqual(imagePlan.referenceAssetIds, expectedOrder);
        const videoPlan = buildLockedRegeneratePlan(singleShot, "video", undefined, refCtx);
        assert.deepEqual(videoPlan.referenceAssetIds, expectedOrder);
        assert.deepEqual(
            videoPlan.lockedReferences.referenceOrder.map((r) => r.role),
            ["character_main", "character_main", "character_view", "character_view", "character_view", "character_view", "scene"],
        );
        // 锁定设定卡后，分镜提示词原样追加固定设定子句，不再出现泛化兜底描述
        assert.match(imagePlan.prompt, /【角色固定设定】/);
        assert.match(imagePlan.prompt, /年龄感 28 岁/);
        assert.match(imagePlan.prompt, /标志物 左腕旧铜色时间码怀表/);
        assert.doesNotMatch(imagePlan.prompt, /面部特征稳定/);

        const imageRun = await orchestrator.runBatchImages(started.pipeline.id);
        assert.equal(imageRun.tasks.length, 2);
        const imageTask = imageRun.tasks[0];
        assert.deepEqual(imageTask.referenceAssetIds, expectedOrder);
        assert.deepEqual(imageTask.params, { aspectRatio: "16:9", n: 1 });

        const videoRun = await orchestrator.runBatchVideos(started.pipeline.id);
        assert.equal(videoRun.tasks.length, 2);
        const videoTask = videoRun.tasks[0];
        assert.deepEqual(videoTask.referenceAssetIds, expectedOrder);
        assert.equal(videoTask.params.seconds, 5);
        assert.equal(videoTask.params.aspectRatio, "16:9");
        assert.equal(videoTask.params.useLastFrame, true);
        assert.equal(videoTask.params.videoMode, "extend");
        // 首尾帧在重复被去重后，仍通过 id 参数定位到对应参考图（不依赖数组下标）
        assert.equal(videoTask.params.firstFrameAssetId, character);
        assert.equal(videoTask.params.lastFrameAssetId, scene);

        // 任务记录即 Provider manager 的实际提交快照，确保批量入口没有另起一套顺序逻辑。
        const detail = orchestrator.getPipelineDetail(started.pipeline.id)!;
        assert.deepEqual(
            detail.tasks.find((task) => task.id === imageTask.id)?.referenceAssetIds,
            imageTask.referenceAssetIds,
        );
        assert.deepEqual(
            detail.tasks.find((task) => task.id === videoTask.id)?.referenceAssetIds,
            videoTask.referenceAssetIds,
        );
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
