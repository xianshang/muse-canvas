#!/usr/bin/env python3
"""Mock muse2api 渠道（演示/测试用）：模拟 yonglanws / czg 能力差异。

可控故障：down（healthz/models 503）、fail_submit_category（下一次
提交返回该错误分类，如 auth_expired/protocol_error/quota_exhausted）。
不模拟账号池轮转——渠道内只有一个账号语义。
"""
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class MockChannel:
    def __init__(self, name, capabilities, content_bytes=None):
        self.name = name
        self.capabilities = capabilities
        # 默认返回占位字节；演示合片时可注入真实可解码 mp4 字节
        self.content_bytes = content_bytes or b"\x00\x00\x00\x18ftypmp42mock"
        self.down = False
        self.fail_submit_category = None
        self.tasks = {}
        self.seq = 0
        self.submitted_keys = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _json(self, status, obj):
                data = json.dumps(obj).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if outer.down:
                    return self._json(503, {"error": {"message": "down"}})
                if self.path == "/healthz":
                    return self._json(200, {"ok": True, "mock": outer.name})
                if self.path == "/admin/accounts":
                    now = time.time()
                    accounts = [
                        {
                            "id": f"{outer.name}-acc-01",
                            "label": "合成演示账号 01",
                            "enabled": True,
                            "ok": True,
                            "status": "idle",
                            "note": "合成演示账号，非真实 Muse 账号",
                            "expires_at": "2027-01-01T00:00:00Z",
                            "quota": {
                                "weekly_reset": "2026-12-28T00:00:00Z",
                                "weekly_used_pct": 42.5,
                                "extra_left": 3,
                            },
                            "weekly_reset": "2026-12-28T00:00:00Z",
                            "weekly_used_pct": 42.5,
                            "extra_left": 3,
                            "video_cooldown_until": None,
                            "video_cooldown_reason": "",
                            "last_used": now - 180,
                            "busy": False,
                            # Sensitive synthetic fields that the bridge MUST strip
                            "cookies": ["demo-session-value-must-be-stripped"],
                            "cookie_header": "demo_session=demo-session-value-must-be-stripped",
                            "proxy": "http://demo-user:demo-pass@127.0.0.1:8080",
                            "api_key": "demo-key-must-be-stripped",
                        },
                        {
                            "id": f"{outer.name}-acc-02",
                            "label": "合成演示账号 02",
                            "enabled": True,
                            "ok": True,
                            "status": "busy",
                            "note": "正在执行视频任务",
                            "expires_at": "2027-01-05T00:00:00Z",
                            "quota": {
                                "weekly_reset": "2026-12-28T00:00:00Z",
                                "weekly_used_pct": 78.0,
                                "extra_left": 1,
                            },
                            "weekly_reset": "2026-12-28T00:00:00Z",
                            "weekly_used_pct": 78.0,
                            "extra_left": 1,
                            "video_cooldown_until": now + 420,
                            "video_cooldown_reason": "视频冷却窗口演示（合成数据）",
                            "last_used": now - 30,
                            "busy": True,
                            "current_task_id": "job-sample-1002",
                            "cookies": ["demo-session-value-must-be-stripped"],
                        },
                        {
                            "id": f"{outer.name}-acc-03",
                            "label": "合成演示账号 03（异常）",
                            "enabled": True,
                            "ok": False,
                            "status": "error",
                            "note": "登录态过期待重新验证（合成演示）",
                            "expires_at": "2026-12-31T00:00:00Z",
                            "weekly_reset": "2026-12-28T00:00:00Z",
                            "weekly_used_pct": 95.0,
                            "extra_left": 0,
                            "video_cooldown_until": None,
                            "video_cooldown_reason": "",
                            "last_used": now - 3600,
                            "busy": False,
                            "cookie_header": "demo_session=demo-session-value-must-be-stripped",
                        },
                    ]
                    return self._json(200, {
                        "accounts": accounts,
                        "stats": {
                            "total": len(accounts),
                            "enabled": 3,
                            "ok": 2,
                            "busy": 1,
                            "cooldown": 1,
                            "error": 1,
                            "cookie_header": "must-be-stripped",
                        },
                    })
                if self.path == "/admin/tasks":
                    now = time.time()
                    return self._json(200, {
                        "tasks": [
                            {
                                "id": "job-sample-1002",
                                "type": "video",
                                "model": "muse-video-2.0",
                                "status": "running",
                                "progress": 60,
                                "account_id": f"{outer.name}-acc-02",
                                "account_label": "合成演示账号 02",
                                "created_at": now - 45,
                                "started_at": now - 40,
                                "duration_s": 40,
                                "video_mode": "extend",
                            },
                            {
                                "id": "job-sample-1001",
                                "type": "video",
                                "model": "muse-video-2.0",
                                "status": "completed",
                                "progress": 100,
                                "account_id": f"{outer.name}-acc-01",
                                "account_label": "合成演示账号 01",
                                "created_at": now - 300,
                                "finished_at": now - 240,
                                "duration_s": 60,
                                "cookie_header": "must-be-stripped",
                            },
                        ]
                    })
                if self.path == "/v1/models":
                    caps = dict(outer.capabilities)
                    caps["account_available"] = True
                    return self._json(200, {
                        "data": [{"id": m} for m in caps.get("models", [])],
                        "x_capabilities": caps})
                if self.path.startswith("/v1/videos/"):
                    rest = self.path[len("/v1/videos/"):]
                    if rest.endswith("/content"):
                        tid = rest[:-len("/content")]
                        if tid in outer.tasks:
                            data = outer.content_bytes
                            self.send_response(200)
                            self.send_header("Content-Type", "video/mp4")
                            self.send_header("Content-Length", str(len(data)))
                            self.end_headers()
                            return self.wfile.write(data)
                        return self._json(404, {"error": {"message": "nf"}})
                    task = outer.tasks.get(rest)
                    if not task:
                        return self._json(404, {"error": {"message": "nf"}})
                    return self._json(200, {"id": rest,
                                            "status": "completed"})
                return self._json(404, {"error": {"message": "nf"}})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0))
                body = json.loads(self.rfile.read(length) or b"{}")
                if self.path != "/v1/videos":
                    return self._json(404, {"error": {"message": "nf"}})
                if outer.down:
                    return self._json(503, {
                        "error": {"message": "down"},
                        "x_error_category": "protocol_error"})
                if outer.fail_submit_category:
                    cat = outer.fail_submit_category
                    outer.fail_submit_category = None
                    status = {"auth_expired": 401, "quota_exhausted": 429,
                              "content_rejected": 400}.get(cat, 502)
                    return self._json(status, {
                        "error": {"message": f"mock {cat}", "code": cat},
                        "x_error_category": cat})
                key = self.headers.get("Idempotency-Key", "")
                outer.submitted_keys.append(key)
                outer.seq += 1
                tid = f"{outer.name}-job-{outer.seq}"
                outer.tasks[tid] = body
                return self._json(200, {"id": tid, "status": "queued",
                                        "model": body.get("model")})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}/v1"
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)

    def start(self):
        self.thread.start()
        return self

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
