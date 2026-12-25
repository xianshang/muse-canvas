#!/usr/bin/env python3
"""Unit tests for the muse2api account-level proxy pool.

Everything is local and synthetic: a mock HTTP proxy, a mock SOCKS5 proxy, a
mock public-IP echo endpoint, and a mock muse2api admin server. No real
accounts, cookies, or credentials are used.
"""
import base64
import json
import os
import select
import socket
import sqlite3
import stat
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, os.path.dirname(__file__))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import proxy_pool as pp  # noqa: E402
from proxy_pool import ProxyPool, ProxyPoolError  # noqa: E402


# --------------------------------------------------------------------------
# Local mock helpers
# --------------------------------------------------------------------------
def _relay(a, b, timeout=5):
    socks = [a, b]
    while True:
        try:
            ready, _, _ = select.select(socks, [], [], timeout)
        except (OSError, ValueError):
            return
        if not ready:
            return
        for s in ready:
            try:
                data = s.recv(65536)
            except OSError:
                return
            if not data:
                return
            other = b if s is a else a
            try:
                other.sendall(data)
            except OSError:
                return


class _EchoStub:
    """Mock public IP echo endpoint (ipinfo.io-like JSON)."""

    def __init__(self, payload=None):
        self.payload = payload or {
            "ip": "203.0.113.77", "country": "US",
            "region": "California", "city": "San Jose",
        }
        self.requests = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                outer.requests.append(self.path)
                data = json.dumps(outer.payload).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class _HttpProxyStub:
    """Minimal HTTP CONNECT proxy with optional Basic auth."""

    def __init__(self, username="", password=""):
        self.username, self.password = username, password
        self.connects = []
        self.auth_failures = 0
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(16)
        self.port = self.sock.getsockname()[1]
        self._stop = False
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        while not self._stop:
            try:
                client, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(client,), daemon=True).start()

    def _handle(self, client):
        upstream = None
        try:
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = client.recv(4096)
                if not chunk:
                    return
                buf += chunk
            head = buf.split(b"\r\n\r\n", 1)[0].decode("latin-1")
            lines = head.split("\r\n")
            method, target, _ = lines[0].split(" ", 2)
            headers = {}
            for ln in lines[1:]:
                if ":" in ln:
                    k, v = ln.split(":", 1)
                    headers[k.strip().lower()] = v.strip()
            self.connects.append({
                "method": method, "target": target,
                "auth": headers.get("proxy-authorization", ""),
            })
            if self.username:
                token = "Basic " + base64.b64encode(
                    f"{self.username}:{self.password}".encode()
                ).decode()
                if headers.get("proxy-authorization") != token:
                    self.auth_failures += 1
                    client.sendall(
                        b"HTTP/1.1 407 Proxy Authentication Required\r\n"
                        b'Proxy-Authenticate: Basic realm="mock"\r\n'
                        b"Content-Length: 0\r\n\r\n"
                    )
                    return
            host, port = target.rsplit(":", 1)
            upstream = socket.create_connection((host.strip("[]"), int(port)), timeout=5)
            client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            _relay(client, upstream)
        except Exception:  # noqa: BLE001 - stub server
            pass
        finally:
            try:
                client.close()
            except OSError:
                pass
            if upstream is not None:
                try:
                    upstream.close()
                except OSError:
                    pass

    def close(self):
        self._stop = True
        try:
            self.sock.close()
        except OSError:
            pass


class _Socks5Stub:
    """Minimal SOCKS5 CONNECT proxy with optional RFC1929 user/pass auth."""

    def __init__(self, username="", password=""):
        self.username, self.password = username, password
        self.requests = []
        self.auth_failures = 0
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(16)
        self.port = self.sock.getsockname()[1]
        self._stop = False
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        while not self._stop:
            try:
                client, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(client,), daemon=True).start()

    @staticmethod
    def _recv(client, n):
        buf = b""
        while len(buf) < n:
            chunk = client.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("eof")
            buf += chunk
        return buf

    def _handle(self, client):
        upstream = None
        try:
            _ver, n = self._recv(client, 2)
            methods = self._recv(client, n)
            if self.username:
                if 2 not in methods:
                    client.sendall(b"\x05\xff")
                    return
                client.sendall(b"\x05\x02")
                self._recv(client, 1)
                ulen = self._recv(client, 1)[0]
                user = self._recv(client, ulen).decode()
                plen = self._recv(client, 1)[0]
                pwd = self._recv(client, plen).decode()
                if user != self.username or pwd != self.password:
                    self.auth_failures += 1
                    client.sendall(b"\x01\x01")
                    return
                client.sendall(b"\x01\x00")
            else:
                client.sendall(b"\x05\x00")
            _ver, _cmd, _rsv, atyp = self._recv(client, 4)
            if atyp == 1:
                host = socket.inet_ntoa(self._recv(client, 4))
            elif atyp == 4:
                host = socket.inet_ntop(socket.AF_INET6, self._recv(client, 16))
            elif atyp == 3:
                ln = self._recv(client, 1)[0]
                host = self._recv(client, ln).decode()
            else:
                client.sendall(b"\x05\x08\x00\x01\x00\x00\x00\x00\x00\x00")
                return
            port = int.from_bytes(self._recv(client, 2), "big")
            self.requests.append({"atyp": atyp, "host": host, "port": port})
            upstream = None
            last_err = None
            for info in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM):
                try:
                    upstream = socket.create_connection((info[4][0], info[4][1]), timeout=5)
                    break
                except OSError as exc:
                    last_err = exc
            if upstream is None:
                raise last_err or ConnectionError("connect failed")
            client.sendall(
                b"\x05\x00\x00\x01" + socket.inet_aton("127.0.0.1")
                + port.to_bytes(2, "big")
            )
            _relay(client, upstream)
        except Exception:  # noqa: BLE001 - stub server
            pass
        finally:
            try:
                client.close()
            except OSError:
                pass
            if upstream is not None:
                try:
                    upstream.close()
                except OSError:
                    pass

    def close(self):
        self._stop = True
        try:
            self.sock.close()
        except OSError:
            pass


class _Muse2ApiAdminStub:
    """Mock muse2api admin API: GET /admin/accounts + PATCH /admin/accounts/{aid}."""

    def __init__(self, require_auth="test-placeholder-admin-token"):
        self.require_auth = require_auth
        self.requests = []
        self.patch_status = None
        self.accounts = {
            "acc-01": {
                "id": "acc-01", "label": "合成演示账号 01", "enabled": True,
                "ok": True, "status": "idle", "proxy": None,
                "cookies": ["must-not-leak"],
            },
            "acc-02": {
                "id": "acc-02", "label": "合成演示账号 02", "enabled": True,
                "ok": True, "status": "idle", "proxy": None,
            },
        }
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _json(self, status, obj):
                data = json.dumps(obj).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _authorized(self):
                if not outer.require_auth:
                    return True
                return self.headers.get("Authorization") == f"Bearer {outer.require_auth}"

            def do_GET(self):
                if self.path == "/admin/accounts":
                    if not self._authorized():
                        return self._json(401, {"error": "unauthorized"})
                    return self._json(200, {
                        "accounts": list(outer.accounts.values()),
                        "stats": {"total": len(outer.accounts)},
                    })
                return self._json(404, {"error": "nf"})

            def do_PATCH(self):
                length = int(self.headers.get("Content-Length", 0))
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    body = json.loads(raw or b"{}")
                except ValueError:
                    body = {}
                outer.requests.append({
                    "method": "PATCH", "path": self.path,
                    "auth": self.headers.get("Authorization", ""), "body": body,
                })
                if not self._authorized():
                    return self._json(401, {"error": "unauthorized"})
                if outer.patch_status:
                    return self._json(outer.patch_status, {"error": {"message": "mock forced error"}})
                prefix = "/admin/accounts/"
                if not self.path.startswith(prefix):
                    return self._json(404, {"error": "nf"})
                aid = self.path[len(prefix):]
                acc = outer.accounts.get(aid)
                if not acc:
                    return self._json(404, {"error": {"message": "account not found"}})
                if "proxy" in body:
                    proxy = body["proxy"]
                    if proxy is None:
                        acc["proxy"] = None
                    elif isinstance(proxy, dict) and proxy.get("server"):
                        acc["proxy"] = {
                            "server": proxy.get("server"),
                            "username": proxy.get("username") or "",
                            "has_password": bool(proxy.get("password")),
                        }
                    else:
                        return self._json(400, {"error": {"message": "invalid proxy"}})
                return self._json(200, {"ok": True, "account": acc})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}/v1"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def _channel(base_url, key_env="TEST_PROXY_ADMIN_KEY", cid="P", name="mock 渠道"):
    return {"id": cid, "name": name, "base_url": base_url, "api_key_env": key_env}


# --------------------------------------------------------------------------
# Parsing
# --------------------------------------------------------------------------
class ParseTests(unittest.TestCase):
    def test_parse_common_formats(self):
        cases = [
            ("http://alice:s%40cret@93.184.216.34:8080",
             dict(protocol="http", host="93.184.216.34", port=8080, username="alice", password="s@cret")),
            ("socks5://bob:pw@proxy.example.com:1080",
             dict(protocol="socks5", host="proxy.example.com", port=1080, username="bob", password="pw")),
            ("socks5h://proxy.example.com:1081",
             dict(protocol="socks5h", host="proxy.example.com", port=1081, username="", password="")),
            ("carol:pass@host.example.net:3128",
             dict(protocol="http", host="host.example.net", port=3128, username="carol", password="pass")),
            ("10.1.2.3:8080:dave:pass2",
             dict(protocol="http", host="10.1.2.3", port=8080, username="dave", password="pass2")),
            ("45.33.32.156:3128",
             dict(protocol="http", host="45.33.32.156", port=3128, username="", password="")),
            ("http://[2001:db8::1]:8080",
             dict(protocol="http", host="2001:db8::1", port=8080, username="", password="")),
            ("socks5://user:pw@[2001:db8::2]:1080",
             dict(protocol="socks5", host="2001:db8::2", port=1080, username="user", password="pw")),
        ]
        for line, expected in cases:
            parsed = pp.parse_proxy_line(line)
            for key, value in expected.items():
                self.assertEqual(parsed[key], value, f"{line} -> {key}")
        named = pp.parse_proxy_line("socks5://u:p@45.33.32.156:1080 # 备用线路")
        self.assertEqual(named["name_hint"], "备用线路")
        self.assertEqual(pp.parse_proxy_line("socks5://45.33.32.156")["port"], 1080)
        self.assertEqual(pp.parse_proxy_line("http://45.33.32.156")["port"], 80)

    def test_parse_rejects_unsupported_protocols_with_hint(self):
        for line, keyword in [
            ("vless://uuid@host:443?security=tls#node", "xray/sing-box"),
            ("trojan://pw@host:443", "xray/sing-box"),
            ("hysteria2://pw@host:443", "xray/sing-box"),
            ("ss://abc@host:8388", "xray/sing-box"),
            ("https://93.184.216.34:443", "HTTPS"),
        ]:
            with self.assertRaises(ValueError) as ctx:
                pp.parse_proxy_line(line)
            self.assertEqual(ctx.exception.args[0], "UNSUPPORTED_PROTOCOL", line)
            self.assertIn(keyword, ctx.exception.args[1])

    def test_parse_rejects_invalid_lines(self):
        for line, code in [
            ("93.184.216.34:0", "INVALID_PORT"),
            ("93.184.216.34:70000", "INVALID_PORT"),
            ("93.184.216.34:abc", "INVALID_PORT"),
            ("93.184.216.34", "INVALID_FORMAT"),
            (":pw@93.184.216.34:8080", "INVALID_AUTH"),
            ("http://93.184.216.34:8080/path", "INVALID_FORMAT"),
            ("bad host!:8080", "INVALID_HOST"),
            ("2001:db8::1:8080", "INVALID_HOST"),
        ]:
            with self.assertRaises(ValueError) as ctx:
                pp.parse_proxy_line(line)
            self.assertEqual(ctx.exception.args[0], code, line)


# --------------------------------------------------------------------------
# Vault
# --------------------------------------------------------------------------
class VaultTests(unittest.TestCase):
    def test_seal_open_roundtrip_and_tamper(self):
        key = b"k" * 32
        blob = pp.seal_secret("s3cret-pass", key)
        self.assertTrue(blob.startswith("v1:"))
        self.assertNotIn("s3cret-pass", blob)
        self.assertEqual(pp.open_secret(blob, key), "s3cret-pass")
        self.assertEqual(pp.open_secret(pp.seal_secret("", key), key), "")
        parts = blob.split(":")
        tampered = ":".join([parts[0], parts[1], parts[2][:-2] + "ff", parts[3]])
        self.assertEqual(pp.open_secret(tampered, key), "")
        self.assertEqual(pp.open_secret(blob, b"x" * 32), "")
        self.assertEqual(pp.open_secret("garbage", key), "")

    def test_vault_key_file_permissions_and_override(self):
        with tempfile.TemporaryDirectory() as td:
            key = pp.load_vault_key(td)
            path = Path(td) / "proxy_vault.key"
            self.assertEqual(len(key), 32)
            self.assertTrue(path.is_file())
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(pp.load_vault_key(td), key)
            override = Path(td) / "custom.key"
            env = {pp.VAULT_KEY_ENV: str(override)}
            key2 = pp.load_vault_key(td, env=env)
            self.assertTrue(override.is_file())
            self.assertNotEqual(key, key2)


# --------------------------------------------------------------------------
# SSRF / target validation
# --------------------------------------------------------------------------
class SsrfTests(unittest.TestCase):
    def test_ip_policy(self):
        blocked = ["10.0.0.1", "172.16.0.1", "192.168.1.5", "100.64.0.1",
                   "169.254.169.254", "169.254.1.1", "100.100.100.200",
                   "0.0.0.0", "224.0.0.1", "240.0.0.1", "::", "fc00::1",
                   "fe80::1", "fd00:ec2::254", "::ffff:169.254.169.254",
                   "::ffff:10.0.0.1"]
        for host in blocked:
            ok, code, _ = pp.validate_proxy_target(host, 8080)
            self.assertFalse(ok, host)
            self.assertIn(code, ("SSRF_BLOCKED",), host)
        ok, code, _ = pp.validate_proxy_target("8.8.4.4", 8080)
        self.assertTrue(ok)
        self.assertEqual(code, "PUBLIC")

    def test_loopback_only_with_explicit_allow_local(self):
        for host in ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1", "localhost"]:
            ok, code, _ = pp.validate_proxy_target(host, 1080)
            self.assertFalse(ok, host)
            self.assertEqual(code, "LOCAL_NOT_ALLOWED", host)
            ok, code, _ = pp.validate_proxy_target(host, 1080, allow_local=True)
            self.assertTrue(ok, host)
            self.assertEqual(code, "LOCAL_ENTRY", host)
        for host in ["printer.local", "svc.internal", "x.localhost"]:
            ok, code, _ = pp.validate_proxy_target(host, 1080)
            self.assertFalse(ok, host)
            ok, code, _ = pp.validate_proxy_target(host, 1080, allow_local=True)
            self.assertEqual(code, "LOCAL_ENTRY", host)

    def test_invalid_host_and_port(self):
        for host in ["", "bad host", "a" * 300, "exa mple.com", "-bad.com"]:
            ok, code, _ = pp.validate_proxy_target(host, 8080)
            self.assertFalse(ok, host)
            self.assertEqual(code, "INVALID_HOST", host)
        for port in [0, -1, 65536, "x", None]:
            ok, code, _ = pp.validate_proxy_target("8.8.4.4", port)
            self.assertFalse(ok, str(port))
            self.assertEqual(code, "INVALID_PORT", str(port))

    def test_dns_resolution_blocks_rebinding_and_intranet(self):
        def resolver_for(ip):
            return lambda host, port, type=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port))]

        ok, code, msg = pp.validate_proxy_target("evil.example.com", 8080, resolve=True,
                                                 resolver=resolver_for("127.0.0.1"))
        self.assertFalse(ok)
        self.assertEqual(code, "LOCAL_NOT_ALLOWED")
        self.assertIn("evil.example.com", msg)

        ok, code, _ = pp.validate_proxy_target("evil.example.com", 8080, resolve=True,
                                               resolver=resolver_for("169.254.169.254"))
        self.assertFalse(ok)
        self.assertEqual(code, "SSRF_BLOCKED")

        ok, code, _ = pp.validate_proxy_target("ok.example.com", 8080, resolve=True,
                                               resolver=resolver_for("8.8.8.8"))
        self.assertTrue(ok)
        self.assertEqual(code, "PUBLIC")

        def mixed(host, port, type=0):
            return [
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", port)),
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", port)),
            ]
        ok, code, _ = pp.validate_proxy_target("mixed.example.com", 8080, resolve=True, resolver=mixed)
        self.assertFalse(ok)
        self.assertEqual(code, "SSRF_BLOCKED")

        def broken(host, port, type=0):
            raise socket.gaierror("nope")
        ok, code, _ = pp.validate_proxy_target("nx.example.com", 8080, resolve=True, resolver=broken)
        self.assertFalse(ok)
        self.assertEqual(code, "DNS_FAILED")


# --------------------------------------------------------------------------
# Import + storage
# --------------------------------------------------------------------------
class ImportStorageTests(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.db = Path(self.td.name) / "channels.db"
        self.pool = ProxyPool(self.db, self.td.name, env={})

    def tearDown(self):
        self.td.cleanup()

    def test_import_dedupe_comments_and_no_plaintext_leak(self):
        text = "\n".join([
            "# 注释行",
            "http://alice:sup3r-secret-pw@1.1.1.1:8080 # 主线路",
            "socks5://bob:pw@8.8.8.8:1080",
            "9.9.9.9:3128",
            "1.1.1.1:8080:alice:sup3r-secret-pw",  # duplicate of line 1
            "http://alice:sup3r-secret-pw@1.1.1.1:8080",  # duplicate again
            "",
        ])
        res = self.pool.import_text(text)
        self.assertEqual(res["added_count"], 3)
        self.assertEqual(res["skipped_count"], 2)
        self.assertEqual(res["error_count"], 0)
        self.assertEqual(res["summary"]["total"], 3)
        self.assertEqual(res["summary"]["untested"], 3)
        self.assertEqual(res["added"][0]["name"], "主线路")
        self.assertEqual(res["added"][1]["protocol"], "socks5")

        # API payload never contains the plaintext password
        listing = self.pool.list()
        dumped = json.dumps(listing)
        self.assertNotIn("sup3r-secret-pw", dumped)
        self.assertNotIn("password", dumped.replace("has_password", ""))
        first = listing["proxies"][0]
        self.assertTrue(first["has_password"])
        self.assertEqual(first["username"], "alice")
        self.assertEqual(first["server"], "http://1.1.1.1:8080")

        # DB stores only sealed ciphertext
        conn = sqlite3.connect(self.db)
        row = conn.execute("SELECT password_enc, has_password FROM proxy_pool WHERE id=?",
                           (first["id"],)).fetchone()
        conn.close()
        self.assertEqual(row[1], 1)
        self.assertTrue(row[0].startswith("v1:"))
        self.assertNotIn("sup3r-secret-pw", row[0])

        # Re-import is idempotent
        again = self.pool.import_text("http://alice:sup3r-secret-pw@1.1.1.1:8080")
        self.assertEqual(again["added_count"], 0)
        self.assertEqual(again["skipped_count"], 1)

    def test_import_reports_errors_per_line(self):
        res = self.pool.import_text("\n".join([
            "vless://uuid@93.184.216.34:443",
            "127.0.0.1:1080",
            "169.254.169.254:80",
            "10.0.0.5:3128",
            "not a proxy",
            "93.184.216.35:8080",
        ]))
        self.assertEqual(res["added_count"], 1)
        self.assertEqual(res["error_count"], 5)
        codes = [e["code"] for e in res["errors"]]
        self.assertEqual(codes, ["UNSUPPORTED_PROTOCOL", "LOCAL_NOT_ALLOWED",
                                 "SSRF_BLOCKED", "SSRF_BLOCKED", "INVALID_FORMAT"])
        self.assertTrue(all("line" in e and "message" in e for e in res["errors"]))

    def test_import_allow_local_marks_local_entry_only(self):
        res = self.pool.import_text("\n".join([
            "socks5://127.0.0.1:10808",
            "http://localhost:8080",
            "10.0.0.9:8080",
        ]), allow_local=True)
        self.assertEqual(res["added_count"], 2)
        self.assertEqual(res["error_count"], 1)
        self.assertTrue(all(p["allow_local"] for p in res["added"]))
        self.assertEqual(res["summary"]["local_entries"], 2)
        # Without allowLocal the same loopback lines are rejected
        res2 = self.pool.import_text("socks5://127.0.0.2:10808")
        self.assertEqual(res2["added_count"], 0)
        self.assertEqual(res2["errors"][0]["code"], "LOCAL_NOT_ALLOWED")

    def test_import_limits(self):
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.import_text("\n".join(f"45.{33 + i // 250}.{i % 250}.1:{8000 + i}" for i in range(pp.MAX_IMPORT_LINES + 1)))
        self.assertEqual(ctx.exception.status, 400)
        with self.assertRaises(ProxyPoolError):
            self.pool.import_text("   \n# only comments\n")


# --------------------------------------------------------------------------
# Connectivity tests through real local proxy stubs
# --------------------------------------------------------------------------
class ConnectivityTests(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.db = Path(self.td.name) / "channels.db"
        self.echo = _EchoStub()
        self.env = {pp.ECHO_URL_ENV: f"http://127.0.0.1:{self.echo.port}/ip"}
        self.pool = ProxyPool(self.db, self.td.name, env=self.env)

    def tearDown(self):
        self.echo.close()
        self.td.cleanup()

    def test_http_proxy_ok_with_basic_auth(self):
        proxy = _HttpProxyStub(username="u", password="secret-pw")
        try:
            res = pp.test_proxy({
                "protocol": "http", "host": "127.0.0.1", "port": proxy.port,
                "username": "u", "password": "secret-pw", "allow_local": True,
            }, timeout=5, env=self.env)
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["exit_ip"], "203.0.113.77")
            self.assertEqual(res["country"], "US")
            self.assertEqual(res["region"], "California, San Jose")
            self.assertIsInstance(res["latency_ms"], int)
            self.assertEqual(proxy.connects[0]["method"], "CONNECT")
            self.assertEqual(proxy.connects[0]["target"], f"127.0.0.1:{self.echo.port}")
            self.assertTrue(proxy.connects[0]["auth"].startswith("Basic "))
            self.assertEqual(self.echo.requests, ["/ip"])

            # Wrong password -> 407 surfaced, password never echoed
            bad = pp.test_proxy({
                "protocol": "http", "host": "127.0.0.1", "port": proxy.port,
                "username": "u", "password": "wrong-secret-pw", "allow_local": True,
            }, timeout=5, env=self.env)
            self.assertFalse(bad["ok"])
            self.assertIn("407", bad["error"])
            self.assertNotIn("wrong-secret-pw", bad["error"])
            self.assertGreaterEqual(proxy.auth_failures, 1)
        finally:
            proxy.close()

    def test_socks5_and_socks5h_with_auth(self):
        echo = self.echo
        socks = _Socks5Stub(username="s", password="sp")
        try:
            # socks5h sends the hostname to the proxy (atyp 3)
            res = pp.test_proxy({
                "protocol": "socks5h", "host": "127.0.0.1", "port": socks.port,
                "username": "s", "password": "sp", "allow_local": True,
            }, timeout=5, env={pp.ECHO_URL_ENV: f"http://localhost:{echo.port}/ip"})
            self.assertTrue(res["ok"], res)
            self.assertEqual(socks.requests[-1]["atyp"], 3)
            self.assertEqual(socks.requests[-1]["host"], "localhost")
            # socks5 resolves locally and sends an IPv4 (atyp 1)
            res2 = pp.test_proxy({
                "protocol": "socks5", "host": "127.0.0.1", "port": socks.port,
                "username": "s", "password": "sp", "allow_local": True,
            }, timeout=5, env={pp.ECHO_URL_ENV: f"http://localhost:{echo.port}/ip"})
            self.assertTrue(res2["ok"], res2)
            self.assertEqual(socks.requests[-1]["atyp"], 1)
            self.assertEqual(socks.requests[-1]["host"], "127.0.0.1")
            # Wrong credentials -> auth failure
            bad = pp.test_proxy({
                "protocol": "socks5h", "host": "127.0.0.1", "port": socks.port,
                "username": "s", "password": "bad", "allow_local": True,
            }, timeout=5, env={pp.ECHO_URL_ENV: f"http://localhost:{echo.port}/ip"})
            self.assertFalse(bad["ok"])
            self.assertIn("认证失败", bad["error"])
            self.assertGreaterEqual(socks.auth_failures, 1)
        finally:
            socks.close()

    def test_test_one_persists_health_and_test_batch(self):
        proxy = _HttpProxyStub()
        dead = socket.socket()
        dead.bind(("127.0.0.1", 0))
        dead_port = dead.getsockname()[1]
        dead.close()
        try:
            imported = self.pool.import_text("\n".join([
                f"http://127.0.0.1:{proxy.port}",
                f"http://127.0.0.1:{dead_port}",
            ]), allow_local=True)
            ids = [p["id"] for p in imported["added"]]
            res = self.pool.test_one(ids[0], timeout_ms=4000)
            self.assertTrue(res["ok"])
            self.assertEqual(res["proxy"]["health"], "ok")
            self.assertEqual(res["proxy"]["exit_ip"], "203.0.113.77")
            self.assertEqual(res["proxy"]["country"], "US")
            self.assertIsNotNone(res["proxy"]["last_test_at"])
            self.assertIsInstance(res["proxy"]["latency_ms"], int)
            self.assertEqual(res["proxy"]["last_error"], "")

            batch = self.pool.test_batch(ids=ids, timeout_ms=3000)
            self.assertEqual(batch["tested"], 2)
            self.assertEqual(batch["ok_count"], 1)
            self.assertEqual(batch["failed_count"], 1)
            self.assertEqual(batch["summary"]["ok"], 1)
            self.assertEqual(batch["summary"]["failed"], 1)
            listing = {p["id"]: p for p in self.pool.list()["proxies"]}
            failed = listing[ids[1]]
            self.assertEqual(failed["health"], "failed")
            self.assertEqual(failed["exit_ip"], "")
            self.assertTrue(failed["last_error"])
            self.assertIsNone(failed["latency_ms"])

            # Unknown id -> missing; over-limit -> 400
            res_missing = self.pool.test_batch(ids=["pp_nope"])
            self.assertEqual(res_missing["missing"], ["pp_nope"])
            with self.assertRaises(ProxyPoolError) as ctx:
                self.pool.test_batch(ids=[f"pp_{i}" for i in range(pp.MAX_BATCH + 1)])
            self.assertEqual(ctx.exception.status, 400)
            with self.assertRaises(ProxyPoolError) as ctx2:
                self.pool.test_one("pp_missing")
            self.assertEqual(ctx2.exception.status, 404)
        finally:
            proxy.close()

    def test_timeout_clamp(self):
        self.assertEqual(pp.clamp_timeout(None, env={}), pp.DEFAULT_TIMEOUT)
        self.assertEqual(pp.clamp_timeout(100, env={}), pp.MIN_TIMEOUT)
        self.assertEqual(pp.clamp_timeout(99999, env={}), pp.MAX_TIMEOUT)
        self.assertEqual(pp.clamp_timeout(5000, env={}), 5.0)
        self.assertEqual(pp.clamp_timeout(None, env={pp.TIMEOUT_ENV: "6"}), 6.0)
        with self.assertRaises(ProxyPoolError):
            pp.clamp_timeout("abc", env={})

    def test_echo_url_validation(self):
        with self.assertRaises(pp._ProxyConnectError):
            pp._validate_echo_url("http://169.254.169.254/latest/meta-data/", explicit=True)
        with self.assertRaises(pp._ProxyConnectError):
            pp._validate_echo_url("http://example.com/ip", explicit=False)
        # explicit local override is allowed for operator-configured echo
        pp._validate_echo_url(f"http://127.0.0.1:{self.echo.port}/ip", explicit=True)


# --------------------------------------------------------------------------
# Binding against mock muse2api admin
# --------------------------------------------------------------------------
class BindingTests(unittest.TestCase):
    ADMIN_KEY_ENV = "TEST_PROXY_ADMIN_KEY"
    ADMIN_KEY = "test-placeholder-admin-token"

    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.db = Path(self.td.name) / "channels.db"
        self.echo = _EchoStub()
        self.http_proxy = _HttpProxyStub(username="u", password="secret-pw")
        self.admin = _Muse2ApiAdminStub(require_auth=self.ADMIN_KEY)
        self.env = {
            pp.ECHO_URL_ENV: f"http://127.0.0.1:{self.echo.port}/ip",
            self.ADMIN_KEY_ENV: self.ADMIN_KEY,
        }
        self.pool = ProxyPool(self.db, self.td.name, env=self.env)
        self.channel = _channel(self.admin.base_url)
        imported = self.pool.import_text(f"http://u:secret-pw@127.0.0.1:{self.http_proxy.port} # 主线路",
                                         allow_local=True)
        self.pid = imported["added"][0]["id"]

    def tearDown(self):
        self.admin.close()
        self.http_proxy.close()
        self.echo.close()
        self.td.cleanup()

    def _healthy(self):
        res = self.pool.test_one(self.pid, timeout_ms=4000)
        self.assertTrue(res["ok"], res)
        return res

    def test_bind_requires_healthy_line(self):
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.bind(self.channel, self.pid, "acc-01")
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.category, "PROXY_NOT_HEALTHY")
        self.assertEqual(self.admin.requests, [])

    def test_bind_unbind_delete_flow(self):
        self._healthy()
        res = self.pool.bind(self.channel, self.pid, "acc-01")
        self.assertTrue(res["ok"])
        self.assertEqual(res["proxy"]["bound_account_id"], "acc-01")
        self.assertEqual(res["proxy"]["bound_account_label"], "合成演示账号 01")
        self.assertEqual(res["proxy"]["bound_channel_id"], "P")
        self.assertEqual(res["account"]["id"], "acc-01")
        self.assertTrue(res["upstream"]["proxy"]["has_password"])
        self.assertNotIn("secret-pw", json.dumps(res))
        self.assertEqual(len(self.admin.requests), 1)
        patch = self.admin.requests[0]
        self.assertEqual(patch["path"], "/admin/accounts/acc-01")
        self.assertEqual(patch["auth"], f"Bearer {self.ADMIN_KEY}")
        self.assertEqual(patch["body"], {"proxy": {
            "server": f"http://127.0.0.1:{self.http_proxy.port}",
            "username": "u", "password": "secret-pw",
        }})

        # Same line cannot be bound to another account (fixed one line -> one account)
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.bind(self.channel, self.pid, "acc-02")
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.category, "PROXY_ALREADY_BOUND")
        self.assertIn("固定绑定", ctx.exception.message)
        self.assertEqual(len(self.admin.requests), 1)

        # Deleting a bound line is refused
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.delete(self.pid)
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.category, "PROXY_BOUND")

        # Re-binding the same account is idempotent
        again = self.pool.bind(self.channel, self.pid, "acc-01")
        self.assertTrue(again["ok"])
        self.assertEqual(len(self.admin.requests), 2)

        # Unbind calls PATCH {"proxy": null} and clears the local binding
        un = self.pool.unbind(self.channel, proxy_id=self.pid)
        self.assertTrue(un["ok"])
        self.assertTrue(un["cleared_local"])
        self.assertEqual(un["proxy"]["bound_account_id"], "")
        self.assertEqual(self.admin.requests[-1]["body"], {"proxy": None})
        self.assertIsNone(self.admin.accounts["acc-01"]["proxy"])

        # Now deletion succeeds
        deleted = self.pool.delete(self.pid)
        self.assertTrue(deleted["ok"])
        self.assertEqual(self.pool.list()["summary"]["total"], 0)

    def test_rebind_account_replaces_previous_line(self):
        self._healthy()
        proxy2 = _HttpProxyStub(username="u", password="secret-pw")
        try:
            second = self.pool.import_text(
                f"http://u:secret-pw@127.0.0.1:{proxy2.port} # 备用线路", allow_local=True)
            second_id = second["added"][0]["id"]
            self.assertTrue(self.pool.test_one(second_id, timeout_ms=4000)["ok"])
            self.pool.bind(self.channel, self.pid, "acc-01")
            res = self.pool.bind(self.channel, second_id, "acc-01")
        finally:
            proxy2.close()
        self.assertEqual(res["replaced"], ["主线路"])
        listing = {p["id"]: p for p in self.pool.list()["proxies"]}
        self.assertEqual(listing[self.pid]["bound_account_id"], "")
        self.assertEqual(listing[second_id]["bound_account_id"], "acc-01")
        self.assertEqual(self.pool.list()["summary"]["bound"], 1)

    def test_bind_error_mapping(self):
        self._healthy()
        # Unknown account id is rejected before any upstream PATCH
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.bind(self.channel, self.pid, "acc-404")
        self.assertEqual(ctx.exception.status, 404)
        self.assertEqual(ctx.exception.category, "ACCOUNT_NOT_FOUND")
        self.assertEqual(self.admin.requests, [])

        # Upstream 409 (account busy)
        self.admin.patch_status = 409
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.bind(self.channel, self.pid, "acc-01")
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.category, "ACCOUNT_BUSY")
        self.assertEqual(self.pool.list()["proxies"][0]["bound_account_id"], "")
        # Upstream 401 -> 502 with key redacted
        self.admin.patch_status = 401
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.bind(self.channel, self.pid, "acc-01")
        self.assertEqual(ctx.exception.status, 502)
        self.assertEqual(ctx.exception.category, "UPSTREAM_AUTH_FAILED")
        self.assertNotIn(self.ADMIN_KEY, ctx.exception.message)
        # Upstream 404
        self.admin.patch_status = 404
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.bind(self.channel, self.pid, "acc-01")
        self.assertEqual(ctx.exception.status, 404)
        self.assertEqual(ctx.exception.category, "ACCOUNT_NOT_FOUND")
        self.admin.patch_status = None

        # Missing api key env -> 409 CHANNEL_AUTH_NOT_CONFIGURED
        saved = self.env.pop(self.ADMIN_KEY_ENV)
        try:
            with self.assertRaises(ProxyPoolError) as ctx:
                self.pool.bind(self.channel, self.pid, "acc-01")
            self.assertEqual(ctx.exception.status, 409)
            self.assertEqual(ctx.exception.category, "CHANNEL_AUTH_NOT_CONFIGURED")
        finally:
            self.env[self.ADMIN_KEY_ENV] = saved

        # Wrong key -> upstream 401 -> 502
        self.env[self.ADMIN_KEY_ENV] = "wrong-placeholder-token"
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.bind(self.channel, self.pid, "acc-01")
        self.assertEqual(ctx.exception.status, 502)
        self.assertEqual(ctx.exception.category, "UPSTREAM_AUTH_FAILED")
        self.env[self.ADMIN_KEY_ENV] = self.ADMIN_KEY

        # Unreachable upstream -> 502
        dead = socket.socket()
        dead.bind(("127.0.0.1", 0))
        dead_port = dead.getsockname()[1]
        dead.close()
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.bind(_channel(f"http://127.0.0.1:{dead_port}/v1"), self.pid, "acc-01")
        self.assertEqual(ctx.exception.status, 502)
        self.assertEqual(ctx.exception.category, "UPSTREAM_UNREACHABLE")

    def test_unbind_errors_and_orphan_account_unbind(self):
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.unbind(self.channel, proxy_id=self.pid)
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.category, "NOT_BOUND")

        self._healthy()
        self.pool.bind(self.channel, self.pid, "acc-01")
        # Upstream failure keeps the local binding intact
        self.admin.patch_status = 500
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.unbind(self.channel, proxy_id=self.pid)
        self.assertEqual(ctx.exception.status, 502)
        self.assertEqual(self.pool.list()["proxies"][0]["bound_account_id"], "acc-01")
        self.admin.patch_status = None

        # Unbind by accountId without a local row still clears upstream
        res = self.pool.unbind(self.channel, account_id="acc-02")
        self.assertTrue(res["ok"])
        self.assertFalse(res["cleared_local"])
        self.assertEqual(self.admin.requests[-1]["path"], "/admin/accounts/acc-02")
        self.assertEqual(self.admin.requests[-1]["body"], {"proxy": None})


# --------------------------------------------------------------------------
# End-to-end bridge routes (/api/ext/channels/proxy-pool*)
# --------------------------------------------------------------------------
class BridgeRouteTests(unittest.TestCase):
    ADMIN_KEY_ENV = "TEST_PROXY_BRIDGE_KEY"
    ADMIN_KEY = "test-placeholder-bridge-token"

    def setUp(self):
        import unified_bridge

        self.td = tempfile.TemporaryDirectory()
        self.echo = _EchoStub()
        self.http_proxy = _HttpProxyStub(username="u", password="secret-pw")
        self.admin = _Muse2ApiAdminStub(require_auth=self.ADMIN_KEY)
        self._saved_env = {k: os.environ.get(k) for k in
                           (pp.ECHO_URL_ENV, self.ADMIN_KEY_ENV)}
        os.environ[pp.ECHO_URL_ENV] = f"http://127.0.0.1:{self.echo.port}/ip"
        os.environ[self.ADMIN_KEY_ENV] = self.ADMIN_KEY
        self.console = unified_bridge.UnifiedConsole(data_dir=self.td.name, seed=False)
        self.server = HTTPServer(("127.0.0.1", 0), unified_bridge.make_unified_handler(self.console))
        self.port = self.server.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.admin.close()
        self.http_proxy.close()
        self.echo.close()
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.td.cleanup()

    def _call(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(
            self.base + path, data=data, method=method,
            headers={"Content-Type": "application/json"} if data else {},
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read() or b"{}")

    def test_full_proxy_pool_route_flow(self):
        status, reg = self._call("POST", "/api/ext/channels/register", {
            "id": "P", "name": "mock 代理渠道", "branch": "czg",
            "base_url": self.admin.base_url, "api_key_env": self.ADMIN_KEY_ENV,
        })
        self.assertEqual(status, 201, reg)

        status, imp = self._call("POST", "/api/ext/channels/proxy-pool/import", {
            "text": f"http://u:secret-pw@127.0.0.1:{self.http_proxy.port} # 主线路",
            "allowLocal": True,
        })
        self.assertEqual(status, 200, imp)
        self.assertEqual(imp["added_count"], 1)
        pid = imp["added"][0]["id"]

        status, listing = self._call("GET", "/api/ext/channels/proxy-pool")
        self.assertEqual(status, 200)
        self.assertEqual(listing["summary"]["total"], 1)
        self.assertNotIn("secret-pw", json.dumps(listing))

        status, tested = self._call("POST", "/api/ext/channels/proxy-pool/test", {
            "id": pid, "timeoutMs": 4000,
        })
        self.assertEqual(status, 200, tested)
        self.assertTrue(tested["ok"])
        self.assertEqual(tested["proxy"]["health"], "ok")
        self.assertEqual(tested["proxy"]["exit_ip"], "203.0.113.77")

        status, bound = self._call("POST", "/api/ext/channels/proxy-pool/bind", {
            "channelId": "P", "proxyId": pid, "accountId": "acc-01",
        })
        self.assertEqual(status, 200, bound)
        self.assertEqual(bound["proxy"]["bound_account_id"], "acc-01")
        self.assertNotIn("secret-pw", json.dumps(bound))

        status, conflict = self._call("POST", "/api/ext/channels/proxy-pool/bind", {
            "channelId": "P", "proxyId": pid, "accountId": "acc-02",
        })
        self.assertEqual(status, 409)
        self.assertEqual(conflict["error"]["category"], "PROXY_ALREADY_BOUND")

        status, pool = self._call("GET", "/api/ext/channels/P/account-pool?tasks=0")
        self.assertEqual(status, 200, pool)
        self.assertEqual(pool["status"], "ok")
        acc = [a for a in pool["accounts"] if a["id"] == "acc-01"][0]
        self.assertEqual(acc["proxy_host"], f"http://127.0.0.1:{self.http_proxy.port}")
        self.assertNotIn("must-not-leak", json.dumps(pool))

        status, bad = self._call("POST", "/api/ext/channels/proxy-pool/test", {"id": "pp_nope"})
        self.assertEqual(status, 404)
        self.assertEqual(bad["error"]["category"], "not_found")

        status, unbind = self._call("POST", "/api/ext/channels/proxy-pool/unbind", {
            "channelId": "P", "proxyId": pid,
        })
        self.assertEqual(status, 200, unbind)
        self.assertTrue(unbind["cleared_local"])
        self.assertEqual(self.admin.requests[-1]["body"], {"proxy": None})

        status, deleted = self._call("POST", "/api/ext/channels/proxy-pool/delete", {"id": pid})
        self.assertEqual(status, 200, deleted)
        self.assertEqual(deleted["summary"]["total"], 0)

        status, missing_ch = self._call("POST", "/api/ext/channels/proxy-pool/bind", {
            "channelId": "NOPE", "proxyId": pid, "accountId": "acc-01",
        })
        self.assertEqual(status, 404)


if __name__ == "__main__":
    unittest.main(verbosity=2)
