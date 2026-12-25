#!/usr/bin/env python3
"""Proxy line pool for muse2api account-level egress (SQLite + local vault).

Scope (deliberately narrow, management/display only):
  * Lines live in the workbench SQLite DB (table ``proxy_pool`` in
    channels.db). Passwords are sealed locally with a random vault key file
    (0600, HMAC-SHA256 CTR keystream + HMAC tag); APIs never return the
    plaintext password, only ``has_password``.
  * Batch import parses common proxy formats (``scheme://user:pass@host:port``,
    ``host:port:user:pass``, ``user:pass@host:port``, ``host:port``).
    VLESS/VMess/Trojan/Hysteria2/Shadowsocks/subscription URLs are rejected
    with a hint to run xray/sing-box locally and import the local SOCKS5/HTTP
    port instead.
  * Connectivity test dials the proxy for real (HTTP CONNECT or SOCKS5 /
    SOCKS5H with RFC1929 auth) and fetches a public IP echo endpoint
    (configurable via ``MUSE_PROXY_IP_ECHO_URL``), storing real exit IP,
    country/region, latency and health.
  * Fixed per-account binding: one line binds to exactly one muse2api account
    via ``PATCH /admin/accounts/{aid}`` with ``{"proxy": {...}}``; unbind uses
    ``{"proxy": null}``. Auth uses the channel's ``api_key_env`` environment
    variable and is never stored or echoed. No per-request rotation and no
    rewriting of muse2api's own scheduling logic.
  * SSRF guard: private / loopback / link-local / CGNAT / metadata addresses
    are rejected; loopback is allowed only when the operator explicitly opts
    in for a local xray/sing-box entry port (marked ``allow_local``).
"""
import base64
import hashlib
import hmac
import http.client
import ipaddress
import json
import os
import re
import secrets
import socket
import sqlite3
import ssl
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

from account_pool import (
    _admin_root_of,
    _redact_key,
    _valid_api_key_env,
    _valid_base_url,
    fetch_account_pool,
)

PROTOCOLS = ("http", "socks5", "socks5h")
DEFAULT_ECHO_URL = "https://ipinfo.io/json"
ECHO_URL_ENV = "MUSE_PROXY_IP_ECHO_URL"
VAULT_KEY_ENV = "MUSE_PROXY_VAULT_KEY_FILE"
TIMEOUT_ENV = "MUSE_PROXY_TEST_TIMEOUT"
MAX_IMPORT_LINES = 200
MAX_BATCH = 24
MIN_TIMEOUT, MAX_TIMEOUT, DEFAULT_TIMEOUT = 2.0, 15.0, 8.0
MAX_USERNAME_LEN, MAX_PASSWORD_LEN = 255, 512

UNSUPPORTED_SCHEMES = {
    "vless": "VLESS",
    "vmess": "VMess",
    "trojan": "Trojan",
    "hysteria": "Hysteria",
    "hysteria2": "Hysteria2",
    "hy2": "Hysteria2",
    "tuic": "TUIC",
    "ss": "Shadowsocks",
    "ssr": "ShadowsocksR",
    "wireguard": "WireGuard",
    "wg": "WireGuard",
    "socks4": "SOCKS4",
    "socks4a": "SOCKS4a",
}

HOSTNAME_RE = re.compile(
    r"^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9\-]{0,61}[A-Za-z0-9])?)"
    r"(\.[A-Za-z0-9]([A-Za-z0-9\-]{0,61}[A-Za-z0-9])?)*$"
)
BLOCKED_IPS = {
    ipaddress.ip_address("169.254.169.254"),  # cloud metadata (AWS/GCP/Azure)
    ipaddress.ip_address("100.100.100.200"),  # cloud metadata (Alibaba)
    ipaddress.ip_address("192.0.0.192"),
    ipaddress.ip_address("fd00:ec2::254"),  # AWS IPv6 metadata
}
SOCKS5_ERRORS = {
    1: "一般失败",
    2: "规则不允许连接",
    3: "网络不可达",
    4: "主机不可达",
    5: "连接被拒绝",
    6: "TTL 过期",
    7: "命令不支持",
    8: "地址类型不支持",
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS proxy_pool (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    protocol TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    password_enc TEXT NOT NULL DEFAULT '',
    has_password INTEGER NOT NULL DEFAULT 0,
    allow_local INTEGER NOT NULL DEFAULT 0,
    health TEXT NOT NULL DEFAULT 'untested',
    exit_ip TEXT NOT NULL DEFAULT '',
    country TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT '',
    latency_ms INTEGER,
    last_test_at REAL,
    last_error TEXT NOT NULL DEFAULT '',
    bound_account_id TEXT NOT NULL DEFAULT '',
    bound_account_label TEXT NOT NULL DEFAULT '',
    bound_channel_id TEXT NOT NULL DEFAULT '',
    bound_channel_name TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proxy_pool_bound
    ON proxy_pool(bound_channel_id, bound_account_id);
"""

POLICY_NOTE = (
    "一条代理线路固定绑定一个 muse2api 账号（按账号固定出口，不按请求轮换）；"
    "同一条线路再绑定其他账号会被拒绝，请先解绑。工作台只管理线路与调用 muse2api "
    "账号代理管理接口，不改变 muse2api 自身的调度逻辑。"
)
IMPORT_HINT = (
    "VLESS/Trojan/Hysteria2/Shadowsocks 及订阅链接不会被直接解析："
    "请先在本机用 xray/sing-box 转为本地 SOCKS5 或 HTTP 端口，再导入 "
    "socks5://127.0.0.1:端口 或 http://127.0.0.1:端口（勾选「允许本地回环入口」）。"
)


class ProxyPoolError(Exception):
    """Domain error carrying HTTP status + category for the bridge layer."""

    def __init__(self, status, category, message):
        super().__init__(message)
        self.status, self.category, self.message = status, category, message


class _ProxyConnectError(Exception):
    pass


# --------------------------------------------------------------------------
# Local vault (stdlib only): HMAC-SHA256 CTR keystream + encrypt-then-MAC
# --------------------------------------------------------------------------
def _keystream(key, nonce, length):
    out = bytearray()
    counter = 0
    while len(out) < length:
        block = hmac.new(
            key, b"muse-proxy-ctr" + nonce + counter.to_bytes(4, "big"),
            hashlib.sha256,
        ).digest()
        out += block
        counter += 1
    return bytes(out[:length])


def seal_secret(plaintext, key):
    data = (plaintext or "").encode("utf-8")
    nonce = secrets.token_bytes(16)
    ks = _keystream(key, nonce, len(data))
    ct = bytes(a ^ b for a, b in zip(data, ks))
    tag = hmac.new(key, b"muse-proxy-tag" + nonce + ct, hashlib.sha256).digest()
    return "v1:" + nonce.hex() + ":" + ct.hex() + ":" + tag.hex()


def open_secret(blob, key):
    if not blob:
        return ""
    try:
        ver, nonce_h, ct_h, tag_h = blob.split(":")
        if ver != "v1":
            return ""
        nonce = bytes.fromhex(nonce_h)
        ct = bytes.fromhex(ct_h)
        tag = bytes.fromhex(tag_h)
    except ValueError:
        return ""
    expect = hmac.new(key, b"muse-proxy-tag" + nonce + ct, hashlib.sha256).digest()
    if not hmac.compare_digest(expect, tag):
        return ""
    ks = _keystream(key, nonce, len(ct))
    return bytes(a ^ b for a, b in zip(ct, ks)).decode("utf-8", "replace")


def _vault_key_path(vault_dir, env=None):
    env_map = env if env is not None else os.environ
    override = (env_map.get(VAULT_KEY_ENV) or "").strip()
    if override:
        return Path(override)
    return Path(vault_dir) / "proxy_vault.key"


def load_vault_key(vault_dir, env=None):
    """Load (or create 0600) the local 32-byte vault key. Never leaves disk."""
    path = _vault_key_path(vault_dir, env)
    if path.is_file():
        try:
            raw = path.read_bytes().strip()
            try:
                key = bytes.fromhex(raw.decode("ascii"))
            except (ValueError, UnicodeDecodeError):
                key = raw
            if len(key) >= 32:
                return key[:32]
        except OSError:
            pass
    path.parent.mkdir(parents=True, exist_ok=True)
    key = secrets.token_bytes(32)
    try:
        fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="ascii") as fh:
            fh.write(key.hex())
    except FileExistsError:
        return load_vault_key(vault_dir, env)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return key


# --------------------------------------------------------------------------
# SSRF / target validation
# --------------------------------------------------------------------------
def _ip_policy(ip, allow_local=False):
    """Return (allowed, code, reason). Loopback only when allow_local=True."""
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    if ip in BLOCKED_IPS:
        return False, "SSRF_BLOCKED", "云元数据地址"
    if ip.is_loopback:
        if allow_local:
            return True, "LOCAL_ENTRY", "本地回环入口（仅本地 xray/sing-box）"
        return (
            False,
            "LOCAL_NOT_ALLOWED",
            "本地回环地址默认被拒绝；若为本地 xray/sing-box 入口请勾选「允许本地回环入口」",
        )
    if ip.is_link_local:
        return False, "SSRF_BLOCKED", "链路本地/云元数据网段"
    if ip.is_unspecified:
        return False, "SSRF_BLOCKED", "未指定地址"
    if ip.is_multicast or ip.is_reserved:
        return False, "SSRF_BLOCKED", "保留/组播地址"
    if ip.is_private or not ip.is_global:
        return False, "SSRF_BLOCKED", "内网私有/共享/非公网地址段（含 CGNAT 100.64/10 与文档保留段）"
    return True, "PUBLIC", ""


def validate_proxy_target(host, port, allow_local=False, resolve=False, resolver=None):
    """Validate a proxy host/port and block SSRF targets.

    Returns ``(ok, code, message)``. With ``resolve=True`` hostnames are
    resolved and *every* returned address must pass the IP policy (prevents
    DNS-rebinding / intranet scanning through a public-looking name).
    """
    host = (host or "").strip().strip("[]") if isinstance(host, str) else ""
    if not host:
        return False, "INVALID_HOST", "主机不能为空"
    try:
        port_i = int(port)
    except (TypeError, ValueError):
        return False, "INVALID_PORT", "端口必须是数字"
    if not 1 <= port_i <= 65535:
        return False, "INVALID_PORT", "端口必须在 1-65535 之间"
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None:
        return _ip_policy(ip, allow_local)
    if not HOSTNAME_RE.match(host):
        return False, "INVALID_HOST", "主机名格式非法"
    hl = host.lower()
    if (hl == "localhost" or hl.endswith(".localhost")
            or hl.endswith(".local") or hl.endswith(".internal")):
        if allow_local:
            return True, "LOCAL_ENTRY", "本地主机名入口（仅本地 xray/sing-box）"
        return (
            False,
            "LOCAL_NOT_ALLOWED",
            "本地/内网主机名默认被拒绝；若为本地入口请勾选「允许本地回环入口」",
        )
    if not resolve:
        return True, "PUBLIC", ""
    fn = resolver or socket.getaddrinfo
    try:
        infos = fn(host, port_i, type=socket.SOCK_STREAM)
    except Exception as exc:  # gaierror, UnicodeError, OSError
        return False, "DNS_FAILED", f"无法解析主机名 {host}：{type(exc).__name__}"
    addrs = []
    for info in infos or []:
        try:
            addrs.append(ipaddress.ip_address(str(info[4][0]).split("%")[0]))
        except (ValueError, IndexError, TypeError):
            continue
    if not addrs:
        return False, "DNS_FAILED", f"主机名 {host} 未解析到地址"
    local_seen = False
    for addr in addrs:
        ok, code, msg = _ip_policy(addr, allow_local)
        if not ok:
            return False, code, f"主机名 {host} 解析到受限地址：{msg}"
        if code == "LOCAL_ENTRY":
            local_seen = True
    return True, ("LOCAL_ENTRY" if local_seen else "PUBLIC"), ""


def _is_local_literal(host):
    host = (host or "").strip().strip("[]").lower()
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_loopback


# --------------------------------------------------------------------------
# Line parsing
# --------------------------------------------------------------------------
def _split_host_port(hostport, default_port):
    hostport = (hostport or "").strip()
    if not hostport:
        raise ValueError("INVALID_HOST", "缺少主机")
    if hostport.startswith("["):
        m = re.match(r"^\[([0-9A-Fa-f:.]+)\](?::(\d{1,5}))?$", hostport)
        if not m:
            raise ValueError("INVALID_HOST", "IPv6 地址格式应为 [地址]:端口")
        host, port = m.group(1), m.group(2) or default_port
    elif hostport.count(":") > 1:
        raise ValueError("INVALID_HOST", "IPv6 地址需使用 [地址]:端口 格式")
    elif ":" in hostport:
        host, port = hostport.rsplit(":", 1)
    else:
        host, port = hostport, default_port
    return host.strip(), port


def _check_auth(username, password):
    if len(username) > MAX_USERNAME_LEN:
        raise ValueError("INVALID_AUTH", "用户名过长（最多 255 字符）")
    if len(password) > MAX_PASSWORD_LEN:
        raise ValueError("INVALID_AUTH", "密码过长（最多 512 字符）")
    if password and not username:
        raise ValueError("INVALID_AUTH", "提供了密码但缺少用户名")


def parse_proxy_line(raw, default_protocol="http"):
    """Parse one proxy line into a dict. Raises ValueError(code, message)."""
    line = (raw or "").strip()
    name_hint = ""
    if " # " in line:
        line, name_hint = line.split(" # ", 1)
        line, name_hint = line.strip(), name_hint.strip()[:80]
    if not line:
        raise ValueError("EMPTY", "空行")
    protocol = default_protocol
    username = password = ""
    if "://" in line:
        scheme = line.split("://", 1)[0].strip().lower()
        if scheme in UNSUPPORTED_SCHEMES:
            raise ValueError(
                "UNSUPPORTED_PROTOCOL",
                f"暂不支持 {UNSUPPORTED_SCHEMES[scheme]} 协议，需先在本机用 xray/sing-box 转为本地 SOCKS5/HTTP 端口再导入",
            )
        if scheme == "https":
            raise ValueError(
                "UNSUPPORTED_PROTOCOL",
                "muse2api 不支持 HTTPS 代理端点（TLS 隧道到代理本身），请改用 http://、socks5:// 或 socks5h://",
            )
        if scheme not in PROTOCOLS:
            raise ValueError("UNSUPPORTED_PROTOCOL", f"不支持的协议 {scheme}://（仅支持 http、socks5、socks5h）")
        protocol = scheme
        rest = line.split("://", 1)[1].strip()
        rest = rest.split("#", 1)[0]
        if "/" in rest:
            # Tolerate a trailing slash only; reject URLs with paths/queries
            head, _, tail = rest.partition("/")
            if tail and not tail.startswith("?") and tail.strip("/"):
                raise ValueError("INVALID_FORMAT", "代理地址不能带路径")
            rest = head
        if "?" in rest:
            rest = rest.split("?", 1)[0]
        if "@" in rest:
            userinfo, hostport = rest.rsplit("@", 1)
            if ":" in userinfo:
                u, p = userinfo.split(":", 1)
            else:
                u, p = userinfo, ""
            username, password = unquote(u), unquote(p)
        else:
            hostport = rest
        host, port = _split_host_port(hostport, 80 if protocol == "http" else 1080)
    elif "@" in line:
        userinfo, hostport = line.rsplit("@", 1)
        if ":" not in userinfo:
            raise ValueError("INVALID_AUTH", "user@host 格式缺少密码（应为 user:pass@host:port）")
        u, p = userinfo.split(":", 1)
        username, password = unquote(u), unquote(p)
        host, port = _split_host_port(hostport, 80)
    elif line.startswith("["):
        m = re.match(r"^(\[[0-9A-Fa-f:.]+\]):(\d{1,5})(?::([^:]*):(.*))?$", line)
        if not m:
            raise ValueError("INVALID_FORMAT", "无法识别的 IPv6 代理格式（应为 [地址]:端口[:用户名:密码]）")
        host, port = m.group(1).strip("[]"), m.group(2)
        username, password = m.group(3) or "", m.group(4) or ""
    elif line.count(":") == 1:
        host, port = line.split(":", 1)
    elif line.count(":") >= 3:
        try:
            ipaddress.ip_address(line)
            raise ValueError("INVALID_HOST", "IPv6 地址需使用 [地址]:端口 格式")
        except ValueError as exc:
            if exc.args and exc.args[0] == "INVALID_HOST":
                raise
        host, port, username, password = line.split(":", 3)
    else:
        raise ValueError(
            "INVALID_FORMAT",
            "无法识别的格式（支持 scheme://user:pass@host:port、user:pass@host:port、host:port:user:pass、host:port）",
        )
    host = host.strip()
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    if not host:
        raise ValueError("INVALID_HOST", "缺少主机")
    try:
        ip = ipaddress.ip_address(host)
        host = str(ip)  # normalize IPv6 compressed form
    except ValueError:
        if not HOSTNAME_RE.match(host):
            raise ValueError("INVALID_HOST", "主机格式非法")
        host = host.lower()
    try:
        port_i = int(str(port).strip())
    except ValueError:
        raise ValueError("INVALID_PORT", "端口必须是数字")
    if not 1 <= port_i <= 65535:
        raise ValueError("INVALID_PORT", "端口必须在 1-65535 之间")
    username, password = username.strip(), password
    _check_auth(username, password)
    return {
        "protocol": protocol,
        "host": host,
        "port": port_i,
        "username": username,
        "password": password,
        "name_hint": name_hint,
    }


def _server_url(protocol, host, port):
    h = f"[{host}]" if ":" in host else host
    return f"{protocol}://{h}:{port}"


# --------------------------------------------------------------------------
# Proxy dialing (HTTP CONNECT / SOCKS5 / SOCKS5H) + echo lookup
# --------------------------------------------------------------------------
def _recv_exact(sock, n):
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise _ProxyConnectError("代理提前关闭了连接")
        buf += chunk
    return buf


def _connect_http_tunnel(sock, proxy, target_host, target_port):
    authority = f"[{target_host}]:{target_port}" if ":" in target_host else f"{target_host}:{target_port}"
    lines = [
        f"CONNECT {authority} HTTP/1.1",
        f"Host: {authority}",
        "Proxy-Connection: keep-alive",
    ]
    if proxy.get("username"):
        token = base64.b64encode(
            f"{proxy['username']}:{proxy.get('password', '')}".encode("utf-8")
        ).decode("ascii")
        lines.append(f"Proxy-Authorization: Basic {token}")
    sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("utf-8"))
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            raise _ProxyConnectError("HTTP 代理未返回 CONNECT 响应")
        buf += chunk
        if len(buf) > 16384:
            raise _ProxyConnectError("HTTP 代理响应头过长")
    head = buf.split(b"\r\n\r\n", 1)[0].decode("latin-1")
    status_line = head.split("\r\n", 1)[0]
    m = re.match(r"^HTTP/\d(?:\.\d)?\s+(\d{3})", status_line)
    if not m:
        raise _ProxyConnectError("HTTP 代理响应格式异常")
    code = int(m.group(1))
    if code == 407:
        raise _ProxyConnectError("HTTP 代理认证失败（407）")
    if code != 200:
        raise _ProxyConnectError(f"HTTP 代理 CONNECT 失败（HTTP {code}）")


def _socks5_handshake(sock, proxy, target_host, target_port, remote_dns):
    user = proxy.get("username") or ""
    pwd = proxy.get("password") or ""
    methods = b"\x00\x02" if user else b"\x00"
    sock.sendall(b"\x05" + bytes([len(methods)]) + methods)
    ver, method = _recv_exact(sock, 2)
    if ver != 5:
        raise _ProxyConnectError("SOCKS5 握手失败（版本不符，确认端口是 SOCKS5 而非 HTTP）")
    if method == 0xFF:
        raise _ProxyConnectError("SOCKS5 代理不接受提供的认证方式")
    if method == 0x02:
        if not user:
            raise _ProxyConnectError("SOCKS5 代理要求用户名密码认证")
        u, p = user.encode("utf-8"), pwd.encode("utf-8")
        if len(u) > 255 or len(p) > 255:
            raise _ProxyConnectError("SOCKS5 用户名或密码过长")
        sock.sendall(b"\x01" + bytes([len(u)]) + u + bytes([len(p)]) + p)
        aver, astatus = _recv_exact(sock, 2)
        if aver != 1 or astatus != 0:
            raise _ProxyConnectError("SOCKS5 用户名密码认证失败")
    elif method != 0x00:
        raise _ProxyConnectError(f"SOCKS5 代理要求不支持的认证方式（0x{method:02x}）")
    try:
        ip = ipaddress.ip_address(target_host)
    except ValueError:
        ip = None
    if remote_dns or ip is not None:
        if ip is None:
            hb = target_host.encode("idna") if not target_host.isascii() else target_host.encode("ascii")
            if len(hb) > 255:
                raise _ProxyConnectError("目标主机名过长")
            addr = b"\x03" + bytes([len(hb)]) + hb
        elif ip.version == 4:
            addr = b"\x01" + ip.packed
        else:
            addr = b"\x04" + ip.packed
    else:
        infos = socket.getaddrinfo(target_host, target_port, type=socket.SOCK_STREAM)
        candidates = []
        for info in infos:
            try:
                candidates.append(ipaddress.ip_address(str(info[4][0]).split("%")[0]))
            except (ValueError, IndexError):
                continue
        if not candidates:
            raise _ProxyConnectError("目标主机名解析失败")
        # Prefer IPv4 (many SOCKS5 exits lack IPv6 egress)
        picked = next((c for c in candidates if c.version == 4), candidates[0])
        addr = (b"\x01" + picked.packed) if picked.version == 4 else (b"\x04" + picked.packed)
    sock.sendall(b"\x05\x01\x00" + addr + int(target_port).to_bytes(2, "big"))
    ver, rep, _rsv, atyp = _recv_exact(sock, 4)
    if ver != 5:
        raise _ProxyConnectError("SOCKS5 CONNECT 响应异常")
    if rep != 0:
        raise _ProxyConnectError(f"SOCKS5 CONNECT 失败（{SOCKS5_ERRORS.get(rep, f'code {rep}')}）")
    if atyp == 1:
        _recv_exact(sock, 4)
    elif atyp == 4:
        _recv_exact(sock, 16)
    elif atyp == 3:
        ln = _recv_exact(sock, 1)[0]
        _recv_exact(sock, ln)
    else:
        raise _ProxyConnectError("SOCKS5 CONNECT 响应地址类型异常")
    _recv_exact(sock, 2)


def _http_get_via_proxy(proxy, url, timeout):
    parts = urlsplit(url)
    target_host = parts.hostname
    if not target_host:
        raise _ProxyConnectError("出口查询 URL 无效")
    target_port = parts.port or (443 if parts.scheme == "https" else 80)
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    sock = socket.create_connection((proxy["host"], int(proxy["port"])), timeout=timeout)
    try:
        sock.settimeout(timeout)
        if proxy["protocol"] == "http":
            _connect_http_tunnel(sock, proxy, target_host, target_port)
        elif proxy["protocol"] in ("socks5", "socks5h"):
            _socks5_handshake(
                sock, proxy, target_host, target_port,
                remote_dns=(proxy["protocol"] == "socks5h"),
            )
        else:
            raise _ProxyConnectError(f"不支持的协议 {proxy['protocol']}")
        if parts.scheme == "https":
            ctx = ssl.create_default_context()
            sock = ctx.wrap_socket(sock, server_hostname=target_host)
        host_header = parts.netloc
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host_header}\r\n"
            "User-Agent: muse-canvas-proxy-pool/1.0\r\n"
            "Accept: application/json, text/plain, */*\r\n"
            "Connection: close\r\n\r\n"
        )
        sock.sendall(req.encode("utf-8"))
        resp = http.client.HTTPResponse(sock, method="GET")
        resp.begin()
        status = resp.status
        body = resp.read(65536)
        resp.close()
        return status, body
    finally:
        try:
            sock.close()
        except OSError:
            pass


_IPV4_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")


def _parse_echo_body(body):
    text = body.decode("utf-8", "replace")
    try:
        data = json.loads(text)
    except (ValueError, TypeError):
        data = None
    if isinstance(data, dict):
        ip = (data.get("ip") or data.get("origin") or data.get("query")
              or data.get("ip_addr") or data.get("address") or "")
        if isinstance(ip, str) and "," in ip:
            ip = ip.split(",")[0].strip()
        country = (data.get("country") or data.get("country_code")
                   or data.get("countryCode") or data.get("country_name") or "")
        region = (data.get("region") or data.get("regionName")
                  or data.get("region_name") or "")
        city = data.get("city") or ""
        if isinstance(region, dict):
            region = region.get("name") or ""
        if city and city != region:
            region = f"{region}, {city}" if region else city
        return str(ip).strip()[:64], str(country).strip()[:64], str(region).strip()[:96]
    m = _IPV4_RE.search(text)
    return (m.group(0) if m else ""), "", ""


def _echo_url(env=None):
    env_map = env if env is not None else os.environ
    override = (env_map.get(ECHO_URL_ENV) or "").strip()
    return (override or DEFAULT_ECHO_URL), bool(override)


def _validate_echo_url(url, explicit=False):
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise _ProxyConnectError("出口查询 URL 配置无效（需 http/https 且包含主机）")
    if explicit:
        # Operator override (e.g. local mock echo server in tests); still
        # reject link-local/metadata targets.
        ok, code, msg = validate_proxy_target(
            parts.hostname, parts.port or (443 if parts.scheme == "https" else 80),
            allow_local=True,
        )
        if not ok:
            raise _ProxyConnectError(f"出口查询 URL 被拒绝：{msg}")
        return
    if parts.scheme != "https":
        raise _ProxyConnectError("默认出口查询接口必须为 https")
    ok, code, msg = validate_proxy_target(
        parts.hostname, parts.port or 443, allow_local=False, resolve=True
    )
    if not ok:
        raise _ProxyConnectError(f"出口查询 URL 被拒绝：{msg}")


def _sanitize_error(message, proxy=None):
    text = str(message or "未知错误")
    if proxy:
        pwd = proxy.get("password") or ""
        user = proxy.get("username") or ""
        if pwd and len(pwd) >= 2:
            text = text.replace(pwd, "[redacted]")
        if user and len(user) >= 2:
            text = text.replace(user, "[redacted]")
    text = re.sub(r"(https?://)[^/@\s]+@", r"\1[redacted]@", text)
    return text[:240]


def clamp_timeout(timeout_ms=None, env=None):
    env_map = env if env is not None else os.environ
    raw = None
    if timeout_ms is not None and str(timeout_ms).strip() != "":
        try:
            raw = float(timeout_ms) / 1000.0
        except (TypeError, ValueError):
            raise ProxyPoolError(400, "validation", "timeoutMs 必须是数字")
    elif (env_map.get(TIMEOUT_ENV) or "").strip():
        try:
            raw = float(env_map.get(TIMEOUT_ENV))
        except ValueError:
            raw = None
    if raw is None:
        raw = DEFAULT_TIMEOUT
    return max(MIN_TIMEOUT, min(MAX_TIMEOUT, float(raw)))


def test_proxy(proxy, timeout=DEFAULT_TIMEOUT, env=None):
    """Dial through the proxy and fetch the public IP echo endpoint."""
    started = time.monotonic()
    try:
        url, explicit = _echo_url(env)
        _validate_echo_url(url, explicit)
        ok, code, msg = validate_proxy_target(
            proxy.get("host"), proxy.get("port"),
            allow_local=bool(proxy.get("allow_local")), resolve=True,
        )
        if not ok:
            raise _ProxyConnectError(f"目标校验未通过：{msg}")
        status, body = _http_get_via_proxy(proxy, url, timeout)
        latency = int(round((time.monotonic() - started) * 1000))
        if status != 200:
            raise _ProxyConnectError(f"出口查询接口返回 HTTP {status}")
        ip, country, region = _parse_echo_body(body)
        if not ip:
            raise _ProxyConnectError("出口查询响应未能解析出出口 IP")
        return {
            "ok": True, "exit_ip": ip, "country": country, "region": region,
            "latency_ms": latency, "error": "", "tested_at": time.time(),
        }
    except Exception as exc:  # noqa: BLE001 - test result is data, not a crash
        latency = int(round((time.monotonic() - started) * 1000))
        if isinstance(exc, (socket.timeout, TimeoutError)):
            msg = f"连接或读取超时（{timeout:g}s）"
        elif isinstance(exc, socket.gaierror):
            msg = f"DNS 解析失败：{exc.strerror or exc}"
        elif isinstance(exc, ConnectionRefusedError):
            msg = "代理拒绝连接（端口未监听或未启动本地 xray/sing-box）"
        elif isinstance(exc, ssl.SSLError):
            msg = f"TLS 握手失败：{exc.reason or type(exc).__name__}"
        else:
            msg = str(exc) or type(exc).__name__
        return {
            "ok": False, "exit_ip": "", "country": "", "region": "",
            "latency_ms": None, "error": _sanitize_error(msg, proxy),
            "tested_at": time.time(), "elapsed_ms": latency,
        }


# --------------------------------------------------------------------------
# SQLite storage
# --------------------------------------------------------------------------
def connect(db_path):
    conn = sqlite3.connect(str(db_path), timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


def ensure_schema(conn):
    conn.executescript(SCHEMA)
    conn.commit()


def public_proxy(row):
    if row is None:
        return None
    d = dict(row)
    return {
        "id": d["id"],
        "name": d["name"],
        "protocol": d["protocol"],
        "host": d["host"],
        "port": d["port"],
        "server": _server_url(d["protocol"], d["host"], d["port"]),
        "username": d["username"],
        "has_password": bool(d["has_password"]),
        "allow_local": bool(d["allow_local"]),
        "health": d["health"],
        "exit_ip": d["exit_ip"],
        "country": d["country"],
        "region": d["region"],
        "latency_ms": d["latency_ms"],
        "last_test_at": d["last_test_at"],
        "last_error": d["last_error"],
        "bound_account_id": d["bound_account_id"],
        "bound_account_label": d["bound_account_label"],
        "bound_channel_id": d["bound_channel_id"],
        "bound_channel_name": d["bound_channel_name"],
        "created_at": d["created_at"],
        "updated_at": d["updated_at"],
    }


def _summary(rows):
    proxies = [public_proxy(r) for r in rows]
    return {
        "total": len(proxies),
        "ok": sum(1 for p in proxies if p["health"] == "ok"),
        "failed": sum(1 for p in proxies if p["health"] == "failed"),
        "untested": sum(1 for p in proxies if p["health"] == "untested"),
        "bound": sum(1 for p in proxies if p["bound_account_id"]),
        "local_entries": sum(1 for p in proxies if p["allow_local"]),
    }


class ProxyPool:
    """SQLite-backed proxy line pool bound to a channels.db + vault dir."""

    def __init__(self, db_path, vault_dir=None, env=None):
        self.db_path = str(db_path)
        self.vault_dir = Path(vault_dir) if vault_dir else Path(self.db_path).parent
        self.env = env
        conn = self._conn()
        try:
            ensure_schema(conn)
        finally:
            conn.close()

    def _conn(self):
        return connect(self.db_path)

    def _env(self):
        return self.env if self.env is not None else os.environ

    def _rows(self, conn):
        return conn.execute(
            "SELECT * FROM proxy_pool ORDER BY created_at ASC, rowid ASC"
        ).fetchall()

    def list(self, channel_id=None):
        conn = self._conn()
        try:
            rows = self._rows(conn)
            if channel_id:
                rows = [r for r in rows if r["bound_channel_id"] in ("", channel_id)]
            proxies = [public_proxy(r) for r in rows]
            url, explicit = _echo_url(self._env())
            echo_host = urlsplit(url).hostname or ""
            return {
                "ok": True,
                "proxies": proxies,
                "summary": _summary(rows),
                "policy_note": POLICY_NOTE,
                "import_hint": IMPORT_HINT,
                "echo_endpoint_host": echo_host,
                "echo_endpoint_custom": explicit,
                "fetched_at": time.time(),
            }
        finally:
            conn.close()

    # ---- import ----
    def import_text(self, text, allow_local=False, channel_id=None, default_protocol="http"):
        if not isinstance(text, str) or not text.strip():
            raise ProxyPoolError(400, "validation", "请粘贴至少一行代理线路")
        if default_protocol not in PROTOCOLS:
            raise ProxyPoolError(400, "validation", "defaultProtocol 仅支持 http、socks5、socks5h")
        raw_lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
        lines = []
        for idx, raw in enumerate(raw_lines, start=1):
            stripped = raw.strip()
            if not stripped or stripped.startswith("#") or stripped.startswith("//"):
                continue
            lines.append((idx, stripped))
        if not lines:
            raise ProxyPoolError(400, "validation", "没有可导入的代理线路（仅注释或空行）")
        if len(lines) > MAX_IMPORT_LINES:
            raise ProxyPoolError(
                400, "validation",
                f"单次最多导入 {MAX_IMPORT_LINES} 行（当前 {len(lines)} 行），请分批导入",
            )
        key = load_vault_key(self.vault_dir, self._env())
        now = time.time()
        conn = self._conn()
        try:
            existing = set()
            for r in self._rows(conn):
                existing.add((r["protocol"], r["host"].lower(), int(r["port"]), r["username"]))
            batch_seen = {}
            added, skipped, errors = [], [], []
            for lineno, line in lines:
                try:
                    parsed = parse_proxy_line(line, default_protocol=default_protocol)
                except ValueError as exc:
                    code = exc.args[0] if exc.args else "INVALID_FORMAT"
                    msg = exc.args[1] if len(exc.args) > 1 else str(exc)
                    errors.append({"line": lineno, "raw": line[:120], "code": code, "message": msg})
                    continue
                ok, code, msg = validate_proxy_target(
                    parsed["host"], parsed["port"], allow_local=bool(allow_local)
                )
                if not ok:
                    errors.append({
                        "line": lineno, "raw": line[:120], "code": code,
                        "message": f"被 SSRF 校验拒绝：{msg}",
                    })
                    continue
                local_entry = code == "LOCAL_ENTRY" and _is_local_literal(parsed["host"])
                dedupe = (parsed["protocol"], parsed["host"].lower(), parsed["port"], parsed["username"])
                if dedupe in existing:
                    skipped.append({"line": lineno, "raw": line[:120], "reason": "线路池中已存在相同线路（按协议+主机+端口+用户名去重）"})
                    continue
                if dedupe in batch_seen:
                    skipped.append({"line": lineno, "raw": line[:120], "reason": f"与第 {batch_seen[dedupe]} 行重复"})
                    continue
                batch_seen[dedupe] = lineno
                pid = "pp_" + secrets.token_hex(4)
                name = parsed["name_hint"] or _server_url(parsed["protocol"], parsed["host"], parsed["port"])
                name = name[:80]
                password_enc = seal_secret(parsed["password"], key) if parsed["password"] else ""
                conn.execute(
                    """INSERT INTO proxy_pool
                       (id, name, protocol, host, port, username, password_enc, has_password,
                        allow_local, health, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'untested', ?, ?)""",
                    (
                        pid, name, parsed["protocol"], parsed["host"], parsed["port"],
                        parsed["username"], password_enc, 1 if parsed["password"] else 0,
                        1 if local_entry else 0, now, now,
                    ),
                )
                existing.add(dedupe)
                row = conn.execute("SELECT * FROM proxy_pool WHERE id=?", (pid,)).fetchone()
                added.append(public_proxy(row))
            conn.commit()
            rows = self._rows(conn)
            return {
                "ok": True,
                "added": added,
                "added_count": len(added),
                "skipped": skipped,
                "skipped_count": len(skipped),
                "errors": errors,
                "error_count": len(errors),
                "summary": _summary(rows),
                "import_hint": IMPORT_HINT,
            }
        finally:
            conn.close()

    # ---- test ----
    def _decrypt_row(self, row):
        key = load_vault_key(self.vault_dir, self._env())
        return {
            "id": row["id"],
            "protocol": row["protocol"],
            "host": row["host"],
            "port": row["port"],
            "username": row["username"],
            "password": open_secret(row["password_enc"], key) if row["has_password"] else "",
            "allow_local": bool(row["allow_local"]),
        }

    def _record_test(self, conn, proxy_id, result):
        now = time.time()
        if result["ok"]:
            conn.execute(
                """UPDATE proxy_pool SET health='ok', exit_ip=?, country=?, region=?,
                   latency_ms=?, last_test_at=?, last_error='', updated_at=? WHERE id=?""",
                (result["exit_ip"], result["country"], result["region"],
                 result["latency_ms"], result["tested_at"], now, proxy_id),
            )
        else:
            conn.execute(
                """UPDATE proxy_pool SET health='failed', exit_ip='', country='', region='',
                   latency_ms=NULL, last_test_at=?, last_error=?, updated_at=? WHERE id=?""",
                (result["tested_at"], result["error"], now, proxy_id),
            )
        conn.commit()

    def test_one(self, proxy_id, timeout_ms=None):
        if not isinstance(proxy_id, str) or not proxy_id.strip():
            raise ProxyPoolError(400, "validation", "缺少线路 id")
        timeout = clamp_timeout(timeout_ms, self._env())
        conn = self._conn()
        try:
            row = conn.execute("SELECT * FROM proxy_pool WHERE id=?", (proxy_id,)).fetchone()
            if not row:
                raise ProxyPoolError(404, "not_found", f"线路 {proxy_id} 不存在")
            plain = self._decrypt_row(row)
            result = test_proxy(plain, timeout=timeout, env=self._env())
            self._record_test(conn, proxy_id, result)
            fresh = conn.execute("SELECT * FROM proxy_pool WHERE id=?", (proxy_id,)).fetchone()
            return {"ok": result["ok"], "proxy": public_proxy(fresh), "result": result}
        finally:
            conn.close()

    def test_batch(self, ids=None, timeout_ms=None):
        timeout = clamp_timeout(timeout_ms, self._env())
        conn = self._conn()
        try:
            all_rows = self._rows(conn)
            if ids is None:
                rows = all_rows[:MAX_BATCH]
                missing = []
            else:
                if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
                    raise ProxyPoolError(400, "validation", "ids 必须是线路 id 字符串数组")
                if len(ids) > MAX_BATCH:
                    raise ProxyPoolError(400, "validation", f"单次最多并发测试 {MAX_BATCH} 条线路")
                by_id = {r["id"]: r for r in all_rows}
                rows, missing, seen = [], [], set()
                for pid in ids:
                    if pid in seen:
                        continue
                    seen.add(pid)
                    if pid in by_id:
                        rows.append(by_id[pid])
                    else:
                        missing.append(pid)
            plains = [self._decrypt_row(r) for r in rows]
        finally:
            conn.close()
        if not plains:
            return {"ok": True, "results": [], "missing": missing, "tested": 0,
                    "ok_count": 0, "failed_count": 0, "summary": self.list()["summary"]}
        workers = min(8, len(plains))

        def _run(plain):
            result = test_proxy(plain, timeout=timeout, env=self._env())
            c = self._conn()
            try:
                self._record_test(c, plain["id"], result)
            finally:
                c.close()
            return plain["id"], result

        results = []
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for pid, result in pool.map(_run, plains):
                results.append({
                    "id": pid, "ok": result["ok"], "exit_ip": result["exit_ip"],
                    "country": result["country"], "region": result["region"],
                    "latency_ms": result["latency_ms"], "error": result["error"],
                    "tested_at": result["tested_at"],
                })
        return {
            "ok": True,
            "results": results,
            "missing": missing,
            "tested": len(results),
            "ok_count": sum(1 for r in results if r["ok"]),
            "failed_count": sum(1 for r in results if not r["ok"]),
            "summary": self.list()["summary"],
        }

    # ---- upstream muse2api admin PATCH ----
    def _channel_auth(self, channel):
        base_url = _valid_base_url(channel.get("base_url"))
        admin_root = _admin_root_of(base_url or "")
        if not admin_root:
            raise ProxyPoolError(400, "CHANNEL_UNCONFIGURED", "渠道未配置有效的 base_url")
        raw_env = channel.get("api_key_env") or ""
        key_env = _valid_api_key_env(raw_env)
        if key_env is None:
            raise ProxyPoolError(400, "CHANNEL_UNCONFIGURED", "渠道 api_key_env 无效：必须是环境变量名，不能填写明文密钥")
        if not key_env:
            raise ProxyPoolError(
                409, "CHANNEL_AUTH_NOT_CONFIGURED",
                "渠道未配置 api_key_env（muse2api 管理密钥的环境变量名），无法调用账号代理管理接口",
            )
        api_key = (self._env().get(key_env) or "").strip()
        if not api_key:
            raise ProxyPoolError(
                409, "CHANNEL_AUTH_NOT_CONFIGURED",
                f"环境变量 {key_env} 未设置，无法调用 muse2api 管理接口（密钥只从环境变量读取，不落库不回显）",
            )
        return admin_root, key_env, api_key

    def _upstream_patch(self, channel, account_id, body, timeout=5.0):
        admin_root, _key_env, api_key = self._channel_auth(channel)
        url = f"{admin_root}/admin/accounts/{quote(str(account_id), safe='')}"
        data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(
            url, data=data, method="PATCH",
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Authorization": f"Bearer {api_key}",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                status = resp.status
                payload = resp.read()
        except urllib.error.HTTPError as exc:
            raw = b""
            try:
                raw = exc.read(4096)
            except Exception:  # noqa: BLE001
                pass
            detail = ""
            try:
                parsed = json.loads(raw or b"{}")
                if isinstance(parsed, dict):
                    err = parsed.get("error")
                    if isinstance(err, dict):
                        detail = str(err.get("message") or err.get("code") or "")
                    elif err:
                        detail = str(err)
                    detail = detail or str(parsed.get("detail") or parsed.get("message") or "")
            except (ValueError, TypeError):
                detail = raw[:200].decode("utf-8", "replace")
            detail = _redact_key(detail, api_key)
            if exc.code == 409:
                raise ProxyPoolError(
                    409, "ACCOUNT_BUSY",
                    "muse2api 返回 409：账号正忙或当前不可修改代理，请等任务结束后重试"
                    + (f"（{detail}）" if detail else ""),
                )
            if exc.code == 404:
                raise ProxyPoolError(404, "ACCOUNT_NOT_FOUND", f"muse2api 中不存在该账号（HTTP 404）{('：' + detail) if detail else ''}")
            if exc.code in (401, 403):
                raise ProxyPoolError(
                    502, "UPSTREAM_AUTH_FAILED",
                    f"muse2api 管理接口鉴权失败（HTTP {exc.code}），请检查渠道 api_key_env 对应的环境变量",
                )
            if exc.code in (400, 422):
                raise ProxyPoolError(
                    400, "UPSTREAM_REJECTED",
                    f"muse2api 拒绝了该代理配置（HTTP {exc.code}）{('：' + detail) if detail else ''}",
                )
            raise ProxyPoolError(
                502, "UPSTREAM_ERROR",
                f"muse2api 管理接口返回 HTTP {exc.code}{('：' + detail) if detail else ''}",
            )
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError) as exc:
            raise ProxyPoolError(502, "UPSTREAM_UNREACHABLE", f"无法连接 muse2api 管理接口：{type(exc).__name__}")
        try:
            parsed = json.loads(payload or b"{}")
        except (ValueError, TypeError):
            parsed = {}
        return {"http_status": status, "body": parsed if isinstance(parsed, dict) else {}}

    @staticmethod
    def _safe_upstream(body):
        """Keep only non-secret fields from the muse2api PATCH response."""
        out = {}
        if not isinstance(body, dict):
            return out
        acc = body.get("account") if isinstance(body.get("account"), dict) else body
        for k in ("id", "label", "enabled", "ok", "status"):
            if k in acc and (acc[k] is None or isinstance(acc[k], (str, bool, int, float))):
                out[k] = acc[k]
        proxy = acc.get("proxy")
        if proxy is None and "proxy" in acc:
            out["proxy"] = None
        elif isinstance(proxy, dict):
            out["proxy"] = {
                "server": proxy.get("server") or "",
                "username": proxy.get("username") or "",
                "has_password": bool(proxy.get("has_password") or proxy.get("password")),
            }
        elif isinstance(proxy, str):
            # Never echo a raw credential-bearing proxy string; strip userinfo
            out["proxy"] = {"server": proxy.rsplit("@", 1)[-1], "username": "", "has_password": False}
        if isinstance(body.get("message"), str):
            out["message"] = body["message"][:200]
        return out

    # ---- binding ----
    def bind(self, channel, proxy_id, account_id, account_label="", timeout=5.0):
        if not isinstance(channel, dict) or not channel.get("id"):
            raise ProxyPoolError(404, "not_found", "渠道不存在")
        if not isinstance(proxy_id, str) or not proxy_id.strip():
            raise ProxyPoolError(400, "validation", "缺少 proxyId")
        if not isinstance(account_id, str) or not account_id.strip():
            raise ProxyPoolError(400, "validation", "缺少 accountId")
        account_id = account_id.strip()
        channel_id = str(channel["id"])
        channel_name = str(channel.get("name") or channel_id)
        conn = self._conn()
        try:
            row = conn.execute("SELECT * FROM proxy_pool WHERE id=?", (proxy_id,)).fetchone()
            if not row:
                raise ProxyPoolError(404, "not_found", f"线路 {proxy_id} 不存在")
            if row["health"] != "ok":
                raise ProxyPoolError(
                    409, "PROXY_NOT_HEALTHY",
                    "该线路尚未通过连通性测试（或最近测试失败），请先测试通过后再绑定",
                )
            if row["bound_account_id"] and (
                row["bound_account_id"] != account_id or row["bound_channel_id"] != channel_id
            ):
                label = row["bound_account_label"] or row["bound_account_id"]
                ch = row["bound_channel_name"] or row["bound_channel_id"]
                raise ProxyPoolError(
                    409, "PROXY_ALREADY_BOUND",
                    f"该线路已固定绑定到账号 {label}（渠道 {ch}）；一条线路只固定绑定一个账号，"
                    "请先解绑该账号或另选线路",
                )
            ok, code, msg = validate_proxy_target(
                row["host"], row["port"], allow_local=bool(row["allow_local"]), resolve=True
            )
            if not ok:
                raise ProxyPoolError(409, "PROXY_TARGET_BLOCKED", f"线路目标校验未通过：{msg}")
            plain = self._decrypt_row(row)
        finally:
            conn.close()
        pool = fetch_account_pool(channel, timeout=timeout, include_tasks=False, env=self._env())
        if pool.get("status") == "unconfigured":
            raise ProxyPoolError(
                409, "CHANNEL_AUTH_NOT_CONFIGURED",
                f"渠道未配置或环境变量未设置：{pool.get('error') or 'unconfigured'}",
            )
        if pool.get("status") in ("auth_failed", "error") and pool.get("http_status") in (401, 403):
            raise ProxyPoolError(
                502, "UPSTREAM_AUTH_FAILED",
                f"muse2api 管理接口鉴权失败（HTTP {pool.get('http_status')}），请检查渠道 api_key_env 对应的环境变量",
            )
        if pool.get("status") != "ok" or not pool.get("reachable"):
            raise ProxyPoolError(
                502, "UPSTREAM_UNREACHABLE",
                f"无法读取渠道账号池：{pool.get('error') or pool.get('status') or '上游不可达'}",
            )
        account = None
        for acc in pool.get("accounts") or []:
            if str(acc.get("id")) == account_id:
                account = acc
                break
        if account is None:
            raise ProxyPoolError(404, "ACCOUNT_NOT_FOUND", f"渠道 {channel_id} 的账号池中不存在账号 {account_id}")
        label = (account_label or account.get("label") or account_id).strip()[:120]
        proxy_body = {"server": _server_url(plain["protocol"], plain["host"], plain["port"])}
        if plain["username"]:
            proxy_body["username"] = plain["username"]
            proxy_body["password"] = plain["password"]
        upstream = self._upstream_patch(channel, account_id, {"proxy": proxy_body}, timeout=timeout)
        now = time.time()
        conn = self._conn()
        try:
            replaced_rows = conn.execute(
                """SELECT id, name FROM proxy_pool
                   WHERE bound_channel_id=? AND bound_account_id=? AND id<>?""",
                (channel_id, account_id, proxy_id),
            ).fetchall()
            replaced = [r["name"] for r in replaced_rows]
            conn.execute(
                """UPDATE proxy_pool SET bound_account_id='', bound_account_label='',
                   bound_channel_id='', bound_channel_name='', updated_at=?
                   WHERE bound_channel_id=? AND bound_account_id=? AND id<>?""",
                (now, channel_id, account_id, proxy_id),
            )
            conn.execute(
                """UPDATE proxy_pool SET bound_account_id=?, bound_account_label=?,
                   bound_channel_id=?, bound_channel_name=?, updated_at=? WHERE id=?""",
                (account_id, label, channel_id, channel_name, now, proxy_id),
            )
            conn.commit()
            fresh = conn.execute("SELECT * FROM proxy_pool WHERE id=?", (proxy_id,)).fetchone()
        finally:
            conn.close()
        return {
            "ok": True,
            "proxy": public_proxy(fresh),
            "account": {"id": account_id, "label": label},
            "channel": {"id": channel_id, "name": channel_name},
            "replaced": replaced,
            "upstream": self._safe_upstream(upstream["body"]),
            "upstream_http_status": upstream["http_status"],
            "policy_note": POLICY_NOTE,
        }

    def unbind(self, channel, proxy_id=None, account_id=None, timeout=5.0):
        if not isinstance(channel, dict) or not channel.get("id"):
            raise ProxyPoolError(404, "not_found", "渠道不存在")
        channel_id = str(channel["id"])
        if not proxy_id and not account_id:
            raise ProxyPoolError(400, "validation", "缺少 proxyId 或 accountId")
        conn = self._conn()
        try:
            row = None
            if proxy_id:
                row = conn.execute("SELECT * FROM proxy_pool WHERE id=?", (proxy_id,)).fetchone()
                if not row:
                    raise ProxyPoolError(404, "not_found", f"线路 {proxy_id} 不存在")
                if not row["bound_account_id"]:
                    raise ProxyPoolError(409, "NOT_BOUND", "该线路当前未绑定任何账号")
                if row["bound_channel_id"] and row["bound_channel_id"] != channel_id:
                    raise ProxyPoolError(
                        409, "BOUND_TO_OTHER_CHANNEL",
                        f"该线路绑定在渠道 {row['bound_channel_id']} 的账号上，请在对应渠道解绑",
                    )
                aid = row["bound_account_id"]
            else:
                row = conn.execute(
                    "SELECT * FROM proxy_pool WHERE bound_channel_id=? AND bound_account_id=?",
                    (channel_id, str(account_id).strip()),
                ).fetchone()
                aid = row["bound_account_id"] if row else str(account_id).strip()
            if not aid:
                raise ProxyPoolError(400, "validation", "缺少 accountId")
        finally:
            conn.close()
        upstream = self._upstream_patch(channel, aid, {"proxy": None}, timeout=timeout)
        now = time.time()
        conn = self._conn()
        try:
            if row is not None:
                conn.execute(
                    """UPDATE proxy_pool SET bound_account_id='', bound_account_label='',
                       bound_channel_id='', bound_channel_name='', updated_at=? WHERE id=?""",
                    (now, row["id"]),
                )
                conn.commit()
            fresh = None
            if row is not None:
                fresh = conn.execute("SELECT * FROM proxy_pool WHERE id=?", (row["id"],)).fetchone()
        finally:
            conn.close()
        return {
            "ok": True,
            "proxy": public_proxy(fresh),
            "account_id": aid,
            "cleared_local": row is not None,
            "upstream": self._safe_upstream(upstream["body"]),
            "upstream_http_status": upstream["http_status"],
        }

    def resolve_import_proxy(self, proxy_id=None, proxy_text=None, allow_local=False):
        """Resolve a pool line into upstream proxy credentials for batch import.

        Accepts a pool id or a pasted line. A pasted line that is not in the pool
        yet is validated with the same parser + SSRF rules and added (as
        untested), then a clear hint is returned instead of silently using an
        unverified egress. Requires health == 'ok' and an unbound line.
        """
        text = proxy_text.strip() if isinstance(proxy_text, str) else ""
        pid = proxy_id.strip() if isinstance(proxy_id, str) else ""
        if not pid and not text:
            return None
        conn = self._conn()
        try:
            row = None
            if pid:
                row = conn.execute(
                    "SELECT * FROM proxy_pool WHERE id=?", (pid,)
                ).fetchone()
                if row is None:
                    raise ProxyPoolError(404, "PROXY_NOT_FOUND", "代理线路不存在")
            else:
                try:
                    parsed = parse_proxy_line(text, default_protocol="http")
                except ValueError as exc:
                    msg = exc.args[1] if len(exc.args) > 1 else str(exc)
                    raise ProxyPoolError(400, "validation", f"新线路解析失败：{msg}")
                dedupe = (parsed["protocol"], parsed["host"].lower(),
                          int(parsed["port"]), parsed["username"])
                for r in self._rows(conn):
                    if (r["protocol"], r["host"].lower(), int(r["port"]), r["username"]) == dedupe:
                        row = r
                        break
                if row is None:
                    res = self.import_text(
                        text, allow_local=bool(allow_local), default_protocol="http")
                    if res["added"]:
                        added_id = res["added"][0]["id"]
                        added_name = res["added"][0]["name"]
                        raise ProxyPoolError(
                            409, "PROXY_NOT_HEALTHY",
                            f"新线路「{added_name}」已按代理池校验规则入库（未测试），请先到「代理池」页签测试连通性，通过后再导入账号。",
                        )
                    if res["errors"]:
                        raise ProxyPoolError(
                            400, "validation", f"新线路被拒绝：{res['errors'][0]['message']}")
                    raise ProxyPoolError(400, "validation", "新线路未能入库，请检查格式")
            if row["bound_account_id"]:
                raise ProxyPoolError(
                    409, "PROXY_ALREADY_BOUND",
                    f"线路「{row['name']}」已固定绑定账号 {row['bound_account_label'] or row['bound_account_id']}；一条线路固定绑一个账号，请先解绑或换一条线路。",
                )
            if row["health"] != "ok":
                raise ProxyPoolError(
                    409, "PROXY_NOT_HEALTHY",
                    f"线路「{row['name']}」尚未通过连通性测试，请先在「代理池」页签测试连通性。",
                )
            plain = self._decrypt_row(row)
            return {
                "id": row["id"],
                "name": row["name"],
                "server": _server_url(row["protocol"], row["host"], row["port"]),
                "username": plain["username"],
                "password": plain["password"],
            }
        finally:
            conn.close()

    def delete(self, proxy_id):
        if not isinstance(proxy_id, str) or not proxy_id.strip():
            raise ProxyPoolError(400, "validation", "缺少线路 id")
        conn = self._conn()
        try:
            row = conn.execute("SELECT * FROM proxy_pool WHERE id=?", (proxy_id,)).fetchone()
            if not row:
                raise ProxyPoolError(404, "not_found", f"线路 {proxy_id} 不存在")
            if row["bound_account_id"]:
                label = row["bound_account_label"] or row["bound_account_id"]
                raise ProxyPoolError(
                    409, "PROXY_BOUND",
                    f"该线路已绑定到账号 {label}，请先解绑后再删除（解绑会调用 muse2api 移除该账号代理）",
                )
            conn.execute("DELETE FROM proxy_pool WHERE id=?", (proxy_id,))
            conn.commit()
            rows = self._rows(conn)
            return {"ok": True, "deleted": proxy_id, "summary": _summary(rows)}
        finally:
            conn.close()
