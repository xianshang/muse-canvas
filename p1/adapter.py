#!/usr/bin/env python3
"""P1 adapter: unified muse-canvas contract -> yonglanws muse2api shape.

Zero-dependency (Python stdlib only). Exposes the P0 contract on top,
talks to a configurable yonglanws base_url below.

Env:
  ADAPTER_HOST (127.0.0.1)  ADAPTER_PORT (18711)  ADAPTER_API_KEY (test-key)
  UPSTREAM_BASE_URL (http://127.0.0.1:18611/v1)   UPSTREAM_API_KEY (test-key)
  UPSTREAM_ADMIN_KEY (optional) -- if set, /v1/models probes /admin/status
                                   for honest account availability
  ADAPTER_STATE_DIR (./state)  -- sqlite idempotency / cancel registry
  ADAPTER_MOCK_ERRORS=1        -- test-only X-Mock-Error simulation (default off)
"""
import base64
import hashlib
import json
import os
import re
import sqlite3
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = os.environ.get("ADAPTER_HOST", "127.0.0.1")
PORT = int(os.environ.get("ADAPTER_PORT", "18711"))
API_KEY = os.environ.get("ADAPTER_API_KEY", "test-key")
UPSTREAM = os.environ.get("UPSTREAM_BASE_URL", "http://127.0.0.1:18611/v1").rstrip("/")
UPSTREAM_KEY = os.environ.get("UPSTREAM_API_KEY", "test-key")
UPSTREAM_ADMIN_KEY = os.environ.get("UPSTREAM_ADMIN_KEY", "")
STATE_DIR = Path(os.environ.get("ADAPTER_STATE_DIR", Path(__file__).parent / "state"))
MOCK_ERRORS = os.environ.get("ADAPTER_MOCK_ERRORS") == "1"

MODEL_MAP = {  # contract -> yonglanws
    "muse-chat": "muse-chat",
    "muse-image-2.0": "muse-image", "muse-image-2": "muse-image",
    "muse-image": "muse-image",
    "muse-video-2.0": "muse-video", "muse-video-2": "muse-video",
    "muse-video": "muse-video",
}
MODEL_REVERSE = {"muse-image": "muse-image-2.0", "muse-video": "muse-video-2.0"}
RATIO_SIZE = {"21:9": "1280x548", "16:9": "1280x720", "4:3": "1024x768",
              "1:1": "1024x1024", "3:4": "768x1024", "9:16": "720x1280"}
CAPABILITIES = {
    "provider": "yonglanws-muse2api",
    "chat": True, "responses": True, "images_generations": True,
    "images_edits_multipart": True, "images_edits_json_reference_images": True,
    "images_n_max": 10, "videos_json": True, "videos_multipart": True,
    "first_frame": True, "last_frame": False,
    "video_reference_images_max": 1, "seconds_range": [4, 30],
    "idempotency": "adapter-local", "cancel": "adapter-local",
    "notes": ["last_frame unsupported upstream: dropped with x_warnings",
              "video multi-reference: only first reference forwarded",
              "cancel is local: upstream task may still finish, polling stops"],
}

STATE_DIR.mkdir(parents=True, exist_ok=True)
DB = sqlite3.connect(STATE_DIR / "adapter.db", check_same_thread=False)
DB.execute("CREATE TABLE IF NOT EXISTS idempotency (key TEXT PRIMARY KEY, "
           "fingerprint TEXT, status INTEGER, response TEXT, created REAL)")
DB.execute("CREATE TABLE IF NOT EXISTS cancelled (video_id TEXT PRIMARY KEY, created REAL)")
DB.commit()
import threading
LOCK = threading.Lock()


def error_category(status, body):
    msg = ""
    code = ""
    if isinstance(body, dict):
        err = body.get("error") or {}
        msg = str(err.get("message", "")).lower()
        code = str(err.get("code", "")).lower()
    if status in (401, 403) or "unauthorized" in msg or "cookie" in msg \
            or code == "no_account_available" or "no usable account" in msg:
        return "auth_expired"
    if status == 429 or "quota" in msg or "limit" in msg and status in (429, 503):
        return "quota_exhausted"
    if status == 404:
        return "not_found"
    if status in (400, 422) and any(w in msg for w in
            ("refus", "safety", "policy", "content", "审核", "拒绝")):
        return "content_rejected"
    if status in (502, 503, 504):
        return "protocol_error"
    if status in (400, 422):
        return "validation"
    return "protocol_error" if status >= 500 else "validation"


def upstream(method, path, body=None, headers=None, raw=False, timeout=120):
    hdrs = {"Authorization": f"Bearer {UPSTREAM_KEY}"}
    if headers:
        hdrs.update(headers)
    data = None
    if body is not None:
        if isinstance(body, (bytes, bytearray)):
            data = bytes(body)
        else:
            data = json.dumps(body).encode()
            hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(UPSTREAM + path, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = resp.read()
            return resp.status, resp.headers.get("Content-Type", ""), \
                payload if raw else json.loads(payload or b"{}")
    except urllib.error.HTTPError as e:
        payload = e.read()
        if raw:
            return e.code, e.headers.get("Content-Type", ""), payload
        try:
            return e.code, "application/json", json.loads(payload or b"{}")
        except json.JSONDecodeError:
            return e.code, "application/json", {"error": {
                "message": payload.decode("utf-8", "replace")[:500],
                "type": "upstream_error", "code": "upstream_error", "param": None}}
    except Exception as e:  # connection refused etc.
        return 502, "application/json", {"error": {
            "message": f"upstream unreachable: {e}", "type": "upstream_error",
            "code": "upstream_unreachable", "param": None}}


def parse_multipart(body, content_type):
    m = re.search(r"boundary=([^;]+)", content_type or "")
    if not m:
        return {}, []
    boundary = m.group(1).strip().strip('"').encode()
    fields, files = {}, []
    for part in body.split(b"--" + boundary):
        part = part.strip(b"\r\n")
        if not part or part == b"--":
            continue
        if part.endswith(b"--"):
            part = part[:-2].rstrip(b"\r\n")
        head, _, data = part.partition(b"\r\n\r\n")
        disp = head.decode("utf-8", "replace")
        name_m = re.search(r'name="([^"]*)"', disp)
        if not name_m:
            continue
        name = name_m.group(1)
        file_m = re.search(r'filename="([^"]*)"', disp)
        if file_m:
            ctype_m = re.search(r"Content-Type:\s*([^\r\n]+)", disp, re.I)
            files.append((name, file_m.group(1), data.rstrip(b"\r\n") if data.endswith(b"\r\n") else data,
                          ctype_m.group(1) if ctype_m else "application/octet-stream"))
        else:
            fields[name] = data.decode("utf-8", "replace").strip()
    return fields, files


def build_multipart(fields, files):
    boundary = "----adapter" + uuid.uuid4().hex
    chunks = []
    for k, v in fields.items():
        if v is None:
            continue
        chunks.append(f"--{boundary}\r\nContent-Disposition: form-data; "
                      f'name="{k}"\r\n\r\n{v}\r\n'.encode())
    for name, filename, data, ctype in files:
        chunks.append(f"--{boundary}\r\nContent-Disposition: form-data; "
                      f'name="{name}"; filename="{filename}"\r\n'
                      f"Content-Type: {ctype}\r\n\r\n".encode() + data + b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def data_url_to_file(url, idx):
    m = re.match(r"data:([^;]+);base64,(.*)", url or "", re.S)
    if not m:
        return None
    ext = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}.get(m.group(1), "bin")
    return (f"ref{idx}.{ext}", base64.b64decode(m.group(2)), m.group(1))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"{self.command} {self.path}", flush=True)

    # -- helpers ---------------------------------------------------------
    def send_json(self, status, obj):
        payload = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def send_error_cat(self, status, body):
        if isinstance(body, dict) and "error" in body:
            body = dict(body)
            body["x_error_category"] = error_category(status, body)
        self.send_json(status, body)

    def read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(length) if length else b""

    def authed(self):
        return self.headers.get("Authorization") == f"Bearer {API_KEY}"

    def mock_error(self):
        if not MOCK_ERRORS:
            return False
        kind = self.headers.get("X-Mock-Error")
        table = {"auth": (401, "auth_expired"), "quota": (429, "quota_exhausted"),
                 "protocol": (502, "protocol_error"), "content": (422, "content_rejected")}
        if kind in table:
            status, cat = table[kind]
            self.send_json(status, {"error": {"message": f"mock {kind} error",
                "type": "mock_error", "code": kind, "param": None},
                "x_error_category": cat})
            return True
        return False

    def idempotent(self, key, fingerprint, producer):
        """producer() -> (status, obj). Same key+fingerprint replays, conflict 409."""
        if not key:
            return producer()
        with LOCK:
            row = DB.execute("SELECT fingerprint,status,response FROM idempotency "
                             "WHERE key=?", (key,)).fetchone()
        if row:
            if row[0] != fingerprint:
                return 409, {"error": {"message": "Idempotency-Key reused with "
                    "different request", "type": "idempotency_error",
                    "code": "idempotency_conflict", "param": None},
                    "x_error_category": "idempotency_conflict"}
            return row[1], json.loads(row[2])
        status, obj = producer()
        if status < 500:  # don't cache transient upstream failures
            with LOCK:
                DB.execute("INSERT OR REPLACE INTO idempotency VALUES (?,?,?,?,?)",
                           (key, fingerprint, status, json.dumps(obj), time.time()))
                DB.commit()
        return status, obj

    # -- routes ----------------------------------------------------------
    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/healthz":
            return self.send_json(200, {"ok": True, "adapter": "muse-canvas-p1",
                                        "upstream": UPSTREAM})
        if not self.authed():
            return self.send_error_cat(401, {"error": {"message": "unauthorized",
                "type": "auth_error", "code": "unauthorized", "param": None}})
        if path == "/v1/models":
            status, _, body = upstream("GET", "/models")
            if status != 200:
                return self.send_error_cat(status, body)
            caps = dict(CAPABILITIES)
            caps["notes"] = list(CAPABILITIES["notes"])
            # Honest account availability: probe admin status if we have the key,
            # otherwise say unknown rather than implying generation will work.
            caps["account_available"] = None
            if UPSTREAM_ADMIN_KEY:
                origin = UPSTREAM[:-3] if UPSTREAM.endswith("/v1") else UPSTREAM
                req = urllib.request.Request(
                    origin + "/admin/status",
                    headers={"Authorization": f"Bearer {UPSTREAM_ADMIN_KEY}"})
                try:
                    with urllib.request.urlopen(req, timeout=5) as resp:
                        admin = json.loads(resp.read() or b"{}")
                    available = (admin.get("accounts") or {}).get("available")
                    caps["account_available"] = bool(available)
                    caps["accounts_available_count"] = available
                    if not available:
                        caps["notes"].append(
                            "no usable upstream account: generation will fail "
                            "with auth_expired until an account is imported")
                except Exception:
                    caps["notes"].append("account availability probe failed")
            else:
                caps["notes"].append(
                    "account availability not verified (UPSTREAM_ADMIN_KEY unset)")
            for m in body.get("data", []):
                m["id"] = MODEL_REVERSE.get(m["id"], m["id"])
                m["x_capabilities"] = caps
            body["x_capabilities"] = caps
            return self.send_json(200, body)
        m = re.match(r"^/v1/videos/([^/]+)(/content)?$", path)
        if m:
            return self.video_get(m.group(1), bool(m.group(2)))
        status, _, body = upstream("GET", path[3:] if path.startswith("/v1") else path)
        return self.send_error_cat(status, body) if status >= 400 else self.send_json(status, body)

    def video_get(self, vid, content):
        with LOCK:
            cancelled = DB.execute("SELECT 1 FROM cancelled WHERE video_id=?",
                                   (vid,)).fetchone()
        if cancelled:
            if content:
                return self.send_error_cat(409, {"error": {"message": "video cancelled",
                    "type": "invalid_request_error", "code": "cancelled", "param": None}})
            return self.send_json(200, {"id": vid, "object": "video",
                "model": "muse-video-2.0", "status": "cancelled", "progress": 0,
                "x_warnings": ["cancelled locally; upstream task may still finish"]})
        if content:
            status, ctype, payload = upstream("GET", f"/videos/{vid}/content", raw=True)
            if status != 200:
                try:
                    return self.send_error_cat(status, json.loads(payload or b"{}"))
                except Exception:
                    return self.send_error_cat(status, {"error": {"message": "content error",
                        "type": "upstream_error", "code": "content", "param": None}})
            self.send_response(200)
            self.send_header("Content-Type", ctype or "video/mp4")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        status, _, body = upstream("GET", f"/videos/{vid}")
        if status != 200:
            return self.send_error_cat(status, body)
        return self.send_json(200, normalize_video(body))

    def do_DELETE(self):
        path = self.path.split("?")[0]
        if not self.authed():
            return self.send_error_cat(401, {"error": {"message": "unauthorized",
                "type": "auth_error", "code": "unauthorized", "param": None}})
        m = re.match(r"^/v1/videos/([^/]+)$", path)
        if m:
            return self.video_cancel(m.group(1))
        return self.send_error_cat(404, {"error": {"message": "not found",
            "type": "invalid_request_error", "code": "not_found", "param": None}})

    def video_cancel(self, vid):
        status, _, body = upstream("GET", f"/videos/{vid}")
        if status == 404:
            return self.send_error_cat(404, body)
        if status == 200 and body.get("status") == "completed":
            return self.send_error_cat(409, {"error": {"message": "video already completed",
                "type": "invalid_request_error", "code": "already_completed", "param": None}})
        with LOCK:
            DB.execute("INSERT OR REPLACE INTO cancelled VALUES (?,?)", (vid, time.time()))
            DB.commit()
        return self.send_json(200, {"id": vid, "object": "video",
            "model": "muse-video-2.0", "status": "cancelled", "progress": 0,
            "x_warnings": ["cancelled locally; upstream has no cancel endpoint, "
                           "task may still finish and consume quota"]})

    def do_POST(self):
        path = self.path.split("?")[0]
        raw = self.read_body()
        if not self.authed():
            return self.send_error_cat(401, {"error": {"message": "unauthorized",
                "type": "auth_error", "code": "unauthorized", "param": None}})
        if self.mock_error():
            return
        ctype = self.headers.get("Content-Type", "")
        if path in ("/v1/chat/completions", "/v1/responses"):
            return self.passthrough_json(path, raw)
        if path == "/v1/images/generations":
            return self.images_generations(raw)
        if path == "/v1/images/edits":
            return self.images_edits(raw, ctype)
        if path == "/v1/videos":
            return self.videos_create(raw, ctype)
        m = re.match(r"^/v1/videos/([^/]+)/cancel$", path)
        if m:
            return self.video_cancel(m.group(1))
        # generic passthrough for other /v1 routes
        status, _, body = upstream("POST", path[3:], raw,
                                    {"Content-Type": ctype or "application/json"})
        return self.send_error_cat(status, body) if status >= 400 else self.send_json(status, body)

    def passthrough_json(self, path, raw):
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            return self.send_error_cat(400, {"error": {"message": "invalid json",
                "type": "invalid_request_error", "code": "invalid_request", "param": None}})
        if body.get("model") in MODEL_MAP:
            body["model"] = MODEL_MAP[body["model"]]
        stream = bool(body.get("stream"))
        status, _, resp = upstream("POST", path[3:], body, raw=stream)
        if stream and status == 200:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(resp)))
            self.end_headers()
            self.wfile.write(resp)
            return
        if isinstance(resp, (bytes, bytearray)):
            try:
                resp = json.loads(resp or b"{}")
            except Exception:
                resp = {"error": {"message": "upstream stream error",
                        "type": "upstream_error", "code": "stream", "param": None}}
        return self.send_error_cat(status, resp) if status >= 400 else self.send_json(status, resp)

    def images_generations(self, raw):
        body = json.loads(raw or b"{}")
        warnings = []
        body["model"] = MODEL_MAP.get(body.get("model", "muse-image-2.0"), "muse-image")
        refs = body.pop("reference_images", None)
        if refs:
            body["image"] = refs[0]
            if len(refs) > 1:
                warnings.append(f"only first of {len(refs)} reference_images forwarded "
                                "(upstream generations takes a single image)")
        key = self.headers.get("Idempotency-Key")
        fp = hashlib.sha256(raw).hexdigest()
        def produce():
            status, _, resp = upstream("POST", "/images/generations", body)
            if status == 200 and warnings:
                resp["x_warnings"] = warnings
            return status, resp
        status, resp = self.idempotent(key, fp, produce)
        return self.send_error_cat(status, resp) if status >= 400 else self.send_json(status, resp)

    def images_edits(self, raw, ctype):
        key = self.headers.get("Idempotency-Key")
        fp = hashlib.sha256(raw).hexdigest()
        def produce():
            if "multipart/form-data" in ctype:
                fields, files = parse_multipart(raw, ctype)
                fields["model"] = MODEL_MAP.get(fields.get("model", "muse-image-2.0"),
                                                "muse-image")
                payload, pct = build_multipart(fields, files)
                status, _, resp = upstream("POST", "/images/edits", payload,
                                           {"Content-Type": pct})
            else:
                body = json.loads(raw or b"{}")
                refs = body.get("reference_images") or []
                files = []
                for i, ref in enumerate(refs):
                    f = data_url_to_file(ref, i)
                    if f:
                        files.append(("image[]", f[0], f[1], f[2]))
                if not files:
                    return 400, {"error": {"message": "reference_images (data URLs) required",
                        "type": "invalid_request_error", "code": "invalid_request",
                        "param": "reference_images"}}
                fields = {"model": MODEL_MAP.get(body.get("model", "muse-image-2.0"),
                                                 "muse-image"),
                          "prompt": body.get("prompt", "")}
                if body.get("n"):
                    fields["n"] = str(body["n"])
                if body.get("size"):
                    fields["size"] = body["size"]
                payload, pct = build_multipart(fields, files)
                status, _, resp = upstream("POST", "/images/edits", payload,
                                           {"Content-Type": pct})
            return status, resp
        status, resp = self.idempotent(key, fp, produce)
        return self.send_error_cat(status, resp) if status >= 400 else self.send_json(status, resp)

    def videos_create(self, raw, ctype):
        warnings = []
        if "multipart/form-data" in ctype:
            fields, files = parse_multipart(raw, ctype)
            prompt = fields.get("prompt", "")
            seconds = fields.get("seconds") or fields.get("duration") or 10
            size = fields.get("size") or fields.get("ratio") or "720x1280"
            first = next((f for f in files if f[0] in ("first_frame", "input_reference")), None)
            last = next((f for f in files if f[0] == "last_frame"), None)
            extra = [f for f in files if f[0] in ("image[]", "images", "image")]
            other = [f for f in files if f[0] in ("video[]", "audio[]")]
            if last:
                warnings.append("last_frame unsupported by yonglanws upstream: dropped, "
                                "not forwarded")
            if other:
                warnings.append("video[]/audio[] references unsupported upstream: dropped")
            ref_file = first
            if extra:
                if ref_file is None:
                    ref_file = extra[0]
                    extra = extra[1:]
                if extra:
                    warnings.append(f"{len(extra)} extra reference image(s) dropped: "
                                    "upstream takes a single input_reference")
            up_fields = {"model": "muse-video", "prompt": prompt,
                         "seconds": str(clamp_seconds(seconds)),
                         "size": normalize_size(size)}
            up_files = []
            if ref_file:
                up_files.append(("input_reference", ref_file[1], ref_file[2], ref_file[3]))
            payload, pct = build_multipart(up_fields, up_files)
            def produce():
                return upstream("POST", "/videos", payload, {"Content-Type": pct})[0::2]
        else:
            body = json.loads(raw or b"{}")
            if body.get("last_frame"):
                warnings.append("last_frame unsupported by yonglanws upstream: dropped, "
                                "not forwarded")
            refs = body.get("images") or body.get("image_urls") or []
            first = body.get("first_frame") or body.get("input_reference")
            if refs and not first:
                first, refs = refs[0], refs[1:]
            if refs:
                warnings.append(f"{len(refs)} extra reference image(s) dropped: "
                                "upstream takes a single input_reference")
            if body.get("video_mode"):
                warnings.append(f"video_mode={body['video_mode']} unsupported upstream: ignored")
            up = {"model": "muse-video", "prompt": body.get("prompt", ""),
                  "seconds": clamp_seconds(body.get("seconds") or body.get("duration") or 10),
                  "size": normalize_size(body.get("size") or body.get("ratio") or "720x1280")}
            if first:
                up["input_reference"] = first
            def produce():
                return upstream("POST", "/videos", up)[0::2]
        key = self.headers.get("Idempotency-Key")
        fp = hashlib.sha256(raw).hexdigest()
        def produce_wrapped():
            status, resp = produce()
            if status in (200, 202) and isinstance(resp, dict):
                resp = normalize_video(resp)
                if warnings:
                    resp["x_warnings"] = warnings
            return status, resp
        status, resp = self.idempotent(key, fp, produce_wrapped)
        return self.send_error_cat(status, resp) if status >= 400 else self.send_json(status, resp)


def clamp_seconds(v):
    try:
        return max(4, min(30, int(float(v))))
    except (TypeError, ValueError):
        return 10


def normalize_size(size):
    return RATIO_SIZE.get(str(size), str(size))


def normalize_video(body):
    out = dict(body)
    out["model"] = MODEL_REVERSE.get(out.get("model"), out.get("model"))
    if out.get("seconds") is not None:
        try:
            out["seconds"] = int(float(out["seconds"]))
        except (TypeError, ValueError):
            pass
    status_map = {"succeeded": "completed", "running": "in_progress",
                  "pending": "queued"}
    if out.get("status") in status_map:
        out["status"] = status_map[out["status"]]
    result = out.get("result") or {}
    if isinstance(result, dict) and result.get("url"):
        out["video_url"] = result["url"]
    # Failed tasks carry the error in-body with HTTP 200; classify it too.
    if out.get("status") == "failed" and isinstance(out.get("error"), dict):
        out["x_error_category"] = error_category(503, {"error": out["error"]})
    return out


if __name__ == "__main__":
    print(f"adapter listening on http://{HOST}:{PORT} upstream={UPSTREAM}", flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
