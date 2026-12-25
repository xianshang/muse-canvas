import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { z } from "zod";
import type { CanvasDocument, CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { FsStorage } from "../storage/fs-storage.js";
import type { ReferenceImageInput } from "../providers/types.js";

export const ASSET_CATEGORIES = [
    "character",
    "scene",
    "prop",
    "costume",
    "voice",
    "bgm",
    "sfx",
    "ambience",
    "final_video",
    "image",
    "video",
] as const;
export type StudioAssetCategory = (typeof ASSET_CATEGORIES)[number];

export const LICENSE_STATUSES = [
    "self_owned",
    "royalty_free",
    "commercial_licensed",
    "restricted",
    "unknown",
] as const;
export type AssetLicenseStatus = (typeof LICENSE_STATUSES)[number];

export interface StudioAssetRecord {
    id: string;
    category: StudioAssetCategory;
    name: string;
    sha256: string;
    mimeType: string;
    sizeBytes: number;
    tags: string[];
    version: number;
    lineageId: string;
    parentAssetId: string | null;
    locked: boolean;
    lockedAt: string | null;
    sourceTaskId: string | null;
    prompt: string;
    references: string[];
    licenseStatus: AssetLicenseStatus;
    sourceNote: string;
    metadata: Record<string, unknown>;
    workspaceCollection: string | null;
    workspaceKey: string | null;
    url: string;
    deduplicated?: boolean;
    createdAt: string;
    updatedAt: string;
}

export const createAssetMetaSchema = z.object({
    category: z.enum(ASSET_CATEGORIES).default("image"),
    name: z.string().trim().min(1).max(120),
    tags: z.array(z.string().trim().min(1)).default([]),
    lineageId: z.string().trim().optional(),
    parentAssetId: z.string().trim().optional(),
    sourceTaskId: z.string().trim().optional(),
    prompt: z.string().default(""),
    references: z.array(z.string()).default([]),
    licenseStatus: z.enum(LICENSE_STATUSES).default("self_owned"),
    sourceNote: z.string().default(""),
    metadata: z.record(z.unknown()).default({}),
    lockImmediately: z.boolean().default(false),
});

export class StudioAssetService {
    constructor(private readonly storage: FsStorage) {}

    private rowToAsset(row: Record<string, unknown>, deduplicated?: boolean): StudioAssetRecord {
        const id = String(row.id);
        return {
            id,
            category: String(row.category) as StudioAssetCategory,
            name: String(row.name),
            sha256: String(row.sha256),
            mimeType: String(row.mime_type),
            sizeBytes: Number(row.size_bytes),
            tags: JSON.parse(String(row.tags_json || "[]")),
            version: Number(row.version ?? 1),
            lineageId: String(row.lineage_id),
            parentAssetId: row.parent_asset_id ? String(row.parent_asset_id) : null,
            locked: Number(row.locked ?? 0) === 1,
            lockedAt: row.locked_at ? String(row.locked_at) : null,
            sourceTaskId: row.source_task_id ? String(row.source_task_id) : null,
            prompt: String(row.prompt || ""),
            references: JSON.parse(String(row.references_json || "[]")),
            licenseStatus: String(row.license_status || "self_owned") as AssetLicenseStatus,
            sourceNote: String(row.source_note || ""),
            metadata: JSON.parse(String(row.metadata_json || "{}")),
            workspaceCollection: row.workspace_collection ? String(row.workspace_collection) : null,
            workspaceKey: row.workspace_key ? String(row.workspace_key) : null,
            url: `/api/studio/assets/${encodeURIComponent(id)}/file`,
            ...(deduplicated !== undefined ? { deduplicated } : {}),
            createdAt: String(row.created_at),
            updatedAt: String(row.updated_at),
        };
    }

    listAssets(filter?: { category?: string; search?: string; lockedOnly?: boolean }): StudioAssetRecord[] {
        const clauses: string[] = [];
        const args: Array<string | number> = [];
        if (filter?.category && filter.category !== "all") {
            clauses.push("category = ?");
            args.push(filter.category);
        }
        if (filter?.lockedOnly) {
            clauses.push("locked = 1");
        }
        if (filter?.search?.trim()) {
            const q = `%${filter.search.trim()}%`;
            clauses.push("(name LIKE ? OR tags_json LIKE ? OR prompt LIKE ? OR source_note LIKE ?)");
            args.push(q, q, q, q);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.storage.studioDb.db
            .prepare(`SELECT * FROM studio_assets ${where} ORDER BY locked DESC, updated_at DESC`)
            .all(...args) as Array<Record<string, unknown>>;
        return rows.map((r) => this.rowToAsset(r));
    }

    getAsset(id: string): StudioAssetRecord | null {
        const row = this.storage.studioDb.db
            .prepare("SELECT * FROM studio_assets WHERE id = ?")
            .get(id) as Record<string, unknown> | undefined;
        return row ? this.rowToAsset(row) : null;
    }

    /**
     * 若该资产所属谱系（如某角色定妆）已有锁定版本，自动解析到锁定版以防换脸漂移。
     */
    resolveLockedAsset(assetId: string): StudioAssetRecord | null {
        const asset = this.getAsset(assetId);
        if (!asset) return null;
        if (asset.locked) return asset;
        const lockedRow = this.storage.studioDb.db
            .prepare("SELECT * FROM studio_assets WHERE lineage_id = ? AND locked = 1 ORDER BY version DESC LIMIT 1")
            .get(asset.lineageId) as Record<string, unknown> | undefined;
        return lockedRow ? this.rowToAsset(lockedRow) : asset;
    }

    async saveAssetFromBuffer(
        buffer: Buffer,
        mimeType: string,
        rawMeta: z.input<typeof createAssetMetaSchema>,
    ): Promise<StudioAssetRecord> {
        const meta = createAssetMetaSchema.parse(rawMeta);
        const blob = await this.storage.cas.putBuffer(buffer, mimeType);
        return this.registerBlobAsset(blob.sha256, blob.mimeType, blob.sizeBytes, blob.deduplicated, meta);
    }

    async saveAssetFromFile(
        filePath: string,
        mimeType: string,
        rawMeta: z.input<typeof createAssetMetaSchema>,
    ): Promise<StudioAssetRecord> {
        const meta = createAssetMetaSchema.parse(rawMeta);
        const blob = await this.storage.cas.putFile(filePath, mimeType);
        return this.registerBlobAsset(blob.sha256, blob.mimeType, blob.sizeBytes, blob.deduplicated, meta);
    }

    private async registerBlobAsset(
        sha256: string,
        mimeType: string,
        sizeBytes: number,
        deduplicated: boolean,
        meta: z.infer<typeof createAssetMetaSchema>,
    ): Promise<StudioAssetRecord> {
        const id = `ast_${randomUUID().slice(0, 10)}`;
        const now = new Date().toISOString();

        // 计算谱系与递增版本号
        let lineageId = meta.lineageId;
        let version = 1;
        if (meta.parentAssetId) {
            const parent = this.getAsset(meta.parentAssetId);
            if (parent) {
                lineageId = parent.lineageId;
                const maxRow = this.storage.studioDb.db
                    .prepare("SELECT MAX(version) AS mv FROM studio_assets WHERE lineage_id = ?")
                    .get(lineageId) as { mv: number | null };
                version = Number(maxRow?.mv ?? 0) + 1;
            }
        } else if (lineageId) {
            const maxRow = this.storage.studioDb.db
                .prepare("SELECT MAX(version) AS mv FROM studio_assets WHERE lineage_id = ?")
                .get(lineageId) as { mv: number | null };
            version = Number(maxRow?.mv ?? 0) + 1;
        } else {
            lineageId = `lin_${randomUUID().slice(0, 8)}`;
        }

        // 同步镜像一份引用到无限画布工作区 images / media，便于原版画布直接引用
        const workspaceCollection = mimeType.startsWith("image/") ? "images" : "media";
        const workspaceKey = `studio-${id}`;
        const blobInfo = this.storage.cas.getBlob(sha256);
        if (blobInfo) {
            await this.storage.saveAsset(workspaceCollection, workspaceKey, createReadStream(blobInfo.filePath), mimeType, "studio-assets");
        }

        if (meta.lockImmediately) {
            this.storage.studioDb.db
                .prepare("UPDATE studio_assets SET locked = 0, locked_at = NULL WHERE lineage_id = ?")
                .run(lineageId);
        }

        this.storage.studioDb.db
            .prepare(
                `INSERT INTO studio_assets (
                    id, category, name, sha256, mime_type, size_bytes, tags_json,
                    version, lineage_id, parent_asset_id, locked, locked_at,
                    source_task_id, prompt, references_json, license_status, source_note,
                    metadata_json, workspace_collection, workspace_key, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                id,
                meta.category,
                meta.name,
                sha256,
                mimeType,
                sizeBytes,
                JSON.stringify(meta.tags),
                version,
                lineageId,
                meta.parentAssetId ?? null,
                meta.lockImmediately ? 1 : 0,
                meta.lockImmediately ? now : null,
                meta.sourceTaskId ?? null,
                meta.prompt,
                JSON.stringify(meta.references),
                meta.licenseStatus,
                meta.sourceNote,
                JSON.stringify(meta.metadata),
                workspaceCollection,
                workspaceKey,
                now,
                now,
            );

        return this.rowToAsset(
            this.storage.studioDb.db.prepare("SELECT * FROM studio_assets WHERE id = ?").get(id) as Record<string, unknown>,
            deduplicated,
        );
    }

    lockVersion(id: string): StudioAssetRecord | null {
        const asset = this.getAsset(id);
        if (!asset) return null;
        const now = new Date().toISOString();
        // 同谱系仅保留一个锁定定妆版
        this.storage.studioDb.db
            .prepare("UPDATE studio_assets SET locked = 0, locked_at = NULL, updated_at = ? WHERE lineage_id = ?")
            .run(now, asset.lineageId);
        this.storage.studioDb.db
            .prepare("UPDATE studio_assets SET locked = 1, locked_at = ?, updated_at = ? WHERE id = ?")
            .run(now, now, id);
        return this.getAsset(id);
    }

    unlockVersion(id: string): StudioAssetRecord | null {
        const asset = this.getAsset(id);
        if (!asset) return null;
        const now = new Date().toISOString();
        this.storage.studioDb.db
            .prepare("UPDATE studio_assets SET locked = 0, locked_at = NULL, updated_at = ? WHERE id = ?")
            .run(now, id);
        return this.getAsset(id);
    }

    updateMetadata(
        id: string,
        patch: { name?: string; tags?: string[]; licenseStatus?: AssetLicenseStatus; sourceNote?: string; category?: StudioAssetCategory },
    ): StudioAssetRecord | null {
        const asset = this.getAsset(id);
        if (!asset) return null;
        const now = new Date().toISOString();
        this.storage.studioDb.db
            .prepare(
                `UPDATE studio_assets
                 SET name = ?, category = ?, tags_json = ?, license_status = ?, source_note = ?, updated_at = ?
                 WHERE id = ?`,
            )
            .run(
                patch.name ?? asset.name,
                patch.category ?? asset.category,
                JSON.stringify(patch.tags ?? asset.tags),
                patch.licenseStatus ?? asset.licenseStatus,
                patch.sourceNote ?? asset.sourceNote,
                now,
                id,
            );
        return this.getAsset(id);
    }

    deleteAsset(id: string): boolean {
        const existing = this.getAsset(id);
        if (!existing) return false;
        this.storage.studioDb.db.prepare("DELETE FROM studio_assets WHERE id = ?").run(id);
        return true;
    }

    getAssetFilePath(id: string): { filePath: string; mimeType: string; sizeBytes: number } | null {
        const asset = this.getAsset(id);
        if (!asset) return null;
        const blob = this.storage.cas.getBlob(asset.sha256);
        if (!blob) return null;
        return { filePath: blob.filePath, mimeType: asset.mimeType, sizeBytes: asset.sizeBytes };
    }

    async loadReferenceImages(assetIds: string[]): Promise<ReferenceImageInput[]> {
        const results: ReferenceImageInput[] = [];
        for (const rawId of assetIds) {
            const resolved = this.resolveLockedAsset(rawId);
            if (!resolved || !resolved.mimeType.startsWith("image/")) continue;
            const file = this.getAssetFilePath(resolved.id);
            if (!file) continue;
            const buffer = await readFile(file.filePath).catch(() => null);
            if (!buffer) continue;
            results.push({
                assetId: resolved.id,
                label: `${resolved.name}${resolved.locked ? "·锁定定妆" : ""}`,
                mimeType: resolved.mimeType,
                buffer,
            });
        }
        return results;
    }

    /** 将本地资产一键插入指定无限画布项目 */
    async insertIntoCanvas(assetId: string, canvasProjectId: string): Promise<{ projectId: string; nodeId: string }> {
        const asset = this.resolveLockedAsset(assetId);
        if (!asset) throw new Error("ASSET_NOT_FOUND");
        const rec = await this.storage.read<CanvasDocument>("projects", canvasProjectId);
        if (!rec?.value) throw new Error("CANVAS_PROJECT_NOT_FOUND");
        const doc = structuredClone(rec.value);
        const nodeId = `node_${randomUUID().slice(0, 8)}`;
        const isImg = asset.mimeType.startsWith("image/");
        const isVid = asset.mimeType.startsWith("video/");
        const isAud = asset.mimeType.startsWith("audio/");
        const nodeType = isImg ? "image" : isVid ? "video" : isAud ? "audio" : "text";
        const idx = doc.nodes.length;
        const node: CanvasNodeData = {
            id: nodeId,
            type: nodeType,
            title: `${asset.name} (v${asset.version}${asset.locked ? "·锁版" : ""})`,
            position: { x: 120 + (idx % 4) * 340, y: 120 + Math.floor(idx / 4) * 260 },
            width: isAud ? 320 : 280,
            height: isAud ? 140 : 220,
            metadata: {
                status: "success",
                prompt: asset.prompt,
                storageKey: asset.workspaceKey ?? undefined,
                mimeType: asset.mimeType,
                bytes: asset.sizeBytes,
                mediaKind: isImg ? "image" : isVid ? "video" : isAud ? "audio" : undefined,
                studioAssetId: asset.id,
                studioAssetCategory: asset.category,
                studioAssetLocked: asset.locked,
            },
        };
        doc.nodes.push(node);
        doc.updatedAt = new Date().toISOString();
        await this.storage.save("projects", canvasProjectId, doc, "studio-assets");
        return { projectId: canvasProjectId, nodeId };
    }
}
