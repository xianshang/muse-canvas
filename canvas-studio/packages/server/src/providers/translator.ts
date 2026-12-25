import {
    ProviderError,
    type DegradationNotice,
    type ImageGenerationRequest,
    type ProviderCapabilities,
    type ProviderErrorCategory,
    type ReferenceImageInput,
    type VideoGenerationRequest,
} from "./types.js";

const ASPECT_TO_SIZE: Record<string, string> = {
    "9:16": "720x1280",
    "16:9": "1280x720",
    "1:1": "1024x1024",
    "3:4": "768x1024",
    "4:3": "1024x768",
};

/**
 * 为参考图按连线顺序生成 @Image1 / [图1] 双写标注，确保不同 OpenAI/Muse 兼容分支都能正确识别角色与场景引用。
 */
export function buildTaggedPrompt(
    basePrompt: string,
    references: ReferenceImageInput[] | undefined,
    tagFormat: ProviderCapabilities["imageTagFormat"],
): { prompt: string; tags: string[] } {
    if (!references || references.length === 0) {
        return { prompt: basePrompt.trim(), tags: [] };
    }
    const tags: string[] = [];
    const annotations: string[] = [];
    references.forEach((ref, idx) => {
        const num = idx + 1;
        const primary = `@Image${num}`;
        const zh = `[图${num}]`;
        tags.push(primary);
        const label = ref.label ? `(${ref.label})` : "";
        if (tagFormat === "both") {
            annotations.push(`${primary}/${zh}${label}`);
        } else if (tagFormat === "[图1]") {
            annotations.push(`${zh}${label}`);
        } else {
            annotations.push(`${primary}${label}`);
        }
    });

    const alreadyHasTag = /@Image\d+|\[图\d+\]/.test(basePrompt);
    const prefix = alreadyHasTag ? "" : `参考素材绑定：${annotations.join("，")}。`;
    return {
        prompt: `${prefix}${basePrompt.trim()}`,
        tags,
    };
}

export function translateImageRequest(
    req: ImageGenerationRequest,
    caps: ProviderCapabilities,
): {
    effectivePrompt: string;
    n: number;
    size: string;
    seed?: number;
    references: ReferenceImageInput[];
    degradations: DegradationNotice[];
} {
    const degradations: DegradationNotice[] = [];
    const requestedN = req.n ?? 1;
    let appliedN = requestedN;
    if (requestedN > 1 && !caps.multipleN) {
        appliedN = 1;
        degradations.push({
            param: "n",
            requested: requestedN,
            applied: 1,
            reason: "当前 Provider 不支持单次生成多张 (n>1)，已自动降级为 n=1（可在任务队列分条提交）。",
        });
    }

    const desiredSize = req.size ?? (req.aspectRatio ? ASPECT_TO_SIZE[req.aspectRatio] : undefined) ?? "1024x1024";
    let appliedSize = desiredSize;
    let promptSuffix = "";
    if ((req.size || req.aspectRatio) && !caps.nativeSize) {
        appliedSize = "1024x1024";
        promptSuffix += ` [画幅要求: ${req.aspectRatio ?? desiredSize}]`;
        degradations.push({
            param: "size",
            requested: req.aspectRatio ?? desiredSize,
            applied: "prompt_hint",
            reason: "当前 Provider 不支持原生 size/画幅参数，已转为提示词约束并明确降级提示。",
        });
    }

    let appliedSeed: number | undefined = req.seed;
    if (req.seed !== undefined && !caps.nativeSeed) {
        appliedSeed = undefined;
        degradations.push({
            param: "seed",
            requested: req.seed,
            applied: null,
            reason: "当前 Provider 不支持原生 seed 随机种子固定，已忽略 seed（不假装生效）。",
        });
    }

    let appliedRefs = req.references ?? [];
    if (appliedRefs.length > 1 && !caps.multiReferenceImage) {
        degradations.push({
            param: "image[]",
            requested: appliedRefs.length,
            applied: 1,
            reason: "当前 Provider 不支持多参考图数组 image[]，已自动保留第 1 张锁定参考图。",
        });
        appliedRefs = appliedRefs.slice(0, 1);
    }

    const { prompt } = buildTaggedPrompt(`${req.prompt}${promptSuffix}`, appliedRefs, caps.imageTagFormat);
    return {
        effectivePrompt: prompt,
        n: appliedN,
        size: appliedSize,
        seed: appliedSeed,
        references: appliedRefs,
        degradations,
    };
}

export function translateVideoRequest(
    req: VideoGenerationRequest,
    caps: ProviderCapabilities,
): {
    effectivePrompt: string;
    seconds?: number;
    size?: string;
    seed?: number;
    useMultipart: boolean;
    firstFrame?: ReferenceImageInput;
    lastFrame?: ReferenceImageInput;
    references: ReferenceImageInput[];
    videoMode?: "extend" | "edit";
    muse2apiSchema: boolean;
    degradations: DegradationNotice[];
} {
    const degradations: DegradationNotice[] = [];
    let promptSuffix = "";

    /**
     * muse2api 兼容协议（/v1/videos 仅接受 image / images / videos / video_mode）：
     * - first_frame  -> image（或 images 首张）
     * - last_frame   -> 追加为 images 最后一张参考图，并在提示词中明确说明最后一张是目标尾帧
     * 上游原生支持 last_frame（nativeLastFrame !== false 且未启用 muse2apiCompat）时原样透传。
     */
    const muse2apiSchema = usesMuse2ApiVideoSchema(caps);

    let appliedSeconds = req.seconds ?? 5;
    if (req.seconds !== undefined && !caps.nativeSeconds) {
        promptSuffix += ` [目标时长约 ${req.seconds} 秒]`;
        degradations.push({
            param: "seconds",
            requested: req.seconds,
            applied: null,
            reason: "当前 Provider 不支持原生 seconds 时长控制，已改由默认时长输出并在提示词标注。",
        });
        appliedSeconds = undefined as unknown as number;
    }

    const desiredSize = req.size ?? (req.aspectRatio ? ASPECT_TO_SIZE[req.aspectRatio] : undefined) ?? "720x1280";
    let appliedSize: string | undefined = desiredSize;
    if ((req.size || req.aspectRatio) && !caps.nativeSize) {
        appliedSize = undefined;
        promptSuffix += ` [目标画幅 ${req.aspectRatio ?? desiredSize}]`;
        degradations.push({
            param: "size",
            requested: req.aspectRatio ?? desiredSize,
            applied: "prompt_hint",
            reason: "当前 Provider 不支持原生 size/画幅控制，已降级为提示词提示。",
        });
    }

    let appliedSeed = req.seed;
    if (req.seed !== undefined && !caps.nativeSeed) {
        appliedSeed = undefined;
        degradations.push({
            param: "seed",
            requested: req.seed,
            applied: null,
            reason: "当前 Provider 不支持原生 seed 参数，已明确跳过。",
        });
    }

    let firstFrame = req.firstFrame;
    let lastFrame = req.lastFrame;
    let appliedRefs = [...(req.references ?? [])];
    let appliedVideoMode = req.videoMode;
    let lastFrameAppendedIndex: number | null = null;

    if (muse2apiSchema) {
        if (appliedVideoMode && appliedVideoMode !== "extend" && appliedVideoMode !== "edit") {
            appliedVideoMode = undefined;
        }
        if (lastFrame) {
            appliedRefs = [
                ...appliedRefs,
                { ...lastFrame, label: lastFrame.label ?? "尾帧" },
            ];
            lastFrameAppendedIndex = (firstFrame ? 1 : 0) + appliedRefs.length;
            lastFrame = undefined;
            degradations.push({
                param: "last_frame",
                requested: true,
                applied: "images_last_reference + prompt_instruction",
                reason: "当前上游为 muse2api 兼容协议（不支持原生 last_frame 字段）：已将尾帧追加为 images 最后一张参考图，并在提示词中明确要求镜头最终收束到该尾帧构图（不假装原生尾帧透传）。",
            });
        }
        if (appliedRefs.length > 1 && !caps.multiReferenceImage) {
            // 保留尾帧（若已追加），否则保留第 1 张参考图
            const requestedRefCount = appliedRefs.length;
            const kept = lastFrameAppendedIndex !== null ? appliedRefs[appliedRefs.length - 1] : appliedRefs[0];
            appliedRefs = [kept];
            degradations.push({
                param: "image[]",
                requested: requestedRefCount,
                applied: 1,
                reason: "当前 Provider 不支持多参考图，已仅保留" + (lastFrameAppendedIndex !== null ? "尾帧参考图" : "第 1 张参考图") + "。",
            });
        }
    } else if ((firstFrame || lastFrame) && !caps.firstLastFrame) {
        degradations.push({
            param: "first_frame/last_frame",
            requested: { firstFrame: Boolean(firstFrame), lastFrame: Boolean(lastFrame) },
            applied: "reference_fallback",
            reason: "当前 Provider 不支持原生首尾帧字段，已将首帧降级合并至参考图列表。",
        });
        const merged = [...(firstFrame ? [firstFrame] : []), ...(req.references ?? [])];
        firstFrame = undefined;
        lastFrame = undefined;
        appliedRefs = merged;
    }

    if (!muse2apiSchema && appliedRefs.length > 1 && !caps.multiReferenceImage) {
        degradations.push({
            param: "image[]",
            requested: appliedRefs.length,
            applied: 1,
            reason: "当前 Provider 不支持多参考图，已仅传入第 1 张参考图。",
        });
        appliedRefs = appliedRefs.slice(0, 1);
    }

    if (appliedVideoMode && !muse2apiSchema) {
        degradations.push({
            param: "video_mode",
            requested: appliedVideoMode,
            applied: null,
            reason: "当前上游非 muse2api 兼容协议，未发送 video_mode 参数。",
        });
        appliedVideoMode = undefined;
    }

    const hasBinaryInputs = Boolean(firstFrame || lastFrame || appliedRefs.length > 0);
    const useMultipart = hasBinaryInputs && caps.multipartVideo;
    if (hasBinaryInputs && !caps.multipartVideo) {
        degradations.push({
            param: "multipart",
            requested: true,
            applied: "base64_json",
            reason: "当前 Provider 不支持 multipart 视频/参考素材上传，已降级为 JSON data-url 字段。",
        });
    }

    const allRefsForTagging = muse2apiSchema
        ? [
              ...(firstFrame ? [{ ...firstFrame, label: firstFrame.label ?? "首帧" }] : []),
              ...appliedRefs,
          ]
        : [
              ...(firstFrame ? [{ ...firstFrame, label: firstFrame.label ?? "首帧" }] : []),
              ...(lastFrame ? [{ ...lastFrame, label: lastFrame.label ?? "尾帧" }] : []),
              ...appliedRefs,
          ];
    let taggedPrompt = buildTaggedPrompt(`${req.prompt}${promptSuffix}`, allRefsForTagging, caps.imageTagFormat).prompt;
    if (muse2apiSchema && lastFrameAppendedIndex !== null) {
        const n = lastFrameAppendedIndex;
        const tag =
            caps.imageTagFormat === "both"
                ? `@Image${n}/[图${n}]`
                : caps.imageTagFormat === "[图1]"
                  ? `[图${n}]`
                  : `@Image${n}`;
        taggedPrompt += ` 【尾帧参考】images 中最后一张参考图（${tag}）是目标结束画面（尾帧），镜头运动与人物动作须自然收束并最终落在该尾帧构图上。`;
    }

    return {
        effectivePrompt: taggedPrompt,
        seconds: appliedSeconds,
        size: appliedSize,
        seed: appliedSeed,
        useMultipart,
        firstFrame,
        lastFrame,
        references: appliedRefs,
        videoMode: appliedVideoMode,
        muse2apiSchema,
        degradations,
    };
}

/**
 * 判断端点是否采用 muse2api 兼容视频请求结构（image / images / videos / video_mode，无 first_frame / last_frame）。
 */
export function usesMuse2ApiVideoSchema(caps: ProviderCapabilities): boolean {
    if (caps.muse2apiCompat === true) return true;
    if (caps.nativeLastFrame === false) return true;
    return false;
}

/**
 * 统一错误映射：将上游 HTTP 状态与错误文本精准归类，不笼统报错。
 */
export function mapProviderHttpError(status: number, bodyText: string): ProviderError {
    const lower = bodyText.toLowerCase();
    const snippet = bodyText.slice(0, 320);

    if (status === 401 || status === 403 || /invalid[_ -]?api[_ -]?key|unauthorized|session[_ -]?expired|cookie|login[_ -]?required|token[_ -]?expired/.test(lower)) {
        return new ProviderError("auth", "登录态或 API 凭据失效，请在 Provider 适配中心重新配置本人有效凭据。", status, snippet);
    }
    if (status === 402 || status === 429 || /insufficient[_ -]?quota|rate[_ -]?limit|quota[_ -]?exceeded|billing|credit|balance/.test(lower)) {
        return new ProviderError("quota", "当前账号额度耗尽或触发速率限制，已停止重试以避免重复计费。", status, snippet);
    }
    if (/content[_ -]?policy|safety|nsfw|moderation|rejected|prohibited|violat/.test(lower)) {
        return new ProviderError("content", "上游内容安全审核拒绝了该提示词或素材，请调整措辞后单条重试。", status, snippet);
    }
    if (status === 404 || status === 405 || status === 501 || /unknown[_ -]?field|unsupported[_ -]?endpoint|schema|protocol|unexpected token/.test(lower)) {
        return new ProviderError("protocol", "上游接口协议不匹配或端点已变更，工作台已保护本地项目数据（可切换其他兼容 Provider）。", status, snippet);
    }
    if (status >= 500) {
        return new ProviderError("network", `上游服务端异常 (HTTP ${status})，可稍后对失败条目执行单条重试。`, status, snippet);
    }
    return new ProviderError("validation", `请求参数校验失败 (HTTP ${status})：${snippet || "请检查模型与参数配置"}`, status, snippet);
}

export function classifyThrownError(error: unknown): { category: ProviderErrorCategory; message: string } {
    if (error instanceof ProviderError) {
        return { category: error.category, message: error.message };
    }
    const msg = error instanceof Error ? error.message : String(error);
    const lower = msg.toLowerCase();
    if (/abort|timeout|econnrefused|enotfound|fetch failed|network/.test(lower)) {
        return { category: "network", message: `无法连接上游 Provider（${msg}），本地项目/资产/合片仍完全可用。` };
    }
    return { category: "protocol", message: msg };
}
