import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FsStorage } from "../storage/fs-storage.js";
import { ProviderManager } from "../providers/manager.js";
import { StudioAssetService } from "./assets.js";
import { SoundChannelService } from "./audio.js";
import { StudioAssistantService } from "./assistant.js";
import { StudioIntakeService } from "./intake.js";
import { AgentOrchestratorService } from "./orchestrator.js";
import { StoryboardService } from "./storyboard.js";

async function openStack(dir: string) {
    const storage = await FsStorage.open(dir);
    const providers = await ProviderManager.open(storage);
    const assets = new StudioAssetService(storage);
    const storyboard = new StoryboardService(storage, assets);
    const orchestrator = new AgentOrchestratorService(storage, providers, assets, storyboard);
    const audio = await SoundChannelService.open(storage, assets, providers);
    const intake = new StudioIntakeService(storage, assets, storyboard, orchestrator, audio);
    const assistant = new StudioAssistantService(storage, providers, assets, storyboard, orchestrator, intake);
    return { storage, providers, assets, storyboard, orchestrator, intake, assistant };
}

test("边问边做：空输入拦截、寒暄先问关键问题并给可点选项，不建项目不花钱", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-assistant-test-"));
    try {
        const { storage, assistant, orchestrator } = await openStack(dir);
        await assert.rejects(() => assistant.chat({ text: "   " }), /请输入你的想法/);

        const hello = await assistant.chat({ text: "你好", conversationId: "conv-1" });
        assert.equal(hello.kind, "question");
        assert.ok(hello.questions && hello.questions.length >= 1);
        assert.equal(hello.questions![0].slot, "idea");
        assert.ok(hello.questions![0].options.length >= 3);
        assert.match(hello.reply, /故事/);
        assert.equal(orchestrator.listPipelines().length, 0);
        assert.equal(storage.studioDb.db.prepare("SELECT COUNT(*) AS c FROM studio_projects").get()!.c, 0);
        assert.equal(storage.studioDb.db.prepare("SELECT COUNT(*) AS c FROM generation_tasks").get()!.c, 0);
        await storage.close();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("边问边做：点选示例点子直接出剧本草案（角色/题材来自回答，闸门全关、零任务），随后可免费改稿", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-assistant-test-"));
    try {
        const { storage, providers, assistant, orchestrator } = await openStack(dir);
        const hello = await assistant.chat({ text: "我想拍短剧", conversationId: "conv-2" });
        assert.equal(hello.kind, "question");
        const ideaQ = hello.questions!.find((q) => q.slot === "idea")!;
        const opt = ideaQ.options[0];

        const draft = await assistant.chat({ conversationId: "conv-2", option: { questionId: ideaQ.id, optionId: opt.id } });
        assert.equal(draft.kind, "script_draft");
        assert.ok(draft.project && draft.pipeline);
        assert.equal(draft.pipeline!.gates.scriptApproved, false);
        assert.equal(draft.pipeline!.gates.castingLocked, false);
        assert.equal(draft.pipeline!.stage, "script_draft");
        assert.equal(draft.confirmationCard?.action.type, "approve_gate");
        assert.equal(draft.confirmationCard?.action.gate, "scriptApproved");
        const chars = draft.pipeline!.assetPlan!.characters.map((c) => c.name);
        assert.ok(chars.includes("沈遥"), `应使用示例里的主角沈遥，实际：${chars.join(",")}`);
        assert.ok(!chars.includes("林晚") && !chars.includes("陈默"));
        assert.match(draft.pipeline!.script!.title, /怀表|明日|时间|钟表|沈遥/);
        assert.equal(providers.listTasks({ projectId: draft.project!.id, limit: 50 }).length, 0);
        assert.equal(storage.studioDb.db.prepare("SELECT COUNT(*) AS c FROM studio_assets WHERE category IN ('image','video')").get()!.c, 0);

        // 在剧本草案阶段直接提修改：重写草案但不改变闸门、不产生任务
        const revised = await assistant.chat({
            projectId: draft.project!.id,
            text: "把主角名字改成女记者苏晚，场景换到旧城区钟表店",
        });
        assert.equal(revised.kind, "script_draft");
        assert.equal(revised.pipeline!.id, draft.pipeline!.id);
        assert.ok(revised.pipeline!.assetPlan!.characters.some((c) => c.name === "苏晚"), JSON.stringify(revised.pipeline!.assetPlan!.characters));
        assert.ok(!revised.pipeline!.assetPlan!.characters.some((c) => c.name === "沈遥"));
        assert.ok(!revised.pipeline!.idea.includes("沈遥") && revised.pipeline!.idea.includes("苏晚"), revised.pipeline!.idea);
        assert.equal(revised.pipeline!.gates.scriptApproved, false);
        assert.equal(revised.pipeline!.gates.castingLocked, false);
        assert.equal(providers.listTasks({ projectId: draft.project!.id, limit: 50 }).length, 0);
        const shots = revised.shots!;
        assert.ok(shots.length >= 2 && shots.every((s) => !s.imageAssetId && !s.videoAssetId));
        assert.equal(orchestrator.listPipelines().filter((p) => p.projectId === draft.project!.id).length, 1);

        // 草案阶段说「确认」不会自动审批或生成，只回到确认卡
        const confirm = await assistant.chat({ projectId: draft.project!.id, text: "确认" });
        assert.equal(confirm.kind, "stage_card");
        assert.equal(confirm.confirmationCard?.action.gate, "scriptApproved");
        assert.equal(orchestrator.getPipeline(draft.pipeline!.id)!.gates.scriptApproved, false);
        assert.equal(providers.listTasks({ projectId: draft.project!.id, limit: 50 }).length, 0);
        await storage.close();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("边问边做：自由文本分轮补齐题材与主角，信息够了立刻推进到剧本草案", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-assistant-test-"));
    try {
        const { storage, assistant } = await openStack(dir);
        const r1 = await assistant.chat({ text: "想做一个关于时间的科幻故事", conversationId: "conv-3" });
        assert.equal(r1.kind, "question");
        assert.equal(r1.brief?.genre, "科幻脑洞");
        const leadQ = r1.questions!.find((q) => q.slot === "lead")!;
        assert.ok(leadQ && leadQ.options.length >= 3);
        // 不再问已答过的题材和创意
        assert.ok(!r1.questions!.some((q) => q.slot === "idea" || q.slot === "genre"));

        const r2 = await assistant.chat({ conversationId: "conv-3", option: { questionId: leadQ.id, optionId: leadQ.options[0].id } });
        assert.equal(r2.kind, "script_draft");
        assert.ok(r2.pipeline && r2.project);
        const names = r2.pipeline!.assetPlan!.characters.map((c) => c.name);
        assert.ok(!names.includes("林晚") && !names.includes("陈默"));
        assert.match(r2.pipeline!.idea, /时间/);
        assert.equal(r2.confirmationCard?.action.type, "approve_gate");
        assert.equal(r2.resumedStage, 1);
        await storage.close();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("阶段推进：已确认剧本后只跟当前阶段闸门走，不自动执行生成；支持做下一集", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-assistant-test-"));
    try {
        const { storage, providers, assistant, orchestrator, storyboard } = await openStack(dir);
        const draft = await assistant.chat({
            text: "暴雨夜女侦探沈遥在旧钟表店发现一块显示明天日期的怀表，都市悬疑",
            conversationId: "conv-4",
        });
        // 题材/主角从文本里抽到，若还差一项则点选补齐
        let pipelineId: string;
        let projectId: string;
        if (draft.kind === "script_draft") {
            pipelineId = draft.pipeline!.id;
            projectId = draft.project!.id;
        } else {
            const q = draft.questions![0];
            const done = await assistant.chat({ conversationId: "conv-4", option: { questionId: q.id, optionId: q.options[0].id } });
            assert.equal(done.kind, "script_draft");
            pipelineId = done.pipeline!.id;
            projectId = done.project!.id;
        }
        await orchestrator.approveGate(pipelineId, { gate: "scriptApproved", approved: true });
        const tasksBefore = providers.listTasks({ projectId, limit: 100 }).length;

        const progress = await assistant.chat({ projectId, text: "现在到哪一步了？" });
        assert.equal(progress.kind, "stage_card");
        assert.equal(progress.resumedStage, 2);
        assert.equal(progress.confirmationCard?.action.type, "generate_casting");
        assert.match(progress.reply, /第 2 步|角色定妆/);
        assert.equal(providers.listTasks({ projectId, limit: 100 }).length, tasksBefore);
        assert.equal(storyboard.getProject(projectId)!.memory.characters.every((c) => !c.assetId), true);

        // 闲聊不跑偏：拉回当前阶段，不生成内容
        const offTopic = await assistant.chat({ projectId, text: "今天天气怎么样？" });
        assert.equal(offTopic.kind, "stage_card");
        assert.match(offTopic.reply, /工作台流程助手|5 阶段/);
        assert.equal(offTopic.resumedStage, 2);
        assert.equal(providers.listTasks({ projectId, limit: 100 }).length, tasksBefore);

        // 用户说「确认」也不会替用户点生成
        const confirm = await assistant.chat({ projectId, text: "确认" });
        assert.equal(confirm.confirmationCard?.action.type, "generate_casting");
        assert.equal(orchestrator.getPipeline(pipelineId)!.gates.castingLocked, false);
        assert.equal(providers.listTasks({ projectId, limit: 100 }).length, tasksBefore);

        // 做下一集：先回到创意提问，再生成第 2 集草案，不覆盖第 1 集分镜
        const ep2Ask = await assistant.chat({ projectId, text: "做下一集" });
        assert.equal(ep2Ask.kind, "question");
        assert.ok(ep2Ask.questions!.some((q) => q.slot === "idea"));
        const ep2Draft = await assistant.chat({
            projectId,
            option: { questionId: ep2Ask.questions![0].id, optionId: ep2Ask.questions![0].options[1].id },
        });
        assert.equal(ep2Draft.kind, "script_draft");
        assert.equal(ep2Draft.pipeline!.episodeNumber, 2);
        assert.notEqual(ep2Draft.pipeline!.id, pipelineId);
        const allShots = storyboard.listShots(projectId);
        assert.ok(allShots.some((s) => s.episode === 1) && allShots.some((s) => s.episode === 2));
        assert.equal(ep2Draft.pipeline!.gates.scriptApproved, false);
        await storage.close();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("粘贴整段剧本继续走原 5 模式导入，不落入闲聊", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-assistant-test-"));
    try {
        const { storage, assistant } = await openStack(dir);
        const scriptMd = `# 霓虹归途\n角色：苏念、顾沉\n\n第一场：雨夜地下车库\n苏念撑着黑伞走到监控盲区，手里紧握加密存储卡。\n苏念：「今晚之前必须把这份名单送出去。」\n\n第二场：高架桥霓虹雨幕\n顾沉驾驶黑色越野车截停出口，车灯照亮积水。\n顾沉：「你以为换了车牌我就会认不出你？」`;
        const res = await assistant.chat({ text: scriptMd, conversationId: "conv-5" });
        assert.equal(res.kind, "intake");
        assert.equal(res.modeLabel, "现成大纲/剧本");
        assert.equal(res.resumedStage, 2);
        assert.equal(res.pipeline!.gates.scriptApproved, true);
        assert.ok(res.pipeline!.assetPlan!.characters.some((c) => c.name === "苏念"));
        assert.ok(res.confirmationCard);
        await storage.close();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("对话模型可用时使用其 JSON 简报与剧本方案；失败时自动回退规则提问", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-assistant-test-"));
    const server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
            const body = JSON.parse(raw || "{}") as { messages?: Array<{ role: string; content: string }> };
            const system = body.messages?.[0]?.content ?? "";
            let content: string;
            if (system.includes("你是短剧编剧")) {
                content = JSON.stringify({
                    title: "深宫验尸录",
                    logline: "女仵作入宫验尸，发现死者竟是三日前失踪的太子。",
                    synopsis: "女仵作顾青被召入宫验一具无名女尸，却从指甲里的朱砂认出这是宫中最受宠的贵人，而真正的太子早已被调包。",
                    beats: [
                        { scene: 1, heading: "宫城验尸房", action: "顾青揭开白布，发现尸体指甲里藏着宫墙朱砂。", dialogue: "顾青：这不是意外，是有人要她闭嘴。" },
                        { scene: 2, heading: "冷宫回廊", action: "掌事太监带人围住验尸房，逼她当场改验尸格目。", dialogue: "顾青：改不了，尸体不会说谎。" },
                    ],
                    characters: [
                        { name: "顾青", role: "女仵作" },
                        { name: "沈砚", role: "冷面侍卫" },
                    ],
                    scenes: [{ name: "宫城验尸房", lighting: "烛火冷光", visualPrompt: "古装宫廷验尸房，烛火摇曳，白布覆盖验尸台" }],
                    props: [{ name: "验尸格目", visualPrompt: "泛黄宣纸验尸格目，朱砂批注" }],
                    shots: [
                        { scene: 1, title: "白布揭开", camera: "俯拍缓推", dialogue: "顾青：这不是意外。", prompt: "@Image1 女仵作揭开白布，烛火冷光", durationSec: 5 },
                        { scene: 1, title: "朱砂特写", camera: "微距特写", dialogue: "", prompt: "@Image1 手指甲里的朱砂特写", durationSec: 4 },
                        { scene: 2, title: "回廊对峙", camera: "过肩正反打", dialogue: "顾青：尸体不会说谎。", prompt: "@Image1 与 @Image2 在冷宫回廊对峙", durationSec: 5 },
                    ],
                });
            } else {
                content = JSON.stringify({
                    intent: "provide_info",
                    briefPatch: { idea: "女仵作顾青在皇宫验尸，发现尸体被调包", genre: "古装权谋", leadName: "顾青", leadRole: "女仵作" },
                    reply: "好设定，信息够了，马上出剧本草案。",
                    questions: [],
                });
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ choices: [{ message: { content } }] }));
        });
    });
    try {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as AddressInfo).port;
        process.env.STUDIO_ASSISTANT_CHAT_BASE_URL = `http://127.0.0.1:${port}/v1`;
        process.env.STUDIO_ASSISTANT_CHAT_API_KEY = "test-key";
        process.env.STUDIO_ASSISTANT_CHAT_MODEL = "test-model";
        const { storage, assistant } = await openStack(dir);
        const res = await assistant.chat({ text: "写一个女仵作在皇宫验尸查案的古装权谋故事，主角叫顾青", conversationId: "conv-llm" });
        assert.equal(res.kind, "script_draft");
        assert.equal(res.engine, "llm");
        assert.equal(res.pipeline!.script!.title, "深宫验尸录");
        assert.ok(res.pipeline!.assetPlan!.characters.some((c) => c.name === "顾青"));
        assert.equal(res.shots!.length, 3);
        assert.equal(res.pipeline!.gates.scriptApproved, false);
        await storage.close();

        // 模型不可用：回退规则提问，仍然边问边做
        process.env.STUDIO_ASSISTANT_CHAT_BASE_URL = "http://127.0.0.1:9/v1";
        process.env.STUDIO_ASSISTANT_CHAT_TIMEOUT_MS = "300";
        process.env.STUDIO_ASSISTANT_PLAN_TIMEOUT_MS = "300";
        const dir2 = await mkdtemp(path.join(os.tmpdir(), "muse-assistant-test-"));
        try {
            const fallbackStack = await openStack(dir2);
            const r = await fallbackStack.assistant.chat({ text: "想拍一个甜宠轻喜短剧", conversationId: "conv-fallback" });
            assert.equal(r.kind, "question");
            assert.equal(r.engine, "rule");
            assert.equal(r.brief?.genre, "甜宠轻喜");
            assert.ok(r.questions!.some((q) => q.slot === "idea" || q.slot === "lead"));
            await fallbackStack.storage.close();
        } finally {
            await rm(dir2, { recursive: true, force: true });
        }
    } finally {
        delete process.env.STUDIO_ASSISTANT_CHAT_BASE_URL;
        delete process.env.STUDIO_ASSISTANT_CHAT_API_KEY;
        delete process.env.STUDIO_ASSISTANT_CHAT_MODEL;
        delete process.env.STUDIO_ASSISTANT_CHAT_TIMEOUT_MS;
        delete process.env.STUDIO_ASSISTANT_PLAN_TIMEOUT_MS;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
    }
});
