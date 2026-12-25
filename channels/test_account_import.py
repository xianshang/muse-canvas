#!/usr/bin/env python3
"""Unit tests for the batch account import passthrough (muse2api POST /admin/accounts).

Everything is local and synthetic: a mock muse2api admin server and the
in-process MockChannel. Cookie strings used here are fake placeholders and are
checked to never appear in responses, errors, logs, or any file on disk.
"""
import contextlib
import io
import json
import logging
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, os.path.dirname(__file__))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from account_pool import (  # noqa: E402
    AccountImportError,
    import_accounts,
)
from proxy_pool import ProxyPool, ProxyPoolError  # noqa: E402
from mock_channel import MockChannel  # noqa: E402

FAKE_COOKIE_1 = "sid=fake-cookie-value-one-0001; token=fake-cookie-value-two-0002"
FAKE_COOKIE_2 = "sid=fake-cookie-value-three-0003; token=fake-cookie-value-four-0004"


class _ImportAdminStub:
    """Mock muse2api admin API exposing POST /admin/accounts only."""

    def __init__(self, require_auth="test-placeholder-admin-token"):
        self.require_auth = require_auth
        self.requests = []
        self.status = 200
        self.response = None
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

            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0))
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    body = json.loads(raw or b"{}")
                except ValueError:
                    body = {}
                outer.requests.append({
                    "path": self.path,
                    "method": "POST",
                    "auth": self.headers.get("Authorization", ""),
                    "content_type": self.headers.get("Content-Type", ""),
                    "body": body,
                })
                if outer.require_auth and \
                        self.headers.get("Authorization") != f"Bearer {outer.require_auth}":
                    return self._json(401, {"error": {"message": "unauthorized"}})
                if self.path != "/admin/accounts":
                    return self._json(404, {"error": {"message": "not found"}})
                if outer.response is not None:
                    return self._json(outer.status, outer.response)
                batch = str(body.get("batch") or "")
                lines = [ln.strip() for ln in batch.splitlines()
                         if ln.strip() and not ln.strip().startswith("#")]
                labels = []
                accounts = []
                for idx, line in enumerate(lines, start=1):
                    label = line.split("|", 1)[0].strip() if "|" in line else ""
                    labels.append(label or f"账号 {idx}")
                    accounts.append({
                        "id": f"imp-{idx}", "label": label or f"账号 {idx}",
                        "cookies": ["upstream-cookie-must-be-stripped"],
                    })
                return self._json(200, {
                    "ok": True, "added": len(accounts), "labels": labels,
                    "accounts": accounts, "essential_missing": [],
                    "warning": "",
                })

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}/v1"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def _channel(base_url, key_env="TEST_IMPORT_ADMIN_KEY"):
    return {"id": "M", "name": "mock muse2api", "base_url": base_url,
            "api_key_env": key_env}


class ImportAccountsUnitTests(unittest.TestCase):
    KEY_ENV = "TEST_IMPORT_ADMIN_KEY"
    KEY = "test-placeholder-import-token"

    def setUp(self):
        self.admin = _ImportAdminStub(require_auth=self.KEY)
        self.env = {self.KEY_ENV: self.KEY}
        self.batch = (
            "# 注释行，不会导入\n"
            f"合成账号甲 | {FAKE_COOKIE_1}\n"
            f"合成账号乙 | {FAKE_COOKIE_2}\n"
        )

    def tearDown(self):
        self.admin.close()

    def test_payload_passthrough_and_summary(self):
        proxy = {"id": "pp_1", "name": "演示线路", "server": "http://127.0.0.1:18080",
                 "username": "demo-user", "password": "demo-pass"}
        res = import_accounts(_channel(self.admin.base_url), self.batch,
                              proxy=proxy, env=self.env)
        self.assertTrue(res["ok"])
        self.assertEqual(res["added"], 2)
        self.assertEqual(res["labels"], ["合成账号甲", "合成账号乙"])
        self.assertEqual(res["submitted_lines"], 2)
        self.assertEqual(res["comment_lines"], 1)
        self.assertEqual(res["essential_missing"], [])
        self.assertEqual(res["warning"], "")
        self.assertEqual(res["proxy"]["server"], "http://127.0.0.1:18080")
        self.assertTrue(res["proxy"]["has_password"])
        self.assertNotIn("password", res["proxy"])
        req = self.admin.requests[-1]
        self.assertEqual(req["path"], "/admin/accounts")
        self.assertEqual(req["auth"], f"Bearer {self.KEY}")
        self.assertEqual(req["content_type"], "application/json")
        self.assertEqual(req["body"]["batch"], self.batch)
        self.assertEqual(req["body"]["proxy"], {
            "server": "http://127.0.0.1:18080", "username": "demo-user",
            "password": "demo-pass",
        })
        dumped = json.dumps(res, ensure_ascii=False)
        for cookie in (FAKE_COOKIE_1, FAKE_COOKIE_2, "fake-cookie-value", "demo-pass"):
            self.assertNotIn(cookie, dumped)
        self.assertNotIn("upstream-cookie-must-be-stripped", dumped)

    def test_without_proxy_omits_proxy_field(self):
        import_accounts(_channel(self.admin.base_url), self.batch, env=self.env)
        self.assertNotIn("proxy", self.admin.requests[-1]["body"])

    def test_essential_missing_and_warning_summary(self):
        self.admin.response = {
            "ok": True, "added": 1, "labels": ["合成账号甲"],
            "essential_missing": ["refresh_token 缺失（合成）"],
            "warning": f"第 2 行无效：{FAKE_COOKIE_2}",
        }
        res = import_accounts(_channel(self.admin.base_url), self.batch, env=self.env)
        self.assertEqual(res["added"], 1)
        self.assertEqual(res["essential_missing"], ["refresh_token 缺失（合成）"])
        self.assertIn("[redacted]", res["warning"])
        self.assertNotIn("fake-cookie-value", json.dumps(res, ensure_ascii=False))

    def test_upstream_error_detail_is_scrubbed(self):
        self.admin.status = 400
        self.admin.response = {"error": {"message": f"bad line: {FAKE_COOKIE_1}"}}
        with self.assertRaises(AccountImportError) as ctx:
            import_accounts(_channel(self.admin.base_url), self.batch, env=self.env)
        exc = ctx.exception
        self.assertEqual(exc.status, 400)
        self.assertEqual(exc.category, "UPSTREAM_REJECTED")
        self.assertNotIn("fake-cookie-value", exc.message)
        self.assertIn("[redacted]", exc.message)

    def test_upstream_status_mapping(self):
        cases = [
            (401, 502, "UPSTREAM_AUTH_FAILED"),
            (403, 502, "UPSTREAM_AUTH_FAILED"),
            (409, 409, "UPSTREAM_CONFLICT"),
            (429, 429, "UPSTREAM_RATE_LIMITED"),
            (500, 502, "UPSTREAM_ERROR"),
        ]
        for code, exp_status, exp_cat in cases:
            self.admin.status = code
            self.admin.response = {"error": {"message": "合成错误"}}
            with self.assertRaises(AccountImportError) as ctx:
                import_accounts(_channel(self.admin.base_url), self.batch, env=self.env)
            self.assertEqual(ctx.exception.status, exp_status, code)
            self.assertEqual(ctx.exception.category, exp_cat, code)

    def test_upstream_ok_false_is_error(self):
        self.admin.response = {"ok": False, "warning": "无法解析 cookie"}
        with self.assertRaises(AccountImportError) as ctx:
            import_accounts(_channel(self.admin.base_url), self.batch, env=self.env)
        self.assertEqual(ctx.exception.status, 502)
        self.assertEqual(ctx.exception.category, "UPSTREAM_ERROR")

    def test_unreachable_upstream(self):
        self.admin.close()
        with self.assertRaises(AccountImportError) as ctx:
            import_accounts(_channel(self.admin.base_url), self.batch, env=self.env)
        self.assertEqual(ctx.exception.status, 502)
        self.assertEqual(ctx.exception.category, "UPSTREAM_UNREACHABLE")
        self.assertNotIn("fake-cookie-value", ctx.exception.message)

    def test_validation_errors(self):
        ch = _channel(self.admin.base_url)
        for bad in ("", "   \n  ", "# only comments\n# more"):
            with self.assertRaises(AccountImportError) as ctx:
                import_accounts(ch, bad, env=self.env)
            self.assertEqual(ctx.exception.status, 400)
            self.assertEqual(ctx.exception.category, "validation")
        with self.assertRaises(AccountImportError) as ctx:
            import_accounts(ch, "a | b\x00c", env=self.env)
        self.assertEqual(ctx.exception.status, 400)
        with self.assertRaises(AccountImportError) as ctx:
            import_accounts(ch, "x" * (300 * 1024), env=self.env)
        self.assertEqual(ctx.exception.status, 413)
        too_many = "\n".join(f"账号{i} | sid=v{i}" for i in range(501))
        with self.assertRaises(AccountImportError) as ctx:
            import_accounts(ch, too_many, env=self.env)
        self.assertEqual(ctx.exception.status, 400)
        self.assertEqual(self.admin.requests, [])

    def test_channel_not_configured(self):
        ch = _channel(self.admin.base_url)
        with self.assertRaises(AccountImportError) as ctx:
            import_accounts(ch, self.batch, env={})
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.category, "CHANNEL_AUTH_NOT_CONFIGURED")
        with self.assertRaises(AccountImportError) as ctx:
            import_accounts(_channel(self.admin.base_url, key_env="not a valid env name!"),
                            self.batch, env=self.env)
        self.assertEqual(ctx.exception.category, "CHANNEL_AUTH_NOT_CONFIGURED")
        with self.assertRaises(AccountImportError) as ctx:
            import_accounts(_channel("ftp://127.0.0.1/v1"), self.batch, env=self.env)
        self.assertEqual(ctx.exception.category, "CHANNEL_AUTH_NOT_CONFIGURED")
        self.assertEqual(self.admin.requests, [])

    def test_labels_fallback_to_input_when_upstream_omits(self):
        self.admin.response = {"ok": True, "added": 2}
        res = import_accounts(_channel(self.admin.base_url), self.batch, env=self.env)
        self.assertEqual(res["labels"], ["合成账号甲", "合成账号乙"])
        self.assertNotIn("fake-cookie-value", json.dumps(res, ensure_ascii=False))

    def test_no_storage_and_no_logs(self):
        with tempfile.TemporaryDirectory() as td:
            cwd = os.getcwd()
            os.chdir(td)
            try:
                stream = io.StringIO()
                handler = logging.StreamHandler(stream)
                root = logging.getLogger()
                root.addHandler(handler)
                try:
                    with contextlib.redirect_stdout(stream), \
                            contextlib.redirect_stderr(stream):
                        import_accounts(_channel(self.admin.base_url), self.batch,
                                        env=self.env)
                finally:
                    root.removeHandler(handler)
                self.assertNotIn("fake-cookie-value", stream.getvalue())
                for dirpath, _dirs, files in os.walk(td):
                    for name in files:
                        data = Path(dirpath, name).read_bytes()
                        self.assertNotIn(b"fake-cookie-value", data, name)
            finally:
                os.chdir(cwd)


class ResolveImportProxyTests(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.td.name, "channels.db")
        self.pool = ProxyPool(self.db, vault_dir=self.td.name)
        res = self.pool.import_text(
            "http://demo-user:demo-pass@127.0.0.1:18080 # 演示线路", allow_local=True)
        self.pid = res["added"][0]["id"]

    def tearDown(self):
        self.td.cleanup()

    def _mark_ok(self, pid):
        conn = self.pool._conn()
        try:
            conn.execute("UPDATE proxy_pool SET health='ok', exit_ip='203.0.113.9' WHERE id=?", (pid,))
            conn.commit()
        finally:
            conn.close()

    def test_unknown_id(self):
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.resolve_import_proxy(proxy_id="pp_missing")
        self.assertEqual(ctx.exception.status, 404)

    def test_untested_line_rejected(self):
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.resolve_import_proxy(proxy_id=self.pid)
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.category, "PROXY_NOT_HEALTHY")

    def test_ok_line_returns_credentials_without_leaking_into_public_list(self):
        self._mark_ok(self.pid)
        creds = self.pool.resolve_import_proxy(proxy_id=self.pid)
        self.assertEqual(creds["server"], "http://127.0.0.1:18080")
        self.assertEqual(creds["username"], "demo-user")
        self.assertEqual(creds["password"], "demo-pass")
        self.assertNotIn("demo-pass", json.dumps(self.pool.list(), ensure_ascii=False))

    def test_bound_line_rejected(self):
        self._mark_ok(self.pid)
        conn = self.pool._conn()
        try:
            conn.execute(
                "UPDATE proxy_pool SET bound_account_id='acc-01', bound_account_label='合成账号 01', bound_channel_id='M' WHERE id=?",
                (self.pid,))
            conn.commit()
        finally:
            conn.close()
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.resolve_import_proxy(proxy_id=self.pid)
        self.assertEqual(ctx.exception.category, "PROXY_ALREADY_BOUND")

    def test_new_pasted_line_is_added_then_hinted(self):
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.resolve_import_proxy(
                proxy_text="socks5://127.0.0.1:18090 # 新线路", allow_local=True)
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.category, "PROXY_NOT_HEALTHY")
        self.assertIn("入库", ctx.exception.message)
        names = [p["name"] for p in self.pool.list()["proxies"]]
        self.assertIn("新线路", names)

    def test_new_pasted_line_ssrf_rejected(self):
        with self.assertRaises(ProxyPoolError) as ctx:
            self.pool.resolve_import_proxy(proxy_text="http://169.254.169.254:80")
        self.assertEqual(ctx.exception.status, 400)

    def test_existing_pasted_line_ok(self):
        self._mark_ok(self.pid)
        creds = self.pool.resolve_import_proxy(
            proxy_text="http://demo-user:demo-pass@127.0.0.1:18080")
        self.assertEqual(creds["id"], self.pid)

    def test_empty_returns_none(self):
        self.assertIsNone(self.pool.resolve_import_proxy())


class BridgeImportRouteTests(unittest.TestCase):
    ADMIN_KEY_ENV = "TEST_IMPORT_BRIDGE_KEY"
    ADMIN_KEY = "test-placeholder-bridge-import-token"

    def setUp(self):
        import unified_bridge
        self.td = tempfile.TemporaryDirectory()
        self._saved = os.environ.get(self.ADMIN_KEY_ENV)
        os.environ[self.ADMIN_KEY_ENV] = self.ADMIN_KEY
        self.mock = MockChannel("M", {"models": ["muse-video-2.0"]}).start()
        self.console = unified_bridge.UnifiedConsole(data_dir=self.td.name, seed=False)
        self.server = HTTPServer(("127.0.0.1", 0),
                                 unified_bridge.make_unified_handler(self.console))
        self.port = self.server.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        status, _ = self._call("POST", "/api/ext/channels/register", {
            "id": "M", "name": "mock muse2api 导入测试", "branch": "muse2api",
            "base_url": self.mock.base_url, "api_key_env": self.ADMIN_KEY_ENV,
            "capabilities": {"models": ["muse-video-2.0"]},
        })
        self.assertEqual(status, 201)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.mock.stop()
        if self._saved is None:
            os.environ.pop(self.ADMIN_KEY_ENV, None)
        else:
            os.environ[self.ADMIN_KEY_ENV] = self._saved
        self.td.cleanup()

    def _call(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(
            self.base + path, data=data, method=method,
            headers={"Content-Type": "application/json"} if data else {},
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read() or b"{}")

    def test_import_route_end_to_end(self):
        batch = (
            "# 合成导入\n"
            f"合成导入甲 | {FAKE_COOKIE_1}\n"
            f"合成导入乙 | {FAKE_COOKIE_2}\n"
            f"缺 cookie 行 | not-a-cookie\n"
        )
        captured = io.StringIO()
        with contextlib.redirect_stdout(captured), contextlib.redirect_stderr(captured):
            status, res = self._call("POST", "/api/ext/channels/M/account-import",
                                     {"batch": batch})
        self.assertEqual(status, 200, res)
        self.assertTrue(res["ok"])
        self.assertEqual(res["added"], 2)
        self.assertEqual(res["labels"], ["合成导入甲", "合成导入乙"])
        self.assertEqual(len(res["essential_missing"]), 1)
        self.assertEqual(res["upstream_http_status"], 200)
        dumped = json.dumps(res, ensure_ascii=False)
        self.assertNotIn("fake-cookie-value", dumped)
        self.assertNotIn("must-be-stripped", dumped)
        # Mock received the verbatim batch with bearer auth from the env var
        call = self.mock.import_calls[-1]
        self.assertEqual(call["body"]["batch"], batch)
        self.assertEqual(call["auth"], f"Bearer {self.ADMIN_KEY}")
        self.assertNotIn("proxy", call["body"])
        # Cookie never logged and never persisted
        self.assertNotIn("fake-cookie-value", captured.getvalue())
        for dirpath, _dirs, files in os.walk(self.td.name):
            for name in files:
                data = Path(dirpath, name).read_bytes()
                self.assertNotIn(b"fake-cookie-value", data, name)
        # Account pool reflects imported accounts (sanitized)
        status, pool = self._call("GET", "/api/ext/channels/M/account-pool?tasks=0")
        self.assertEqual(status, 200)
        ids = [a["id"] for a in pool["accounts"]]
        self.assertIn("M-imp-01", ids)
        self.assertIn("M-imp-02", ids)
        self.assertNotIn("must-be-stripped", json.dumps(pool, ensure_ascii=False))

    def test_import_route_with_proxy_id(self):
        st, imp = self._call("POST", "/api/ext/channels/proxy-pool/import", {
            "text": "http://demo-user:demo-pass@127.0.0.1:18080 # 导入线路",
            "allowLocal": True,
        })
        self.assertEqual(st, 200, imp)
        pid = imp["added"][0]["id"]
        # Untested line is rejected before touching upstream
        status, err = self._call("POST", "/api/ext/channels/M/account-import",
                                 {"batch": f"甲 | {FAKE_COOKIE_1}", "proxyId": pid})
        self.assertEqual(status, 409)
        self.assertEqual(err["error"]["category"], "PROXY_NOT_HEALTHY")
        self.assertEqual(self.mock.import_calls, [])
        # Mark healthy, retry: proxy credentials are forwarded, never echoed
        conn = self.console.proxy_pool._conn()
        try:
            conn.execute("UPDATE proxy_pool SET health='ok' WHERE id=?", (pid,))
            conn.commit()
        finally:
            conn.close()
        status, res = self._call("POST", "/api/ext/channels/M/account-import",
                                 {"batch": f"甲 | {FAKE_COOKIE_1}", "proxyId": pid})
        self.assertEqual(status, 200, res)
        self.assertEqual(res["added"], 1)
        self.assertEqual(res["proxy"]["server"], "http://127.0.0.1:18080")
        self.assertTrue(res["proxy"]["has_password"])
        self.assertNotIn("demo-pass", json.dumps(res, ensure_ascii=False))
        body = self.mock.import_calls[-1]["body"]
        self.assertEqual(body["proxy"], {
            "server": "http://127.0.0.1:18080", "username": "demo-user",
            "password": "demo-pass",
        })

    def test_import_route_validation_and_errors(self):
        status, err = self._call("POST", "/api/ext/channels/M/account-import",
                                 {"batch": "   "})
        self.assertEqual(status, 400)
        self.assertEqual(err["error"]["category"], "validation")
        status, err = self._call("POST", "/api/ext/channels/M/account-import",
                                 {"batch": f"甲 | {FAKE_COOKIE_1}", "cookie": "x=1"})
        self.assertEqual(status, 400)
        self.assertEqual(err["error"]["category"], "secret_not_allowed")
        status, err = self._call("POST", "/api/ext/channels/NOPE/account-import",
                                 {"batch": f"甲 | {FAKE_COOKIE_1}"})
        self.assertEqual(status, 404)
        # Upstream 503 (mock.down) maps to a clear upstream error
        self.mock.down = True
        status, err = self._call("POST", "/api/ext/channels/M/account-import",
                                 {"batch": f"甲 | {FAKE_COOKIE_1}"})
        self.assertEqual(status, 502)
        self.assertEqual(err["error"]["category"], "UPSTREAM_ERROR")
        self.assertNotIn("fake-cookie-value", json.dumps(err, ensure_ascii=False))


if __name__ == "__main__":
    unittest.main(verbosity=2)
