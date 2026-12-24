export async function studioFetch<T = Record<string, unknown>>(
    url: string,
    init?: RequestInit,
): Promise<{ ok: boolean; data?: T; error?: string; code?: string }> {
    try {
        const res = await fetch(url, init);
        const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok || json.ok === false) {
            const errObj = json.error as { message?: string; code?: string } | string | undefined;
            const message = typeof errObj === "string" ? errObj : errObj?.message || `请求失败 (HTTP ${res.status})`;
            const code = typeof errObj === "object" && errObj ? errObj.code : undefined;
            return { ok: false, error: message, code };
        }
        return { ok: true, data: json as T };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
}

export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes || 0} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const CATEGORY_LABELS: Record<string, string> = {
    all: "全部资产",
    character: "角色定妆",
    scene: "场景设定",
    prop: "道具",
    costume: "服装",
    image: "分镜图",
    video: "视频片段",
    final_video: "合片成片",
    voice: "人声/音色",
    bgm: "BGM",
    sfx: "音效",
    ambience: "环境声",
};

export const LICENSE_LABELS: Record<string, { label: string; color: string }> = {
    self_owned: { label: "自有版权", color: "bg-emerald-50 text-emerald-700 border-emerald-200" },
    royalty_free: { label: "免版税/CC0", color: "bg-sky-50 text-sky-700 border-sky-200" },
    commercial_licensed: { label: "已购商授", color: "bg-violet-50 text-violet-700 border-violet-200" },
    restricted: { label: "受限素材", color: "bg-amber-50 text-amber-700 border-amber-200" },
    unknown: { label: "待核验", color: "bg-zinc-100 text-zinc-600 border-zinc-200" },
};

export const ERROR_CATEGORY_LABELS: Record<string, { label: string; color: string }> = {
    auth: { label: "凭据失效", color: "bg-rose-50 text-rose-700 border-rose-200" },
    quota: { label: "额度不足/限流", color: "bg-amber-50 text-amber-700 border-amber-200" },
    protocol: { label: "协议不兼容", color: "bg-orange-50 text-orange-700 border-orange-200" },
    content: { label: "内容审核拦截", color: "bg-purple-50 text-purple-700 border-purple-200" },
    network: { label: "网络/重启中断", color: "bg-sky-50 text-sky-700 border-sky-200" },
    validation: { label: "参数校验失败", color: "bg-zinc-100 text-zinc-700 border-zinc-200" },
};
