#!/usr/bin/env python3
"""P5 调度台：零依赖本地统一调度入口（Python 标准库 http.server）。

一条命令启动：
    python3 p5/server.py            # 默认 http://127.0.0.1:18765
    python3 p5/server.py --port 9000 --data-dir p5/data

定位：调度台是「统一调度入口」——项目/集进度、四道确认门、镜头队列、
渠道派单、提示词库检索、待确认事项、合片触发都在一个页面里点。
basketikun infinite-canvas 管节点编辑（画布/连线/参考图），两者并存：
调度台不做节点编辑，画布不做跨集批量调度；后续可把本页嵌入画布
侧边栏，或让画布渠道指向同一本地服务（见 P5-REPORT.md）。

后端直接复用既有模块，不重写业务逻辑：
- p3/orchestrator.Orchestrator   项目/镜头/确认门/批量队列
- channels.ChannelScheduler      渠道注册/探测/派单/记账（mock 渠道）
- features.Features              待确认指派（与四道门衔接）
- p4/compose                     合片渲染+入资产库
- p2 提示词库：检索直连真实库只读（mode=ro，绝不回写 tested）；
  编排绑定/回写走 p5/data/ 下的副本，真实 161 条库零污染。

真实账号未授权：生成走进程内 mock 渠道（A=yonglanws 能力，
B=czg 能力），镜头素材是 ffmpeg 合成的占位 mp4，明确标注 mock。
不做多账号轮询/换号续跑：额度耗尽渠道停派告警（渠道层既有规则）。
"""
import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
for _p in ("p1", "p2", "p3", "p4", "channels", "features"):
    sys.path.insert(0, str(ROOT / _p))

from assets import AssetLibrary                    # noqa: E402
from prompt_library import PromptLibrary           # noqa: E402
from orchestrator import Orchestrator, GATES, GATE_LABELS, GateError  # noqa: E402
from channel_scheduler import ChannelScheduler, ScheduledClient  # noqa: E402
from mock_channel import MockChannel               # noqa: E402
from features import Features                      # noqa: E402
import compose as compose_mod                      # noqa: E402

REAL_PROMPT_DB = ROOT / "p2" / "data" / "prompt_library.db"
REF_LABELS = {"none": "纯提示词", "required": "必须参考图",
              "optional": "可选参考图"}
CAPS_A = {"multi_reference": False, "single_reference": True,
          "last_frame": False, "max_n": 4, "seconds_min": 4,
          "seconds_max": 30, "models": ["muse-video-2.0"]}
CAPS_B = {"multi_reference": True, "single_reference": True,
          "last_frame": True, "max_n": 4, "seconds_min": 4,
          "seconds_max": 30, "models": ["muse-video-2.0"]}


class ApiError(Exception):
    def __init__(self, status, category, message):
        super().__init__(message)
        self.status, self.category, self.message = status, category, message


def _mock_mp4_bytes(data_dir):
    """ffmpeg 合成 3 秒占位镜头（色块+正弦音），供 mock 渠道返回真实
    可解码 mp4，合片管线才能真渲染。失败则退回占位字节并标注。"""
    path = Path(data_dir) / "mock-shot.mp4"
    if not path.exists():
        try:
            subprocess.run(
                ["ffmpeg", "-y", "-v", "error",
                 "-f", "lavfi", "-i",
                 "color=c=0x1b2a4a:s=540x960:r=24:d=3",
                 "-f", "lavfi", "-i", "sine=frequency=440:d=3",
                 "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                 "-c:a", "aac", str(path)],
                check=True, timeout=60)
        except Exception:
            return b"\x00\x00\x00\x18ftypmp42mock"
    return path.read_bytes()


class Console:
    """调度台后端：组装既有模块 + 平安果演示种子数据。"""

    def __init__(self, data_dir=None, seed=True):
        self.data_dir = Path(data_dir or (HERE / "data"))
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.orch_db = self.data_dir / "orchestrator.db"
        self.prompt_copy = self.data_dir / "prompt_library.db"
        self.channels_db = self.data_dir / "channels.db"
        self.features_db = self.data_dir / "features.db"
        self.asset_root = self.data_dir / "assets"
        self.compose_dir = self.data_dir / "compose"
        if not self.prompt_copy.exists():
            shutil.copy(REAL_PROMPT_DB, self.prompt_copy)
        self.orch = Orchestrator(self.orch_db, str(self.prompt_copy),
                                 str(self.asset_root))
        self.features = Features(self.features_db,
                                 prompt_db=str(self.prompt_copy),
                                 orch_db=str(self.orch_db),
                                 asset_root=str(self.asset_root),
                                 channels_db=str(self.channels_db))
        self.features._orch = self.orch
        self.features.library = self.orch.library
        # mock 渠道（进程内）：能力声明与 channels/demo.py 一致
        os.environ.setdefault("P5_MOCK_KEY_A", "mock-a")
        os.environ.setdefault("P5_MOCK_KEY_B", "mock-b")
        content = _mock_mp4_bytes(self.data_dir)
        self.mock_a = MockChannel("A-yonglanws", CAPS_A, content).start()
        self.mock_b = MockChannel("B-czg", CAPS_B, content).start()
        self.scheduler = ChannelScheduler(self.channels_db)
        self.scheduler.add_channel(
            "A", "yonglanws 实例（mock）", "yonglanws", self.mock_a.base_url,
            "P5_MOCK_KEY_A", concurrency=1, capabilities=CAPS_A)
        self.scheduler.add_channel(
            "B", "czg 实例（mock）", "czg", self.mock_b.base_url,
            "P5_MOCK_KEY_B", concurrency=2, capabilities=CAPS_B)
        self.client = ScheduledClient(self.scheduler)
        if seed:
            self._seed()

    def close(self):
        self.mock_a.stop()
        self.mock_b.stop()

    # -- 演示种子：平安果项目（只在空库时建一次） -------------------------
    def _seed(self):
        n = self.orch.db.execute(
            "SELECT COUNT(*) FROM projects").fetchone()[0]
        if n:
            return
        lib = self.orch.library
        view = self.orch.create_project(
            "平安夜，女生在便利店门口捧着平安果等人",
            title="便利店门口的平安果")
        pid = view["project"]["id"]
        pure = [r["id"] for r in lib.search(
            "真人", ref_requirement="none", limit=10)]
        required = lib.search("便利店", ref_requirement="required")[0]
        optional = lib.search("摩天轮", ref_requirement="optional")[0]
        for shot, prompt_id in [(1, pure[0]), (2, pure[1]), (3, pure[2]),
                                (5, pure[3])]:
            self.orch.bind_prompt(shot, prompt_id)
        self.orch.bind_prompt(4, required["id"])   # 无定妆/资产 -> blocked
        self.orch.bind_prompt(6, optional["id"])
        assets = AssetLibrary(str(self.asset_root))
        look = assets.add_bytes(
            b"\x89PNG-p5-demo-look-xiaoman-v1", kind="image",
            filename="xiaoman-look-v1.png", mime="image/png",
            source="p5-demo-placeholder")
        lib.lock_look("小满", look["id"], costume="米白羽绒服+红围巾",
                      hairstyle="低马尾", note="P5 演示定妆占位图")
        self.orch.refresh_project(pid, 1)
        # 前两道门已批，后两道留给调度台上点——演示统一调度入口
        self.orch.approve_gate(pid, 1, "script", "3场6镜头定版")
        self.orch.approve_gate(pid, 1, "look", "小满定妆 v1 锁定")
        now = time.time()
        self.features.create_todo(
            "确认镜头4参考图资产（当前 blocked）", assignee="Alejandro",
            project_id=pid, episode=1, shot_id=4,
            due_at=now - 3600, note="演示：已逾期一条")
        self.features.create_todo(
            "批准分镜确认与出片确认后跑队列", assignee="Alejandro",
            project_id=pid, episode=1, gate="storyboard",
            due_at=now + 86400, note="在调度台确认门板块操作")

    # -- 视图组装 ---------------------------------------------------------
    def _shot_view(self, shot):
        s = dict(shot)
        prompt = (self.orch.library.get(s["prompt_id"])
                  if s["prompt_id"] else None)
        s["prompt_title"] = prompt["title"] if prompt else ""
        s["ref_requirement"] = prompt["ref_requirement"] if prompt else ""
        s["ref_label"] = REF_LABELS.get(s["ref_requirement"], "")
        route = (self.scheduler.route_of(s["task_id"])
                 if s["task_id"] else None)
        s["channel_id"] = route["channel_id"] if route else ""
        return s

    def _gate_view(self, gate):
        g = dict(gate)
        g["label"] = GATE_LABELS.get(g["gate"], g["gate"])
        return g

    def overview(self):
        projects = []
        for row in self.orch.db.execute(
                "SELECT * FROM projects ORDER BY id").fetchall():
            p = dict(row)
            p["progress"] = self.orch.progress(p["id"])
            projects.append(p)
        todos = self.features.list_todos()
        return {
            "mock": True,
            "note": "真实账号未授权：生成走 mock 渠道，素材为合成占位",
            "projects": projects,
            "channels": self.channels_view()["channels"],
            "todos_pending": todos["pending"],
            "todos_overdue": todos["overdue"],
            "prompt_stats": self.prompt_meta()["stats"],
        }

    def project_view(self, project_id):
        view = self.orch.project_view(project_id)
        view["gates"] = [self._gate_view(g) for g in view["gates"]]
        view["shots"] = [self._shot_view(s) for s in view["shots"]]
        return view

    def channels_view(self, probe=False):
        probes = self.scheduler.probe_all(force=True) if probe else []
        keep = ("id", "name", "branch", "concurrency", "in_flight",
                "capabilities", "status", "effective_status",
                "status_note", "today_usage")
        return {
            "channels": [{k: ch.get(k) for k in keep}
                         for ch in self.scheduler.list_channels()],
            "probes": probes,
            "usage": self.scheduler.usage_summary(),
            "note": "额度耗尽渠道停派告警留队列，不换号续跑",
        }

    # -- 提示词库：直连真实库只读检索 -------------------------------------
    def _ro(self):
        db = sqlite3.connect(f"file:{REAL_PROMPT_DB}?mode=ro", uri=True)
        db.row_factory = sqlite3.Row
        return db

    def prompt_meta(self):
        db = self._ro()
        try:
            stats = {"total": db.execute(
                "SELECT COUNT(*) FROM prompts").fetchone()[0]}
            stats["by_ref_requirement"] = dict(db.execute(
                "SELECT ref_requirement, COUNT(*) FROM prompts "
                "GROUP BY 1").fetchall())
            stats["tested"] = db.execute(
                "SELECT COUNT(*) FROM prompts WHERE tested=1").fetchone()[0]
            categories = [r[0] for r in db.execute(
                "SELECT DISTINCT category FROM prompts "
                "WHERE category<>'' ORDER BY category")]
            tags = sorted({t for (row,) in db.execute(
                "SELECT tags FROM prompts WHERE tags<>''")
                for t in row.split()})
            return {"stats": stats, "categories": categories, "tags": tags,
                    "ref_labels": REF_LABELS,
                    "source": "真实提示词库只读直连（mode=ro）"}
        finally:
            db.close()

    def prompt_search(self, keyword="", category="", tag="",
                      ref_requirement="", limit=50):
        if ref_requirement and ref_requirement not in REF_LABELS:
            raise ApiError(400, "validation",
                           f"ref_requirement 必须是 {list(REF_LABELS)} 之一")
        db = self._ro()
        try:
            q, args = "SELECT * FROM prompts WHERE 1=1", []
            if keyword:
                q += (" AND (title LIKE ? OR prompt LIKE ? OR tags LIKE ? "
                      "OR note LIKE ?)")
                args += [f"%{keyword}%"] * 4
            if category:
                q += " AND category=?"; args.append(category)
            if tag:
                q += " AND (' '||tags||' ') LIKE ?"
                args.append(f"% {tag} %")
            if ref_requirement:
                q += " AND ref_requirement=?"; args.append(ref_requirement)
            q += " ORDER BY origin_type, external_id LIMIT ?"
            args.append(max(1, min(int(limit or 50), 200)))
            rows = [dict(r) for r in db.execute(q, args).fetchall()]
            for r in rows:
                r["ref_label"] = REF_LABELS.get(r["ref_requirement"], "")
            return {"count": len(rows), "prompts": rows}
        finally:
            db.close()

    # -- 动作 -------------------------------------------------------------
    def gate_action(self, body):
        pid, ep = int(body["project_id"]), int(body.get("episode", 1))
        gate, action = body.get("gate", ""), body.get("action", "")
        note = (body.get("note") or "").strip()
        if gate not in GATES:
            raise ApiError(400, "validation", f"gate 必须是 {GATES} 之一")
        if action == "reject" and not note:
            raise ApiError(400, "validation",
                           "驳回必须填修改意见（note 不能为空）")
        fn = {"approve": self.orch.approve_gate,
              "reject": self.orch.reject_gate,
              "resubmit": self.orch.resubmit_gate}.get(action)
        if not fn:
            raise ApiError(400, "validation",
                           "action 必须是 approve/reject/resubmit")
        try:
            return {"gate": self._gate_view(fn(pid, ep, gate, note))}
        except GateError as e:
            raise ApiError(409, "gate", str(e))

    def run_queue(self, body):
        pid, ep = int(body["project_id"]), int(body.get("episode", 1))
        try:
            summary = self.orch.run_queue(pid, ep, self.client,
                                          poll_interval=0.05)
        except GateError as e:
            raise ApiError(409, "gate", str(e))
        summary["shots"] = [self._shot_view(s)
                            for s in self.orch.shots(pid, ep)]
        return summary

    def compose(self, body):
        pid, ep = int(body["project_id"]), int(body.get("episode", 1))
        preset = body.get("preset", "preview")
        if preset not in compose_mod.PRESETS:
            raise ApiError(400, "validation",
                           f"preset 必须是 {list(compose_mod.PRESETS)} 之一")
        self.orch.get_project(pid)
        timeline = compose_mod.timeline_from_episode(
            str(self.orch_db), str(self.asset_root), pid, ep)
        if timeline["missing"] and not body.get("allow_partial"):
            raise ApiError(
                409, "incomplete_episode",
                f"镜头未齐，不能合片：缺失 {timeline['missing']}；"
                "先跑队列补齐，或显式 allow_partial=true 部分合片")
        if not timeline["clips"]:
            raise ApiError(409, "incomplete_episode",
                           "没有已完成镜头可合片")
        self.compose_dir.mkdir(parents=True, exist_ok=True)
        out = self.compose_dir / f"project{pid}-ep{ep}-{preset}.mp4"
        manifest = compose_mod.render_and_ingest(
            timeline, out, str(self.asset_root), preset=preset,
            subtitle_mode=body.get("subtitle_mode", "soft"))
        return {"project_id": pid, "episode": ep, "preset": preset,
                "asset_id": manifest["asset_id"],
                "output": manifest["output"], "probe": manifest["probe"],
                "clips": len(timeline["clips"]),
                "missing": timeline["missing"],
                "mock_note": "镜头素材为 mock 合成占位，管线为真渲染"}

    def create_todo(self, body):
        title = (body.get("title") or "").strip()
        if not title:
            raise ApiError(400, "validation", "title 不能为空")
        try:
            return {"todo": self.features.create_todo(
                title, assignee=body.get("assignee", ""),
                project_id=body.get("project_id"),
                episode=body.get("episode"), shot_id=body.get("shot_id"),
                gate=body.get("gate", ""), due_at=body.get("due_at"),
                note=body.get("note", ""))}
        except ValueError as e:
            raise ApiError(400, "validation", str(e))

    def decide_todo(self, todo_id, body):
        try:
            return {"todo": self.features.decide_todo(
                todo_id, body.get("status", ""), body.get("note", ""))}
        except ValueError as e:
            raise ApiError(409, "todo", str(e))


def make_handler(console):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, status, data, ctype="application/json"):
            if isinstance(data, (dict, list)):
                data = json.dumps(data, ensure_ascii=False).encode()
            elif isinstance(data, str):
                data = data.encode()
            self.send_response(status)
            self.send_header("Content-Type", f"{ctype}; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _body(self):
            length = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(length) if length else b"{}"
            try:
                return json.loads(raw or b"{}")
            except json.JSONDecodeError:
                raise ApiError(400, "validation", "请求体不是合法 JSON")

        def _route(self, method):
            url = urlparse(self.path)
            path, qs = url.path.rstrip("/") or "/", parse_qs(url.query)
            q = lambda k, d="": qs.get(k, [d])[0]  # noqa: E731
            try:
                if method == "GET" and path == "/":
                    html = (HERE / "index.html").read_text(encoding="utf-8")
                    return self._send(200, html, "text/html")
                if method == "GET" and path == "/api/healthz":
                    return self._send(200, {"ok": True, "mock": True})
                if method == "GET" and path == "/api/overview":
                    return self._send(200, console.overview())
                if method == "GET" and path == "/api/projects":
                    return self._send(
                        200, {"projects": console.overview()["projects"]})
                if method == "GET" and path.startswith("/api/projects/"):
                    pid = int(path.rsplit("/", 1)[1])
                    return self._send(200, console.project_view(pid))
                if method == "GET" and path == "/api/channels":
                    return self._send(200, console.channels_view(
                        probe=q("probe") == "1"))
                if method == "GET" and path == "/api/prompts/meta":
                    return self._send(200, console.prompt_meta())
                if method == "GET" and path == "/api/prompts":
                    return self._send(200, console.prompt_search(
                        keyword=q("keyword"), category=q("category"),
                        tag=q("tag"), ref_requirement=q("ref"),
                        limit=q("limit", "50")))
                if method == "GET" and path == "/api/todos":
                    return self._send(200, console.features.list_todos(
                        assignee=q("assignee"), status=q("status"),
                        overdue_only=q("overdue") == "1"))
                if method == "POST" and path == "/api/gates":
                    return self._send(200, console.gate_action(self._body()))
                if method == "POST" and path == "/api/run":
                    return self._send(200, console.run_queue(self._body()))
                if method == "POST" and path == "/api/compose":
                    return self._send(200, console.compose(self._body()))
                if method == "POST" and path == "/api/todos":
                    return self._send(201, console.create_todo(self._body()))
                if (method == "POST" and path.startswith("/api/todos/")
                        and path.endswith("/decide")):
                    todo_id = int(path.split("/")[3])
                    return self._send(200, console.decide_todo(
                        todo_id, self._body()))
                raise ApiError(404, "not_found", f"无此路由 {method} {path}")
            except ApiError as e:
                return self._send(e.status, {"error": {
                    "category": e.category, "message": e.message}})
            except KeyError as e:
                return self._send(404, {"error": {
                    "category": "not_found", "message": str(e)}})
            except (ValueError, TypeError) as e:
                return self._send(400, {"error": {
                    "category": "validation", "message": str(e)}})

        def do_GET(self):
            self._route("GET")

        def do_POST(self):
            self._route("POST")

    return Handler


def serve(port=18765, data_dir=None, host="127.0.0.1"):
    console = Console(data_dir)
    # 单线程 HTTPServer：本地单人调度台够用，且避开 sqlite 跨线程问题；
    # mock 渠道是独立线程服务，run_queue 回调不会死锁。
    server = HTTPServer((host, port), make_handler(console))
    print(f"调度台已启动 http://{host}:{server.server_address[1]}"
          f"（mock 渠道，真实账号未授权）Ctrl-C 停止", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        console.close()
    return server


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="P5 本地调度台")
    ap.add_argument("--port", type=int, default=18765)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--data-dir", default=str(HERE / "data"))
    args = ap.parse_args()
    serve(args.port, args.data_dir, args.host)
