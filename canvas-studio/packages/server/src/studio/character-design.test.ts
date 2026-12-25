import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { FsStorage } from "../storage/fs-storage.js";
import { ProviderManager, pickVideoFrameRefs } from "../providers/manager.js";
import { runCommand } from "../video/ffmpeg.js";
import { StudioAssetService } from "./assets.js";
import {
    CASTING_ANGLES,
    CHARACTER_PROFILE_FIELDS,
    CharacterService,
    buildCharacterConsistencyClause,
    buildCharacterDesignPrompt,
    buildCharacterProfileDraft,
    formatCharacterProfileInline,
    isProfileComplete,
    missingProfileFields,
    missingProfileFieldLabels,
    normalizeProfile,
    type CharacterProfileFields,
} from "./characters.js";
import { PromptLibraryService } from "./prompts.js";
import { StoryboardService } from "./storyboard.js";
import { AgentOrchestratorService } from "./orchestrator.js";
import { SoundChannelService } from "./audio.js";
import { ContinuationService } from "./continuation.js";
import { buildLockedRegeneratePlan } from "./regenerate.js";
import { buildReferenceOrder, characterRefEntriesFromMemory, referenceOrderIds } from "./reference-order.js";
import { buildReferenceSlots, mapPromptToShot } from "./prompt-apply.js";
import { StudioIntakeService } from "./intake.js";
import { mountStudio } from "../server/studio.js";

const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
);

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
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-character-design-"));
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

test("纯函数：结构化角色设定卡字段拼装、草稿缺项、锁定引用子句与首尾帧按 id 定位", () => {
    // 三视图共用同一套设定卡与统一画风光线，仅【本张视角】不同；不再出现泛化兜底描述
    const front = buildCharacterDesignPrompt("林晚", FULL_PROFILE, { angle: "front", role: "女主" });
    const side = buildCharacterDesignPrompt("林晚", FULL_PROFILE, { angle: "side", role: "女主" });
    const threeQuarter = buildCharacterDesignPrompt("林晚", FULL_PROFILE, { angle: "three_quarter", role: "女主" });
    for (const kw of [
        "角色定妆设定图（正面）",
        "【结构化角色设定卡】",
        "【统一画风与光线】",
        "【本张视角】",
        "年龄感：28 岁",
        "脸型与五官特征：鹅蛋脸、清冷杏眼、高鼻梁",
        "发型发色：及肩黑直发、微湿质感",
        "服装：深灰双排扣风衣、黑色高领内搭",
        "配饰：银色腕表",
        "体态：身形修长挺拔、肩线利落",
        "气质：冷静克制",
        "标志物：左腕旧铜色时间码怀表",
    ]) {
        assert.ok(front.includes(kw), `定妆提示词应包含：${kw}`);
    }
    assert.ok(!front.includes("面部特征稳定"));
    assert.ok(!front.includes("电影级角色定妆照，主角"));
    const cardLine = (p: string) => p.split("\n").find((l) => l.startsWith("【结构化角色设定卡】"))!;
    const styleLine = (p: string) => p.split("\n").find((l) => l.startsWith("【统一画风与光线】"))!;
    assert.equal(cardLine(front), cardLine(side));
    assert.equal(cardLine(front), cardLine(threeQuarter));
    assert.equal(styleLine(front), styleLine(side));
    assert.equal(styleLine(front), styleLine(threeQuarter));
    assert.ok(side.includes("【本张视角】90° 侧面"));
    assert.ok(threeQuarter.includes("【本张视角】45° 四分之三侧面"));

    // 剧本只有名字时给出的结构化草稿：8 项都标「待确认」，确认前不完整
    const draft = buildCharacterProfileDraft("林晚", "主角");
    assert.deepEqual(
        missingProfileFields(draft),
        CHARACTER_PROFILE_FIELDS.map((f) => f.key),
    );
    assert.equal(isProfileComplete(draft), false);
    assert.ok(formatCharacterProfileInline(draft).includes("待确认"));
    assert.equal(missingProfileFields(FULL_PROFILE).length, 0);
    assert.equal(isProfileComplete(FULL_PROFILE), true);
    assert.deepEqual(missingProfileFieldLabels(FULL_PROFILE), []);
    const partial = normalizeProfile({ ...FULL_PROFILE, hair: "", signature: "（待确认）" });
    assert.deepEqual(missingProfileFields(partial), ["hair", "signature"]);

    // 只有已确认/锁定的完整设定卡才会拼进【角色固定设定】子句
    assert.equal(buildCharacterConsistencyClause([{ name: "林晚", profile: draft, profileConfirmed: false }]), "");
    assert.equal(buildCharacterConsistencyClause([{ name: "林晚", profile: partial, profileConfirmed: true }]), "");
    const clause = buildCharacterConsistencyClause([{ name: "林晚", profile: FULL_PROFILE, profileConfirmed: true, profileLocked: true }]);
    assert.ok(clause.startsWith("【角色固定设定】林晚（"));
    for (const kw of ["年龄感 28 岁", "标志物 左腕旧铜色时间码怀表", "不得改变"]) {
        assert.ok(clause.includes(kw), `一致性约束应包含：${kw}`);
    }

    // 视频首尾帧按 assetId 定位（统一排序后首尾帧不再固定在下标 0/1），旧协议仍兼容
    const refs = [{ assetId: "a" }, { assetId: "b" }, { assetId: "c" }, { assetId: "d" }] as never[];
    const picked = pickVideoFrameRefs(refs, { firstFrameAssetId: "c", lastFrameAssetId: "a" });
    assert.equal(picked.firstFrame?.assetId, "c");
    assert.equal(picked.lastFrame?.assetId, "a");
    assert.deepEqual(
        picked.restRefs.map((r) => r.assetId),
        ["b", "d"],
    );
    const legacy = pickVideoFrameRefs(refs, { useLastFrame: true });
    assert.equal(legacy.firstFrame?.assetId, "a");
    assert.equal(legacy.lastFrame?.assetId, "b");
    assert.deepEqual(
        legacy.restRefs.map((r) => r.assetId),
        ["c", "d"],
    );
    const noLast = pickVideoFrameRefs(refs, {});
    assert.equal(noLast.firstFrame?.assetId, "a");
    assert.equal(noLast.lastFrame, undefined);
});

test("角色设定卡编辑/确认/锁定/解锁 + 三视图定妆 + 抽卡版本历史（设主锚点锁版/淘汰/恢复/上传替换）", async () => {
    const h = await createHarness();
    try {
        const { pipeline } = await h.orchestrator.startPipeline({
            title: "角色设定卡与版本管理",
            idea: "雨夜霓虹女侦探追查时间码怀表",
            aspectRatio: "16:9",
            shotCount: 2,
        });
        const pid = pipeline.projectId;
        await h.orchestrator.approveGate(pipeline.id, { gate: "scriptApproved", approved: true });

        const charsRes = await api(h.baseUrl, `/api/studio/projects/${pid}/characters`);
        assert.equal(charsRes.status, 200);
        assert.ok(charsRes.json.characters.length >= 2);
        assert.equal(charsRes.json.versions.length, 0);
        const name = charsRes.json.characters[0].name as string;
        const other = charsRes.json.characters[1].name as string;
        const base = `/api/studio/projects/${pid}/characters/${encodeURIComponent(name)}`;

        // 导入/拆解只有草稿：缺项提示 8 项；未确认前直接生成三视图被 409 拦截（不盲生）
        assert.equal(charsRes.json.characters[0].profileDraft, true);
        assert.equal(charsRes.json.characters[0].profileConfirmed, false);
        assert.equal(charsRes.json.characters[0].missingFields.length, 8);
        const blockedGen = await api(h.baseUrl, `${base}/views`, {
            method: "POST",
            body: JSON.stringify({ angles: [...CASTING_ANGLES] }),
        });
        assert.equal(blockedGen.status, 409);
        assert.equal(blockedGen.json.error.code, "PROFILE_NOT_CONFIRMED");
        assert.equal(blockedGen.json.error.characterName, name);

        // 设定卡缺项时确认被拦截，并明确列出缺失字段
        const incomplete = await api(h.baseUrl, base, {
            method: "PATCH",
            body: JSON.stringify({ profile: { age: "28 岁" }, confirm: true }),
        });
        assert.equal(incomplete.status, 409);
        assert.equal(incomplete.json.error.code, "PROFILE_INCOMPLETE");
        assert.equal(incomplete.json.error.missingFields.length, 7);

        // 补全 8 项并确认（先不锁）
        const confirm = await api(h.baseUrl, base, {
            method: "PATCH",
            body: JSON.stringify({ profile: FULL_PROFILE, confirm: true }),
        });
        assert.equal(confirm.status, 200);
        assert.equal(confirm.json.character.profileConfirmed, true);
        assert.equal(confirm.json.character.profileLocked, false);
        assert.equal(confirm.json.character.profileDraft, false);
        assert.ok(confirm.json.character.description.includes("标志物 左腕旧铜色时间码怀表"));

        // 手改字段后需要重新确认
        const edited = await api(h.baseUrl, base, {
            method: "PATCH",
            body: JSON.stringify({ profile: { temperament: "冷静克制、偶尔偏执" } }),
        });
        assert.equal(edited.status, 200);
        assert.equal(edited.json.character.profileConfirmed, false);
        assert.equal(edited.json.character.profile.temperament, "冷静克制、偶尔偏执");
        assert.equal(edited.json.character.profile.age, "28 岁");

        // 锁定设定卡
        const locked = await api(h.baseUrl, base, {
            method: "PATCH",
            body: JSON.stringify({ confirm: true, lock: true }),
        });
        assert.equal(locked.status, 200);
        assert.equal(locked.json.character.profileConfirmed, true);
        assert.equal(locked.json.character.profileLocked, true);
        assert.ok(locked.json.character.profileLockedAt);

        // 锁定后修改被拒绝（PROFILE_LOCKED）
        const lockedEdit = await api(h.baseUrl, base, {
            method: "PATCH",
            body: JSON.stringify({ profile: { hair: "短银发" } }),
        });
        assert.equal(lockedEdit.status, 409);
        assert.equal(lockedEdit.json.error.code, "PROFILE_LOCKED");

        // 解锁 → 可编辑 → 再锁定
        const unlocked = await api(h.baseUrl, base, { method: "PATCH", body: JSON.stringify({ unlock: true }) });
        assert.equal(unlocked.status, 200);
        assert.equal(unlocked.json.character.profileLocked, false);
        const relocked = await api(h.baseUrl, base, {
            method: "PATCH",
            body: JSON.stringify({ profile: FULL_PROFILE, confirm: true, lock: true }),
        });
        assert.equal(relocked.status, 200);
        assert.equal(relocked.json.character.profileLocked, true);

        // 生成三视图：正面/侧面/四分之三侧面各一张，首张正面为暂定主锚点，其余两张为多视角参考
        const gen = await api(h.baseUrl, `${base}/views`, {
            method: "POST",
            body: JSON.stringify({ angles: [...CASTING_ANGLES] }),
        });
        assert.equal(gen.status, 200);
        const versions = gen.json.versions as any[];
        assert.equal(versions.length, 3);
        assert.deepEqual(versions.map((v) => v.viewAngle).sort(), ["front", "side", "three_quarter"]);
        const v1 = versions.find((v) => v.viewAngle === "front");
        const v2 = versions.find((v) => v.viewAngle === "side");
        const v3 = versions.find((v) => v.viewAngle === "three_quarter");
        assert.ok(v1 && v2 && v3);
        assert.equal(v1.isMain, true);
        assert.equal(v1.status, "candidate");
        assert.equal(v1.versionNo, 1);
        assert.ok(v1.promptUsed.includes("【结构化角色设定卡】"));
        assert.ok(v1.promptUsed.includes("标志物：左腕旧铜色时间码怀表"));
        assert.equal(v1.profileSnapshot.signature, FULL_PROFILE.signature);
        assert.ok(v1.assetUrl.startsWith("/api/studio/assets/"));
        assert.equal(gen.json.character.mainAssetId, v1.assetId);
        assert.equal(gen.json.character.views.length, 2);
        assert.deepEqual(gen.json.character.views.map((v: any) => v.assetId).sort(), [v2.assetId, v3.assetId].sort());
        assert.equal(h.assets.getAsset(v1.assetId)?.locked, false);
        assert.equal(gen.json.tasks.length, 3);

        // 重抽单张（侧面）：新增版本 v4，不覆盖旧版本 v2
        const reroll = await api(h.baseUrl, `${base}/views`, {
            method: "POST",
            body: JSON.stringify({ angles: ["side"] }),
        });
        assert.equal(reroll.status, 200);
        assert.equal(reroll.json.versions.length, 4);
        const v4 = reroll.json.versions.find((v: any) => v.versionNo === 4);
        assert.equal(v4.viewAngle, "side");
        assert.equal(v4.isMain, false);
        assert.equal(v4.status, "candidate");
        assert.equal(reroll.json.versions.filter((v: any) => v.viewAngle === "side").length, 2);
        assert.ok(reroll.json.versions.some((v: any) => v.id === v2.id && v.assetId === v2.assetId));

        // 分镜原先绑定旧主锚点 v1，设为 v4 主锚点并锁版后自动改绑
        const shot = await h.storyboard.upsertShot(pid, {
            episode: 1,
            scene: 1,
            shot: 1,
            title: "雨夜回头",
            prompt: "雨夜霓虹中林晚回头望向镜头",
            dialogue: "",
            characterAssetIds: [v1.assetId],
            sortOrder: 0,
        });
        const setMain = await api(h.baseUrl, `${base}/versions/${v4.id}/main`, {
            method: "POST",
            body: JSON.stringify({ lock: true }),
        });
        assert.equal(setMain.status, 200);
        assert.equal(setMain.json.version.isMain, true);
        assert.equal(setMain.json.version.status, "locked");
        assert.equal(h.assets.getAsset(v4.assetId)?.locked, true);
        assert.equal(h.assets.getAsset(v1.assetId)?.locked, false);
        const oldMain = setMain.json.versions.find((v: any) => v.id === v1.id);
        assert.equal(oldMain.isMain, false);
        assert.equal(oldMain.status, "candidate");
        assert.equal(setMain.json.character.mainAssetId, v4.assetId);
        assert.equal(setMain.json.character.mainVersionId, v4.id);
        // 主锚点所在视角（侧面）不再重复列为多视角参考，其余视角各保留一张
        assert.equal(setMain.json.character.views.length, 2);
        assert.deepEqual(setMain.json.character.views.map((v: any) => v.angle).sort(), ["front", "three_quarter"]);
        assert.ok(!setMain.json.character.views.some((v: any) => v.assetId === v4.assetId));
        assert.deepEqual(h.storyboard.getShot(shot.id)!.characterAssetIds, [v4.assetId]);

        // 锁版后引用它的分镜显示引用版本；重抽提示词原样引用锁定设定卡
        const regen = await api(h.baseUrl, `/api/studio/projects/${pid}/shots/${shot.id}/regenerate`, {
            method: "POST",
            body: JSON.stringify({ kind: "image" }),
        });
        assert.equal(regen.status, 200);
        assert.equal(regen.json.characterVersionRefs.length, 1);
        assert.equal(regen.json.characterVersionRefs[0].label, `${name} v4·已锁版`);
        assert.equal(regen.json.characterVersionRefs[0].status, "locked");
        assert.equal(regen.json.task.referenceAssetIds[0], v4.assetId);
        assert.ok(regen.json.task.prompt.includes("【角色固定设定】"));
        assert.ok(regen.json.task.prompt.includes("标志物 左腕旧铜色时间码怀表"));
        assert.ok(!regen.json.task.prompt.includes("面部特征稳定"));
        const ws = await api(h.baseUrl, `/api/studio/projects/${pid}/workspace`);
        assert.equal(ws.status, 200);
        assert.ok(ws.json.characterVersions.length >= 4);
        assert.equal(ws.json.shotCharacterVersions[shot.id][0].label, `${name} v4·已锁版`);

        // 主锚点/已锁版不可淘汰
        const elimMain = await api(h.baseUrl, `${base}/versions/${v4.id}/eliminate`, { method: "POST" });
        assert.equal(elimMain.status, 409);
        assert.equal(elimMain.json.error.code, "VERSION_LOCKED");
        // 淘汰坏版本 v1 → 多视角参考图同步移除
        const elimBad = await api(h.baseUrl, `${base}/versions/${v1.id}/eliminate`, { method: "POST" });
        assert.equal(elimBad.status, 200);
        assert.equal(elimBad.json.version.status, "eliminated");
        assert.ok(!elimBad.json.character.views.some((v: any) => v.assetId === v1.assetId));
        // 已淘汰版本不可设为主锚点
        const mainElim = await api(h.baseUrl, `${base}/versions/${v1.id}/main`, {
            method: "POST",
            body: JSON.stringify({ lock: true }),
        });
        assert.equal(mainElim.status, 409);
        assert.equal(mainElim.json.error.code, "VERSION_ELIMINATED");
        // 恢复 → 重新成为待选并回到多视角参考
        const restored = await api(h.baseUrl, `${base}/versions/${v1.id}/restore`, { method: "POST" });
        assert.equal(restored.status, 200);
        assert.equal(restored.json.version.status, "candidate");
        assert.ok(restored.json.character.views.some((v: any) => v.assetId === v1.assetId));

        // 上传自己的参考图替换某个视角：同样生成新版本，不覆盖旧版本
        const upload = await api(h.baseUrl, `${base}/views/upload`, {
            method: "POST",
            body: JSON.stringify({
                angle: "front",
                filename: "my-front.png",
                mimeType: "image/png",
                base64: PNG.toString("base64"),
            }),
        });
        assert.equal(upload.status, 201);
        const v5 = upload.json.version;
        assert.equal(v5.versionNo, 5);
        assert.equal(v5.viewAngle, "front");
        assert.equal(v5.status, "candidate");
        assert.equal(v5.isMain, false);
        assert.equal(h.assets.getAsset(v5.assetId)?.metadata?.source, "user_upload");
        assert.ok(upload.json.character.views.some((v: any) => v.assetId === v5.assetId && v.angle === "front"));
        assert.equal(upload.json.versions.length, 5);

        // 其他角色设定卡未确认时，闸门 2「定妆锁版」被拦截
        const gateBlocked = await api(h.baseUrl, `/api/studio/pipelines/${pipeline.id}/approve-gate`, {
            method: "POST",
            body: JSON.stringify({ gate: "castingLocked", approved: true }),
        });
        assert.equal(gateBlocked.status, 409);
        assert.equal(gateBlocked.json.error.code, "PROFILE_NOT_CONFIRMED");
        assert.ok(gateBlocked.json.error.characters.includes(other));
    } finally {
        await h.close();
    }
});

test("统一参考排序函数：锁定设定卡后 批量生成/单镜重抽/提示词套用/续集链/画布连线 全部同一顺序", async () => {
    const h = await createHarness();
    try {
        const { pipeline } = await h.orchestrator.startPipeline({
            title: "统一参考顺序",
            idea: "雨夜霓虹中侦探追踪时间码怀表",
            aspectRatio: "16:9",
            shotCount: 2,
        });
        const pid = pipeline.projectId;
        await h.orchestrator.approveGate(pipeline.id, { gate: "scriptApproved", approved: true });
        const characterService = new CharacterService(h.storage, h.assets, h.providers, h.storyboard);
        const draftChars = h.storyboard.getProject(pid)!.memory.characters;
        for (const c of draftChars) {
            await characterService.updateProfile(pid, c.name, { profile: FULL_PROFILE, confirm: true, lock: true });
        }
        await h.orchestrator.generateCastingAssets(pipeline.id);
        // 角色 1 选侧面版本为主锚点并锁版；角色 2 保持正面暂定主锚点，由闸门 2 锁定
        const c1Name = draftChars[0].name;
        const c1Side = characterService.listProjectVersions(pid, c1Name).find((v) => v.viewAngle === "side")!;
        await characterService.setMainVersion(pid, c1Name, c1Side.id, { lock: true });
        await h.orchestrator.approveGate(pipeline.id, { gate: "castingLocked", approved: true });

        const project = h.storyboard.getProject(pid)!;
        const mem = project.memory.characters;
        assert.equal(mem.length, 2);
        assert.ok(mem.every((c) => c.profileLocked && c.profileConfirmed && c.locked && c.mainAssetId));
        const first = (
            await h.assets.saveAssetFromBuffer(Buffer.concat([PNG, Buffer.from("first-frame")]), "image/png", {
                category: "image",
                name: "首帧参考图",
            })
        ).id;
        const last = (
            await h.assets.saveAssetFromBuffer(Buffer.concat([PNG, Buffer.from("last-frame")]), "image/png", {
                category: "image",
                name: "尾帧参考图",
            })
        ).id;
        const shots = h.storyboard.listShots(pid);
        const shot = await h.storyboard.upsertShot(pid, {
            ...shots[0],
            firstFrameAssetId: first,
            lastFrameAssetId: last,
            videoMode: "extend",
        });

        // 预期统一顺序：角色主锚点（按角色顺序）→ 各角色多视角（正面/侧面/四分之三侧面）→ 场景 → 首帧 → 尾帧
        const expected: string[] = [];
        for (const c of mem) if (c.mainAssetId) expected.push(c.mainAssetId);
        const rank = (angle?: string) => ["front", "side", "three_quarter", "custom"].indexOf(angle ?? "");
        for (const c of mem) {
            const views = [...(c.views ?? [])].sort((a, b) => rank(a.angle) - rank(b.angle));
            for (const v of views) {
                if (v.assetId !== c.mainAssetId && !expected.includes(v.assetId)) expected.push(v.assetId);
            }
        }
        expected.push(shots[0].sceneAssetId!, first, last);
        assert.equal(expected.length, 9);
        assert.equal(new Set(expected).size, expected.length);

        // a) 统一排序函数本身
        const orderInput = {
            characters: characterRefEntriesFromMemory(mem),
            extraCharacterAssetIds: shot.characterAssetIds,
            sceneAssetId: shot.sceneAssetId,
            firstFrameAssetId: shot.firstFrameAssetId,
            lastFrameAssetId: shot.lastFrameAssetId,
        };
        const order = buildReferenceOrder(orderInput);
        assert.deepEqual(referenceOrderIds(orderInput), expected);
        assert.deepEqual(
            order.map((e) => e.role),
            [
                "character_main",
                "character_main",
                "character_view",
                "character_view",
                "character_view",
                "character_view",
                "scene",
                "first_frame",
                "last_frame",
            ],
        );
        assert.equal(order[0].characterName, mem[0].name);
        assert.equal(order[1].characterName, mem[1].name);

        // b) 单镜重抽计划（图片 / 视频）
        const ctx = h.storyboard.buildReferenceContext(pid);
        const imagePlan = buildLockedRegeneratePlan(shot, "image", undefined, ctx);
        const videoPlan = buildLockedRegeneratePlan(shot, "video", undefined, ctx);
        assert.deepEqual(imagePlan.referenceAssetIds, expected);
        assert.deepEqual(videoPlan.referenceAssetIds, expected);
        assert.equal(videoPlan.params.firstFrameAssetId, first);
        assert.equal(videoPlan.params.lastFrameAssetId, last);
        for (const plan of [imagePlan, videoPlan]) {
            assert.ok(plan.prompt.includes("【角色固定设定】"));
            assert.ok(plan.prompt.includes(`${c1Name}（`));
            assert.ok(plan.prompt.includes("标志物 左腕旧铜色时间码怀表"));
            assert.ok(!plan.prompt.includes("面部特征稳定"));
        }
        assert.deepEqual(imagePlan.lockedReferences.referenceOrder.map((r) => r.role), order.map((e) => e.role));

        // c) 提示词套用与 @ImageN 映射
        const slots = buildReferenceSlots(shot, "video", new Map(), ctx);
        assert.deepEqual(slots.map((s) => s.assetId), expected);
        assert.deepEqual(
            slots.map((s) => s.roleLabel),
            ["角色主锚点", "角色主锚点", "角色多视角参考", "角色多视角参考", "角色多视角参考", "角色多视角参考", "场景", "首帧参考", "尾帧参考"],
        );
        assert.equal(slots[0].characterName, mem[0].name);
        assert.equal(slots[0].name, `${mem[0].name}·主锚点`);
        const mapped = mapPromptToShot("@Image1 在 @Image7 回头，首帧 @Image8，尾帧 @Image9，@Image2 入画", shot, "video", new Map(), ctx);
        assert.deepEqual(mapped.referenceOrder.map((s) => s.assetId), expected);
        assert.equal(mapped.placeholders.length, 5);
        assert.equal(mapped.placeholders[0].slot?.roleLabel, "角色主锚点");
        assert.equal(mapped.placeholders[0].slot?.characterName, mem[0].name);
        assert.equal(mapped.placeholders[1].slot?.roleLabel, "角色主锚点");
        assert.equal(mapped.placeholders[1].slot?.characterName, mem[1].name);
        assert.equal(mapped.placeholders[2].slot?.roleLabel, "场景");
        assert.equal(mapped.placeholders[3].slot?.roleLabel, "首帧参考");
        assert.equal(mapped.placeholders[4].slot?.roleLabel, "尾帧参考");
        assert.equal(mapped.warnings.length, 0);
        assert.ok(mapped.legend.includes("@Image1=角色主锚点"));
        assert.ok(mapped.legend.includes("@Image7=场景"));
        assert.ok(mapped.legend.includes("@Image8=首帧参考"));

        // d) 画布投影连线顺序
        const doc = await h.storyboard.syncToCanvas(pid);
        const edges = doc.connections
            .filter((c) => c.id.startsWith(`edge_sb_ref_${shot.id}_`))
            .sort((a, b) => Number(a.id.split("_").pop()) - Number(b.id.split("_").pop()));
        assert.deepEqual(
            edges.map((e) => e.fromNodeId),
            expected.map((id) => `node_ref_${id}`),
        );

        // e) 续集链 last_frame：上一镜尾帧作首帧，角色/场景顺序不变，首尾帧参数按 id 定位
        const videoPath = path.join(h.dir, "prev_clip.mp4");
        await runCommand("ffmpeg", [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=320x240:rate=25:duration=2",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            videoPath,
        ]);
        const prevVideo = await h.assets.saveAssetFromFile(videoPath, "video/mp4", {
            category: "video",
            name: "上一镜成片",
            tags: [`项目:${pid}`],
            metadata: { projectId: pid, shotId: shot.id },
        });
        await h.storyboard.upsertShot(pid, { ...h.storyboard.getShot(shot.id)!, videoAssetId: prevVideo.id, status: "video_ready" });
        const shot2 = await h.storyboard.upsertShot(pid, {
            ...shots[1],
            continueFromShotId: shot.id,
            continuationMode: "last_frame",
            lastFrameAssetId: last,
            firstFrameAssetId: null,
            imageAssetId: null,
            videoAssetId: null,
            status: "pending",
            prompt: "林晚继续向前奔跑",
        });
        const continuation = new ContinuationService(h.storage, h.assets, h.storyboard);
        const prepared = await continuation.prepareVideoPlan(h.storyboard.getShot(shot2.id)!);
        assert.equal(prepared.continuation?.mode, "last_frame");
        const contRefs = prepared.plan.referenceAssetIds;
        assert.equal(contRefs.length, 9);
        assert.deepEqual(contRefs.slice(0, 7), expected.slice(0, 7));
        const frameAsset = h.assets.getAsset(contRefs[7]);
        assert.ok(frameAsset);
        assert.equal(frameAsset!.metadata?.role, "continuation_last_frame");
        assert.equal(contRefs[8], last);
        assert.deepEqual(prepared.plan.lockedReferences.referenceOrder.map((r) => r.role), order.map((e) => e.role));
        assert.ok(prepared.plan.prompt.includes("【角色固定设定】"));
        assert.ok(prepared.plan.prompt.includes("全项目统一参考顺序：角色主锚点 → 角色多视角参考 → 场景 → 首帧 → 尾帧"));
        assert.equal(prepared.plan.params.firstFrameAssetId, contRefs[7]);
        assert.equal(prepared.plan.params.lastFrameAssetId, last);

        // f) 批量出图任务复用同一排序函数
        await h.orchestrator.approveGate(pipeline.id, { gate: "storyboardApproved", approved: true });
        await h.orchestrator.approveGate(pipeline.id, { gate: "renderApproved", approved: true });
        const run = await h.orchestrator.runBatchImages(pipeline.id);
        const taskForShot = run.tasks.find((t) => t.shotId === shot.id);
        assert.ok(taskForShot);
        assert.deepEqual(taskForShot!.referenceAssetIds, expected);
        assert.ok(taskForShot!.prompt.includes("【角色固定设定】"));
    } finally {
        await h.close();
    }
});

test("导入剧本只有角色名：给结构化草稿让用户补全确认，确认前拦截定妆与锁版而非泛化盲生", async () => {
    const h = await createHarness();
    try {
        const intake = new StudioIntakeService(h.storage, h.assets, h.storyboard, h.orchestrator, h.audio);
        const scriptMd = `# 霓虹归途\n角色：苏念、顾沉\n\n第一场：雨夜地下车库\n苏念撑着黑伞走到监控盲区，手里紧握加密存储卡。\n苏念：「今晚之前必须把这份名单送出去。」\n\n第二场：高架桥霓虹雨幕\n顾沉驾驶黑色越野车截停出口，车灯照亮积水。\n顾沉：「你以为换了车牌我就会认不出你？」`;
        const res = await intake.processIntake({
            files: [{ filename: "霓虹归途剧本.md", mimeType: "text/markdown", buffer: Buffer.from(scriptMd, "utf8") }],
        });
        assert.equal(res.mode, "script");
        const pid = res.project.id;
        const chars = h.storyboard.getProject(pid)!.memory.characters;
        assert.ok(chars.length >= 2);
        assert.ok(chars.some((c) => c.name === "苏念"));
        assert.ok(chars.some((c) => c.name === "顾沉"));
        for (const c of chars) {
            assert.equal(c.profileDraft, true);
            assert.equal(c.profileConfirmed, false);
            assert.equal(isProfileComplete(c.profile), false);
            assert.equal(missingProfileFields(c.profile).length, 8);
            assert.ok(formatCharacterProfileInline(c.profile).includes("待确认"));
            assert.ok(!c.description.includes("电影级角色定妆照"));
            assert.ok(!c.description.includes("面部特征稳定"));
        }
        const planChars = res.pipeline.assetPlan!.characters;
        assert.ok(planChars.length >= 2);
        for (const c of planChars) {
            assert.equal(c.profileDraft, true);
            assert.equal(c.profileConfirmed, false);
            assert.ok(c.visualPrompt.includes("待补全结构化设定卡"));
            assert.ok(!c.visualPrompt.includes("电影级角色定妆照"));
            assert.ok(!c.visualPrompt.includes("面部特征稳定"));
            assert.equal(c.assetId, undefined);
        }

        // 未补全确认设定卡直接生成定妆 → 409 拦截（不会用泛化描述盲生）
        const blocked = await api(h.baseUrl, `/api/studio/pipelines/${res.pipeline.id}/generate-casting`, { method: "POST" });
        assert.equal(blocked.status, 409);
        assert.equal(blocked.json.error.code, "PROFILE_NOT_CONFIRMED");
        assert.ok(Array.isArray(blocked.json.error.missingFields) && blocked.json.error.missingFields.length >= 1);
        // 未确认设定卡也不能锁版
        const gate = await api(h.baseUrl, `/api/studio/pipelines/${res.pipeline.id}/approve-gate`, {
            method: "POST",
            body: JSON.stringify({ gate: "castingLocked", approved: true }),
        });
        assert.equal(gate.status, 409);
        assert.equal(gate.json.error.code, "PROFILE_NOT_CONFIRMED");
        assert.ok(gate.json.error.characters.includes("苏念"));

        // 补全并锁定设定卡后才可生成三视图定妆
        const characterService = new CharacterService(h.storage, h.assets, h.providers, h.storyboard);
        for (const c of chars) {
            await characterService.updateProfile(pid, c.name, { profile: FULL_PROFILE, confirm: true, lock: true });
        }
        const generated = await h.orchestrator.generateCastingAssets(res.pipeline.id);
        assert.ok(generated.tasks.length >= chars.length * 3);
        for (const c of h.storyboard.getProject(pid)!.memory.characters) {
            assert.equal(c.profileLocked, true);
            assert.equal(c.profileDraft, false);
            assert.ok(c.mainAssetId);
            assert.equal(c.views?.length, 2);
        }
    } finally {
        await h.close();
    }
});
