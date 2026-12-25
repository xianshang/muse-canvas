import { ModelTasks } from "./models/tasks.js";
import { PluginManager } from "./plugins/manager.js";
import { access } from "node:fs/promises";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { RequestHandler } from "express";
import { FsStorage } from "./storage/fs-storage.js";
import { CanvasSession } from "./canvas/session.js";
import { createCanvasHttpApp, mountEventSockets } from "./server/http.js";
import { createStaticWeb } from "./server/web.js";
import { ProviderManager } from "./providers/manager.js";
import { StudioAssetService } from "./studio/assets.js";
import { PromptLibraryService } from "./studio/prompts.js";
import { StoryboardService } from "./studio/storyboard.js";
import { AgentOrchestratorService } from "./studio/orchestrator.js";
import { SoundChannelService } from "./studio/audio.js";
import { VideoStudioService } from "./video/ffmpeg.js";
import type { StudioServices } from "./server/studio.js";
import type { ServerConfig } from "./config.js";

export type WebHost = { middleware: RequestHandler; close: () => Promise<void> };
export type LocalWeb = { directory: string } | { create: (http: Server) => Promise<WebHost> };

export async function startLocalServer(options: { dataDirectory: string; web: LocalWeb; port: number; host?: string; allowRemote?: boolean; skipThirdPartyPlugins?: boolean; mcp?: ServerConfig["mcp"] }) {
    if ("directory" in options.web) await access(path.join(options.web.directory, "index.html"));
    const bindHost = options.host?.trim() || process.env.INFINITE_CANVAS_HOST?.trim() || "127.0.0.1";
    const allowRemote = options.allowRemote ?? (bindHost === "0.0.0.0" || bindHost === "::" || process.env.INFINITE_CANVAS_ALLOW_REMOTE === "1");
    const storage = await FsStorage.open(options.dataDirectory);
    const plugins = new PluginManager(storage, options.skipThirdPartyPlugins);

    // ─── Muse 画布工作台本地创作内核 ──────────────────────────────────────────
    const providers = await ProviderManager.open(storage);
    const assets = new StudioAssetService(storage);
    const prompts = new PromptLibraryService(storage);
    const storyboard = new StoryboardService(storage, assets);
    const orchestrator = new AgentOrchestratorService(storage, providers, assets, storyboard);
    const audio = await SoundChannelService.open(storage, assets, providers, storyboard);
    const video = await VideoStudioService.open(storage, assets);
    const studio: StudioServices = { storage, providers, assets, prompts, storyboard, orchestrator, audio };

    let tasks: ModelTasks | undefined;
    const config: ServerConfig = { url: `http://127.0.0.1:${options.port}`, mcp: options.mcp };
    const http = createServer();
    let web: WebHost | undefined;
    let stopping: Promise<void> | undefined;
    const close = () => stopping ??= (async () => {
        const closed = new Promise<void>((resolve) => http.close(() => resolve()));
        try {
            try {
                await tasks?.close();
            } finally {
                try {
                    await plugins.close();
                } finally {
                    const results = await Promise.allSettled([storage.close(), web?.close()]);
                    for (const result of results) if (result.status === "rejected") throw result.reason;
                }
            }
        } finally {
            http.closeAllConnections();
            await closed;
        }
    })();
    try {
        tasks = new ModelTasks(storage);
        await tasks.ready;
        const middleware = "directory" in options.web ? createStaticWeb(options.web.directory) : (web = await options.web.create(http)).middleware;
        const session = new CanvasSession();
        http.on("request", createCanvasHttpApp(config, session, { storage, web: middleware, plugins, tasks, studio, video, allowRemote }));
        mountEventSockets(http, session, storage, { allowRemote });
        await new Promise<void>((resolve, reject) => {
            http.once("error", reject);
            http.listen(options.port, bindHost, () => { http.off("error", reject); resolve(); });
        });
        const actualPort = (http.address() as { port: number }).port;
        config.url = `http://127.0.0.1:${actualPort}`;
    } catch (error) {
        try { await close(); } finally { throw error; }
    }
    return { url: config.url, host: bindHost, studio, video, close };
}
