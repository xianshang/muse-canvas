#!/usr/bin/env python3
"""Unit tests for read-only muse2api account pool proxy & secret stripping."""
import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, os.path.dirname(__file__))
from account_pool import fetch_account_pool, sanitize_account, sanitize_value  # noqa: E402
from channel_scheduler import ChannelScheduler  # noqa: E402
from mock_channel import MockChannel  # noqa: E402


class _AdminStub:
    def __init__(self, status=200, accounts_payload=None, tasks_payload=None, require_auth=None):
        self.status = status
        self.accounts_payload = accounts_payload
        self.tasks_payload = tasks_payload
        self.require_auth = require_auth
        self.requests = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                outer.requests.append({
                    "path": self.path,
                    "auth": self.headers.get("Authorization", ""),
                })
                if outer.require_auth and self.headers.get("Authorization") != f"Bearer {outer.require_auth}":
                    body = json.dumps({"error": "unauthorized"}).encode()
                    self.send_response(401)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if outer.status != 200:
                    body = json.dumps({"error": "fail"}).encode()
                    self.send_response(outer.status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path == "/admin/accounts":
                    payload = outer.accounts_payload
                elif self.path == "/admin/tasks":
                    payload = outer.tasks_payload
                else:
                    payload = {"error": "not found"}
                body = json.dumps(payload or {}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def _channel(base_url, key_env="TEST_MUSE2API_KEY"):
    return {"id": "ch-test", "name": "测试渠道", "base_url": base_url, "api_key_env": key_env}


class AccountPoolSanitizeTests(unittest.TestCase):
    def test_sanitize_strips_cookies_proxy_credentials_and_keys(self):
        now = time.time()
        raw = {
            "id": "acc-1",
            "label": "测试账号",
            "enabled": True,
            "ok": True,
            "status": "idle",
            "note": "ok",
            "expires_at": "2027-01-01T00:00:00Z",
            "weekly_reset": "2026-12-28T00:00:00Z",
            "weekly_used_pct": 30.5,
            "extra_left": 2,
            "video_cooldown_until": None,
            "video_cooldown_reason": "",
            "last_used": now - 60,
            "busy": False,
            "cookies": ["session=abc123", "uid=xyz"],
            "cookie_header": "session=abc123; uid=xyz",
            "proxy": "http://user:supersecret@127.0.0.1:8888",
            "password": "p@ssw0rd",
            "api_key": "dummy-secret-value",
            "token": "tok-secret",
            "authorization": "Bearer tok-secret",
            "storage_state": {"cookies": [{"value": "abc"}]},
            "nested": {"secret": "hide", "safe": "keep"},
        }
        out = sanitize_account(raw, api_key="dummy-secret-value")
        for forbidden in ("cookies", "cookie_header", "password", "api_key", "token", "authorization", "storage_state", "nested"):
            self.assertNotIn(forbidden, out)
        self.assertNotIn("proxy", out)
        self.assertIn("proxy_host", out)
        self.assertEqual(out["proxy_host"], "http://127.0.0.1:8888")
        self.assertNotIn("supersecret", json.dumps(out))
        self.assertNotIn("dummy-secret-value", json.dumps(out))
        self.assertEqual(out["id"], "acc-1")
        self.assertEqual(out["label"], "测试账号")
        self.assertEqual(out["weekly_used_pct"], 30.5)
        self.assertEqual(out["extra_left"], 2)
        self.assertEqual(out["display_status"], "available")

    def test_sanitize_value_strips_cookie_like_strings(self):
        out = sanitize_value({
            "header": "Cookie: sid=abc",
            "note": "session=abc; other=def",
            "safe": "普通说明",
            "tokenish": "Bearer demo-token",
        })
        self.assertNotIn("header", out)
        self.assertNotIn("tokenish", out)
        self.assertEqual(out["note"], "[redacted-cookie]")
        self.assertEqual(out["safe"], "普通说明")

    def test_sanitize_value_redacts_single_credential_assignments(self):
        out = sanitize_value({
            "note": "retry session=abc access_token=tok refresh_token=ref",
            "error": "request failed?session=abc&access_token=tok",
        })
        serialized = json.dumps(out)
        for value in ("abc", "tok-value", "ref-value"):
            self.assertNotIn(value, serialized)
        self.assertIn("session=[redacted]", out["note"])

    def test_display_status_states(self):
        now = time.time()
        self.assertEqual(sanitize_account({"enabled": False, "ok": True})["display_status"], "disabled")
        self.assertEqual(
            sanitize_account({"enabled": True, "ok": True, "video_cooldown_until": now + 600, "video_cooldown_reason": "冷却"})["display_status"],
            "cooldown",
        )
        self.assertEqual(sanitize_account({"enabled": True, "ok": False, "status": "error"})["display_status"], "error")
        self.assertEqual(sanitize_account({"enabled": True, "ok": True, "busy": True})["display_status"], "busy")
        self.assertEqual(sanitize_account({"enabled": True, "ok": True, "status": "idle"})["display_status"], "available")


class AccountPoolFetchTests(unittest.TestCase):
    def test_fetch_against_mock_channel_strips_secrets_and_reads_tasks(self):
        mock = MockChannel("acc-test", {"models": ["muse-video-2.0"]}).start()
        try:
            ch = _channel(mock.base_url, key_env="TEST_MUSE2API_KEY")
            res = fetch_account_pool(ch, env={"TEST_MUSE2API_KEY": "mock-channel-key-value"})
            self.assertTrue(res["ok"])
            self.assertTrue(res["read_only"])
            self.assertTrue(res["reachable"])
            self.assertEqual(res["status"], "ok")
            self.assertEqual(res["admin_root"], f"http://127.0.0.1:{mock.port}")
            self.assertEqual(res["api_key_env"], "TEST_MUSE2API_KEY")
            self.assertEqual(len(res["accounts"]), 3)
            self.assertGreaterEqual(len(res["tasks"]), 2)
            serialized = json.dumps(res, ensure_ascii=False)
            accounts_json = json.dumps(res["accounts"], ensure_ascii=False)
            tasks_json = json.dumps(res["tasks"], ensure_ascii=False)
            for forbidden in (
                "cookies", "cookie_header", "demo-session-value-must-be-stripped",
                "demo-pass", "demo-key-must-be-stripped", "mock-channel-key-value",
                "must-be-stripped",
            ):
                self.assertNotIn(forbidden, accounts_json)
                self.assertNotIn(forbidden, tasks_json)
            for secret_value in (
                "demo-session-value-must-be-stripped", "demo-pass",
                "demo-key-must-be-stripped", "mock-channel-key-value",
                "must-be-stripped",
            ):
                self.assertNotIn(secret_value, serialized)
            statuses = [a["display_status"] for a in res["accounts"]]
            self.assertIn("available", statuses)
            self.assertIn("cooldown", statuses)
            self.assertIn("error", statuses)
            # tasks include safe account attribution
            task_accounts = [t.get("account_id") for t in res["tasks"]]
            self.assertIn("acc-test-acc-02", task_accounts)
        finally:
            mock.stop()

    def test_unreachable_handled_gracefully(self):
        # Bind and close a socket to get a free port with no listener
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        ch = _channel(f"http://127.0.0.1:{port}/v1")
        res = fetch_account_pool(ch, timeout=0.5, env={"TEST_MUSE2API_KEY": "dummy-key-x"})
        self.assertTrue(res["ok"])
        self.assertFalse(res["reachable"])
        self.assertEqual(res["status"], "unreachable")
        self.assertIn("error", res)
        self.assertEqual(res["accounts"], [])

    def test_unconfigured_env_does_not_send_request(self):
        stub = _AdminStub(accounts_payload={"accounts": []})
        try:
            ch = _channel(f"http://127.0.0.1:{stub.port}/v1")
            res = fetch_account_pool(ch, env={})
            self.assertEqual(res["status"], "unconfigured")
            self.assertFalse(res["reachable"])
            self.assertEqual(stub.requests, [])
            self.assertNotIn("Bearer", json.dumps(res))
        finally:
            stub.close()

    def test_auth_failed_401(self):
        stub = _AdminStub(require_auth="correct-key", accounts_payload={"accounts": []})
        try:
            ch = _channel(f"http://127.0.0.1:{stub.port}/v1")
            res = fetch_account_pool(ch, env={"TEST_MUSE2API_KEY": "wrong-key"})
            self.assertEqual(res["status"], "auth_failed")
            self.assertEqual(res["http_status"], 401)
            self.assertFalse(res["reachable"])
            self.assertNotIn("wrong-key", json.dumps(res))
        finally:
            stub.close()

    def test_unsupported_404(self):
        stub = _AdminStub(status=404)
        try:
            ch = _channel(f"http://127.0.0.1:{stub.port}/v1")
            res = fetch_account_pool(ch, env={"TEST_MUSE2API_KEY": "any-key"})
            self.assertEqual(res["status"], "unsupported")
            self.assertEqual(res["http_status"], 404)
        finally:
            stub.close()

    def test_tasks_endpoint_failure_is_tolerated(self):
        stub = _AdminStub(
            accounts_payload={"accounts": [{"id": "a1", "label": "A", "ok": True, "enabled": True}], "stats": {"total": 1}},
            tasks_payload={"error": "boom"},
        )
        try:
            ch = _channel(f"http://127.0.0.1:{stub.port}/v1")
            res = fetch_account_pool(ch, env={"TEST_MUSE2API_KEY": "any-key"})
            self.assertEqual(res["status"], "ok")
            self.assertEqual(res["tasks_status"], "ok")
            self.assertIsNone(res["warning"])
            self.assertEqual(len(res["accounts"]), 1)
            # Auth header sent exactly once per endpoint, never echoed
            self.assertTrue(all(r["auth"] == "Bearer any-key" for r in stub.requests))
            self.assertNotIn("any-key", json.dumps(res))
        finally:
            stub.close()

    def test_rejects_unsafe_legacy_channel_values_without_echoing(self):
        secret_url = "http://url-user:url-password@127.0.0.1:1/v1?api_key=url-secret#frag"
        res = fetch_account_pool(
            {"id": "legacy", "name": "legacy", "base_url": secret_url,
             "api_key_env": "plaintext-key-value"}, env={})
        serialized = json.dumps(res)
        self.assertEqual(res["status"], "unconfigured")
        for value in ("url-user", "url-password", "url-secret"):
            self.assertNotIn(value, serialized)

    def test_tasks_failure_has_separate_status_and_warning(self):
        stub = _AdminStub(
            accounts_payload={"accounts": [{"id": "a1", "ok": True}]},
            tasks_payload={"error": "still a valid response"},
        )
        try:
            # Force only the tasks endpoint to fail after accounts succeeds.
            original = stub.server.RequestHandlerClass.do_GET
            def fail_tasks(handler):
                if handler.path == "/admin/tasks":
                    handler.send_response(503)
                    handler.end_headers()
                    return
                original(handler)
            stub.server.RequestHandlerClass.do_GET = fail_tasks
            res = fetch_account_pool(
                _channel(f"http://127.0.0.1:{stub.port}/v1"),
                env={"TEST_MUSE2API_KEY": "any-key"})
            self.assertEqual(res["status"], "ok")
            self.assertEqual(res["tasks_status"], "http_503")
            self.assertTrue(res["warning"])
            self.assertEqual(res["tasks"], [])
        finally:
            stub.close()


class ChannelRegistrationSecurityTests(unittest.TestCase):
    def test_registration_rejects_url_credentials_and_plaintext_env(self):
        with tempfile.TemporaryDirectory() as td:
            sched = ChannelScheduler(Path(td) / "channels.db")
            for url in (
                "http://user:pass@example.com/v1",
                "http://example.com/v1?q=x",
                "http://example.com/v1#frag",
            ):
                with self.assertRaises(ValueError):
                    sched.add_channel("bad", "bad", "other", url, "GOOD_ENV")
            with self.assertRaises(ValueError):
                sched.add_channel("bad-key", "bad", "other", "http://example.com/v1", "plaintext-key-value")

    def test_legacy_values_are_not_echoed(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "channels.db"
            sched = ChannelScheduler(path)
            sched.db.execute(
                "UPDATE channels SET base_url=?, api_key_env=? WHERE id=?",
                ("http://user:pass@example.com/v1?q=secret#frag", "plaintext-key-value", "missing"),
            )
            sched.db.execute(
                "INSERT INTO channels(id,name,branch,base_url,api_key_env,created) VALUES(?,?,?,?,?,?)",
                ("legacy", "legacy", "other", "http://user:pass@example.com/v1?q=secret#frag", "plaintext-key-value", 0),
            )
            sched.db.commit()
            view = sched.get_channel("legacy")
            self.assertEqual(view["base_url"], "")
            self.assertEqual(view["api_key_env"], "")
            self.assertNotIn("pass", str(view))
            self.assertNotIn("secret", str(view))


if __name__ == "__main__":
    unittest.main(verbosity=2)
