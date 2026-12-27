#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""管理页密钥注入防护单测（不依赖真实账号库 / 不访问网络 / 不打印真实密钥）。
运行（在 gateway-engine 目录下）：
    python3 -m unittest discover -s tests -v
覆盖：
  1. Sec-Fetch-Site: same-origin / none（地址栏直接打开）→ 注入 window.__MUSE2API_LOCAL_KEY__
  2. Sec-Fetch-Site: cross-site / same-site（别的网站 fetch / 嵌入）→ 不注入，但仍返回管理页
  3. 没有 Sec-Fetch-Site 的旧浏览器：Origin/Referer 指向本机同 Host 才注入，外站不注入
"""
import os
import sys
import tempfile
import unittest

_here = os.path.dirname(os.path.abspath(__file__))
_root = os.path.dirname(_here)
if _root not in sys.path:
    sys.path.insert(0, _root)

# 必须在 import app 之前指向临时目录，避免碰到真实 /workspace/.private/gateway-data
_TMP_HOME = tempfile.mkdtemp(prefix="muse2api-admin-inject-test-")
os.environ["MUSE2API_HOME"] = _TMP_HOME
os.environ["MUSE2API_PROFILE_ROOT"] = os.path.join(_TMP_HOME, "profiles")
os.environ.setdefault("MUSE2API_KEY", "test-key-for-unit-tests")

from starlette.requests import Request  # noqa: E402

import app as app_mod  # noqa: E402

TEST_KEY = os.environ["MUSE2API_KEY"]
INJECT_MARKER = "<script>window.__MUSE2API_LOCAL_KEY__="


def make_request(headers: dict[str, str]) -> Request:
    raw = [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in headers.items()]
    scope = {
        "type": "http",
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": "/admin",
        "raw_path": b"/admin",
        "query_string": b"",
        "root_path": "",
        "headers": raw,
        "client": ("127.0.0.1", 50000),
        "server": ("127.0.0.1", 18610),
    }
    return Request(scope)


class AdminKeyInjectionTest(unittest.TestCase):
    def test_same_origin_injects_key(self):
        html = app_mod._admin_html(make_request({"host": "127.0.0.1:18610", "sec-fetch-site": "same-origin"}))
        self.assertIn(INJECT_MARKER, html)
        self.assertIn(TEST_KEY, html)

    def test_none_injects_key(self):
        # 浏览器地址栏直接打开 / 书签：Sec-Fetch-Site: none
        html = app_mod._admin_html(make_request({"host": "127.0.0.1:18610", "sec-fetch-site": "none"}))
        self.assertIn(INJECT_MARKER, html)
        self.assertIn(TEST_KEY, html)

    def test_cross_site_does_not_inject(self):
        html = app_mod._admin_html(make_request({"host": "127.0.0.1:18610", "sec-fetch-site": "cross-site"}))
        self.assertNotIn(INJECT_MARKER, html)
        self.assertNotIn(TEST_KEY, html)
        # 页面本身照常返回，手动粘贴 / ?key= 登录仍可用
        self.assertIn("<!doctype html", html.lower())

    def test_same_site_does_not_inject(self):
        html = app_mod._admin_html(make_request({"host": "127.0.0.1:18610", "sec-fetch-site": "same-site"}))
        self.assertNotIn(INJECT_MARKER, html)
        self.assertNotIn(TEST_KEY, html)

    def test_legacy_browser_local_origin_fallback_injects(self):
        html = app_mod._admin_html(
            make_request(
                {
                    "host": "127.0.0.1:18610",
                    "origin": "http://127.0.0.1:18610",
                }
            )
        )
        self.assertIn(INJECT_MARKER, html)
        self.assertIn(TEST_KEY, html)

    def test_legacy_browser_local_referer_fallback_injects(self):
        html = app_mod._admin_html(
            make_request(
                {
                    "host": "127.0.0.1:18610",
                    "referer": "http://127.0.0.1:18610/admin",
                }
            )
        )
        self.assertIn(INJECT_MARKER, html)
        self.assertIn(TEST_KEY, html)

    def test_legacy_browser_external_origin_does_not_inject(self):
        for headers in (
            {"host": "127.0.0.1:18610", "origin": "https://evil.example"},
            {"host": "127.0.0.1:18610", "referer": "https://evil.example/page"},
            {"host": "127.0.0.1:18610"},
        ):
            with self.subTest(headers=headers):
                html = app_mod._admin_html(make_request(headers))
                self.assertNotIn(INJECT_MARKER, html)
                self.assertNotIn(TEST_KEY, html)

    def test_routes_return_no_store_and_vary(self):
        resp = app_mod.admin_page(make_request({"host": "127.0.0.1:18610", "sec-fetch-site": "cross-site"}))
        self.assertEqual(resp.headers.get("cache-control"), "no-store")
        self.assertIn("Sec-Fetch-Site", resp.headers.get("vary", ""))
        body = bytes(resp.body).decode("utf-8")
        self.assertNotIn(INJECT_MARKER, body)


if __name__ == "__main__":
    unittest.main()
