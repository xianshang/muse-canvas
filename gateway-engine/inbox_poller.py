"""通用「收件链接」自动取码器。

邮箱验证码批量登录时，验证码通常由发号平台提供的收件地址（网页 / API）收取。
本模块把「从收件地址拿到 6 位码」做成可配置、与登录流程解耦的一步：

配置（全部走环境变量，写在被忽略的 gateway-engine/.env 里，不进仓库）：
  MUSE2API_INBOX_MODE          url（默认，HTTP GET 收件地址）/ mailtm / off
  MUSE2API_INBOX_URL_TEMPLATE  URL 模板，支持 {email} {local} {domain} 占位
                              例：https://xxx/inbox?email={email}
  MUSE2API_INBOX_TIMEOUT       轮询总时长秒，默认 180
  MUSE2API_INBOX_INTERVAL      轮询间隔秒，默认 3
  MUSE2API_INBOX_BASELINE      1=首次响应里的码视为旧码忽略（默认），0=出现即用
  MUSE2API_INBOX_HEADERS       附加请求头，JSON 字符串
  MUSE2API_INBOX_PROXY         收件地址走的网络出口，默认取 MUSE2API_BROWSER_PROXY
  MUSE2API_INBOX_MAILTM_API    mailtm 模式的 API 根，默认 https://api.mail.tm
  MUSE2API_INBOX_MAILTM_PASSWORD  mailtm 模式复用的邮箱密码

也可以在导入文本里逐行指定收件地址：  邮箱----https://xxx/inbox?email={email}
逐行地址优先级高于全局模板。

安全：收件地址可能含令牌，日志只记录步骤与结果，不打印 URL、邮箱、验证码。
"""
from __future__ import annotations

import calendar
import http.cookiejar
import json
import logging
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

log = logging.getLogger("muse2api.inbox_poller")

CODE_RE = re.compile(r"(?<!\d)(\d{4,8})(?!\d)")
PREFERRED_LEN = 6


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def enabled() -> bool:
    mode = _env("MUSE2API_INBOX_MODE", "url").lower()
    return mode != "off" and (bool(template()) or mode == "mailtm")


def template() -> str:
    return _env("MUSE2API_INBOX_URL_TEMPLATE")


def _headers() -> dict:
    raw = _env("MUSE2API_INBOX_HEADERS")
    if not raw:
        return {}
    try:
        d = json.loads(raw)
        return {str(k): str(v) for k, v in d.items()} if isinstance(d, dict) else {}
    except (ValueError, TypeError):
        log.info("自动取码: INBOX_HEADERS 不是合法 JSON，已忽略")
        return {}


def _opener(url: str):
    host = urllib.parse.urlparse(url).hostname or ""
    proxy = _env("MUSE2API_INBOX_PROXY", _env("MUSE2API_BROWSER_PROXY", ""))
    if not proxy or host in ("127.0.0.1", "localhost", "::1"):
        return urllib.request.build_opener()
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": proxy, "https": proxy}))


def _get(url: str, timeout: float) -> str:
    req = urllib.request.Request(url, headers={
        "Accept": "*/*", "User-Agent": "muse2api-inbox/1.0", **_headers()})
    with _opener(url).open(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", "replace")


def _collect_strings(obj, out: list):
    if isinstance(obj, str):
        out.append(obj)
    elif isinstance(obj, dict):
        for v in obj.values():
            _collect_strings(v, out)
    elif isinstance(obj, list):
        for v in obj:
            _collect_strings(v, out)


def _codes_in(text: str) -> list[str]:
    """从响应文本里提取候选验证码，6 位优先，过滤年份等明显干扰。"""
    strings: list[str] = []
    try:
        _collect_strings(json.loads(text), strings)
    except (ValueError, TypeError):
        strings = [text]
    found: list[tuple[bool, str]] = []
    for s in strings:
        for m in CODE_RE.finditer(s):
            c = m.group(1)
            if len(c) == 4 and 1900 <= int(c) <= 2100:
                continue
            found.append((len(c) == PREFERRED_LEN, c))
    found.sort(key=lambda x: not x[0])
    return list(dict.fromkeys(c for _, c in found))


def _render(tpl: str, email: str) -> str:
    local, _, domain = email.partition("@")
    return (tpl.replace("{email}", urllib.parse.quote(email))
               .replace("{local}", urllib.parse.quote(local))
               .replace("{domain}", urllib.parse.quote(domain)))


def _fetch_url(email: str, inbox_url: str, timeout: float, interval: float) -> str | None:
    tpl = inbox_url or template()
    if not tpl:
        return None
    url = _render(tpl, email)
    baseline = _env("MUSE2API_INBOX_BASELINE", "1") != "0"
    seen: set[str] | None = None
    deadline = time.time() + timeout
    log.info("自动取码: 开始轮询收件地址（最多 %ss）", int(timeout))
    while time.time() < deadline:
        try:
            codes = _codes_in(_get(url, min(10.0, max(1.0, interval * 2))))
            if seen is None and baseline:
                seen = set(codes)
            else:
                fresh = [c for c in codes if c not in (seen or set())]
                if fresh:
                    log.info("自动取码: 已取到新验证码")
                    return fresh[0]
                seen = set(codes)
        except (OSError, urllib.error.URLError, ValueError) as exc:
            log.info("自动取码: 拉取失败（%s），重试", type(exc).__name__)
        time.sleep(interval)
    log.info("自动取码: 超时未收到新验证码")
    return None


def _mailtm_req(api: str, path: str, token: str = "", body=None, timeout: float = 15.0):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(api + path, data=data,
                                 method="POST" if body is not None else "GET")
    req.add_header("Content-Type", "application/json")
    req.add_header("Accept", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    with _opener(api + path).open(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", "replace")
        return json.loads(raw) if raw.strip() else {}


def _fetch_mailtm(email: str, timeout: float, interval: float) -> str | None:
    api = _env("MUSE2API_INBOX_MAILTM_API", "https://api.mail.tm").rstrip("/")
    pwd = _env("MUSE2API_INBOX_MAILTM_PASSWORD")
    if not pwd:
        log.info("自动取码: mailtm 模式缺少邮箱密码，跳过")
        return None
    token = (_mailtm_req(api, "/token", body={"address": email, "password": pwd})
             .get("token", ""))
    if not token:
        return None
    deadline, seen = time.time() + timeout, set()
    while time.time() < deadline:
        try:
            r = _mailtm_req(api, "/messages?page=1", token=token)
            msgs = r.get("hydra:member", []) if isinstance(r, dict) else r
            for m in msgs:
                mid = m.get("id") if isinstance(m, dict) else None
                if not mid or mid in seen:
                    continue
                seen.add(mid)
                full = _mailtm_req(api, "/messages/%s" % mid, token=token)
                text = " ".join(str(full.get(k) or "") for k in ("subject", "text", "intro"))
                codes = _codes_in(text)
                if codes:
                    log.info("自动取码: 已取到新验证码")
                    return codes[0]
        except (OSError, ValueError, KeyError, TypeError) as exc:
            log.info("自动取码: mailtm 拉取失败（%s），重试", type(exc).__name__)
        time.sleep(interval)
    return None


def _mail_api() -> str:
    return _env("MUSE2API_INBOX_MAIL_API", "https://mail.412559.xyz").rstrip("/")


def _mail_session(api: str, email: str, password: str):
    """登录「取件站」邮箱并返回带会话 Cookie 的 opener（浏览器头为 Cloudflare 必需）。"""
    cj = http.cookiejar.CookieJar()
    proxy = _env("MUSE2API_INBOX_PROXY", _env("MUSE2API_BROWSER_PROXY", ""))
    handlers = [urllib.request.HTTPCookieProcessor(cj)]
    if proxy and (urllib.parse.urlparse(api).hostname or "") not in ("127.0.0.1", "localhost", "::1"):
        handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    opener = urllib.request.build_opener(*handlers)
    body = json.dumps({"email": email, "password": password}).encode()
    req = urllib.request.Request(api + "/api/login", data=body, method="POST", headers={
        "Content-Type": "application/json", "Accept": "application/json",
        "Origin": api, "Referer": api + "/",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors",
    })
    with opener.open(req, timeout=20) as resp:
        raw = resp.read().decode("utf-8", "replace")
        d = json.loads(raw) if raw.strip() else {}
    if not d.get("email"):
        raise RuntimeError("MAIL_LOGIN_EMPTY")
    return opener


def _mail_messages(api: str, opener) -> list[dict]:
    req = urllib.request.Request(api + "/api/messages?_t=%d" % int(time.time() * 1000), headers={
        "Accept": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors",
    })
    with opener.open(req, timeout=20) as resp:
        d = json.loads(resp.read().decode("utf-8", "replace") or "{}")
    return d.get("messages") or [] if isinstance(d, dict) else []


def _fetch_mailbox(email: str, password: str, timeout: float,
                   interval: float, not_before: float | None) -> str | None:
    """取件站模式：邮箱+密码登录 → 轮询 /api/messages → 只认发起登录后的新邮件。"""
    api = _mail_api()
    log.info("自动取码: 登录取件站邮箱（%s）", "会话已建立")
    try:
        opener = _mail_session(api, email, password)
    except Exception as exc:  # noqa: BLE001
        log.info("自动取码: 取件站登录失败（%s）", type(exc).__name__)
        return None
    # 时间窗：登录按钮点击前后 30 秒内的邮件才算本次验证码，历史邮件一律忽略
    floor = (not_before if not_before is not None else time.time()) - 30.0
    deadline = time.time() + timeout
    seen: set[str] = set()
    while time.time() < deadline:
        try:
            msgs = _mail_messages(api, opener)
            fresh = []
            for m in msgs:
                mid = str(m.get("id") or "")
                if mid and mid in seen:
                    continue
                at = m.get("received_at") or ""
                try:
                    ts = float(calendar.timegm(time.strptime(at[:19], "%Y-%m-%dT%H:%M:%S")))
                except (ValueError, TypeError):
                    ts = 0.0
                if ts and ts < floor:
                    continue
                fresh.append((ts, mid, m))
            for _, mid, m in sorted(fresh, key=lambda x: -x[0]):
                if mid:
                    seen.add(mid)
                text = "%s %s" % (m.get("subject") or "", m.get("text") or "")
                codes = _codes_in(text)
                if codes:
                    log.info("自动取码: 已取到新验证码（取件站）")
                    return codes[0]
        except (OSError, ValueError, TypeError, urllib.error.URLError) as exc:
            log.info("自动取码: 取件站拉取失败（%s），重试", type(exc).__name__)
        time.sleep(interval)
    log.info("自动取码: 取件站超时未收到新验证码")
    return None


def fetch_code(email: str, inbox_url: str | None = None,
               timeout: float | None = None, interval: float | None = None,
               password: str | None = None,
               not_before: float | None = None) -> str | None:
    """轮询收件地址并返回 4-8 位验证码；未配置或超时返回 None。"""
    mode = _env("MUSE2API_INBOX_MODE", "url").lower()
    if mode == "off":
        return None
    try:
        timeout = float(timeout if timeout is not None else _env("MUSE2API_INBOX_TIMEOUT", "180"))
        interval = float(interval if interval is not None else _env("MUSE2API_INBOX_INTERVAL", "3"))
    except ValueError:
        timeout, interval = 180.0, 3.0
    timeout, interval = max(5.0, min(timeout, 900.0)), max(1.0, min(interval, 30.0))
    if password:
        return _fetch_mailbox(email, password, timeout, interval, not_before)
    if mode == "mailtm":
        return _fetch_mailtm(email, timeout, interval)
    if not (inbox_url or template()):
        return None
    return _fetch_url(email, inbox_url or "", timeout, interval)
