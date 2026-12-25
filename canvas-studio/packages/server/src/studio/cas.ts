import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { StudioDatabase } from "./db.js";

const MIME_TO_EXT: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/avif": "avif",
    "image/svg+xml": "svg",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/ogg": "ogg",
    "audio/mp4": "m4a",
    "audio/aac": "aac",
    "audio/webm": "weba",
    "text/plain": "txt",
    "application/json": "json",
};

export interface CasBlobRecord {
    sha256: string;
    mimeType: string;
    ext: string;
    sizeBytes: number;
    deduplicated: boolean;
    filePath: string;
    createdAt: string;
}

export class ContentAddressedStore {
    readonly casDir: string;

    constructor(
        readonly dataDirectory: string,
        private readonly studioDb: StudioDatabase,
    ) {
        this.casDir = path.join(dataDirectory, "cas");
    }

    async init() {
        await mkdir(this.casDir, { recursive: true, mode: 0o700 });
    }

    blobPath(sha256: string, ext: string): string {
        const cleanHash = sha256.toLowerCase();
        const prefix = cleanHash.slice(0, 2);
        return path.join(this.casDir, prefix, `${cleanHash}.${ext}`);
    }

    getBlob(sha256: string): CasBlobRecord | null {
        const row = this.studioDb.db
            .prepare("SELECT sha256, mime_type, ext, size_bytes, created_at FROM cas_blobs WHERE sha256 = ?")
            .get(sha256.toLowerCase()) as
            | { sha256: string; mime_type: string; ext: string; size_bytes: number; created_at: string }
            | undefined;
        if (!row) return null;
        return {
            sha256: row.sha256,
            mimeType: row.mime_type,
            ext: row.ext,
            sizeBytes: row.size_bytes,
            deduplicated: true,
            filePath: this.blobPath(row.sha256, row.ext),
            createdAt: row.created_at,
        };
    }

    async putBuffer(buffer: Buffer, mimeType: string): Promise<CasBlobRecord> {
        const cleanMime = mimeType.split(";")[0]?.trim().toLowerCase() || "application/octet-stream";
        const ext = MIME_TO_EXT[cleanMime] ?? "bin";
        const sha256 = createHash("sha256").update(buffer).digest("hex");
        const existing = this.getBlob(sha256);
        if (existing) {
            // Confirm file exists on disk; rewrite if missing
            try {
                await stat(existing.filePath);
                this.studioDb.db.prepare("UPDATE cas_blobs SET ref_count = ref_count + 1 WHERE sha256 = ?").run(sha256);
                return existing;
            } catch {
                // Fall through to restore blob file
            }
        }

        const dest = this.blobPath(sha256, ext);
        await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
        const tmp = `${dest}.${randomUUID()}.tmp`;
        try {
            await writeFile(tmp, buffer, { mode: 0o600 });
            await rename(tmp, dest);
        } finally {
            await rm(tmp, { force: true }).catch(() => undefined);
        }

        const now = new Date().toISOString();
        this.studioDb.db
            .prepare(
                `INSERT INTO cas_blobs (sha256, mime_type, ext, size_bytes, ref_count, created_at)
                 VALUES (?, ?, ?, ?, 1, ?)
                 ON CONFLICT(sha256) DO UPDATE SET ref_count = ref_count + 1`,
            )
            .run(sha256, cleanMime, ext, buffer.length, now);

        return {
            sha256,
            mimeType: cleanMime,
            ext,
            sizeBytes: buffer.length,
            deduplicated: Boolean(existing),
            filePath: dest,
            createdAt: existing?.createdAt ?? now,
        };
    }

    async putStream(source: Readable, mimeType: string): Promise<CasBlobRecord> {
        const cleanMime = mimeType.split(";")[0]?.trim().toLowerCase() || "application/octet-stream";
        const ext = MIME_TO_EXT[cleanMime] ?? "bin";
        await mkdir(this.casDir, { recursive: true, mode: 0o700 });
        const tmp = path.join(this.casDir, `upload-${randomUUID()}.tmp`);
        const hash = createHash("sha256");
        let sizeBytes = 0;

        try {
            const ws = createWriteStream(tmp, { mode: 0o600 });
            source.on("data", (chunk: Buffer) => {
                hash.update(chunk);
                sizeBytes += chunk.length;
            });
            await pipeline(source, ws);
            const sha256 = hash.digest("hex");
            const existing = this.getBlob(sha256);
            if (existing) {
                try {
                    await stat(existing.filePath);
                    await rm(tmp, { force: true });
                    this.studioDb.db.prepare("UPDATE cas_blobs SET ref_count = ref_count + 1 WHERE sha256 = ?").run(sha256);
                    return existing;
                } catch {
                    // Restore missing file
                }
            }
            const dest = this.blobPath(sha256, ext);
            await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
            await rename(tmp, dest);
            const now = new Date().toISOString();
            this.studioDb.db
                .prepare(
                    `INSERT INTO cas_blobs (sha256, mime_type, ext, size_bytes, ref_count, created_at)
                     VALUES (?, ?, ?, ?, 1, ?)
                     ON CONFLICT(sha256) DO UPDATE SET ref_count = ref_count + 1`,
                )
                .run(sha256, cleanMime, ext, sizeBytes, now);

            return {
                sha256,
                mimeType: cleanMime,
                ext,
                sizeBytes,
                deduplicated: Boolean(existing),
                filePath: dest,
                createdAt: existing?.createdAt ?? now,
            };
        } catch (error) {
            await rm(tmp, { force: true }).catch(() => undefined);
            throw error;
        }
    }

    async putFile(filePath: string, mimeType: string): Promise<CasBlobRecord> {
        return this.putStream(createReadStream(filePath), mimeType);
    }

    async openBlobHandle(sha256: string) {
        const blob = this.getBlob(sha256);
        if (!blob) return null;
        return {
            handle: await open(blob.filePath, "r"),
            mime: blob.mimeType,
            sizeBytes: blob.sizeBytes,
            filePath: blob.filePath,
        };
    }

    getStats() {
        const row = this.studioDb.db
            .prepare("SELECT COUNT(*) AS uniqueBlobs, COALESCE(SUM(size_bytes), 0) AS uniqueBytes, COALESCE(SUM(ref_count), 0) AS totalRefs FROM cas_blobs")
            .get() as { uniqueBlobs: number; uniqueBytes: number; totalRefs: number };
        return {
            uniqueBlobs: Number(row?.uniqueBlobs ?? 0),
            uniqueBytes: Number(row?.uniqueBytes ?? 0),
            totalRefs: Number(row?.totalRefs ?? 0),
            dedupedRefs: Math.max(0, Number(row?.totalRefs ?? 0) - Number(row?.uniqueBlobs ?? 0)),
        };
    }
}
