#!/usr/bin/env python3
"""Read-only Muse2API account pool proxy with strict secret stripping.

Queries a channel's local muse2api admin endpoints:
  GET <admin_root>/admin/accounts
  GET <admin_root>/admin/tasks

Auth uses the channel's ``api_key_env`` environment variable (never stored,
echoed, logged, or returned). All cookies, cookie headers, proxy credentials,
passwords, tokens and API keys are stripped before returning display-safe
fields only. Read-only: no mutations are ever sent.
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
        "policy_note": "只读展示：仅读取 /admin/accounts 与 /admin/tasks，已剥离 cookies/cookie_header/proxy 凭据/密码/密钥等敏感字段；不提供任何启停、切号或轮换操作。",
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
