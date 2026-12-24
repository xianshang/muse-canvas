// P0 probe: use infinite-canvas's own channel code against the mock muse2api.
// Run with the research repo's tsx:
//   research/basketikun_infinite-canvas/node_modules/.bin/tsx p0/canvas_channel_probe.mts
import { spawn } from "node:child_process";
import { buildModelApiUrl } from "../research/basketikun_infinite-canvas/packages/model-runtime/src/script.ts";
import { fetchChannelModels } from "../research/basketikun_infinite-canvas/packages/model-runtime/src/channels.ts";

const PORT = 18701;
const mock = spawn("python3", [
    new URL("./mock_muse2api.py", import.meta.url).pathname,
    "--port", String(PORT), "--api-key", "test-key",
], { stdio: "ignore" });

async function waitHealth() {
    for (let i = 0; i < 50; i++) {
        try {
            const r = await fetch(`http://127.0.0.1:${PORT}/healthz`);
            if (r.ok) return;
        } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("mock did not start");
}

try {
    await waitHealth();
    for (const baseUrl of [`http://127.0.0.1:${PORT}`, `http://127.0.0.1:${PORT}/v1`]) {
        const endpoint = buildModelApiUrl(baseUrl, "/models");
        const models = await fetchChannelModels(baseUrl, "test-key", "openai", (u) => u);
        console.log(`PASS canvas_channel baseUrl=${baseUrl} endpoint=${endpoint} models=${JSON.stringify(models)}`);
    }
    // Wrong key must surface as auth error, matching canvas error mapping.
    try {
        await fetchChannelModels(`http://127.0.0.1:${PORT}`, "wrong", "openai", (u) => u);
        console.log("FAIL canvas_channel_wrong_key no error thrown");
        process.exitCode = 1;
    } catch (e) {
        console.log(`PASS canvas_channel_wrong_key error=${(e as Error).message}`);
    }
} finally {
    mock.kill();
}
