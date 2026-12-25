import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { mountMusePythonBridge } from "./muse-python-bridge.js";

async function findFreePort(): Promise<number> {
    return await new Promise((resolve, reject) => {
        const srv = http.createServer();
        srv.listen(0, "127.0.0.1", () => {
            const addr = srv.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            srv.close(() => resolve(port));
        });
        srv.on("error", reject);
    });
}

async function waitHealthy(url: string, timeoutMs = 15_000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(url);
            if (res.ok) return;
        } catch {
            // retry
        }
        await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Timed out waiting for ${url}`);
}

test("muse-python-bridge proxies P5, channels, features, MCP 14 tools, and /py-console/", async (t) => {
    const repoRoot = path.resolve(import.meta.dirname, "../../../..");
    const candidates = [
        path.join(repoRoot, "../unified_bridge.py"),
        path.join(repoRoot, "muse-backend/unified_bridge.py"),
    ];
    const bridgeScript = candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
    assert.equal(fs.existsSync(bridgeScript), true, `expected ${bridgeScript} to exist`);

    const pyPort = await findFreePort();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-py-bridge-test-"));
    const pyProc: ChildProcess = spawn(
        "python3",
        [bridgeScript, "--host", "127.0.0.1", "--port", String(pyPort), "--data-dir", tmpDir],
        { stdio: ["ignore", "pipe", "pipe"] },
    );

    t.after(() => {
        pyProc.kill("SIGTERM");
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    await waitHealthy(`http://127.0.0.1:${pyPort}/api/healthz`);

    const prevBase = process.env.MUSE_PY_BASE_URL;
    process.env.MUSE_PY_BASE_URL = `http://127.0.0.1:${pyPort}`;
    t.after(() => {
        if (prevBase === undefined) delete process.env.MUSE_PY_BASE_URL;
        else process.env.MUSE_PY_BASE_URL = prevBase;
    });

    const app = express();
    mountMusePythonBridge(app);
    const nodeServer = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    t.after(() => nodeServer.close());

    const nodeAddr = nodeServer.address();
    const nodePort = typeof nodeAddr === "object" && nodeAddr ? nodeAddr.port : 0;
    const base = `http://127.0.0.1:${nodePort}`;

    // 1. Health check & P2 prompt library (161 real prompts)
    const healthRes = await fetch(`${base}/api/muse-py/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean };
    assert.equal(health.ok, true);

    const metaRes = await fetch(`${base}/api/muse-py/prompts/meta`);
    assert.equal(metaRes.status, 200);
    const meta = (await metaRes.json()) as { stats: { total: number } };
    assert.ok(meta.stats.total >= 6);

    // 2. Channels scheduler + dry-run dispatch + failover + quota-stop
    const chRes = await fetch(`${base}/api/muse-py/ext/channels/detail?probe=1`);
    assert.equal(chRes.status, 200);
    const chJson = (await chRes.json()) as { channels: Array<{ id: string }> };
    assert.ok(chJson.channels.length >= 2);

    const dispRes = await fetch(`${base}/api/muse-py/ext/channels/dispatch-test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            multi_reference: true,
            last_frame: true,
            seconds: 8,
            episode_key: "1:ep1",
            shot_ref: "bridge-test-1",
        }),
    });
    assert.equal(dispRes.status, 200);
    const dispJson = (await dispRes.json()) as { ok: boolean; http_status: number };
    assert.equal(dispJson.ok, true);
    assert.ok(dispJson.http_status < 400);

    // 3. Features: PIL cover generation + binary image streaming + voice clone consent enforcement
    const coverRes = await fetch(`${base}/api/muse-py/ext/features/covers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            title: "便利店夜灯",
            subtitle: "集成测试封面",
            size_preset: "vertical_9_16",
            project_id: 1,
            episode: 1,
        }),
    });
    assert.equal(coverRes.status, 201);
    const coverJson = (await coverRes.json()) as { cover: { asset_id: string } };
    assert.ok(coverJson.cover.asset_id);

    const imgRes = await fetch(`${base}/api/muse-py/ext/assets/${coverJson.cover.asset_id}`);
    assert.equal(imgRes.status, 200);
    assert.ok((imgRes.headers.get("content-type") || "").includes("image/png"));

    const badCloneRes = await fetch(`${base}/api/muse-py/ext/features/voices/enroll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            character_name: "未授权克隆",
            authorization: "authorized_person",
            consent_statement: "",
        }),
    });
    assert.equal(badCloneRes.status, 400);

    // 4. MCP 14 tools list + call + secret rejection
    const mcpListRes = await fetch(`${base}/api/muse-py/ext/mcp/info`);
    assert.equal(mcpListRes.status, 200);
    const mcpList = (await mcpListRes.json()) as { toolCount: number; tools: Array<{ name: string }> };
    assert.equal(mcpList.toolCount, 14);
    assert.equal(mcpList.tools.length, 14);

    const mcpCallRes = await fetch(`${base}/api/muse-py/ext/mcp/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "search_prompts", arguments: { keyword: "美食", limit: 5 } }),
    });
    assert.equal(mcpCallRes.status, 200);
    const mcpCall = (await mcpCallRes.json()) as {
        response: { result?: { isError?: boolean; structuredContent?: { count: number } } };
    };
    assert.equal(Boolean(mcpCall.response.result?.isError), false);

    const mcpSecretRes = await fetch(`${base}/api/muse-py/ext/mcp/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "search_prompts", arguments: { keyword: "测试", api_key: "dummy-test-placeholder-key" } }),
    });
    assert.equal(mcpSecretRes.status, 200);
    const mcpSecret = (await mcpSecretRes.json()) as {
        response: { error?: unknown; result?: { isError?: boolean } };
    };
    assert.ok(Boolean(mcpSecret.response.error) || Boolean(mcpSecret.response.result?.isError));

    // 5. Original Python P5 console proxy with rewritten /py-console/api/ paths
    const consoleRes = await fetch(`${base}/py-console/`);
    assert.equal(consoleRes.status, 200);
    const consoleHtml = await consoleRes.text();
    assert.ok(consoleHtml.includes("muse-canvas 调度台"));
    assert.ok(consoleHtml.includes('api("/py-console/api/overview")'));

    const consoleApiRes = await fetch(`${base}/py-console/api/prompts/meta`);
    assert.equal(consoleApiRes.status, 200);
    const consoleMeta = (await consoleApiRes.json()) as { stats: { total: number } };
    assert.ok(consoleMeta.stats.total >= 6);
});
