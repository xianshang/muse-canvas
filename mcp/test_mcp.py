#!/usr/bin/env python3
"""MCP 连接器测试：协议握手/工具列表/错误结构化/安全边界/门禁。"""
import io
import json
import shutil
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
from server import McpServer, SchedulerTools, TOOLS  # noqa: E402

PASS = []


def check(name, cond, extra=""):
    assert cond, f"FAIL {name} {extra}"
    PASS.append(name)
    print(f"ok {name}")


def rpc(server, method, params=None, req_id=1):
    return server.handle({"jsonrpc": "2.0", "id": req_id, "method": method,
                          "params": params or {}})


def call(server, name, arguments=None):
    resp = rpc(server, "tools/call",
               {"name": name, "arguments": arguments or {}})
    return resp


def main():
    tmp = Path(tempfile.mkdtemp(prefix="mcp-test-"))
    shutil.copy(ROOT / "p2" / "data" / "prompt_library.db",
                tmp / "prompt_library.db")
    tools = SchedulerTools(
        prompt_db=str(tmp / "prompt_library.db"),
        orch_db=str(tmp / "orchestrator.db"),
        asset_root=str(tmp / "assets"),
        channels_db=str(tmp / "channels.db"),
        compose_dir=str(tmp / "compose"))
    server = McpServer(tools)

    # 协议握手：支持版本原样协商，不支持回最新
    r = rpc(server, "initialize", {"protocolVersion": "2025-03-26"})
    check("initialize 协商 2025-03-26",
          r["result"]["protocolVersion"] == "2025-03-26")
    check("serverInfo", r["result"]["serverInfo"]["name"]
          == "muse-canvas-scheduler")
    r = rpc(server, "initialize", {"protocolVersion": "1999-01-01"})
    check("未知版本回最新", r["result"]["protocolVersion"] == "2025-06-18")
    check("ping", rpc(server, "ping")["result"] == {})
    check("通知无响应", server.handle(
        {"jsonrpc": "2.0", "method": "notifications/initialized"}) is None)
    r = rpc(server, "no/such")
    check("未知方法 -32601", r["error"]["code"] == -32601)
    r = server.handle({"foo": 1})
    check("非法请求 -32600", r["error"]["code"] == -32600)

    # stdio 逐行 + parse error
    inp = io.StringIO('not-json\n{"jsonrpc":"2.0","id":9,"method":"ping"}\n')
    out = io.StringIO()
    server.serve(inp, out)
    lines = [json.loads(x) for x in out.getvalue().splitlines()]
    check("parse error -32700", lines[0]["error"]["code"] == -32700)
    check("stdio ping", lines[1]["id"] == 9 and lines[1]["result"] == {})

    # 工具列表完整性
    listed = rpc(server, "tools/list")["result"]["tools"]
    names = [t["name"] for t in listed]
    check("14 个工具", names == [t["name"] for t in TOOLS] and len(names) == 14,
          str(names))
    check("每工具 schema 完整", all(
        t["inputSchema"]["type"] == "object" and t["description"]
        for t in listed))

    # 未知工具
    r = call(server, "fly_to_moon")
    check("未知工具 -32602", r["error"]["code"] == -32602
          and r["error"]["data"]["category"] == "unknown_tool")

    # 参数校验
    r = call(server, "search_prompts", {"limit": 9999})
    check("参数超范围 isError", r["result"]["isError"]
          and r["result"]["structuredContent"]["error"]["category"]
          == "invalid_params")
    r = call(server, "search_prompts", {"bogus": 1})
    check("未知字段拒绝", r["result"]["isError"])
    r = call(server, "create_episode", {})
    check("必填缺失拒绝", r["result"]["isError"])
    r = call(server, "approve_gate", {"project_id": 1, "episode": 1,
                                      "gate": "nope", "confirm": True})
    check("gate 枚举校验", r["result"]["isError"])

    # 安全边界：凭证明文拒绝
    for bad in ({"api_key": "x"}, {"cookie": "x"},
                {"bindings": [{"shot_id": 1, "token": "x"}]}):
        tool = "bind_shots" if "bindings" in bad else "search_prompts"
        args = {"project_id": 1, "episode": 1, **bad} \
            if tool == "bind_shots" else bad
        r = call(server, tool, args)
        check(f"凭证明文拒绝 {list(bad)}", r["result"]["isError"]
              and r["result"]["structuredContent"]["error"]["category"]
              == "secret_not_allowed")

    # 检索与建集
    r = call(server, "search_prompts",
             {"keyword": "真人", "ref_requirement": "none", "limit": 3})
    out = r["result"]["structuredContent"]
    check("search_prompts", not r["result"]["isError"]
          and out["library_total"] == 161 and out["count"] == 3)
    r = call(server, "create_episode",
             {"brief": "平安夜，女生在便利店门口捧着平安果等人"})
    ep = r["result"]["structuredContent"]
    pid = ep["project_id"]
    check("create_episode 6 镜头", len(ep["shots"]) == 6
          and len(ep["gates"]) == 4)

    # 未过门 run_queue 拒绝
    r = call(server, "run_queue", {"project_id": pid, "episode": 1})
    check("未过门 run_queue 拒绝", r["result"]["isError"]
          and r["result"]["structuredContent"]["error"]["category"]
          == "gate_not_approved")

    # 确认门防误批
    r = call(server, "approve_gate", {"project_id": pid, "episode": 1,
                                      "gate": "script", "confirm": False})
    check("confirm=false 拒绝批准", r["result"]["isError"]
          and r["result"]["structuredContent"]["error"]["category"]
          == "confirmation_required")
    r = call(server, "approve_gate", {"project_id": pid, "episode": 1,
                                      "gate": "release", "confirm": True})
    check("跳门批准被状态机拒绝", r["result"]["isError"]
          and r["result"]["structuredContent"]["error"]["category"]
          == "gate_error")

    # 无渠道 run_queue（过门后）与 channel_status
    pure = tools.library.search("真人", ref_requirement="none", limit=6)
    bindings = [{"shot_id": s["id"], "prompt_id": pure[i]["id"]}
                for i, s in enumerate(ep["shots"])]
    r = call(server, "bind_shots", {
        "project_id": pid, "episode": 1, "bindings": bindings,
        "look_locks": [{"character_name": "小满", "placeholder": True}]})
    check("bind_shots 全 ready", not r["result"]["isError"] and all(
        s["status"] == "ready"
        for s in r["result"]["structuredContent"]["shots"]))
    for gate in ("script", "look", "storyboard", "release"):
        r = call(server, "approve_gate", {"project_id": pid, "episode": 1,
                                          "gate": gate, "confirm": True})
        assert not r["result"]["isError"], r
    check("四道门批准", True)
    r = call(server, "run_queue", {"project_id": pid, "episode": 1})
    check("无渠道 run_queue 结构化错误", r["result"]["isError"]
          and r["result"]["structuredContent"]["error"]["category"]
          == "no_channel")
    r = call(server, "channel_status", {})
    check("channel_status 空渠道", not r["result"]["isError"]
          and r["result"]["structuredContent"]["channels"] == [])

    # 合片镜头未齐拒绝
    r = call(server, "compose_episode", {"project_id": pid, "episode": 1})
    check("compose 未齐拒绝", r["result"]["isError"]
          and r["result"]["structuredContent"]["error"]["category"]
          == "incomplete_episode")

    # 不存在项目
    r = call(server, "project_status", {"project_id": 9999})
    check("项目不存在 not_found", r["result"]["isError"]
          and r["result"]["structuredContent"]["error"]["category"]
          == "not_found")

    print(f"\n{len(PASS)}/{len(PASS)} passed")
    results = HERE / "results"
    results.mkdir(exist_ok=True)
    (results / "test-output.txt").write_text(
        "\n".join(f"ok {n}" for n in PASS)
        + f"\n{len(PASS)}/{len(PASS)} passed\n", encoding="utf-8")


if __name__ == "__main__":
    main()
