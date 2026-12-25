import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CanvasDocument, CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { FsStorage } from "../storage/fs-storage.js";

export interface PromptTestRecord {
    id: string;
    testedAt: string;
    model: string;
    outcome: "pass" | "warn" | "fail";
    note: string;
    sampleAssetId?: string;
    taskId?: string;
}

export interface PromptLibraryItem {
    id: string;
    title: string;
    category: string;
    sceneName: string;
    durationLabel: string;
    tags: string[];
    promptText: string;
    requiresReference: boolean;
    models: string[];
    durationSec: number;
    aspectRatio: string;
    sourceUrl: string;
    notes: string;
    testRecords: PromptTestRecord[];
    sampleAssetId: string | null;
    externalId: string;
    originType: string;
    authorName: string;
    authorUrl: string;
    originalUrl: string;
    sourceRepo: string;
    posterUrl: string;
    videoUrl: string;
    hasPrompt: boolean;
    createdAt: string;
    updatedAt: string;
}

export const promptUpsertSchema = z.object({
    id: z.string().trim().optional(),
    title: z.string().trim().min(1).max(160),
    category: z.string().trim().min(1).max(60).default("剧情"),
    sceneName: z.string().trim().max(100).default(""),
    durationLabel: z.string().trim().max(32).default("5s"),
    tags: z.union([z.array(z.string()), z.string()]).default([]),
    promptText: z.string().trim().min(1),
    requiresReference: z.boolean().default(false),
    models: z.union([z.array(z.string()), z.string()]).default(["muse-video-2"]),
    durationSec: z.number().min(1).max(60).default(5),
    aspectRatio: z.string().trim().default("9:16"),
    sourceUrl: z.string().trim().default(""),
    notes: z.string().default(""),
    sampleAssetId: z.string().nullable().optional(),
});

export const promptTestRecordInputSchema = z.object({
    model: z.string().trim().min(1),
    outcome: z.enum(["pass", "warn", "fail"]).default("pass"),
    note: z.string().trim().default(""),
    sampleAssetId: z.string().trim().optional(),
    taskId: z.string().trim().optional(),
});

function parseTags(raw: string | string[] | undefined): string[] {
    if (!raw) return [];
    const list = Array.isArray(raw) ? raw : raw.split(/[\s,，、#]+/);
    return [...new Set(list.map((t) => t.trim()).filter(Boolean))];
}

const DEFAULT_SEED_PROMPTS: Array<z.input<typeof promptUpsertSchema>> = [
    {
        title: "悬疑短剧·雨夜霓虹暗巷回眸 6s",
        category: "悬疑短剧",
        sceneName: "雨夜霓虹暗巷回眸",
        durationLabel: "6s",
        tags: ["悬疑", "雨夜", "霓虹", "推镜", "电影感"],
        promptText: "电影级 9:16 竖屏镜头。暴雨夜的湿漉漉窄巷，远处冷蓝与洋红霓虹招牌在积水倒影中晃动。@Image1 身穿深色风衣撑透明雨伞背对镜头缓步前行，镜头从低机位稳定前推，人物突然听见身后脚步声停步半转身回眸，发丝挂着雨珠，眼神警觉，浅景深，35mm 镜头，自然电影胶片颗粒。",
        requiresReference: true,
        models: ["muse-video-2", "kling-2.0"],
        durationSec: 6,
        aspectRatio: "9:16",
        sourceUrl: "local://seed-template-01",
        notes: "适合短剧第 1 集开场悬念锚点，需绑定角色锁定定妆照 @Image1。",
    },
    {
        title: "古风仙侠·云海悬崖御剑破雾 8s",
        category: "古风仙侠",
        sceneName: "云海悬崖御剑破雾",
        durationLabel: "8s",
        tags: ["古风", "仙侠", "云海", "航拍", "衣袂飘飞"],
        promptText: "史诗级东方仙侠大片质感。清晨金色曦光刺破翻涌的万丈云海，孤峰松石边 @Image1 白衣青袖衣袂翻飞，右手轻掐剑诀，一柄寒光长剑悬浮半空震颤鸣响。镜头自人物近景迅速拉远转为大景环绕航拍，云雾随气浪向两侧翻卷散开，丝滑升格慢动作。",
        requiresReference: true,
        models: ["muse-video-2"],
        durationSec: 8,
        aspectRatio: "16:9",
        sourceUrl: "local://seed-template-02",
        notes: "高动态衣料与云海粒子测试模板，建议配合锁定角色全身定妆图。",
    },
    {
        title: "都市甜宠·咖啡馆午后逆光特写 5s",
        category: "都市情感",
        sceneName: "咖啡馆午后逆光特写",
        durationLabel: "5s",
        tags: ["都市", "逆光", "暖色调", "人物特写", "治愈"],
        promptText: "日系清新电影感，50mm 大光圈人像镜头。午后两点木质窗边的精品咖啡馆，柔和金色逆光穿过玻璃与绿植，在桌面投下斑驳光影。年轻女主端起拿铁轻吹热气，抬眼对镜头方向自然微笑，空气中隐约可见微尘浮动，画面温润克制。",
        requiresReference: false,
        models: ["muse-video-2", "muse-image-1"],
        durationSec: 5,
        aspectRatio: "9:16",
        sourceUrl: "local://seed-template-03",
        notes: "纯提示词即可出片，适合文生视频快速测试光影皮肤质感。",
    },
    {
        title: "产品广告·黑金腕表微距水滴慢镜 5s",
        category: "商业广告",
        sceneName: "黑金腕表微距水滴慢镜",
        durationLabel: "5s",
        tags: ["商业广告", "微距", "高速摄影", "黑金", "棚拍"],
        promptText: "高端商业棚拍微距镜头，1000fps 超高速升格。深邃纯黑曜石台面上放置一枚黑金机械腕表，细密冷光精准勾勒表壳拉丝金属倒角与蓝宝石表镜。一滴晶莹水珠从上方缓缓坠落撞击表圈并溅起细腻水花，镜头极慢平移扫过指针细节。",
        requiresReference: false,
        models: ["muse-video-2"],
        durationSec: 5,
        aspectRatio: "16:9",
        sourceUrl: "local://seed-template-04",
        notes: "纯提示词产品广告基准用例，检验金属高光与流体物理稳定性。",
    },
    {
        title: "科幻概念·赛博高架飞车追逐 10s",
        category: "科幻动作",
        sceneName: "赛博高架飞车追逐",
        durationLabel: "10s",
        tags: ["科幻", "赛博朋克", "追逐", "第一视角", "高燃"],
        promptText: "科幻电影动作大戏，动态低角度跟拍。高耸入云的立体未来都市多层高架，两台流线型磁悬浮警车紧追一辆银黑色改装跑车在全息广告牌之间高速穿梭。车尾蓝焰拉出长条动态光轨，雨水打在镜头边缘，节奏紧凑，镜头晃动带有真实手持追拍临场感。",
        requiresReference: false,
        models: ["muse-video-2"],
        durationSec: 10,
        aspectRatio: "16:9",
        sourceUrl: "local://seed-template-05",
        notes: "长时长高动态运镜压力测试模板。",
    },
    {
        title: "首尾帧转场·四季窗景无缝流转 6s",
        category: "视觉转场",
        sceneName: "四季窗景无缝流转",
        durationLabel: "6s",
        tags: ["首尾帧", "延时", "转场", "窗景", "美学"],
        promptText: "固定机位室内窗景延时摄影。由 @Image1 春日樱花满枝的明亮窗景出发，微风卷落花瓣化作盛夏骤雨、深秋红枫，最终无缝过渡至 @Image2 寒冬飘雪温暖壁炉光晕的同一扇木窗。窗框构图绝对稳定，色彩与光影顺滑渐变。",
        requiresReference: true,
        models: ["muse-video-2"],
        durationSec: 6,
        aspectRatio: "9:16",
        sourceUrl: "local://seed-template-06",
        notes: "专门验证 first_frame / last_frame 首尾帧双约束契约。",
    },
    {
        title: "美食纪录片·炭火和牛滋滋特写 5s",
        category: "美食纪录",
        sceneName: "炭火和牛滋滋特写",
        durationLabel: "5s",
        tags: ["美食", "特写", "炭火", "烟火气", "4K"],
        promptText: "顶级美食纪录片质感，微距暖色打光。红亮备长炭上炙烤纹理细腻的雪花和牛，油脂受热不断冒出细密油泡并滴落炭火激起一缕轻烟，主厨用金属夹缓缓翻面，焦糖美拉德色泽清晰诱人，浅景深背景虚化温暖。",
        requiresReference: false,
        models: ["muse-video-2"],
        durationSec: 5,
        aspectRatio: "9:16",
        sourceUrl: "local://seed-template-07",
        notes: "纯提示词美食垂类爆款节奏参考。",
    },
    {
        title: "国潮动画·水墨青龙破卷而出 7s",
        category: "国潮动画",
        sceneName: "水墨青龙破卷而出",
        durationLabel: "7s",
        tags: ["国潮", "水墨", "动画", "粒子", "青绿"],
        promptText: "新中式三维水墨渲染风格。一幅摊开在古案上的宣纸长卷忽然墨汁晕染翻涌，一条青绿与金箔点缀的水墨神龙自平面画卷中昂首立体腾跃而出，墨滴与金色流光四散飞溅，镜头随龙身盘旋仰拍推进，气势磅礴。",
        requiresReference: false,
        models: ["muse-video-2"],
        durationSec: 7,
        aspectRatio: "16:9",
        sourceUrl: "local://seed-template-08",
        notes: "风格化国风片头模板，适合作为合片台片头素材。",
    },
];

export class PromptLibraryService {
    constructor(private readonly storage: FsStorage) {
        this.seedIfEmpty();
    }

    private seedIfEmpty() {
        const count = (this.storage.studioDb.db.prepare("SELECT COUNT(*) AS c FROM prompt_library").get() as { c: number })?.c ?? 0;
        if (count > 0) return;
        for (const item of DEFAULT_SEED_PROMPTS) {
            this.upsertPrompt(item);
        }
    }

    private rowToItem(row: Record<string, unknown>): PromptLibraryItem {
        return {
            id: String(row.id),
            title: String(row.title),
            category: String(row.category),
            sceneName: String(row.scene_name),
            durationLabel: String(row.duration_label),
            tags: JSON.parse(String(row.tags_json || "[]")),
            promptText: String(row.prompt_text),
            requiresReference: Number(row.requires_reference ?? 0) === 1,
            models: JSON.parse(String(row.models_json || "[]")),
            durationSec: Number(row.duration_sec ?? 5),
            aspectRatio: String(row.aspect_ratio || "9:16"),
            sourceUrl: String(row.source_url || ""),
            notes: String(row.notes || ""),
            testRecords: JSON.parse(String(row.test_records_json || "[]")),
            sampleAssetId: row.sample_asset_id ? String(row.sample_asset_id) : null,
            externalId: String(row.external_id || ""),
            originType: String(row.origin_type || "muse_space"),
            authorName: String(row.author_name || ""),
            authorUrl: String(row.author_url || ""),
            originalUrl: String(row.original_url || ""),
            sourceRepo: String(row.source_repo || ""),
            posterUrl: String(row.poster_url || ""),
            videoUrl: String(row.video_url || ""),
            hasPrompt: String(row.prompt_text || "").trim().length > 0,
            createdAt: String(row.created_at),
            updatedAt: String(row.updated_at),
        };
    }

    listPrompts(filter?: {
        category?: string;
        tag?: string;
        search?: string;
        requiresReference?: "all" | "pure" | "ref";
        originType?: string;
        hasPrompt?: "all" | "yes" | "no";
    }): PromptLibraryItem[] {
        const all = (this.storage.studioDb.db
            .prepare("SELECT * FROM prompt_library ORDER BY updated_at DESC, id ASC")
            .all() as Array<Record<string, unknown>>).map((r) => this.rowToItem(r));

        return all.filter((item) => {
            if (filter?.category && filter.category !== "all" && item.category !== filter.category) return false;
            if (filter?.requiresReference === "pure" && item.requiresReference) return false;
            if (filter?.requiresReference === "ref" && !item.requiresReference) return false;
            if (filter?.originType && filter.originType !== "all" && item.originType !== filter.originType) return false;
            if (filter?.hasPrompt === "yes" && !item.hasPrompt) return false;
            if (filter?.hasPrompt === "no" && item.hasPrompt) return false;
            if (filter?.tag?.trim()) {
                const want = filter.tag.trim().toLowerCase();
                if (!item.tags.some((t) => t.toLowerCase().includes(want))) return false;
            }
            if (filter?.search?.trim()) {
                const terms = filter.search.trim().toLowerCase().split(/\s+/);
                const hay = `${item.title} ${item.category} ${item.sceneName} ${item.tags.join(" ")} ${item.promptText} ${item.notes} ${item.authorName} ${item.sourceRepo} ${item.originalUrl} ${item.externalId}`.toLowerCase();
                if (!terms.every((t) => hay.includes(t))) return false;
            }
            return true;
        });
    }

    originCounts(): Record<string, number> {
        const rows = this.storage.studioDb.db
            .prepare("SELECT origin_type AS origin, COUNT(*) AS c FROM prompt_library GROUP BY origin_type")
            .all() as Array<{ origin?: string; c?: number }>;
        const out: Record<string, number> = {};
        for (const row of rows) out[String(row.origin || "muse_space")] = Number(row.c ?? 0);
        return out;
    }

    getPrompt(id: string): PromptLibraryItem | null {
        const row = this.storage.studioDb.db.prepare("SELECT * FROM prompt_library WHERE id = ?").get(id) as Record<string, unknown> | undefined;
        return row ? this.rowToItem(row) : null;
    }

    upsertPrompt(raw: z.input<typeof promptUpsertSchema>): PromptLibraryItem {
        const parsed = promptUpsertSchema.parse(raw);
        const existing = parsed.id ? this.getPrompt(parsed.id) : null;
        const id = existing?.id ?? parsed.id ?? `prm_${randomUUID().slice(0, 10)}`;
        const now = new Date().toISOString();
        const tags = parseTags(parsed.tags);
        const models = parseTags(parsed.models);

        // 从 "分类·场景+时长" 标题自动兜底补全 sceneName
        let sceneName = parsed.sceneName;
        if (!sceneName && parsed.title.includes("·")) {
            sceneName = parsed.title.split("·").slice(1).join("·").trim();
        }

        if (existing) {
            this.storage.studioDb.db
                .prepare(
                    `UPDATE prompt_library
                     SET title = ?, category = ?, scene_name = ?, duration_label = ?, tags_json = ?,
                         prompt_text = ?, requires_reference = ?, models_json = ?, duration_sec = ?,
                         aspect_ratio = ?, source_url = ?, notes = ?, sample_asset_id = ?, updated_at = ?
                     WHERE id = ?`,
                )
                .run(
                    parsed.title,
                    parsed.category,
                    sceneName,
                    parsed.durationLabel,
                    JSON.stringify(tags),
                    parsed.promptText,
                    parsed.requiresReference ? 1 : 0,
                    JSON.stringify(models),
                    parsed.durationSec,
                    parsed.aspectRatio,
                    parsed.sourceUrl,
                    parsed.notes,
                    parsed.sampleAssetId !== undefined ? parsed.sampleAssetId : existing.sampleAssetId,
                    now,
                    id,
                );
        } else {
            this.storage.studioDb.db
                .prepare(
                    `INSERT INTO prompt_library (
                        id, title, category, scene_name, duration_label, tags_json,
                        prompt_text, requires_reference, models_json, duration_sec,
                        aspect_ratio, source_url, notes, test_records_json, sample_asset_id, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)`,
                )
                .run(
                    id,
                    parsed.title,
                    parsed.category,
                    sceneName,
                    parsed.durationLabel,
                    JSON.stringify(tags),
                    parsed.promptText,
                    parsed.requiresReference ? 1 : 0,
                    JSON.stringify(models),
                    parsed.durationSec,
                    parsed.aspectRatio,
                    parsed.sourceUrl,
                    parsed.notes,
                    parsed.sampleAssetId ?? null,
                    now,
                    now,
                );
        }
        return this.getPrompt(id)!;
    }

    deletePrompt(id: string): boolean {
        const res = this.storage.studioDb.db.prepare("DELETE FROM prompt_library WHERE id = ?").run(id);
        return Number(res.changes ?? 0) > 0;
    }

    /** 回写实测记录，好提示词自动沉淀样片链接与评测结论 */
    appendTestRecord(promptId: string, rawRecord: z.input<typeof promptTestRecordInputSchema>): PromptLibraryItem | null {
        const item = this.getPrompt(promptId);
        if (!item) return null;
        const parsed = promptTestRecordInputSchema.parse(rawRecord);
        const record: PromptTestRecord = {
            id: `tst_${randomUUID().slice(0, 8)}`,
            testedAt: new Date().toISOString(),
            ...parsed,
        };
        const updatedRecords = [record, ...item.testRecords].slice(0, 30);
        const sampleAssetId = parsed.sampleAssetId ?? item.sampleAssetId;
        this.storage.studioDb.db
            .prepare("UPDATE prompt_library SET test_records_json = ?, sample_asset_id = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify(updatedRecords), sampleAssetId, new Date().toISOString(), promptId);
        return this.getPrompt(promptId);
    }

    /** 兼容标准 JSON 与中文键名（便于直接导入用户 96 条视频提示词案例库） */
    importJson(payload: unknown): { imported: number; items: PromptLibraryItem[] } {
        const rawList = Array.isArray(payload)
            ? payload
            : payload && typeof payload === "object" && Array.isArray((payload as { items?: unknown[] }).items)
              ? (payload as { items: unknown[] }).items
              : [];
        const imported: PromptLibraryItem[] = [];
        for (const entry of rawList) {
            if (!entry || typeof entry !== "object") continue;
            const e = entry as Record<string, unknown>;
            const rawScene = String(e.sceneName ?? e["场景"] ?? "").trim();
            const rawCatPre = String(e.category ?? e["分类"] ?? "").trim();
            const rawDurPre = String(e.durationLabel ?? e["时长"] ?? "").trim();
            const composedTitle = rawScene ? `${rawCatPre || "导入案例"}·${rawScene}${rawDurPre ? ` ${rawDurPre.endsWith("s") ? rawDurPre : `${rawDurPre}s`}` : ""}` : "";
            const title = String(e.title ?? e["标题"] ?? composedTitle).trim();
            const promptText = String(e.promptText ?? e.prompt ?? e["提示词"] ?? "").trim();
            if (!title || !promptText) continue;
            const rawCat = String(e.category ?? e["分类"] ?? (title.includes("·") ? title.split("·")[0] : "导入案例")).trim();
            const durationMatch = /(\d+)\s*(?:s|秒)/i.exec(String(e.durationLabel ?? e["时长"] ?? title));
            const durationSec = Number(e.durationSec ?? (durationMatch ? Number(durationMatch[1]) : 5)) || 5;
            const rawReqRef = e.requiresReference ?? e["需参考图"] ?? /@Image\d+|\[图\d+\]|参考图/.test(promptText);
            const item = this.upsertPrompt({
                id: typeof e.id === "string" ? e.id : undefined,
                title,
                category: rawCat || "导入案例",
                sceneName: String(e.sceneName ?? e["场景"] ?? ""),
                durationLabel: String(e.durationLabel ?? e["时长"] ?? `${durationSec}s`),
                tags: (e.tags ?? e["标签"] ?? []) as string | string[],
                promptText,
                requiresReference: Boolean(rawReqRef),
                models: (e.models ?? e["适用模型"] ?? ["muse-video-2"]) as string | string[],
                durationSec: Math.min(60, Math.max(1, durationSec)),
                aspectRatio: String(e.aspectRatio ?? e["画幅"] ?? "9:16"),
                sourceUrl: String(e.sourceUrl ?? e["来源"] ?? e["来源链接"] ?? ""),
                notes: String(e.notes ?? e["备注"] ?? ""),
            });
            imported.push(item);
        }
        return { imported: imported.length, items: imported };
    }

    exportJson() {
        const items = this.listPrompts();
        return {
            schema: "muse-canvas-prompt-library/v1",
            exportedAt: new Date().toISOString(),
            count: items.length,
            items,
        };
    }

    /** 一键将提示词作为生成节点插入指定无限画布项目 */
    async insertIntoCanvas(promptId: string, canvasProjectId: string, mode: "video" | "image" = "video"): Promise<{ projectId: string; nodeId: string }> {
        const item = this.getPrompt(promptId);
        if (!item) throw new Error("PROMPT_NOT_FOUND");
        if (!item.promptText.trim()) throw new Error("PROMPT_TEXT_EMPTY");
        const rec = await this.storage.read<CanvasDocument>("projects", canvasProjectId);
        if (!rec?.value) throw new Error("CANVAS_PROJECT_NOT_FOUND");
        const doc = structuredClone(rec.value);
        const nodeId = `node_${randomUUID().slice(0, 8)}`;
        const idx = doc.nodes.length;
        const node: CanvasNodeData = {
            id: nodeId,
            type: mode === "image" ? "image" : "video",
            title: item.title,
            position: { x: 140 + (idx % 4) * 340, y: 140 + Math.floor(idx / 4) * 260 },
            width: 320,
            height: 220,
            metadata: {
                status: "idle",
                prompt: item.promptText,
                composerContent: item.promptText,
                seconds: String(item.durationSec),
                size: item.aspectRatio,
                model: item.models[0] ?? "muse-video-2",
                promptLibraryId: item.id,
                requiresReference: item.requiresReference,
            },
        };
        doc.nodes.push(node);
        doc.updatedAt = new Date().toISOString();
        await this.storage.save("projects", canvasProjectId, doc, "prompt-library");
        return { projectId: canvasProjectId, nodeId };
    }
}
