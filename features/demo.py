#!/usr/bin/env python3
"""功能对齐演示：平安果项目全链路（mock/本地合成，不污染真实库）。

场景卡建/锁/绑镜头 → 声音档案锁定+克隆 enroll(mock)→合成对白 →
封面生成（竖屏+方图）→ 导出第1集提示词包 → 素材导入 →
待确认指派+查待办（含逾期）。封面与提示词包落在 features/results/。
"""
import json
import math
import shutil
import struct
import sys
import tempfile
import time
import wave
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parent
for _p in ("p1", "p2", "p3", "p4", "channels", "features", "mcp"):
    sys.path.insert(0, str(ROOT / _p))
from features import Features                 # noqa: E402
from prompt_library import PromptLibrary      # noqa: E402

RESULTS = HERE / "results"
LINES = []


def log(s=""):
    print(s)
    LINES.append(str(s))


def synth_wav(path, freq=220, seconds=2.0):
    rate = 16000
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(b"".join(
            struct.pack("<h", int(8000 * math.sin(2 * math.pi * freq * i / rate)))
            for i in range(int(rate * seconds))))


def main():
    RESULTS.mkdir(exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="features-demo-"))
    prompt_db = tmp / "prompt_library.db"
    shutil.copy(ROOT / "p2" / "data" / "prompt_library.db", prompt_db)
    f = Features(tmp / "features.db", str(prompt_db), str(tmp / "orch.db"),
                 str(tmp / "assets"), str(tmp / "channels.db"))
    orch = f.orch
    log("== 建项目（平安果）==")
    view = orch.create_project("平安夜，女生在便利店门口捧着平安果等人")
    pid = view["project"]["id"]
    shots = orch.shots(pid, 1)
    pure = f.library.search("真人", ref_requirement="none", limit=6)
    for i, s in enumerate(shots):
        orch.bind_prompt(s["id"], pure[i]["id"])
    log(f"project #{pid} 《{view['project']['title']}》 {len(shots)} 镜头已绑纯提示词条目")

    log("\n== 1. 场景卡：便利店门口夜景 ==")
    card = f.create_scene_card(
        "便利店门口夜景", location="冬夜便利店门口", time_of_day="平安夜深夜",
        lighting="暖黄招牌光+路灯", mood="清冷中带暖意",
        description="玻璃门透出暖光，街边灯串虚化成光斑，地面有薄霜反光。")
    log(f"建卡 {card['name']} created_new={card['created_new']}")
    scene_asset = f.assets.add_bytes(
        b"placeholder-scene-convenience-store-night", kind="image",
        filename="scene-convenience-store-night.png", mime="image/png",
        source="features-demo-placeholder", prompt="占位场景参考图（非真实场景图）")
    locked = f.lock_scene("便利店门口夜景", scene_asset["id"],
                          note="演示占位锁定")
    log(f"锁定 v{locked['locked']['version']} 资产 {scene_asset['id']}")
    for s in shots:
        out = f.bind_scene_to_shot(s["id"], "便利店门口夜景")
    log(f"已绑 {len(shots)} 镜头，拼词示例：")
    log("  " + f.compose_shot_prompt(shots[0]["id"])["prompt"].splitlines()[0])
    log("  关闭场景拼词后首行："
        + f.compose_shot_prompt(shots[0]["id"], include_scene=False)
        ["prompt"].splitlines()[0][:40] + "…")

    log("\n== 1b. 声音锁定 + 克隆 enroll（mock）==")
    ref_wav = tmp / "xiaoman-ref.wav"
    synth_wav(ref_wav)
    ref = f.import_media(ref_wav, tags="声音参考 小满", source="演示合成参考音",
                         license="personal_only", project_id=pid)
    log(f"参考音频导入 {ref['asset_id']} kind={ref['kind']} 授权={ref['license_label']}")
    enrolled = f.enroll_voice_clone(
        "小满", ref["asset_id"], "明年平安夜，还在这儿等我。",
        authorization="fictional", provider_type="mock",
        age="20岁出头女生", pitch="中高音、清亮", pace="语速偏慢、停顿自然",
        accent="普通话带一点南方口音", emotion_baseline="克制温柔、不夸张")
    v = enrolled["locked"]
    log(f"克隆 enroll 成功 voice_id={v['voice_id']} v{v['version']} "
        f"授权={enrolled['authorization_label']}（mock，未做真实克隆）")
    log("声音拼词：" + f.voice_prompt_text("小满"))
    tts = f.synthesize_dialogue("小满", "明年平安夜，还在这儿。", emotion="温柔")
    log(f"合成对白资产 {tts['asset_id']} mock={tts['mock']}（{tts['note']}）")
    plan = f.dialogue_tts_plan(pid, 1)
    log(f"对白轨计划 {len(plan)} 条："
        + "；".join(f"镜头{p['shot_id']}={p['mode']}" for p in plan))

    log("\n== 2. 封面生成 ==")
    cover = f.make_cover(
        pid, 1, subtitle="平安夜 · 便利店门口的等待",
        size_name="vertical_9_16",
        generated_prompt="冬夜便利店门口，女生捧着红苹果，暖黄招牌光，电影感",
        out_path=str(RESULTS / "cover-pinganguo-ep1-9x16.png"))
    log(f"竖屏封面 {cover['width']}x{cover['height']} 资产 {cover['asset_id']}")
    log(f"  底图来源 {cover['background_source']}")
    log(f"  文件 {cover['out_path']}")
    square = f.make_cover(pid, 1, size_name="square_1_1",
                          generated_prompt="冬夜便利店门口红苹果特写",
                          out_path=str(RESULTS / "cover-pinganguo-ep1-1x1.png"))
    log(f"方图封面 {square['width']}x{square['height']} 资产 {square['asset_id']}")

    log("\n== 3. 每集提示词包 ==")
    pack = f.export_prompt_pack(pid, 1, str(RESULTS / "prompt-packs"))
    log(f"JSON {pack['json_path']}")
    log(f"Markdown {pack['markdown_path']}")
    log(f"镜头 {pack['shots']} 校验和 {pack['checksum'][:16]}… "
        f"回读校验 ok={pack['validation']['ok']}")

    log("\n== 4. 素材导入 ==")
    from PIL import Image
    img_path = tmp / "prop-apple.png"
    Image.new("RGB", (320, 320), (200, 40, 40)).save(img_path)
    media = f.import_media(img_path, tags="道具 平安果", source="本地拍摄（演示合成）",
                           license="commercial", project_id=pid)
    again = f.import_media(img_path, tags="道具", license="commercial",
                           project_id=pid)
    log(f"导入 {media['asset_id']} kind={media['kind']} 授权={media['license_label']}")
    log(f"重复导入 deduplicated={again['deduplicated']}（sha256 去重）")
    log(f"项目素材清单 {len(f.list_media(project_id=pid))} 条")

    log("\n== 5. 待确认指派 ==")
    todo = f.create_todo("确认第1集出片（台词与口型同步）", assignee="Alejandro",
                         project_id=pid, episode=1, gate="release",
                         due_at=time.time() + 86400, note="合片后拍板")
    overdue = f.create_todo("确认小满定妆锁版", assignee="和避",
                            project_id=pid, episode=1, gate="look",
                            due_at=time.time() - 3600)
    listing = f.list_todos(project_id=pid)
    log(f"待办 {listing['pending']} 条，逾期 {listing['overdue']} 条")
    for t in listing["todos"]:
        log(f"  #{t['id']} {t['title']} 指派={t['assignee']} "
            f"门={t.get('gate_label', '-')} 截止={t['due_text']}"
            + (" ⚠逾期" if t["overdue"] else ""))
    for g in listing["gate_assignees"]:
        log(f"  门指派 {g['gate_label']} -> {g['assignee']}"
            f"（门状态 {g['gate_status']}）")

    log("\n== MCP 新工具冒烟 ==")
    from server import SchedulerTools
    tools = SchedulerTools(str(prompt_db), str(tmp / "orch.db"),
                           str(tmp / "assets"), str(tmp / "channels.db"),
                           None, str(tmp / "compose"),
                           str(tmp / "features.db"))
    from server import TOOLS
    log(f"MCP 工具总数 {len(TOOLS)}：{[t['name'] for t in TOOLS]}")
    out = tools.call("scene_card", {"action": "show", "name": "便利店门口夜景"})
    log(f"scene_card show: 锁定 v{out['locked']['version']}，"
        f"绑镜头 {len(out['bound_shot_ids'])}")
    out = tools.call("list_todos", {"project_id": pid})
    log(f"list_todos: pending={out['pending']} overdue={out['overdue']}")
    out = tools.call("export_prompt_pack",
                     {"project_id": pid, "episode": 1,
                      "out_dir": str(RESULTS / "prompt-packs")})
    log(f"export_prompt_pack: 校验 ok={out['validation']['ok']}")
    out = tools.call("make_cover", {"project_id": pid, "episode": 1,
                                    "size_name": "square_1_1",
                                    "generated_prompt": "便利店夜景封面"})
    log(f"make_cover: {out['width']}x{out['height']} 资产 {out['asset_id']}")

    (RESULTS / "demo.txt").write_text("\n".join(LINES) + "\n", encoding="utf-8")
    log(f"\n演示输出存档 {RESULTS / 'demo.txt'}")


if __name__ == "__main__":
    main()
