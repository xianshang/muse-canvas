#!/usr/bin/env python3
"""muse-canvas channel scheduler.

统一调度多个 muse2api 渠道（实例），目的仅限：
能力分工、健康故障改派、负载均衡、分渠道记账。

轮询策略（按渠道能力 capabilities.account_rotation 区分）：
- 默认（account_rotation=false，单账号实例）：渠道层不做多账号轮询，
  quota_exhausted 时该渠道停派 + 告警，任务进入 waiting_quota 留队列等恢复。
- 启用网关内轮询（account_rotation=true，如接入 muse2api 多账号网关）：
  多账号轮询、额度故障转移、账号级独立代理全部由网关内账号池承担；
  渠道层仅按渠道健康调度，网关返回 quota_exhausted 视为全池耗尽才停派告警。

渠道 = 一个 muse2api 实例（经 p1 适配层或直连契约）。
本地 Key 只存环境变量名（api_key_env），不明文落库/日志/报告。
"""
import argparse
import json
import os
import re
import sqlite3
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
DEFAULT_DB = HERE / "data" / "channels.db"

STATUSES = ("available", "auth_expired", "quota_exhausted", "down", "busy")
# 故障改派只对这两类；quota 明确不在其中（停派留队列）。
FAILOVER_CATEGORIES = ("auth_expired", "protocol_error")
ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def _validate_base_url(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("base_url 必须是 http(s) URL")
    raw = value.strip().rstrip("/")
    try:
        parts = urlsplit(raw)
        if (parts.scheme not in ("http", "https") or not parts.hostname
                or parts.username is not None or parts.password is not None
                or parts.query or parts.fragment
                or any(ord(c) < 32 for c in raw)):
            raise ValueError
        port = parts.port
        netloc = parts.hostname
        if ":" in netloc and not netloc.startswith("["):
            netloc = f"[{netloc}]"
        if port:
            netloc += f":{port}"
        return f"{parts.scheme}://{netloc}{parts.path.rstrip('/')}"
    except (ValueError, UnicodeError):
        raise ValueError("base_url 不得包含 userinfo、query 或 fragment，且必须是有效 http(s) URL")


def _validate_api_key_env(value):
    if value in (None, ""):
        return ""
    if not isinstance(value, str):
        raise ValueError("api_key_env 必须是环境变量名，不能填写明文密钥")
    candidate = value.strip()
    if not ENV_NAME_RE.fullmatch(candidate):
        raise ValueError("api_key_env 必须是环境变量名，不能填写明文密钥")
    suspicious = re.compile(
        r"(?i)^(?:bearer\s+|sk[-_]|pk[-_]|eyJ|gh[pousr]_|xox[baprs]-)"
    )
    if suspicious.search(candidate) or (
        len(candidate) >= 24 and candidate.islower() and "_" not in candidate
    ):
        raise ValueError("api_key_env 疑似为明文密钥；只允许保存环境变量名")
    return candidate


def _safe_legacy_value(value, validator):
    try:
        return validator(value)
    except (TypeError, ValueError):
        return ""

SCHEMA = """
CREATE TABLE IF NOT EXISTS channels(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT 'other',      -- yonglanws/czg/other
  base_url TEXT NOT NULL,                    -- 含 /v1
  api_key_env TEXT NOT NULL DEFAULT '',      -- 只存环境变量名
  concurrency INTEGER NOT NULL DEFAULT 1,
  capabilities TEXT NOT NULL DEFAULT '{}',   -- JSON
  status TEXT NOT NULL DEFAULT 'available',
  status_note TEXT DEFAULT '',
  in_flight INTEGER NOT NULL DEFAULT 0,
  last_probe REAL,
  created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS affinity(
  episode_key TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  updated REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts REAL NOT NULL,
  day TEXT NOT NULL,
  channel_id TEXT,
  episode_key TEXT DEFAULT '',
  shot_ref TEXT DEFAULT '',
  task_id TEXT DEFAULT '',
  idempotency_key TEXT DEFAULT '',
  action TEXT NOT NULL,        -- dispatch/submit/completed/failed/waiting_quota/blocked/failover
  result TEXT DEFAULT '',
  error_category TEXT DEFAULT '',
  reason TEXT DEFAULT '',
  duration_s REAL
);
CREATE TABLE IF NOT EXISTS task_routes(
  task_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  idempotency_key TEXT DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0
);
"""


def _now():
    return time.time()


def _day(ts=None):
    return time.strftime("%Y-%m-%d", time.localtime(ts or _now()))


class ChannelScheduler:
    def __init__(self, db_path=DEFAULT_DB, probe_interval_s=60):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.probe_interval_s = probe_interval_s
        # check_same_thread=False：网关多线程进程复用调度器时由调用方
        # 持锁串行化（gateway.Gateway.lock）；单进程内调度用法不受影响。
        self.db = sqlite3.connect(self.db_path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self._scrub_legacy_config()
        self.db.commit()

    def _scrub_legacy_config(self):
        """Remove invalid legacy values before any channel row can be returned."""
        rows = self.db.execute(
            "SELECT id,base_url,api_key_env FROM channels"
        ).fetchall()
        for row in rows:
            safe_base = _safe_legacy_value(row["base_url"], _validate_base_url)
            safe_env = _safe_legacy_value(row["api_key_env"], _validate_api_key_env)
            if safe_base != row["base_url"] or safe_env != row["api_key_env"]:
                self.db.execute(
                    "UPDATE channels SET base_url=?,api_key_env=? WHERE id=?",
                    (safe_base, safe_env, row["id"]),
                )

    # -- registry ---------------------------------------------------------
    def add_channel(self, channel_id, name, branch, base_url, api_key_env="",
                    concurrency=1, capabilities=None):
        base_url = _validate_base_url(base_url)
        api_key_env = _validate_api_key_env(api_key_env)
        caps = {
            "multi_reference": False, "single_reference": True,
            "last_frame": False, "max_n": 1,
            "last_frame_mode": "none", "muse2api_compat": False,
            "seconds_min": 4, "seconds_max": 30,
            "models": ["muse-video-2.0"],
        }
        raw_caps = capabilities or {}
        caps.update(raw_caps)
        # last_frame_mode 语义：
        #   native       = 上游原生支持 last_frame 字段（原样透传）
        #   image_append = 上游为 muse2api 兼容协议，无 last_frame；
        #                  将尾帧追加为 images 最后一张参考图并在提示词中注明尾帧
        #   none         = 不支持尾帧控制
        if "last_frame_mode" not in raw_caps:
            caps["last_frame_mode"] = "native" if caps.get("last_frame") else "none"
        elif caps["last_frame_mode"] == "image_append":
            caps["last_frame"] = True
        self.db.execute(
            "INSERT INTO channels(id,name,branch,base_url,api_key_env,"
            "concurrency,capabilities,status,created) VALUES(?,?,?,?,?,?,?,"
            "'available',?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,"
            "branch=excluded.branch,base_url=excluded.base_url,"
            "api_key_env=excluded.api_key_env,"
            "concurrency=excluded.concurrency,"
            "capabilities=excluded.capabilities",
            (channel_id, name, branch, base_url.rstrip("/"), api_key_env,
             int(concurrency), json.dumps(caps, ensure_ascii=False), _now()))
        self.db.commit()
        return self.get_channel(channel_id)

    def get_channel(self, channel_id):
        row = self.db.execute("SELECT * FROM channels WHERE id=?",
                              (channel_id,)).fetchone()
        return self._view(row) if row else None

    def list_channels(self):
        rows = self.db.execute(
            "SELECT * FROM channels ORDER BY id").fetchall()
        return [self._view(r) for r in rows]

    def _view(self, row):
        d = dict(row)
        raw_base_url = d.get("base_url")
        raw_api_key_env = d.get("api_key_env")
        d["base_url"] = _safe_legacy_value(raw_base_url, _validate_base_url)
        d["api_key_env"] = _safe_legacy_value(raw_api_key_env,
                                                _validate_api_key_env)
        warnings = []
        if raw_base_url and not d["base_url"]:
            warnings.append("legacy base_url 已隐藏：包含 userinfo、query、fragment 或格式无效")
        if raw_api_key_env and not d["api_key_env"]:
            warnings.append("legacy api_key_env 已隐藏：不是安全的环境变量名")
        if warnings:
            d["config_warning"] = "；".join(warnings)
        d["capabilities"] = json.loads(d["capabilities"] or "{}")
        d["today_usage"] = self.db.execute(
            "SELECT COUNT(*) c FROM ledger WHERE channel_id=? AND day=? "
            "AND action='submit' AND result='accepted'",
            (d["id"], _day())).fetchone()["c"]
        # busy 是派生状态：可用但并发已满
        d["effective_status"] = (
            "busy" if d["status"] == "available"
            and d["in_flight"] >= d["concurrency"] else d["status"])
        return d

    def set_status(self, channel_id, status, note=""):
        assert status in STATUSES, status
        self.db.execute(
            "UPDATE channels SET status=?,status_note=? WHERE id=?",
            (status, note[:300], channel_id))
        self.db.commit()

    def clear_status(self, channel_id):
        """人工/定时恢复（如额度窗口重置后），回 available。"""
        self.set_status(channel_id, "available", "cleared")

    # -- probe ------------------------------------------------------------
    def _key(self, ch):
        env = _safe_legacy_value(ch.get("api_key_env"), _validate_api_key_env)
        return os.environ.get(env, "") if env else ""

    def _http(self, method, url, key="", body=None, headers=None, timeout=5):
        hdrs = {}
        if key:
            hdrs["Authorization"] = f"Bearer {key}"
        if headers:
            hdrs.update(headers)
        data = json.dumps(body).encode() if body is not None else None
        if data:
            hdrs["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=hdrs,
                                     method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                payload = resp.read()
                try:
                    return resp.status, json.loads(payload or b"{}")
                except json.JSONDecodeError:
                    return resp.status, {"raw": payload[:200].decode(
                        "utf-8", "replace")}
        except urllib.error.HTTPError as e:
            payload = e.read()
            try:
                return e.code, json.loads(payload or b"{}")
            except json.JSONDecodeError:
                return e.code, {"error": {"message": payload[:200].decode(
                    "utf-8", "replace")}}

    def probe(self, channel_id):
        ch = self.get_channel(channel_id)
        if not ch:
            raise KeyError(channel_id)
        base = ch["base_url"]
        origin = base[:-3] if base.endswith("/v1") else base
        key = self._key(ch)
        result = {"channel_id": channel_id, "healthz": None,
                  "models": None, "account_available": None}
        try:
            hs, _ = self._http("GET", origin + "/healthz", key)
            result["healthz"] = hs
            ms, body = self._http("GET", base + "/models", key)
            result["models"] = ms
            caps = (body or {}).get("x_capabilities") or {}
            result["account_available"] = caps.get("account_available")
            result["reported_capabilities"] = caps
        except Exception as e:  # 连接失败等
            result["error"] = f"{type(e).__name__}: {e}"[:200]
        self.db.execute("UPDATE channels SET last_probe=? WHERE id=?",
                        (_now(), channel_id))
        self.db.commit()
        if result.get("error") or result["healthz"] != 200 \
                or result["models"] != 200:
            # 探测失败自动摘除；quota 状态不被探测覆盖（等恢复窗口）
            if ch["status"] != "quota_exhausted":
                self.set_status(channel_id, "down",
                                f"probe failed {result}")
        elif result["account_available"] is False:
            if ch["status"] != "quota_exhausted":
                self.set_status(channel_id, "auth_expired",
                                "account_available=false")
        else:
            if ch["status"] in ("down", "auth_expired"):
                self.set_status(channel_id, "available", "probe ok")
        result["status"] = self.get_channel(channel_id)["status"]
        return result

    def probe_all(self, force=False):
        out = []
        for ch in self.list_channels():
            if not force and ch["last_probe"] and \
                    _now() - ch["last_probe"] < self.probe_interval_s:
                out.append({"channel_id": ch["id"], "skipped": "interval"})
                continue
            out.append(self.probe(ch["id"]))
        return out

    # -- dispatch ---------------------------------------------------------
    @staticmethod
    def _eligible(ch, req):
        caps = ch["capabilities"]
        reasons = []
        if req.get("multi_reference") and not caps.get("multi_reference"):
            reasons.append("不支持多参考图")
        if req.get("last_frame") and not caps.get("last_frame"):
            reasons.append("不支持尾帧")
        if int(req.get("n", 1)) > int(caps.get("max_n", 1)):
            reasons.append(f"n>{caps.get('max_n', 1)}")
        sec = req.get("seconds")
        if sec is not None and not (
                caps.get("seconds_min", 4) <= sec <= caps.get("seconds_max", 30)):
            reasons.append("时长超范围")
        model = req.get("model")
        if model and caps.get("models") and model not in caps["models"]:
            reasons.append(f"不支持模型 {model}")
        return reasons

    def dispatch(self, req, exclude=()):
        """req: {multi_reference,last_frame,n,seconds,model,episode_key,
        shot_ref}. 返回 {ok,channel,reason} 或 {ok:False,blocked,reason}。"""
        episode_key = req.get("episode_key", "")
        candidates, blocked_reasons = [], {}
        for ch in self.list_channels():
            if ch["id"] in exclude:
                blocked_reasons[ch["id"]] = "excluded(故障改派)"
                continue
            if ch["status"] != "available":
                blocked_reasons[ch["id"]] = f"status={ch['status']}"
                continue
            bad = self._eligible(ch, req)
            if bad:
                blocked_reasons[ch["id"]] = ";".join(bad)
                continue
            if ch["in_flight"] >= ch["concurrency"]:
                blocked_reasons[ch["id"]] = "并发已满(busy)"
                continue
            candidates.append(ch)
        if not candidates:
            reason = "无渠道可接: " + ", ".join(
                f"{k}({v})" for k, v in blocked_reasons.items())
            self._ledger(None, episode_key, req.get("shot_ref", ""),
                         action="blocked", result="blocked", reason=reason)
            return {"ok": False, "blocked": True, "reason": reason,
                    "channel_reasons": blocked_reasons}
        aff = None
        if episode_key:
            row = self.db.execute(
                "SELECT channel_id FROM affinity WHERE episode_key=?",
                (episode_key,)).fetchone()
            aff = row["channel_id"] if row else None
        # 亲和优先；其次能力最简的合格渠道（把多参考/尾帧渠道留给
        # 真正需要的镜头）；再负载最少
        def special(c):
            caps = c["capabilities"]
            return int(bool(caps.get("multi_reference"))) + \
                int(bool(caps.get("last_frame")))
        candidates.sort(key=lambda c: (0 if c["id"] == aff else 1,
                                       special(c), c["in_flight"],
                                       c["today_usage"], c["id"]))
        chosen = candidates[0]
        why = []
        if req.get("multi_reference"):
            why.append("多参考图能力匹配")
        if req.get("last_frame"):
            mode = chosen["capabilities"].get("last_frame_mode", "native")
            why.append("尾帧能力匹配(尾帧参考图适配)"
                       if mode == "image_append" else "尾帧能力匹配(原生尾帧)")
        if chosen["id"] == aff:
            why.append("同集亲和")
        why.append(f"负载 in_flight={chosen['in_flight']}/"
                   f"{chosen['concurrency']}")
        reason = "; ".join(why)
        self.db.execute(
            "UPDATE channels SET in_flight=in_flight+1 WHERE id=?",
            (chosen["id"],))
        if episode_key and not aff:
            self.db.execute(
                "INSERT OR REPLACE INTO affinity VALUES(?,?,?)",
                (episode_key, chosen["id"], _now()))
        self.db.commit()
        self._ledger(chosen["id"], episode_key, req.get("shot_ref", ""),
                     action="dispatch", result="assigned", reason=reason)
        return {"ok": True, "channel": self.get_channel(chosen["id"]),
                "reason": reason, "channel_reasons": blocked_reasons}

    def release(self, channel_id):
        self.db.execute(
            "UPDATE channels SET in_flight=MAX(in_flight-1,0) WHERE id=?",
            (channel_id,))
        self.db.commit()

    # -- ledger / usage ---------------------------------------------------
    def _ledger(self, channel_id, episode_key="", shot_ref="", task_id="",
                idempotency_key="", action="", result="",
                error_category="", reason="", duration_s=None):
        ts = _now()
        self.db.execute(
            "INSERT INTO ledger(ts,day,channel_id,episode_key,shot_ref,"
            "task_id,idempotency_key,action,result,error_category,reason,"
            "duration_s) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (ts, _day(ts), channel_id, episode_key, shot_ref, task_id,
             idempotency_key, action, result, error_category, reason[:500],
             duration_s))
        self.db.commit()

    def usage_summary(self, day=None):
        day = day or _day()
        rows = self.db.execute(
            "SELECT channel_id, action, result, error_category, COUNT(*) c "
            "FROM ledger WHERE day=? GROUP BY channel_id,action,result,"
            "error_category ORDER BY channel_id,action", (day,)).fetchall()
        summary = {}
        for r in rows:
            key = r["channel_id"] or "(none)"
            s = summary.setdefault(key, {"submitted": 0, "completed": 0,
                                         "failed": 0, "waiting_quota": 0,
                                         "blocked": 0, "failovers": 0,
                                         "errors": {}})
            if r["action"] == "submit" and r["result"] == "accepted":
                s["submitted"] += r["c"]
            elif r["action"] == "completed":
                s["completed"] += r["c"]
            elif r["action"] == "failed":
                s["failed"] += r["c"]
            elif r["action"] == "waiting_quota":
                s["waiting_quota"] += r["c"]
            elif r["action"] == "blocked":
                s["blocked"] += r["c"]
            elif r["action"] == "failover":
                s["failovers"] += r["c"]
            if r["error_category"]:
                s["errors"][r["error_category"]] = \
                    s["errors"].get(r["error_category"], 0) + r["c"]
        return {"day": day, "channels": summary}

    # -- task routing (for ScheduledClient) -------------------------------
    def bind_task(self, task_id, channel_id, idempotency_key=""):
        self.db.execute(
            "INSERT OR REPLACE INTO task_routes VALUES(?,?,?,0)",
            (task_id, channel_id, idempotency_key))
        self.db.commit()

    def route_of(self, task_id):
        row = self.db.execute(
            "SELECT * FROM task_routes WHERE task_id=?",
            (task_id,)).fetchone()
        return dict(row) if row else None

    def finish_task(self, task_id):
        route = self.route_of(task_id)
        if route and not route["done"]:
            self.db.execute(
                "UPDATE task_routes SET done=1 WHERE task_id=?", (task_id,))
            self.db.commit()
            self.release(route["channel_id"])
        return route


def requirements_from_params(params):
    """从生成参数推导镜头需求（供 P3 逐镜头派单）。"""
    refs = params.get("reference_images") or params.get("image") or []
    if isinstance(refs, str):
        refs = [refs]
    orch = params.get("x_orchestrator") or {}
    episode_key = ""
    if orch.get("project_id") is not None:
        episode_key = f"{orch['project_id']}:ep{orch.get('episode', 1)}"
    return {
        "multi_reference": len(refs) > 1,
        "last_frame": bool(params.get("last_frame")),
        "n": int(params.get("n", 1)),
        "seconds": params.get("seconds"),
        "model": params.get("model"),
        "episode_key": episode_key,
        "shot_ref": str(orch.get("shot_id", "")),
    }


def error_category_of(status, body):
    body = body or {}
    err = body.get("error") or {}
    cat = body.get("x_error_category") or err.get("category")
    if cat:
        return cat
    code = str(err.get("code", ""))
    msg = str(err.get("message", "")).lower()
    if "quota" in code or "quota" in msg or "limit" in msg:
        return "quota_exhausted"
    if status in (401, 403) or "no_account" in code or "auth" in code:
        return "auth_expired"
    if "content" in code or "reject" in msg:
        return "content_rejected"
    return "protocol_error"


class ScheduledClient:
    """与 p3 AdapterClient 同接口（submit/poll/content），逐镜头问调度器
    要渠道。orchestrator.run_queue(client=ScheduledClient(...)) 即可，
    P3 代码零改动。

    故障策略：
    - auth_expired/protocol_error：标记渠道、改派其他合格渠道，
      幂等键不变；
    - quota_exhausted：渠道停派+告警，任务记 waiting_quota，
      原样返回错误给编排层停队列，绝不换号续跑；
    - content_rejected：原样返回，待改提示词。
    """

    def __init__(self, scheduler, timeout=60):
        self.scheduler = scheduler
        self.timeout = timeout
        self.alerts = []

    def _call(self, ch, method, path, body=None, headers=None, raw=False):
        key = self.scheduler._key(ch)
        hdrs = {"Authorization": f"Bearer {key}"} if key else {}
        if headers:
            hdrs.update(headers)
        data = json.dumps(body).encode() if body is not None else None
        if data:
            hdrs["Content-Type"] = "application/json"
        req = urllib.request.Request(ch["base_url"] + path, data=data,
                                     headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                payload = resp.read()
                if raw:
                    return resp.status, payload
                return resp.status, json.loads(payload or b"{}")
        except urllib.error.HTTPError as e:
            payload = e.read()
            if raw:
                return e.code, payload
            try:
                return e.code, json.loads(payload or b"{}")
            except json.JSONDecodeError:
                return e.code, {"error": {"message": payload[:300].decode(
                    "utf-8", "replace")}}
        except Exception as e:
            return 0, {"error": {"message": f"{type(e).__name__}: {e}"[:300]},
                       "x_error_category": "protocol_error"}

    def submit(self, params, idempotency_key):
        sched = self.scheduler
        req = requirements_from_params(params)
        exclude = []
        started = _now()
        while True:
            decision = sched.dispatch(req, exclude=exclude)
            if not decision["ok"]:
                return 503, {"error": {"message": decision["reason"],
                                       "code": "no_channel_available"},
                             "x_error_category": "protocol_error",
                             "x_blocked": True}
            ch = decision["channel"]
            status, body = self._call(
                ch, "POST", "/videos", params,
                headers={"Idempotency-Key": idempotency_key})
            if status < 400:
                task_id = (body or {}).get("id", "")
                sched.bind_task(task_id, ch["id"], idempotency_key)
                sched._ledger(ch["id"], req["episode_key"], req["shot_ref"],
                              task_id=task_id,
                              idempotency_key=idempotency_key,
                              action="submit", result="accepted",
                              reason=decision["reason"],
                              duration_s=_now() - started)
                body = dict(body or {})
                body["x_channel"] = {"id": ch["id"], "branch": ch["branch"],
                                     "reason": decision["reason"]}
                return status, body
            cat = error_category_of(status, body)
            sched.release(ch["id"])
            if cat == "quota_exhausted":
                sched.set_status(ch["id"], "quota_exhausted",
                                 "quota exhausted: 停派告警，任务留队列")
                alert = (f"[ALERT] 渠道 {ch['id']} 额度耗尽，已停派；"
                         f"任务 {req['shot_ref'] or idempotency_key} "
                         f"进入 waiting_quota，等恢复，不换号续跑")
                self.alerts.append(alert)
                sched._ledger(ch["id"], req["episode_key"], req["shot_ref"],
                              idempotency_key=idempotency_key,
                              action="waiting_quota", result="waiting",
                              error_category=cat, reason=alert)
                body = dict(body or {})
                body["x_error_category"] = cat
                body["x_waiting_quota"] = True
                body["x_alert"] = alert
                return status, body
            sched._ledger(ch["id"], req["episode_key"], req["shot_ref"],
                          idempotency_key=idempotency_key, action="failed",
                          result="submit_failed", error_category=cat,
                          reason=str((body or {}).get("error", {}))[:300])
            if cat in FAILOVER_CATEGORIES:
                sched.set_status(
                    ch["id"],
                    "auth_expired" if cat == "auth_expired" else "down",
                    f"submit {cat}, failover")
                exclude.append(ch["id"])
                sched._ledger(ch["id"], req["episode_key"], req["shot_ref"],
                              idempotency_key=idempotency_key,
                              action="failover", result="redispatch",
                              error_category=cat,
                              reason="故障改派，幂等键不变")
                continue
            body = dict(body or {})
            body["x_error_category"] = cat
            return status, body

    def poll(self, task_id):
        sched = self.scheduler
        route = sched.route_of(task_id)
        if not route:
            return 404, {"error": {"message": "unknown task route"},
                         "x_error_category": "protocol_error"}
        ch = sched.get_channel(route["channel_id"])
        status, body = self._call(ch, "GET", f"/videos/{task_id}")
        state = (body or {}).get("status")
        if state in ("completed", "failed"):
            sched.finish_task(task_id)
            cat = error_category_of(status, body) if state == "failed" else ""
            sched._ledger(ch["id"], task_id=task_id,
                          idempotency_key=route["idempotency_key"],
                          action=state, result=state, error_category=cat)
            if state == "failed" and cat == "quota_exhausted":
                sched.set_status(ch["id"], "quota_exhausted",
                                 "poll quota: 停派告警")
                self.alerts.append(
                    f"[ALERT] 渠道 {ch['id']} 轮询发现额度耗尽，已停派")
        return status, body

    def content(self, task_id):
        route = self.scheduler.route_of(task_id)
        if not route:
            return 404, b""
        ch = self.scheduler.get_channel(route["channel_id"])
        return self._call(ch, "GET", f"/videos/{task_id}/content", raw=True)


def main():
    ap = argparse.ArgumentParser(description="muse-canvas 渠道调度层")
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--probe-interval", type=int, default=60)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("add")
    p.add_argument("id"); p.add_argument("--name", default="")
    p.add_argument("--branch", default="other")
    p.add_argument("--base-url", required=True)
    p.add_argument("--api-key-env", default="")
    p.add_argument("--concurrency", type=int, default=1)
    p.add_argument("--capabilities", default="{}")
    sub.add_parser("list")
    p = sub.add_parser("probe"); p.add_argument("id", nargs="?")
    p = sub.add_parser("dispatch"); p.add_argument("req_json")
    p = sub.add_parser("clear"); p.add_argument("id")
    sub.add_parser("usage")
    a = ap.parse_args()
    sched = ChannelScheduler(a.db, probe_interval_s=a.probe_interval)
    if a.cmd == "add":
        out = sched.add_channel(a.id, a.name or a.id, a.branch, a.base_url,
                                a.api_key_env, a.concurrency,
                                json.loads(a.capabilities))
    elif a.cmd == "list":
        out = sched.list_channels()
    elif a.cmd == "probe":
        out = sched.probe(a.id) if a.id else sched.probe_all(force=True)
    elif a.cmd == "dispatch":
        out = sched.dispatch(json.loads(a.req_json))
    elif a.cmd == "clear":
        sched.clear_status(a.id)
        out = sched.get_channel(a.id)
    else:
        out = sched.usage_summary()
    print(json.dumps(out, ensure_ascii=False, indent=2, default=str))


if __name__ == "__main__":
    main()
