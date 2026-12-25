#!/usr/bin/env python3
"""渠道调度层测试：能力过滤/亲和/负载/并发/摘除恢复/改派幂等/
quota 停派/记账汇总。"""
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from channel_scheduler import ChannelScheduler, ScheduledClient
from mock_channel import MockChannel
from demo import CAPS_A, CAPS_B, shot

PASS = []
def check(name, cond, detail=""):
    PASS.append((name, bool(cond), detail))
    print(f"{'PASS' if cond else 'FAIL'} {name} {detail}")
    assert cond, f"{name} {detail}"


def fresh():
    os.environ["MOCK_KEY_A"] = "mock-a"
    os.environ["MOCK_KEY_B"] = "mock-b"
    a = MockChannel("A-yonglanws", CAPS_A).start()
    b = MockChannel("B-czg", CAPS_B).start()
    tmp = tempfile.mkdtemp(prefix="channels-test-")
    sched = ChannelScheduler(Path(tmp) / "channels.db")
    sched.add_channel("A", "A", "yonglanws", a.base_url, "MOCK_KEY_A",
                      concurrency=1, capabilities=CAPS_A)
    sched.add_channel("B", "B", "czg", b.base_url, "MOCK_KEY_B",
                      concurrency=2, capabilities=CAPS_B)
    return a, b, sched, ScheduledClient(sched)


def main():
    a, b, sched, client = fresh()
    try:
        # 能力过滤
        d = sched.dispatch({"multi_reference": True, "episode_key": "e1"})
        check("多参考图只派B", d["ok"] and d["channel"]["id"] == "B")
        sched.release("B")
        d = sched.dispatch({"last_frame": True, "episode_key": "e2"})
        check("尾帧只派B", d["ok"] and d["channel"]["id"] == "B")
        sched.release("B")
        d = sched.dispatch({"n": 99, "episode_key": "e3"})
        check("n超限blocked", not d["ok"] and d["blocked"])
        d = sched.dispatch({"seconds": 60, "episode_key": "e3"})
        check("时长超限blocked", not d["ok"])

        # 亲和 + 并发：同集第一镜锁 A，第二镜 A 满改 B，释放后回 A
        d1 = sched.dispatch({"episode_key": "ep1", "shot_ref": "1"})
        check("首镜派A并锁亲和", d1["channel"]["id"] == "A")
        d2 = sched.dispatch({"episode_key": "ep1", "shot_ref": "2"})
        check("A并发满改派B", d2["channel"]["id"] == "B",
              d2["reason"])
        sched.release("A"); sched.release("B")
        d3 = sched.dispatch({"episode_key": "ep1", "shot_ref": "3"})
        check("释放后亲和回A", d3["channel"]["id"] == "A"
              and "亲和" in d3["reason"])
        sched.release("A")

        # 负载均衡：无亲和新集选负载最少
        sched.dispatch({"episode_key": "x1"})  # A in_flight=1(满)
        d = sched.dispatch({"episode_key": "x2"})
        check("负载均衡避开满载A", d["channel"]["id"] == "B")
        sched.release("A"); sched.release("B")

        # 探测摘除/恢复
        a.down = True
        r = sched.probe("A")
        check("down探测摘除", r["status"] == "down")
        d = sched.dispatch({"episode_key": "ep9"})
        check("摘除后不派A", d["channel"]["id"] == "B")
        sched.release("B")
        a.down = False
        r = sched.probe("A")
        check("恢复后自动回池", r["status"] == "available")

        # 提交全链路 + 路由 poll/content
        status, body = client.submit(shot(1), "t-shot-1")
        check("提交成功带渠道", status == 200
              and body["x_channel"]["id"] in ("A", "B"))
        tid = body["id"]
        _, polled = client.poll(tid)
        check("poll按路由完成", polled["status"] == "completed")
        status, content = client.content(tid)
        check("content按路由取回", status == 200 and len(content) > 0)

        # auth 故障改派，幂等键不变（B 收到同 key）
        sched.db.execute("DELETE FROM affinity"); sched.db.commit()
        a.fail_submit_category = "auth_expired"
        status, body = client.submit(shot(2), "t-shot-2")
        check("auth改派B成功", status == 200
              and body["x_channel"]["id"] == "B")
        check("改派幂等键不变", "t-shot-2" in b.submitted_keys)
        check("A标记auth_expired",
              sched.get_channel("A")["status"] == "auth_expired")
        client.poll(body["id"])
        sched.clear_status("A")

        # protocol 故障改派
        sched.db.execute("DELETE FROM affinity"); sched.db.commit()
        a.fail_submit_category = "protocol_error"
        status, body = client.submit(shot(3), "t-shot-3")
        check("protocol改派B成功", status == 200
              and body["x_channel"]["id"] == "B")
        client.poll(body["id"])
        sched.clear_status("A")

        # quota：停派+告警+waiting，不改派
        b.fail_submit_category = "quota_exhausted"
        before_a = len(a.submitted_keys)
        status, body = client.submit(
            shot(4, reference_images=["r1", "r2"]), "t-shot-4")
        check("quota返回waiting", body.get("x_waiting_quota") is True
              and body.get("x_error_category") == "quota_exhausted")
        check("quota渠道停派",
              sched.get_channel("B")["status"] == "quota_exhausted")
        check("quota不换号续跑(A未收到任务)",
              len(a.submitted_keys) == before_a)
        check("quota告警产生", len(client.alerts) >= 1)
        status, body = client.submit(
            shot(5, reference_images=["r1", "r2"]), "t-shot-5")
        check("停派后多参考blocked", body.get("x_blocked") is True)
        # quota 状态不被探测覆盖
        r = sched.probe("B")
        check("quota不被probe覆盖", r["status"] == "quota_exhausted")
        sched.clear_status("B")
        status, body = client.submit(
            shot(6, reference_images=["r1", "r2"]), "t-shot-6")
        check("恢复后可派单", status == 200
              and body["x_channel"]["id"] == "B")
        client.poll(body["id"])

        # content_rejected 不改派
        sched.db.execute("DELETE FROM affinity"); sched.db.commit()
        a.fail_submit_category = "content_rejected"
        before_b = len(b.submitted_keys)
        status, body = client.submit(shot(7), "t-shot-7")
        check("content不改派", body.get("x_error_category")
              == "content_rejected" and len(b.submitted_keys) == before_b)

        # 记账汇总
        usage = sched.usage_summary()["channels"]
        check("记账含A/B", "A" in usage and "B" in usage, str(usage))
        check("记账submitted>0",
              usage["A"]["submitted"] + usage["B"]["submitted"] >= 4)
        check("记账waiting_quota", usage["B"]["waiting_quota"] == 1)
        check("记账failovers", usage["A"]["failovers"] == 2)
        check("记账completed>0",
              usage["A"]["completed"] + usage["B"]["completed"] >= 4)

        # Key 不明文落库
        raw = Path(sched.db_path).read_bytes()
        check("Key不明文落库", b"mock-a" not in raw and b"mock-b" not in raw)
    finally:
        a.stop(); b.stop()
    passed = sum(1 for _, ok, _ in PASS if ok)
    print(f"\n{passed}/{len(PASS)} passed")
    results = Path(__file__).resolve().parent / "results"
    results.mkdir(exist_ok=True)
    (results / "test-output.txt").write_text(
        "\n".join(f"{'PASS' if ok else 'FAIL'} {n} {d}"
                  for n, ok, d in PASS)
        + f"\n\n{passed}/{len(PASS)} passed\n", encoding="utf-8")
    assert passed == len(PASS)


if __name__ == "__main__":
    main()
