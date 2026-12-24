#!/usr/bin/env python3
"""Mock muse2api 渠道（演示/测试用）：模拟 yonglanws / czg 能力差异。

可控故障：down（healthz/models 503）、fail_submit_category（下一次
提交返回该错误分类，如 auth_expired/protocol_error/quota_exhausted）。
不模拟账号池轮转——渠道内只有一个账号语义。
"""
import json
import threading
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
                tid = f"{outer.name}-task-{outer.seq}"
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
