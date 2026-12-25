#!/usr/bin/env python3
"""P3 end-to-end demo: brief -> script -> bind -> 4 gates (CLI) -> batch
mock generation via p1 adapter -> p0 mock upstream -> asset/prompt
writeback -> continuation episode. Uses a COPY of the p2 prompt DB so the
real 161-entry library is not polluted by mock test writebacks."""
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parent
DEMO = HERE / "data" / "demo"
MOCK_PORT, ADAPTER_PORT = 18799, 18798
sys.path.insert(0, str(ROOT / "p1"))
sys.path.insert(0, str(ROOT / "p2"))
from assets import AssetLibrary          # noqa: E402
from prompt_library import PromptLibrary  # noqa: E402

COMMON = ["--db", str(DEMO / "orchestrator.db"),
          "--prompt-db", str(DEMO / "prompt_library.db"),
          "--asset-root", str(DEMO / "assets"),
          "--adapter", f"http://127.0.0.1:{ADAPTER_PORT}/v1"]


def cli(*args, expect_fail=False):
    cmd = [sys.executable, str(HERE / "orchestrator.py"), *COMMON, *args]
    print(f"\n$ orchestrator.py {' '.join(args)}")
    proc = subprocess.run(cmd, capture_output=True, text=True)
    print(proc.stdout, end="")
    if proc.stderr:
        print(proc.stderr, end="")
    if expect_fail:
        assert proc.returncode != 0, f"expected failure: {args}"
    else:
        assert proc.returncode == 0, f"CLI failed: {args}"
    return proc.stdout


def wait_health(url):
    for _ in range(50):
        try:
            with urllib.request.urlopen(url, timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.2)
    raise RuntimeError(f"no health at {url}")


def main():
    if DEMO.exists():
        shutil.rmtree(DEMO)
    DEMO.mkdir(parents=True)
    shutil.copy(ROOT / "p2" / "data" / "prompt_library.db",
                DEMO / "prompt_library.db")
    lib = PromptLibrary(DEMO / "prompt_library.db")
    print(f"提示词库副本条目: {lib.stats()}")

    mock = subprocess.Popen(
        [sys.executable, str(ROOT / "p0" / "mock_muse2api.py"),
         "--port", str(MOCK_PORT)], stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL)
    env = dict(os.environ, ADAPTER_PORT=str(ADAPTER_PORT),
               UPSTREAM_BASE_URL=f"http://127.0.0.1:{MOCK_PORT}/v1",
               ADAPTER_STATE_DIR=str(DEMO / "adapter-state"))
    adapter = subprocess.Popen(
        [sys.executable, str(ROOT / "p1" / "adapter.py")], env=env,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        wait_health(f"http://127.0.0.1:{ADAPTER_PORT}/healthz")
        print("mock 上游 + p1 适配层已启动（无真实账号）")

        cli("create", "平安夜，女生在便利店门口捧着平安果等人")
        cli("recommend", "1")
        # bind: pure-prompt entries for most shots, required entry for shot 4
        # (no character look / asset yet -> blocked), optional entry shot 6
        pure_ids = [r["id"] for r in lib.search("真人", ref_requirement="none",
                                                limit=10)]
        required = lib.search("便利店", ref_requirement="required")[0]
        optional = lib.search("摩天轮", ref_requirement="optional")[0]
        print(f"\n绑定选择: pure={pure_ids[:4]} required=#{required['id']}"
              f"「{required['title']}」 optional=#{optional['id']}"
              f"「{optional['title']}」")
        for shot, pid in [(1, pure_ids[0]), (2, pure_ids[1]), (3, pure_ids[2]),
                          (5, pure_ids[3])]:
            cli("bind", str(shot), str(pid))
        cli("bind", "4", str(required["id"]))   # character='' -> blocked
        cli("bind", "6", str(optional["id"]))

        cli("gates", "1")
        cli("run", "1", expect_fail=True)       # 未过门禁止生成
        cli("approve", "1", "script", "--note", "3场6镜头定版")
        cli("approve", "1", "look", expect_fail=True)  # 小满尚无定妆锁定
        assets = AssetLibrary(DEMO / "assets")
        look_asset = assets.add_bytes(
            b"\x89PNG-demo-look-xiaoman-v1", kind="image",
            filename="xiaoman-look-v1.png", mime="image/png",
            source="p3-demo-placeholder")
        locked = lib.lock_look("小满", look_asset["id"],
                               costume="米白羽绒服+红围巾", hairstyle="低马尾",
                               note="P3 演示定妆占位图")
        print(f"\n定妆锁定: 小满 v{locked['locked']['version']}"
              f" asset={look_asset['id']}")
        cli("approve", "1", "look", "--note", "小满定妆 v1 锁定")
        cli("approve", "1", "storyboard", "--note", "6镜头绑定确认（1镜头blocked待补资产）")
        cli("approve", "1", "release", "--note", "mock 出片")
        cli("run", "1")                          # expect 5 completed + 1 blocked
        cli("progress", "1")

        ref_asset = assets.add_bytes(
            b"\x89PNG-demo-ref-convenience-store", kind="image",
            filename="ref-store.png", mime="image/png",
            source="p3-demo-placeholder")
        print(f"\n补绑定参考图资产 {ref_asset['id']} 给 blocked 镜头 4")
        cli("bind-asset", "4", ref_asset["id"])
        cli("run", "1")                          # only shot 4, no resubmit
        cli("progress", "1")

        cli("append", "1", "第二天清晨，两人在便利店分吃平安果，约定明年再见")
        for gate in ("script", "look", "storyboard", "release"):
            cli("approve", "1", gate, "--episode", "2", "--note", "续写集确认")
        cli("run", "1", "--episode", "2")
        cli("progress", "1")

        stats = lib.stats()
        print(f"\n回写后提示词库副本: tested={stats['tested']} 条"
              f"（真实库未动）; 资产库共 {len(assets.list(limit=50))} 个资产")
        print("DEMO OK")
    finally:
        adapter.terminate()
        mock.terminate()


if __name__ == "__main__":
    main()
