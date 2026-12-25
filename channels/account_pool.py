#!/usr/bin/env python3
"""Read-only Muse2API account pool proxy with strict secret stripping.

Queries a channel's local muse2api admin endpoints:
  GET <admin_root>/admin/accounts
  GET <admin_root>/admin/tasks

Auth uses the channel's ``api_key_env`` environment variable (never stored,
echoed, logged, or returned). All cookies, cookie headers, proxy credentials,
passwords, tokens and API keys are stripped before returning display-safe
fields only.

The read paths (``fetch_account_pool``) never mutate anything upstream. The
only write path is ``import_accounts``, an explicit user-triggered passthrough
to muse2api ``POST /admin/accounts`` (``batch`` lines + optional proxy): the
pasted cookie text is forwarded verbatim and is never stored, logged, echoed
in responses, or included in error messages.
"""
import json
import os
import re
import socket
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit

# Keys that must never leave this module
SENSITIVE_KEY_RE = re.compile(
    r"(cookie|secret|passw|token|apikey|api_key|authorization|auth_header|"
    r"session|credential|proxy|fingerprint|storage_state|header|private)",
    re.IGNORECASE,
)

# Allowlisted display fields for accounts (plus quota snapshot fields)
ACCOUNT_SAFE_KEYS = (
    "id", "label", "name", "enabled", "ok", "status", "state", "note",
    "disabled_reason", "error", "health",
    "expires_at", "weekly_reset", "weekly_used_pct", "extra_left",
    "daily_reset", "daily_used_pct", "daily_left",
    "video_cooldown_until", "video_cooldown_reason",
    "last_used", "last_used_at", "busy", "in_use", "active",
    "current_task_id", "last_task_id", "last_task",
    "created_at", "updated_at", "success_count", "fail_count",
    "task_count", "total_tasks", "priority", "weight",
)

TASK_SAFE_KEYS = (
    "id", "task_id", "job_id", "type", "kind", "model", "status", "state",
    "progress", "account_id", "account_label", "created_at", "started_at",
    "finished_at", "updated_at", "completed_at", "duration", "duration_s",
    "error", "error_message", "video_mode", "channel_id",
)

COOKIE_VALUE_RE = re.compile(r"^[^=\s;]+=[^;\s]+(;\s*[^=\s;]+=[^;\s]+)+$")
SENSITIVE_ASSIGNMENT_RE = re.compile(
    r"(?i)\b(session|session_id|access_token|refresh_token|token|api[_-]?key|"
    r"authorization|cookie|password|secret)\s*=\s*[^\s;,\"']+"
)
ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def _valid_base_url(value):
    """Return a usable base URL, never accepting credentials/query/fragment."""
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip().rstrip("/")
    try:
        parts = urlsplit(raw)
        if (parts.scheme not in ("http", "https") or not parts.hostname
                or parts.username is not None or parts.password is not None
                or parts.query or parts.fragment
                or any(ord(c) < 32 for c in raw)):
            return None
        port = parts.port
        netloc = parts.hostname
        if ":" in netloc and not netloc.startswith("["):
            netloc = f"[{netloc}]"
        if port:
            netloc += f":{port}"
        return f"{parts.scheme}://{netloc}{parts.path.rstrip('/')}"
    except (ValueError, UnicodeError):
        return None


def _valid_api_key_env(value):
    """Accept an env-var name, but reject common pasted plaintext key forms."""
    if value in (None, ""):
        return ""
    if not isinstance(value, str):
        return None
    candidate = value.strip()
    if not ENV_NAME_RE.fullmatch(candidate):
        return None
    suspicious = re.compile(
        r"(?i)^(?:bearer\s+|sk[-_]|pk[-_]|eyJ|gh[pousr]_|xox[baprs]-)"
    )
    if suspicious.search(candidate) or (
        len(candidate) >= 24 and candidate.islower() and "_" not in candidate
    ):
        return None
    return candidate


def _redact_key(text, api_key):
    if not text:
        return text
    text = str(text)
    if api_key and len(api_key) >= 3:
        text = text.replace(api_key, "[redacted]")
    # Redact URL userinfo and bearer tokens in error snippets
    text = re.sub(r"(https?://)[^/@\s]+@", r"\1[redacted]@", text)
    text = re.sub(r"(?i)bearer\s+[A-Za-z0-9._~+/-]{6,}", "Bearer [redacted]", text)
    return text[:400]


def _is_sensitive_key(key):
    return bool(SENSITIVE_KEY_RE.search(str(key or "")))


def _strip_proxy(value):
    """Keep only scheme://host[:port] (never credentials or query)."""
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return None
        if "://" not in s:
            # Bare host:port or credential string — strip anything userinfo-like
            if "@" in s:
                return s.rsplit("@", 1)[-1][:120]
            return s[:120]
        try:
            parts = urlsplit(s)
            host = parts.hostname or ""
            port = f":{parts.port}" if parts.port else ""
            if not host:
                return None
            return f"{parts.scheme}://{host}{port}"
        except Exception:
            return None
    if isinstance(value, dict):
        server = value.get("server") or value.get("url") or value.get("proxy")
        if isinstance(server, str) and server.strip():
            return _strip_proxy(server)
        out = {}
        for k, v in value.items():
            kl = str(k).lower()
            if kl in ("host", "port", "scheme", "type", "enabled"):
                out[k] = v
        return out or None
    return None


def _sanitize_string(value, api_key=""):
    s = str(value)
    if COOKIE_VALUE_RE.match(s.strip()):
        return "[redacted-cookie]"
    if re.search(r"(?i)\b(set-cookie|cookie)\s*:", s):
        return "[redacted-cookie]"
    if re.search(r"(?i)\bbearer\s+[A-Za-z0-9._~+/-]{6,}", s):
        return "[redacted-token]"
    if api_key and len(api_key) >= 3 and api_key in s:
        return "[redacted-key]"
    s = SENSITIVE_ASSIGNMENT_RE.sub(
        lambda match: f"{match.group(1)}=[redacted]", s
    )
    return s[:500]


def sanitize_value(obj, depth=0, api_key=""):
    """Recursively strip sensitive keys and cookie/token-like string values."""
    if depth > 8:
        return None
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            key = str(k)
            kl = key.lower()
            if _is_sensitive_key(key):
                # Keep a credential-free proxy host for transparency, never creds
                if kl == "proxy" and v is not None:
                    safe_proxy = _strip_proxy(v)
                    if safe_proxy:
                        out["proxy_host"] = safe_proxy
                continue
            cleaned = sanitize_value(v, depth + 1, api_key)
            if cleaned is not None:
                out[key] = cleaned
        return out
    if isinstance(obj, list):
        cleaned_list = []
        for item in obj[:200]:
            c = sanitize_value(item, depth + 1, api_key)
            if c is not None:
                cleaned_list.append(c)
        return cleaned_list
    if isinstance(obj, str):
        return _sanitize_string(obj, api_key)
    if isinstance(obj, (int, float, bool)) or obj is None:
        return obj
    return _sanitize_string(str(obj), api_key)


def _display_status(acc):
    if acc.get("enabled") is False:
        return "disabled"
    cooldown = acc.get("video_cooldown_until")
    now = time.time()
    cooldown_active = False
    if cooldown not in (None, "", 0, "0"):
        if isinstance(cooldown, (int, float)):
            cooldown_active = cooldown > now
        elif isinstance(cooldown, str):
            # ISO-like or numeric string; if unparseable but non-empty and reason present, treat as cooldown
            try:
                cooldown_active = float(cooldown) > now
            except ValueError:
                cooldown_active = bool(acc.get("video_cooldown_reason"))
    if cooldown_active:
        return "cooldown"
    if acc.get("ok") is False or str(acc.get("status") or "").lower() in (
        "error", "failed", "expired", "invalid", "auth_expired", "disabled",
    ):
        return "error"
    if acc.get("busy") or acc.get("in_use") or acc.get("current_task_id"):
        return "busy"
    if acc.get("ok") is True or str(acc.get("status") or "").lower() in (
        "ok", "idle", "available", "ready", "healthy", "active", "standby",
    ):
        return "available"
    return "available"


def sanitize_account(raw, api_key=""):
    if not isinstance(raw, dict):
        return None
    # Start from sanitized full dict, then keep allowlist + safe nested quota
    cleaned_full = sanitize_value(raw, 0, api_key) or {}
    out = {}
    for k in ACCOUNT_SAFE_KEYS:
        if k in cleaned_full and cleaned_full[k] is not None:
            out[k] = cleaned_full[k]
    # Keep any extra non-sensitive scalar display fields not caught by allowlist
    for k, v in cleaned_full.items():
        if k in out or k in ("quota", "proxy_host"):
            continue
        if isinstance(v, (str, int, float, bool)) and not _is_sensitive_key(k):
            if len(str(v)) <= 200:
                out[k] = v
    # Lift quota snapshot fields to top level if missing
    quota = cleaned_full.get("quota")
    if isinstance(quota, dict):
        safe_quota = sanitize_value(quota, 1, api_key) or {}
        out["quota"] = safe_quota
        for qk in ("weekly_reset", "weekly_used_pct", "extra_left", "daily_reset", "daily_used_pct"):
            if out.get(qk) is None and qk in safe_quota:
                out[qk] = safe_quota[qk]
    if "proxy_host" in cleaned_full:
        out["proxy_host"] = cleaned_full["proxy_host"]
    out["display_status"] = _display_status(out)
    return out


def sanitize_task(raw, api_key=""):
    if not isinstance(raw, dict):
        return None
    cleaned = sanitize_value(raw, 0, api_key) or {}
    out = {}
    for k in TASK_SAFE_KEYS:
        if k in cleaned and cleaned[k] is not None:
            out[k] = cleaned[k]
    # Sanitize nested account dict if present
    if isinstance(raw.get("account"), dict):
        acc = raw["account"]
        out["account"] = {
            "id": sanitize_value(acc.get("id"), 1, api_key),
            "label": sanitize_value(acc.get("label") or acc.get("name"), 1, api_key),
        }
    # Ensure no stray cookie/secret fields leaked via unknown keys
    for k in list(out.keys()):
        if _is_sensitive_key(k):
            out.pop(k, None)
    if isinstance(out.get("error"), str):
        out["error"] = _redact_key(out["error"], api_key)
    if isinstance(out.get("error_message"), str):
        out["error_message"] = _redact_key(out["error_message"], api_key)
    return out


def _admin_root_of(base_url):
    base = (base_url or "").strip().rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3].rstrip("/")
    return base


def _http_get_json(url, headers, timeout):
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        payload = resp.read()
        try:
            return resp.status, json.loads(payload or b"{}")
        except json.JSONDecodeError:
            return resp.status, {"raw": payload[:200].decode("utf-8", "replace")}


def fetch_account_pool(channel, timeout=5.0, include_tasks=True, env=None):
    """Read-only query of a channel's muse2api /admin/accounts and /admin/tasks.

    Returns display-safe JSON with zero secrets, cookies, proxy credentials,
    passwords, tokens or API keys. Never mutates the channel or upstream.
    """
    env_map = env if env is not None else os.environ
    base_url = _valid_base_url(channel.get("base_url"))
    admin_root = _admin_root_of(base_url or "")
    key_env = _valid_api_key_env(channel.get("api_key_env"))
    invalid_key_env = bool(channel.get("api_key_env")) and key_env is None
    api_key = env_map.get(key_env, "") if key_env else ""

    base_result = {
        "ok": True,
        "read_only": True,
        "reachable": False,
        "status": "unknown",
        "channel_id": channel.get("id"),
        "channel_name": channel.get("name"),
        "admin_root": admin_root,
        "api_key_env": key_env or "",
        "fetched_at": time.time(),
        "accounts": [],
        "stats": {},
        "tasks": [],
        "tasks_status": "not_requested" if not include_tasks else "pending",
        "warning": None,
        "policy_note": ("账号池只读展示 + 显式批量导入：读取 /admin/accounts 与 /admin/tasks，"
                        "已剥离 cookies/cookie_header/proxy 凭据/密码/密钥等敏感字段。"
                        "多账号轮询、额度故障转移与账号级代理由上游 muse2api 网关内部执行（account_rotation），"
                        "本页唯一写入动作是显式的「批量导入账号」透传 POST /admin/accounts，Cookie 不落库不回显。"),
    }

    if not admin_root:
        return {**base_result, "status": "unconfigured",
                "error": "渠道未配置有效 base_url（不得包含 userinfo、query 或 fragment）"}

    if invalid_key_env:
        return {**base_result, "status": "unconfigured",
                "error": "渠道 api_key_env 无效：必须是环境变量名，不能填写明文密钥"}

    if not api_key:
        return {
            **base_result,
            "status": "unconfigured",
            "error": f"渠道环境变量 {key_env or '(未设置 api_key_env)'} 为空；仅保存环境变量名，未发送任何鉴权请求。",
        }

    headers = {"Accept": "application/json", "Authorization": f"Bearer {api_key}"}

    try:
        status_code, accounts_body = _http_get_json(f"{admin_root}/admin/accounts", headers, timeout)
    except urllib.error.HTTPError as exc:
        code = exc.code
        if code in (401, 403):
            return {
                **base_result,
                "status": "auth_failed",
                "http_status": code,
                "error": f"上游管理员接口鉴权失败（HTTP {code}），请检查环境变量 {key_env} 对应的密钥是否有效。",
            }
        if code == 404:
            return {
                **base_result,
                "status": "unsupported",
                "http_status": code,
                "error": "该上游未提供 /admin/accounts 只读管理接口（HTTP 404）。",
            }
        return {
            **base_result,
            "status": "error",
            "http_status": code,
            "error": _redact_key(f"上游管理接口返回 HTTP {code}", api_key),
        }
    except (urllib.error.URLError, socket.timeout, TimeoutError, OSError) as exc:
        return {
            **base_result,
            "status": "unreachable",
            "error": _redact_key(f"上游不可达或超时：{type(exc).__name__}: {exc}", api_key),
        }
    except Exception as exc:  # pragma: no cover - defensive
        return {
            **base_result,
            "status": "error",
            "error": _redact_key(f"读取账号池失败：{type(exc).__name__}: {exc}", api_key),
        }

    raw_accounts = []
    raw_stats = {}
    if isinstance(accounts_body, dict):
        raw_accounts = accounts_body.get("accounts") or []
        raw_stats = accounts_body.get("stats") or {}
    elif isinstance(accounts_body, list):
        raw_accounts = accounts_body

    accounts = []
    if isinstance(raw_accounts, list):
        for item in raw_accounts:
            clean = sanitize_account(item, api_key)
            if clean is not None:
                accounts.append(clean)

    stats = sanitize_value(raw_stats, 0, api_key) or {}
    if not isinstance(stats, dict):
        stats = {"raw": stats}

    tasks = []
    tasks_status = None
    tasks_http_status = None
    tasks_warning = None
    if include_tasks:
        try:
            tasks_http_status, tasks_body = _http_get_json(f"{admin_root}/admin/tasks", headers, timeout)
            tasks_status = "ok"
            raw_tasks = []
            if isinstance(tasks_body, dict):
                raw_tasks = (
                    tasks_body.get("tasks")
                    or tasks_body.get("items")
                    or tasks_body.get("data")
                    or []
                )
            elif isinstance(tasks_body, list):
                raw_tasks = tasks_body
            if isinstance(raw_tasks, list):
                for item in raw_tasks[:50]:
                    clean = sanitize_task(item, api_key)
                    if clean is not None:
                        tasks.append(clean)
        except urllib.error.HTTPError as exc:
            tasks_http_status = exc.code
            tasks_status = f"http_{exc.code}"
            tasks_warning = f"读取任务列表失败（HTTP {exc.code}）；账号列表仍可用。"
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError) as exc:
            tasks_status = "unreachable"
            tasks_warning = f"任务列表不可达（{type(exc).__name__}）；账号列表仍可用。"
        except Exception as exc:
            tasks_status = "error"
            tasks_warning = f"读取任务列表失败（{type(exc).__name__}）；账号列表仍可用。"
        if tasks_warning:
            tasks = []

    return {
        **base_result,
        "reachable": True,
        "status": "ok",
        "http_status": status_code,
        "tasks_http_status": tasks_http_status,
        "tasks_status": tasks_status if include_tasks else "not_requested",
        "warning": tasks_warning,
        "accounts": accounts,
        "stats": stats,
        "tasks": tasks,
    }


# ---------------------------------------------------------------------------
# Batch account import passthrough (POST <admin_root>/admin/accounts)
# ---------------------------------------------------------------------------

MAX_BATCH_BYTES = 256 * 1024
MAX_BATCH_LINES = 500


class AccountImportError(Exception):
    """Structured error for the account import passthrough (no secrets inside)."""

    def __init__(self, status, category, message):
        super().__init__(message)
        self.status = status
        self.category = category
        self.message = message


def _batch_lines(batch_text):
    """Return (active_lines, comment_count) for a muse2api ``batch`` payload.

    Only used for validation/counting; line contents are never logged or echoed.
    """
    active = []
    comments = 0
    for raw in str(batch_text or "").splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#"):
            comments += 1
            continue
        active.append(line)
    return active, comments


def _batch_secrets(batch_text):
    """Collect cookie-ish substrings so upstream messages can be scrubbed."""
    secrets = []
    for line in _batch_lines(batch_text)[0]:
        cookie = line.split("|", 1)[1].strip() if "|" in line else line
        if len(cookie) >= 6:
            secrets.append(cookie)
        for part in cookie.split(";"):
            part = part.strip()
            if "=" in part and len(part) >= 6:
                secrets.append(part)
    # Longest first so partial overlaps are fully redacted
    return sorted(set(secrets), key=len, reverse=True)[:200]


def _scrub_batch_text(value, secrets=(), api_key=""):
    s = str(value if value is not None else "")
    for sec in secrets:
        if sec and len(sec) >= 4:
            s = s.replace(sec, "[redacted]")
    s = _sanitize_string(s, api_key)
    return _redact_key(s, api_key)


def _batch_labels(batch_text):
    """Derive display labels from ``label | cookie`` lines (never the cookie)."""
    labels = []
    for line in _batch_lines(batch_text)[0]:
        if "|" in line:
            label = line.split("|", 1)[0].strip()
            if label and len(label) <= 80:
                labels.append(label)
    return labels[:MAX_BATCH_LINES]


def _http_post_json(url, payload, headers, timeout):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
        try:
            return resp.status, json.loads(raw or b"{}")
        except json.JSONDecodeError:
            return resp.status, {"raw": raw[:200].decode("utf-8", "replace")}


def import_accounts(channel, batch_text, proxy=None, timeout=20.0, env=None):
    """Passthrough batch account import to muse2api ``POST /admin/accounts``.

    ``batch_text`` follows muse2api's ``batch`` format: one account per line as
    ``label | cookie`` (label optional, ``#`` starts a comment). ``proxy`` is an
    optional resolved proxy object ``{server, username, password}`` from the
    local proxy pool. Cookie text is forwarded only; the response contains a
    non-sensitive summary (added count, labels, essential_missing, warning).
    """
    env_map = env if env is not None else os.environ
    base_url = _valid_base_url(channel.get("base_url"))
    admin_root = _admin_root_of(base_url or "")
    key_env = _valid_api_key_env(channel.get("api_key_env"))
    invalid_key_env = bool(channel.get("api_key_env")) and key_env is None
    api_key = env_map.get(key_env, "") if key_env else ""

    if not isinstance(batch_text, str) or not batch_text.strip():
        raise AccountImportError(400, "validation", "批量导入内容 batch 不能为空")
    if "\x00" in batch_text:
        raise AccountImportError(400, "validation", "批量导入内容包含非法空字节")
    if len(batch_text.encode("utf-8")) > MAX_BATCH_BYTES:
        raise AccountImportError(
            413, "too_large", f"批量导入内容过大（上限 {MAX_BATCH_BYTES // 1024} KB）")
    active_lines, comment_count = _batch_lines(batch_text)
    if not active_lines:
        raise AccountImportError(
            400, "validation", "没有可导入的账号行（# 开头为注释，至少需要一行 标签 | cookie串）")
    if len(active_lines) > MAX_BATCH_LINES:
        raise AccountImportError(
            400, "validation", f"单次最多导入 {MAX_BATCH_LINES} 个账号")

    if not admin_root:
        raise AccountImportError(
            409, "CHANNEL_AUTH_NOT_CONFIGURED",
            "渠道未配置有效 base_url（不得包含 userinfo、query 或 fragment）")
    if invalid_key_env:
        raise AccountImportError(
            409, "CHANNEL_AUTH_NOT_CONFIGURED",
            "渠道 api_key_env 无效：必须是环境变量名，不能填写明文密钥")
    if not api_key:
        raise AccountImportError(
            409, "CHANNEL_AUTH_NOT_CONFIGURED",
            f"渠道环境变量 {key_env or '(未设置 api_key_env)'} 为空；仅保存环境变量名，未发送任何鉴权请求。")

    secrets = _batch_secrets(batch_text)
    upstream_proxy = None
    safe_proxy = None
    if proxy:
        server = str(proxy.get("server") or "").strip()
        if not server:
            raise AccountImportError(400, "validation", "代理对象缺少 server")
        upstream_proxy = {"server": server}
        if proxy.get("username"):
            upstream_proxy["username"] = str(proxy["username"])
        if proxy.get("password"):
            upstream_proxy["password"] = str(proxy["password"])
        safe_proxy = {
            "id": proxy.get("id") or "",
            "name": proxy.get("name") or "",
            "server": server,
            "username": str(proxy.get("username") or ""),
            "has_password": bool(proxy.get("password")),
        }

    payload = {"batch": batch_text}
    if upstream_proxy:
        payload["proxy"] = upstream_proxy

    headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Authorization": f"Bearer {api_key}",
    }
    url = f"{admin_root}/admin/accounts"
    try:
        status_code, raw_body = _http_post_json(url, payload, headers, timeout)
    except urllib.error.HTTPError as exc:
        code = exc.code
        detail = ""
        try:
            err_raw = exc.read(4096) or b""
            err_json = json.loads(err_raw or b"{}")
            if isinstance(err_json, dict):
                err_obj = err_json.get("error")
                if isinstance(err_obj, dict):
                    detail = str(err_obj.get("message") or "")
                elif err_obj:
                    detail = str(err_obj)
                detail = detail or str(err_json.get("message") or err_json.get("detail") or "")
            else:
                detail = str(err_json)[:200]
        except Exception:
            detail = ""
        detail = _scrub_batch_text(detail, secrets, api_key) if detail else ""
        if code in (401, 403):
            raise AccountImportError(
                502, "UPSTREAM_AUTH_FAILED",
                f"上游管理员接口鉴权失败（HTTP {code}），请检查环境变量 {key_env} 对应的密钥是否有效。")
        if code in (400, 422):
            raise AccountImportError(
                400, "UPSTREAM_REJECTED",
                "muse2api 拒绝了该批次：" + (detail or f"HTTP {code}"))
        if code == 409:
            raise AccountImportError(
                409, "UPSTREAM_CONFLICT",
                "muse2api 报告冲突：" + (detail or "HTTP 409"))
        if code == 429:
            raise AccountImportError(
                429, "UPSTREAM_RATE_LIMITED",
                "muse2api 限流（HTTP 429），请稍后重试。")
        raise AccountImportError(
            502, "UPSTREAM_ERROR",
            f"muse2api 导入接口返回 HTTP {code}" + (f"：{detail}" if detail else ""))
    except (urllib.error.URLError, socket.timeout, TimeoutError, OSError) as exc:
        raise AccountImportError(
            502, "UPSTREAM_UNREACHABLE",
            f"上游不可达或超时：{type(exc).__name__}（未保存任何账号）")
    except AccountImportError:
        raise
    except Exception as exc:  # pragma: no cover - defensive
        raise AccountImportError(
            502, "UPSTREAM_ERROR", f"导入请求失败：{type(exc).__name__}")

    raw = raw_body if isinstance(raw_body, dict) else {}
    accounts_in = raw.get("accounts") if isinstance(raw.get("accounts"), list) else []
    added_field = raw.get("added")
    if isinstance(added_field, list):
        added_count = len(added_field)
    elif isinstance(added_field, (int, float)):
        added_count = int(added_field)
    else:
        added_count = len(accounts_in)

    # Labels: prefer upstream labels, then sanitized account labels, then parsed input labels
    labels = []
    raw_labels = raw.get("labels")
    if isinstance(raw_labels, list):
        for item in raw_labels[:MAX_BATCH_LINES]:
            text = _scrub_batch_text(item, secrets, api_key)
            if text:
                labels.append(text[:80])
    if not labels:
        for item in accounts_in[:MAX_BATCH_LINES]:
            if isinstance(item, dict):
                text = _scrub_batch_text(item.get("label") or item.get("name") or "", secrets, api_key)
                if text:
                    labels.append(text[:80])
    if not labels and added_count:
        labels = [_scrub_batch_text(x, secrets, api_key)[:80] for x in _batch_labels(batch_text)]

    account_ids = []
    for item in accounts_in[:MAX_BATCH_LINES]:
        if isinstance(item, dict) and item.get("id") is not None:
            account_ids.append(_scrub_batch_text(item.get("id"), secrets, api_key)[:80])

    essential_missing = raw.get("essential_missing")
    if essential_missing is None:
        essential_missing = raw.get("missing")
    if isinstance(essential_missing, list):
        essential_missing = [
            _scrub_batch_text(x, secrets, api_key)[:120]
            for x in essential_missing[:50]
            if str(x).strip()
        ]
    elif essential_missing:
        essential_missing = _scrub_batch_text(essential_missing, secrets, api_key)[:200]
    else:
        essential_missing = []

    warning = raw.get("warning") or raw.get("warnings") or raw.get("message") or ""
    if isinstance(warning, list):
        warning = "；".join(_scrub_batch_text(x, secrets, api_key) for x in warning[:10])
    elif warning:
        warning = _scrub_batch_text(warning, secrets, api_key)

    ok_flag = raw.get("ok")
    if ok_flag is False:
        raise AccountImportError(
            502, "UPSTREAM_ERROR",
            "muse2api 未确认导入成功" + (f"：{warning}" if warning else ""))

    sanitized_accounts = []
    for item in accounts_in[:100]:
        clean = sanitize_account(item, api_key)
        if clean is not None:
            sanitized_accounts.append(clean)

    return {
        "ok": True,
        "channel_id": channel.get("id"),
        "channel_name": channel.get("name"),
        "admin_root": admin_root,
        "api_key_env": key_env or "",
        "upstream_http_status": status_code,
        "submitted_lines": len(active_lines),
        "comment_lines": comment_count,
        "added": added_count,
        "labels": labels,
        "account_ids": account_ids,
        "accounts": sanitized_accounts,
        "essential_missing": essential_missing,
        "warning": warning,
        "proxy": safe_proxy,
        "imported_at": time.time(),
        "note": "Cookie 文本仅透传给 muse2api POST /admin/accounts，不落库、不写日志、不在响应中回显；此处只返回非敏感摘要。",
    }


# ---------------- 邮箱验证码批量登录透传（POST/GET /admin/credential-imports） ----------------
def _credential_upstream_ctx(channel, env=None):
    """解析渠道对应的上游 admin_root 与 Bearer 密钥；不回显密钥。"""
    env_map = env if env is not None else os.environ
    base_url = _valid_base_url(channel.get("base_url"))
    admin_root = _admin_root_of(base_url or "")
    key_env = _valid_api_key_env(channel.get("api_key_env"))
    invalid_key_env = bool(channel.get("api_key_env")) and key_env is None
    api_key = env_map.get(key_env, "") if key_env else ""
    if not admin_root:
        raise AccountImportError(409, "CHANNEL_AUTH_NOT_CONFIGURED",
                                 "渠道未配置有效 base_url")
    if invalid_key_env:
        raise AccountImportError(409, "CHANNEL_AUTH_NOT_CONFIGURED",
                                 "渠道 api_key_env 无效：必须是环境变量名")
    if not api_key:
        raise AccountImportError(409, "CHANNEL_AUTH_NOT_CONFIGURED",
                                 f"渠道环境变量 {key_env or '(未设置)'} 为空")
    return admin_root, {"Accept": "application/json", "Content-Type": "application/json",
                        "Authorization": f"Bearer {api_key}"}, api_key


def _credential_http_error(exc, api_key=""):
    detail = ""
    try:
        err_json = json.loads(exc.read(4096) or b"{}")
        if isinstance(err_json, dict):
            detail = str(err_json.get("detail") or err_json.get("message") or "")
    except Exception:
        pass
    if api_key:
        detail = detail.replace(api_key, "***")
    return AccountImportError(exc.code, "UPSTREAM_ERROR", detail or f"上游 HTTP {exc.code}")


def start_credential_import(channel, mode, raw, timeout=20.0, env=None):
    """透传 POST <admin_root>/admin/credential-imports；邮箱/密码/验证码仅透传，不落库不回显。"""
    admin_root, headers, api_key = _credential_upstream_ctx(channel, env)
    if mode not in ("email_code", "password_totp"):
        raise AccountImportError(400, "validation", "不支持的登录方式")
    if not isinstance(raw, str) or not raw.strip():
        raise AccountImportError(400, "validation", "邮箱列表不能为空")
    if len(raw.encode("utf-8")) > MAX_BATCH_BYTES:
        raise AccountImportError(413, "too_large", "邮箱列表过大")
    try:
        status, body = _http_post_json(f"{admin_root}/admin/credential-imports",
                                       {"mode": mode, "raw": raw}, headers, timeout)
    except urllib.error.HTTPError as exc:
        raise _credential_http_error(exc, api_key) from None
    except Exception as exc:
        raise AccountImportError(502, "UPSTREAM_UNREACHABLE", f"上游不可达：{type(exc).__name__}") from None
    return {"ok": True, "channel_id": channel.get("id"), "admin_root": admin_root,
            "upstream_http_status": status,
            "job": body if isinstance(body, dict) else {},
            "note": "邮箱/密码/验证码仅透传给上游内存任务，不落库、不写日志、不回显。"}


def credential_import_status(channel, job_id, timeout=10.0, env=None):
    """透传 GET <admin_root>/admin/credential-imports/{job_id}。"""
    admin_root, headers, api_key = _credential_upstream_ctx(channel, env)
    if not re.fullmatch(r"[A-Za-z0-9_-]+", job_id or ""):
        raise AccountImportError(400, "validation", "任务 ID 无效")
    try:
        status, body = _http_get_json(f"{admin_root}/admin/credential-imports/{job_id}", headers, timeout)
    except urllib.error.HTTPError as exc:
        raise _credential_http_error(exc, api_key) from None
    except Exception as exc:
        raise AccountImportError(502, "UPSTREAM_UNREACHABLE", f"上游不可达：{type(exc).__name__}") from None
    return {"ok": True, "channel_id": channel.get("id"), "job": body if isinstance(body, dict) else {}}


def submit_credential_code(channel, job_id, index, code, timeout=10.0, env=None):
    """透传 POST <admin_root>/admin/credential-imports/{job_id}/code。"""
    admin_root, headers, api_key = _credential_upstream_ctx(channel, env)
    if not re.fullmatch(r"[A-Za-z0-9_-]+", job_id or ""):
        raise AccountImportError(400, "validation", "任务 ID 无效")
    try:
        idx = int(index)
    except (TypeError, ValueError):
        raise AccountImportError(400, "validation", "索引无效") from None
    code = str(code or "").strip()
    if not re.fullmatch(r"\d{4,8}", code):
        raise AccountImportError(400, "validation", "验证码必须是 4-8 位数字")
    try:
        payload = {"index": idx, "code": code}
        status, body = _http_post_json(f"{admin_root}/admin/credential-imports/{job_id}/code",
                                       payload, headers, timeout)
    except urllib.error.HTTPError as exc:
        raise _credential_http_error(exc, api_key) from None
    except Exception as exc:
        raise AccountImportError(502, "UPSTREAM_UNREACHABLE", f"上游不可达：{type(exc).__name__}") from None
    return {"ok": True, "channel_id": channel.get("id"), "upstream_http_status": status,
            "result": body if isinstance(body, dict) else {}}
