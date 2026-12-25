import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export interface EncryptedSecret {
    alg: "aes-256-gcm";
    iv: string;
    tag: string;
    ciphertext: string;
}

export function isEncryptedSecret(value: unknown): value is EncryptedSecret {
    if (!value || typeof value !== "object") return false;
    const obj = value as Record<string, unknown>;
    return (
        obj.alg === "aes-256-gcm" &&
        typeof obj.iv === "string" &&
        typeof obj.tag === "string" &&
        typeof obj.ciphertext === "string"
    );
}

/**
 * 加载或生成 256-bit 主密钥：
 * - 若设置了 GATEWAY_MASTER_KEY 环境变量，使用其 SHA-256 摘要作为密钥；
 * - 否则在 <dataDirectory>/private/gateway/master.key 生成并持久化随机 32 字节密钥（权限 0600）。
 */
export async function loadOrCreateMasterKey(dataDirectory: string): Promise<Buffer> {
    const envSecret = process.env.GATEWAY_MASTER_KEY?.trim();
    if (envSecret) {
        return createHash("sha256").update(envSecret, "utf8").digest();
    }
    const dir = path.join(dataDirectory, "private", "gateway");
    const keyPath = path.join(dir, "master.key");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
        const hex = (await readFile(keyPath, "utf8")).trim();
        if (/^[a-f0-9]{64}$/i.test(hex)) {
            return Buffer.from(hex, "hex");
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const key = randomBytes(32);
    await writeFile(keyPath, `${key.toString("hex")}\n`, { mode: 0o600 });
    return key;
}

export function encryptSecret(plaintext: string, masterKey: Buffer): EncryptedSecret {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
        alg: "aes-256-gcm",
        iv: iv.toString("base64"),
        tag: tag.toString("base64"),
        ciphertext: encrypted.toString("base64"),
    };
}

export function decryptSecret(secret: EncryptedSecret, masterKey: Buffer): string {
    const iv = Buffer.from(secret.iv, "base64");
    const tag = Buffer.from(secret.tag, "base64");
    const ciphertext = Buffer.from(secret.ciphertext, "base64");
    const decipher = createDecipheriv("aes-256-gcm", masterKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function maskApiKey(apiKey: string): string {
    const trimmed = apiKey.trim();
    if (!trimmed) return "";
    if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}****`;
    return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}
