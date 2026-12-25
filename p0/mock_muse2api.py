#!/usr/bin/env python3
"""Zero-dependency mock muse2api implementing the P0 provider contract.

Usage: python3 mock_muse2api.py [--port 18699] [--api-key test-key]
Only for local contract testing. No real Muse account involved.
"""
import argparse
import base64
import hashlib
import json
import re
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

API_KEY = "test-key"
TASKS = {}
IDEMPOTENCY = {}

# 1x1 transparent PNG
PNG_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII="
)
# Minimal MP4 ftyp box placeholder (not a playable video; contract bytes only)
MP4_BYTES = bytes.fromhex(
    "000000186674797069736f6d0000020069736f6d69736f32617663316d703431"
)

CAPABILITIES = {
    "chat": True,
    "chat_stream": True,
    "images_generations": True,
    "images_edits_multipart": True,
    "images_edits_json": True,
    "videos_create_json": True,
    "videos_create_multipart": True,
    "videos_poll": True,
    "videos_content": True,
    "videos_cancel": True,
    "first_frame": True,
    "last_frame": True,
    "image_array": True,
    "n": True,
    "seconds": True,
    "size": True,
    "idempotency_key": True,
}

MODELS = [
    {"id": "muse-chat", "object": "model", "owned_by": "mock-muse2api",
     "x_capabilities": {"chat": True, "chat_stream": True, "n": True}},
    {"id": "muse-image-2.0", "object": "model", "owned_by": "mock-muse2api",
     "x_capabilities": {"images_generations": True, "images_edits_multipart": True,
                        "images_edits_json": True, "image_array": True, "n": True, "size": True}},
    {"id": "muse-video-2.0", "object": "model", "owned_by": "mock-muse2api",
     "x_capabilities": {"videos_create_json": True, "videos_create_multipart": True,
                        "videos_poll": True, "videos_content": True, "videos_cancel": True,
                        "first_frame": True, "last_frame": True, "image_array": True,
                        "seconds": True, "size": True, "idempotency_key": True}},
]

ERROR_SIM = {
    "auth": (401, "auth_expired", "invalid_api_key", "session expired, re-login required"),
    "quota": (429, "quota_exhausted", "video_daily_budget_exhausted", "video limit reached"),
    "protocol": (502, "protocol_error", "upstream_protocol_error", "upstream protocol changed"),
    "content": (422, "content_rejected", "content_policy_violation", "prompt rejected by policy"),
}


def parse_multipart(body: bytes, content_type: str):
    """Return (fields: dict[str, list[str]], files: dict[str, list[(filename, bytes)]])"""
    m = re.search(r"boundary=([^;]+)", content_type)
    if not m:
        return {}, {}
    boundary = m.group(1).strip().strip('"').encode()
    fields, files = {}, {}
    for part in body.split(b"--" + boundary):
        part = part.strip(b"\r\n")
        if not part or part == b"--":
            continue
        if part.endswith(b"--"):
            part = part[:-2].rstrip(b"\r\n")
        head, _, data = part.partition(b"\r\n\r\n")
        head = head.decode("utf-8", "replace")
        name_m = re.search(r'name="([^"]+)"', head)
        if not name_m:
            continue
        name = name_m.group(1)
        file_m = re.search(r'filename="([^"]*)"', head)
        if file_m:
            files.setdefault(name, []).append((file_m.group(1), data))
        else:
            fields.setdefault(name, []).append(data.decode("utf-8", "replace"))
    return fields, files


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    # ---------- helpers ----------
    def send_json(self, status, obj):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("x-request-id", "req_" + uuid.uuid4().hex[:12])
        self.end_headers()
        self.wfile.write(body)

    def send_error_envelope(self, status, category, code, message):
        self.send_json(status, {
            "error": {"message": message, "type": category, "code": code, "param": None},
            "x_error_category": category,
        })

    def read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(length) if length else b""

    def authed(self):
        return self.headers.get("Authorization") == f"Bearer {API_KEY}"

    def require_auth(self):
        if self.authed():
            return True
        self.send_error_envelope(401, "auth_expired", "invalid_api_key",
                                 "missing or invalid API key")
        return False

    def simulated_error(self):
        kind = self.headers.get("X-Mock-Error")
        if kind in ERROR_SIM:
            status, cat, code, msg = ERROR_SIM[kind]
            self.send_error_envelope(status, cat, code, msg)
            return True
        return False

    def idempotency_check(self, fingerprint_src: bytes):
        """Return (task_id_or_None, conflict_bool). Registers key when new."""
        key = self.headers.get("Idempotency-Key")
        if not key:
            return None, False
        fp = hashlib.sha256(fingerprint_src).hexdigest()
        existing = IDEMPOTENCY.get(key)
        if existing:
            if existing[0] != fp:
                return None, True
            return existing[1], False
        IDEMPOTENCY[key] = (fp, None)
        return None, False

    def idempotency_bind(self, task_id):
        key = self.headers.get("Idempotency-Key")
        if key and key in IDEMPOTENCY:
            IDEMPOTENCY[key] = (IDEMPOTENCY[key][0], task_id)

    # ---------- routes ----------
    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/healthz":
            return self.send_json(200, {"status": "ok", "service": "mock-muse2api"})
        if not self.require_auth():
            return
        if path == "/v1/models":
            return self.send_json(200, {"object": "list", "data": MODELS,
                                        "x_capabilities": CAPABILITIES})
        m = re.fullmatch(r"/v1/videos/([^/]+)", path)
        if m:
            return self.video_poll(m.group(1))
        m = re.fullmatch(r"/v1/videos/([^/]+)/content", path)
        if m:
            return self.video_content(m.group(1))
        return self.send_error_envelope(404, "not_found", "not_found", f"no route {path}")

    def do_DELETE(self):
        path = self.path.split("?")[0]
        if not self.require_auth():
            return
        m = re.fullmatch(r"/v1/videos/([^/]+)", path)
        if m:
            return self.video_cancel(m.group(1))
        return self.send_error_envelope(404, "not_found", "not_found", f"no route {path}")

    def do_POST(self):
        path = self.path.split("?")[0]
        body = self.read_body()
        if not self.require_auth():
            return
        if self.simulated_error():
            return
        ctype = self.headers.get("Content-Type", "")
        if path == "/v1/chat/completions":
            return self.chat(body)
        if path == "/v1/images/generations":
            return self.images(body, ctype, edit=False)
        if path == "/v1/images/edits":
            return self.images(body, ctype, edit=True)
        if path == "/v1/videos":
            return self.videos_create(body, ctype)
        m = re.fullmatch(r"/v1/videos/([^/]+)/cancel", path)
        if m:
            return self.video_cancel(m.group(1))
        return self.send_error_envelope(404, "not_found", "not_found", f"no route {path}")

    # ---------- handlers ----------
    def chat(self, body):
        try:
            req = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return self.send_error_envelope(400, "validation", "invalid_json", "body is not JSON")
        messages = req.get("messages") or []
        if not messages:
            return self.send_error_envelope(400, "validation", "missing_messages",
                                            "messages is required")
        n = int(req.get("n") or 1)
        model = req.get("model") or "muse-chat"
        text = "mock reply"
        if req.get("stream"):
            chunks = []
            for i in range(n):
                chunks.append({"id": "chatcmpl-mock", "object": "chat.completion.chunk",
                               "model": model,
                               "choices": [{"index": i, "delta": {"content": text},
                                            "finish_reason": None}]})
            payload = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"
            data = payload.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        return self.send_json(200, {
            "id": "chatcmpl-mock", "object": "chat.completion", "model": model,
            "choices": [{"index": i,
                         "message": {"role": "assistant", "content": text},
                         "finish_reason": "stop"} for i in range(n)],
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        })

    def images(self, body, ctype, edit):
        refs = 0
        if "multipart/form-data" in ctype:
            fields, files = parse_multipart(body, ctype)
            prompt = (fields.get("prompt") or [""])[0]
            n = int((fields.get("n") or ["1"])[0])
            size = (fields.get("size") or [None])[0]
            fmt = (fields.get("response_format") or ["b64_json"])[0]
            refs = sum(len(v) for k, v in files.items() if k in ("image", "image[]", "images"))
            fingerprint = body
        else:
            try:
                req = json.loads(body or b"{}")
            except json.JSONDecodeError:
                return self.send_error_envelope(400, "validation", "invalid_json",
                                                "body is not JSON")
            prompt = req.get("prompt") or ""
            n = int(req.get("n") or 1)
            size = req.get("size")
            fmt = req.get("response_format") or "b64_json"
            refs = len(req.get("reference_images") or [])
            fingerprint = body
        if not prompt:
            return self.send_error_envelope(400, "validation", "missing_prompt",
                                            "prompt is required")
        if edit and refs == 0:
            return self.send_error_envelope(400, "validation", "missing_reference",
                                            "edits require at least one reference image")
        existing, conflict = self.idempotency_check(fingerprint)
        if conflict:
            return self.send_error_envelope(409, "idempotency_conflict",
                                            "idempotency_conflict",
                                            "Idempotency-Key reused with different request")
        task_id = existing or ("img_" + uuid.uuid4().hex[:12])
        self.idempotency_bind(task_id)
        data = []
        for _ in range(max(1, n)):
            if fmt == "url":
                data.append({"url": f"http://127.0.0.1/mock/{task_id}.png"})
            else:
                data.append({"b64_json": PNG_B64})
        return self.send_json(200, {"created": int(time.time()), "data": data,
                                    "x_task_id": task_id, "x_reference_count": refs,
                                    "x_size": size})

    def videos_create(self, body, ctype):
        warnings = []
        if "multipart/form-data" in ctype:
            fields, files = parse_multipart(body, ctype)
            get = lambda k, d=None: (fields.get(k) or [d])[0]
            prompt = get("prompt", "")
            model = get("model", "muse-video-2.0")
            seconds = get("seconds") or get("duration")
            size = get("size")
            refs = {k: len(v) for k, v in files.items()}
            if get("n"):
                return self.send_error_envelope(400, "validation", "n_not_supported",
                                                "videos do not accept n")
        else:
            try:
                req = json.loads(body or b"{}")
            except json.JSONDecodeError:
                return self.send_error_envelope(400, "validation", "invalid_json",
                                                "body is not JSON")
            if req.get("n"):
                return self.send_error_envelope(400, "validation", "n_not_supported",
                                                "videos do not accept n")
            prompt = req.get("prompt") or ""
            model = req.get("model") or "muse-video-2.0"
            seconds = req.get("seconds") or req.get("duration")
            size = req.get("size") or req.get("ratio")
            refs = {}
            for k in ("first_frame", "last_frame", "input_reference"):
                if req.get(k):
                    refs[k] = 1
            for k in ("images", "image_urls", "image[]"):
                if req.get(k):
                    refs[k] = len(req[k])
        if not prompt:
            return self.send_error_envelope(400, "validation", "missing_prompt",
                                            "prompt is required")
        try:
            seconds_i = int(float(seconds)) if seconds is not None else 10
        except (TypeError, ValueError):
            return self.send_error_envelope(400, "validation", "invalid_seconds",
                                            "seconds must be a number")
        clamped = max(4, min(30, seconds_i))
        if clamped != seconds_i:
            warnings.append(f"seconds clamped {seconds_i}->{clamped}")
        existing, conflict = self.idempotency_check(body)
        if conflict:
            return self.send_error_envelope(409, "idempotency_conflict",
                                            "idempotency_conflict",
                                            "Idempotency-Key reused with different request")
        if existing and existing in TASKS:
            return self.send_json(200, self.task_view(TASKS[existing]))
        task_id = "vid_" + uuid.uuid4().hex[:12]
        TASKS[task_id] = {
            "id": task_id, "object": "video", "model": model, "status": "queued",
            "progress": 0, "created_at": int(time.time()), "seconds": clamped,
            "size": size, "prompt": prompt, "x_references": refs,
            "x_warnings": warnings, "_polls": 0,
        }
        self.idempotency_bind(task_id)
        return self.send_json(200, self.task_view(TASKS[task_id]))

    def task_view(self, task):
        return {k: v for k, v in task.items() if not k.startswith("_")}

    def video_poll(self, task_id):
        task = TASKS.get(task_id)
        if not task:
            return self.send_error_envelope(404, "not_found", "task_not_found",
                                            "video task not found")
        if task["status"] in ("queued", "in_progress"):
            task["_polls"] += 1
            if task["_polls"] == 1:
                task["status"], task["progress"] = "in_progress", 50
            else:
                task["status"], task["progress"] = "completed", 100
        return self.send_json(200, self.task_view(task))

    def video_content(self, task_id):
        task = TASKS.get(task_id)
        if not task:
            return self.send_error_envelope(404, "not_found", "task_not_found",
                                            "video task not found")
        if task["status"] != "completed":
            return self.send_error_envelope(409, "validation", "not_completed",
                                            "video not completed yet")
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(len(MP4_BYTES)))
        self.end_headers()
        self.wfile.write(MP4_BYTES)

    def video_cancel(self, task_id):
        task = TASKS.get(task_id)
        if not task:
            return self.send_error_envelope(404, "not_found", "task_not_found",
                                            "video task not found")
        if task["status"] == "completed":
            return self.send_error_envelope(409, "validation", "already_completed",
                                            "cannot cancel a completed video")
        task["status"] = "cancelled"
        return self.send_json(200, self.task_view(task))


def main():
    global API_KEY
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=18699)
    ap.add_argument("--api-key", default="test-key")
    args = ap.parse_args()
    API_KEY = args.api_key
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"mock-muse2api listening on http://127.0.0.1:{args.port}/v1", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
