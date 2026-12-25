#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""网关实测：两个 mock 适配层（A 纯提示词/单参考，B 多参考/尾帧）+ 网关。

覆盖：纯提示词走A、多参考/last_frame走B、亲和、轮询回原渠道、
A挂改派B（幂等键不变）、额度耗尽停派不续跑、chat/SSE/images/
multipart edits、记账、网关重启任务路由恢复、Key 不落库。
全部 mock，不接真实 muse2api、不耗额度。
"""
import json
import os
import sqlite3
import sys
import tempfile
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

_here = str(Path(__file__).resolve().parent)
sys.path = [p for p in sys.path if p not in ("", _here)]
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from gateway.gateway import Gateway, make_handler  # noqa: E402
from gateway.mock_adapter import MockAdapter  # noqa: E402

PASS = FAIL = 0


def check(name, cond, extra=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  ok  {name}")
    else:
        FAIL += 1
        print(f"FAIL  {name} {extra}")


def call(base, method, path, body=None, headers=None, raw=None,
         content_type=None):
    data = raw
    hdrs = dict(headers or {})
    if body is not None:
        data = json.dumps(body).encode()
        hdrs["Content-Type"] = "application/json"
    if content_type:
        hdrs["Content-Type"] = content_type
    req = urllib.request.Request(base + path, data=data, headers=hdrs,
                                 method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            payload = resp.read()
            return resp.status, resp.headers, payload
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()


def j(payload):
    return json.loads(payload.decode("utf-8"))


def main():
    os.environ["GW_TEST_KEY_A"] = "mock-key-a"
    os.environ["GW_TEST_KEY_B"] = "mock-key-b"
    caps_a = {"multi_reference": False, "single_reference": True,
              "last_frame": False, "max_n": 4, "seconds_min": 4,
              "seconds_max": 30,
              "models": ["muse-chat", "muse-image-2.0", "muse-video-2.0"]}
    caps_b = dict(caps_a, multi_reference=True, last_frame=True)
    a = MockAdapter("A", caps_a).start()
    b = MockAdapter("B", caps_b).start()
    config = {"channels": [
        {"id": "A", "name": "yonglanws-mock", "branch": "yonglanws",
         "base_url": a.base_url, "api_key_env": "GW_TEST_KEY_A",
         "concurrency": 6, "capabilities": caps_a},
        {"id": "B", "name": "czg-mock", "branch": "czg",
         "base_url": b.base_url, "api_key_env": "GW_TEST_KEY_B",
         "concurrency": 6, "capabilities": caps_b}]}
    tmp = tempfile.mkdtemp(prefix="gw-test-")
    db = str(Path(tmp) / "gateway.db")

    def start_gateway():
        gw = Gateway(config, db, probe_interval_s=0)
        srv = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(gw))
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return gw, srv, f"http://127.0.0.1:{srv.server_address[1]}"

    gw, srv, base = start_gateway()
    try:
        # models 聚合
        s, _, p = call(base, "GET", "/v1/models")
        m = j(p)
        check("models 200 + 聚合能力 multi/last_frame",
              s == 200 and m["x_capabilities"]["multi_reference"]
              and m["x_capabilities"]["last_frame"]
              and m["x_capabilities"]["account_available"] is True)
        check("models 带渠道状态且不含 Key",
              len(m["x_channels"]) == 2
              and "mock-key" not in p.decode())

        # 纯提示词视频 → A（能力最简优先）
        s, h, p = call(base, "POST", "/v1/videos",
                       {"model": "muse-video-2.0", "prompt": "便利店门口",
                        "seconds": 10},
                       headers={"Idempotency-Key": "k-pure",
                                "x-project-id": "1", "x-episode-id": "3"})
        v = j(p)
        check("纯提示词走 A", s == 200 and v["channel"] == "A"
              and h.get("x-gateway-channel") == "A", p.decode())
        task_a = v["id"]

        # 同集亲和：再来一条纯提示词仍 A
        s, _, p = call(base, "POST", "/v1/videos",
                       {"model": "muse-video-2.0", "prompt": "第二镜",
                        "seconds": 10},
                       headers={"Idempotency-Key": "k-pure2",
                                "x-project-id": "1", "x-episode-id": "3"})
        check("同集亲和仍走 A", j(p)["channel"] == "A")

        # 多参考 → B；last_frame → B
        s, _, p = call(base, "POST", "/v1/videos",
                       {"model": "muse-video-2.0", "prompt": "双人",
                        "seconds": 10,
                        "reference_images": ["data:,1", "data:,2"]},
                       headers={"Idempotency-Key": "k-multi"})
        v = j(p)
        check("多参考走 B", s == 200 and v["channel"] == "B", p.decode())
        task_b = v["id"]
        s, _, p = call(base, "POST", "/v1/videos",
                       {"model": "muse-video-2.0", "prompt": "尾帧",
                        "seconds": 10, "first_frame": "data:,1",
                        "last_frame": "data:,2"},
                       headers={"Idempotency-Key": "k-last"})
        check("last_frame 走 B", j(p)["channel"] == "B")

        # 轮询/取内容回原渠道
        s, h, p = call(base, "GET", f"/v1/videos/{task_a}")
        check("轮询回 A 且 completed",
              j(p)["status"] == "completed"
              and h.get("x-gateway-channel") == "A")
        s, h, p = call(base, "GET", f"/v1/videos/{task_b}/content")
        check("取内容回 B", s == 200 and p.endswith(b"B")
              and h.get("x-gateway-channel") == "B")
        s, _, p = call(base, "GET", "/v1/videos/nope-task")
        check("未知任务 404 not_found",
              s == 404 and j(p)["x_error_category"] == "not_found")

        # chat / SSE / images / multipart edits
        s, _, p = call(base, "POST", "/v1/chat/completions",
                       {"model": "muse-chat",
                        "messages": [{"role": "user", "content": "hi"}]})
        check("chat 转发", s == 200 and j(p)["channel"] in ("A", "B"))
        s, h, p = call(base, "POST", "/v1/chat/completions",
                       {"model": "muse-chat", "stream": True,
                        "messages": [{"role": "user", "content": "hi"}]})
        check("chat SSE 透传", s == 200 and b"[DONE]" in p
              and "text/event-stream" in h.get("Content-Type", ""))
        s, _, p = call(base, "POST", "/v1/images/generations",
                       {"model": "muse-image-2.0", "prompt": "x", "n": 2})
        check("images generations n=2", s == 200 and len(j(p)["data"]) == 2)
        boundary = "----gwtest"
        mp = (f"--{boundary}\r\n"
              'Content-Disposition: form-data; name="model"\r\n\r\n'
              "muse-image-2.0\r\n"
              f"--{boundary}\r\n"
              'Content-Disposition: form-data; name="image[]"; '
              'filename="1.png"\r\nContent-Type: image/png\r\n\r\n'
              "PNG1\r\n"
              f"--{boundary}\r\n"
              'Content-Disposition: form-data; name="image[]"; '
              'filename="2.png"\r\nContent-Type: image/png\r\n\r\n'
              "PNG2\r\n"
              f"--{boundary}--\r\n").encode()
        s, _, p = call(base, "POST", "/v1/images/edits", raw=mp,
                       content_type=f"multipart/form-data; "
                                    f"boundary={boundary}")
        check("multipart edits 多图走 B",
              s == 200 and j(p)["channel"] == "B", p.decode())

        # A 挂掉 → 改派 B，幂等键不变
        a.down = True
        s, _, p = call(base, "POST", "/v1/videos",
                       {"model": "muse-video-2.0", "prompt": "改派镜",
                        "seconds": 10},
                       headers={"Idempotency-Key": "k-failover"})
        v = j(p)
        check("A 挂改派 B", s == 200 and v["channel"] == "B"
              and v["x_gateway"]["failovers"][0]["from"] == "A",
              p.decode())
        check("改派幂等键不变",
              ("​/v1/videos".replace("​", ""), "k-failover") in b.seen)
        a.down = False
        call(base, "POST", "/gateway/probe", {})
        s, _, p = call(base, "GET", "/gateway/status")
        st = {c["id"]: c["status"] for c in j(p)["channels"]}
        check("探测恢复 A", st["A"] == "available", str(st))

        # 额度耗尽：B 返回 quota → 停派 waiting，不改派 A 续跑
        b.fail_next_category = "quota_exhausted"
        before_a = len([1 for path, _ in a.seen if path == "/v1/videos"])
        s, _, p = call(base, "POST", "/v1/videos",
                       {"model": "muse-video-2.0", "prompt": "多参考额度",
                        "seconds": 10,
                        "reference_images": ["data:,1", "data:,2"]},
                       headers={"Idempotency-Key": "k-quota"})
        v = j(p)
        after_a = len([1 for path, _ in a.seen if path == "/v1/videos"])
        check("quota 返回 429 waiting_quota",
              s == 429 and v["x_error_category"] == "quota_exhausted"
              and v["x_gateway"]["status"] == "waiting_quota", p.decode())
        check("quota 不改派 A 续跑", before_a == after_a)
        # 后续多参考：B 停派中 → waiting，不落到 A
        s, _, p = call(base, "POST", "/v1/videos",
                       {"model": "muse-video-2.0", "prompt": "再多参考",
                        "seconds": 10,
                        "reference_images": ["data:,1", "data:,2"]},
                       headers={"Idempotency-Key": "k-quota2"})
        check("B 停派期间多参考 waiting",
              s == 429 and j(p)["x_gateway"]["status"] == "waiting_quota",
              p.decode())
        # 人工 clear 后恢复
        call(base, "POST", "/gateway/channels/B/clear", {})
        s, _, p = call(base, "POST", "/v1/videos",
                       {"model": "muse-video-2.0", "prompt": "恢复后",
                        "seconds": 10,
                        "reference_images": ["data:,1", "data:,2"]},
                       headers={"Idempotency-Key": "k-after-clear"})
        check("clear 后 B 恢复接单", s == 200 and j(p)["channel"] == "B")

        # 记账
        s, _, p = call(base, "GET", "/gateway/usage")
        usage = j(p)["channels"]
        check("记账 A/B submitted>0",
              usage["A"]["submitted"] > 0 and usage["B"]["submitted"] > 0,
              json.dumps(usage, ensure_ascii=False))
        check("记账含 waiting_quota 与 failover",
              usage["B"]["waiting_quota"] >= 1
              and usage["A"]["failovers"] >= 1,
              json.dumps(usage, ensure_ascii=False))

        # Key 不落库
        conn = sqlite3.connect(db)
        dump = "\n".join(str(r) for t in ("channels", "ledger")
                         for r in conn.execute(f"SELECT * FROM {t}"))
        conn.close()
        check("Key 明文不落库", "mock-key" not in dump)

        # DELETE 回原渠道
        s, _, p = call(base, "POST", "/v1/videos",
                       {"model": "muse-video-2.0", "prompt": "待取消",
                        "seconds": 10},
                       headers={"Idempotency-Key": "k-del"})
        tid = j(p)["id"]
        s, h, p = call(base, "DELETE", f"/v1/videos/{tid}")
        check("DELETE 回原渠道取消",
              s == 200 and j(p)["status"] == "cancelled")

        # 网关重启：任务路由从 SQLite 恢复
        s, _, p = call(base, "POST", "/v1/videos",
                       {"model": "muse-video-2.0", "prompt": "重启前",
                        "seconds": 10,
                        "reference_images": ["data:,1", "data:,2"]},
                       headers={"Idempotency-Key": "k-restart"})
        tid = j(p)["id"]
        srv.shutdown()
        srv.server_close()
        gw2, srv2, base2 = start_gateway()
        try:
            s, h, p = call(base2, "GET", f"/v1/videos/{tid}")
            check("重启后轮询仍回 B",
                  s == 200 and h.get("x-gateway-channel") == "B",
                  p.decode())
        finally:
            srv2.shutdown()
            srv2.server_close()
    finally:
        try:
            srv.shutdown()
            srv.server_close()
        except Exception:
            pass
        a.stop()
        b.stop()

    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
