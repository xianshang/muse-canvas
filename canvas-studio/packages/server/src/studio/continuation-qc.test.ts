import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { FsStorage } from "../storage/fs-storage.js";
import { ProviderManager } from "../providers/manager.js";
import { runCommand } from "../video/ffmpeg.js";
import { StudioAssetService } from "./assets.js";
import { CharacterService, type CharacterProfileFields } from "./characters.js";
import { PromptLibraryService } from "./prompts.js";
import { StoryboardService, type StoryboardShotRecord } from "./storyboard.js";
import { AgentOrchestratorService } from "./orchestrator.js";
import { SoundChannelService } from "./audio.js";
import { buildContinuationPrompt, resolveContinuation, ContinuationService } from "./continuation.js";
import { mountStudio } from "../server/studio.js";

interface Harness {
    dir: string;
    storage: FsStorage;
    providers: ProviderManager;
    assets: StudioAssetService;
    prompts: PromptLibraryService;
    storyboard: StoryboardService;
    orchestrator: AgentOrchestratorService;
    audio: SoundChannelService;
    baseUrl: string;
    close: () => Promise<void>;
}

async function createHarness(): Promise<Harness> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-continuation-qc-"));
    const storage = await FsStorage.open(dir);
    const providers = await ProviderManager.open(storage);
    await providers.updateConfig({ capabilityOverrides: { muse2apiCompat: true, multipartVideo: false } });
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
    return {
        dir,
        storage,
        providers,
        assets,
        prompts,
        storyboard,
        orchestrator,
        audio,
        baseUrl: `http://127.0.0.1:${port}`,
        close: async () => {
            server.closeAllConnections?.();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await storage.close();
            await rm(dir, { recursive: true, force: true });
        },
    };
}

async function api(baseUrl: string, route: string, init?: RequestInit): Promise<{ status: number; json: any }> {
    const res = await fetch(`${baseUrl}${route}`, {
        ...init,
        headers: init?.body ? { "Content-Type": "application/json", ...(init?.headers ?? {}) } : init?.headers,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
}

const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
);

async function mkImageAsset(assets: StudioAssetService, name: string, category: "character" | "scene" | "image") {
    const a = await assets.saveAssetFromBuffer(Buffer.concat([PNG, Buffer.from(name)]), "image/png", { category, name });
    return a.id;
}

const FULL_PROFILE: CharacterProfileFields = {
    age: "28 岁",
    face: "鹅蛋脸、清冷杏眼、高鼻梁",
    hair: "及肩黑直发",
    costume: "深灰双排扣风衣、黑色高领内搭",
    accessories: "银色腕表",
    build: "身形修长挺拔",
    temperament: "冷静克制",
    signature: "左腕旧铜色时间码怀表",
};

/** 新流程：拆解出的角色只有结构化草稿，先补全并锁定设定卡，再进入定妆锁版闸门 */
async function confirmDraftProfiles(h: Harness, projectId: string): Promise<void> {
    const characterService = new CharacterService(h.storage, h.assets, h.providers, h.storyboard);
    const chars = h.storyboard.getProject(projectId)!.memory.characters;
    for (const c of chars) {
        await characterService.updateProfile(projectId, c.name, { profile: FULL_PROFILE, confirm: true, lock: true });
    }
}

/** 合成一段 2s testsrc2 动态视频，可选带 sine 音轨 */
async function synthVideo(filePath: string, opts: { withAudio: boolean }): Promise<void> {
    const args = ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=2"];
    if (opts.withAudio) args.push("-f", "lavfi", "-i", "sine=frequency=440:duration=2");
    args.push("-c:v", "libx264", "-pix_fmt", "yuv420p");
    if (opts.withAudio) args.push("-c:a", "aac", "-shortest");
    args.push(filePath);
    await runCommand("ffmpeg", args);
}

test("纯函数：resolveContinuation 显式/整集/首镜与 buildContinuationPrompt 连续性约束 + 声线音频段", () => {
    const shot = (over: Partial<StoryboardShotRecord>) =>
        ({
            id: "s1",
            episode: 1,
            scene: 1,
            shot: 1,
            title: "镜头",
            camera: "中景",
            continueFromShotId: null,
            continuationMode: "none",
            ...over,
        }) as StoryboardShotRecord;
    const s1 = shot({ id: "s1", shot: 1 });
    const s2 = shot({ id: "s2", shot: 2 });
    const s3 = shot({ id: "s3", shot: 3, continueFromShotId: "s1", continuationMode: "last_frame" });
    const all = [s1, s2, s3];

    // 未开启整集、无显式配置 → 不续接
    assert.deepEqual(resolveContinuation(s2, all, {}), {
        mode: "none",
        fromShotId: null,
        source: "none",
        episodeContinuous: false,
    });
    // 显式续接优先
    const explicit = resolveContinuation(s3, all, { continuousEpisodes: [1], continuousEpisodeMode: "extend" });
    assert.equal(explicit.mode, "last_frame");
    assert.equal(explicit.fromShotId, "s1");
    assert.equal(explicit.source, "explicit");
    // 整集连续续接：第 2 镜起自动续接同集上一镜，首镜不续接
    const epFirst = resolveContinuation(s1, all, { continuousEpisodes: [1], continuousEpisodeMode: "extend" });
    assert.equal(epFirst.mode, "none");
    assert.equal(epFirst.episodeContinuous, true);
    const epSecond = resolveContinuation(s2, all, { continuousEpisodes: [1], continuousEpisodeMode: "extend" });
    assert.equal(epSecond.mode, "extend");
    assert.equal(epSecond.fromShotId, "s1");
    assert.equal(epSecond.source, "episode");

    const prev = s1;
    const extendWithAudio = buildContinuationPrompt("雨夜霓虹中女主回头", { mode: "extend", prevShot: prev, audioReference: true });
    for (const kw of [
        "雨夜霓虹中女主回头",
        "【续接连续性约束】",
        "人物身份与五官",
        "服装与配饰",
        "光线色温",
        "动作惯性",
        "镜头轴线",
        'video_mode="extend"',
        "videos[0]",
        "【参考顺序】",
        "全项目统一参考顺序：角色主锚点 → 角色多视角参考 → 场景 → 首帧 → 尾帧",
        "【声线与音频参考】",
        "audios[0]",
        "环境音底噪",
    ]) {
        assert.ok(extendWithAudio.includes(kw), `extend 提示词应包含：${kw}`);
    }
    const lastFrameNoAudio = buildContinuationPrompt("雨夜霓虹中女主回头", { mode: "last_frame", prevShot: prev, audioReference: false });
    assert.ok(lastFrameNoAudio.includes("上一镜尾帧作为本镜首帧"));
    assert.ok(lastFrameNoAudio.includes("已跳过音频参考"));
    assert.ok(!lastFrameNoAudio.includes("audios[0]"));
    const noAudioField = buildContinuationPrompt("提示词", { mode: "extend", prevShot: prev });
    assert.ok(!noAudioField.includes("【声线与音频参考】"));
});

test("HTTP 续集链：续接上一镜 extend（无音轨跳过 audios / 有音轨传 audios 声线参考）、last_frame 尾帧首帧与参考顺序、上游未出片阻断", async () => {
    const h = await createHarness();
    try {
        const char1 = await mkImageAsset(h.assets, "女主", "character");
        const char2 = await mkImageAsset(h.assets, "男主", "character");
        const scene1 = await mkImageAsset(h.assets, "雨夜街角", "scene");
        const image1 = await mkImageAsset(h.assets, "分镜图", "image");
        const lastFrame = await mkImageAsset(h.assets, "目标尾帧", "image");
        const project = await h.storyboard.createProject({ title: "续集链测试", logline: "测试", aspectRatio: "16:9" });
        const base = {
            episode: 1,
            scene: 1,
            camera: "中景",
            durationSec: 3,
            aspectRatio: "16:9",
            characterAssetIds: [char1, char2],
            sceneAssetId: scene1,
            imageAssetId: image1,
            prompt: "雨夜霓虹中女主回头望向镜头",
            dialogue: "",
        };
        const shot1 = await h.storyboard.upsertShot(project.id, { ...base, shot: 1, title: "第一镜", sortOrder: 0 });
        const shot2 = await h.storyboard.upsertShot(project.id, {
            ...base,
            shot: 2,
            title: "第二镜",
            sortOrder: 1,
            prompt: "女主继续向前奔跑",
            continueFromShotId: shot1.id,
            continuationMode: "extend",
        });
        const shot3 = await h.storyboard.upsertShot(project.id, {
            ...base,
            shot: 3,
            title: "第三镜",
            sortOrder: 2,
            prompt: "女主推开天台大门",
            lastFrameAssetId: lastFrame,
            continueFromShotId: shot1.id,
            continuationMode: "last_frame",
        });

        // 1) 上一镜尚未出片 → 续接镜头被阻断（409，不调用 Provider）
        const blocked = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shot2.id}/regenerate`, {
            method: "POST",
            body: JSON.stringify({ kind: "video" }),
        });
        assert.equal(blocked.status, 409);
        assert.equal(blocked.json.error.code, "CONTINUATION_UPSTREAM_NOT_READY");

        // 2) 第一镜正常出片（mock 生成 3s 静态无音轨视频，自动质检记录）
        const first = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shot1.id}/regenerate`, {
            method: "POST",
            body: JSON.stringify({ kind: "video" }),
        });
        assert.equal(first.status, 200);
        const shot1VideoId = first.json.shot.videoAssetId as string;
        assert.ok(shot1VideoId);
        assert.ok(first.json.qc, "出片后应自动写入本地质检记录");
        assert.equal(first.json.qc.generationKind, "regenerate");
        assert.equal(first.json.qc.passed, false);
        assert.ok(first.json.qc.issues.some((i: { code: string }) => i.code === "freeze"));

        // 3) 第二镜 extend 续接：给第一镜挂一段无音轨成片 → inputAudios 缺省、提示词标明已跳过、audioReference.available=false
        const silentVideoPath = path.join(h.dir, "prev_silent.mp4");
        await synthVideo(silentVideoPath, { withAudio: false });
        const silentVideoAsset = await h.assets.saveAssetFromFile(silentVideoPath, "video/mp4", {
            category: "video",
            name: "第一镜无音轨成片",
            tags: [`项目:${project.id}`],
            metadata: { projectId: project.id, shotId: shot1.id },
        });
        await h.storyboard.upsertShot(project.id, { ...shot1, videoAssetId: silentVideoAsset.id, status: "video_ready" });
        const second = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shot2.id}/regenerate`, {
            method: "POST",
            body: JSON.stringify({ kind: "video" }),
        });
        assert.equal(second.status, 200);
        assert.equal(second.json.task.params.videoMode, "extend");
        assert.ok(Array.isArray(second.json.task.params.inputVideos));
        assert.ok(String(second.json.task.params.inputVideos[0]).startsWith("data:video/mp4;base64,"));
        assert.equal(second.json.task.params.inputAudios, undefined);
        assert.ok(second.json.task.prompt.includes("【续接连续性约束】"));
        assert.ok(second.json.task.prompt.includes("已跳过音频参考"));
        assert.equal(second.json.continuation.mode, "extend");
        assert.equal(second.json.continuation.audioReference.available, false);
        // 统一参考顺序：角色参考（遗留的额外角色图按角色顺序）在前，场景其后，首帧（分镜图）最后
        assert.deepEqual(second.json.lockedReferences.referenceAssetIds, [char1, char2, scene1, image1]);
        assert.ok(second.json.shot.videoAssetId);
        // 无音轨时不得提取出续接音频资产
        assert.equal(
            h.assets.listAssets({ category: "voice" }).filter((a) => a.metadata?.role === "continuation_audio").length,
            0,
        );

        // 4) 给第一镜换成带音轨的合成动态视频 → 第二镜 extend 传 audios（mp3 data URL）作为声线参考
        const audioVideoPath = path.join(h.dir, "prev_with_audio.mp4");
        await synthVideo(audioVideoPath, { withAudio: true });
        const audioVideoAsset = await h.assets.saveAssetFromFile(audioVideoPath, "video/mp4", {
            category: "video",
            name: "第一镜带音轨成片",
            tags: [`项目:${project.id}`],
            metadata: { projectId: project.id, shotId: shot1.id },
        });
        await h.storyboard.upsertShot(project.id, { ...shot1, videoAssetId: audioVideoAsset.id, status: "video_ready" });

        const secondWithAudio = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shot2.id}/regenerate`, {
            method: "POST",
            body: JSON.stringify({ kind: "video" }),
        });
        assert.equal(secondWithAudio.status, 200);
        assert.equal(secondWithAudio.json.task.params.videoMode, "extend");
        assert.ok(Array.isArray(secondWithAudio.json.task.params.inputAudios));
        assert.ok(String(secondWithAudio.json.task.params.inputAudios[0]).startsWith("data:audio/mpeg;base64,"));
        assert.equal(secondWithAudio.json.continuation.audioReference.available, true);
        assert.ok(secondWithAudio.json.task.prompt.includes("【声线与音频参考】"));
        assert.ok(secondWithAudio.json.task.prompt.includes("audios[0]"));
        const voiceAsset = h.assets
            .listAssets({ category: "voice" })
            .find((a) => a.metadata?.role === "continuation_audio" && a.metadata?.sourceVideoAssetId === audioVideoAsset.id);
        assert.ok(voiceAsset, "应提取并入库上一镜音轨资产");
        assert.ok(voiceAsset!.tags.includes("续接声线参考"));
        assert.equal(voiceAsset!.metadata?.format, "mp3");

        // 5) 第三镜 last_frame：上一镜尾帧作为本镜首帧，角色/场景参考顺序保持不变
        const third = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shot3.id}/regenerate`, {
            method: "POST",
            body: JSON.stringify({ kind: "video" }),
        });
        assert.equal(third.status, 200);
        const refs = third.json.task.referenceAssetIds as string[];
        assert.equal(third.json.continuation.mode, "last_frame");
        // 统一参考顺序：角色参考 → 场景 → 首帧（上一镜尾帧）→ 尾帧（分镜显式尾帧）
        const frameAsset = h.assets.getAsset(refs[3]);
        assert.ok(frameAsset);
        assert.equal(frameAsset!.metadata?.role, "continuation_last_frame");
        assert.equal(frameAsset!.metadata?.sourceVideoAssetId, audioVideoAsset.id);
        assert.deepEqual(refs, [char1, char2, scene1, refs[3], lastFrame]);
        assert.equal(third.json.task.params.firstFrameAssetId, refs[3]);
        assert.equal(third.json.task.params.lastFrameAssetId, lastFrame);
        assert.ok(third.json.task.prompt.includes("上一镜尾帧作为本镜首帧"));
        assert.equal(third.json.continuation.audioReference.available, true);
        assert.ok(Array.isArray(third.json.task.params.inputAudios));

        // 6) 链状态查询：上游已出片 → 续接镜头 ready/pending；audioReference 正确
        const chainRes = await api(h.baseUrl, `/api/studio/projects/${project.id}/video-chain`);
        assert.equal(chainRes.status, 200);
        const step2 = chainRes.json.chain.find((s: { shotId: string }) => s.shotId === shot2.id);
        assert.equal(step2.continuation.mode, "extend");
        assert.equal(step2.continuation.source, "explicit");
        assert.equal(step2.audioReference.available, true);
        assert.ok(["ready", "pending"].includes(step2.state));
    } finally {
        await h.close();
    }
});

test("批量出片串行续接链：按依赖顺序执行、上游失败下游阻断不调用 Provider；整集连续续接状态", async () => {
    const h = await createHarness();
    try {
        const { pipeline, shots } = await h.orchestrator.startPipeline({
            idea: "雨夜霓虹中侦探追踪神秘信号",
            aspectRatio: "16:9",
            shotCount: 3,
        });
        await h.orchestrator.approveGate(pipeline.id, { gate: "scriptApproved", approved: true });
        await confirmDraftProfiles(h, pipeline.projectId);
        for (const gate of ["castingLocked", "storyboardApproved", "renderApproved"]) {
            await h.orchestrator.approveGate(pipeline.id, { gate: gate as never, approved: true });
        }
        // 整集连续续接
        const patch = await api(h.baseUrl, `/api/studio/projects/${pipeline.projectId}/continuation`, {
            method: "PATCH",
            body: JSON.stringify({ episode: 1, enabled: true, mode: "extend" }),
        });
        assert.equal(patch.status, 200);
        assert.deepEqual(patch.json.project.memory.continuousEpisodes, [1]);

        // 未出片前链状态：第 1 镜 pending，第 2/3 镜 blocked
        const chainBefore = await new ContinuationService(h.storage, h.assets, h.storyboard).buildChainStatus(pipeline.projectId);
        assert.equal(chainBefore[0].state, "pending");
        assert.equal(chainBefore[1].state, "blocked");
        assert.equal(chainBefore[1].continuation?.source, "episode");
        assert.equal(chainBefore[2].state, "blocked");

        const result = await h.orchestrator.runBatchVideos(pipeline.id);
        assert.equal(result.tasks.length, 3);
        assert.deepEqual(
            result.chain.map((s) => s.state),
            ["completed", "completed", "completed"],
        );
        assert.equal(result.chain[0].continuation, null);
        assert.equal(result.chain[1].continuation?.source, "episode");
        assert.equal(result.chain[1].continuation?.fromShotId, shots[0].id);
        assert.equal(result.chain[2].continuation?.fromShotId, shots[1].id);
        // mock 成片自带 sine 音轨 → 自动提取为 audios 声线参考并在链步骤标明
        assert.equal(result.chain[1].audioReference?.available, true);
        assert.equal(result.chain[2].audioReference?.available, true);
        assert.ok(result.chain[1].qc, "批量出片后应自动质检");
        const videoTasks = result.tasks.filter((t) => t.kind === "video");
        assert.ok(videoTasks[1].prompt.includes("【续接连续性约束】"));
        assert.equal(videoTasks[1].params.videoMode, "extend");
        assert.ok(String((videoTasks[1].params.inputVideos as string[])[0]).startsWith("data:video/mp4;base64,"));
        assert.ok(String((videoTasks[1].params.inputAudios as string[])[0]).startsWith("data:audio/mpeg;base64,"));
        assert.ok(videoTasks[1].prompt.includes("【声线与音频参考】"));
        assert.ok(videoTasks[1].prompt.includes("audios[0]"));

        // 上游失败 → 下游阻断：模拟第 1 镜任务失败
        const p2 = await h.orchestrator.startPipeline({ idea: "第二集雨夜追逐反转", aspectRatio: "16:9", shotCount: 3 });
        await h.orchestrator.approveGate(p2.pipeline.id, { gate: "scriptApproved", approved: true });
        await confirmDraftProfiles(h, p2.pipeline.projectId);
        for (const gate of ["castingLocked", "storyboardApproved", "renderApproved"]) {
            await h.orchestrator.approveGate(p2.pipeline.id, { gate: gate as never, approved: true });
        }
        await api(h.baseUrl, `/api/studio/projects/${p2.pipeline.projectId}/continuation`, {
            method: "PATCH",
            body: JSON.stringify({ episode: p2.pipeline.episodeNumber, enabled: true, mode: "extend" }),
        });
        const firstShotId = p2.shots[0].id;
        const origSubmit = h.providers.submitTask.bind(h.providers);
        let videoSubmitCalls = 0;
        h.providers.submitTask = (async (input: any, opts: any) => {
            if (input.kind === "video") {
                videoSubmitCalls += 1;
                if (input.shotId === firstShotId) {
                    return {
                        task: {
                            id: "task_sim_failed",
                            kind: "video",
                            status: "failed",
                            errorMessage: "模拟上游视频任务失败",
                            prompt: input.prompt,
                            params: input.params ?? {},
                            referenceAssetIds: input.referenceAssetIds ?? [],
                        },
                        deduplicated: false,
                    } as any;
                }
            }
            return origSubmit(input, opts);
        }) as typeof h.providers.submitTask;
        const failedRun = await h.orchestrator.runBatchVideos(p2.pipeline.id);
        assert.equal(videoSubmitCalls, 1, "上游失败后下游续接镜头不得调用 Provider");
        assert.equal(failedRun.tasks.length, 1, "只记录上游失败任务，下游未调用 Provider");
        assert.deepEqual(
            failedRun.chain.map((s) => s.state),
            ["failed", "blocked", "blocked"],
        );
        assert.ok(failedRun.chain[1].reason?.includes("已阻断"));
        assert.ok(failedRun.chain[2].reason?.includes("已阻断"));
    } finally {
        await h.close();
    }
});

test("自动质检与带反馈重抽：质检记录入库、人工确认、提示词拼装、旧版本保留、重试上限与已通过拒绝", async () => {
    const h = await createHarness();
    try {
        const project = await h.storyboard.createProject({ title: "质检重抽测试", logline: "测试", aspectRatio: "16:9" });
        const shot = await h.storyboard.upsertShot(project.id, {
            episode: 1,
            scene: 1,
            shot: 1,
            title: "雨夜回头",
            prompt: "雨夜霓虹中女主回头望向镜头",
            dialogue: "",
            camera: "中景",
            durationSec: 3,
            aspectRatio: "16:9",
        });
        const shotNoVideo = await h.storyboard.upsertShot(project.id, {
            episode: 1,
            scene: 1,
            shot: 2,
            title: "无视频镜头",
            prompt: "空镜",
            dialogue: "",
            camera: "远景",
            durationSec: 3,
            aspectRatio: "16:9",
        });

        // 无成片质检 → 409 VIDEO_NOT_READY
        const noVideo = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shotNoVideo.id}/qc`, { method: "POST", body: "{}" });
        assert.equal(noVideo.status, 409);
        assert.equal(noVideo.json.error.code, "VIDEO_NOT_READY");

        // 出片（mock 3s 静态视频）→ 自动质检：静帧未通过
        const gen = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shot.id}/regenerate`, {
            method: "POST",
            body: JSON.stringify({ kind: "video" }),
        });
        assert.equal(gen.status, 200);
        const oldVideoId = gen.json.shot.videoAssetId as string;
        assert.ok(oldVideoId);
        assert.equal(gen.json.qc.passed, false);
        assert.ok(gen.json.qc.issues.some((i: { code: string }) => i.code === "freeze"));
        const attempt1 = gen.json.qc.attemptNo;

        // 手动再质检 → 新增尝试记录（历史可查）
        const manual = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shot.id}/qc`, { method: "POST", body: "{}" });
        assert.equal(manual.status, 200);
        assert.equal(manual.json.record.generationKind, "manual_qc");
        assert.equal(manual.json.record.attemptNo, attempt1 + 1);
        assert.equal(manual.json.records.length, 2);

        // 无人工确认 → 409 CONFIRM_REQUIRED
        const noConfirm = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shot.id}/qc-reroll`, {
            method: "POST",
            body: JSON.stringify({ maxRetries: 1 }),
        });
        assert.equal(noConfirm.status, 409);
        assert.equal(noConfirm.json.error.code, "CONFIRM_REQUIRED");

        // 人工确认后带反馈重抽
        const reroll = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shot.id}/qc-reroll`, {
            method: "POST",
            body: JSON.stringify({ confirm: true, maxRetries: 1, feedback: "增加镜头运动避免静止" }),
        });
        assert.equal(reroll.status, 200);
        const newVideoId = reroll.json.shot.videoAssetId as string;
        assert.notEqual(newVideoId, oldVideoId);
        assert.ok(h.assets.getAsset(oldVideoId), "旧版本视频资产必须保留不覆盖");
        const newAsset = h.assets.getAsset(newVideoId)!;
        assert.equal(newAsset.parentAssetId, oldVideoId);
        assert.ok(newAsset.tags.includes("带反馈重抽"));
        assert.equal(newAsset.metadata?.generationKind, "feedback_reroll");
        assert.ok(reroll.json.feedbackPrompt.includes("【质检问题修正要求】"));
        assert.ok(reroll.json.feedbackPrompt.includes("静帧"));
        assert.ok(reroll.json.feedbackPrompt.includes("补充修正要求：增加镜头运动避免静止"));
        assert.ok(reroll.json.task.prompt.includes("【质检问题修正要求】"));
        assert.equal(reroll.json.qc.generationKind, "feedback_reroll");
        assert.equal(reroll.json.qc.attemptNo, attempt1 + 2);
        assert.equal(reroll.json.feedbackRerolls, 1);
        assert.equal(reroll.json.maxRetries, 1);

        // 已达上限 → 409 QC_RETRY_LIMIT（不自动无限扣额度）
        const limited = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shot.id}/qc-reroll`, {
            method: "POST",
            body: JSON.stringify({ confirm: true, maxRetries: 1 }),
        });
        assert.equal(limited.status, 409);
        assert.equal(limited.json.error.code, "QC_RETRY_LIMIT");

        // 质检历史查询
        const hist = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shot.id}/qc`);
        assert.equal(hist.status, 200);
        assert.equal(hist.json.records.length, 3);
        assert.deepEqual(
            hist.json.records.map((r: { generationKind: string }) => r.generationKind),
            ["feedback_reroll", "manual_qc", "regenerate"],
        );
        assert.equal(hist.json.feedbackRerolls, 1);
        assert.equal(hist.json.maxRetries, 1);
        assert.ok(hist.json.latest.metrics.engine === "ffmpeg-local");

        // workspace 聚合返回 qcRecords 与 videoChain
        const ws = await api(h.baseUrl, `/api/studio/projects/${project.id}/workspace`);
        assert.equal(ws.status, 200);
        assert.ok(Array.isArray(ws.json.qcRecords) && ws.json.qcRecords.length === 3);
        assert.ok(Array.isArray(ws.json.videoChain) && ws.json.videoChain.length === 2);

        // 已通过的视频：重抽被拒 409 QC_PASSED
        const goodPath = path.join(h.dir, "good.mp4");
        await synthVideo(goodPath, { withAudio: true });
        const goodAsset = await h.assets.saveAssetFromFile(goodPath, "video/mp4", {
            category: "video",
            name: "清晰动态成片",
            tags: [`项目:${project.id}`],
        });
        const passedShot = await h.storyboard.upsertShot(project.id, {
            episode: 1,
            scene: 1,
            shot: 3,
            title: "质检通过镜头",
            prompt: "清晰动态镜头",
            dialogue: "",
            camera: "中景",
            durationSec: 2,
            aspectRatio: "16:9",
            videoAssetId: goodAsset.id,
            status: "video_ready",
        });
        const qcPass = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${passedShot.id}/qc`, { method: "POST", body: "{}" });
        assert.equal(qcPass.status, 200);
        assert.equal(qcPass.json.record.passed, true);
        assert.equal(qcPass.json.record.metrics.hasAudio, true);
        const rejectPassed = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${passedShot.id}/qc-reroll`, {
            method: "POST",
            body: JSON.stringify({ confirm: true }),
        });
        assert.equal(rejectPassed.status, 409);
        assert.equal(rejectPassed.json.error.code, "QC_PASSED");
    } finally {
        await h.close();
    }
});

test("固定 TTS 音色：项目旁白音色与角色固定音色复用、显式覆盖、台词为空报错，资产/音轨/分镜绑定", async () => {
    const h = await createHarness();
    try {
        const project = await h.storyboard.createProject({ title: "固定音色测试", logline: "测试", aspectRatio: "9:16" });
        const voicePatch = await api(h.baseUrl, `/api/studio/projects/${project.id}/voice`, {
            method: "PATCH",
            body: JSON.stringify({
                ttsVoice: "zh-CN-XiaoxiaoNeural",
                qcMaxRetries: 3,
                characters: [
                    { name: "林晚", voice: "zh-CN-XiaoyiNeural" },
                    { name: "陈默", voice: "zh-CN-YunxiNeural" },
                ],
            }),
        });
        assert.equal(voicePatch.status, 200);
        assert.equal(voicePatch.json.project.memory.ttsVoice, "zh-CN-XiaoxiaoNeural");
        assert.equal(voicePatch.json.project.memory.qcMaxRetries, 3);
        const charLin = voicePatch.json.project.memory.characters.find((c: { name: string }) => c.name === "林晚");
        assert.equal(charLin.voice, "zh-CN-XiaoyiNeural");

        const shotNarr = await h.storyboard.upsertShot(project.id, {
            episode: 1,
            scene: 1,
            shot: 1,
            title: "旁白镜头",
            prompt: "雨夜霓虹",
            dialogue: "旁白：雨夜霓虹倒映在湿漉漉的路面上。",
            camera: "远景",
            durationSec: 4,
            aspectRatio: "9:16",
        });
        const shotLin = await h.storyboard.upsertShot(project.id, {
            episode: 1,
            scene: 1,
            shot: 2,
            title: "林晚台词",
            prompt: "女主回头",
            dialogue: "林晚：「快走，别回头！」",
            camera: "近景",
            durationSec: 4,
            aspectRatio: "9:16",
        });
        const shotEmpty = await h.storyboard.upsertShot(project.id, {
            episode: 1,
            scene: 1,
            shot: 3,
            title: "无台词镜头",
            prompt: "空镜",
            dialogue: "",
            camera: "远景",
            durationSec: 3,
            aspectRatio: "9:16",
        });

        // 1) 旁白镜头不传 voice → 使用项目固定旁白音色，去掉“旁白：”前缀
        const n1 = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shotNarr.id}/narration`, {
            method: "POST",
            body: "{}",
        });
        assert.equal(n1.status, 201);
        assert.equal(n1.json.voice, "zh-CN-XiaoxiaoNeural");
        assert.equal(n1.json.voiceSource, "project");
        assert.equal(n1.json.text, "雨夜霓虹倒映在湿漉漉的路面上。");
        assert.equal(n1.json.track.kind, "voice");
        assert.equal(n1.json.track.metadata.ttsVoice, "zh-CN-XiaoxiaoNeural");
        assert.equal(n1.json.track.metadata.voiceSource, "project");
        assert.equal(n1.json.shot.audioAssetId, n1.json.track.assetId);
        const narrAsset = h.assets.getAsset(n1.json.track.assetId)!;
        assert.equal(narrAsset.category, "voice");
        assert.ok(narrAsset.tags.includes("项目固定音色"));
        assert.ok(narrAsset.tags.includes("zh-CN-XiaoxiaoNeural"));
        assert.equal(narrAsset.metadata?.ttsVoice, "zh-CN-XiaoxiaoNeural");

        // 2) 角色台词 → 角色固定音色优先
        const n2 = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shotLin.id}/narration`, {
            method: "POST",
            body: "{}",
        });
        assert.equal(n2.status, 201);
        assert.equal(n2.json.voice, "zh-CN-XiaoyiNeural");
        assert.equal(n2.json.voiceSource, "character");
        assert.equal(n2.json.text, "快走，别回头！");
        const linAsset = h.assets.getAsset(n2.json.track.assetId)!;
        assert.ok(linAsset.tags.includes("角色音色:林晚"));
        assert.equal(linAsset.metadata?.characterName, "林晚");

        // 3) 整条分镜再生成一句旁白（不同镜头不传 voice）→ 仍复用同一项目固定音色
        const shotNarr2 = await h.storyboard.upsertShot(project.id, {
            episode: 1,
            scene: 2,
            shot: 1,
            title: "旁白镜头 2",
            prompt: "天台",
            dialogue: "旁白：真正的幕后之人早已在下一站等候。",
            camera: "远景",
            durationSec: 4,
            aspectRatio: "9:16",
        });
        const n3 = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shotNarr2.id}/narration`, {
            method: "POST",
            body: "{}",
        });
        assert.equal(n3.status, 201);
        assert.equal(n3.json.voice, "zh-CN-XiaoxiaoNeural");
        assert.equal(n3.json.voiceSource, "project");

        // 4) 显式 voice 覆盖项目/角色音色
        const n4 = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shotLin.id}/narration`, {
            method: "POST",
            body: JSON.stringify({ voice: "alloy" }),
        });
        assert.equal(n4.status, 201);
        assert.equal(n4.json.voice, "alloy");
        assert.equal(n4.json.voiceSource, "explicit");

        // 5) 台词为空 → 400
        const n5 = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shotEmpty.id}/narration`, {
            method: "POST",
            body: "{}",
        });
        assert.equal(n5.status, 400);
        assert.equal(n5.json.error.code, "SHOT_DIALOGUE_EMPTY");

        // 6) 清空项目旁白音色后回退默认 alloy
        const clear = await api(h.baseUrl, `/api/studio/projects/${project.id}/voice`, {
            method: "PATCH",
            body: JSON.stringify({ ttsVoice: null }),
        });
        assert.equal(clear.status, 200);
        assert.equal(clear.json.project.memory.ttsVoice, undefined);
        const shotNarr3 = await h.storyboard.upsertShot(project.id, {
            episode: 2,
            scene: 1,
            shot: 1,
            title: "旁白镜头 3",
            prompt: "街角",
            dialogue: "雨还在下。",
            camera: "远景",
            durationSec: 3,
            aspectRatio: "9:16",
        });
        const n6 = await api(h.baseUrl, `/api/studio/projects/${project.id}/shots/${shotNarr3.id}/narration`, {
            method: "POST",
            body: "{}",
        });
        assert.equal(n6.status, 201);
        assert.equal(n6.json.voice, "alloy");
        assert.equal(n6.json.voiceSource, "default");

        // 7) 音轨频道记录了固定音色 metadata
        const tracks = h.audio.listTracks().filter((t) => t.kind === "voice");
        assert.ok(tracks.length >= 5);
        assert.ok(tracks.some((t) => t.metadata?.ttsVoice === "zh-CN-XiaoxiaoNeural"));
    } finally {
        await h.close();
    }
});
