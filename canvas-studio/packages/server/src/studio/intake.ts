import { randomUUID } from "node:crypto";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { FsStorage } from "../storage/fs-storage.js";
import type { StudioAssetCategory, StudioAssetRecord, StudioAssetService } from "./assets.js";
import type { SoundChannelService } from "./audio.js";
import type {
    AgentOrchestratorService,
    AgentPipelineRecord,
    PipelineAssetPlan,
    PipelineGates,
    PipelineScript,
} from "./orchestrator.js";
import type { StoryboardService, StoryboardShotRecord, StudioProjectRecord } from "./storyboard.js";
import { buildCharacterProfileDraft, type CharacterProfileFields, type CharacterViewRef } from "./characters.js";

/** 导入解析出的角色条目：只给结构化设定卡草稿，不再用「电影级角色定妆照…面部特征稳定」这类泛化描述盲生 */
export type IntakeCharacterDraft = {
    name: string;
    role: string;
    visualPrompt: string;
    assetId?: string;
    mainAssetId?: string;
    locked?: boolean;
    profile?: CharacterProfileFields;
    profileConfirmed?: boolean;
    profileLocked?: boolean;
    profileDraft?: boolean;
    views?: CharacterViewRef[];
};

export type IntakeMode = "idea" | "script" | "storyboard" | "assets" | "project_zip";

export interface IntakeFileInput {
    filename: string;
    mimeType?: string;
    buffer: Buffer;
}

export interface IntakeRequestInput {
    text?: string;
    projectId?: string;
    title?: string;
    aspectRatio?: "9:16" | "16:9" | "1:1";
    modeHint?: IntakeMode;
    files?: IntakeFileInput[];
}

export interface IntakeConfirmationAction {
    type: "approve_gate" | "generate_casting" | "run_images" | "run_videos" | "assemble_video";
    label: string;
    gate?: keyof PipelineGates;
    secondaryLabel?: string;
    secondaryType?: "approve_gate" | "generate_casting" | "run_images" | "run_videos" | "assemble_video";
    secondaryGate?: keyof PipelineGates;
}

export interface IntakeConfirmationCard {
    title: string;
    description: string;
    highlights: string[];
    thumbnails: Array<{
        assetId: string;
        name: string;
        url: string;
        category: StudioAssetCategory;
        mimeType: string;
    }>;
    action: IntakeConfirmationAction;
}

export interface IntakeResult {
    mode: IntakeMode;
    modeLabel: string;
    resumedStage: 1 | 2 | 3 | 4 | 5;
    resumedStageLabel: string;
    project: StudioProjectRecord;
    pipeline: AgentPipelineRecord;
    shots: StoryboardShotRecord[];
    ingestedAssets: StudioAssetRecord[];
    skippedFiles: Array<{ filename: string; reason: string }>;
    summary: string;
    confirmationCard: IntakeConfirmationCard;
}

export class IntakeSecurityError extends Error {
    constructor(
        readonly code: "ZIP_SLIP_REJECTED" | "ZIP_BOMB_REJECTED" | "ZIP_INVALID" | "EMPTY_INTAKE",
        message: string,
    ) {
        super(message);
        this.name = "IntakeSecurityError";
    }
}

export interface ExtractedZipEntry {
    path: string;
    filename: string;
    buffer: Buffer;
}

const MAX_ZIP_ENTRIES = 200;
const MAX_ZIP_SINGLE_FILE_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 120 * 1024 * 1024;

const TEXT_EXTS = new Set([".txt", ".md"]);
const STRUCTURED_EXTS = new Set([".json", ".csv"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a"]);

const MIME_BY_EXT: Record<string, string> = {
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
    ".csv": "text/csv",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".zip": "application/zip",
};

const MODE_LABELS: Record<IntakeMode, string> = {
    idea: "一句话创意",
    script: "现成大纲/剧本",
    storyboard: "现成分镜表",
    assets: "现成素材",
    project_zip: "打包项目 (.zip)",
};

const STAGE_LABELS: Record<1 | 2 | 3 | 4 | 5, string> = {
    1: "1. 剧本",
    2: "2. 角色定妆",
    3: "3. 分镜图",
    4: "4. 分镜视频",
    5: "5. 混音成片",
};

function getExt(filename: string): string {
    return path.extname(filename.trim()).toLowerCase();
}

function guessMime(filename: string, provided?: string): string {
    const ext = getExt(filename);
    if (ext && MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
    if (provided && provided !== "application/octet-stream") return provided.split(";")[0].trim();
    return "application/octet-stream";
}

function validateSafeZipEntryPath(rawPath: string): string {
    if (!rawPath || rawPath.includes("\0")) {
        throw new IntakeSecurityError("ZIP_SLIP_REJECTED", `压缩包包含非法路径（空字符）：${rawPath}`);
    }
    const unixPath = rawPath.replace(/\\/g, "/");
    if (unixPath.startsWith("/") || /^[a-zA-Z]:/.test(unixPath)) {
        throw new IntakeSecurityError("ZIP_SLIP_REJECTED", `拒绝绝对路径压缩条目（Zip-Slip 防护）：${rawPath}`);
    }
    const parts = unixPath.split("/");
    if (parts.some((seg) => seg === "..")) {
        throw new IntakeSecurityError("ZIP_SLIP_REJECTED", `拒绝目录穿越压缩条目（Zip-Slip 防护）：${rawPath}`);
    }
    const normalized = path.posix.normalize(unixPath);
    if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
        throw new IntakeSecurityError("ZIP_SLIP_REJECTED", `拒绝越界路径压缩条目（Zip-Slip 防护）：${rawPath}`);
    }
    return normalized;
}

/**
 * 纯 Node 安全 ZIP 解压器：严格校验 Zip-Slip 目录穿越、符号链接与解压体积上限（Zip-Bomb 防护）。
 */
export function extractZipSafely(zipBuffer: Buffer): ExtractedZipEntry[] {
    if (zipBuffer.length < 22) {
        throw new IntakeSecurityError("ZIP_INVALID", "ZIP 文件头不完整或已损坏。");
    }

    // 从末尾向前查找 End of Central Directory (0x06054b50)
    const minOffset = Math.max(0, zipBuffer.length - 65557);
    let eocdOffset = -1;
    for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
        if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset < 0) {
        throw new IntakeSecurityError("ZIP_INVALID", "无效的 ZIP 压缩包：未找到中央目录索引。");
    }

    const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
    const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
    const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

    if (totalEntries > MAX_ZIP_ENTRIES) {
        throw new IntakeSecurityError(
            "ZIP_BOMB_REJECTED",
            `压缩包文件数量超过安全上限（${totalEntries} > ${MAX_ZIP_ENTRIES}）。`,
        );
    }
    if (cdOffset + cdSize > zipBuffer.length) {
        throw new IntakeSecurityError("ZIP_INVALID", "ZIP 中央目录偏移越界。");
    }

    const results: ExtractedZipEntry[] = [];
    let cursor = cdOffset;
    let totalUncompressed = 0;

    for (let idx = 0; idx < totalEntries; idx += 1) {
        if (cursor + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
            throw new IntakeSecurityError("ZIP_INVALID", `ZIP 中央目录第 ${idx + 1} 项签名无效。`);
        }

        const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
        const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
        const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
        const fileNameLen = zipBuffer.readUInt16LE(cursor + 28);
        const extraLen = zipBuffer.readUInt16LE(cursor + 30);
        const commentLen = zipBuffer.readUInt16LE(cursor + 32);
        const externalAttr = zipBuffer.readUInt32LE(cursor + 38);
        const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

        const rawName = zipBuffer.subarray(cursor + 46, cursor + 46 + fileNameLen).toString("utf8");
        cursor += 46 + fileNameLen + extraLen + commentLen;

        // 先进行路径安全检查（包括目录项也要防穿越）
        const safePath = validateSafeZipEntryPath(rawName);

        // 拒绝 Unix 符号链接 (0o120000)
        const unixMode = (externalAttr >>> 16) & 0o170000;
        if (unixMode === 0o120000) {
            throw new IntakeSecurityError("ZIP_SLIP_REJECTED", `拒绝压缩包内符号链接条目：${rawName}`);
        }

        // 跳过目录条目与 macOS 系统隐藏索引
        if (rawName.endsWith("/") || safePath === "." || safePath.startsWith("__MACOSX/") || path.posix.basename(safePath) === ".DS_Store") {
            continue;
        }

        if (uncompressedSize > MAX_ZIP_SINGLE_FILE_BYTES) {
            throw new IntakeSecurityError("ZIP_BOMB_REJECTED", `单文件解压体积超限（>50MB）：${safePath}`);
        }

        if (localHeaderOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
            throw new IntakeSecurityError("ZIP_INVALID", `ZIP 本地文件头无效：${safePath}`);
        }

        const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
        const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
        const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd > zipBuffer.length) {
            throw new IntakeSecurityError("ZIP_INVALID", `ZIP 文件数据区越界：${safePath}`);
        }

        const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
        let fileBuf: Buffer;
        if (compressionMethod === 0) {
            fileBuf = Buffer.from(compressedSlice);
        } else if (compressionMethod === 8) {
            fileBuf = inflateRawSync(compressedSlice, { maxOutputLength: MAX_ZIP_SINGLE_FILE_BYTES });
        } else {
            throw new IntakeSecurityError("ZIP_INVALID", `不支持的 ZIP 压缩算法 (${compressionMethod})：${safePath}`);
        }

        totalUncompressed += fileBuf.length;
        if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
            throw new IntakeSecurityError("ZIP_BOMB_REJECTED", "ZIP 解压总体积超过安全上限（120MB）。");
        }

        results.push({
            path: safePath,
            filename: path.posix.basename(safePath),
            buffer: fileBuf,
        });
    }

    return results;
}

function crc32(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
        crc ^= buf[i];
        for (let j = 0; j < 8; j += 1) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/** 轻量标准 ZIP 打包工具（供测试和导出使用，支持原样写入任意路径以验证 Zip-Slip 拦截） */
export function buildZipBuffer(entries: Array<{ path: string; content: Buffer | string; compress?: boolean }>): Buffer {
    const localChunks: Buffer[] = [];
    const cdChunks: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.path, "utf8");
        const rawData = typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : entry.content;
        const useDeflate = entry.compress !== false && rawData.length > 0;
        const compData = useDeflate ? deflateRawSync(rawData) : rawData;
        const method = useDeflate ? 8 : 0;
        const checksum = crc32(rawData);

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
        localHeader.writeUInt16LE(method, 8);
        localHeader.writeUInt32LE(checksum, 14);
        localHeader.writeUInt32LE(compData.length, 18);
        localHeader.writeUInt32LE(rawData.length, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);

        localChunks.push(localHeader, nameBuf, compData);

        const cdHeader = Buffer.alloc(46);
        cdHeader.writeUInt32LE(0x02014b50, 0);
        cdHeader.writeUInt16LE(20, 4);
        cdHeader.writeUInt16LE(20, 6);
        cdHeader.writeUInt16LE(0x0800, 8);
        cdHeader.writeUInt16LE(method, 10);
        cdHeader.writeUInt32LE(checksum, 16);
        cdHeader.writeUInt32LE(compData.length, 20);
        cdHeader.writeUInt32LE(rawData.length, 24);
        cdHeader.writeUInt16LE(nameBuf.length, 28);
        cdHeader.writeUInt16LE(0, 30);
        cdHeader.writeUInt16LE(0, 32);
        cdHeader.writeUInt32LE(offset, 42);

        cdChunks.push(cdHeader, nameBuf);
        offset += localHeader.length + nameBuf.length + compData.length;
    }

    const cdBuffer = Buffer.concat(cdChunks);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuffer.length, 12);
    eocd.writeUInt32LE(offset, 16);

    return Buffer.concat([...localChunks, cdBuffer, eocd]);
}

interface ParsedShotSpec {
    episode: number;
    scene: number;
    shot: number;
    title: string;
    prompt: string;
    dialogue: string;
    camera: string;
    durationSec: number;
}

function parseCsvRows(raw: string): string[][] {
    const text = raw.replace(/^\uFEFF/, "");
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = "";
    let inQuotes = false;

    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (inQuotes) {
            if (ch === '"' && text[i + 1] === '"') {
                cell += '"';
                i += 1;
            } else if (ch === '"') {
                inQuotes = false;
            } else {
                cell += ch;
            }
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ",") {
            row.push(cell.trim());
            cell = "";
        } else if (ch === "\n" || ch === "\r") {
            if (ch === "\r" && text[i + 1] === "\n") i += 1;
            row.push(cell.trim());
            if (row.some((c) => c.length > 0)) rows.push(row);
            row = [];
            cell = "";
        } else {
            cell += ch;
        }
    }
    row.push(cell.trim());
    if (row.some((c) => c.length > 0)) rows.push(row);
    return rows;
}

function parseDurationNumber(val: unknown, fallback = 5): number {
    if (typeof val === "number" && Number.isFinite(val)) return Math.max(1, Math.min(30, val));
    if (typeof val === "string") {
        const m = val.match(/(\d+(?:\.\d+)?)/);
        if (m) return Math.max(1, Math.min(30, Number(m[1])));
    }
    return fallback;
}

function mapRawShotObject(item: Record<string, unknown>, idx: number): ParsedShotSpec | null {
    const pick = (...keys: string[]): unknown => {
        for (const k of keys) {
            if (item[k] !== undefined && item[k] !== null && String(item[k]).trim() !== "") return item[k];
        }
        return undefined;
    };
    const prompt = String(pick("prompt", "visualPrompt", "visual_prompt", "画面", "提示词", "画面描述", "description", "action") ?? "").trim();
    const title = String(pick("title", "标题", "镜名", "镜头标题", "scene_name", "name") ?? "").trim();
    const dialogue = String(pick("dialogue", "台词", "对白", "旁白", "lines") ?? "").trim();
    if (!prompt && !title && !dialogue) return null;

    const camera = String(pick("camera", "景别", "运镜", "镜头", "shot_type") ?? "中景 · 35mm").trim();
    const episode = Math.max(1, Number(pick("episode", "集", "集数") ?? 1) || 1);
    const scene = Math.max(1, Number(pick("scene", "场", "场号") ?? 1) || 1);
    const shot = Math.max(1, Number(pick("shot", "镜", "镜号", "序号", "index") ?? idx + 1) || idx + 1);
    const durationSec = parseDurationNumber(pick("durationSec", "duration_sec", "duration", "时长", "秒"), 5);

    return {
        episode,
        scene,
        shot,
        title: title || `镜 ${shot} · ${(prompt || dialogue).slice(0, 14)}`,
        prompt: prompt || `${title}，${dialogue}`.trim(),
        dialogue,
        camera,
        durationSec,
    };
}

export function parseStoryboardJson(raw: string): {
    title?: string;
    logline?: string;
    shots: ParsedShotSpec[];
    characters: IntakeCharacterDraft[];
    scenes: Array<{ name: string; lighting: string; visualPrompt: string }>;
} {
    const data = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown;
    let rawShots: unknown[] = [];
    let title: string | undefined;
    let logline: string | undefined;
    const characters: IntakeCharacterDraft[] = [];
    const scenes: Array<{ name: string; lighting: string; visualPrompt: string }> = [];

    if (Array.isArray(data)) {
        rawShots = data;
    } else if (data && typeof data === "object") {
        const obj = data as Record<string, unknown>;
        if (typeof obj.title === "string") title = obj.title.trim();
        if (typeof obj.logline === "string") logline = obj.logline.trim();
        if (Array.isArray(obj.shots)) rawShots = obj.shots;
        else if (Array.isArray(obj.storyboard)) rawShots = obj.storyboard;
        else if (Array.isArray(obj.items)) rawShots = obj.items;
        if (Array.isArray(obj.characters)) {
            for (const c of obj.characters) {
                if (c && typeof c === "object") {
                    const co = c as Record<string, unknown>;
                    const name = String(co.name ?? co["姓名"] ?? co["角色"] ?? "").trim();
                    if (name) {
                        const role = String(co.role ?? co["定位"] ?? "主要角色");
                        const providedAppearance = String(co.visualPrompt ?? co.description ?? co["外貌"] ?? "").trim();
                        const profile = buildCharacterProfileDraft(name, role);
                        // 若结构化 JSON 里直接给了外观描述，填入「气质/标志物」提示用户核对，不直接当定稿
                        characters.push({
                            name,
                            role,
                            visualPrompt: "待补全结构化设定卡（请补全 8 项设定并确认后再生图）",
                            profile: providedAppearance ? { ...profile, temperament: `（待确认）${providedAppearance.slice(0, 120)}` } : profile,
                            profileConfirmed: false,
                            profileLocked: false,
                            profileDraft: true,
                            views: [],
                        });
                    }
                }
            }
        }
        if (Array.isArray(obj.scenes)) {
            for (const s of obj.scenes) {
                if (s && typeof s === "object") {
                    const so = s as Record<string, unknown>;
                    const name = String(so.name ?? so["场景"] ?? "").trim();
                    if (name) {
                        scenes.push({
                            name,
                            lighting: String(so.lighting ?? "电影冷暖对比光"),
                            visualPrompt: String(so.visualPrompt ?? so.description ?? `电影概念场景设定图，${name}`),
                        });
                    }
                }
            }
        }
    }

    const shots = rawShots
        .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
        .map((r, idx) => mapRawShotObject(r, idx))
        .filter((s): s is ParsedShotSpec => Boolean(s));

    return { title, logline, shots, characters, scenes };
}

export function parseStoryboardCsv(raw: string): ParsedShotSpec[] {
    const rows = parseCsvRows(raw);
    if (rows.length < 2) return [];
    const headers = rows[0].map((h) => h.trim().toLowerCase());
    const shots: ParsedShotSpec[] = [];
    for (let i = 1; i < rows.length; i += 1) {
        const obj: Record<string, string> = {};
        for (let c = 0; c < headers.length; c += 1) {
            obj[headers[c]] = rows[i][c] ?? "";
        }
        const mapped = mapRawShotObject(obj, i - 1);
        if (mapped) shots.push(mapped);
    }
    return shots;
}

export function parseStoryboardText(raw: string): ParsedShotSpec[] {
    const lines = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

    // 优先检测 Markdown 表格
    const tableLines = lines.filter((l) => l.startsWith("|") && l.endsWith("|"));
    if (tableLines.length >= 3) {
        const parsePipe = (line: string) =>
            line
                .slice(1, -1)
                .split("|")
                .map((s) => s.trim());
        const headers = parsePipe(tableLines[0]).map((h) => h.toLowerCase());
        const dataRows = tableLines.slice(2);
        const tableShots: ParsedShotSpec[] = [];
        for (let i = 0; i < dataRows.length; i += 1) {
            const cells = parsePipe(dataRows[i]);
            const obj: Record<string, string> = {};
            headers.forEach((h, idx) => {
                obj[h] = cells[idx] ?? "";
            });
            const mapped = mapRawShotObject(obj, i);
            if (mapped) tableShots.push(mapped);
        }
        if (tableShots.length >= 2) return tableShots;
    }

    // 其次检测编号分镜行：镜1 / 分镜1 / Shot 1 / S1-1 / 1. 【...】
    const shotLineRegex = /^(?:分镜|镜|镜头|shot|s\d+[-_]?)\s*(\d+)\s*[:：.\-—\s]+(.+)$/i;
    const numberedLineRegex = /^(\d{1,2})[.、)]\s*(.+)$/;

    const matched: Array<{ num: number; body: string; explicit: boolean }> = [];
    for (const line of lines) {
        const m1 = line.match(shotLineRegex);
        if (m1) {
            matched.push({ num: Number(m1[1]), body: m1[2].trim(), explicit: true });
            continue;
        }
        const m2 = line.match(numberedLineRegex);
        if (m2) {
            const body = m2[2].trim();
            if (/景别|运镜|特写|中景|远景|近景|全景|航拍|推镜|跟拍|台词|画面|提示词|秒|s\b|【/i.test(body)) {
                matched.push({ num: Number(m2[1]), body, explicit: false });
            }
        }
    }

    if (matched.length < 2) return [];

    return matched.map((entry, idx) => {
        const body = entry.body;
        const dialogueMatch = body.match(/(?:台词|对白|旁白)\s*[:：]\s*([^|；;]+)/);
        const cameraMatch = body.match(/(?:景别|运镜|镜头)\s*[:：]\s*([^|；;，,]+)/);
        const durMatch = body.match(/(\d+(?:\.\d+)?)\s*(?:秒|s\b)/i);
        const bracketTitle = body.match(/【([^】]+)】/);
        const cleanPrompt = body
            .replace(/(?:台词|对白|旁白)\s*[:：]\s*[^|；;]+/g, "")
            .replace(/(?:景别|运镜|镜头)\s*[:：]\s*[^|；;，,]+/g, "")
            .replace(/【[^】]+】/g, "")
            .replace(/^[\s|｜\-—:：]+|[\s|｜\-—:：]+$/g, "")
            .trim();

        return {
            episode: 1,
            scene: Math.floor(idx / 3) + 1,
            shot: entry.num || idx + 1,
            title: bracketTitle?.[1]?.trim() || `镜 ${entry.num || idx + 1} · ${(cleanPrompt || body).slice(0, 14)}`,
            prompt: cleanPrompt || body,
            dialogue: dialogueMatch?.[1]?.trim() || "",
            camera: cameraMatch?.[1]?.trim() || "中景 · 35mm",
            durationSec: durMatch ? parseDurationNumber(durMatch[1], 5) : 5,
        };
    });
}

function parseScriptText(raw: string, fallbackTitle?: string): {
    title: string;
    script: PipelineScript;
    characters: IntakeCharacterDraft[];
    scenes: Array<{ name: string; lighting: string; visualPrompt: string }>;
    shots: ParsedShotSpec[];
} {
    const clean = raw.replace(/^\uFEFF/, "").trim();
    const lines = clean
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

    // 提取标题
    let title = fallbackTitle?.trim() || "";
    const headingMatch = lines[0]?.match(/^#+\s*(.+)$/);
    const bookTitleMatch = clean.match(/《([^》]{2,32})》/);
    if (!title) {
        if (headingMatch) title = headingMatch[1].trim();
        else if (bookTitleMatch) title = bookTitleMatch[1].trim();
        else title = lines[0].slice(0, 22);
    }

    // 提取角色
    const charNames = new Set<string>();
    for (const line of lines) {
        const roleList = line.match(/^(?:角色|人物|主角|人物表)\s*[:：]\s*(.+)$/);
        if (roleList) {
            roleList[1]
                .split(/[、,，/｜|]+/)
                .map((s) => s.replace(/[（(][^）)]*[）)]/g, "").trim())
                .filter((s) => s.length >= 2 && s.length <= 10)
                .forEach((n) => charNames.add(n));
        }
        const speaker = line.match(/^([\u4e00-\u9fa5A-Za-z]{2,6})\s*[:：]\s*[「“"『]/);
        if (speaker && !["场景", "第一场", "第二场", "第三场", "旁白", "提示", "备注", "镜头", "画面", "台词"].includes(speaker[1])) {
            charNames.add(speaker[1]);
        }
    }
    if (charNames.size === 0) {
        charNames.add("林晚");
        charNames.add("陈默");
    }

    // 提取场景
    const sceneNames = new Set<string>();
    for (const line of lines) {
        const sc = line.match(/^(?:第[一二三四五六七八九十\d]+场|场\s*\d+|场景\s*\d*)\s*[:：.\-—\s]*(.+)$/);
        if (sc && sc[1].trim().length >= 2) {
            sceneNames.add(sc[1].trim().slice(0, 24));
        }
    }
    if (sceneNames.size === 0) {
        sceneNames.add("主场景 · 氛围空间");
    }

    const paragraphs = clean
        .split(/\n\s*\n+/)
        .map((p) => p.replace(/^#+\s*/gm, "").trim())
        .filter((p) => p.length >= 6);
    const beatSources = paragraphs.length >= 2 ? paragraphs.slice(0, 6) : lines.slice(0, 6);

    const lead = [...charNames][0] ?? "主角";
    const beats = beatSources.map((para, idx) => {
        const firstLine = para.split("\n")[0].trim();
        const dlg = para.match(/[「“"『]([^」”"』]{2,60})[」”"』]/);
        return {
            scene: Math.floor(idx / 2) + 1,
            heading: `第 ${idx + 1} 场 · ${firstLine.slice(0, 16)}`,
            action: para.replace(/\s+/g, " ").slice(0, 220),
            dialogue: dlg ? `${lead}：「${dlg[1]}」` : "",
        };
    });

    const characters = [...charNames].slice(0, 5).map((name, idx) => ({
        name,
        role: idx === 0 ? "主角" : "核心角色",
        // 剧本里只有角色名、没有外观时：给结构化草稿让用户补全确认，确认前不生成定妆
        visualPrompt: "待补全结构化设定卡（请补全 8 项设定并确认后再生图）",
        profile: buildCharacterProfileDraft(name, idx === 0 ? "主角" : "核心角色"),
        profileConfirmed: false,
        profileLocked: false,
        profileDraft: true,
        views: [],
    }));

    const scenes = [...sceneNames].slice(0, 4).map((name) => ({
        name,
        lighting: "电影级层次光影",
        visualPrompt: `电影级场景概念设定图，${name}，出自《${title}》，纵深构图与电影色彩`,
    }));

    const shots: ParsedShotSpec[] = beats.map((b, idx) => ({
        episode: 1,
        scene: b.scene,
        shot: idx + 1,
        title: b.heading,
        prompt: `电影级分镜画面，@Image1 ${lead}，${b.action}`,
        dialogue: b.dialogue,
        camera: idx === 0 ? "低机位缓推 · 35mm" : idx % 2 === 1 ? "特写浅景深 · 85mm" : "中景过肩 · 50mm",
        durationSec: 5,
    }));

    const script: PipelineScript = {
        title,
        logline: clean.slice(0, 160).replace(/\s+/g, " "),
        episodeNumber: 1,
        synopsis: clean.slice(0, 420),
        beats,
    };

    return { title, script, characters, scenes, shots };
}

function classifyMediaCategory(relPath: string, mimeType: string, mode: IntakeMode, hasStoryboard: boolean): StudioAssetCategory {
    const lower = relPath.toLowerCase();
    if (mimeType.startsWith("video/")) {
        if (/(?:final|export|成片|成品|master|output)/.test(lower)) return "final_video";
        return "video";
    }
    if (mimeType.startsWith("audio/")) {
        if (/(?:voice|vocal|dub|配音|人声|台词|tts)/.test(lower)) return "voice";
        if (/(?:sfx|effect|音效)/.test(lower)) return "sfx";
        if (/(?:amb|ambience|环境|雨声|风声)/.test(lower)) return "ambience";
        return "bgm";
    }
    if (mimeType.startsWith("image/")) {
        if (/(?:char|character|cast|角色|定妆|人物|主角|portrait)/.test(lower)) return "character";
        if (/(?:scene|bg|background|env|场景|背景|概念)/.test(lower)) return "scene";
        if (/(?:prop|道具)/.test(lower)) return "prop";
        if (/(?:shot|storyboard|frame|分镜|镜\d|s\d+)/.test(lower)) return "image";
        // 纯素材投放且暂无分镜时默认按角色定妆入库，方便在第 2 步直接锁版
        if (mode === "assets" && !hasStoryboard) return "character";
        return "image";
    }
    return "image";
}

function cleanDisplayName(filename: string): string {
    const base = path.posix.basename(filename, path.posix.extname(filename));
    return base.replace(/[_-]+/g, " ").trim() || filename;
}

function extractShotIndexHint(relPath: string): number | null {
    const base = path.posix.basename(relPath, path.posix.extname(relPath));
    const m = base.match(/(?:shot|镜|s\d+[-_]?|ep\d+[-_]?s\d+[-_]?)(\d{1,3})/i) ?? base.match(/(?:^|[-_])(\d{1,2})$/);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n >= 1 ? n : null;
}

export class StudioIntakeService {
    constructor(
        private readonly storage: FsStorage,
        private readonly assets: StudioAssetService,
        private readonly storyboard: StoryboardService,
        private readonly orchestrator: AgentOrchestratorService,
        private readonly audio: SoundChannelService,
    ) {}

    async processIntake(input: IntakeRequestInput): Promise<IntakeResult> {
        const text = (input.text ?? "").trim();
        const rawFiles = input.files ?? [];
        const aspectRatio = input.aspectRatio ?? "9:16";

        if (!text && rawFiles.length === 0) {
            throw new IntakeSecurityError("EMPTY_INTAKE", "请输入创意/剧本/分镜内容，或拖入素材/项目压缩包。");
        }

        // 1. 展开 ZIP 并统一收集文件（含严格 Zip-Slip / Zip-Bomb 校验）
        const expandedFiles: Array<{ relPath: string; filename: string; mimeType: string; buffer: Buffer }> = [];
        const skippedFiles: Array<{ filename: string; reason: string }> = [];
        let hasZip = false;
        let zipTitleHint: string | undefined;

        for (const f of rawFiles) {
            const ext = getExt(f.filename);
            const mime = guessMime(f.filename, f.mimeType);
            if (ext === ".zip" || mime === "application/zip" || mime === "application/x-zip-compressed") {
                hasZip = true;
                if (!zipTitleHint) zipTitleHint = cleanDisplayName(f.filename);
                const extracted = extractZipSafely(f.buffer);
                for (const entry of extracted) {
                    expandedFiles.push({
                        relPath: entry.path,
                        filename: entry.filename,
                        mimeType: guessMime(entry.filename),
                        buffer: entry.buffer,
                    });
                }
            } else {
                expandedFiles.push({
                    relPath: f.filename,
                    filename: path.posix.basename(f.filename),
                    mimeType: mime,
                    buffer: f.buffer,
                });
            }
        }

        // 2. 分拣文本/结构化分镜/媒体文件
        const textDocs: Array<{ relPath: string; content: string }> = [];
        const structuredDocs: Array<{ relPath: string; ext: string; content: string }> = [];
        const mediaFiles: Array<{ relPath: string; filename: string; mimeType: string; buffer: Buffer }> = [];

        for (const ef of expandedFiles) {
            const ext = getExt(ef.filename);
            if (TEXT_EXTS.has(ext)) {
                textDocs.push({ relPath: ef.relPath, content: ef.buffer.toString("utf8") });
            } else if (STRUCTURED_EXTS.has(ext)) {
                structuredDocs.push({ relPath: ef.relPath, ext, content: ef.buffer.toString("utf8") });
            } else if (IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext)) {
                mediaFiles.push(ef);
            } else {
                skippedFiles.push({ filename: ef.relPath, reason: `暂不支持的文件格式 (${ext || ef.mimeType})` });
            }
        }

        // 3. 解析潜在分镜表与剧本内容
        let parsedShots: ParsedShotSpec[] = [];
        let jsonTitleHint: string | undefined;
        let jsonLoglineHint: string | undefined;
        const extraChars: IntakeCharacterDraft[] = [];
        const extraScenes: Array<{ name: string; lighting: string; visualPrompt: string }> = [];

        for (const doc of structuredDocs) {
            try {
                if (doc.ext === ".json") {
                    const parsed = parseStoryboardJson(doc.content);
                    if (parsed.title) jsonTitleHint = parsed.title;
                    if (parsed.logline) jsonLoglineHint = parsed.logline;
                    extraChars.push(...parsed.characters);
                    extraScenes.push(...parsed.scenes);
                    if (parsed.shots.length > 0) parsedShots.push(...parsed.shots);
                } else if (doc.ext === ".csv") {
                    const csvShots = parseStoryboardCsv(doc.content);
                    if (csvShots.length > 0) parsedShots.push(...csvShots);
                }
            } catch {
                skippedFiles.push({ filename: doc.relPath, reason: "结构化分镜文件解析失败，已跳过" });
            }
        }

        const combinedScriptParts: string[] = [];
        for (const td of textDocs) {
            const textShots = parseStoryboardText(td.content);
            if (textShots.length >= 2 && parsedShots.length === 0) {
                parsedShots.push(...textShots);
            } else if (td.content.trim()) {
                combinedScriptParts.push(td.content.trim());
            }
        }

        const textParsedShots = text ? parseStoryboardText(text) : [];
        if (textParsedShots.length >= 2 && parsedShots.length === 0) {
            parsedShots = textParsedShots;
        }

        // 4. 智能识别 5 种模式
        const hasStructuredStoryboard = parsedShots.length > 0;
        const isLongScriptText =
            text.length >= 100 ||
            text.split(/\n\s*\n+/).filter((p) => p.trim().length > 0).length >= 2 ||
            /(?:第一场|场\s*1|场景\s*[:：]|角色\s*[:：]|大纲|剧本|第[一1]集)/.test(text);

        let mode: IntakeMode;
        if (input.modeHint) {
            mode = input.modeHint;
        } else if (hasZip) {
            mode = "project_zip";
        } else if (hasStructuredStoryboard) {
            mode = "storyboard";
        } else if (mediaFiles.length > 0 && textDocs.length === 0 && !isLongScriptText) {
            mode = "assets";
        } else if (textDocs.length > 0 || isLongScriptText) {
            mode = "script";
        } else {
            mode = "idea";
        }

        // 5. 模式 1：一句话创意 —— 直接走标准 AgentOrchestratorService（停在阶段 1 等待剧本确认）
        if (mode === "idea" && mediaFiles.length === 0) {
            const ideaText = text || "赛博雨夜短剧创意";
            const started = await this.orchestrator.startPipeline({
                projectId: input.projectId,
                title: input.title,
                idea: ideaText,
                aspectRatio,
                shotCount: 4,
            });
            const project = this.storyboard.getProject(started.pipeline.projectId)!;
            const charNames = (started.pipeline.assetPlan?.characters ?? []).map((c) => c.name).join("、");
            return {
                mode: "idea",
                modeLabel: MODE_LABELS.idea,
                resumedStage: 1,
                resumedStageLabel: STAGE_LABELS[1],
                project,
                pipeline: started.pipeline,
                shots: started.shots,
                ingestedAssets: [],
                skippedFiles,
                summary: `已根据你的创意生成《${project.title}》剧本草案、角色设定（${charNames || "2 位角色"}）与 ${started.shots.length} 条分镜。请先确认剧本，再消耗额度生成定妆照。`,
                confirmationCard: {
                    title: `剧本草案已就绪 · 《${project.title}》`,
                    description: started.pipeline.script?.synopsis ?? ideaText,
                    highlights: [
                        `识别模式：${MODE_LABELS.idea}`,
                        `已提取角色：${charNames || "主角 / 关键人物"}`,
                        `草案分镜：${started.shots.length} 镜（可先在中间栏修改）`,
                        `闸门 1 保护中：确认前不消耗任何出图/视频额度`,
                    ],
                    thumbnails: [],
                    action: {
                        type: "approve_gate",
                        gate: "scriptApproved",
                        label: "确认剧本并生成角色定妆",
                    },
                },
            };
        }

        // 6. 获取或创建项目（不覆盖现有资产）
        let project = input.projectId ? this.storyboard.getProject(input.projectId) : null;
        const scriptSourceText = [
            ...combinedScriptParts,
            ...(text && textParsedShots.length < 2 ? [text] : []),
        ]
            .filter(Boolean)
            .join("\n\n");

        const parsedScriptBundle = scriptSourceText
            ? parseScriptText(scriptSourceText, input.title || jsonTitleHint || zipTitleHint)
            : null;

        const resolvedTitle =
            input.title?.trim() ||
            project?.title ||
            jsonTitleHint ||
            parsedScriptBundle?.title ||
            zipTitleHint ||
            (mediaFiles[0] ? `${cleanDisplayName(mediaFiles[0].filename)} 项目` : "新建短剧项目");

        if (!project) {
            project = await this.storyboard.createProject({
                title: resolvedTitle.slice(0, 120),
                logline: (jsonLoglineHint || parsedScriptBundle?.script.logline || text || `通过${MODE_LABELS[mode]}导入`).slice(0, 500),
                aspectRatio,
            });
        }

        // 7. 媒体文件全部入库 CAS（SHA-256 去重，绝不覆盖现有资产）
        const ingestedAssets: StudioAssetRecord[] = [];
        const characterAssets: StudioAssetRecord[] = [];
        const sceneAssets: StudioAssetRecord[] = [];
        const shotImageAssets: Array<{ asset: StudioAssetRecord; indexHint: number | null }> = [];
        const shotVideoAssets: Array<{ asset: StudioAssetRecord; indexHint: number | null }> = [];
        const finalVideoAssets: StudioAssetRecord[] = [];
        const audioAssets: StudioAssetRecord[] = [];

        for (const mf of mediaFiles) {
            const category = classifyMediaCategory(mf.relPath, mf.mimeType, mode, hasStructuredStoryboard);
            const displayName = cleanDisplayName(mf.filename);
            const saved = await this.assets.saveAssetFromBuffer(mf.buffer, mf.mimeType, {
                category,
                name: displayName,
                tags: [`项目:${project.id}`, MODE_LABELS[mode], category],
                licenseStatus: "self_owned",
                sourceNote: `通过智能导入 (${MODE_LABELS[mode]}) 入库：${mf.relPath}`,
                metadata: { projectId: project.id, originalPath: mf.relPath, intakeMode: mode },
            });
            ingestedAssets.push(saved);

            if (category === "character") {
                characterAssets.push(saved);
            } else if (category === "scene") {
                sceneAssets.push(saved);
            } else if (category === "image") {
                shotImageAssets.push({ asset: saved, indexHint: extractShotIndexHint(mf.relPath) });
            } else if (category === "video") {
                shotVideoAssets.push({ asset: saved, indexHint: extractShotIndexHint(mf.relPath) });
            } else if (category === "final_video") {
                finalVideoAssets.push(saved);
            } else if (category === "bgm" || category === "voice" || category === "sfx" || category === "ambience") {
                audioAssets.push(saved);
                try {
                    await this.audio.registerTrack({
                        projectId: project.id,
                        title: displayName,
                        assetId: saved.id,
                        kind: category,
                        mood: "导入音轨",
                        sceneTag: project.title,
                        licenseStatus: "self_owned",
                        sourceAttribution: mf.relPath,
                    });
                } catch {
                    // 音源表写入失败不影响主资产入库
                }
            }
        }

        // 8. 组装/续接分镜表
        const existingShots = this.storyboard.listShots(project.id);
        const episodeNumber = Math.max(1, project.memory.lastEpisodeNumber || 1);

        const lockedCharIds = [
            ...project.memory.characters.map((c) => c.assetId).filter((id): id is string => Boolean(id)),
            ...characterAssets.map((a) => a.id),
        ];
        const primarySceneId = sceneAssets[0]?.id ?? project.memory.scenes[0]?.assetId ?? null;

        let targetShots: StoryboardShotRecord[] = [...existingShots];

        // 若有解析出的分镜表（storyboard 模式 / zip 内含分镜）或剧本拆出的分镜
        const specsToCreate =
            parsedShots.length > 0
                ? parsedShots
                : parsedScriptBundle && existingShots.length === 0
                  ? parsedScriptBundle.shots
                  : [];

        if (specsToCreate.length > 0) {
            const baseOrder = existingShots.length;
            const newlyCreated: StoryboardShotRecord[] = [];
            for (let i = 0; i < specsToCreate.length; i += 1) {
                const sp = specsToCreate[i];
                const shot = await this.storyboard.upsertShot(project.id, {
                    episode: sp.episode || episodeNumber,
                    scene: sp.scene || 1,
                    shot: sp.shot || baseOrder + i + 1,
                    title: sp.title,
                    prompt: sp.prompt,
                    dialogue: sp.dialogue,
                    camera: sp.camera,
                    durationSec: sp.durationSec,
                    aspectRatio,
                    characterAssetIds: lockedCharIds,
                    sceneAssetId: primarySceneId,
                    sortOrder: baseOrder + i,
                });
                newlyCreated.push(shot);
            }
            targetShots = this.storyboard.listShots(project.id);
        }

        // 如果仅导入了视频或分镜图，但项目还没有分镜卡片，自动生成对应分镜卡片并挂载素材
        const mediaShotCount = Math.max(shotVideoAssets.length, shotImageAssets.length);
        if (targetShots.length === 0 && mediaShotCount > 0) {
            for (let i = 0; i < mediaShotCount; i += 1) {
                const vid = shotVideoAssets[i]?.asset;
                const img = shotImageAssets[i]?.asset;
                const shot = await this.storyboard.upsertShot(project.id, {
                    episode: episodeNumber,
                    scene: 1,
                    shot: i + 1,
                    title: vid?.name || img?.name || `导入镜 ${i + 1}`,
                    prompt: text || `由本地素材「${vid?.name || img?.name}」导入的分镜`,
                    dialogue: "",
                    camera: "导入实拍/素材",
                    durationSec: 5,
                    aspectRatio,
                    characterAssetIds: lockedCharIds,
                    sceneAssetId: primarySceneId,
                    imageAssetId: img?.id ?? null,
                    videoAssetId: vid?.id ?? null,
                    status: vid ? "video_ready" : img ? "image_ready" : "pending",
                    sortOrder: i,
                });
                targetShots.push(shot);
            }
        } else if (targetShots.length > 0) {
            // 将导入的分镜图 / 分镜视频按编号或顺序精准挂载到对应分镜，不覆盖已有视频/图片
            for (let i = 0; i < shotImageAssets.length; i += 1) {
                const item = shotImageAssets[i];
                const slot =
                    (item.indexHint ? targetShots.find((s) => s.shot === item.indexHint) : null) ??
                    targetShots.find((s) => !s.imageAssetId) ??
                    targetShots[i % targetShots.length];
                if (slot && !slot.imageAssetId) {
                    const updated = await this.storyboard.upsertShot(project.id, {
                        ...slot,
                        imageAssetId: item.asset.id,
                        status: slot.videoAssetId ? "video_ready" : "image_ready",
                    });
                    targetShots = targetShots.map((s) => (s.id === updated.id ? updated : s));
                }
            }

            for (let i = 0; i < shotVideoAssets.length; i += 1) {
                const item = shotVideoAssets[i];
                const slot =
                    (item.indexHint ? targetShots.find((s) => s.shot === item.indexHint) : null) ??
                    targetShots.find((s) => !s.videoAssetId) ??
                    targetShots[i % targetShots.length];
                if (slot && !slot.videoAssetId) {
                    const updated = await this.storyboard.upsertShot(project.id, {
                        ...slot,
                        videoAssetId: item.asset.id,
                        status: "video_ready",
                    });
                    targetShots = targetShots.map((s) => (s.id === updated.id ? updated : s));
                } else if (slot && slot.videoAssetId) {
                    // 已有视频不覆盖，新增一条分镜承载新上传视频
                    const created = await this.storyboard.upsertShot(project.id, {
                        episode: episodeNumber,
                        scene: slot.scene,
                        shot: targetShots.length + 1,
                        title: item.asset.name,
                        prompt: text || `追加导入视频素材「${item.asset.name}」`,
                        dialogue: "",
                        camera: "导入素材",
                        durationSec: 5,
                        aspectRatio,
                        characterAssetIds: lockedCharIds,
                        sceneAssetId: primarySceneId,
                        videoAssetId: item.asset.id,
                        status: "video_ready",
                        sortOrder: targetShots.length,
                    });
                    targetShots.push(created);
                }
            }

            // 把新导入的角色/场景参考绑定到尚无绑定的分镜
            if (characterAssets.length > 0 || sceneAssets.length > 0) {
                for (const s of targetShots) {
                    const mergedChars = [...new Set([...s.characterAssetIds, ...characterAssets.map((a) => a.id)])];
                    const nextScene = s.sceneAssetId ?? primarySceneId;
                    if (mergedChars.length !== s.characterAssetIds.length || nextScene !== s.sceneAssetId) {
                        const updated = await this.storyboard.upsertShot(project.id, {
                            ...s,
                            characterAssetIds: mergedChars,
                            sceneAssetId: nextScene,
                        });
                        targetShots = targetShots.map((x) => (x.id === updated.id ? updated : x));
                    }
                }
            }
        }

        // 同步双向投影到原生无限画布
        await this.storyboard.syncToCanvas(project.id);

        // 9. 构建角色/场景资产计划并写回项目记忆
        const mergedCharacters: PipelineAssetPlan["characters"] = [];
        const seenCharNames = new Set<string>();

        for (const ca of characterAssets) {
            seenCharNames.add(ca.name);
            mergedCharacters.push({
                name: ca.name,
                role: "已导入定妆",
                visualPrompt: `已导入角色定妆参考：${ca.name}`,
                assetId: ca.id,
                mainAssetId: ca.id,
                locked: ca.locked,
                profile: buildCharacterProfileDraft(ca.name, "已导入定妆"),
                profileConfirmed: false,
                profileLocked: false,
                profileDraft: true,
                views: [],
            });
        }
        for (const mc of project.memory.characters) {
            if (!seenCharNames.has(mc.name)) {
                seenCharNames.add(mc.name);
                mergedCharacters.push({
                    name: mc.name,
                    role: mc.role ?? "项目记忆角色",
                    visualPrompt: mc.description || `待补全结构化设定卡：${mc.name}`,
                    assetId: mc.mainAssetId ?? mc.assetId,
                    mainAssetId: mc.mainAssetId ?? mc.assetId,
                    locked: mc.locked,
                    profile: mc.profile ?? buildCharacterProfileDraft(mc.name, mc.role ?? "项目记忆角色"),
                    profileConfirmed: Boolean(mc.profileConfirmed || mc.profileLocked),
                    profileLocked: Boolean(mc.profileLocked),
                    profileDraft: !(mc.profileConfirmed || mc.profileLocked),
                    views: mc.views ?? [],
                });
            }
        }
        for (const ec of [...extraChars, ...(parsedScriptBundle?.characters ?? [])]) {
            if (!seenCharNames.has(ec.name)) {
                seenCharNames.add(ec.name);
                mergedCharacters.push({
                    ...ec,
                    locked: false,
                    profile: ec.profile ?? buildCharacterProfileDraft(ec.name, ec.role),
                    profileConfirmed: Boolean(ec.profileConfirmed),
                    profileLocked: false,
                    profileDraft: !ec.profileConfirmed,
                    views: ec.views ?? [],
                });
            }
        }
        if (mergedCharacters.length === 0) {
            mergedCharacters.push({
                name: "主角",
                role: "核心角色",
                visualPrompt: "待补全结构化设定卡（请补全 8 项设定并确认后再生图）",
                locked: false,
                profile: buildCharacterProfileDraft("主角", "核心角色"),
                profileConfirmed: false,
                profileLocked: false,
                profileDraft: true,
                views: [],
            });
        }

        const mergedScenes: PipelineAssetPlan["scenes"] = [];
        const seenSceneNames = new Set<string>();
        for (const sa of sceneAssets) {
            seenSceneNames.add(sa.name);
            mergedScenes.push({
                name: sa.name,
                lighting: "导入场景参考",
                visualPrompt: `已导入场景参考图：${sa.name}`,
                assetId: sa.id,
            });
        }
        for (const ms of project.memory.scenes) {
            if (!seenSceneNames.has(ms.name)) {
                seenSceneNames.add(ms.name);
                mergedScenes.push({
                    name: ms.name,
                    lighting: "项目记忆场景",
                    visualPrompt: ms.description,
                    assetId: ms.assetId,
                });
            }
        }
        for (const es of [...extraScenes, ...(parsedScriptBundle?.scenes ?? [])]) {
            if (!seenSceneNames.has(es.name)) {
                seenSceneNames.add(es.name);
                mergedScenes.push(es);
            }
        }

        this.storyboard.updateProjectMemory(project.id, {
            characters: mergedCharacters.map((c) => ({
                name: c.name,
                role: c.role,
                description: c.visualPrompt,
                assetId: c.mainAssetId ?? c.assetId,
                mainAssetId: c.mainAssetId ?? c.assetId,
                locked: Boolean(c.locked),
                profile: c.profile,
                profileConfirmed: Boolean(c.profileConfirmed),
                profileLocked: Boolean(c.profileLocked),
                profileDraft: c.profileDraft ?? !c.profileConfirmed,
                views: c.views ?? [],
            })),
            scenes: mergedScenes.map((s) => ({
                name: s.name,
                description: s.visualPrompt,
                assetId: s.assetId,
            })),
            lastEpisodeNumber: episodeNumber,
        });

        // 10. 精准判定应续接的流水线阶段与闸门状态
        const now = new Date().toISOString();
        const shotsWithVideo = targetShots.filter((s) => Boolean(s.videoAssetId)).length;
        const shotsWithImage = targetShots.filter((s) => Boolean(s.imageAssetId)).length;
        const hasCharacterPhotos = mergedCharacters.some((c) => Boolean(c.assetId));

        let resumedStage: 1 | 2 | 3 | 4 | 5;
        let pipelineStage: AgentPipelineRecord["stage"];
        let gates: PipelineGates;
        let confirmationCard: IntakeConfirmationCard;
        let summary: string;

        const thumbnails = ingestedAssets
            .filter((a) => a.mimeType.startsWith("image/"))
            .slice(0, 6)
            .map((a) => ({
                assetId: a.id,
                name: a.name,
                url: a.url,
                category: a.category,
                mimeType: a.mimeType,
            }));

        if (shotsWithVideo > 0 || finalVideoAssets.length > 0) {
            // 已有视频片段 -> 直达第 5 步：混音成片
            resumedStage = 5;
            pipelineStage = "videos_generated";
            gates = {
                scriptApproved: true,
                scriptApprovedAt: now,
                castingLocked: true,
                castingLockedAt: now,
                storyboardApproved: true,
                storyboardApprovedAt: now,
                renderApproved: true,
                renderApprovedAt: now,
            };
            summary = `已自动识别为「${MODE_LABELS[mode]}」，入库 ${ingestedAssets.length} 个素材（含 ${shotsWithVideo} 条视频片段${audioAssets.length > 0 ? `、${audioAssets.length} 条音轨` : ""}），跳过前置生成步骤，直接续接到第 5 步「混音成片」。`;
            confirmationCard = {
                title: `已直达第 5 步 · 混音成片就绪`,
                description: `检测到 ${shotsWithVideo} 条可用视频片段${audioAssets.length > 0 ? `与 ${audioAssets.length} 条音频轨` : ""}，可直接触发本地 FFmpeg 拼接导出成片。`,
                highlights: [
                    `识别模式：${MODE_LABELS[mode]}`,
                    `视频片段：${shotsWithVideo} 条 · 音轨：${audioAssets.length} 条`,
                    `原有资产均已保留，未发生任何覆盖`,
                ],
                thumbnails,
                action: {
                    type: "assemble_video",
                    label: "确认并一键 FFmpeg 混音合片",
                },
            };
        } else if (shotsWithImage > 0) {
            // 已有分镜图 -> 续接到第 4 步：分镜视频
            resumedStage = 4;
            pipelineStage = "images_generated";
            gates = {
                scriptApproved: true,
                scriptApprovedAt: now,
                castingLocked: true,
                castingLockedAt: now,
                storyboardApproved: true,
                storyboardApprovedAt: now,
                renderApproved: false,
            };
            summary = `已自动识别为「${MODE_LABELS[mode]}」，检测到 ${shotsWithImage}/${targetShots.length} 张分镜图已就位，已直接续接到第 4 步「分镜视频」，等待你确认出片闸门后批量图生视频。`;
            confirmationCard = {
                title: `已续接到第 4 步 · 分镜图就绪，待确认出片`,
                description: `已载入 ${shotsWithImage} 张分镜图与 ${targetShots.length} 条分镜卡片，确认后将按当前 Provider 批量生成分镜视频。`,
                highlights: [
                    `识别模式：${MODE_LABELS[mode]}`,
                    `分镜图就位：${shotsWithImage} / ${targetShots.length} 镜`,
                    `闸门 4 保护中：确认前不消耗视频生成额度`,
                ],
                thumbnails,
                action: {
                    type: "run_videos",
                    gate: "renderApproved",
                    label: "确认分镜图并批量生成视频",
                },
            };
        } else if (mode === "storyboard" || (mode === "project_zip" && targetShots.length > 0 && hasCharacterPhotos)) {
            // 已有分镜表（及/或角色定妆照）-> 若有角色照则直达第 3 步分镜图；无角色照则先在分镜表就绪状态下让用户确认锁版或生图
            const allCharsHaveAssets = hasCharacterPhotos;
            resumedStage = allCharsHaveAssets ? 3 : 2;
            pipelineStage = "storyboard_ready";
            gates = {
                scriptApproved: true,
                scriptApprovedAt: now,
                castingLocked: allCharsHaveAssets,
                castingLockedAt: allCharsHaveAssets ? now : undefined,
                storyboardApproved: false,
                renderApproved: false,
            };
            if (allCharsHaveAssets) {
                for (const c of mergedCharacters) {
                    if (c.assetId) {
                        this.assets.lockVersion(c.assetId);
                        c.locked = true;
                    }
                }
                summary = `已自动识别为「${MODE_LABELS[mode]}」，解析 ${targetShots.length} 条分镜并自动锁定 ${characterAssets.length || mergedCharacters.filter((c) => c.assetId).length} 张角色定妆照，跳过剧本与定妆，直接续接到第 3 步「分镜图」。`;
                confirmationCard = {
                    title: `已续接到第 3 步 · ${targetShots.length} 条分镜待生成分镜图`,
                    description: `角色定妆照已自动锁版并绑定至分镜表，且已同步至无限画布。请检查中间栏分镜后一键出图。`,
                    highlights: [
                        `识别模式：${MODE_LABELS[mode]}`,
                        `已导入分镜：${targetShots.length} 镜（已投影至无限画布）`,
                        `已锁定角色参考：${mergedCharacters.filter((c) => c.assetId).map((c) => c.name).join("、")}`,
                    ],
                    thumbnails,
                    action: {
                        type: "run_images",
                        gate: "storyboardApproved",
                        label: "确认分镜表并批量生成分镜图",
                    },
                };
            } else {
                summary = `已自动识别为「${MODE_LABELS[mode]}」，跳过剧本编写，已直接生成 ${targetShots.length} 条分镜卡片并同步到无限画布。你可以先生成/上传角色定妆照，或直接锁定进入分镜出图。`;
                confirmationCard = {
                    title: `分镜表已导入 · 共 ${targetShots.length} 镜`,
                    description: `已跳过剧本编写并把 ${targetShots.length} 条分镜铺入中间流水线与无限画布。建议先生成角色定妆照以防换脸，也可直接确认进入出图。`,
                    highlights: [
                        `识别模式：${MODE_LABELS[mode]}`,
                        `分镜预览：${targetShots.slice(0, 3).map((s) => s.title).join(" / ")}`,
                        `提取角色：${mergedCharacters.map((c) => c.name).join("、")}`,
                    ],
                    thumbnails,
                    action: {
                        type: "generate_casting",
                        label: "生成角色定妆照（防换脸）",
                        secondaryType: "approve_gate",
                        secondaryGate: "castingLocked",
                        secondaryLabel: "跳过定妆，直接锁定进入分镜图",
                    },
                };
            }
        } else {
            // 现成剧本 / 角色定妆素材 / 音频素材 -> 跳过剧本编写，续接到第 2 步「角色定妆」
            resumedStage = 2;
            pipelineStage = "casting_ready";
            gates = {
                scriptApproved: true,
                scriptApprovedAt: now,
                castingLocked: false,
                storyboardApproved: false,
                renderApproved: false,
            };
            const hasCharsUploaded = characterAssets.length > 0;
            summary = hasCharsUploaded
                ? `已自动识别为「${MODE_LABELS[mode]}」，已将 ${characterAssets.length} 张角色参考图入库资产库（未覆盖任何旧文件），已续接到第 2 步「角色定妆」，一键确认即可锁版防换脸。`
                : `已自动识别为「${MODE_LABELS[mode]}」，跳过剧本编写，提取出 ${mergedCharacters.length} 位角色与 ${targetShots.length} 条初始分镜，已续接到第 2 步「角色定妆」。`;
            confirmationCard = {
                title: hasCharsUploaded
                    ? `角色参考素材已入库 · 待锁版防换脸`
                    : `剧本已解析完成 · 《${project.title}》`,
                description: hasCharsUploaded
                    ? `已入库 ${characterAssets.map((c) => c.name).join("、")}，点击确认即可锁定定妆版本并自动绑定到全部分镜。`
                    : `已跳过编剧步骤，提炼出角色设定（${mergedCharacters.map((c) => c.name).join("、")}）和 ${targetShots.length} 条分镜节拍，准备生成角色定妆照。`,
                highlights: [
                    `识别模式：${MODE_LABELS[mode]}`,
                    `提取角色：${mergedCharacters.map((c) => c.name).join("、")}`,
                    `关联分镜：${targetShots.length} 镜 · 新增资产：${ingestedAssets.length} 项`,
                ],
                thumbnails,
                action: hasCharsUploaded
                    ? {
                          type: "approve_gate",
                          gate: "castingLocked",
                          label: "确认锁定角色定妆并继续",
                      }
                    : {
                          type: "generate_casting",
                          label: "确认并生成角色定妆照",
                      },
            };
        }

        // 11. 写入或更新当前项目的 Agent Pipeline 记录
        const scriptPayload: PipelineScript = parsedScriptBundle?.script ?? {
            title: project.title,
            logline: project.logline || `通过${MODE_LABELS[mode]}导入`,
            episodeNumber,
            synopsis: text || project.logline || `通过${MODE_LABELS[mode]}导入，共 ${targetShots.length} 条分镜。`,
            beats: targetShots.map((s) => ({
                scene: s.scene,
                heading: s.title,
                action: s.prompt,
                dialogue: s.dialogue,
            })),
        };
        const assetPlan: PipelineAssetPlan = {
            characters: mergedCharacters,
            scenes: mergedScenes,
            props: [],
        };

        const existingPipelines = this.orchestrator
            .listPipelines()
            .filter((p) => p.projectId === project!.id);

        let pipelineId: string;
        if (existingPipelines.length > 0 && input.projectId) {
            pipelineId = existingPipelines[0].id;
            this.storage.studioDb.db
                .prepare(
                    `UPDATE agent_pipelines
                     SET idea = ?, stage = ?, gates_json = ?, script_json = ?, asset_plan_json = ?,
                         storyboard_json = ?, updated_at = ?
                     WHERE id = ?`,
                )
                .run(
                    (text || existingPipelines[0].idea || project.title).slice(0, 1000),
                    pipelineStage,
                    JSON.stringify(gates),
                    JSON.stringify(scriptPayload),
                    JSON.stringify(assetPlan),
                    JSON.stringify(targetShots.map((s) => s.id)),
                    now,
                    pipelineId,
                );
        } else {
            pipelineId = `pipe_${randomUUID().slice(0, 10)}`;
            this.storage.studioDb.db
                .prepare(
                    `INSERT INTO agent_pipelines (
                        id, project_id, canvas_project_id, episode_number, parent_pipeline_id,
                        idea, stage, gates_json, script_json, asset_plan_json, storyboard_json,
                        task_ids_json, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`,
                )
                .run(
                    pipelineId,
                    project.id,
                    project.canvasProjectId,
                    episodeNumber,
                    (text || project.logline || project.title).slice(0, 1000),
                    pipelineStage,
                    JSON.stringify(gates),
                    JSON.stringify(scriptPayload),
                    JSON.stringify(assetPlan),
                    JSON.stringify(targetShots.map((s) => s.id)),
                    now,
                    now,
                );
        }

        const finalPipeline = this.orchestrator.getPipeline(pipelineId)!;
        const freshProject = this.storyboard.getProject(project.id)!;

        return {
            mode,
            modeLabel: MODE_LABELS[mode],
            resumedStage,
            resumedStageLabel: STAGE_LABELS[resumedStage],
            project: freshProject,
            pipeline: finalPipeline,
            shots: targetShots,
            ingestedAssets,
            skippedFiles,
            summary,
            confirmationCard,
        };
    }
}
