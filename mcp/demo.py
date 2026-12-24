#!/usr/bin/env python3
"""MCP 端到端演示：模拟外部 Agent 经 stdio 连接 muse-canvas 调度连接器。

initialize → tools/list → search_prompts → create_episode → bind_shots
→ approve 四道门 → run_queue（mock 双渠道）→ channel_status
→ compose_episode → project_status。

用提示词库副本 + 临时目录，不污染真实 161 条库（tested 保持 0）；
mock 渠道返回 ffmpeg 合成的可解码 mp4（色块+正弦音），合片为真实渲染。
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT / "channels"))
sys.path.insert(0, str(ROOT / "p2"))
from mock_channel import MockChannel          # noqa: E402
from prompt_library import PromptLibrary      # noqa: E402

CAPS_A = {"multi_reference": False, "single_reference": True,
          "last_frame": False, "max_n": 4, "seconds_min": 4,
          "seconds_max": 30, "models": ["muse-video-2.0"]}
CAPS_B = {"multi_reference": True, "single_reference": True,
          "last_frame": True, "max_n": 4, "seconds_min": 4,
          "seconds_max": 30, "models": ["muse-video-2.0"]}

LINES = []


def log(s=""):
    print(s)
    LINES.append(str(s))


class McpClient:
    def __init__(self, proc):
        self.proc = proc
        self.seq = 0

    def request(self, method, params=None):
        self.seq += 1
        msg = {"jsonrpc": "2.0", "id": self.seq, "method": method,
               "params": params or {}}
        self.proc.stdin.write(json.dumps(msg, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError(f"server 无响应（{method}），"
                               f"stderr={self.proc.stderr.read()[:500]}")
        return json.loads(line)

    def notify(self, method, params=None):
        msg = {"jsonrpc": "2.0", "method": method, "params": params or {}}
        self.proc.stdin.write(json.dumps(msg, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()

    def call(self, name, arguments=None, expect_error=False):
        resp = self.request("tools/call",
                            {"name": name, "arguments": arguments or {}})
        assert "result" in resp, f"{name} JSON-RPC 错误: {resp}"
        result = resp["result"]
        payload = result.get("structuredContent") or {}
        if expect_error:
            assert result.get("isError"), f"{name} 应报错却成功: {payload}"
        else:
            assert not result.get("isError"), f"{name} 失败: {payload}"
        return payload


def synth_clip(path):
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error",
         "-f", "lavfi", "-i", "testsrc=size=270x480:rate=15:duration=3",
         "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
         "-shortest", str(path)], check=True)
    return Path(path).read_bytes()


def main():
    tmp = Path(tempfile.mkdtemp(prefix="mcp-demo-"))
    shutil.copy(ROOT / "p2" / "data" / "prompt_library.db",
                tmp / "prompt_library.db")
    clip_bytes = synth_clip(tmp / "mock-clip.mp4")
    a = MockChannel("A-yonglanws", CAPS_A, content_bytes=clip_bytes).start()
    b = MockChannel("B-czg", CAPS_B, content_bytes=clip_bytes).start()
    config = {"channels": [
        {"id": "A", "name": "yonglanws 实例", "branch": "yonglanws",
         "base_url": a.base_url, "api_key_env": "MOCK_KEY_A",
         "concurrency": 1, "capabilities": CAPS_A},
        {"id": "B", "name": "czg 实例", "branch": "czg",
         "base_url": b.base_url, "api_key_env": "MOCK_KEY_B",
         "concurrency": 2, "capabilities": CAPS_B}]}
    (tmp / "channels.json").write_text(
        json.dumps(config, ensure_ascii=False), encoding="utf-8")
    env = dict(os.environ, MOCK_KEY_A="mock-a", MOCK_KEY_B="mock-b",
               MUSE_CANVAS_PROMPT_DB=str(tmp / "prompt_library.db"),
               MUSE_CANVAS_ORCH_DB=str(tmp / "orchestrator.db"),
               MUSE_CANVAS_ASSET_ROOT=str(tmp / "assets"),
               MUSE_CANVAS_CHANNELS_DB=str(tmp / "channels.db"),
               MUSE_CANVAS_CHANNELS_CONFIG=str(tmp / "channels.json"),
               MUSE_CANVAS_COMPOSE_DIR=str(tmp / "compose"))
    proc = subprocess.Popen(
        [sys.executable, str(HERE / "server.py")], env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, text=True)
    client = McpClient(proc)
    try:
        log("== initialize ==")
        resp = client.request("initialize", {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "demo-agent", "version": "0.1"}})
        info = resp["result"]
        log(f"protocol={info['protocolVersion']} "
            f"server={info['serverInfo']}")
        client.notify("notifications/initialized")
        log(f"ping -> {client.request('ping')['result']}")

        log("\n== tools/list ==")
        tools = client.request("tools/list")["result"]["tools"]
        log("工具: " + ", ".join(t["name"] for t in tools))
        assert len(tools) == 10

        log("\n== search_prompts（真人纯提示词）==")
        out = client.call("search_prompts", {
            "keyword": "真人", "ref_requirement": "none", "limit": 6})
        log(f"库总量 {out['library_total']}，命中 {out['count']}: "
            + "；".join(f"#{p['id']} {p['title']}" for p in out["prompts"]))
        pure_ids = [p["id"] for p in out["prompts"]]
        req = client.call("search_prompts", {
            "keyword": "便利店", "ref_requirement": "required", "limit": 3})
        required_id = req["prompts"][0]["id"]
        log(f"必须参考图候选: #{required_id} {req['prompts'][0]['title']}")

        log("\n== create_episode ==")
        ep = client.call("create_episode", {
            "brief": "平安夜，女生在便利店门口捧着平安果等人"})
        pid, episode = ep["project_id"], ep["episode"]
        log(f"project={pid} ep{episode} 《{ep['title']}》 "
            f"{len(ep['scenes'])}场 {len(ep['shots'])}镜头 "
            f"provider={ep['provider']}")
        for s in ep["shots"]:
            log(f"  镜头{s['id']} {s['seconds']}s [{s['character_name'] or '-'}]"
                f" {s['description'][:40]}")

        log("\n== 未过门 run_queue 应被拒 ==")
        err = client.call("run_queue", {"project_id": pid, "episode": episode},
                          expect_error=True)
        log(f"isError category={err['error']['category']}: "
            f"{err['error']['message']}")
        assert err["error"]["category"] == "gate_not_approved"

        log("\n== bind_shots（定妆占位锁定 + 逐镜头绑定）==")
        shots = ep["shots"]
        bindings = []
        for i, s in enumerate(shots):
            if i == 3:  # 镜头4 绑必须参考图条目 + 占位参考资产
                bindings.append({"shot_id": s["id"],
                                 "prompt_id": required_id,
                                 "ref_placeholder": True})
            else:
                bindings.append({"shot_id": s["id"],
                                 "prompt_id": pure_ids[i % len(pure_ids)]})
        out = client.call("bind_shots", {
            "project_id": pid, "episode": episode, "bindings": bindings,
            "look_locks": [{"character_name": "小满", "placeholder": True,
                            "costume": "米白羽绒服+红围巾",
                            "hairstyle": "低马尾",
                            "note": "MCP 演示占位定妆"}],
            "include_recommendations": True})
        log(f"定妆锁定: {out['locked_looks']}")
        for s in out["shots"]:
            log(f"  镜头{s['id']} prompt={s['prompt_id']} "
                f"status={s['status']}"
                + (f" blocked={s['blocked_reason']}"
                   if s["blocked_reason"] else ""))
        assert all(s["status"] == "ready" for s in out["shots"])

        log("\n== approve 四道门（人工拍板 confirm=true）==")
        for gate in ("script", "look", "storyboard", "release"):
            g = client.call("approve_gate", {
                "project_id": pid, "episode": episode, "gate": gate,
                "note": "MCP 演示批准", "confirm": True})
            log(f"  {g['gate']}（{g['label']}）-> {g['status']}")
        # 无 confirm 应被拒（防 Agent 误批）
        err = client.call("approve_gate", {
            "project_id": pid, "episode": episode, "gate": "script",
            "confirm": False},
            expect_error=True)
        log(f"confirm=false 批准被拒: category={err['error']['category']}")

        log("\n== run_queue（mock 双渠道派单）==")
        run = client.call("run_queue",
                          {"project_id": pid, "episode": episode})
        log(f"completed={run['completed']} blocked={run['blocked']} "
            f"failed={run['failed']} stopped={run['stopped']}")
        log("分渠道用量: " + json.dumps(run["usage"]["channels"],
                                         ensure_ascii=False))
        assert len(run["completed"]) == 6

        log("\n== channel_status ==")
        st = client.call("channel_status", {"probe": True})
        for ch in st["channels"]:
            log(f"  {ch['id']} {ch['branch']} status={ch['effective_status']}"
                f" 并发={ch['concurrency']} 今日用量={ch['today_usage']} "
                f"能力 multi_ref={ch['capabilities'].get('multi_reference')}"
                f" last_frame={ch['capabilities'].get('last_frame')}")

        log("\n== compose_episode ==")
        comp = client.call("compose_episode", {
            "project_id": pid, "episode": episode, "preset": "preview"})
        log(f"成片 asset={comp['asset_id']} clips={comp['clips']} "
            f"probe={comp['probe']}")
        assert comp["probe"]["duration"] > 10
        assert comp["probe"]["width"] == 540

        log("\n== project_status ==")
        ps = client.call("project_status", {"project_id": pid})
        log(json.dumps(ps["progress"], ensure_ascii=False))
        assert ps["progress"]["completed"] == 6

        real_tested = PromptLibrary().stats()["tested"]
        log(f"\n真实提示词库 tested={real_tested}（演示用副本，未污染）")
        assert real_tested == 0
        log("演示全链路通过 ✓")
    finally:
        proc.stdin.close()
        proc.terminate()
        a.stop(); b.stop()
    results = HERE / "results"
    results.mkdir(exist_ok=True)
    (results / "demo.txt").write_text("\n".join(LINES) + "\n",
                                      encoding="utf-8")


if __name__ == "__main__":
    main()
