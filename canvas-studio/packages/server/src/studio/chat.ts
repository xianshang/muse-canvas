import { buildModelApiUrl } from "@infinite-canvas/model-runtime/script";
import type { ModelChannel, ModelGroup } from "@infinite-canvas/shared/channels";
import type { FsStorage } from "../storage/fs-storage.js";

/** 左栏「AI 对话」解析出的真实渠道目标：不再由前端写死 groupId / model。 */
export interface StudioChatTarget {
    channel: ModelChannel;
    group: ModelGroup;
    model: string;
}

export interface StudioChatReply {
    text: string;
    model: string;
    channelName: string;
    groupName: string;
}

export class StudioChatError extends Error {
    constructor(
        public readonly code: string,
        message: string,
        public readonly httpStatus = 400,
    ) {
        super(message);
        this.name = "StudioChatError";
    }
}

const PREFERRED_TEXT_MODEL = "muse-spark";

/** 真实网关渠道：muse2api / 18610 网关（或名称带网关字样）。 */
function isGatewayChannel(channel: ModelChannel): boolean {
    const url = (channel.baseUrl ?? "").toLowerCase();
    const name = (channel.name ?? "").toLowerCase();
    return (
        url.includes("18610") ||
        url.includes("muse2api") ||
        name.includes("muse2api") ||
        name.includes("网关") ||
        name.includes("gateway")
    );
}

/**
 * 从已配置渠道里挑选可用的文本分组与模型：
 * 1) 只考虑带 text 能力模型、且 baseUrl 非空的分组；
 * 2) 优先模型名 muse-spark（其次名字带 spark 的文本模型）；
 * 3) 优先真实网关渠道（muse2api / 18610）；
 * 4) 优先已保存密钥的分组，其次名字像默认网关分组的分组。
 */
export function selectStudioChatTarget(channels: ModelChannel[]): StudioChatTarget | null {
    let best: { target: StudioChatTarget; score: number } | null = null;
    for (const channel of channels ?? []) {
        const baseUrl = (channel?.baseUrl ?? "").trim();
        if (!baseUrl) continue;
        const gateway = isGatewayChannel(channel);
        for (const group of channel.groups ?? []) {
            const textModels = (group?.models ?? []).filter((m) => Boolean(m?.name) && m.capability === "text");
            if (textModels.length === 0) continue;
            const exact = textModels.find((m) => m.name.toLowerCase() === PREFERRED_TEXT_MODEL);
            const spark = textModels.find((m) => /spark/i.test(m.name));
            const model = exact ?? spark ?? textModels[0];
            let score = 0;
            if (model.name.toLowerCase() === PREFERRED_TEXT_MODEL) score += 100;
            else if (/spark/i.test(model.name)) score += 40;
            if (gateway) score += 50;
            if (group.apiKey) score += 20;
            if (/default|默认|gateway|(?:^|[-_\s])g(?:$|[-_\s])/i.test(`${group.name ?? ""} ${group.id ?? ""}`)) score += 5;
            if (!best || score > best.score) best = { target: { channel, group, model: model.name }, score };
        }
    }
    return best?.target ?? null;
}

/** 非流式调用 OpenAI 兼容 /chat/completions，失败时抛出带中文原因的错误。 */
export async function requestChatCompletion(opts: {
    baseUrl: string;
    apiKey: string;
    model: string;
    messages: Array<{ role: string; content: string }>;
    temperature?: number;
    timeoutMs?: number;
}): Promise<string> {
    const timeoutMs = opts.timeoutMs ?? Number(process.env.STUDIO_CHAT_TIMEOUT_MS ?? 60000);
    const baseUrl = opts.baseUrl.trim();
    const url = buildModelApiUrl(baseUrl, "/chat/completions");
    let response: Response;
    try {
        response = await fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
            },
            body: JSON.stringify({
                model: opts.model,
                messages: opts.messages,
                temperature: opts.temperature ?? 0.7,
                stream: false,
            }),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        const reason =
            error instanceof Error
                ? error.name === "TimeoutError"
                    ? `请求超时（${Math.round(timeoutMs / 1000)} 秒）`
                    : error.message
                : String(error);
        throw new StudioChatError(
            "CHAT_UPSTREAM_UNREACHABLE",
            `连不上模型服务（${url}）：${reason}。请确认本机网关（18610）已启动，且渠道地址配置正确。`,
            502,
        );
    }
    const rawText = await response.text();
    if (!response.ok) {
        let detail = rawText.trim().slice(0, 300);
        try {
            const parsed = JSON.parse(rawText) as {
                error?: { message?: string } | string;
                message?: string;
                detail?: string;
            };
            const err = parsed.error;
            detail = (typeof err === "string" ? err : err?.message) || parsed.message || parsed.detail || detail;
        } catch {
            /* 非 JSON 错误体，保留原文片段 */
        }
        throw new StudioChatError(
            "CHAT_UPSTREAM_ERROR",
            `模型服务返回错误（HTTP ${response.status}）${detail ? `：${detail}` : ""}`,
            502,
        );
    }
    let json: { choices?: Array<{ message?: { content?: string | null } }> };
    try {
        json = JSON.parse(rawText) as typeof json;
    } catch {
        throw new StudioChatError("CHAT_UPSTREAM_ERROR", "模型服务返回的不是有效 JSON。", 502);
    }
    const text = json.choices?.[0]?.message?.content?.trim() ?? "";
    if (!text) {
        throw new StudioChatError("CHAT_EMPTY_RESPONSE", "模型返回了空内容，请稍后再试或换一个文本模型。", 502);
    }
    return text;
}

/** 左栏「AI 对话」：读取已保存的渠道配置，解析出真实分组/模型并调用。 */
export async function completeStudioChat(
    storage: FsStorage,
    input: { text: string; timeoutMs?: number },
): Promise<StudioChatReply> {
    const record = await storage.read<ModelChannel[]>("privateChannels", "channels");
    const channels = Array.isArray(record?.value) ? record.value : [];
    const target = selectStudioChatTarget(channels);
    if (!target) {
        throw new StudioChatError(
            "CHAT_CHANNEL_MISSING",
            "还没有可用的文本模型渠道：请到「渠道」页面添加网关渠道（例如 http://127.0.0.1:18610/v1），并在分组里添加能力为 text 的模型（例如 muse-spark）。",
            400,
        );
    }
    const text = await requestChatCompletion({
        baseUrl: target.channel.baseUrl,
        apiKey: target.group.apiKey ?? "",
        model: target.model,
        messages: [{ role: "user", content: input.text }],
        timeoutMs: input.timeoutMs,
    });
    return {
        text,
        model: target.model,
        channelName: target.channel.name ?? "",
        groupName: target.group.name ?? "",
    };
}
