#!/usr/bin/env python3
"""features 测试：场景卡/声音锁定+克隆/封面/提示词包/素材/指派/MCP 新工具。"""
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
from server import SchedulerTools, TOOLS, ToolError  # noqa: E402

PASS = []


def check(name, cond):
    assert cond, f"FAIL {name}"
    PASS.append(name)
    print(f"ok {name}")


def expect_error(name, fn, exc=(ValueError, KeyError)):
    try:
        fn()
    except exc:
        check(name, True)
        return
    raise AssertionError(f"FAIL {name}: 应报错未报错")


def synth_wav(path, freq=220):
    rate = 16000
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(b"".join(
            struct.pack("<h", int(8000 * math.sin(2 * math.pi * freq * i / rate)))
            for i in range(rate)))


def main():
    tmp = Path(tempfile.mkdtemp(prefix="features-test-"))
    prompt_db = tmp / "prompt_library.db"
    shutil.copy(ROOT / "p2" / "data" / "prompt_library.db", prompt_db)
    f = Features(tmp / "features.db", str(prompt_db), str(tmp / "orch.db"),
                 str(tmp / "assets"), str(tmp / "channels.db"))
    orch = f.orch
    view = orch.create_project("平安夜，女生在便利店门口捧着平安果等人")
    pid, shots = view["project"]["id"], orch.shots(view["project"]["id"], 1)
    pure = f.library.search("真人", ref_requirement="none", limit=6)
    for i, s in enumerate(shots):
        orch.bind_prompt(s["id"], pure[i]["id"])

    # 1 场景卡：建/锁/换版历史/绑镜头/拼词开关
    card = f.create_scene_card("便利店门口夜景", location="冬夜便利店门口",
                               time_of_day="深夜", lighting="暖黄招牌光",
                               mood="清冷带暖", description="玻璃门透暖光。")
    check("场景卡创建", card["created_new"] and card["locked"] is None)
    a1 = f.assets.add_bytes(b"scene-v1", kind="image", filename="s1.png",
                            mime="image/png")
    a2 = f.assets.add_bytes(b"scene-v2", kind="image", filename="s2.png",
                            mime="image/png")
    locked = f.lock_scene("便利店门口夜景", a1["id"])
    check("场景锁定 v1", locked["locked"]["version"] == 1)
    locked = f.lock_scene("便利店门口夜景", a2["id"], note="换版")
    check("场景换版 v2+历史", locked["locked"]["version"] == 2
          and [h["status"] for h in locked["history"]]
          == ["superseded", "locked"])
    out = f.bind_scene_to_shot(shots[0]["id"], "便利店门口夜景")
    check("绑镜头快照版本", out["scene_version"] == 2
          and out["applied_ref_asset_id"] == "")
    composed = f.compose_shot_prompt(shots[0]["id"])
    check("拼词含场景片段", composed["prompt"].startswith("[场景：便利店门口夜景]")
          and "暖黄招牌光" in composed["prompt"])
    off = f.compose_shot_prompt(shots[0]["id"], include_scene=False)
    check("拼词可关闭场景", "[场景：" not in off["prompt"])
    f.link_scene_prompt("便利店门口夜景", pure[0]["id"])
    check("场景关联提示词条目",
          f.get_scene_card("便利店门口夜景")["linked_prompt_ids"] == [pure[0]["id"]])
    expect_error("不存在场景卡报错", lambda: f.get_scene_card("不存在"))

    # 必须参考图镜头可用场景参考图作绑定来源
    required = f.library.search("", ref_requirement="required", limit=1)[0]
    orch.bind_prompt(shots[3]["id"], required["id"], character_name="")
    check("必须参考图镜头先 blocked",
          orch.get_shot(shots[3]["id"])["status"] == "blocked")
    out = f.bind_scene_to_shot(shots[3]["id"], "便利店门口夜景",
                               apply_ref_asset=True)
    check("场景参考图作绑定来源放行",
          out["applied_ref_asset_id"] == a2["id"]
          and out["shot_status"] == "ready")

    # 1b 声音锁定 + 克隆授权门 + enroll→合成→对白轨
    ref_wav = tmp / "ref.wav"
    synth_wav(ref_wav)
    ref = f.import_media(ref_wav, license="personal_only", project_id=pid)
    expect_error("克隆未声明授权拒绝",
                 lambda: f.enroll_voice_clone("小满", ref["asset_id"],
                                              "参考文本", authorization=""))
    expect_error("克隆缺参考文本拒绝",
                 lambda: f.enroll_voice_clone("小满", ref["asset_id"], "",
                                              authorization="self"))
    img_asset = f.assets.add_bytes(b"not-audio", kind="image",
                                   filename="x.png", mime="image/png")
    expect_error("克隆参考非音频拒绝",
                 lambda: f.enroll_voice_clone("小满", img_asset["id"],
                                              "文本", authorization="self"))
    enrolled = f.enroll_voice_clone(
        "小满", ref["asset_id"], "明年平安夜，还在这儿等我。",
        authorization="fictional", provider_type="mock",
        age="20岁出头女生", pitch="中高音", pace="偏慢",
        accent="普通话", emotion_baseline="克制温柔")
    v = enrolled["locked"]
    check("克隆 enroll 锁定 voice_id", v["voice_id"].startswith("mockvoice_")
          and v["authorization"] == "fictional"
          and v["reference_text"].startswith("明年平安夜"))
    check("声音拼词", f.voice_prompt_text("小满").startswith("[声音：小满]")
          and "中高音" in f.voice_prompt_text("小满"))
    with_voice = f.compose_shot_prompt_with_voice(shots[1]["id"])
    check("实例化拼入声音描述", with_voice["include_voice"]
          and "[声音：小满]" in with_voice["prompt"])
    no_voice = f.compose_shot_prompt_with_voice(shots[1]["id"],
                                                include_voice=False)
    check("声音拼词可关闭", "[声音：" not in no_voice["prompt"])
    tts = f.synthesize_dialogue("小满", "明年平安夜，还在这儿。", emotion="温柔")
    check("克隆合成对白入资产库", tts["mock"] and tts["asset_id"]
          and Path(tts["path"]).exists())
    plan = f.dialogue_tts_plan(pid, 1)
    check("对白轨计划锁定/原声分流",
          any(p["mode"] == "tts_locked_voice" for p in plan)
          and any(p["mode"] == "keep_generated_audio" for p in plan))
    relocked = f.lock_voice("小满", voice_id="fixed-voice-2",
                            tts_provider="cloud_tts")
    check("声音换版历史", relocked["locked"]["version"] == 2
          and relocked["history"][0]["status"] == "superseded")
    expect_error("无锁定档案合成拒绝",
                 lambda: f.synthesize_dialogue("不存在的人", "你好"))

    # 2 封面：两档尺寸/入资产/来源清单/抽帧底图
    cover = f.make_cover(pid, 1, subtitle="平安夜的等待",
                         generated_prompt="冬夜便利店门口红苹果")
    check("竖屏封面 1080x1920", (cover["width"], cover["height"]) == (1080, 1920)
          and cover["background_source"].startswith("image-channel-mock"))
    from PIL import Image
    check("封面文件真实尺寸",
          Image.open(cover["path"]).size == (1080, 1920))
    square = f.make_cover(pid, 1, size_name="square_1_1")
    check("方图封面占位标注", (square["width"], square["height"]) == (1080, 1080)
          and "占位" in square["background_source"])
    check("封面清单关联集", len(f.list_covers(pid, 1)) == 2)
    expect_error("封面尺寸枚举校验",
                 lambda: f.make_cover(pid, 1, size_name="wide"))

    # 3 提示词包：导出/回读/篡改检出
    pack = f.export_prompt_pack(pid, 1, str(tmp / "packs"))
    check("提示词包导出校验通过", pack["validation"]["ok"]
          and pack["shots"] == 6
          and Path(pack["markdown_path"]).exists())
    data = json.loads(Path(pack["json_path"]).read_text(encoding="utf-8"))
    check("提示词包字段齐全", data["shots"][0]["prompt_entry"]["prompt"]
          and data["shots"][0]["scene_card"]["name"] == "便利店门口夜景"
          and "dialogue_tts_plan" in data and "gates" in data)
    md = Path(pack["markdown_path"]).read_text(encoding="utf-8")
    check("提示词包 Markdown 内容", "提示词包" in md and "场景卡" in md)
    data["shots"][0]["description"] = "篡改"
    Path(pack["json_path"]).write_text(json.dumps(data, ensure_ascii=False),
                                       encoding="utf-8")
    check("提示词包篡改检出",
          not f.validate_prompt_pack(pack["json_path"])["ok"])

    # 4 素材导入：类型校验/去重/授权/项目关联
    img_path = tmp / "prop.png"
    Image.new("RGB", (64, 64), (200, 40, 40)).save(img_path)
    media = f.import_media(img_path, tags="道具", license="commercial",
                           project_id=pid)
    check("素材导入", media["kind"] == "image"
          and media["license_label"] == "可商用")
    again = f.import_media(img_path, license="commercial", project_id=pid)
    check("素材 sha256 去重", again["deduplicated"]
          and again["asset_id"] == media["asset_id"])
    bad = tmp / "x.exe"
    bad.write_bytes(b"MZ")
    expect_error("不支持类型拒绝", lambda: f.import_media(bad))
    expect_error("授权枚举校验",
                 lambda: f.import_media(img_path, license="free"))
    expect_error("kind 不一致拒绝",
                 lambda: f.import_media(img_path, kind="audio"))
    check("素材按项目列表", len(f.list_media(project_id=pid)) >= 3)

    # 5 待确认指派：创建/逾期/门衔接/拍板防重复
    todo = f.create_todo("确认出片口型", assignee="Alejandro", project_id=pid,
                         episode=1, gate="release",
                         due_at=time.time() + 3600)
    check("指派创建+门衔接", todo["status"] == "pending"
          and todo["gate_label"] == "出片确认")
    f.create_todo("确认定妆", assignee="和避", project_id=pid, episode=1,
                  gate="look", due_at=time.time() - 60)
    listing = f.list_todos(project_id=pid)
    check("待办逾期标记", listing["pending"] == 2 and listing["overdue"] == 1
          and len(listing["gate_assignees"]) == 2
          and all(g["gate_status"] == "pending"
                  for g in listing["gate_assignees"]))
    decided = f.decide_todo(todo["id"], "approved", note="口型没问题")
    check("指派拍板", decided["status"] == "approved")
    expect_error("重复拍板拒绝", lambda: f.decide_todo(todo["id"], "approved"))
    check("按指派人筛选",
          len(f.list_todos(assignee="和避")["todos"]) == 1)

    # MCP 新工具（10 -> 14）
    check("MCP 工具数 14", len(TOOLS) == 14)
    tools = SchedulerTools(str(prompt_db), str(tmp / "orch.db"),
                           str(tmp / "assets"), str(tmp / "channels.db"),
                           None, str(tmp / "compose"),
                           str(tmp / "features.db"))
    out = tools.call("scene_card", {"action": "create", "name": "货架通道",
                                    "location": "便利店内", "lighting": "暖黄顶灯"})
    check("MCP scene_card create", out["created_new"])
    out = tools.call("scene_card", {"action": "lock", "name": "货架通道",
                                    "placeholder": True})
    check("MCP scene_card lock 占位标注", out["locked"]["version"] == 1
          and out["placeholder"])
    out = tools.call("scene_card", {"action": "bind", "name": "货架通道",
                                    "shot_id": shots[2]["id"]})
    check("MCP scene_card bind", out["scene_version"] == 1)
    out = tools.call("make_cover", {"project_id": pid, "episode": 1,
                                    "generated_prompt": "便利店夜景"})
    check("MCP make_cover", (out["width"], out["height"]) == (1080, 1920))
    out = tools.call("export_prompt_pack",
                     {"project_id": pid, "episode": 1,
                      "out_dir": str(tmp / "packs2")})
    check("MCP export_prompt_pack", out["validation"]["ok"])
    out = tools.call("list_todos", {"project_id": pid})
    check("MCP list_todos", out["pending"] == 1 and out["overdue"] == 1)
    try:
        tools.call("scene_card", {"action": "lock", "name": "货架通道"})
        raise AssertionError("lock 无 asset 应报错")
    except ToolError as e:
        check("MCP scene_card lock 缺资产拒绝", e.category == "invalid_params")

    print(f"\n{len(PASS)}/{len(PASS)} passed")
    results = HERE / "results"
    results.mkdir(exist_ok=True)
    (results / "test-output.txt").write_text(
        "\n".join(f"ok {n}" for n in PASS)
        + f"\n{len(PASS)}/{len(PASS)} passed\n", encoding="utf-8")


if __name__ == "__main__":
    main()
