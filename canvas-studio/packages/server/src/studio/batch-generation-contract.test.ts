import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FsStorage } from "../storage/fs-storage.js";
import { ProviderManager } from "../providers/manager.js";
import { StudioAssetService } from "./assets.js";
import { AgentOrchestratorService } from "./orchestrator.js";
import { StoryboardService } from "./storyboard.js";

/**
 * 批量生成契约测试：默认 Provider 为本地 Mock，不访问外部服务或产生费用。
 * 通过已落库的 generation_tasks 检查实际提交给 Provider manager 的参数。
 */
test("批量生成复用单镜参考计划：图片顺序与视频首尾帧参数保持一致", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-batch-generation-contract-"));
    try {
        const storage = await FsStorage.open(dir);
        const providers = await ProviderManager.open(storage);
        const assets = new StudioAssetService(storage);
        const storyboard = new StoryboardService(storage, assets);
        const orchestrator = new AgentOrchestratorService(storage, providers, assets, storyboard);

        const started = await orchestrator.startPipeline({
            title: "批量引用顺序契约",
            idea: "验证分镜批量生成的参考图顺序",
            aspectRatio: "16:9",
            shotCount: 2,
        });
        await orchestrator.approveGate(started.pipeline.id, { gate: "scriptApproved" });
        await orchestrator.generateCastingAssets(started.pipeline.id);
        await orchestrator.approveGate(started.pipeline.id, { gate: "castingLocked" });

        const lockedShots = storyboard.listShots(started.pipeline.projectId).filter((shot) => shot.episode === started.pipeline.episodeNumber);
        const character = lockedShots[0].characterAssetIds[0];
        const secondCharacter = lockedShots[0].characterAssetIds[1];
        const scene = lockedShots[0].sceneAssetId;
        assert.ok(character && secondCharacter && scene);

        // 显式首帧/尾帧分别与角色/场景重复，验证计划 builder 的全局去重与稳定顺序。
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

        const imageRun = await orchestrator.runBatchImages(started.pipeline.id);
        assert.equal(imageRun.tasks.length, 2);
        const imageTask = imageRun.tasks[0];
        assert.deepEqual(imageTask.referenceAssetIds, [character, secondCharacter, scene]);
        assert.deepEqual(imageTask.params, { aspectRatio: "16:9", n: 1 });

        const videoRun = await orchestrator.runBatchVideos(started.pipeline.id);
        assert.equal(videoRun.tasks.length, 2);
        const videoTask = videoRun.tasks[0];
        assert.deepEqual(videoTask.referenceAssetIds, [character, scene, secondCharacter]);
        assert.equal(videoTask.params.seconds, 5);
        assert.equal(videoTask.params.aspectRatio, "16:9");
        assert.equal(videoTask.params.useLastFrame, true);
        assert.equal(videoTask.params.videoMode, "extend");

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
