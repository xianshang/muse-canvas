import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { FsStorage } from "../storage/fs-storage.js";
import { ProviderManager } from "../providers/manager.js";
import { mountStudio } from "../server/studio.js";
import { StudioAssetService } from "./assets.js";
import { SoundChannelService } from "./audio.js";
import {
    buildZipBuffer,
    extractZipSafely,
    IntakeSecurityError,
    StudioIntakeService,
} from "./intake.js";
import { AgentOrchestratorService } from "./orchestrator.js";
import { PromptLibraryService } from "./prompts.js";
import { StoryboardService } from "./storyboard.js";

const SAMPLE_PNG_1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
);
const SAMPLE_PNG_2 = Buffer.concat([SAMPLE_PNG_1, Buffer.from("shot-frame-2")]);
const SAMPLE_FAKE_MP4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
const SAMPLE_FAKE_WAV = Buffer.from("RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x44\xac\x00\x00\x88\x58\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00", "binary");

test("ZIP 安全校验：严格拦截 ../ 目录穿越与绝对路径 Zip-Slip 攻击", () => {
    const evilRelativeZip = buildZipBuffer([
        { path: "script.md", content: "# 正常脚本" },
        { path: "../evil.txt", content: "pwned" },
    ]);
    assert.throws(
        () => extractZipSafely(evilRelativeZip),
        (err: unknown) => err instanceof IntakeSecurityError && err.code === "ZIP_SLIP_REJECTED",
    );

    const evilAbsoluteZip = buildZipBuffer([
        { path: "/etc/passwd", content: "root:x:0:0" },
    ]);
    assert.throws(
        () => extractZipSafely(evilAbsoluteZip),
        (err: unknown) => err instanceof IntakeSecurityError && err.code === "ZIP_SLIP_REJECTED",
    );

    const evilWinZip = buildZipBuffer([
        { path: "C:\\Windows\\system.ini", content: "bad" },
    ]);
    assert.throws(
        () => extractZipSafely(evilWinZip),
        (err: unknown) => err instanceof IntakeSecurityError && err.code === "ZIP_SLIP_REJECTED",
    );
});

test("智能 5 模式导入全链路测试：一句话创意 / 剧本 / 分镜表 / 现成素材 / 半成品 ZIP 续接与不覆盖旧资产", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-intake-test-"));
    try {
        const storage = await FsStorage.open(dir);
        const providers = await ProviderManager.open(storage);
        const assets = new StudioAssetService(storage);
        const prompts = new PromptLibraryService(storage);
        const storyboard = new StoryboardService(storage, assets);
        const orchestrator = new AgentOrchestratorService(storage, providers, assets, storyboard);
        const audio = await SoundChannelService.open(storage, assets, providers);
        const intake = new StudioIntakeService(storage, assets, storyboard, orchestrator, audio);

        // 预置一个已有资产，验证后续所有导入均不会覆盖它
        const preExisting = await assets.saveAssetFromBuffer(SAMPLE_PNG_1, "image/png", {
            category: "character",
            name: "原有已锁角色",
            lockImmediately: true,
        });

        // ─── 模式 1：一句话创意 -> 停在阶段 1（剧本草案） ─────────────────────
        const resIdea = await intake.processIntake({
            text: "雨夜女侦探在赛博旧街追查失窃的时间码怀表",
            aspectRatio: "9:16",
        });
        assert.equal(resIdea.mode, "idea");
        assert.equal(resIdea.resumedStage, 1);
        assert.equal(resIdea.pipeline.stage, "script_draft");
        assert.equal(resIdea.pipeline.gates.scriptApproved, false);
        assert.equal(resIdea.shots.length, 4);
        assert.equal(resIdea.confirmationCard.action.gate, "scriptApproved");

        // ─── 模式 2：现成大纲/剧本 -> 跳过编剧，直达阶段 2（角色定妆） ──────────
        const scriptMd = `# 霓虹归途\n角色：苏念、顾沉\n\n第一场：雨夜地下车库\n苏念撑着黑伞走到监控盲区，手里紧握加密存储卡。\n苏念：「今晚之前必须把这份名单送出去。」\n\n第二场：高架桥霓虹雨幕\n顾沉驾驶黑色越野车截停出口，车灯照亮积水。\n顾沉：「你以为换了车牌我就会认不出你？」`;
        const resScript = await intake.processIntake({
            files: [{ filename: "霓虹归途剧本.md", mimeType: "text/markdown", buffer: Buffer.from(scriptMd, "utf8") }],
        });
        assert.equal(resScript.mode, "script");
        assert.equal(resScript.resumedStage, 2);
        assert.equal(resScript.pipeline.gates.scriptApproved, true);
        assert.equal(resScript.pipeline.gates.castingLocked, false);
        assert.ok(resScript.pipeline.assetPlan!.characters.some((c) => c.name === "苏念"));
        assert.ok(resScript.shots.length >= 2);

        // ─── 模式 3：现成分镜表（JSON + CSV + 编号文本）-> 直接生成分镜卡并投影画布 ─
        const csvContent = [
            "镜号,场号,标题,景别,画面,台词,时长",
            '1,1,雨夜开场,低机位缓推,霓虹雨夜旧街积水倒影，主角走入画面,林晚：「时间不多了。」,5',
            '2,1,怀表特写,微距特写,黄铜怀表亮起冷蓝全息刻度,林晚：「竟然是明天的日期。」,4',
            '3,2,天台对峙,过肩正反打,两位主角在雨幕天台玻璃前对望,陈默：「把东西交出来。」,5',
        ].join("\n");
        const resBoardCsv = await intake.processIntake({
            files: [{ filename: "ep01_storyboard.csv", mimeType: "text/csv", buffer: Buffer.from(csvContent, "utf8") }],
        });
        assert.equal(resBoardCsv.mode, "storyboard");
        assert.equal(resBoardCsv.shots.length, 3);
        assert.equal(resBoardCsv.pipeline.gates.scriptApproved, true);
        const syncedCanvas = await storyboard.syncFromCanvas(resBoardCsv.project.id);
        assert.equal(syncedCanvas.shots.length, 3);

        const numberedBoard = [
            "镜1：【开场】景别：航拍远景 | 画面：暴雨笼罩未来港口，货轮鸣笛 | 台词：旁白：「失踪案发生在零点。」 | 5秒",
            "镜2：【线索】景别：特写 | 画面：女侦探拾起浸水芯片 | 台词：林晚：「芯片还在发烫。」 | 4秒",
        ].join("\n");
        const resBoardText = await intake.processIntake({ text: numberedBoard });
        assert.equal(resBoardText.mode, "storyboard");
        assert.equal(resBoardText.shots.length, 2);

        // ─── 模式 4：现成素材（角色图 -> 阶段 2；视频+音频 -> 直达阶段 5 混音成片） ─
        const resCharAsset = await intake.processIntake({
            files: [{ filename: "character_林晚定妆.png", mimeType: "image/png", buffer: SAMPLE_PNG_1 }],
        });
        assert.equal(resCharAsset.mode, "assets");
        assert.equal(resCharAsset.resumedStage, 2);
        assert.equal(resCharAsset.ingestedAssets.length, 1);
        assert.equal(resCharAsset.ingestedAssets[0].category, "character");
        assert.equal(resCharAsset.ingestedAssets[0].deduplicated, true);
        // 确认原有资产完好无损且锁定状态未被覆盖
        assert.equal(assets.getAsset(preExisting.id)?.name, "原有已锁角色");
        assert.equal(assets.getAsset(preExisting.id)?.locked, true);

        const resVideoAssets = await intake.processIntake({
            files: [
                { filename: "shot01.mp4", mimeType: "video/mp4", buffer: SAMPLE_FAKE_MP4 },
                { filename: "shot02.mp4", mimeType: "video/mp4", buffer: Buffer.concat([SAMPLE_FAKE_MP4, Buffer.from("02")]) },
                { filename: "rain_bgm.wav", mimeType: "audio/wav", buffer: SAMPLE_FAKE_WAV },
            ],
        });
        assert.equal(resVideoAssets.mode, "assets");
        assert.equal(resVideoAssets.resumedStage, 5);
        assert.equal(resVideoAssets.pipeline.stage, "videos_generated");
        assert.equal(resVideoAssets.shots.length, 2);
        assert.ok(resVideoAssets.shots.every((s) => Boolean(s.videoAssetId)));
        assert.equal(resVideoAssets.confirmationCard.action.type, "assemble_video");

        // ─── 模式 5：打包半成品项目 (.zip) 精准续接 ─────────────────────────────
        // 5A：剧本 + 角色图 + 分镜表（尚无分镜图） -> 自动锁定角色，精准续接到阶段 3（分镜图）
        const halfZipStage3 = buildZipBuffer([
            { path: "project/script.md", content: "# 失落时钟\n角色：陆知行、沈璃\n第一场：古董钟表店\n陆知行推门进入。" },
            {
                path: "project/storyboard.json",
                content: JSON.stringify({
                    title: "失落时钟",
                    shots: [
                        { shot: 1, title: "钟表店雨夜", prompt: "霓虹雨夜古董钟表店橱窗", dialogue: "陆知行：「这块表停在十年前。」", durationSec: 5 },
                        { shot: 2, title: "齿轮微距", prompt: "怀表金色齿轮逆向转动", dialogue: "沈璃：「别碰发条。」", durationSec: 4 },
                    ],
                }),
            },
            { path: "project/characters/陆知行.png", content: SAMPLE_PNG_1 },
        ]);
        const resZip3 = await intake.processIntake({
            files: [{ filename: "失落时钟_半成品.zip", mimeType: "application/zip", buffer: halfZipStage3 }],
        });
        assert.equal(resZip3.mode, "project_zip");
        assert.equal(resZip3.resumedStage, 3);
        assert.equal(resZip3.pipeline.gates.scriptApproved, true);
        assert.equal(resZip3.pipeline.gates.castingLocked, true);
        assert.equal(resZip3.pipeline.gates.storyboardApproved, false);
        assert.equal(resZip3.shots.length, 2);
        assert.equal(resZip3.confirmationCard.action.type, "run_images");

        // 5B：剧本 + 角色图 + 分镜表 + 已有分镜图 + BGM（尚无视频）-> 精准续接到阶段 4（分镜视频）
        const halfZipStage4 = buildZipBuffer([
            { path: "script.md", content: "# 深海信号\n角色：江屿\n第一场：深海潜艇舱内" },
            {
                path: "storyboard.json",
                content: JSON.stringify({
                    title: "深海信号",
                    shots: [
                        { shot: 1, title: "声呐警报", prompt: "深海潜艇红色警报灯闪烁", durationSec: 5 },
                        { shot: 2, title: "舷窗蓝光", prompt: "巨型发光生物掠过潜艇舷窗", durationSec: 5 },
                    ],
                }),
            },
            { path: "characters/江屿.png", content: SAMPLE_PNG_1 },
            { path: "shots/shot01.png", content: SAMPLE_PNG_1 },
            { path: "shots/shot02.png", content: SAMPLE_PNG_2 },
            { path: "audio/deep_bgm.wav", content: SAMPLE_FAKE_WAV },
        ]);
        const resZip4 = await intake.processIntake({
            files: [{ filename: "深海信号_分镜图完成版.zip", mimeType: "application/zip", buffer: halfZipStage4 }],
        });
        assert.equal(resZip4.mode, "project_zip");
        assert.equal(resZip4.resumedStage, 4);
        assert.equal(resZip4.pipeline.stage, "images_generated");
        assert.equal(resZip4.pipeline.gates.storyboardApproved, true);
        assert.equal(resZip4.pipeline.gates.renderApproved, false);
        assert.ok(resZip4.shots.every((s) => Boolean(s.imageAssetId)));
        assert.equal(resZip4.confirmationCard.action.type, "run_videos");

        // ─── HTTP Multipart + Workspace + 单镜重试 + Zip-Slip HTTP 400 端到端验证 ─
        const app = express();
        mountStudio(app, { storage, providers, assets, prompts, storyboard, orchestrator, audio });
        const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
            const s = app.listen(0, "127.0.0.1", () => resolve(s));
        });
        try {
            const port = (server.address() as AddressInfo).port;
            const base = `http://127.0.0.1:${port}`;

            // 1) Multipart 上传正常 ZIP
            const formOk = new FormData();
            formOk.append("text", "请导入这个半成品项目");
            formOk.append("files", new Blob([new Uint8Array(halfZipStage4)], { type: "application/zip" }), "深海信号.zip");
            const rOk = await fetch(`${base}/api/studio/intake`, { method: "POST", body: formOk });
            assert.equal(rOk.status, 201);
            const jOk = (await rOk.json()) as { ok: boolean; mode: string; resumedStage: number; project: { id: string }; shots: Array<{ id: string }> };
            assert.equal(jOk.ok, true);
            assert.equal(jOk.mode, "project_zip");
            assert.equal(jOk.resumedStage, 4);

            // 2) 查询三栏工作区聚合接口
            const rWs = await fetch(`${base}/api/studio/projects/${jOk.project.id}/workspace`);
            assert.equal(rWs.status, 200);
            const jWs = (await rWs.json()) as { ok: boolean; shots: unknown[]; assets: unknown[]; projectAssetIds: string[] };
            assert.equal(jWs.ok, true);
            assert.equal(jWs.shots.length, 2);
            assert.ok(jWs.projectAssetIds.length >= 3);

            // 3) 单镜重试（Mock Provider 同步产出新分镜图）
            const rRetry = await fetch(`${base}/api/studio/projects/${jOk.project.id}/shots/${jOk.shots[0].id}/regenerate`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ kind: "image" }),
            });
            assert.equal(rRetry.status, 200);
            const jRetry = (await rRetry.json()) as { ok: boolean; shot: { imageAssetId: string | null } };
            assert.equal(jRetry.ok, true);
            assert.ok(jRetry.shot.imageAssetId);

            // 4) Multipart 上传恶意 Zip-Slip 必须返回 HTTP 400 + ZIP_SLIP_REJECTED
            const evilZip = buildZipBuffer([{ path: "../../escape.txt", content: "evil" }]);
            const formEvil = new FormData();
            formEvil.append("files", new Blob([new Uint8Array(evilZip)], { type: "application/zip" }), "evil.zip");
            const rEvil = await fetch(`${base}/api/studio/intake`, { method: "POST", body: formEvil });
            assert.equal(rEvil.status, 400);
            const jEvil = (await rEvil.json()) as { ok: boolean; error: { code: string } };
            assert.equal(jEvil.ok, false);
            assert.equal(jEvil.error.code, "ZIP_SLIP_REJECTED");
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
