import { randomUUID } from "node:crypto";
import type { FsStorage } from "../storage/fs-storage.js";
import type { ProviderManager } from "../providers/manager.js";
import type { StudioAssetRecord, StudioAssetService } from "./assets.js";
import {
    IntakeSecurityError,
    parseStoryboardText,
    type IntakeConfirmationCard,
    type StudioIntakeService,
} from "./intake.js";
import {
    GateBlockedError,
    type AgentOrchestratorService,
    type AgentPipelineRecord,
    type PipelinePlanOverride,
    type PipelineStoryBrief,
} from "./orchestrator.js";
import type { StoryboardService, StoryboardShotRecord, StudioProjectRecord } from "./storyboard.js";

export type AssistantSlotKey = "idea" | "genre" | "lead" | "setting" | "hook";

export interface AssistantQuestionOption {
    id: string;
    label: string;
    hint?: string;
}

export interface AssistantQuestion {
    id: string;
    slot: AssistantSlotKey;
    prompt: string;
    options: AssistantQuestionOption[];
    allowFreeText?: boolean;
}

export interface AssistantBriefView {
    idea?: string;
    title?: string;
    genre?: string;
    leadName?: string;
    leadRole?: string;
    setting?: string;
    hook?: string;
    missing: AssistantSlotKey[];
}

export interface AssistantChatInput {
    text?: string;
    projectId?: string;
    conversationId?: string;
    aspectRatio?: "9:16" | "16:9" | "1:1";
    option?: { questionId: string; optionId: string };
}

export type AssistantChatKind = "intake" | "question" | "script_draft" | "stage_card" | "reply";

export interface AssistantChatResult {
    kind: AssistantChatKind;
    reply: string;
    modeLabel?: string;
    resumedStage?: 1 | 2 | 3 | 4 | 5;
    resumedStageLabel?: string;
    project?: StudioProjectRecord;
    pipeline?: AgentPipelineRecord | null;
    shots?: StoryboardShotRecord[];
    ingestedAssets?: StudioAssetRecord[];
    skippedFiles?: Array<{ filename: string; reason: string }>;
    confirmationCard?: IntakeConfirmationCard;
    questions?: AssistantQuestion[];
    brief?: AssistantBriefView;
    engine?: "llm" | "rule";
}

interface PendingOption extends AssistantQuestionOption {
    patch: Partial<PipelineStoryBrief>;
}

interface PendingQuestion {
    id: string;
    slot: AssistantSlotKey;
    prompt: string;
    allowFreeText?: boolean;
    options: PendingOption[];
}

interface PendingState {
    questions: PendingQuestion[];
    askedAt: string;
    mode?: "new_episode";
}

interface AssistantSession {
    conversationKey: string;
    projectId: string | null;
    pipelineId: string | null;
    brief: PipelineStoryBrief;
    pending: PendingState | null;
    history: Array<{ role: "user" | "assistant"; content: string }>;
}

interface LlmPlanOutput {
    intent?: string;
    patch: Partial<PipelineStoryBrief>;
    reply?: string;
    questions: PendingQuestion[];
}

const STAGE_LABELS: Record<1 | 2 | 3 | 4 | 5, string> = {
    1: "1. 剧本",
    2: "2. 角色定妆",
    3: "3. 分镜图",
    4: "4. 分镜视频",
    5: "5. 混音成片",
};

const BRIEF_STRING_KEYS: Array<keyof PipelineStoryBrief> = [
    "idea",
    "title",
    "genre",
    "leadName",
    "leadRole",
    "coLeadName",
    "coLeadRole",
    "setting",
    "hook",
    "synopsis",
];

const MAX_HISTORY = 12;

function nowIso(): string {
    return new Date().toISOString();
}

function clampText(value: unknown, max: number): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return trimmed.slice(0, max);
}

function isSmallTalk(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    if (/^(?:你好|您好|hi|hello|嗨|哈喽|在吗|在不在|早上好|晚上好|谢谢|多谢|好的谢谢|你是谁|你能做什么|怎么用|帮助|help)[!！。.~～\s]*$/i.test(t)) return true;
    if (/^(?:今天|明天)?(?:天气|股价|股票|汇率|新闻|笑话|讲个笑话)/.test(t)) return true;
    return false;
}

function isQuestionText(text: string): boolean {
    const t = text.trim();
    if (/[?？]$/.test(t)) return true;
    if (/(?:吗|呢|什么|谁|哪|怎么|如何|为什么|为啥|几|多少|能不能|可不可以|是不是|有没有)/.test(t)) {
        // 带明确修改动词的仍按修改指令处理
        return !/(?:改成|换成|改为|换成|换到|重写成|设为)/.test(t);
    }
    return false;
}

/** 「我想拍短剧 / 帮我写个剧本」这类开场白不是故事创意，不该被当成 idea */
function isMetaRequest(text: string): boolean {
    const t = text.trim();
    if (!t) return true;
    const stripped = t.replace(
        /^(?:我|我们)?(?:想|要|希望|打算|准备|请|帮我|给我|麻烦)?\s*(?:做|拍|写|来|生成|创作|开始|整)?\s*(?:一个|一部|个|部)?\s*(?:短剧|视频|小视频|片子|作品|剧本|故事|分镜|动画)?\s*(?:吧|呗|啊|呀|了|一下)?[!！。.~～\s]*$/i,
        "",
    );
    return stripped.length === 0;
}

function isOffTopicTopic(text: string): boolean {
    return /(天气|气温|股票|股价|汇率|新闻|笑话|吃什么|美食|旅游|景点|体育|足球|篮球|明星|八卦|写诗|写歌|作业|翻译)/.test(text);
}

function isConfirmWord(text: string): boolean {
    return /^(?:确认|确定|好的|好|可以|没问题|开始|继续|ok|okay|yes|行|嗯|对)[!！。.\s]*$/i.test(text.trim());
}

function isNewEpisodeIntent(text: string): boolean {
    return /(?:做|开|写|来|续写|继续|加更)?\s*(?:下一集|新一集|加更一集|再做一集|第[二三四五六七八九十\d]+集)/.test(text);
}

function detectGenre(text: string): string | undefined {
    if (/悬疑|推理|侦探|犯罪|惊悚|烧脑|反转/.test(text)) return "都市悬疑·强反转";
    if (/甜宠|甜|恋爱|爱情|轻喜|宠|校园|青春/.test(text)) return "甜宠轻喜";
    if (/古装|宫斗|权谋|江湖|武侠|仙侠|朝堂|太子|皇帝/.test(text)) return "古装权谋";
    if (/科幻|赛博|星际|未来|机甲|脑洞|人工智能|\bai\b/i.test(text)) return "科幻脑洞";
    if (/热血|逆袭|复仇|打脸|职场|商战|爽文|裁员/.test(text)) return "热血逆袭";
    if (/治愈|温情|家庭|日常|治愈系/.test(text)) return "治愈温情";
    return undefined;
}

function extractShotCount(text: string): number | undefined {
    const m = text.match(/(\d)\s*(?:个)?(?:镜头|分镜|镜)/);
    if (!m) return undefined;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return undefined;
    return Math.max(2, Math.min(8, n));
}

function sanitizePlanPatch(raw: unknown): Partial<PipelineStoryBrief> {
    const patch: Partial<PipelineStoryBrief> = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return patch;
    const obj = raw as Record<string, unknown>;
    for (const key of BRIEF_STRING_KEYS) {
        const val = clampText(obj[key], key === "idea" ? 1000 : key === "synopsis" ? 800 : 240);
        if (val) (patch as Record<string, unknown>)[key] = val;
    }
    if (typeof obj.shotCount === "number" && Number.isFinite(obj.shotCount)) {
        patch.shotCount = Math.max(2, Math.min(8, Math.round(obj.shotCount)));
    }
    return patch;
}

function mergeBriefPatch(brief: PipelineStoryBrief, patch: Partial<PipelineStoryBrief>): boolean {
    let changed = false;
    for (const key of BRIEF_STRING_KEYS) {
        const val = clampText((patch as Record<string, unknown>)[key], key === "idea" ? 1000 : key === "synopsis" ? 800 : 240);
        if (!val) continue;
        if ((brief as Record<string, unknown>)[key] !== val) {
            (brief as Record<string, unknown>)[key] = val;
            changed = true;
        }
    }
    if (typeof patch.shotCount === "number" && Number.isFinite(patch.shotCount)) {
        const n = Math.max(2, Math.min(8, Math.round(patch.shotCount)));
        if (brief.shotCount !== n) {
            brief.shotCount = n;
            changed = true;
        }
    }
    return changed;
}

function missingRequired(brief: PipelineStoryBrief): AssistantSlotKey[] {
    const missing: AssistantSlotKey[] = [];
    if (!brief.idea || brief.idea.trim().length < 2) missing.push("idea");
    if (!brief.genre || !brief.genre.trim()) missing.push("genre");
    const hasLead = Boolean((brief.leadName && brief.leadName.trim()) || (brief.leadRole && brief.leadRole.trim()));
    if (!hasLead) missing.push("lead");
    return missing;
}

function publicQuestions(questions: PendingQuestion[]): AssistantQuestion[] {
    return questions.map((q) => ({
        id: q.id,
        slot: q.slot,
        prompt: q.prompt,
        allowFreeText: q.allowFreeText,
        options: q.options.map((o) => ({ id: o.id, label: o.label, ...(o.hint ? { hint: o.hint } : {}) })),
    }));
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
    const cleaned = raw
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/```\s*$/i, "")
        .trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

/**
 * 对话模型客户端：优先走工作台已配置的 Provider（本地网关 / OpenAI 兼容端点），
 * 也支持通过 STUDIO_ASSISTANT_CHAT_BASE_URL / _API_KEY / _MODEL 单独指定；
 * 超时或失败后进入 30 秒冷却，直接走规则兜底，避免每条消息都卡在网关上。
 */
class AssistantChatClient {
    private cooldownUntil = 0;

    constructor(private readonly providers: ProviderManager) {}

    async complete(opts: {
        system: string;
        user: string;
        temperature?: number;
        timeoutMs?: number;
    }): Promise<string | null> {
        if (Date.now() < this.cooldownUntil) return null;
        const timeoutMs = opts.timeoutMs ?? Number(process.env.STUDIO_ASSISTANT_CHAT_TIMEOUT_MS ?? 12000);
        try {
            const envBase = process.env.STUDIO_ASSISTANT_CHAT_BASE_URL?.trim();
            let text = "";
            if (envBase) {
                const base = envBase.replace(/\/+$/, "");
                const model = process.env.STUDIO_ASSISTANT_CHAT_MODEL?.trim() || "muse-spark";
                const apiKey = process.env.STUDIO_ASSISTANT_CHAT_API_KEY?.trim() || "";
                const res = await fetch(`${base}/chat/completions`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
                    },
                    body: JSON.stringify({
                        model,
                        messages: [
                            { role: "system", content: opts.system },
                            { role: "user", content: opts.user },
                        ],
                        temperature: opts.temperature ?? 0.4,
                    }),
                    signal: AbortSignal.timeout(timeoutMs),
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
                text = json.choices?.[0]?.message?.content ?? "";
            } else {
                const pub = this.providers.getPublicConfig();
                if (pub.activeProviderId !== "openai-compatible") return null;
                const adapter = this.providers.getActiveAdapter();
                const out = await adapter.generateText({
                    systemPrompt: opts.system,
                    prompt: opts.user,
                    temperature: opts.temperature ?? 0.4,
                    jsonMode: true,
                    idempotencyKey: `assistant:${randomUUID()}`,
                    timeoutMs,
                });
                text = out.text;
            }
            if (!text || !text.trim()) throw new Error("EMPTY_CHAT_RESPONSE");
            this.cooldownUntil = 0;
            return text;
        } catch {
            this.cooldownUntil = Date.now() + 30_000;
            return null;
        }
    }
}

export class StudioAssistantService {
    private readonly chatClient: AssistantChatClient;

    constructor(
        private readonly storage: FsStorage,
        private readonly providers: ProviderManager,
        private readonly assets: StudioAssetService,
        private readonly storyboard: StoryboardService,
        private readonly orchestrator: AgentOrchestratorService,
        private readonly intake: StudioIntakeService,
    ) {
        this.chatClient = new AssistantChatClient(providers);
    }

    // ─── 会话持久化（SQLite，按项目 / 对话键） ────────────────────────────────
    private loadSession(key: string): AssistantSession {
        const row = this.storage.studioDb.db
            .prepare("SELECT * FROM assistant_sessions WHERE conversation_key = ?")
            .get(key) as Record<string, unknown> | undefined;
        if (!row) {
            return { conversationKey: key, projectId: null, pipelineId: null, brief: {}, pending: null, history: [] };
        }
        const parse = <T>(raw: unknown, fallback: T): T => {
            if (typeof raw !== "string" || !raw) return fallback;
            try {
                return JSON.parse(raw) as T;
            } catch {
                return fallback;
            }
        };
        return {
            conversationKey: key,
            projectId: row.project_id ? String(row.project_id) : null,
            pipelineId: row.pipeline_id ? String(row.pipeline_id) : null,
            brief: parse<PipelineStoryBrief>(row.brief_json, {}),
            pending: parse<PendingState | null>(row.pending_json, null),
            history: parse<Array<{ role: "user" | "assistant"; content: string }>>(row.history_json, []),
        };
    }

    private saveSession(session: AssistantSession, aliasKey?: string): void {
        const mainKey = session.projectId || session.conversationKey;
        const now = nowIso();
        this.storage.studioDb.db
            .prepare(
                `INSERT INTO assistant_sessions (conversation_key, project_id, pipeline_id, brief_json, pending_json, history_json, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(conversation_key) DO UPDATE SET
                    project_id = excluded.project_id,
                    pipeline_id = excluded.pipeline_id,
                    brief_json = excluded.brief_json,
                    pending_json = excluded.pending_json,
                    history_json = excluded.history_json,
                    updated_at = excluded.updated_at`,
            )
            .run(
                mainKey,
                session.projectId,
                session.pipelineId,
                JSON.stringify(session.brief),
                session.pending ? JSON.stringify(session.pending) : null,
                JSON.stringify(session.history.slice(-MAX_HISTORY)),
                now,
            );
        if (aliasKey && aliasKey !== mainKey) {
            this.storage.studioDb.db.prepare("DELETE FROM assistant_sessions WHERE conversation_key = ?").run(aliasKey);
        }
        session.conversationKey = mainKey;
    }

    private pushHistory(session: AssistantSession, userText: string, assistantText: string): void {
        if (userText.trim()) session.history.push({ role: "user", content: userText.trim().slice(0, 600) });
        session.history.push({ role: "assistant", content: assistantText.trim().slice(0, 600) });
        session.history = session.history.slice(-MAX_HISTORY);
    }

    // ─── 入口：统一处理左栏文字输入（对话推进 / 5 模式导入） ─────────────────
    async chat(input: AssistantChatInput): Promise<AssistantChatResult> {
        const text = (input.text ?? "").trim();
        const option = input.option;
        if (!text && !option) {
            throw new IntakeSecurityError("EMPTY_INTAKE", "请输入你的想法，或点击一个可选项。");
        }
        const rawKey = input.projectId?.trim() || input.conversationId?.trim() || "__draft__";
        const project = input.projectId ? this.storyboard.getProject(input.projectId) : null;
        const session = this.loadSession(rawKey);
        if (project && !session.projectId) session.projectId = project.id;
        if (project && session.projectId && session.projectId !== project.id) {
            // 会话键与项目不一致时以当前项目为准，避免把别的项目简报串进来
            session.projectId = project.id;
            session.pipelineId = null;
            session.pending = null;
        }

        let pipeline = session.pipelineId ? this.orchestrator.getPipeline(session.pipelineId) : null;
        if (pipeline && (!project || pipeline.projectId !== project.id)) pipeline = null;
        if (!pipeline && project) {
            pipeline = this.orchestrator.listPipelines().find((p) => p.projectId === project.id) ?? null;
        }

        const aspectRatio = input.aspectRatio ?? (project?.aspectRatio as "9:16" | "16:9" | "1:1") ?? "9:16";

        // 1) 粘贴整段剧本 / 分镜表：继续走原 5 模式导入，不让对话模型瞎聊
        if (!option && this.looksLikeImport(text)) {
            const res = await this.intake.processIntake({
                text,
                projectId: project?.id,
                aspectRatio,
            });
            const nextSession: AssistantSession = {
                conversationKey: res.project.id,
                projectId: res.project.id,
                pipelineId: res.pipeline.id,
                brief: this.hydrateBriefFromPipeline(res.pipeline),
                pending: null,
                history: [
                    ...session.history,
                    { role: "user" as const, content: text.slice(0, 500) },
                    { role: "assistant" as const, content: res.summary.slice(0, 500) },
                ].slice(-MAX_HISTORY),
            };
            this.saveSession(nextSession, rawKey);
            return {
                kind: "intake",
                reply: res.summary,
                modeLabel: res.modeLabel,
                resumedStage: res.resumedStage,
                resumedStageLabel: res.resumedStageLabel,
                project: res.project,
                pipeline: res.pipeline,
                shots: res.shots,
                ingestedAssets: res.ingestedAssets,
                skippedFiles: res.skippedFiles,
                confirmationCard: res.confirmationCard,
                engine: "rule",
            };
        }

        // 2) 正在为「下一集」收集简报时，即使项目已有旧流水线也继续走创意收集
        const collectingNewEpisode = session.pending?.mode === "new_episode";
        if (pipeline && project && !collectingNewEpisode) {
            if (pipeline.gates.scriptApproved || pipeline.stage !== "script_draft") {
                if (!option && isNewEpisodeIntent(text)) {
                    const cleaned = text
                        .replace(/^(?:请|帮我|我们|来)?\s*(?:做|开|写|续写|继续|加更)?\s*(?:下一集|新一集|加更一集|再做一集|第[二三四五六七八九十\d]+集)/, "")
                        .replace(/^[，,。.:：\s]+/, "")
                        .trim();
                    session.brief = {};
                    session.pending = { questions: [], askedAt: nowIso(), mode: "new_episode" };
                    session.pipelineId = null;
                    return this.handleCreativeFlow({
                        rawKey,
                        session,
                        project,
                        targetProjectId: project.id,
                        text: cleaned,
                        option: undefined,
                        aspectRatio,
                        newEpisode: true,
                    });
                }
                return this.handleStageProgress(project, pipeline, text, session, rawKey);
            }
            return this.handleDraftStage(project, pipeline, text, option, session, rawKey, aspectRatio);
        }

        return this.handleCreativeFlow({
            rawKey,
            session,
            project,
            targetProjectId: project?.id,
            text,
            option,
            aspectRatio,
            newEpisode: collectingNewEpisode,
        });
    }

    // ─── 文本是否为「整段剧本/分镜表」导入 ──────────────────────────────────
    private looksLikeImport(text: string): boolean {
        const t = text.trim();
        if (t.length < 30) return false;
        if (parseStoryboardText(t).length >= 2) return true;
        const lines = t
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
        const tableLines = lines.filter((l) => l.startsWith("|") && l.endsWith("|")).length;
        if (tableLines >= 3) return true;
        const hasSceneHeading = lines.some((l) => /^(?:第[一二三四五六七八九十\d]+场|场景\s*\d+|场\s*\d+)\s*[:：]/.test(l));
        const hasRoleList = lines.some((l) => /^(?:角色|人物|主角|人物表)\s*[:：]/.test(l));
        const hasMdHeading = lines.some((l) => /^#{1,3}\s+\S+/.test(l));
        const dialogueLines = lines.filter((l) => /^[\u4e00-\u9fa5A-Za-z]{2,6}\s*[:：]\s*[「“"『]/.test(l)).length;
        return (
            (hasSceneHeading && (hasRoleList || dialogueLines >= 1)) ||
            (hasRoleList && dialogueLines >= 2) ||
            (hasMdHeading && dialogueLines >= 2) ||
            dialogueLines >= 3
        );
    }

    private hydrateBriefFromPipeline(pipeline: AgentPipelineRecord): PipelineStoryBrief {
        const chars = pipeline.assetPlan?.characters ?? [];
        const scenes = pipeline.assetPlan?.scenes ?? [];
        return {
            idea: pipeline.idea,
            title: pipeline.script?.title,
            leadName: chars[0]?.name,
            leadRole: chars[0]?.role,
            coLeadName: chars[1]?.name,
            coLeadRole: chars[1]?.role,
            setting: scenes[0]?.name,
        };
    }

    private briefView(brief: PipelineStoryBrief): AssistantBriefView {
        return {
            idea: brief.idea,
            title: brief.title,
            genre: brief.genre,
            leadName: brief.leadName,
            leadRole: brief.leadRole,
            setting: brief.setting,
            hook: brief.hook,
            missing: missingRequired(brief),
        };
    }

    // ─── 创意收集：边问边做（信息不足先问少量关键问题，齐了立刻出剧本草案） ───
    private async handleCreativeFlow(args: {
        rawKey: string;
        session: AssistantSession;
        project: StudioProjectRecord | null;
        targetProjectId?: string;
        text: string;
        option?: { questionId: string; optionId: string };
        aspectRatio: "9:16" | "16:9" | "1:1";
        newEpisode?: boolean;
    }): Promise<AssistantChatResult> {
        const { session, text, option, aspectRatio } = args;
        const brief = session.brief;
        const pending = session.pending;
        let engine: "llm" | "rule" = "rule";
        let replyFromLlm = "";
        let llmQuestions: PendingQuestion[] = [];
        let selectedLabel = "";

        if (option) {
            const picked = this.applyOption(brief, pending, option);
            selectedLabel = picked?.label ?? "";
            if (!picked) {
                // 旧消息上的选项可能已失效：回到当前缺失项继续问
            }
        } else {
            // 规则抽取先兜底，模型结果再覆盖/补充：模型只回空话时也不会漏掉用户明确说出的修改
            const rule = this.rulePlan(text, brief, pending);
            const llmOut = await this.llmPlan({
                text,
                brief,
                pending,
                mode: "creative",
                project: args.project,
                pipeline: null,
            });
            mergeBriefPatch(brief, rule.patch);
            if (llmOut) {
                engine = "llm";
                mergeBriefPatch(brief, llmOut.patch);
                replyFromLlm = llmOut.reply || "";
                llmQuestions = llmOut.questions;
            }
            // 兜底：用户给了一段像故事创意的文字但模型/规则没填 idea，就直接当创意用
            if (!brief.idea && text.length >= 4 && !isSmallTalk(text) && !isQuestionText(text) && !isMetaRequest(text)) {
                brief.idea = text.slice(0, 1000);
            }
        }

        const userDisplay = selectedLabel || text;
        const missing = missingRequired(brief);

        if (missing.length > 0) {
            const questions = this.buildQuestionsForMissing(missing, llmQuestions);
            const reply = replyFromLlm || this.composeQuestionReply(brief, missing);
            session.brief = brief;
            session.pending = { questions, askedAt: nowIso(), ...(args.newEpisode ? { mode: "new_episode" as const } : {}) };
            session.projectId = args.project?.id ?? session.projectId;
            this.pushHistory(session, userDisplay, reply);
            this.saveSession(session, args.rawKey);
            return {
                kind: "question",
                reply,
                modeLabel: "边问边做",
                questions: publicQuestions(questions),
                brief: this.briefView(brief),
                project: args.project ?? undefined,
                engine,
            };
        }

        // 信息齐了：生成剧本草案（对话模型可给 plan，失败用简报模板），停在闸门 1，绝不自动确认或生图
        const plan = await this.llmDraftPlan(brief, args.project);
        const started = await this.orchestrator.startPipeline({
            idea: (brief.idea ?? "").trim(),
            title: brief.title,
            aspectRatio,
            shotCount: brief.shotCount ?? 4,
            projectId: args.targetProjectId,
            brief,
            ...(plan ? { plan } : {}),
        });
        const freshProject = this.storyboard.getProject(started.pipeline.projectId)!;
        const title = started.pipeline.script?.title ?? freshProject.title;
        const charNames = (started.pipeline.assetPlan?.characters ?? []).map((c) => c.name).join("、");
        const summary = `已根据你的回答生成《${title}》剧本草案、角色设定（${charNames || "主角"}）与 ${started.shots.length} 条分镜。请先确认剧本，再消耗额度生成定妆照。`;
        session.projectId = freshProject.id;
        session.pipelineId = started.pipeline.id;
        session.brief = brief;
        session.pending = null;
        this.pushHistory(session, userDisplay, summary);
        this.saveSession(session, args.rawKey);
        return this.scriptDraftResult(freshProject, started.pipeline, started.shots, summary, engine);
    }

    private applyOption(
        brief: PipelineStoryBrief,
        pending: PendingState | null,
        option: { questionId: string; optionId: string },
    ): PendingOption | null {
        if (!pending) return null;
        const q = pending.questions.find((item) => item.id === option.questionId);
        if (!q) return null;
        const picked = q.options.find((o) => o.id === option.optionId);
        if (!picked) return null;
        mergeBriefPatch(brief, picked.patch);
        return picked;
    }

    private buildQuestionsForMissing(missing: AssistantSlotKey[], llmQuestions: PendingQuestion[]): PendingQuestion[] {
        const result: PendingQuestion[] = [];
        for (const slot of missing.slice(0, 3)) {
            const fromLlm = llmQuestions.find((q) => q.slot === slot && q.options.length >= 2);
            if (fromLlm) {
                result.push(fromLlm);
                continue;
            }
            const ruleQ = this.buildRuleQuestion(slot);
            if (ruleQ) result.push(ruleQ);
        }
        return result;
    }

    private buildRuleQuestion(slot: AssistantSlotKey): PendingQuestion | null {
        if (slot === "idea") {
            const starters: Array<{ label: string; hint: string; patch: Partial<PipelineStoryBrief> }> = [
                {
                    label: "悬疑｜怀表上的明日时间码",
                    hint: "暴雨夜，女侦探沈遥在旧钟表店发现一块显示明天日期的怀表",
                    patch: {
                        idea: "暴雨夜，女侦探沈遥在旧钟表店发现一块显示明天日期的怀表",
                        genre: "都市悬疑·强反转",
                        leadName: "沈遥",
                        leadRole: "冷静敏锐的女侦探",
                        setting: "旧城区雨夜钟表店",
                        hook: "怀表上的时间码指向一场尚未发生的命案",
                    },
                },
                {
                    label: "甜宠｜茶水间的乌龙告白",
                    hint: "实习生苏糖撞见冷面总裁在茶水间偷偷练习告白",
                    patch: {
                        idea: "实习生苏糖撞见冷面总裁在茶水间偷偷练习告白",
                        genre: "甜宠轻喜",
                        leadName: "苏糖",
                        leadRole: "新来的实习生",
                        setting: "现代都市写字楼",
                        hook: "一场乌龙告白让两人的关系突然反转",
                    },
                },
                {
                    label: "古装｜能听见心声的废太子",
                    hint: "被废太子在冷宫醒来，发现自己能听见满朝文武的心声",
                    patch: {
                        idea: "被废太子在冷宫醒来，发现自己能听见满朝文武的心声",
                        genre: "古装权谋",
                        leadName: "谢昭",
                        leadRole: "被废太子",
                        setting: "古城宫城冷宫",
                        hook: "一道密令牵出先帝留下的真正继承人",
                    },
                },
                {
                    label: "科幻｜送往三年前的订单",
                    hint: "外卖员陆远接到一单送往三年前的订单，收件人是已故的姐姐",
                    patch: {
                        idea: "外卖员陆远接到一单送往三年前的订单，收件人是已故的姐姐",
                        genre: "科幻脑洞",
                        leadName: "陆远",
                        leadRole: "普通外卖员",
                        setting: "近未来霓虹都市",
                        hook: "订单背后的系统正在改写他的记忆",
                    },
                },
                {
                    label: "逆袭｜被裁员后的发布会",
                    hint: "被裁员的程序员陈野用漏洞代码逼老板在发布会上道歉",
                    patch: {
                        idea: "被裁员的程序员陈野用漏洞代码逼老板在发布会上道歉",
                        genre: "热血逆袭",
                        leadName: "陈野",
                        leadRole: "被裁员的程序员",
                        setting: "深夜写字楼与发布会现场",
                        hook: "老板手里的合同藏着更大的反转",
                    },
                },
            ];
            return {
                id: "q_idea",
                slot: "idea",
                prompt: "用一句话说说故事创意（谁 + 想要什么 + 阻碍或反转），也可以直接点一个示例：",
                allowFreeText: true,
                options: starters.map((s, idx) => ({ id: `opt_idea_${idx + 1}`, label: s.label, hint: s.hint, patch: s.patch })),
            };
        }
        if (slot === "genre") {
            const genres = ["都市悬疑·强反转", "甜宠轻喜", "古装权谋", "科幻脑洞", "热血逆袭"];
            return {
                id: "q_genre",
                slot: "genre",
                prompt: "想要哪种题材基调？点一个就行：",
                allowFreeText: true,
                options: genres.map((g, idx) => ({ id: `opt_genre_${idx + 1}`, label: g, patch: { genre: g } })),
            };
        }
        if (slot === "lead") {
            const leads = [
                { label: "冷静敏锐的调查者", role: "冷静敏锐的调查者" },
                { label: "被低估的逆袭小人物", role: "被低估的逆袭小人物" },
                { label: "双强对手戏主角", role: "与对手势均力敌的双强主角" },
                { label: "温柔坚韧的治愈系主角", role: "温柔坚韧的治愈系主角" },
            ];
            return {
                id: "q_lead",
                slot: "lead",
                prompt: "主角是什么设定？点一个，或直接输入「主角叫苏晚，是女记者」：",
                allowFreeText: true,
                options: leads.map((l, idx) => ({ id: `opt_lead_${idx + 1}`, label: l.label, patch: { leadRole: l.role } })),
            };
        }
        if (slot === "setting") {
            return {
                id: "q_setting",
                slot: "setting",
                prompt: "故事主要发生在什么场景？",
                allowFreeText: true,
                options: [
                    { id: "opt_setting_1", label: "旧城区雨夜街角", patch: { setting: "旧城区雨夜街角" } },
                    { id: "opt_setting_2", label: "现代都市写字楼", patch: { setting: "现代都市写字楼" } },
                    { id: "opt_setting_3", label: "古城宫城", patch: { setting: "古城宫城" } },
                ],
            };
        }
        if (slot === "hook") {
            return {
                id: "q_hook",
                slot: "hook",
                prompt: "结尾想留什么钩子？",
                allowFreeText: true,
                options: [
                    { id: "opt_hook_1", label: "身份大反转", patch: { hook: "主角的真实身份被揭开，局势彻底反转" } },
                    { id: "opt_hook_2", label: "生死危机", patch: { hook: "主角在最后关头陷入生死危机" } },
                    { id: "opt_hook_3", label: "情感抉择", patch: { hook: "主角必须在真相与感情之间做出选择" } },
                ],
            };
        }
        return null;
    }

    private composeQuestionReply(brief: PipelineStoryBrief, missing: AssistantSlotKey[]): string {
        const parts: string[] = [];
        if (brief.idea && !missing.includes("idea")) {
            const shortIdea = brief.idea.length > 22 ? `${brief.idea.slice(0, 22)}…` : brief.idea;
            parts.push(`收到，围绕「${shortIdea}」来做。`);
        }
        if (brief.genre && !missing.includes("genre")) parts.push(`题材定为「${brief.genre}」。`);
        if (missing.includes("idea")) {
            parts.push("先说说你想拍一个什么故事？点一个示例，或直接用一句话描述（谁、想要什么、阻碍或反转）。");
        } else if (missing.includes("genre") && missing.includes("lead")) {
            parts.push("还差两点就能出剧本草案：题材基调和主角设定，点选即可。");
        } else if (missing.includes("genre")) {
            parts.push("再定一下题材基调，点选即可。");
        } else if (missing.includes("lead")) {
            parts.push("最后确认主角设定，点选即可，也可以直接输入名字和身份。");
        }
        return parts.join("").slice(0, 200);
    }

    // ─── 规则兜底：从自然语言里抽取简报字段（模型不可用时仍能边问边做） ──────
    private rulePlan(
        text: string,
        brief: PipelineStoryBrief,
        pending: PendingState | null,
    ): { patch: Partial<PipelineStoryBrief>; intent: string } {
        const t = text.trim();
        if (!t) return { patch: {}, intent: "provide_info" };
        // 文本正好等于某个选项 label：直接套用该选项
        if (pending) {
            for (const q of pending.questions) {
                const hit = q.options.find((o) => o.label === t);
                if (hit) return { patch: { ...hit.patch }, intent: "provide_info" };
            }
        }
        if (isSmallTalk(t)) return { patch: {}, intent: "small_talk" };
        if (isConfirmWord(t)) return { patch: {}, intent: "confirm" };

        const patch: Partial<PipelineStoryBrief> = {};
        const question = isQuestionText(t);
        const reviseVerb = /(?:改成|换成|改为|换成|换到|重写成|设为|变成)/.test(t);
        const pendingSlots = new Set((pending?.questions ?? []).map((q) => q.slot));

        if (!question || reviseVerb) {
            const titleMatch = t.match(/《([^》]{2,30})》/);
            if (titleMatch && /(?:改名|标题|片名|叫)/.test(t)) patch.title = titleMatch[1].trim();

            const ideaMatch = t.match(/(?:故事|创意|剧情|一句话创意)\s*(?:改成|换成|改为|重写成|设为|是|为|[:：])\s*(.{6,})/);
            if (ideaMatch && (reviseVerb || !brief.idea || pendingSlots.has("idea"))) {
                patch.idea = ideaMatch[1].replace(/^[「“"']|[」”"']$/g, "").trim().slice(0, 1000);
            }

            const genre = detectGenre(t);
            if (genre && (!brief.genre || pendingSlots.has("genre") || /(?:题材|风格|类型|换成|改成|改为|走|要)/.test(t))) {
                patch.genre = genre;
            }

            const ROLE_WORDS = "女侦探|男侦探|侦探|女记者|记者|法医|医生|刑警|警察|律师|学生|程序员|设计师|剑客|将军|公主|少爷|千金|总裁|实习生|外卖员|调查者|复仇者|小人物";
            const nameMatch =
                t.match(
                    new RegExp(`(?:主角|女主|男主|主人公)(?:的?名字)?(?:叫|名叫|是|设为|改成|换成|改为)\\s*(?:(?:女|男)?(?:${ROLE_WORDS}))?\\s*([\\u4e00-\\u9fa5A-Za-z]{2,4})`),
                ) ??
                t.match(/([一-龥]{2,3})(?:是|，是|,是)(?:一名|一个|位)?(?:女侦探|男侦探|侦探|记者|医生|警察|律师|学生|程序员|设计师|剑客|将军|公主|少爷|千金|总裁|实习生|外卖员|调查者|复仇者|小人物)/);
            if (nameMatch && (!/^(?:主角|女主|男主|主人公|谁|什么)$/.test(nameMatch[1]))) {
                let candidate = nameMatch[1];
                candidate = candidate.replace(new RegExp(`^(?:女|男)?(?:${ROLE_WORDS})`), "");
                if (candidate.length >= 2 && !/(?:什么|谁|哪|怎么|为什么|是不是|有没有|这个|那个|女记者|男记者|女侦探|男侦探)/.test(candidate)) {
                    patch.leadName = candidate;
                }
            }
            const roleMatch = t.match(
                /(女侦探|男侦探|侦探|女记者|记者|法医|医生|刑警|警察|律师|学生|程序员|设计师|剑客|将军|公主|少爷|千金|总裁|实习生|外卖员|调查者|复仇者|小人物|双强主角|治愈系主角)/,
            );
            if (roleMatch && (!brief.leadRole || reviseVerb || pendingSlots.has("lead"))) {
                patch.leadRole = roleMatch[1];
            }

            const settingMatch = t.match(/(?:场景|背景|地点|发生在|设定在|故事在)\s*(?:在|是|为|改成|换成|换到)?\s*[:：]?\s*([^，。,.!?！？\n]{2,24})/);
            if (settingMatch && (!brief.setting || reviseVerb || pendingSlots.has("setting"))) {
                const s = settingMatch[1].trim();
                if (!/^(?:哪|什么|哪里|哪儿)/.test(s)) patch.setting = s;
            } else if (!brief.setting || reviseVerb || pendingSlots.has("setting")) {
                const loc = t.match(/(旧钟表店|钟表店|雨夜旧街|天台|写字楼|办公室|咖啡馆|校园|教室|医院|古城|宫城|冷宫|地铁|车库|发布会|海边小镇|海边|实验室|太空站|茶馆|客栈)/);
                if (loc) patch.setting = loc[1];
            }

            const hookMatch = t.match(/(?:结尾|结局|最后|钩子)\s*(?:是|为|要|留|[:：])?\s*([^。\n]{3,60})/);
            if (hookMatch && !/^(?:什么|怎样|怎么|是啥|是啥样)/.test(hookMatch[1].trim())) {
                patch.hook = hookMatch[1].trim();
            }

            const shots = extractShotCount(t);
            if (shots) patch.shotCount = shots;
        }

        // 自由文本回答当前问题：保证回答能落到对应槽位
        const hasPatch = Object.keys(patch).length > 0;
        if (!hasPatch && pending && pending.questions.length > 0 && !isQuestionText(t)) {
            const slot = pending.questions[0].slot;
            if (slot === "idea" && t.length >= 4) patch.idea = t.slice(0, 1000);
            else if (slot === "genre") patch.genre = t.slice(0, 40);
            else if (slot === "lead") {
                if (t.length <= 4 && /^[\u4e00-\u9fa5A-Za-z]{2,4}$/.test(t)) patch.leadName = t;
                else patch.leadRole = t.slice(0, 60);
            } else if (slot === "setting") patch.setting = t.slice(0, 80);
            else if (slot === "hook") patch.hook = t.slice(0, 120);
        }
        if (!hasPatch && !patch.idea && !brief.idea && !question && t.length >= 4 && !isSmallTalk(t) && !isMetaRequest(t)) {
            patch.idea = t.slice(0, 1000);
        }

        const hasAny = Object.keys(patch).length > 0;
        const intent = hasAny ? (reviseVerb || brief.idea ? "revise" : "provide_info") : question ? "question" : "off_topic";
        return { patch, intent };
    }

    // ─── 对话模型：意图/简报抽取 + 提问（只输出 JSON，服务端仍做最终状态判定） ──
    private async llmPlan(args: {
        text: string;
        brief: PipelineStoryBrief;
        pending: PendingState | null;
        mode: "creative" | "draft" | "stage";
        project?: StudioProjectRecord | null;
        pipeline?: AgentPipelineRecord | null;
    }): Promise<LlmPlanOutput | null> {
        const state = {
            mode: args.mode,
            projectTitle: args.project?.title,
            stage: args.pipeline ? args.pipeline.stage : "script_draft",
            scriptApproved: args.pipeline?.gates.scriptApproved ?? false,
            brief: args.brief,
            missingSlots: missingRequired(args.brief),
            pendingQuestions: args.pending ? publicQuestions(args.pending.questions) : [],
            history: [],
            userText: args.text,
        };
        const system = [
            "你是「Muse 画布工作台」的流程助手（中文）。工作台只有 5 个阶段：1 剧本 2 角色定妆 3 分镜图 4 分镜视频 5 混音成片；每一步都需要用户点击确认卡片，生图/生视频会消耗额度，你绝不能声称已经生成、已确认或已扣额度。",
            "你的唯一职责：根据用户这句话更新故事简报 briefPatch，并在信息不足时提出少量关键问题（每题给 3-5 个可点选项）。不要闲聊，不要回答与短剧制作无关的话题；遇到无关话题时用一句话把用户拉回当前阶段。",
            '只输出 JSON（不要 markdown）：{"intent":"provide_info|revise|confirm|question|off_topic","briefPatch":{},"reply":"...","questions":[{"id":"q_x","slot":"idea|genre|lead|setting|hook","prompt":"...","options":[{"id":"opt_x","label":"..."}]}]}',
            "约束：briefPatch 只包含 idea,title,genre,leadName,leadRole,coLeadName,coLeadRole,setting,hook,shotCount，只填用户这句话真正提供或修改的信息，没提到就不要猜；缺失必填项（idea/genre/lead）时 questions 必须覆盖所有缺失项；信息齐全时 questions 必须为空数组；reply 不超过 80 个汉字。",
        ].join("\n");
        const raw = await this.chatClient.complete({
            system,
            user: `当前状态：${JSON.stringify(state)}\n用户这句话：${args.text}`,
            temperature: 0.3,
            timeoutMs: Number(process.env.STUDIO_ASSISTANT_PLAN_TIMEOUT_MS ?? 12000),
        });
        if (!raw) return null;
        const obj = parseJsonObject(raw);
        if (!obj) return null;
        const patch = sanitizePlanPatch(obj.briefPatch);
        const reply = clampText(obj.reply, 240);
        const questions = this.parseLlmQuestions(obj.questions);
        const intent = typeof obj.intent === "string" ? obj.intent.slice(0, 30) : undefined;
        return { intent, patch, reply, questions };
    }

    private parseLlmQuestions(raw: unknown): PendingQuestion[] {
        if (!Array.isArray(raw)) return [];
        const slots = new Set<AssistantSlotKey>(["idea", "genre", "lead", "setting", "hook"]);
        const result: PendingQuestion[] = [];
        for (const item of raw.slice(0, 3)) {
            if (!item || typeof item !== "object") continue;
            const q = item as Record<string, unknown>;
            const slot = typeof q.slot === "string" && slots.has(q.slot as AssistantSlotKey) ? (q.slot as AssistantSlotKey) : null;
            const prompt = clampText(q.prompt, 160);
            if (!slot || !prompt) continue;
            const rawOptions = Array.isArray(q.options) ? q.options.slice(0, 6) : [];
            const options: PendingOption[] = [];
            for (let i = 0; i < rawOptions.length; i += 1) {
                const o = rawOptions[i];
                if (!o || typeof o !== "object") continue;
                const oo = o as Record<string, unknown>;
                const label = clampText(oo.label, 80);
                if (!label) continue;
                const id = clampText(oo.id, 40) ?? `opt_${slot}_${i + 1}`;
                const explicit = sanitizePlanPatch(oo.patch);
                let patch: Partial<PipelineStoryBrief> = explicit;
                if (Object.keys(patch).length === 0) {
                    if (slot === "idea") patch = { idea: label };
                    else if (slot === "genre") patch = { genre: label };
                    else if (slot === "lead") {
                        const roleWord = label.match(/(女侦探|男侦探|侦探|女记者|记者|医生|警察|律师|学生|程序员|设计师|剑客|将军|公主|少爷|千金|总裁|实习生|外卖员|调查者|复仇者|小人物|调查者|主角)/);
                        patch = roleWord ? { leadRole: roleWord[1] } : { leadRole: label };
                    } else if (slot === "setting") patch = { setting: label };
                    else if (slot === "hook") patch = { hook: label };
                }
                options.push({ id, label, hint: clampText(oo.hint, 120), patch });
            }
            if (options.length < 2) continue;
            result.push({ id: clampText(q.id, 40) ?? `q_${slot}`, slot, prompt, allowFreeText: true, options });
        }
        return result;
    }

    private async llmDraftPlan(brief: PipelineStoryBrief, project?: StudioProjectRecord | null): Promise<PipelinePlanOverride | null> {
        const system = [
            "你是短剧编剧。根据故事简报写出一集 30-60 秒竖屏短剧的剧本与分镜草案，只输出 JSON（不要 markdown）：",
            '{"title":"...","logline":"...","synopsis":"...","beats":[{"scene":1,"heading":"...","action":"...","dialogue":"..."}],"characters":[{"name":"...","role":"..."}],"scenes":[{"name":"...","lighting":"...","visualPrompt":"..."}],"props":[{"name":"...","visualPrompt":"..."}],"shots":[{"scene":1,"title":"...","camera":"...","dialogue":"...","prompt":"...","durationSec":5}]}',
            "要求：beats 2-4 条；characters 1-3 个，名字用简报里的不要改名；scenes 1-3 个，第一个必须是简报里的主场景；shots 4-6 条，prompt 为中文画面描述，主角用 @Image1、第二位角色用 @Image2 引用；dialogue 用「角色名：台词」；不要输出任何解释文字。",
        ].join("\n");
        const raw = await this.chatClient.complete({
            system,
            user: `故事简报：${JSON.stringify(brief)}${project ? `\n项目名：${project.title}` : ""}`,
            temperature: 0.6,
            timeoutMs: Number(process.env.STUDIO_ASSISTANT_DRAFT_TIMEOUT_MS ?? 18000),
        });
        if (!raw) return null;
        const obj = parseJsonObject(raw);
        if (!obj) return null;
        return this.normalizePlanOverride(obj);
    }

    private normalizePlanOverride(obj: Record<string, unknown>): PipelinePlanOverride | null {
        const pickStr = (v: unknown, max: number): string | undefined => clampText(v, max);
        const plan: PipelinePlanOverride = {};
        const title = pickStr(obj.title, 120);
        if (title) plan.title = title;
        const logline = pickStr(obj.logline, 500);
        if (logline) plan.logline = logline;
        const synopsis = pickStr(obj.synopsis, 1500);
        if (synopsis) plan.synopsis = synopsis;
        if (Array.isArray(obj.beats)) {
            const beats: NonNullable<PipelinePlanOverride["beats"]> = [];
            obj.beats.slice(0, 6).forEach((b, idx) => {
                if (!b || typeof b !== "object") return;
                const bo = b as Record<string, unknown>;
                const heading = pickStr(bo.heading, 160);
                const action = pickStr(bo.action, 800);
                if (!heading || !action) return;
                beats.push({
                    scene: typeof bo.scene === "number" && bo.scene >= 1 ? Math.min(20, Math.round(bo.scene)) : idx < 2 ? 1 : 2,
                    heading,
                    action,
                    dialogue: pickStr(bo.dialogue, 300) ?? "",
                });
            });
            if (beats.length >= 2) plan.beats = beats;
        }
        if (Array.isArray(obj.characters)) {
            const chars: NonNullable<PipelinePlanOverride["characters"]> = [];
            for (const c of obj.characters.slice(0, 4)) {
                if (!c || typeof c !== "object") continue;
                const co = c as Record<string, unknown>;
                const name = pickStr(co.name, 40);
                if (!name) continue;
                chars.push({ name, role: pickStr(co.role, 60) ?? "主要角色" });
            }
            if (chars.length > 0) plan.characters = chars;
        }
        if (Array.isArray(obj.scenes)) {
            const scenes: NonNullable<PipelinePlanOverride["scenes"]> = [];
            for (const s of obj.scenes.slice(0, 4)) {
                if (!s || typeof s !== "object") continue;
                const so = s as Record<string, unknown>;
                const name = pickStr(so.name, 80);
                if (!name) continue;
                scenes.push({
                    name,
                    lighting: pickStr(so.lighting, 120) ?? "电影冷暖对比光",
                    visualPrompt: pickStr(so.visualPrompt, 800),
                });
            }
            if (scenes.length > 0) plan.scenes = scenes;
        }
        if (Array.isArray(obj.props)) {
            const props: NonNullable<PipelinePlanOverride["props"]> = [];
            for (const p of obj.props.slice(0, 3)) {
                if (!p || typeof p !== "object") continue;
                const po = p as Record<string, unknown>;
                const name = pickStr(po.name, 80);
                if (!name) continue;
                props.push({ name, visualPrompt: pickStr(po.visualPrompt, 800) });
            }
            if (props.length > 0) plan.props = props;
        }
        if (Array.isArray(obj.shots)) {
            const shots: NonNullable<PipelinePlanOverride["shots"]> = [];
            for (const s of obj.shots.slice(0, 8)) {
                if (!s || typeof s !== "object") continue;
                const so = s as Record<string, unknown>;
                const title = pickStr(so.title, 120);
                const prompt = pickStr(so.prompt, 1000);
                if (!title && !prompt) continue;
                shots.push({
                    scene: typeof so.scene === "number" && so.scene >= 1 ? Math.min(20, Math.round(so.scene)) : undefined,
                    title: title ?? `镜 ${shots.length + 1}`,
                    camera: pickStr(so.camera, 80),
                    dialogue: pickStr(so.dialogue, 300) ?? "",
                    prompt: prompt ?? title ?? "",
                    durationSec: typeof so.durationSec === "number" && so.durationSec >= 1 ? Math.min(30, so.durationSec) : 5,
                });
            }
            if (shots.length >= 2) plan.shots = shots;
        }
        return Object.keys(plan).length > 0 ? plan : null;
    }

    // ─── 阶段推进：已有流水线时只跟着当前阶段和闸门走，不乱聊、不自动花钱 ─────
    private handleStageProgress(
        project: StudioProjectRecord,
        pipeline: AgentPipelineRecord,
        text: string,
        session: AssistantSession,
        rawKey: string,
    ): AssistantChatResult {
        const shots = this.storyboard.listShots(project.id).filter((s) => s.episode === pipeline.episodeNumber);
        const stage = this.stageOf(pipeline, shots);
        const card = this.buildStageCard(project, pipeline, shots);
        const title = pipeline.script?.title || project.title;
        const stageRelated =
            /阶段|步骤|下一步|接下来|现在|进度|到哪|怎么|如何|确认|剧本|角色|定妆|分镜|图片|图|视频|成片|导出|混音|修改|改|重写|撤回|额度|闸门|继续|开始|完成|卡住/.test(
                text,
            );
        const wantsRevision = /(?:修改|改一下|改剧本|重写|调整)/.test(text);
        const base = `当前《${title}》在第 ${stage} 步「${STAGE_LABELS[stage]}」：${card?.description ?? "全流程已完成，可以导出成片或直接说「做下一集」开启新一集。"}`;
        let reply: string;
        if (text && isOffTopicTopic(text) && !/(?:剧本|分镜|角色|成片|额度|阶段)/.test(text)) {
            reply = `我是工作台流程助手，只负责《${title}》的 5 阶段推进，不聊其他话题。${base}`;
        } else if (!text || stageRelated) {
            reply = base;
            if (wantsRevision && stage > 1) {
                reply += " 剧本已经定版；如需改剧本，请先在中间栏阶段 1 撤回确认，或直接说「做下一集」。";
            } else if (card && card.action.type !== "approve_gate") {
                reply += " 涉及出图/出视频的操作仍需你点击下方确认卡片后才会执行。";
            }
        } else if (isSmallTalk(text)) {
            reply = `我们先把《${title}》推进下去：${base}`;
        } else {
            reply = `我是工作台流程助手，只负责《${title}》的 5 阶段推进，不闲聊。${base}`;
        }
        this.pushHistory(session, text, reply);
        this.saveSession(session, rawKey);
        return {
            kind: card ? "stage_card" : "reply",
            reply,
            modeLabel: "流程推进",
            resumedStage: stage,
            resumedStageLabel: STAGE_LABELS[stage],
            project,
            pipeline,
            shots,
            confirmationCard: card ?? undefined,
            brief: this.briefView(session.brief.idea ? session.brief : this.hydrateBriefFromPipeline(pipeline)),
            engine: "rule",
        };
    }

    // ─── 剧本草案阶段：按用户要求改稿（免费），或把用户拉回闸门 1 确认卡片 ────
    private async handleDraftStage(
        project: StudioProjectRecord,
        pipeline: AgentPipelineRecord,
        text: string,
        option: { questionId: string; optionId: string } | undefined,
        session: AssistantSession,
        rawKey: string,
        aspectRatio: "9:16" | "16:9" | "1:1",
    ): Promise<AssistantChatResult> {
        if (!session.brief.idea) {
            session.brief = { ...this.hydrateBriefFromPipeline(pipeline), ...session.brief };
        }
        const brief = session.brief;
        const previousLeadName = brief.leadName;
        const before = JSON.stringify(brief);
        let engine: "llm" | "rule" = "rule";
        let replyFromLlm = "";
        let selectedLabel = "";
        if (option) {
            const picked = this.applyOption(brief, session.pending, option);
            selectedLabel = picked?.label ?? "";
        } else if (text) {
            const rule = this.rulePlan(text, brief, null);
            const llmOut = await this.llmPlan({ text, brief, pending: null, mode: "draft", project, pipeline });
            mergeBriefPatch(brief, rule.patch);
            if (llmOut) {
                engine = "llm";
                mergeBriefPatch(brief, llmOut.patch);
                replyFromLlm = llmOut.reply || "";
            }
        }
        if (brief.leadName && previousLeadName && brief.leadName !== previousLeadName && brief.idea) {
            brief.idea = brief.idea.split(previousLeadName).join(brief.leadName);
        }
        const changed = JSON.stringify(brief) !== before;
        const shotsNow = this.storyboard.listShots(project.id).filter((s) => s.episode === pipeline.episodeNumber);
        if (changed && brief.idea && brief.idea.trim().length >= 2) {
            const plan = await this.llmDraftPlan(brief, project);
            let revised: { pipeline: AgentPipelineRecord; shots: StoryboardShotRecord[] };
            try {
                revised = await this.orchestrator.revisePipelineDraft(pipeline.id, {
                    idea: brief.idea,
                    title: brief.title || pipeline.script?.title,
                    brief,
                    ...(plan ? { plan } : {}),
                    shotCount: brief.shotCount ?? Math.max(2, Math.min(8, shotsNow.length || 4)),
                });
            } catch (error) {
                if (error instanceof GateBlockedError) {
                    const card = this.buildStageCard(project, pipeline, shotsNow);
                    const reply = error.message;
                    this.pushHistory(session, selectedLabel || text, reply);
                    this.saveSession(session, rawKey);
                    return {
                        kind: card ? "stage_card" : "reply",
                        reply,
                        modeLabel: "流程推进",
                        resumedStage: 1,
                        resumedStageLabel: STAGE_LABELS[1],
                        project,
                        pipeline,
                        shots: shotsNow,
                        confirmationCard: card ?? undefined,
                        engine,
                    };
                }
                throw error;
            }
            const freshProject = this.storyboard.getProject(project.id)!;
            const title = revised.pipeline.script?.title ?? freshProject.title;
            const charNames = (revised.pipeline.assetPlan?.characters ?? []).map((c) => c.name).join("、");
            const summary = `已按你的要求更新《${title}》的剧本草案（角色：${charNames || "主角"} · ${revised.shots.length} 镜）。确认前仍然不会消耗任何出图/视频额度。`;
            session.projectId = freshProject.id;
            session.pipelineId = revised.pipeline.id;
            session.brief = brief;
            session.pending = null;
            this.pushHistory(session, selectedLabel || text, summary);
            this.saveSession(session, rawKey);
            return this.scriptDraftResult(freshProject, revised.pipeline, revised.shots, summary, engine);
        }

        const card = this.buildStageCard(project, pipeline, shotsNow);
        const title = pipeline.script?.title || project.title;
        let reply: string;
        if (text && isConfirmWord(text)) {
            reply = `《${title}》的剧本草案已就绪。请点击下方卡片里的确认按钮完成第 1 步；确认前不会消耗任何生图/视频额度。`;
        } else if (text && /(?:主角|角色|剧情|讲什么|讲的是|几镜|几个镜头|分镜|剧本|大纲)/.test(text)) {
            reply = `${this.describeScript(pipeline, shotsNow)} 如需修改，直接说「把主角改成…」或「场景换到…」，我会先改草案再请你确认。`;
        } else if (text) {
            reply = `我们先专注《${title}》的第 1 步「剧本」：${replyFromLlm || "草案已准备好，确认后才进入角色定妆。"} 如需修改，直接告诉我要改哪里（例如「主角改成女记者苏晚」）。`;
        } else {
            reply = `《${title}》的剧本草案已就绪，请点击下方卡片确认剧本，或直接告诉我要修改哪里。`;
        }
        this.pushHistory(session, selectedLabel || text, reply);
        this.saveSession(session, rawKey);
        return {
            kind: "stage_card",
            reply,
            modeLabel: "流程推进",
            resumedStage: 1,
            resumedStageLabel: STAGE_LABELS[1],
            project,
            pipeline,
            shots: shotsNow,
            confirmationCard: card ?? undefined,
            brief: this.briefView(brief),
            engine,
        };
    }

    private describeScript(pipeline: AgentPipelineRecord, shots: StoryboardShotRecord[]): string {
        const script = pipeline.script;
        const chars = (pipeline.assetPlan?.characters ?? []).map((c) => `${c.name}（${c.role}）`).join("、");
        if (!script) return `当前共 ${shots.length} 条分镜。`;
        return `《${script.title}》：${script.synopsis} 角色：${chars || "主角"}；共 ${shots.length} 镜。`;
    }

    private scriptDraftResult(
        project: StudioProjectRecord,
        pipeline: AgentPipelineRecord,
        shots: StoryboardShotRecord[],
        summary: string,
        engine: "llm" | "rule",
    ): AssistantChatResult {
        const title = pipeline.script?.title ?? project.title;
        const charNames = (pipeline.assetPlan?.characters ?? []).map((c) => c.name).join("、");
        return {
            kind: "script_draft",
            reply: summary,
            modeLabel: "边问边做",
            resumedStage: 1,
            resumedStageLabel: STAGE_LABELS[1],
            project,
            pipeline,
            shots,
            brief: this.briefView({
                idea: pipeline.idea,
                title: pipeline.script?.title,
                genre: undefined,
                leadName: pipeline.assetPlan?.characters?.[0]?.name,
                leadRole: pipeline.assetPlan?.characters?.[0]?.role,
                setting: pipeline.assetPlan?.scenes?.[0]?.name,
            }),
            confirmationCard: {
                title: `剧本草案已就绪 · 《${title}》`,
                description: pipeline.script?.synopsis ?? pipeline.idea,
                highlights: [
                    "识别模式：边问边做",
                    `已提取角色：${charNames || "主角"}`,
                    `草案分镜：${shots.length} 镜（可先在中间栏修改）`,
                    "闸门 1 保护中：确认前不消耗任何出图/视频额度",
                ],
                thumbnails: [],
                action: {
                    type: "approve_gate",
                    gate: "scriptApproved",
                    label: "确认剧本并生成角色定妆",
                },
            },
            engine,
        };
    }

    private stageOf(pipeline: AgentPipelineRecord, shots: StoryboardShotRecord[]): 1 | 2 | 3 | 4 | 5 {
        if (!pipeline.gates.scriptApproved) return 1;
        if (!pipeline.gates.castingLocked) return 2;
        const hasImages = shots.some((s) => Boolean(s.imageAssetId));
        if (!hasImages) return 3;
        const hasVideos = shots.some((s) => Boolean(s.videoAssetId));
        if (!hasVideos) return 4;
        return 5;
    }

    private hasCompletedExport(projectId: string): boolean {
        const row = this.storage.studioDb.db
            .prepare("SELECT 1 AS ok FROM video_export_jobs WHERE project_id = ? AND status = 'completed' LIMIT 1")
            .get(projectId) as { ok?: number } | undefined;
        return Boolean(row?.ok);
    }

    private collectThumbs(ids: string[]): IntakeConfirmationCard["thumbnails"] {
        const result: IntakeConfirmationCard["thumbnails"] = [];
        for (const id of ids) {
            if (result.length >= 4) break;
            const asset = this.assets.getAsset(id);
            if (!asset) continue;
            result.push({ assetId: asset.id, name: asset.name, url: asset.url, category: asset.category, mimeType: asset.mimeType });
        }
        return result;
    }

    /** 与前端 buildNextCardFromWorkspace 同口径的当前阶段确认卡：只给下一步人工确认，不直接执行 */
    private buildStageCard(
        project: StudioProjectRecord,
        pipeline: AgentPipelineRecord,
        shots: StoryboardShotRecord[],
    ): IntakeConfirmationCard | null {
        if (!pipeline.gates.scriptApproved) {
            return {
                title: `第 1 步确认 · 剧本《${pipeline.script?.title || project.title}》`,
                description: "剧本与分场大纲已就绪。确认后进入角色与场景定妆阶段（确认本身不消耗批量出图额度）。",
                highlights: [
                    `角色规划：${(pipeline.assetPlan?.characters ?? []).map((c) => c.name).join("、") || "待生成"}`,
                    `当前分镜数：${shots.length} 镜`,
                    "闸门 1 保护中：确认前不生成任何图片/视频",
                ],
                thumbnails: [],
                action: { type: "approve_gate", gate: "scriptApproved", label: "确认剧本并继续" },
            };
        }
        const castIds = [
            ...(pipeline.assetPlan?.characters ?? []).map((c) => c.assetId).filter((x): x is string => Boolean(x)),
            ...(pipeline.assetPlan?.scenes ?? []).map((s) => s.assetId).filter((x): x is string => Boolean(x)),
        ];
        if (castIds.length === 0) {
            return {
                title: "第 2 步 · 生成角色与场景定妆图",
                description: "剧本已确认。点击下方按钮为角色与场景生成定妆参考图（会消耗图片额度，需你确认后才会执行）。",
                highlights: [
                    `待定妆角色：${pipeline.assetPlan?.characters.length ?? 0} 个`,
                    `待定妆场景：${pipeline.assetPlan?.scenes.length ?? 0} 个`,
                    "请先在中间栏补全并确认角色设定卡，再生成定妆",
                ],
                thumbnails: [],
                action: { type: "generate_casting", label: "生成定妆参考图" },
            };
        }
        if (!pipeline.gates.castingLocked) {
            return {
                title: "第 2 步确认 · 锁定角色定妆版",
                description: "定妆参考图已入库。确认锁版后将作为后续所有分镜的锚点资产。",
                highlights: [`已生成定妆资产：${castIds.length} 份`, "闸门 2 保护中：确认前不进入批量出图"],
                thumbnails: this.collectThumbs(castIds),
                action: { type: "approve_gate", gate: "castingLocked", label: "锁定定妆并继续" },
            };
        }
        const hasImages = shots.some((s) => Boolean(s.imageAssetId));
        if (!hasImages) {
            if (!pipeline.gates.storyboardApproved) {
                return {
                    title: `第 3 步确认 · 审核 ${shots.length} 组分镜并出图`,
                    description: "请在中栏检查分镜提示词与台词；确认后即可批量生成分镜关键帧（需人工确认才触发额度消耗）。",
                    highlights: [`待出图分镜：${shots.length} 镜`, `画幅比例：${project.aspectRatio}`],
                    thumbnails: this.collectThumbs(castIds),
                    action: {
                        type: "approve_gate",
                        gate: "storyboardApproved",
                        label: "确认分镜表",
                        secondaryType: "run_images",
                        secondaryLabel: "直接批量生成分镜图",
                    },
                };
            }
            return {
                title: `第 3 步 · 批量生成 ${shots.length} 张分镜图`,
                description: "分镜表已确认。点击确认开始批量生成分镜关键帧，完成后自动同步至无限画布与右侧资产抽屉。",
                highlights: [`待生成：${shots.filter((s) => !s.imageAssetId).length} 张`, "闸门 3 保护中：确认前不消耗出图额度"],
                thumbnails: this.collectThumbs(castIds),
                action: { type: "run_images", label: "确认并批量生成分镜图" },
            };
        }
        const hasVideos = shots.some((s) => Boolean(s.videoAssetId));
        if (!hasVideos) {
            const imgIds = shots.map((s) => s.imageAssetId).filter((x): x is string => Boolean(x));
            return {
                title: `第 4 步 · 为 ${shots.length} 个分镜生成动态视频`,
                description: "分镜关键帧已就绪。确认后将按当前模型配置批量图生视频（支持随时单镜重试）。",
                highlights: [
                    `已就绪分镜图：${imgIds.length}/${shots.length}`,
                    `待生成视频：${shots.filter((s) => !s.videoAssetId).length} 镜`,
                    "闸门 4 保护中：确认前不消耗视频额度",
                ],
                thumbnails: this.collectThumbs(imgIds),
                action: {
                    type: "run_videos",
                    label: "确认并批量生成分镜视频",
                    secondaryType: "assemble_video",
                    secondaryLabel: "直接用分镜图合片",
                },
            };
        }
        if (!this.hasCompletedExport(project.id)) {
            const vidIds = shots.map((s) => s.videoAssetId || s.imageAssetId).filter((x): x is string => Boolean(x));
            return {
                title: "第 5 步 · FFmpeg 混音与成片导出",
                description: "所有分镜视频已就绪，点击下方按钮立即使用本地 FFmpeg 合成带淡入淡出与字幕的最终成片。",
                highlights: [`可用分镜视频：${shots.filter((s) => Boolean(s.videoAssetId)).length}/${shots.length}`],
                thumbnails: this.collectThumbs(vidIds),
                action: { type: "assemble_video", label: "立即混音并导出成片" },
            };
        }
        return null;
    }
}
