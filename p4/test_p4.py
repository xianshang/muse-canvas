#!/usr/bin/env python3
"""P4 tests: schedule math, subtitles, license gate, mix filter, real render."""
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from audio_library import AudioLibrary, LicenseError  # noqa: E402
from compose import (build_mix_filter, build_srt, compute_schedule,  # noqa: E402
                     probe, render)
from speech import MockASR, MockTTS, align_cues  # noqa: E402

PASS = FAIL = 0


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"PASS {name}")
    else:
        FAIL += 1
        print(f"FAIL {name} {detail}")


def clip(dur, trans="cut", td=0.5, dialogue=""):
    return {"path": "x.mp4", "in": 0.0, "out": dur, "dialogue": dialogue,
            "transition_to_next": trans, "transition_duration": td}


# --- schedule math ---
sched, total = compute_schedule([clip(3), clip(3), clip(3)])
check("cut 总时长=9", total == 9.0 and sched[2]["start"] == 6.0, str(sched))
sched, total = compute_schedule([clip(3, "xfade"), clip(3, "xfade"),
                                 clip(3)])
check("xfade 总时长=8", total == 8.0 and sched[1]["start"] == 2.5
      and sched[2]["start"] == 5.0, str(sched))
sched, total = compute_schedule([{"path": "x", "in": 1.0, "out": 4.0,
                                  "transition_to_next": "cut"}])
check("裁剪入出点时长=3", total == 3.0)
try:
    compute_schedule([clip(1, "xfade", td=1.0), clip(3)])
    check("转场>=镜头时长被拒", False)
except ValueError:
    check("转场>=镜头时长被拒", True)

# --- subtitles ---
clips = [clip(3, dialogue="第一句"), clip(3, dialogue=""),
         clip(3, "xfade", dialogue="第三句")]
sched, _ = compute_schedule(clips)
srt = build_srt(clips, sched)
check("字幕跳过空台词", srt.count("-->") == 2, srt)
check("字幕时间轴对齐", "00:00:00,100 --> 00:00:02,900" in srt
      and "00:00:06,100" in srt, srt)

# --- license gate ---
with tempfile.TemporaryDirectory() as td:
    lib = AudioLibrary(Path(td) / "audio")
    ok = lib.add_bytes(b"bgm-ok", "bgm", title="ok", license="commercial")
    unk = lib.add_bytes(b"bgm-unk", "bgm", title="unk", license="unknown")
    per = lib.add_bytes(b"bgm-per", "bgm", title="per", license="personal")
    att = lib.add_bytes(b"bgm-att", "bgm", title="att",
                        license="attribution", attribution="作者甲")
    dup = lib.add_bytes(b"bgm-ok", "bgm", title="ok2", license="commercial")
    check("音源去重", dup["deduplicated"] and dup["id"] == ok["id"])
    rep = lib.check_export([ok["id"], att["id"]], commercial=True,
                           strict=True)
    check("商用+署名放行并产出署名清单",
          not rep["violations"] and len(rep["attributions"]) == 1)
    try:
        lib.check_export([unk["id"]], commercial=True, strict=True)
        check("未知授权商用严格模式拦截", False)
    except LicenseError:
        check("未知授权商用严格模式拦截", True)
    try:
        lib.check_export([per["id"]], commercial=True, strict=True)
        check("仅个人授权商用拦截", False)
    except LicenseError:
        check("仅个人授权商用拦截", True)
    rep = lib.check_export([unk["id"]], commercial=True, strict=False)
    check("非严格模式违规转警告清单", len(rep["violations"]) == 1)
    rep = lib.check_export([unk["id"]], commercial=False, strict=True)
    check("非商用未知授权只警告", len(rep["warnings"]) == 1
          and not rep["violations"])

# --- mix filter ---
f, out = build_mix_filter("ax2", "bgm", ["sfx0"], 17.0, {"ducking": True})
check("混音含 ducking sidechain", "sidechaincompress" in f and out == "aout")
check("混音含 loudnorm", "loudnorm" in f)
f, _ = build_mix_filter("ax2", None, [], 9.0, {})
check("无BGM时仍归一响度", "loudnorm" in f and "sidechain" not in f)

# --- speech mocks ---
with tempfile.TemporaryDirectory() as td:
    tts = MockTTS().synthesize("平安果给你", Path(td) / "t.wav")
    check("mock TTS 占位音轨", Path(tts["path"]).exists()
          and "not real speech" in tts["provider"])
    cues = MockASR().transcribe("x.wav", hints=["第一句台词", "第二句"])
    aligned = align_cues(cues, [{"start": 0, "duration": 3},
                                {"start": 3, "duration": 3}])
    check("mock ASR+对齐", len(aligned) == 2 and aligned[1]["start"] >= 3)

# --- real small render + ffprobe ---
with tempfile.TemporaryDirectory() as td:
    td = Path(td)
    paths = []
    for i, color in enumerate(["0x334455", "0x553344"]):
        p = td / f"c{i}.mp4"
        subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                        "-threads", "2", "-f", "lavfi", "-i",
                        f"color=c={color}:s=270x480:r=30:d=3",
                        "-f", "lavfi", "-i",
                        "sine=frequency=440:sample_rate=48000:d=3",
                        "-af", "volume=0.2", "-c:v", "libx264",
                        "-preset", "veryfast", "-c:a", "aac", "-shortest",
                        str(p)], check=True)
        paths.append(p)
    tl = {"title": "test", "clips": [
        {"path": str(paths[0]), "in": 0, "out": 2.0, "dialogue": "你好",
         "transition_to_next": "xfade", "transition_duration": 0.5},
        {"path": str(paths[1]), "in": 0, "out": 2.0, "dialogue": "世界",
         "transition_to_next": "cut"}],
        "audio": {}}
    out = td / "out.mp4"
    manifest = render(tl, out, preset="preview", subtitle_mode="soft",
                      work_dir=td)
    info = probe(out)
    check("成片时长≈3.5s", abs(info["duration"] - 3.5) < 0.35, str(info))
    check("成片分辨率 540x960", (info["width"], info["height"]) == (540, 960))
    check("成片有音轨 48k", info["audio_codec"] == "aac"
          and info["sample_rate"] == 48000)
    check("成片软字幕轨", info["subtitle_streams"] == 1)
    check("manifest 来源清单", len(manifest["clips"]) == 2
          and manifest["ffmpeg"].startswith("ffmpeg"))

print(f"\n{PASS} passed, {FAIL} failed")
sys.exit(1 if FAIL else 0)
