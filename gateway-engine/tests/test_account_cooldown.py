#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""账号额度冷却单测（不依赖真实浏览器 / 不访问网络 / 不碰真实账号库）。

运行（在 gateway-engine 目录下）：
    python3 -m unittest discover -s tests -v

覆盖：
  1. weekly_reset 文案解析（跨年、今天已过零点、过期快照、中文、时区、周几、回退下周一）
  2. store 层：冷却落盘、选号排除、到期自动恢复、不缩短已有冷却、手动解除、统计
  3. app 层：额度快照触发冷却 / 额度恢复自动解除 / 额外代币仍可用时不冷却
  4. 生成重试循环（假 engine）：额度耗尽 → 冷却该号 + 换到下一个号成功
  5. 指定冷却中的账号被拒绝；全池冷却时立即报错而不是空等
"""
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from unittest import mock

_here = os.path.dirname(os.path.abspath(__file__))
_root = os.path.dirname(_here)
if _root not in sys.path:
    sys.path.insert(0, _root)

# 必须在 import app 之前指向临时目录，避免碰到真实 /workspace/.private/gateway-data
_TMP_HOME = tempfile.mkdtemp(prefix="muse2api-cooldown-test-")
os.environ["MUSE2API_HOME"] = _TMP_HOME
os.environ["MUSE2API_PROFILE_ROOT"] = os.path.join(_TMP_HOME, "profiles")
os.environ.setdefault("MUSE2API_KEY", "test-key-for-unit-tests")

import cooldown  # noqa: E402
import engine as engine_mod  # noqa: E402
import store as store_mod  # noqa: E402
from store import Store, cooldown_state  # noqa: E402

import app as app_mod  # noqa: E402


def ts(text: str) -> float:
    """'2026-12-27 01:44:00' (UTC) -> unix 秒"""
    return datetime.strptime(text, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc).timestamp()


def utc_text(t: float) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(int(t)))


class _Cfg:
    def __init__(self, base: str):
        self.base_dir = base
        self.accounts_file = os.path.join(base, "accounts.json")
        self.tasks_file = os.path.join(base, "tasks.json")


def make_store(accounts: list[dict]) -> tuple[Store, _Cfg]:
    d = tempfile.mkdtemp(prefix="cooldown-store-")
    cfg = _Cfg(d)
    st = Store(cfg)
    for i, acc in enumerate(accounts):
        added = st.add_account({"hatch_sess": f"s{i}"}, acc.get("label", f"acc-{i}"))
        if acc.get("ok") is not None:
            st.update_account(added["id"], ok=acc["ok"])
    return st, cfg


class WeeklyResetParsingTest(unittest.TestCase):
    NOW = ts("2026-12-27 01:44:00")  # 周日

    def test_english_month_cross_year(self):
        # Dec 27 2026 的 "Jan 2" 指 2027-01-02 00:00 UTC
        got = cooldown.parse_weekly_reset("Jan 2", self.NOW, "UTC")
        self.assertEqual(got, ts("2027-01-02 00:00:00"))

    def test_same_year(self):
        got = cooldown.parse_weekly_reset("Dec 30", self.NOW, "UTC")
        self.assertEqual(got, ts("2026-12-30 00:00:00"))

    def test_full_month_name_and_time(self):
        got = cooldown.parse_weekly_reset("January 2 at 14:30", self.NOW, "UTC")
        self.assertEqual(got, ts("2027-01-02 14:30:00"))

    def test_reset_day_is_today_and_midnight_passed(self):
        # 重置日就是今天、00:00 已过：冷却到当天 23:59:59（不超过 24 小时）
        now = ts("2027-01-02 10:00:00")
        got = cooldown.parse_weekly_reset("Jan 2", now, "UTC")
        self.assertEqual(got, ts("2027-01-02 23:59:59"))

    def test_stale_snapshot_rejected(self):
        # 1 月 5 日还看到 "Jan 2"：超过一周，按过期快照处理
        now = ts("2027-01-05 10:00:00")
        self.assertIsNone(cooldown.parse_weekly_reset("Jan 2", now, "UTC"))

    def test_chinese_date(self):
        got = cooldown.parse_weekly_reset("1月2日", self.NOW, "UTC")
        self.assertEqual(got, ts("2027-01-02 00:00:00"))

    def test_iso_and_numeric(self):
        self.assertEqual(cooldown.parse_weekly_reset("2027-01-02", self.NOW, "UTC"),
                         ts("2027-01-02 00:00:00"))
        self.assertEqual(cooldown.parse_weekly_reset("01-02", self.NOW, "UTC"),
                         ts("2027-01-02 00:00:00"))

    def test_weekday_only(self):
        # 周日看到 "Monday" -> 明天（2026-12-28）00:00 UTC
        self.assertEqual(cooldown.parse_weekly_reset("Monday", self.NOW, "UTC"),
                         ts("2026-12-28 00:00:00"))
        self.assertEqual(cooldown.parse_weekly_reset("週一", self.NOW, "UTC"),
                         ts("2026-12-28 00:00:00"))

    def test_timezone_is_honoured(self):
        # Asia/Shanghai 的 2027-01-02 00:00 = 2027-01-01 16:00 UTC
        got = cooldown.parse_weekly_reset("Jan 2", self.NOW, "Asia/Shanghai")
        self.assertEqual(got, ts("2027-01-01 16:00:00"))

    def test_unparseable_returns_none(self):
        for bad in ("", None, "soon", "next week maybe", "Feb 30"):
            self.assertIsNone(cooldown.parse_weekly_reset(bad, self.NOW, "UTC"), bad)

    def test_fallback_next_monday(self):
        # 周日 -> 次日周一 00:00 UTC
        self.assertEqual(cooldown.next_week_start(self.NOW, "UTC"),
                         ts("2026-12-28 00:00:00"))
        # 周一 10:00 -> 下周一 00:00 UTC
        self.assertEqual(cooldown.next_week_start(ts("2026-12-28 10:00:00"), "UTC"),
                         ts("2027-01-04 00:00:00"))

    def test_resolve_prefers_weekly_reset_else_fallback(self):
        until, basis = cooldown.resolve_cooldown_until("Jan 2", self.NOW, "UTC")
        self.assertEqual((until, basis), (ts("2027-01-02 00:00:00"), "weekly_reset"))
        until, basis = cooldown.resolve_cooldown_until("", self.NOW, "UTC")
        self.assertEqual((until, basis), (ts("2026-12-28 00:00:00"), "fallback_next_monday"))
        until, basis = cooldown.resolve_cooldown_until("Jan 2", ts("2027-01-05 10:00:00"), "UTC")
        self.assertEqual(basis, "fallback_next_monday")
        self.assertGreater(until, ts("2027-01-05 10:00:00"))


class StoreCooldownTest(unittest.TestCase):
    def setUp(self):
        self.store, self.cfg = make_store([{"label": "acc-A"}, {"label": "acc-B"}, {"label": "acc-C"}])
        self.a, self.b, self.c = self.store.accounts

    def test_pick_skips_cooled_account(self):
        self.store.set_cooldown(self.a["id"], int(time.time()) + 3600, source="test")
        picked = [self.store.pick_account(rotate=True)["id"] for _ in range(10)]
        self.assertNotIn(self.a["id"], picked)
        self.assertEqual(set(picked), {self.b["id"], self.c["id"]})

    def test_cooldown_persists_across_restart(self):
        until = int(time.time()) + 3600
        self.store.set_cooldown(self.a["id"], until, source="upstream_error",
                                basis="weekly_reset", reset_hint="Jan 2",
                                note="额度耗尽，冷却至 x")
        reloaded = Store(self.cfg)
        acc = reloaded.get_account(self.a["id"])
        self.assertEqual(acc["cooldown_until"], until)
        self.assertEqual(acc["cooldown_reason"], "weekly_quota_exhausted")
        self.assertEqual(acc["cooldown_scope"], "all")
        self.assertEqual(acc["cooldown_reset_hint"], "Jan 2")
        self.assertTrue(cooldown_state(acc)["active"])
        self.assertNotEqual(reloaded.pick_account(rotate=True)["id"], self.a["id"])

    def test_expired_cooldown_auto_recovers(self):
        past = int(time.time()) - 5
        self.store.set_cooldown(self.a["id"], past + 1)  # 已过期
        state = self.store.public_account(self.store.get_account(self.a["id"]))
        self.assertFalse(state["cooldown"]["active"])
        # 选号时会自动清理过期冷却字段并落盘
        for _ in range(10):
            self.store.pick_account(rotate=True)
        acc = self.store.get_account(self.a["id"])
        self.assertNotIn("cooldown_until", acc)
        self.assertIn(self.a["id"], [x["id"] for x in Store(self.cfg).accounts])

    def test_expired_account_returns_to_rotation(self):
        self.store.set_cooldown(self.a["id"], int(time.time()) + 1)
        time.sleep(1.2)
        picked = {self.store.pick_account(rotate=True)["id"] for _ in range(10)}
        self.assertIn(self.a["id"], picked)

    def test_set_cooldown_never_shortens_existing(self):
        far = int(time.time()) + 86400
        near = int(time.time()) + 60
        self.store.set_cooldown(self.a["id"], far, source="upstream_error")
        self.store.set_cooldown(self.a["id"], near, source="quota_snapshot")
        self.assertEqual(self.store.get_account(self.a["id"])["cooldown_until"], far)

    def test_clear_cooldown(self):
        self.store.set_cooldown(self.a["id"], int(time.time()) + 3600)
        self.store.clear_cooldown(self.a["id"], note="管理台手动解除冷却")
        acc = self.store.get_account(self.a["id"])
        self.assertNotIn("cooldown_until", acc)
        self.assertEqual(acc["note"], "管理台手动解除冷却")
        picked = {self.store.pick_account(rotate=True)["id"] for _ in range(10)}
        self.assertIn(self.a["id"], picked)

    def test_preferred_sticky_account_in_cooldown_is_skipped(self):
        self.store.set_cooldown(self.a["id"], int(time.time()) + 3600)
        acc = self.store.pick_account(preferred_id=self.a["id"], rotate=False)
        self.assertNotEqual(acc["id"], self.a["id"])

    def test_all_cooled_returns_none(self):
        until = int(time.time()) + 3600
        for a in self.store.accounts:
            self.store.set_cooldown(a["id"], until)
        self.assertIsNone(self.store.pick_account(rotate=True))

    def test_public_account_and_stats(self):
        self.store.set_cooldown(self.a["id"], int(time.time()) + 3600, source="quota_query",
                                basis="weekly_reset", reset_hint="Jan 2")
        pub = self.store.public_account(self.store.get_account(self.a["id"]))
        cd = pub["cooldown"]
        self.assertTrue(cd["active"])
        self.assertEqual(cd["reason"], "weekly_quota_exhausted")
        self.assertEqual(cd["scope"], "all")
        self.assertEqual(cd["source"], "quota_query")
        self.assertEqual(cd["reset_hint"], "Jan 2")
        self.assertGreater(cd["remaining_sec"], 3000)
        self.assertNotIn("cookies", pub)
        self.assertEqual(self.store.stats()["cooling"], 1)
        listed = {x["id"]: x for x in self.store.list_accounts()}
        self.assertTrue(listed[self.a["id"]]["cooldown"]["active"])
        self.assertFalse(listed[self.b["id"]]["cooldown"]["active"])


class QuotaSnapshotCooldownTest(unittest.TestCase):
    def setUp(self):
        self.store, self.cfg = make_store([{"label": "acc-A"}, {"label": "acc-B"}])
        self.a, self.b = self.store.accounts
        self._patches = [mock.patch.object(app_mod, "store", self.store)]
        for p in self._patches:
            p.start()

    def tearDown(self):
        for p in self._patches:
            p.stop()

    def test_extra_quota_available(self):
        self.assertTrue(app_mod._extra_quota_available({"extra_left": "1B tokens left"}))
        self.assertTrue(app_mod._extra_quota_available({"extra_left": "Unlimited"}))
        self.assertFalse(app_mod._extra_quota_available({"extra_left": "0 tokens left"}))
        self.assertTrue(app_mod._extra_quota_available({"extra_used_pct": 12}))
        self.assertFalse(app_mod._extra_quota_available({"extra_used_pct": 100}))
        self.assertFalse(app_mod._extra_quota_available({}))
        self.assertFalse(app_mod._extra_quota_available(None))

    def test_exhausted_snapshot_cools_until_weekly_reset(self):
        now = int(time.time())
        quota = {"found": True, "weekly_used_pct": 100, "extra_left": "0 tokens left",
                 "extra_used_pct": 100, "weekly_reset": "Jan 2", "plan": "Free plan"}
        app_mod._apply_quota_snapshot(self.a["id"], quota, source="test")
        acc = self.store.get_account(self.a["id"])
        expected, basis = cooldown.resolve_cooldown_until("Jan 2", acc["cooldown_set_at"], "UTC")
        self.assertTrue(cooldown_state(acc)["active"])
        self.assertEqual(acc["cooldown_until"], expected)
        self.assertEqual(acc["cooldown_basis"], basis)
        self.assertEqual(acc["cooldown_source"], "test")
        self.assertEqual(acc["cooldown_reset_hint"], "Jan 2")
        self.assertGreater(acc["cooldown_until"], now)
        self.assertIn("冷却至", acc["note"])

    def test_extra_tokens_left_means_no_cooldown(self):
        quota = {"found": True, "weekly_used_pct": 100, "extra_left": "1B tokens left",
                 "extra_used_pct": 0, "weekly_reset": "Jan 2"}
        app_mod._apply_quota_snapshot(self.a["id"], quota, source="test")
        self.assertNotIn("cooldown_until", self.store.get_account(self.a["id"]))

    def test_snapshot_below_100_clears_cooldown(self):
        self.store.set_cooldown(self.a["id"], int(time.time()) + 3600, source="upstream_error")
        quota = {"found": True, "weekly_used_pct": 3, "weekly_reset": "Jan 2"}
        app_mod._apply_quota_snapshot(self.a["id"], quota, source="quota_query")
        acc = self.store.get_account(self.a["id"])
        self.assertNotIn("cooldown_until", acc)
        self.assertIn("自动解除冷却", acc["note"])

    def test_unfound_snapshot_is_ignored(self):
        app_mod._apply_quota_snapshot(self.a["id"], {"found": False}, source="test")
        self.assertNotIn("cooldown_until", self.store.get_account(self.a["id"]))

    def test_cool_without_reset_hint_falls_back_to_next_monday(self):
        acc = self.store.get_account(self.a["id"])
        self.store.update_account(self.a["id"], quota={"found": True, "weekly_used_pct": 100})
        app_mod._cool_account_for_quota(self.a["id"], source="upstream_error")
        acc = self.store.get_account(self.a["id"])
        expected, basis = cooldown.resolve_cooldown_until("", acc["cooldown_set_at"], "UTC")
        self.assertEqual(basis, "fallback_next_monday")
        self.assertEqual(acc["cooldown_until"], expected)
        # 回退时刻一定是 UTC 周一 00:00
        dt = datetime.fromtimestamp(acc["cooldown_until"], timezone.utc)
        self.assertEqual((dt.weekday(), dt.hour, dt.minute), (0, 0, 0))


class FakeEngine:
    """假 engine：指定账号直接抛额度耗尽，其余账号成功。"""
    def __init__(self, fail_ids=(), error=None):
        self.fail_ids = set(fail_ids)
        self.error = error or engine_mod.MuseQuotaExceededError("账号额度不足")
        self.calls: list[str] = []

    def start(self):
        pass

    def close_current_page(self):
        pass

    def reset_thread(self):
        pass

    def generate(self, cookies, prompt, expect=None, timeout=None, expires=None,
                 account_id=None, on_progress=None, reference_image=None, **kw):
        self.calls.append(account_id)
        if account_id in self.fail_ids:
            raise self.error
        return {"filename": "ok.png", "kind": "image", "size": 123}


class GenerationFailoverTest(unittest.TestCase):
    def setUp(self):
        self.store, self.cfg = make_store([{"label": "acc-A"}, {"label": "acc-B"}])
        self.a, self.b = self.store.accounts
        self.pool = app_mod.AccountPoolManager(self.store)
        self.patches = [
            mock.patch.object(app_mod, "store", self.store),
            mock.patch.object(app_mod, "ACCOUNT_POOL", self.pool),
            mock.patch.object(app_mod, "_renew_and_persist", lambda *a, **k: None),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def test_quota_exhausted_cools_account_and_fails_over(self):
        fake = FakeEngine(fail_ids=[self.a["id"]])
        with mock.patch.object(app_mod, "engine", fake):
            res, used = app_mod._run_generation_locked("p", "image", 30)
        self.assertEqual(used, self.b["id"])
        self.assertEqual(res["filename"], "ok.png")
        self.assertEqual(fake.calls, [self.a["id"], self.b["id"]])
        # 失败账号进入冷却并落盘
        cooled = self.store.get_account(self.a["id"])
        self.assertTrue(cooldown_state(cooled)["active"])
        self.assertEqual(cooled["cooldown_reason"], "weekly_quota_exhausted")
        self.assertEqual(cooled["cooldown_source"], "upstream_error")
        reloaded = Store(self.cfg)
        self.assertTrue(cooldown_state(reloaded.get_account(self.a["id"]))["active"])
        # 后续任务不会再抽到冷却中的 acc-A
        with mock.patch.object(app_mod, "engine", FakeEngine()):
            for _ in range(5):
                _, used = app_mod._run_generation_locked("p", "image", 30)
                self.assertEqual(used, self.b["id"])

    def test_all_cooled_fails_fast_with_clear_error(self):
        fake = FakeEngine(fail_ids=[self.a["id"], self.b["id"]])
        t0 = time.monotonic()
        with mock.patch.object(app_mod, "engine", fake):
            with self.assertRaises(engine_mod.MuseGenerationError) as ctx:
                app_mod._run_generation_locked("p", "image", 30)
        # 两个号都耗尽：各自冷却，换号时没有可用账号立即停止（不空等），最终抛出原始额度错误
        self.assertLess(time.monotonic() - t0, 2.0)
        self.assertIn("额度不足", str(ctx.exception))
        self.assertTrue(cooldown_state(self.store.get_account(self.a["id"]))["active"])
        self.assertTrue(cooldown_state(self.store.get_account(self.b["id"]))["active"])

    def test_explicit_account_id_in_cooldown_is_rejected(self):
        self.store.set_cooldown(self.a["id"], int(time.time()) + 3600)
        with mock.patch.object(app_mod, "engine", FakeEngine()):
            with self.assertRaises(engine_mod.MuseGenerationError) as ctx:
                app_mod._run_generation_locked("p", "image", 30, account_id=self.a["id"])
        self.assertIn("额度冷却", str(ctx.exception))
        self.assertEqual(cooldown_state(self.store.get_account(self.a["id"]))["active"], True)

    def test_pool_reports_all_cooling_immediately(self):
        until = int(time.time()) + 3600
        for a in (self.a, self.b):
            self.store.set_cooldown(a["id"], until)
        t0 = time.monotonic()
        with self.assertRaises(engine_mod.MuseGenerationError) as ctx:
            self.pool.acquire(timeout=30)
        self.assertLess(time.monotonic() - t0, 2.0)
        self.assertIn("所有账号均处于额度冷却中", str(ctx.exception))

    def test_non_quota_error_does_not_cool(self):
        fake = FakeEngine(fail_ids=[self.a["id"], self.b["id"]],
                          error=engine_mod.MuseGenerationError("任务异常: 其他原因"))
        with mock.patch.object(app_mod, "engine", fake):
            with self.assertRaises(engine_mod.MuseGenerationError):
                app_mod._run_generation_locked("p", "image", 30)
        self.assertNotIn("cooldown_until", self.store.get_account(self.a["id"]))
        self.assertNotIn("cooldown_until", self.store.get_account(self.b["id"]))


class ChatQuotaDetectionTest(unittest.TestCase):
    def test_short_reply_is_detected(self):
        self.assertTrue(engine_mod._is_quota_exhausted_text("额度不足，请明天再试"))
        self.assertTrue(engine_mod._is_quota_exhausted_text("You are out of credits"))
        self.assertTrue(engine_mod._is_quota_exhausted_text("token limit"))

    def test_long_or_unrelated_reply_is_not_detected(self):
        self.assertFalse(engine_mod._is_quota_exhausted_text(""))
        self.assertFalse(engine_mod._is_quota_exhausted_text("这是一个正常的长回答，" * 10 + "token limit"))
        self.assertFalse(engine_mod._is_quota_exhausted_text("今天天气不错"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
