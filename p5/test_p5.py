#!/usr/bin/env python3
"""P5 调度台 API 测试：临时数据目录起真服务，跑关键路径。

覆盖：首页 HTML、总览种子数据、确认门（驳回必填意见/顺序/批准）、
未过门跑队列被拒、过门后 mock 生成（含 blocked 镜头）、渠道状态/探测、
提示词检索三态筛选且真实库 tested 不变、待办新增/拍板/逾期、合片
（未齐拒绝→allow_partial 真渲染入资产库）、404/校验错误结构。
"""
import json
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
PORT = 18766
BASE = f"http://127.0.0.1:{PORT}"
passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"ok {name}")
    else:
        failed += 1
        print(f"FAIL {name} {extra}")


def req(method, path, body=None):
    from urllib.parse import quote
    path = quote(path, safe="/?&=:%")
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method,
                               headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            raw = resp.read().decode()
            return resp.status, (json.loads(raw)
                                 if "json" in resp.headers.get(
                                     "Content-Type", "") else raw)
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode())


def main():
    real = ROOT / "p2" / "data" / "prompt_library.db"
    before = sqlite3.connect(f"file:{real}?mode=ro", uri=True).execute(
        "SELECT COUNT(*), COALESCE(SUM(tested),0) FROM prompts").fetchone()
    tmp = tempfile.mkdtemp(prefix="p5-test-")
    proc = subprocess.Popen(
        [sys.executable, str(HERE / "server.py"), "--port", str(PORT),
         "--data-dir", tmp], stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, text=True)
    try:
        for _ in range(60):
            try:
                s, _d = req("GET", "/api/healthz")
                if s == 200:
                    break
            except Exception:
                time.sleep(0.25)
        else:
            raise RuntimeError("服务未启动: " + proc.stdout.read())

        s, html = req("GET", "/")
        check("首页 HTML 中文调度台", s == 200 and "调度台" in html
              and "四道确认门" in html and "镜头队列" in html)

        s, ov = req("GET", "/api/overview")
        check("总览含平安果项目", s == 200 and len(ov["projects"]) == 1
              and "平安果" in ov["projects"][0]["title"], str(ov)[:200])
        pid = ov["projects"][0]["id"]
        check("总览提示词 161 条", ov["prompt_stats"]["total"] == 161)
        check("总览待办含逾期", ov["todos_pending"] >= 2
              and ov["todos_overdue"] >= 1)

        s, v = req("GET", f"/api/projects/{pid}")
        gates = {g["gate"]: g for g in v["gates"]}
        check("前两门已批后两门待批",
              gates["script"]["status"] == "approved"
              and gates["look"]["status"] == "approved"
              and gates["storyboard"]["status"] == "pending"
              and gates["release"]["status"] == "pending")
        check("确认门带中文标签", gates["storyboard"]["label"] == "分镜确认")
        shots = v["shots"]
        check("6 镜头且绑定提示词标题", len(shots) == 6
              and all(x["prompt_title"] for x in shots))
        blocked = [x for x in shots if x["status"] == "blocked"]
        check("镜头4 blocked 且有原因", len(blocked) == 1
              and blocked[0]["id"] == 4 and blocked[0]["blocked_reason"],
              str([(x["id"], x["status"]) for x in shots]))

        s, e = req("POST", "/api/run", {"project_id": pid, "episode": 1})
        check("未过门跑队列被拒 409", s == 409
              and e["error"]["category"] == "gate", str(e))

        s, e = req("POST", "/api/gates",
                   {"project_id": pid, "episode": 1, "gate": "release",
                    "action": "approve"})
        check("跳门批准被拒（顺序）", s == 409, str(e))
        s, e = req("POST", "/api/gates",
                   {"project_id": pid, "episode": 1, "gate": "storyboard",
                    "action": "reject", "note": ""})
        check("驳回无意见被拒 400", s == 400, str(e))
        s, d = req("POST", "/api/gates",
                   {"project_id": pid, "episode": 1, "gate": "storyboard",
                    "action": "reject", "note": "镜头4参考图未补"})
        check("驳回带意见成功", s == 200
              and d["gate"]["status"] == "rejected")
        s, d = req("POST", "/api/gates",
                   {"project_id": pid, "episode": 1, "gate": "storyboard",
                    "action": "resubmit", "note": "已确认 blocked 显式保留"})
        check("重新提交成功", s == 200 and d["gate"]["status"] == "pending")
        for gate in ("storyboard", "release"):
            s, d = req("POST", "/api/gates",
                       {"project_id": pid, "episode": 1, "gate": gate,
                        "action": "approve", "note": "调度台测试批准"})
            check(f"批准 {gate}", s == 200
                  and d["gate"]["status"] == "approved")

        s, run = req("POST", "/api/run", {"project_id": pid, "episode": 1})
        check("mock 队列 5 完成 1 blocked", s == 200
              and len(run["completed"]) == 5
              and len(run["blocked"]) == 1, str(run)[:300])
        done = [x for x in run["shots"] if x["status"] == "completed"]
        check("完成镜头有渠道派单记录",
              all(x["channel_id"] in ("A", "B") for x in done),
              str([(x["id"], x["channel_id"]) for x in done]))
        s, run2 = req("POST", "/api/run", {"project_id": pid, "episode": 1})
        check("重跑不重提已完成", s == 200
              and len(run2["skipped_completed"]) == 5
              and run2["completed"] == [])

        s, ch = req("GET", "/api/channels?probe=1")
        check("渠道 A/B 能力与探测", s == 200 and len(ch["channels"]) == 2
              and ch["channels"][1]["capabilities"]["multi_reference"]
              and len(ch["probes"]) == 2, str(ch)[:300])
        check("渠道记账有提交数",
              sum(u.get("submitted", 0)
                  for u in ch["usage"]["channels"].values()) >= 5)

        s, meta = req("GET", "/api/prompts/meta")
        check("提示词 meta 161+分类标签", s == 200
              and meta["stats"]["total"] == 161
              and len(meta["categories"]) > 10 and len(meta["tags"]) > 10)
        s, d = req("GET", "/api/prompts?ref=none&limit=5")
        check("三态筛选纯提示词", s == 200 and d["count"] == 5
              and all(p["ref_requirement"] == "none" for p in d["prompts"]))
        s, d = req("GET", "/api/prompts?keyword=便利店&ref=required")
        check("关键词+三态组合检索", s == 200 and d["count"] >= 1
              and all(p["ref_requirement"] == "required"
                      for p in d["prompts"]))
        s, e = req("GET", "/api/prompts?ref=bogus")
        check("非法三态 400", s == 400)

        s, todos = req("GET", "/api/todos")
        check("待办列表含逾期标记", s == 200 and todos["overdue"] >= 1
              and any(t["overdue"] for t in todos["todos"]))
        s, d = req("POST", "/api/todos",
                   {"title": "测试待办", "assignee": "Alejandro",
                    "project_id": pid, "episode": 1})
        check("新增待办 201", s == 201 and d["todo"]["status"] == "pending")
        tid = d["todo"]["id"]
        s, d = req("POST", f"/api/todos/{tid}/decide",
                   {"status": "approved", "note": "ok"})
        check("待办拍板", s == 200 and d["todo"]["status"] == "approved")
        s, e = req("POST", f"/api/todos/{tid}/decide",
                   {"status": "approved"})
        check("重复拍板被拒 409", s == 409)

        s, e = req("POST", "/api/compose",
                   {"project_id": pid, "episode": 1, "preset": "preview"})
        check("镜头未齐合片被拒 409", s == 409
              and e["error"]["category"] == "incomplete_episode", str(e))
        s, d = req("POST", "/api/compose",
                   {"project_id": pid, "episode": 1, "preset": "preview",
                    "allow_partial": True})
        check("部分合片真渲染入资产库", s == 200 and d["asset_id"]
              and d["clips"] == 5 and d["probe"]["duration"] > 0, str(d))
        check("合片标注 mock 素材", "mock" in d["mock_note"])

        s, e = req("GET", "/api/nope")
        check("未知路由 404 结构化", s == 404
              and e["error"]["category"] == "not_found")
        s, e = req("GET", "/api/projects/9999")
        check("不存在项目 404", s == 404)

        after = sqlite3.connect(f"file:{real}?mode=ro", uri=True).execute(
            "SELECT COUNT(*), COALESCE(SUM(tested),0) FROM prompts"
        ).fetchone()
        check("真实 161 条库零污染（tested 不变）", before == after,
              f"{before} -> {after}")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
    print(f"\n{passed}/{passed + failed} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
