#!/usr/bin/env python3
"""Single-shot loop: adapter video task -> poll -> content -> asset library.

Usage: python3 single_shot.py [--adapter http://127.0.0.1:18711/v1] [--api-key test-key]
       [--prompt "..."] [--seconds 10] [--size 720x1280]
"""
import argparse
import json
import time
import urllib.request
import uuid
from pathlib import Path

from assets import AssetLibrary

DEFAULT_PROMPT = ("手机随手拍真人视频，9:16竖屏。冬夜便利店门口，年轻女生捧着一颗"
                  "红苹果对镜头笑，呼出的白气在路灯下散开。0-3秒她低头看苹果，"
                  "4-7秒抬头看镜头说话，8-10秒把苹果递向镜头。皮肤毛孔自然，"
                  "无塑料感，手持轻微晃动，真实环境音。")


def req(base, key, method, path, body=None, headers=None, raw=False):
    hdrs = {"Authorization": f"Bearer {key}"}
    if headers:
        hdrs.update(headers)
    data = json.dumps(body).encode() if body is not None else None
    if data:
        hdrs["Content-Type"] = "application/json"
    r = urllib.request.Request(base + path, data=data, headers=hdrs, method=method)
    with urllib.request.urlopen(r, timeout=60) as resp:
        payload = resp.read()
        return resp.status, payload if raw else json.loads(payload or b"{}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--adapter", default="http://127.0.0.1:18711/v1")
    ap.add_argument("--api-key", default="test-key")
    ap.add_argument("--prompt", default=DEFAULT_PROMPT)
    ap.add_argument("--seconds", type=int, default=10)
    ap.add_argument("--size", default="720x1280")
    args = ap.parse_args()
    base = args.adapter.rstrip("/")

    idem = f"single-shot-{uuid.uuid4().hex[:12]}"
    status, task = req(base, args.api_key, "POST", "/videos",
                       {"model": "muse-video-2.0", "prompt": args.prompt,
                        "seconds": args.seconds, "size": args.size},
                       headers={"Idempotency-Key": idem})
    print(f"created status={status} id={task.get('id')} state={task.get('status')} "
          f"seconds={task.get('seconds')} warnings={task.get('x_warnings')}")
    vid = task["id"]

    # idempotent replay must return the same task
    _, replay = req(base, args.api_key, "POST", "/videos",
                    {"model": "muse-video-2.0", "prompt": args.prompt,
                     "seconds": args.seconds, "size": args.size},
                    headers={"Idempotency-Key": idem})
    print(f"idempotent_replay_same_task={replay.get('id') == vid}")

    final = None
    for i in range(120):
        _, body = req(base, args.api_key, "GET", f"/videos/{vid}")
        final = body.get("status")
        print(f"poll{i} status={final} progress={body.get('progress')}")
        if final in ("completed", "failed", "cancelled"):
            break
        time.sleep(1)
    if final != "completed":
        raise SystemExit(f"video did not complete: {final}")

    _, payload = req(base, args.api_key, "GET", f"/videos/{vid}/content", raw=True)
    print(f"content bytes={len(payload)} head={payload[:16]!r}")

    lib = AssetLibrary(Path(__file__).parent / "assets")
    asset = lib.add_bytes(payload, kind="video", filename=f"{vid}.mp4",
                          mime="video/mp4", prompt=args.prompt,
                          model="muse-video-2.0",
                          params={"seconds": args.seconds, "size": args.size,
                                  "idempotency_key": idem},
                          task_id=vid, source="adapter:yonglanws-mock")
    print("asset=" + json.dumps(asset, ensure_ascii=False))
    back = lib.get(asset["id"])
    print(f"asset_query_back ok={back is not None and back['task_id'] == vid} "
          f"path_exists={Path(back['path']).exists()}")


if __name__ == "__main__":
    main()
