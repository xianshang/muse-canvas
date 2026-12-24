#!/usr/bin/env python3
"""Contract tests against a muse2api-compatible base URL.

Usage:
  python3 contract_test.py                 # starts bundled mock on a free port
  python3 contract_test.py --base-url http://127.0.0.1:18610/v1 --api-key KEY

Exit code 0 = all checks passed. Each check prints PASS/FAIL <name> <detail>.
"""
import argparse
import json
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append((name, ok))
    print(f"{'PASS' if ok else 'FAIL'} {name} {detail}".rstrip())


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Client:
    def __init__(self, base, key):
        self.base = base.rstrip("/")
        self.key = key

    def request(self, method, path, body=None, headers=None, raw=False):
        url = self.base + path
        data = None
        hdrs = {"Authorization": f"Bearer {self.key}"}
        if headers:
            hdrs.update(headers)
        if body is not None:
            if isinstance(body, (bytes, bytearray)):
                data = bytes(body)
            else:
                data = json.dumps(body).encode()
                hdrs.setdefault("Content-Type", "application/json")
        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                payload = resp.read()
                return resp.status, payload if raw else json.loads(payload or b"{}")
        except urllib.error.HTTPError as e:
            payload = e.read()
            try:
                return e.code, payload if raw else json.loads(payload or b"{}")
            except json.JSONDecodeError:
                return e.code, {"raw": payload.decode("utf-8", "replace")}


def multipart(fields, files):
    boundary = "----p0" + uuid.uuid4().hex
    chunks = []
    for k, v in fields.items():
        chunks.append(f"--{boundary}\r\nContent-Disposition: form-data; "
                      f'name="{k}"\r\n\r\n{v}\r\n'.encode())
    for k, (filename, data, ctype) in files:
        chunks.append(f"--{boundary}\r\nContent-Disposition: form-data; "
                      f'name="{k}"; filename="{filename}"\r\n'
                      f"Content-Type: {ctype}\r\n\r\n".encode() + data + b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082"
)
PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII="


def run(base, key):
    c = Client(base, key)

    status, body = c.request("GET", "/models")
    ids = [m.get("id") for m in body.get("data", [])] if isinstance(body, dict) else []
    check("models_list", status == 200 and len(ids) >= 1, f"status={status} ids={ids}")
    check("models_capabilities", isinstance(body, dict) and bool(body.get("x_capabilities")),
          "x_capabilities present" if isinstance(body, dict) and body.get("x_capabilities")
          else "x_capabilities missing (optional for real providers)")

    bad = Client(base, "wrong-key")
    status, body = bad.request("GET", "/models")
    check("auth_rejected", status in (401, 403), f"status={status}")

    status, body = c.request("POST", "/chat/completions", {
        "model": "muse-chat",
        "messages": [{"role": "user", "content": "ping"}],
    })
    choices = body.get("choices", []) if isinstance(body, dict) else []
    check("chat_completions", status == 200 and len(choices) >= 1, f"status={status}")

    status, body = c.request("POST", "/chat/completions", {
        "model": "muse-chat", "stream": True,
        "messages": [{"role": "user", "content": "ping"}],
    }, raw=True)
    check("chat_stream_sse", status == 200 and b"data:" in body and b"[DONE]" in body,
          f"status={status}")

    status, body = c.request("POST", "/images/generations", {
        "model": "muse-image-2.0", "prompt": "a cat", "n": 2, "size": "1024x1024",
        "response_format": "b64_json",
    }, headers={"Idempotency-Key": "p0-img-1"})
    data = body.get("data", []) if isinstance(body, dict) else []
    check("images_generations_n2", status == 200 and len(data) == 2,
          f"status={status} count={len(data)}")

    body_mp, ctype = multipart(
        {"model": "muse-image-2.0", "prompt": "edit this", "n": "1"},
        [("image[]", ("a.png", PNG, "image/png")),
         ("image[]", ("b.png", PNG, "image/png"))],
    )
    status, body = c.request("POST", "/images/edits", body_mp,
                             headers={"Content-Type": ctype})
    data = body.get("data", []) if isinstance(body, dict) else []
    check("images_edits_multipart_image_array", status == 200 and len(data) >= 1,
          f"status={status} refs={body.get('x_reference_count') if isinstance(body, dict) else '?'}")

    status, body = c.request("POST", "/images/edits", {
        "model": "muse-image-2.0", "prompt": "edit this",
        "reference_images": [PNG_DATA_URL],
    })
    check("images_edits_json_reference_images", status == 200,
          f"status={status}")

    # video JSON with first/last frame + seconds clamp
    vid_body = {
        "model": "muse-video-2.0", "prompt": "waves", "seconds": 99, "size": "720x1280",
        "first_frame": PNG_DATA_URL, "last_frame": PNG_DATA_URL,
    }
    status, body = c.request("POST", "/videos", vid_body,
                             headers={"Idempotency-Key": "p0-vid-1"})
    vid_id = body.get("id") if isinstance(body, dict) else None
    check("videos_create_json_first_last_frame", status in (200, 202) and bool(vid_id),
          f"status={status} id={vid_id} seconds={body.get('seconds') if isinstance(body, dict) else '?'}")
    check("videos_seconds_clamped_30",
          isinstance(body, dict) and body.get("seconds") == 30,
          f"seconds={body.get('seconds') if isinstance(body, dict) else '?'}")

    status2, body2 = c.request("POST", "/videos", vid_body,
                               headers={"Idempotency-Key": "p0-vid-1"})
    check("videos_idempotency_same_task",
          status2 in (200, 202) and body2.get("id") == vid_id,
          f"status={status2} id={body2.get('id') if isinstance(body2, dict) else '?'}")

    status3, body3 = c.request("POST", "/videos",
                               {"model": "muse-video-2.0", "prompt": "different"},
                               headers={"Idempotency-Key": "p0-vid-1"})
    check("videos_idempotency_conflict_409", status3 == 409, f"status={status3}")

    # poll to completion (mock: 2 polls; real providers may need longer -> cap 30)
    final = None
    for _ in range(30):
        status, body = c.request("GET", f"/videos/{vid_id}")
        final = body.get("status") if isinstance(body, dict) else None
        if final in ("completed", "failed", "cancelled"):
            break
        time.sleep(0.2)
    check("videos_poll_completed", final == "completed", f"final={final}")

    status, payload = c.request("GET", f"/videos/{vid_id}/content", raw=True)
    check("videos_content_bytes", status == 200 and len(payload) > 0,
          f"status={status} bytes={len(payload)}")

    # multipart video with image[] / video[] / audio[] (canvas extended protocol)
    body_mp, ctype = multipart(
        {"model": "muse-video-2.0", "prompt": "extend", "seconds": "10",
         "size": "1280x720", "mode": "frames"},
        [("first_frame", ("f.png", PNG, "image/png")),
         ("last_frame", ("l.png", PNG, "image/png")),
         ("image[]", ("r.png", PNG, "image/png"))],
    )
    status, body = c.request("POST", "/videos", body_mp,
                             headers={"Content-Type": ctype,
                                      "Idempotency-Key": "p0-vid-2"})
    vid2 = body.get("id") if isinstance(body, dict) else None
    check("videos_create_multipart_frames", status in (200, 202) and bool(vid2),
          f"status={status} refs={body.get('x_references') if isinstance(body, dict) else '?'}")

    status, body = c.request("DELETE", f"/videos/{vid2}")
    check("videos_cancel_delete",
          status == 200 and isinstance(body, dict) and body.get("status") == "cancelled",
          f"status={status} state={body.get('status') if isinstance(body, dict) else '?'}")

    status, body = c.request("GET", "/videos/does-not-exist")
    check("videos_not_found_404", status == 404, f"status={status}")

    # error category simulation (mock-only header; real providers: SKIP semantics)
    for kind, expect_status, expect_cat in [
        ("auth", 401, "auth_expired"),
        ("quota", 429, "quota_exhausted"),
        ("protocol", 502, "protocol_error"),
        ("content", 422, "content_rejected"),
    ]:
        status, body = c.request("POST", "/chat/completions", {
            "model": "muse-chat",
            "messages": [{"role": "user", "content": "ping"}],
        }, headers={"X-Mock-Error": kind})
        cat = body.get("x_error_category") if isinstance(body, dict) else None
        check(f"error_category_{kind}",
              status == expect_status and cat == expect_cat,
              f"status={status} category={cat}")

    failed = [n for n, ok in RESULTS if not ok]
    print(f"SUMMARY {len(RESULTS) - len(failed)}/{len(RESULTS)} passed"
          + (f" failed={failed}" if failed else ""))
    return 1 if failed else 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", default=None,
                    help="e.g. http://127.0.0.1:18610/v1 (default: bundled mock)")
    ap.add_argument("--api-key", default="test-key")
    args = ap.parse_args()

    if args.base_url:
        return run(args.base_url, args.api_key)

    port = free_port()
    mock = Path(__file__).with_name("mock_muse2api.py")
    proc = subprocess.Popen(
        [sys.executable, str(mock), "--port", str(port), "--api-key", args.api_key],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    try:
        for _ in range(50):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz",
                                            timeout=2) as resp:
                    if resp.status == 200:
                        break
            except Exception:
                time.sleep(0.1)
        return run(f"http://127.0.0.1:{port}/v1", args.api_key)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


if __name__ == "__main__":
    sys.exit(main())
