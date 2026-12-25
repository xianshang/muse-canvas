#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Mock muse2api 适配层（网关实测/演示用，非真实生成）。

模拟 p1/adapter.py 的对外形状：/healthz、/v1/models（x_capabilities +
account_available）、chat（含 SSE）、images generations/edits（multipart）、
videos 创建/轮询/取内容/DELETE。可控故障：down、fail_next_category。
"""
import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class MockAdapter:
    def __init__(self, name, capabilities):
        self.name = name
        self.capabilities = capabilities
        self.down = False
        self.fail_next_category = None
        self.tasks = {}
        self.seq = 0
        self.seen = []          # (path, idempotency_key)
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def _json(self, status, obj):
                data = json.dumps(obj, ensure_ascii=False).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _fail(self):
                cat = outer.fail_next_category
                outer.fail_next_category = None
                status = {"auth_expired": 401, "quota_exhausted": 429,
                          "content_rejected": 400}.get(cat, 502)
                self._json(status, {
                    "error": {"message": f"mock {cat}", "code": cat},
                    "x_error_category": cat})

            def do_GET(self):
                if outer.down:
                    return self._json(503, {"error": {"message": "down"}})
                if self.path == "/healthz":
                    return self._json(200, {"ok": True, "mock": outer.name})
                if self.path == "/v1/models":
                    caps = dict(outer.capabilities)
                    caps["account_available"] = True
                    return self._json(200, {
                        "data": [{"id": m}
                                 for m in caps.get("models", [])],
                        "x_capabilities": caps})
                m = re.match(r"^/v1/videos/([^/]+)(/content)?$", self.path)
                if m:
                    tid, content = m.group(1), m.group(2)
                    if tid not in outer.tasks:
                        return self._json(404, {"error": {"message": "nf"}})
                    if content:
                        data = b"\x00\x00\x00\x18ftypmp42" + \
                            outer.name.encode()
                        self.send_response(200)
                        self.send_header("Content-Type", "video/mp4")
                        self.send_header("Content-Length", str(len(data)))
                        self.end_headers()
                        return self.wfile.write(data)
                    return self._json(200, {"id": tid,
                                            "status": "completed",
                                            "channel": outer.name})
                return self._json(404, {"error": {"message": "nf"}})

            def do_DELETE(self):
                m = re.match(r"^/v1/videos/([^/]+)$", self.path)
                if m and m.group(1) in outer.tasks:
                    del outer.tasks[m.group(1)]
                    return self._json(200, {"id": m.group(1),
                                            "status": "cancelled"})
                return self._json(404, {"error": {"message": "nf"}})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0) or 0)
                raw = self.rfile.read(length) if length else b""
                outer.seen.append(
                    (self.path, self.headers.get("Idempotency-Key", "")))
                if outer.down:
                    return self._json(503, {
                        "error": {"message": "down"},
                        "x_error_category": "protocol_error"})
                if outer.fail_next_category:
                    return self._fail()
                ctype = self.headers.get("Content-Type", "")
                body = {}
                if "json" in ctype and raw:
                    try:
                        body = json.loads(raw.decode("utf-8"))
                    except Exception:
                        body = {}
                if self.path == "/v1/chat/completions":
                    if body.get("stream"):
                        chunks = [
                            b'data: {"choices":[{"delta":'
                            b'{"content":"hi"}}]}\n\n',
                            b"data: [DONE]\n\n"]
                        data = b"".join(chunks)
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.send_header("Content-Length", str(len(data)))
                        self.end_headers()
                        return self.wfile.write(data)
                    return self._json(200, {
                        "id": f"chat-{outer.name}",
                        "choices": [{"message": {"content": "ok"}}],
                        "channel": outer.name})
                if self.path == "/v1/images/generations":
                    n = int(body.get("n", 1) or 1)
                    return self._json(200, {
                        "data": [{"url": f"mock://{outer.name}/{i}"}
                                 for i in range(n)],
                        "channel": outer.name})
                if self.path == "/v1/images/edits":
                    return self._json(200, {
                        "data": [{"url": f"mock://{outer.name}/edit"}],
                        "channel": outer.name,
                        "multipart_bytes": len(raw)})
                if self.path == "/v1/videos":
                    outer.seq += 1
                    tid = f"{outer.name}-task-{outer.seq}"
                    outer.tasks[tid] = body
                    return self._json(200, {"id": tid, "status": "queued",
                                            "model": body.get("model"),
                                            "channel": outer.name})
                return self._json(404, {"error": {"message": "nf"}})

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
