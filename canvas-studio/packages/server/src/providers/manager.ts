import { randomUUID } from "node:crypto";
import path from "node:path";
import { decryptSecret, encryptSecret, loadOrCreateMasterKey, maskApiKey } from "../gateway/crypto.js";
import type { FsStorage } from "../storage/fs-storage.js";
import { MockProvider } from "./mock-provider.js";
import { OpenAICompatibleProvider } from "./openai-provider.js";
import { classifyThrownError } from "./translator.js";
import {
    singleProviderConfigSchema,
    type DegradationNotice,
    type ProviderAdapter,
    type ProviderCapabilities,
    type ProviderErrorCategory,
    type ReferenceImageInput,
    type SingleProviderConfig,
} from "./types.js";

export interface GenerationTaskRecord {
    id: string;
    idempotencyKey: string;
    projectId: string | null;
    canvasProjectId: string | null;
    nodeId: string | null;
    shotId: string | null;
    kind: "text" | "image" | "video" | "tts" | "asr";
    providerId: string;
    model: string;
    prompt: string;
    params: Record<string, unknown>;
    referenceAssetIds: string[];
    status: "queued" | "running" | "completed" | "failed" | "interrupted" | "cancelled";
    errorCategory: ProviderErrorCategory | null;
    errorMessage: string | null;
    degradations: DegradationNotice[];
    upstreamTaskId: string | null;
    resultAssetIds: string[];
    result: Record<string, unknown> | null;
    attempts: number;
    createdAt: string;
    updatedAt: string;
    completedAt: string | null;
}

/**
 * 从有序参考列表中定位首帧/尾帧：
 * - 新协议（统一参考顺序）：params.firstFrameAssetId / params.lastFrameAssetId 按资产 ID 定位，其余参考按原顺序传入；
 * - 兼容旧任务：refs[0] 为首帧，useLastFrame=true 时 refs[1] 为尾帧。
 */
export function pickVideoFrameRefs(
    refs: ReferenceImageInput[],
    params: Record<string, unknown>,
): { firstFrame: ReferenceImageInput | undefined; lastFrame: ReferenceImageInput | undefined; restRefs: ReferenceImageInput[] } {
    if (typeof params.firstFrameAssetId === "string" && params.firstFrameAssetId) {
        const firstFrame = refs.find((r) => r.assetId === params.firstFrameAssetId);
        if (firstFrame) {
            const lastFrame =
                typeof params.lastFrameAssetId === "string" && params.lastFrameAssetId
                    ? refs.find((r) => r.assetId === params.lastFrameAssetId && r !== firstFrame)
                    : undefined;
            return { firstFrame, lastFrame, restRefs: refs.filter((r) => r !== firstFrame && r !== lastFrame) };
        }
    }
    const firstFrame = refs[0];
    const lastFrame = refs.length > 1 && params.useLastFrame === true ? refs[1] : undefined;
    const restRefs = lastFrame ? refs.slice(2) : refs.slice(1);
    return { firstFrame, lastFrame, restRefs };
}

export interface SubmitTaskInput {
    idempotencyKey?: string;
    projectId?: string;
    canvasProjectId?: string;
    nodeId?: string;
    shotId?: string;
    kind: "text" | "image" | "video";
    model?: string;
    prompt: string;
    params?: Record<string, unknown>;
    referenceAssetIds?: string[];
    /** 提供素材保存回调，将生成出的图片/视频直接写入本地资产库 */
    onBinaryOutput?: (items: Array<{ buffer: Buffer; mimeType: string; prompt: string; taskId: string }>) => Promise<string[]>;
    /** 提供参考素材加载回调，将 assetId 转换为二进制参考图 */
    resolveReferences?: (assetIds: string[]) => Promise<ReferenceImageInput[]>;
}

export interface PublicProviderConfig extends Omit<SingleProviderConfig, "apiKey"> {
    hasApiKey: boolean;
    apiKeyMasked: string;
}

export class ProviderManager {
    private masterKey!: Buffer;
    private config: SingleProviderConfig;
    private readonly mockProvider = new MockProvider();
    private lastCapabilities: ProviderCapabilities | null = null;
    private readonly maxConcurrency = 2;
    private activeCount = 0;
    private readonly pendingExecutions: Array<() => void> = [];
    private readonly taskRunners = new Map<string, () => Promise<void>>();

    private constructor(private readonly storage: FsStorage) {
        this.config = singleProviderConfigSchema.parse({});
    }

    static async open(storage: FsStorage): Promise<ProviderManager> {
        const manager = new ProviderManager(storage);
        manager.masterKey = await loadOrCreateMasterKey(path.join(storage.directory, "private", "gateway"));
        manager.loadConfigFromDb();
        manager.recoverInterruptedTasks();
        await manager.probeActiveProvider();
        return manager;
    }

    private loadConfigFromDb() {
        const row = this.storage.studioDb.db
            .prepare("SELECT active_provider_id, encrypted_payload FROM provider_settings WHERE id = 'default'")
            .get() as { active_provider_id: string; encrypted_payload: string } | undefined;
        if (!row) {
            this.persistConfig();
            return;
        }
        try {
            const decrypted = decryptSecret(JSON.parse(row.encrypted_payload), this.masterKey);
            this.config = singleProviderConfigSchema.parse(JSON.parse(decrypted));
        } catch {
            this.config = singleProviderConfigSchema.parse({ activeProviderId: row.active_provider_id === "openai-compatible" ? "openai-compatible" : "mock" });
        }
        if (this.config.capabilityOverrides) {
            this.mockProvider.setCapabilityOverrides(this.config.capabilityOverrides);
        }
    }

    private persistConfig() {
        const encrypted = JSON.stringify(encryptSecret(JSON.stringify(this.config), this.masterKey));
        const now = new Date().toISOString();
        this.storage.studioDb.db
            .prepare(
                `INSERT INTO provider_settings (id, active_provider_id, encrypted_payload, updated_at)
                 VALUES ('default', ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET active_provider_id = excluded.active_provider_id, encrypted_payload = excluded.encrypted_payload, updated_at = excluded.updated_at`,
            )
            .run(this.config.activeProviderId, encrypted, now);
    }

    private recoverInterruptedTasks() {
        const now = new Date().toISOString();
        // 重启不自动重复提交上游任务，防止重复扣费，仅标记 interrupted 供人工查原任务或单条重试
        this.storage.studioDb.db
            .prepare(
                `UPDATE generation_tasks
                 SET status = 'interrupted',
                     error_category = 'network',
                     error_message = '服务重启时任务中断；为避免重复消耗额度未自动重提，请检查原任务或手动单条重试。',
                     updated_at = ?
                 WHERE status IN ('queued', 'running')`,
            )
            .run(now);
    }

    getPublicConfig(): PublicProviderConfig {
        const { apiKey, ...rest } = this.config;
        return {
            ...rest,
            ttsProvider: rest.ttsProvider
                ? { ...rest.ttsProvider, apiKey: rest.ttsProvider.apiKey ? maskApiKey(rest.ttsProvider.apiKey) : undefined }
                : undefined,
            asrProvider: rest.asrProvider
                ? { ...rest.asrProvider, apiKey: rest.asrProvider.apiKey ? maskApiKey(rest.asrProvider.apiKey) : undefined }
                : undefined,
            hasApiKey: Boolean(apiKey?.trim()),
            apiKeyMasked: apiKey?.trim() ? maskApiKey(apiKey.trim()) : "",
        };
    }

    async updateConfig(patch: Partial<SingleProviderConfig>): Promise<{ config: PublicProviderConfig; capabilities: ProviderCapabilities }> {
        const merged: SingleProviderConfig = singleProviderConfigSchema.parse({
            ...this.config,
            ...patch,
            apiKey: patch.apiKey !== undefined ? (patch.apiKey.trim() === "" ? this.config.apiKey : patch.apiKey.trim()) : this.config.apiKey,
            capabilityOverrides: patch.capabilityOverrides !== undefined ? patch.capabilityOverrides : this.config.capabilityOverrides,
            ttsProvider: patch.ttsProvider !== undefined ? { ...this.config.ttsProvider, ...patch.ttsProvider } : this.config.ttsProvider,
            asrProvider: patch.asrProvider !== undefined ? { ...this.config.asrProvider, ...patch.asrProvider } : this.config.asrProvider,
        });
        this.config = merged;
        this.mockProvider.setCapabilityOverrides(merged.capabilityOverrides ?? {});
        this.persistConfig();
        const capabilities = await this.probeActiveProvider();
        return { config: this.getPublicConfig(), capabilities };
    }

    getActiveAdapter(): ProviderAdapter {
        if (this.config.activeProviderId === "openai-compatible") {
            return new OpenAICompatibleProvider(this.config);
        }
        return this.mockProvider;
    }

    getTtsAdapter(): ProviderAdapter {
        const tts = this.config.ttsProvider;
        if (!tts || tts.mode === "inherit") return this.getActiveAdapter();
        if (tts.mode === "mock") return this.mockProvider;
        return new OpenAICompatibleProvider({
            ...this.config,
            baseUrl: tts.baseUrl || this.config.baseUrl,
            apiKey: tts.apiKey || this.config.apiKey,
            defaultTtsModel: tts.model || this.config.defaultTtsModel,
        });
    }

    getAsrAdapter(): ProviderAdapter {
        const asr = this.config.asrProvider;
        if (!asr || asr.mode === "inherit") return this.getActiveAdapter();
        if (asr.mode === "mock") return this.mockProvider;
        return new OpenAICompatibleProvider({
            ...this.config,
            baseUrl: asr.baseUrl || this.config.baseUrl,
            apiKey: asr.apiKey || this.config.apiKey,
            defaultAsrModel: asr.model || this.config.defaultAsrModel,
        });
    }

    async probeActiveProvider(): Promise<ProviderCapabilities> {
        const adapter = this.getActiveAdapter();
        const caps = await adapter.probeCapabilities();
        this.lastCapabilities = caps;
        return caps;
    }

    getCachedCapabilities(): ProviderCapabilities | null {
        return this.lastCapabilities;
    }

    private rowToTask(row: Record<string, unknown>): GenerationTaskRecord {
        return {
            id: String(row.id),
            idempotencyKey: String(row.idempotency_key),
            projectId: row.project_id ? String(row.project_id) : null,
            canvasProjectId: row.canvas_project_id ? String(row.canvas_project_id) : null,
            nodeId: row.node_id ? String(row.node_id) : null,
            shotId: row.shot_id ? String(row.shot_id) : null,
            kind: String(row.kind) as GenerationTaskRecord["kind"],
            providerId: String(row.provider_id),
            model: String(row.model),
            prompt: String(row.prompt),
            params: JSON.parse(String(row.params_json || "{}")),
            referenceAssetIds: JSON.parse(String(row.reference_asset_ids_json || "[]")),
            status: String(row.status) as GenerationTaskRecord["status"],
            errorCategory: row.error_category ? (String(row.error_category) as ProviderErrorCategory) : null,
            errorMessage: row.error_message ? String(row.error_message) : null,
            degradations: JSON.parse(String(row.degradations_json || "[]")),
            upstreamTaskId: row.upstream_task_id ? String(row.upstream_task_id) : null,
            resultAssetIds: JSON.parse(String(row.result_asset_ids_json || "[]")),
            result: row.result_json ? JSON.parse(String(row.result_json)) : null,
            attempts: Number(row.attempts ?? 0),
            createdAt: String(row.created_at),
            updatedAt: String(row.updated_at),
            completedAt: row.completed_at ? String(row.completed_at) : null,
        };
    }

    listTasks(filter?: { projectId?: string; status?: string; limit?: number }): GenerationTaskRecord[] {
        const clauses: string[] = [];
        const args: Array<string | number> = [];
        if (filter?.projectId) {
            clauses.push("project_id = ?");
            args.push(filter.projectId);
        }
        if (filter?.status) {
            clauses.push("status = ?");
            args.push(filter.status);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const limit = Math.min(200, Math.max(1, filter?.limit ?? 100));
        args.push(limit);
        const rows = this.storage.studioDb.db
            .prepare(`SELECT * FROM generation_tasks ${where} ORDER BY created_at DESC LIMIT ?`)
            .all(...args) as Array<Record<string, unknown>>;
        return rows.map((r) => this.rowToTask(r));
    }

    getTask(id: string): GenerationTaskRecord | null {
        const row = this.storage.studioDb.db.prepare("SELECT * FROM generation_tasks WHERE id = ?").get(id) as Record<string, unknown> | undefined;
        return row ? this.rowToTask(row) : null;
    }

    getTaskByIdempotencyKey(key: string): GenerationTaskRecord | null {
        const row = this.storage.studioDb.db
            .prepare("SELECT * FROM generation_tasks WHERE idempotency_key = ?")
            .get(key) as Record<string, unknown> | undefined;
        return row ? this.rowToTask(row) : null;
    }

    private updateTaskRow(id: string, patch: Partial<{
        status: GenerationTaskRecord["status"];
        errorCategory: ProviderErrorCategory | null;
        errorMessage: string | null;
        degradations: DegradationNotice[];
        upstreamTaskId: string | null;
        resultAssetIds: string[];
        result: Record<string, unknown> | null;
        attempts: number;
        completedAt: string | null;
    }>) {
        const current = this.getTask(id);
        if (!current) return;
        const now = new Date().toISOString();
        this.storage.studioDb.db
            .prepare(
                `UPDATE generation_tasks
                 SET status = ?, error_category = ?, error_message = ?, degradations_json = ?,
                     upstream_task_id = ?, result_asset_ids_json = ?, result_json = ?,
                     attempts = ?, updated_at = ?, completed_at = ?
                 WHERE id = ?`,
            )
            .run(
                patch.status ?? current.status,
                patch.errorCategory !== undefined ? patch.errorCategory : current.errorCategory,
                patch.errorMessage !== undefined ? patch.errorMessage : current.errorMessage,
                JSON.stringify(patch.degradations ?? current.degradations),
                patch.upstreamTaskId !== undefined ? patch.upstreamTaskId : current.upstreamTaskId,
                JSON.stringify(patch.resultAssetIds ?? current.resultAssetIds),
                JSON.stringify(patch.result !== undefined ? patch.result : current.result),
                patch.attempts ?? current.attempts,
                now,
                patch.completedAt !== undefined ? patch.completedAt : current.completedAt,
                id,
            );
    }

    private schedule(fn: () => Promise<void>) {
        const run = () => {
            this.activeCount += 1;
            fn()
                .catch(() => undefined)
                .finally(() => {
                    this.activeCount = Math.max(0, this.activeCount - 1);
                    const next = this.pendingExecutions.shift();
                    if (next) next();
                });
        };
        if (this.activeCount < this.maxConcurrency) {
            run();
        } else {
            this.pendingExecutions.push(run);
        }
    }

    /**
     * 提交带幂等键的生成任务：相同 idempotencyKey 直接返回原任务，绝不重复提交扣费。
     */
    async submitTask(input: SubmitTaskInput, options?: { sync?: boolean }): Promise<{ task: GenerationTaskRecord; deduplicated: boolean }> {
        const idempotencyKey = input.idempotencyKey?.trim() || `idem_${randomUUID()}`;
        const existing = this.getTaskByIdempotencyKey(idempotencyKey);
        if (existing) {
            return { task: existing, deduplicated: true };
        }

        const adapter = this.getActiveAdapter();
        const id = `task_${randomUUID().slice(0, 10)}`;
        const now = new Date().toISOString();
        const model =
            input.model ||
            (input.kind === "video"
                ? this.config.defaultVideoModel
                : input.kind === "image"
                  ? this.config.defaultImageModel
                  : this.config.defaultChatModel);

        this.storage.studioDb.db
            .prepare(
                `INSERT INTO generation_tasks (
                    id, idempotency_key, project_id, canvas_project_id, node_id, shot_id,
                    kind, provider_id, model, prompt, params_json, reference_asset_ids_json,
                    status, attempts, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?)`,
            )
            .run(
                id,
                idempotencyKey,
                input.projectId ?? null,
                input.canvasProjectId ?? null,
                input.nodeId ?? null,
                input.shotId ?? null,
                input.kind,
                adapter.id,
                model,
                input.prompt,
                JSON.stringify(input.params ?? {}),
                JSON.stringify(input.referenceAssetIds ?? []),
                now,
                now,
            );

        const runner = async () => {
            const current = this.getTask(id);
            if (!current || current.status === "cancelled") return;
            this.updateTaskRow(id, { status: "running", errorCategory: null, errorMessage: null, attempts: current.attempts + 1 });

            try {
                const activeAdapter = this.getActiveAdapter();
                const refs = input.resolveReferences ? await input.resolveReferences(current.referenceAssetIds) : [];

                if (current.kind === "text") {
                    const out = await activeAdapter.generateText({
                        model: current.model,
                        prompt: current.prompt,
                        systemPrompt: typeof current.params.systemPrompt === "string" ? current.params.systemPrompt : undefined,
                        idempotencyKey: current.idempotencyKey,
                    });
                    this.updateTaskRow(id, {
                        status: "completed",
                        degradations: out.degradations,
                        result: { text: out.text, model: out.model },
                        completedAt: new Date().toISOString(),
                    });
                } else if (current.kind === "image") {
                    const out = await activeAdapter.generateImages({
                        model: current.model,
                        prompt: current.prompt,
                        n: typeof current.params.n === "number" ? current.params.n : 1,
                        size: typeof current.params.size === "string" ? current.params.size : undefined,
                        aspectRatio: typeof current.params.aspectRatio === "string" ? current.params.aspectRatio : undefined,
                        seed: typeof current.params.seed === "number" ? current.params.seed : undefined,
                        references: refs,
                        idempotencyKey: current.idempotencyKey,
                    });
                    const assetIds = input.onBinaryOutput
                        ? await input.onBinaryOutput(out.images.map((img) => ({ buffer: img.buffer, mimeType: img.mimeType, prompt: out.effectivePrompt, taskId: id })))
                        : [];
                    this.updateTaskRow(id, {
                        status: "completed",
                        degradations: out.degradations,
                        resultAssetIds: assetIds,
                        result: { count: out.images.length, model: out.model, effectivePrompt: out.effectivePrompt },
                        completedAt: new Date().toISOString(),
                    });
                } else if (current.kind === "video") {
                    const { firstFrame, lastFrame, restRefs } = pickVideoFrameRefs(refs, current.params);
                    const videoMode =
                        current.params.videoMode === "extend" || current.params.videoMode === "edit"
                            ? current.params.videoMode
                            : undefined;
                    const inputVideos = Array.isArray(current.params.inputVideos)
                        ? current.params.inputVideos.filter((v): v is string => typeof v === "string")
                        : undefined;
                    const inputAudios = Array.isArray(current.params.inputAudios)
                        ? current.params.inputAudios.filter((v): v is string => typeof v === "string")
                        : undefined;
                    let handle = await activeAdapter.createVideoTask({
                        model: current.model,
                        prompt: current.prompt,
                        seconds: typeof current.params.seconds === "number" ? current.params.seconds : 5,
                        size: typeof current.params.size === "string" ? current.params.size : undefined,
                        aspectRatio: typeof current.params.aspectRatio === "string" ? current.params.aspectRatio : "9:16",
                        seed: typeof current.params.seed === "number" ? current.params.seed : undefined,
                        firstFrame,
                        lastFrame,
                        references: restRefs,
                        videoMode,
                        inputVideos,
                        inputAudios,
                        idempotencyKey: current.idempotencyKey,
                    });
                    this.updateTaskRow(id, { upstreamTaskId: handle.upstreamTaskId, degradations: handle.degradations });

                    // 异步轮询（若上游尚未完成）
                    let pollCount = 0;
                    while ((handle.status === "queued" || handle.status === "processing") && pollCount < 40) {
                        pollCount += 1;
                        await new Promise((r) => setTimeout(r, 2000));
                        handle = await activeAdapter.pollVideoTask(handle.upstreamTaskId);
                    }

                    if (handle.status !== "completed" || !handle.videoBuffer) {
                        throw new Error(handle.errorMessage || `视频生成未完成（状态：${handle.status}）`);
                    }
                    const assetIds = input.onBinaryOutput
                        ? await input.onBinaryOutput([{ buffer: handle.videoBuffer, mimeType: handle.mimeType ?? "video/mp4", prompt: handle.effectivePrompt || current.prompt, taskId: id }])
                        : [];
                    this.updateTaskRow(id, {
                        status: "completed",
                        degradations: handle.degradations,
                        resultAssetIds: assetIds,
                        result: { model: handle.model, upstreamTaskId: handle.upstreamTaskId, effectivePrompt: handle.effectivePrompt },
                        completedAt: new Date().toISOString(),
                    });
                }
            } catch (error) {
                const classified = classifyThrownError(error);
                this.updateTaskRow(id, {
                    status: "failed",
                    errorCategory: classified.category,
                    errorMessage: classified.message,
                });
            }
        };

        this.taskRunners.set(id, runner);

        if (options?.sync) {
            await runner();
            return { task: this.getTask(id)!, deduplicated: false };
        }
        this.schedule(runner);
        return { task: this.getTask(id)!, deduplicated: false };
    }

    /** 单条重试（不重跑整批） */
    async retryTask(taskId: string, fallbackHooks?: {
        onBinaryOutput?: SubmitTaskInput["onBinaryOutput"];
        resolveReferences?: SubmitTaskInput["resolveReferences"];
    }): Promise<GenerationTaskRecord | null> {
        const task = this.getTask(taskId);
        if (!task) return null;
        if (task.status === "running") return task;

        this.updateTaskRow(taskId, { status: "queued", errorCategory: null, errorMessage: null });
        const existingRunner = this.taskRunners.get(taskId);
        if (existingRunner) {
            await existingRunner();
            return this.getTask(taskId);
        }

        // 重启后重新构建 runner
        const freshKey = `${task.idempotencyKey}`;
        const runner = async () => {
            this.updateTaskRow(taskId, { status: "running", attempts: task.attempts + 1 });
            try {
                const adapter = this.getActiveAdapter();
                const refs = fallbackHooks?.resolveReferences ? await fallbackHooks.resolveReferences(task.referenceAssetIds) : [];
                if (task.kind === "image") {
                    const out = await adapter.generateImages({
                        model: task.model,
                        prompt: task.prompt,
                        n: typeof task.params.n === "number" ? task.params.n : 1,
                        size: typeof task.params.size === "string" ? task.params.size : undefined,
                        aspectRatio: typeof task.params.aspectRatio === "string" ? task.params.aspectRatio : undefined,
                        seed: typeof task.params.seed === "number" ? task.params.seed : undefined,
                        references: refs,
                        idempotencyKey: freshKey,
                    });
                    const assetIds = fallbackHooks?.onBinaryOutput
                        ? await fallbackHooks.onBinaryOutput(out.images.map((img) => ({ buffer: img.buffer, mimeType: img.mimeType, prompt: out.effectivePrompt, taskId })))
                        : [];
                    this.updateTaskRow(taskId, { status: "completed", degradations: out.degradations, resultAssetIds: assetIds, completedAt: new Date().toISOString() });
                } else if (task.kind === "video") {
                    const { firstFrame, lastFrame, restRefs } = pickVideoFrameRefs(refs, task.params);
                    let handle = await adapter.createVideoTask({
                        model: task.model,
                        prompt: task.prompt,
                        seconds: typeof task.params.seconds === "number" ? task.params.seconds : undefined,
                        size: typeof task.params.size === "string" ? task.params.size : undefined,
                        aspectRatio: typeof task.params.aspectRatio === "string" ? task.params.aspectRatio : undefined,
                        seed: typeof task.params.seed === "number" ? task.params.seed : undefined,
                        firstFrame,
                        lastFrame,
                        references: restRefs,
                        videoMode:
                            task.params.videoMode === "extend" || task.params.videoMode === "edit"
                                ? task.params.videoMode
                                : undefined,
                        inputVideos: Array.isArray(task.params.inputVideos)
                            ? task.params.inputVideos.filter((v): v is string => typeof v === "string")
                            : undefined,
                        inputAudios: Array.isArray(task.params.inputAudios)
                            ? task.params.inputAudios.filter((v): v is string => typeof v === "string")
                            : undefined,
                        idempotencyKey: freshKey,
                    });
                    let pollCount = 0;
                    while ((handle.status === "queued" || handle.status === "processing") && pollCount < 40) {
                        pollCount += 1;
                        await new Promise((resolve) => setTimeout(resolve, 2000));
                        handle = await adapter.pollVideoTask(handle.upstreamTaskId);
                    }
                    if (handle.status !== "completed" || !handle.videoBuffer) {
                        throw new Error(handle.errorMessage || `视频生成未完成（状态：${handle.status}）`);
                    }
                    const assetIds =
                        handle.videoBuffer && fallbackHooks?.onBinaryOutput
                            ? await fallbackHooks.onBinaryOutput([{ buffer: handle.videoBuffer, mimeType: handle.mimeType ?? "video/mp4", prompt: handle.effectivePrompt || task.prompt, taskId }])
                            : [];
                    this.updateTaskRow(taskId, {
                        status: "completed",
                        upstreamTaskId: handle.upstreamTaskId,
                        degradations: handle.degradations,
                        resultAssetIds: assetIds,
                        result: { model: handle.model, upstreamTaskId: handle.upstreamTaskId, effectivePrompt: handle.effectivePrompt },
                        completedAt: new Date().toISOString(),
                    });
                } else {
                    const out = await adapter.generateText({ model: task.model, prompt: task.prompt, idempotencyKey: freshKey });
                    this.updateTaskRow(taskId, { status: "completed", result: { text: out.text }, completedAt: new Date().toISOString() });
                }
            } catch (error) {
                const classified = classifyThrownError(error);
                this.updateTaskRow(taskId, { status: "failed", errorCategory: classified.category, errorMessage: classified.message });
            }
        };
        this.taskRunners.set(taskId, runner);
        await runner();
        return this.getTask(taskId);
    }

    async cancelTask(taskId: string): Promise<GenerationTaskRecord | null> {
        const task = this.getTask(taskId);
        if (!task) return null;
        if (task.upstreamTaskId) {
            await this.getActiveAdapter().cancelVideoTask(task.upstreamTaskId).catch(() => false);
        }
        this.updateTaskRow(taskId, { status: "cancelled" });
        return this.getTask(taskId);
    }
}
