#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""muse-canvas 外挂路由网关（独立进程，零依赖）。

工作台/画布只连一个 OpenAI 兼容入口（默认 http://127.0.0.1:18721/v1），
网关按请求特征把请求路由到不同 muse2api 适配层实例（渠道）：

- 多参考图 / last_frame → 具备该能力的渠道；
- 纯提示词 / 单参考 → 能力最简的可用渠道（把强渠道留给真需要的镜头）；
- x-project-id / x-episode-id 亲和头：同集同渠道；
- 并发上限、健康探测（/healthz + /v1/models + account_available）；
- 故障改派（auth_expired / protocol_error，幂等键不变）；
- video 任务亲和：轮询/取内容/DELETE 回创建时的渠道，映射落 SQLite，
  网关重启可恢复；
- 分渠道记账（SQLite ledger）。

硬边界（与 channels 层一致，不可配置关闭）：
- 不做多账号轮询 / 账号池 / 额度耗尽换号续跑；
- quota_exhausted：该渠道停派 + 告警，任务记 waiting_quota 并原样
  返回 429，绝不改派其他渠道续跑；
- 渠道 Key 只存环境变量名（api_key_env），不明文落库/日志；
- 错误分类 x_error_category 透传。

派单/探测/记账复用 channels/channel_scheduler.py 的 ChannelScheduler。
"""
import argparse
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from channels.channel_scheduler import (  # noqa: E402
    ChannelScheduler, error_category_of)

HERE = Path(__file__).resolve().parent
FAILOVER = ("auth_expired", "protocol_error")
SYNC_PATHS = ("/v1/chat/completions", "/v1/responses",
              "/v1/images/generations", "/v1/images/edits")


def load_config(path):
    cfg = json.loads(Path(path).read_text(encoding="utf-8"))
    channels = cfg.get("channels") or []
    if not channels:
        raise ValueError("配置里没有 channels")
    for ch in channels:
        for field in ("id", "base_url"):
            if not ch.get(field):
                raise ValueError(f"渠道缺字段 {field}: {ch}")
        if ch.get("api_key"):
            raise ValueError(
                "配置不接受 api_key 明文，只写 api_key_env 环境变量名")
    return cfg


def features_from_json(body):
    body = body or {}
    refs = (body.get("reference_images") or body.get("image")
            or body.get("images") or [])
    if isinstance(refs, str):
        refs = [refs]
    if body.get("first_frame"):
        refs = list(refs) + [body["first_frame"]]
    return {
        "multi_reference": len(refs) > 1,
        "last_frame": bool(body.get("last_frame")),
        "n": int(body.get("n", 1) or 1),
        "seconds": body.get("seconds"),
        "model": body.get("model"),
    }


def features_from_multipart(raw, content_type):
    """粗粒度解析 multipart：数 image 类文件部件、看 last_frame 字段。"""
    text = raw.decode("utf-8", "ignore")
    names = re.findall(r'name="([^"]+)"', text)
    image_parts = [n for n in names
                   if n in ("image", "image[]", "reference_images",
                            "input_reference", "first_frame")]
    model = None
    m = re.search(r'name="model"\r\n\r\n([^\r\n]+)', text)
    if m:
        model = m.group(1).strip()
    seconds = None
    m = re.search(r'name="seconds"\r\n\r\n([0-9.]+)', text)
    if m:
        seconds = float(m.group(1))
        seconds = int(seconds) if seconds == int(seconds) else seconds
    return {
        "multi_reference": len(image_parts) > 1,
        "last_frame": "last_frame" in names,
        "n": 1,
        "seconds": seconds,
        "model": model,
    }


class Gateway:
    def __init__(self, config, db_path, probe_interval_s=30, timeout=300):
        self.config = config
        self.timeout = timeout
        self.lock = threading.RLock()
        self.scheduler = ChannelScheduler(db_path,
                                          probe_interval_s=probe_interval_s)
        with self.lock:
            for ch in config["channels"]:
                self.scheduler.add_channel(
                    ch["id"], ch.get("name", ch["id"]),
                    ch.get("branch", "other"), ch["base_url"],
                    api_key_env=ch.get("api_key_env", ""),
                    concurrency=int(ch.get("concurrency", 1)),
                    capabilities=ch.get("capabilities") or {})

    # -- upstream ---------------------------------------------------------
    def _upstream(self, ch, method, path, raw=None, content_type=None,
                  idempotency_key="", extra_headers=None):
        """path 形如 /chat/completions（相对渠道 base_url 的 /v1）。"""
        url = ch["base_url"].rstrip("/") + path
        headers = {}
        key = os.environ.get(ch.get("api_key_env") or "", "")
        if key:
            headers["Authorization"] = f"Bearer {key}"
        if content_type:
            headers["Content-Type"] = content_type
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        if extra_headers:
            headers.update(extra_headers)
        req = urllib.request.Request(url, data=raw, headers=headers,
                                     method=method)
        try:
            resp = urllib.request.urlopen(req, timeout=self.timeout)
            return resp.status, resp.headers, resp
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e
        except Exception as e:  # 连接拒绝/超时等 → protocol_error
            body = json.dumps({
                "error": {"message": f"upstream unreachable: {e}",
                          "code": "upstream_unreachable"},
                "x_error_category": "protocol_error"},
                ensure_ascii=False).encode("utf-8")

            class _Fake:
                def read(self, n=-1):
                    return body if n < 0 else body[:n]

                def close(self):
                    pass
            return 502, {"Content-Type": "application/json"}, _Fake()

    # -- routing core -----------------------------------------------------
    def route(self, path, raw, content_type, features, episode_key,
              idempotency_key, hold=False):
        """派单 + 转发 + 故障改派。返回 (status, headers, body_bytes, meta)。

        hold=True（video 创建）：成功后不 release，in_flight 占到任务终态。
        """
        exclude, failovers = [], []
        while True:
            req = dict(features, episode_key=episode_key, shot_ref=path)
            with self.lock:
                picked = self.scheduler.dispatch(req, exclude=tuple(exclude))
            if not picked["ok"]:
                quota = any("quota_exhausted" in r for r in
                            picked["channel_reasons"].values())
                status = 429 if quota else 503
                cat = "quota_exhausted" if quota else "protocol_error"
                body = {"error": {"message": picked["reason"],
                                  "code": "waiting_quota" if quota
                                  else "no_channel_available"},
                        "x_error_category": cat,
                        "x_gateway": {"status": "waiting_quota" if quota
                                      else "blocked",
                                      "channel_reasons":
                                      picked["channel_reasons"],
                                      "failovers": failovers}}
                return status, {"Content-Type": "application/json"}, \
                    json.dumps(body, ensure_ascii=False).encode(), \
                    {"channel": None, "failovers": failovers}
            ch = picked["channel"]
            started = time.time()
            status, headers, resp = self._upstream(
                ch, "POST", path[len("/v1"):], raw=raw,
                content_type=content_type,
                idempotency_key=idempotency_key)
            data = resp.read()
            resp.close()
            ctype = headers.get("Content-Type", "") if headers else ""
            parsed = None
            if "json" in ctype:
                try:
                    parsed = json.loads(data.decode("utf-8", "ignore"))
                except Exception:
                    parsed = None
            category = None
            if status >= 400:
                category = error_category_of(status, parsed)
            with self.lock:
                if status < 400:
                    self.scheduler._ledger(
                        ch["id"], episode_key, path,
                        task_id=(parsed or {}).get("id", ""),
                        idempotency_key=idempotency_key, action="submit",
                        result="accepted", reason=picked["reason"],
                        duration_s=time.time() - started)
                elif category == "quota_exhausted":
                    # 硬边界：停派 + waiting，绝不改派续跑
                    self.scheduler.set_status(
                        ch["id"], "quota_exhausted",
                        "upstream quota_exhausted; stopped, waiting")
                    self.scheduler._ledger(
                        ch["id"], episode_key, path,
                        idempotency_key=idempotency_key,
                        action="waiting_quota", result="waiting",
                        error_category=category,
                        reason="额度耗尽停派，不改派其他渠道续跑")
                    self.scheduler.release(ch["id"])
                elif category in FAILOVER:
                    self.scheduler.set_status(
                        ch["id"],
                        "auth_expired" if category == "auth_expired"
                        else "down", f"submit failed: {category}")
                    self.scheduler._ledger(
                        ch["id"], episode_key, path,
                        idempotency_key=idempotency_key, action="failover",
                        result="reassigned", error_category=category,
                        reason="故障改派，幂等键不变")
                    self.scheduler.release(ch["id"])
                else:
                    self.scheduler._ledger(
                        ch["id"], episode_key, path,
                        idempotency_key=idempotency_key, action="failed",
                        result="rejected", error_category=category or "",
                        reason=f"upstream {status}")
                    self.scheduler.release(ch["id"])
            if status < 400:
                if not hold:
                    with self.lock:
                        self.scheduler.release(ch["id"])
                meta = {"channel": ch["id"], "reason": picked["reason"],
                        "failovers": failovers, "parsed": parsed}
                return status, headers, data, meta
            if category == "quota_exhausted":
                if isinstance(parsed, dict):
                    parsed["x_error_category"] = category
                    parsed["x_gateway"] = {
                        "status": "waiting_quota", "channel": ch["id"],
                        "alert": "渠道额度耗尽已停派，任务 waiting，"
                                 "不改派其他账号续跑",
                        "failovers": failovers}
                    data = json.dumps(parsed, ensure_ascii=False).encode()
                return status, headers, data, {"channel": ch["id"],
                                               "failovers": failovers}
            if category in FAILOVER:
                failovers.append({"from": ch["id"], "category": category})
                exclude.append(ch["id"])
                continue
            # content_rejected / validation 等：原样透传，不改派
            if isinstance(parsed, dict) and "x_error_category" not in parsed:
                parsed["x_error_category"] = category
                data = json.dumps(parsed, ensure_ascii=False).encode()
            return status, headers, data, {"channel": ch["id"],
                                           "failovers": failovers}

    def route_stream(self, path, raw, content_type, features, episode_key,
                     idempotency_key):
        """SSE 流式转发：首字节前可故障改派，开始输出后不改派。
        返回 (status, channel_id, chunk_iterable)。"""
        exclude, failovers = [], []
        while True:
            req = dict(features, episode_key=episode_key, shot_ref=path)
            with self.lock:
                picked = self.scheduler.dispatch(req, exclude=tuple(exclude))
            if not picked["ok"]:
                quota = any("quota_exhausted" in r for r in
                            picked["channel_reasons"].values())
                body = json.dumps({
                    "error": {"message": picked["reason"]},
                    "x_error_category": "quota_exhausted" if quota
                    else "protocol_error",
                    "x_gateway": {"status": "waiting_quota" if quota
                                  else "blocked",
                                  "failovers": failovers}},
                    ensure_ascii=False).encode()
                return (429 if quota else 503), None, iter([body])
            ch = picked["channel"]
            status, headers, resp = self._upstream(
                ch, "POST", path[len("/v1"):], raw=raw,
                content_type=content_type,
                idempotency_key=idempotency_key)
            if status < 400:
                with self.lock:
                    self.scheduler._ledger(
                        ch["id"], episode_key, path,
                        idempotency_key=idempotency_key, action="submit",
                        result="accepted", reason=picked["reason"])

                def gen(resp=resp, ch=ch):
                    try:
                        while True:
                            chunk = resp.read(4096)
                            if not chunk:
                                break
                            yield chunk
                    finally:
                        resp.close()
                        with self.lock:
                            self.scheduler.release(ch["id"])
                return status, ch["id"], gen()
            data = resp.read()
            resp.close()
            try:
                parsed = json.loads(data.decode("utf-8", "ignore"))
            except Exception:
                parsed = None
            category = error_category_of(status, parsed)
            with self.lock:
                if category == "quota_exhausted":
                    self.scheduler.set_status(
                        ch["id"], "quota_exhausted",
                        "upstream quota_exhausted; stopped, waiting")
                    self.scheduler._ledger(
                        ch["id"], episode_key, path,
                        idempotency_key=idempotency_key,
                        action="waiting_quota", result="waiting",
                        error_category=category,
                        reason="额度耗尽停派，不改派其他渠道续跑")
                elif category in FAILOVER:
                    self.scheduler.set_status(
                        ch["id"],
                        "auth_expired" if category == "auth_expired"
                        else "down", f"submit failed: {category}")
                    self.scheduler._ledger(
                        ch["id"], episode_key, path,
                        idempotency_key=idempotency_key, action="failover",
                        result="reassigned", error_category=category,
                        reason="故障改派，幂等键不变")
                self.scheduler.release(ch["id"])
            if category in FAILOVER:
                failovers.append({"from": ch["id"], "category": category})
                exclude.append(ch["id"])
                continue
            if isinstance(parsed, dict):
                parsed["x_error_category"] = category
                if category == "quota_exhausted":
                    parsed["x_gateway"] = {"status": "waiting_quota",
                                           "channel": ch["id"]}
                data = json.dumps(parsed, ensure_ascii=False).encode()
            return status, ch["id"], iter([data])

    def task_channel(self, task_id):
        with self.lock:
            route = self.scheduler.route_of(task_id)
            if not route:
                return None, None
            return route, self.scheduler.get_channel(route["channel_id"])

    def models_view(self):
        with self.lock:
            self.scheduler.probe_all()
            channels = self.scheduler.list_channels()
        models, seen = [], set()
        agg = {"multi_reference": False, "single_reference": False,
               "last_frame": False, "max_n": 1,
               "seconds_min": None, "seconds_max": None, "models": []}
        avail = []
        view = []
        for ch in channels:
            caps = ch["capabilities"]
            for m in caps.get("models", []):
                if m not in seen:
                    seen.add(m)
                    models.append({"id": m, "object": "model",
                                   "owned_by": "muse-canvas-gateway"})
                    agg["models"].append(m)
            if ch["status"] == "available":
                agg["multi_reference"] |= bool(caps.get("multi_reference"))
                agg["single_reference"] |= bool(caps.get("single_reference"))
                agg["last_frame"] |= bool(caps.get("last_frame"))
                agg["max_n"] = max(agg["max_n"], int(caps.get("max_n", 1)))
                lo, hi = caps.get("seconds_min"), caps.get("seconds_max")
                if lo is not None:
                    agg["seconds_min"] = lo if agg["seconds_min"] is None \
                        else min(agg["seconds_min"], lo)
                if hi is not None:
                    agg["seconds_max"] = hi if agg["seconds_max"] is None \
                        else max(agg["seconds_max"], hi)
            view.append({
                "id": ch["id"], "name": ch["name"], "branch": ch["branch"],
                "status": ch["effective_status"],
                "concurrency": ch["concurrency"],
                "in_flight": ch["in_flight"],
                "today_usage": ch["today_usage"],
                "capabilities": caps,
                "status_note": ch.get("status_note", "")})
            avail.append(ch["status"] == "available")
        agg["account_available"] = True if any(avail) else False
        return {"object": "list", "data": models, "x_capabilities": agg,
                "x_channels": view}


def make_handler(gateway, gateway_key=""):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            sys.stderr.write("[gateway] %s\n" % (fmt % args))

        # -- helpers ------------------------------------------------------
        def _send(self, status, data, content_type="application/json",
                  extra=None):
            if isinstance(data, (dict, list)):
                data = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)

        def _authed(self):
            if not gateway_key:
                return True
            return self.headers.get("Authorization", "") == \
                f"Bearer {gateway_key}"

        def _episode_key(self):
            pid = self.headers.get("x-project-id", "")
            eid = self.headers.get("x-episode-id", "")
            if pid or eid:
                return f"{pid}:ep{eid or '1'}"
            return self.headers.get("x-episode-key", "")

        def _read_raw(self):
            length = int(self.headers.get("Content-Length", 0) or 0)
            return self.rfile.read(length) if length else b""

        def _features(self, raw):
            ctype = self.headers.get("Content-Type", "")
            if "multipart/form-data" in ctype:
                return features_from_multipart(raw, ctype)
            try:
                return features_from_json(
                    json.loads(raw.decode("utf-8") or "{}"))
            except Exception:
                return features_from_json({})

        # -- GET ----------------------------------------------------------
        def do_GET(self):
            path = self.path.split("?")[0]
            if path == "/healthz":
                return self._send(200, {"ok": True,
                                        "service": "muse-canvas-gateway"})
            if not self._authed():
                return self._send(401, {"error": {"message": "unauthorized"},
                                        "x_error_category": "auth_expired"})
            if path == "/v1/models":
                return self._send(200, gateway.models_view())
            if path == "/gateway/status":
                with gateway.lock:
                    channels = gateway.scheduler.list_channels()
                    usage = gateway.scheduler.usage_summary()
                for ch in channels:
                    ch.pop("api_key_env", None)
                return self._send(200, {"channels": channels,
                                        "usage": usage})
            if path == "/gateway/usage":
                with gateway.lock:
                    return self._send(200,
                                      gateway.scheduler.usage_summary())
            m = re.match(r"^/v1/videos/([^/]+)(/content)?$", path)
            if m:
                return self._video_get(m.group(1), bool(m.group(2)))
            return self._send(404, {"error": {"message": "not found"},
                                    "x_error_category": "not_found"})

        def _video_get(self, task_id, content):
            route, ch = gateway.task_channel(task_id)
            if not ch:
                return self._send(404, {
                    "error": {"message": f"unknown task {task_id}"},
                    "x_error_category": "not_found"})
            suffix = f"/videos/{task_id}" + ("/content" if content else "")
            status, headers, resp = gateway._upstream(ch, "GET", suffix)
            data = resp.read()
            resp.close()
            ctype = (headers.get("Content-Type", "application/json")
                     if headers else "application/json")
            if not content and status < 400 and "json" in ctype:
                try:
                    parsed = json.loads(data.decode("utf-8", "ignore"))
                except Exception:
                    parsed = None
                if isinstance(parsed, dict):
                    st = parsed.get("status", "")
                    parsed.setdefault("x_gateway", {})["channel"] = ch["id"]
                    if st in ("completed", "failed", "cancelled"):
                        with gateway.lock:
                            if not route["done"]:
                                gateway.scheduler._ledger(
                                    ch["id"], "", "/v1/videos",
                                    task_id=task_id,
                                    action="completed" if st == "completed"
                                    else "failed", result=st)
                            gateway.scheduler.finish_task(task_id)
                    data = json.dumps(parsed, ensure_ascii=False).encode()
            return self._send(status, data, ctype,
                              {"x-gateway-channel": ch["id"]})

        # -- DELETE -------------------------------------------------------
        def do_DELETE(self):
            path = self.path.split("?")[0]
            if not self._authed():
                return self._send(401, {"error": {"message": "unauthorized"},
                                        "x_error_category": "auth_expired"})
            m = re.match(r"^/v1/videos/([^/]+)$", path)
            if not m:
                return self._send(404, {"error": {"message": "not found"},
                                        "x_error_category": "not_found"})
            task_id = m.group(1)
            route, ch = gateway.task_channel(task_id)
            if not ch:
                return self._send(404, {
                    "error": {"message": f"unknown task {task_id}"},
                    "x_error_category": "not_found"})
            status, headers, resp = gateway._upstream(
                ch, "DELETE", f"/videos/{task_id}")
            data = resp.read()
            resp.close()
            with gateway.lock:
                gateway.scheduler.finish_task(task_id)
            ctype = (headers.get("Content-Type", "application/json")
                     if headers else "application/json")
            return self._send(status, data, ctype,
                              {"x-gateway-channel": ch["id"]})

        # -- POST ---------------------------------------------------------
        def do_POST(self):
            path = self.path.split("?")[0]
            raw = self._read_raw()
            if not self._authed():
                return self._send(401, {"error": {"message": "unauthorized"},
                                        "x_error_category": "auth_expired"})
            if path == "/gateway/probe":
                with gateway.lock:
                    return self._send(200, {
                        "probes": gateway.scheduler.probe_all(force=True)})
            m = re.match(r"^/gateway/channels/([^/]+)/clear$", path)
            if m:
                with gateway.lock:
                    try:
                        gateway.scheduler.clear_status(m.group(1))
                    except Exception as e:
                        return self._send(404, {
                            "error": {"message": str(e)},
                            "x_error_category": "not_found"})
                    ch = gateway.scheduler.get_channel(m.group(1))
                return self._send(200, {"id": ch["id"],
                                        "status": ch["status"]})
            if path in SYNC_PATHS or path == "/v1/videos":
                return self._forward(path, raw)
            m = re.match(r"^/v1/videos/([^/]+)/cancel$", path)
            if m:
                self.command = "DELETE"
                return self.do_DELETE()
            return self._send(404, {"error": {"message": "not found"},
                                    "x_error_category": "not_found"})

        def _forward(self, path, raw):
            # chat SSE：stream=true 走流式透传
            if path in ("/v1/chat/completions", "/v1/responses"):
                try:
                    want_stream = bool(json.loads(
                        raw.decode("utf-8") or "{}").get("stream"))
                except Exception:
                    want_stream = False
                if want_stream:
                    status, channel, chunks = gateway.route_stream(
                        path, raw, self.headers.get("Content-Type", ""),
                        self._features(raw), self._episode_key(),
                        self.headers.get("Idempotency-Key", ""))
                    ctype = "text/event-stream" if status < 400 \
                        else "application/json"
                    self.send_response(status)
                    self.send_header("Content-Type", ctype)
                    self.send_header("x-gateway-channel", channel or "")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    for chunk in chunks:
                        self.wfile.write(chunk)
                        self.wfile.flush()
                    self.close_connection = True
                    return
            features = self._features(raw)
            idem = self.headers.get("Idempotency-Key", "")
            is_video = path == "/v1/videos"
            status, headers, data, meta = gateway.route(
                path, raw, self.headers.get("Content-Type", ""),
                features, self._episode_key(), idem, hold=is_video)
            ctype = (headers.get("Content-Type", "application/json")
                     if headers else "application/json")
            # SSE / 非 JSON 原样透传
            if "json" not in ctype:
                return self._send(status, data, ctype, {
                    "x-gateway-channel": meta.get("channel") or ""})
            try:
                parsed = json.loads(data.decode("utf-8", "ignore"))
            except Exception:
                parsed = None
            if isinstance(parsed, dict):
                gw = parsed.setdefault("x_gateway", {})
                if meta.get("channel"):
                    gw.setdefault("channel", meta["channel"])
                if meta.get("failovers"):
                    gw.setdefault("failovers", meta["failovers"])
                if is_video and status < 400 and parsed.get("id"):
                    with gateway.lock:
                        gateway.scheduler.bind_task(
                            parsed["id"], meta["channel"], idem)
                data = json.dumps(parsed, ensure_ascii=False).encode()
            elif is_video and status < 400 and meta.get("channel"):
                with gateway.lock:
                    gateway.scheduler.release(meta["channel"])
            return self._send(status, data, ctype, {
                "x-gateway-channel": meta.get("channel") or ""})

    return Handler


def serve(config_path, host, port, db_path):
    config = load_config(config_path)
    gateway = Gateway(config, db_path)
    gateway_key = os.environ.get("GATEWAY_API_KEY", "")
    server = ThreadingHTTPServer((host, port),
                                 make_handler(gateway, gateway_key))
    print(f"muse-canvas gateway listening on http://{host}:{port}/v1 "
          f"channels={[c['id'] for c in config['channels']]}",
          flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


def main():
    ap = argparse.ArgumentParser(description="muse-canvas 外挂路由网关")
    ap.add_argument("--config", default=str(HERE / "channels.json"),
                    help="渠道配置 JSON（默认 gateway/channels.json）")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=18721)
    ap.add_argument("--db", default=str(HERE / "data" / "gateway.db"),
                    help="网关 SQLite（记账/亲和/任务路由）")
    args = ap.parse_args()
    if not Path(args.config).exists():
        sys.exit(f"配置文件不存在: {args.config}\n"
                 f"先复制 channels.example.json 为 channels.json 并改地址")
    serve(args.config, args.host, args.port, args.db)


if __name__ == "__main__":
    main()
