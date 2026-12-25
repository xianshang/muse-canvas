#!/usr/bin/env python3
"""演示：一集 6 镜头混合需求经渠道调度层分流。

A=yonglanws 能力（纯提示词/单参考，并发1）
B=czg 能力（多参考图/尾帧，并发2）
验证：能力分流、同集亲和、并发上限、A down 改派 B、
quota 停派告警留队列（不换号续跑）、用量分渠道汇总。
"""
import json
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from channel_scheduler import ChannelScheduler, ScheduledClient
from mock_channel import MockChannel

CAPS_A = {"multi_reference": False, "single_reference": True,
          "last_frame": False, "max_n": 4, "seconds_min": 4,
          "seconds_max": 30, "models": ["muse-video-2.0"]}
CAPS_B = {"multi_reference": True, "single_reference": True,
          "last_frame": True, "max_n": 4, "seconds_min": 4,
          "seconds_max": 30, "models": ["muse-video-2.0"]}


def shot(idx, **kw):
    params = {"model": "muse-video-2.0", "prompt": f"镜头{idx}",
              "seconds": 10,
              "x_orchestrator": {"project_id": 1, "episode": 1,
                                 "shot_id": idx}}
    params.update(kw)
    return params


def main():
    os.environ["MOCK_KEY_A"] = "mock-a"
    os.environ["MOCK_KEY_B"] = "mock-b"
    a = MockChannel("A-yonglanws", CAPS_A).start()
    b = MockChannel("B-czg", CAPS_B).start()
    tmp = tempfile.mkdtemp(prefix="channels-demo-")
    sched = ChannelScheduler(Path(tmp) / "channels.db")
    sched.add_channel("A", "yonglanws 实例", "yonglanws", a.base_url,
                      "MOCK_KEY_A", concurrency=1, capabilities=CAPS_A)
    sched.add_channel("B", "czg 实例", "czg", b.base_url,
                      "MOCK_KEY_B", concurrency=2, capabilities=CAPS_B)
    client = ScheduledClient(sched)
    out = []
    log = out.append

    log("== 探测 ==")
    for r in sched.probe_all(force=True):
        log(f"probe {r['channel_id']}: healthz={r['healthz']} "
            f"models={r['models']} account_available="
            f"{r['account_available']} status={r['status']}")

    log("\n== 一集 6 镜头分流（提交后不立即轮询，观察并发/亲和）==")
    shots = [
        shot(1),                                            # 纯提示词
        shot(2),                                            # 纯提示词
        shot(3, reference_images=["r1", "r2"]),             # 多参考图
        shot(4, first_frame="f1", last_frame="f2"),         # 尾帧
        shot(5, reference_images=["r1"]),                   # 单参考
        shot(6, reference_images=["r1", "r2", "r3"]),       # 多参考图
    ]
    for i, params in enumerate(shots, 1):
        status, body = client.submit(params, f"demo-shot-{i}")
        ch = (body.get("x_channel") or {}).get("id", "-")
        reason = (body.get("x_channel") or {}).get("reason", "")
        _, polled = client.poll(body["id"])
        log(f"镜头{i}: HTTP {status} -> 渠道 {ch} ({reason}) "
            f"task={body.get('id')} {polled.get('status')}")
    log("说明: 纯提示词/单参考镜头1/2/5 同集亲和走 A；"
        "多参考图/尾帧镜头3/4/6 能力要求只能 B。")
    log("\n== 并发上限（只派单不释放）==")
    d1 = sched.dispatch({"episode_key": "demo-conc", "shot_ref": "c1"})
    d2 = sched.dispatch({"episode_key": "demo-conc", "shot_ref": "c2"})
    log(f"占用1 -> {d1['channel']['id']}；占用2 -> {d2['channel']['id']}"
        "（A 并发1 已满，改派 B）")
    sched.release(d1["channel"]["id"]); sched.release(d2["channel"]["id"])

    log("\n== A 中途 down：探测摘除 + 故障改派 ==")
    a.down = True
    r = sched.probe("A")
    log(f"probe A: healthz={r['healthz']} status={r['status']}（已摘除）")
    status, body = client.submit(shot(7), "demo-shot-7")
    log(f"镜头7(纯提示词): -> 渠道 {(body.get('x_channel') or {}).get('id')}"
        f" task={body.get('id')}")
    client.poll(body["id"])
    a.down = False
    r = sched.probe("A")
    log(f"A 恢复后 probe: status={r['status']}（自动回池）")

    log("\n== 提交时 auth_expired 改派（幂等键不变）==")
    a.fail_submit_category = "auth_expired"
    # 亲和在 A，先派 A 失败再改派 B
    status, body = client.submit(shot(8), "demo-shot-8")
    log(f"镜头8: HTTP {status} -> 渠道 "
        f"{(body.get('x_channel') or {}).get('id')} task={body.get('id')}"
        f"；A 状态={sched.get_channel('A')['status']}")
    client.poll(body["id"])
    sched.clear_status("A")

    log("\n== quota_exhausted：停派+告警+留队列，不换号续跑 ==")
    b.fail_submit_category = "quota_exhausted"
    status, body = client.submit(
        shot(9, reference_images=["r1", "r2"]), "demo-shot-9")
    log(f"镜头9(多参考图,只能B): HTTP {status} "
        f"category={body.get('x_error_category')} "
        f"waiting_quota={body.get('x_waiting_quota')}")
    for alert in client.alerts:
        log(alert)
    log(f"B 状态={sched.get_channel('B')['status']}（停派）；"
        "任务未改派 A（A 无多参考能力，且不以绕额度为目的轮换）")
    # 停派后新多参考镜头 blocked
    status, body = client.submit(
        shot(10, reference_images=["r1", "r2"]), "demo-shot-10")
    log(f"镜头10(多参考图): HTTP {status} blocked={body.get('x_blocked')} "
        f"reason={body['error']['message']}")
    sched.clear_status("B")
    log("人工/定时恢复 B 后可继续派单（演示中手动 clear）")

    log("\n== 分渠道用量汇总 ==")
    log(json.dumps(sched.usage_summary(), ensure_ascii=False, indent=2))
    log("\n== 渠道状态 ==")
    for ch in sched.list_channels():
        log(f"{ch['id']} {ch['branch']} status={ch['effective_status']} "
            f"in_flight={ch['in_flight']}/{ch['concurrency']} "
            f"today_usage={ch['today_usage']}")
    a.stop(); b.stop()
    text = "\n".join(out)
    print(text)
    results = Path(__file__).resolve().parent / "results"
    results.mkdir(exist_ok=True)
    (results / "demo.txt").write_text(text + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
