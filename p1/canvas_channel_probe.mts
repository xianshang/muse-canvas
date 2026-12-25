// P1 probe: infinite-canvas channel code against the P1 adapter (not raw yonglanws).
// Adapter must be running. Run:
//   research/basketikun_infinite-canvas/node_modules/.bin/tsx p1/canvas_channel_probe.mts
import { buildModelApiUrl } from "../research/basketikun_infinite-canvas/packages/model-runtime/src/script.ts";
import { fetchChannelModels } from "../research/basketikun_infinite-canvas/packages/model-runtime/src/channels.ts";

const base = process.env.ADAPTER_URL || "http://127.0.0.1:18711";
const key = process.env.ADAPTER_API_KEY || "test-key";

for (const baseUrl of [base, `${base}/v1`]) {
    const endpoint = buildModelApiUrl(baseUrl, "/models");
    const models = await fetchChannelModels(baseUrl, key, "openai", (u) => u);
    console.log(`PASS canvas_channel_adapter baseUrl=${baseUrl} endpoint=${endpoint} models=${JSON.stringify(models)}`);
}
try {
    await fetchChannelModels(base, "wrong", "openai", (u) => u);
    console.log("FAIL canvas_channel_adapter_wrong_key no error thrown");
    process.exitCode = 1;
} catch (e) {
    console.log(`PASS canvas_channel_adapter_wrong_key error=${(e as Error).message}`);
}
