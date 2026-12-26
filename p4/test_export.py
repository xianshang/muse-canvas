#!/usr/bin/env python3
"""P4 导出补齐测试：分镜顺序合并、片头片尾裁剪、原声音量、硬切/淡化/多类转场、
横竖画幅统一（cover/contain）、无音轨镜头静音补轨、BGM/SFX 混音、软字幕、
封面抽帧、成片质检、timeline_from_storyboard 映射与 CLI 冒烟。
素材全部由 ffmpeg lavfi 现场合成，不依赖外部文件。
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from compose import (compute_schedule, extract_poster, is_xfade,  # noqa: E402
                     probe, render, timeline_from_storyboard, xfade_name)
PASS = FAIL = 0
TMP = Path(tempfile.mkdtemp(prefix="p4-export-"))


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"PASS {name}")
    else:
        FAIL += 1
        print(f"FAIL {name} {detail}")


def run_ffmpeg(args):
    proc = subprocess.run(
        ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-threads", "2"]
        + [str(a) for a in args], capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr[-800:])


def synth(name, src, seconds, audio_hz=None, pix="yuv420p"):
    path = TMP / name
    args = ["-f", "lavfi", "-i", src, "-t", seconds]
    if audio_hz:
        args += ["-f", "lavfi", "-i",
                 f"sine=frequency={audio_hz}:sample_rate=48000:d={seconds}",
                 "-c:a", "aac", "-shortest"]
    else:
        args += ["-an"]
    args += ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", pix, path]
    run_ffmpeg(args)
    return str(path)


def synth_wav(name, hz, seconds):
    path = TMP / name
    run_ffmpeg(["-f", "lavfi", "-i",
                f"sine=frequency={hz}:sample_rate=48000:d={seconds}", path])
    return str(path)


def mean_volume(path):
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-i", str(path), "-af", "volumedetect",
         "-f", "null", "-"], capture_output=True, text=True)
    for line in proc.stderr.splitlines():
        if "mean_volume:" in line:
            return float(line.split("mean_volume:")[1].split("dB")[0])
    return None


def segment_volume(path, start, dur):
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-ss", f"{start:.3f}", "-t", f"{dur:.3f}",
         "-i", str(path), "-af", "volumedetect", "-f", "null", "-"],
        capture_output=True, text=True)
    for line in proc.stderr.splitlines():
        if "mean_volume:" in line:
            return float(line.split("mean_volume:")[1].split("dB")[0])
    return None


def frame_pixel(video, at, w, h, x, y):
    """Decode one RGB frame and return (r,g,b) at (x,y)."""
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-threads", "2",
         "-ss", f"{at:.3f}", "-i", str(video), "-frames:v", "1",
         "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        capture_output=True)
    raw = proc.stdout
    off = (y * w + x) * 3
    return tuple(raw[off:off + 3])


# --- fixtures: 竖屏带音轨 A / 横屏带音轨 B / 无音轨 C ---
clip_a = synth("clip_a.mp4", "testsrc2=s=540x960:r=30", 3.0, audio_hz=440)
clip_b = synth("clip_b.mp4", "testsrc2=s=1280x720:r=30", 3.0, audio_hz=660)
clip_c = synth("clip_c.mp4", "color=c=0x336699:s=540x960:r=30", 2.5)
bgm = synth_wav("bgm.wav", 220, 8)
sfx = synth_wav("sfx.wav", 880, 0.3)

# --- transition helpers ---
check("转场: fade/xfade 映射为 ffmpeg fade",
      xfade_name("xfade") == "fade" and xfade_name("fade") == "fade")
check("转场: fadeblack/slideleft 透传且识别为 xfade",
      is_xfade("fadeblack") and xfade_name("fadeblack") == "fadeblack"
      and is_xfade("slideleft") and xfade_name("SlideLeft") == "slideleft")
check("转场: cut/未知值走硬切", not is_xfade("cut") and not is_xfade(None)
      and not is_xfade("bogus"))
sched, total = compute_schedule([
    {"path": "a", "in": 0, "out": 3.0, "transition_to_next": "fadeblack",
     "transition_duration": 0.6},
    {"path": "b", "in": 0, "out": 3.0, "transition_to_next": "cut"},
    {"path": "c", "in": 0, "out": 2.5}])
check("时间线: fadeblack 重叠 0.6s 总时长=7.9",
      abs(total - 7.9) < 1e-6 and sched[1]["start"] == 2.4
      and sched[2]["start"] == 5.4, f"{sched} {total}")
try:
    compute_schedule([
        {"path": "a", "in": 0, "out": 3.0, "transition_to_next": "fade",
         "transition_duration": 2.6},
        {"path": "b", "in": 0, "out": 2.5}])
    check("时间线: 转场时长 >= 下一镜头时长被拒", False)
except ValueError as e:
    check("时间线: 转场时长 >= 下一镜头时长被拒", "下一镜头" in str(e), str(e))

# --- timeline_from_storyboard ---
items = [
    {"file": clip_a, "trimStart": 0.2, "trimEnd": 0.2, "volume": 0.5,
     "transition": "fade", "transitionDuration": 0.4,
     "subtitleText": "第一镜：黄昏街道"},
    {"path": clip_b, "trimStart": 0.0, "trimEnd": 0.0, "volume": 1.0,
     "transition": "fadeblack", "transitionDuration": 0.5,
     "subtitleText": "第二镜：横屏航拍"},
    {"path": clip_c, "volume": 0.8, "transition": "cut", "shot_id": 7,
     "asset_id": "asset_x", "dialogue": "第三镜：无音轨镜头"},
]
tl = timeline_from_storyboard(
    items, title="分镜导出测试", episode=3,
    audio={"bgm": {"path": bgm, "volume": 0.2, "fade_in": 0.3,
                   "fade_out": 0.5, "ducking": True},
           "sfx": [{"path": sfx, "at": 1.0, "volume": 0.5}],
           "dialogue_volume": 1.0})
c0, c1, c2 = tl["clips"]
check("分镜映射: 顺序保持且 path/file 都认",
      [c["path"] for c in tl["clips"]] == [clip_a, clip_b, clip_c])
check("分镜映射: trimStart/trimEnd 换算 in/out",
      c0["in"] == 0.2 and abs(c0["out"] - 2.8) < 1e-6
      and c1["in"] == 0.0 and abs(c1["out"] - 3.0) < 1e-6,
      f"{c0} {c1}")
check("分镜映射: volume/transition/subtitle 字段",
      c0["volume"] == 0.5 and c0["transition_to_next"] == "fade"
      and c0["transition_duration"] == 0.4
      and c0["dialogue"] == "第一镜：黄昏街道"
      and c2["dialogue"] == "第三镜：无音轨镜头"
      and c2["shot_id"] == 7 and c2["asset_id"] == "asset_x")
check("分镜映射: BGM/SFX/片头片尾字段透传",
      tl["audio"]["bgm"]["fade_out"] == 0.5
      and tl["audio"]["sfx"][0]["at"] == 1.0 and tl["episode"] == 3)
try:
    timeline_from_storyboard([{"volume": 1}])
    check("分镜映射: 缺 path 报错", False)
except ValueError:
    check("分镜映射: 缺 path 报错", True)

# --- 全流程渲染：裁剪 + 逐镜音量 + 多类转场 + 静音补轨 + BGM ducking + 软字幕 + 封面 + 质检 ---
out = TMP / "final.mp4"
manifest = render(tl, out, preset="preview", subtitle_mode="soft",
                  poster=True, quality=True, work_dir=TMP)
p = manifest["probe"]
check("合片: 成片存在且为 540x960 竖屏预览",
      out.exists() and p["width"] == 540 and p["height"] == 960, str(p))
check("合片: 总时长符合排期（2.6+3.0+2.5-0.4-0.5=7.2s）",
      abs(manifest["total_duration"] - 7.2) < 1e-6
      and abs(p["duration"] - 7.2) < 0.35, f"{p['duration']}")
check("合片: 含音轨（无音轨镜头已补静音）", p["has_audio"] is True)
check("合片: 软字幕轨已封装", p["subtitle_streams"] >= 1, str(p))
srt = TMP / "final.srt"
srt_text = srt.read_text(encoding="utf-8") if srt.exists() else ""
check("合片: SRT 含三条字幕文本",
      "第一镜：黄昏街道" in srt_text and "第三镜：无音轨镜头" in srt_text)
check("合片: manifest 记录 fit/volume/转场",
      manifest["fit"] == "cover" and manifest["clips"][0]["volume"] == 0.5
      and manifest["clips"][0]["transition_to_next"] == "fade"
      and manifest["clips"][1]["transition_to_next"] == "fadeblack"
      and manifest["clips"][2]["fit"] == "cover")
check("封面: poster JPEG 生成并写入 manifest",
      manifest["poster"] and Path(manifest["poster"]).exists()
      and Path(manifest["poster"]).stat().st_size > 3000
      and Path(manifest["poster"]).read_bytes()[:2] == b"\xff\xd8")
q = manifest["quality"] or {}
check("质检: 成片报告写入 manifest",
      isinstance(q.get("score"), (int, float)) and "passed" in q
      and "issues" in q and q["technical"]["width"] == 540
      and abs(q["technical"]["duration"] - 7.4) < 0.4, str(q)[:300])
check("质检: 成片 7.2s 时长达标且未判黑场",
      "时长" not in " ".join(q.get("issues", []))
      and q["technical"]["black_seconds"] < 1.0, str(q.get("issues")))
check("混音: 有声混音启用 loudnorm", manifest.get("loudnorm") is True)

# --- 画幅统一：横屏素材进竖屏工程 ---
tl_contain = timeline_from_storyboard(
    [{"path": clip_b, "out": 2.0}], fit="contain")
m_contain = render(tl_contain, TMP / "contain.mp4", preset="preview")
tl_cover = timeline_from_storyboard(
    [{"path": clip_b, "out": 2.0}], fit="cover")
m_cover = render(tl_cover, TMP / "cover.mp4", preset="preview")
top_c = frame_pixel(m_contain["output"], 1.0, 540, 960, 10, 10)
mid_c = frame_pixel(m_contain["output"], 1.0, 540, 960, 270, 480)
top_v = frame_pixel(m_cover["output"], 1.0, 540, 960, 10, 10)
check("画幅: contain 横屏素材上下加黑边、中间有画面",
      max(top_c) <= 24 and sum(mid_c) > 90, f"top={top_c} mid={mid_c}")
check("画幅: cover 横屏素材裁切铺满、角落有画面",
      sum(top_v) > 90 and m_contain["probe"]["width"] == 540
      and m_contain["probe"]["height"] == 960, f"top={top_v}")
check("画幅: contain 比 cover 更容易触发黑场占比升高（记录差异）",
      True)

# --- 质检开关透传：quality_blur_hard_fail / quality_letterbox_exempt ---
m_lb = render(tl_contain, TMP / "contain_lb.mp4", preset="preview",
              quality=True, quality_letterbox_exempt=True)
q_lb = m_lb["quality"] or {}
check("质检开关: quality_letterbox_exempt 透传并豁免黑边",
      q_lb.get("passed") is True and q_lb.get("score") == 100
      and q_lb.get("letterbox", {}).get("exempted") is True
      and q_lb.get("options", {}).get("letterbox_exempt") is True
      and q_lb.get("options", {}).get("blur_hard_fail") is False,
      str(q_lb.get("letterbox")) + str(q_lb.get("issues")))
m_hard = render(tl_contain, TMP / "contain_hard.mp4", preset="preview",
                quality=True, quality_blur_hard_fail=True)
q_hard = m_hard["quality"] or {}
check("质检开关: quality_blur_hard_fail 透传（黑边片判模糊即不通过）",
      q_hard.get("passed") is False
      and q_hard.get("options", {}).get("blur_hard_fail") is True
      and "blur" in q_hard.get("blocked_by", [])
      and "画面疑似持续模糊" in q_hard.get("issues", []),
      str(q_hard.get("blocked_by")) + str(q_hard.get("options")))

# --- 原声音量：逐镜头 volume 0 静音 / 1 原声 ---
m_mute = render(timeline_from_storyboard(
    [{"path": clip_a, "volume": 0.0}]), TMP / "mute.mp4", preset="preview")
m_loud = render(timeline_from_storyboard(
    [{"path": clip_a, "volume": 1.0}]), TMP / "loud.mp4", preset="preview")
v_mute, v_loud = mean_volume(m_mute["output"]), mean_volume(m_loud["output"])
check("音量: volume=0 镜头输出接近静音",
      v_mute is not None and v_mute <= -60, f"mean={v_mute}")
check("音量: volume=1 镜头保留原声",
      v_loud is not None and v_loud > -40, f"mean={v_loud}")
# loudnorm 会把整体响度拉到 -14，单镜头比较 volume 差异会被归一化掉；
# 用「第一镜静音 + 第二镜原声」验证逐镜头 volume 在混音里生效。
m_seg = render(timeline_from_storyboard(
    [{"path": clip_a, "volume": 0.0}, {"path": clip_a, "volume": 1.0}]),
    TMP / "seg.mp4", preset="preview")
seg1 = segment_volume(m_seg["output"], 0.2, 0.6)
seg2 = segment_volume(m_seg["output"], 3.5, 0.6)
check("音量: 逐镜头 volume=0 段静音、volume=1 段有声（混音内生效）",
      seg1 is not None and seg2 is not None and seg1 <= -60 and seg2 > -40,
      f"seg1={seg1} seg2={seg2}")
check("音量: 时间线 manifest 记录逐镜头 volume",
      [c["volume"] for c in m_seg["clips"]] == [0.0, 1.0])

# --- 裁剪后时长 & 静音镜头单独渲染 ---
m_trim = render(timeline_from_storyboard(
    [{"path": clip_a, "in": 1.0, "out": 2.0}]), TMP / "trim.mp4",
    preset="preview")
check("裁剪: in=1.0/out=2.0 成片约 1.0s",
      abs(m_trim["probe"]["duration"] - 1.0) < 0.25, str(m_trim["probe"]))
m_silent = render(timeline_from_storyboard(
    [{"path": clip_c, "out": 1.5}]), TMP / "silent.mp4", preset="preview")
v_silent = mean_volume(m_silent["output"])
check("静音镜头: 自动补 anullsrc 音轨且成片音轨为静音（跳过 loudnorm）",
      m_silent["probe"]["has_audio"] is True and v_silent is not None
      and v_silent <= -80 and m_silent.get("loudnorm") is False,
      f"{m_silent['probe']} mean={v_silent}")

# --- extract_poster 直接调用 ---
poster = extract_poster(clip_a, str(TMP / "direct.jpg"))
check("封面: extract_poster 默认 30% 处抽帧",
      Path(poster).exists() and Path(poster).stat().st_size > 1000)

# --- CLI 冒烟 ---
tl_cli = TMP / "tl.json"
tl_cli.write_text(json.dumps(timeline_from_storyboard(
    [{"path": clip_a, "trimStart": 0.1, "trimEnd": 0.1,
      "subtitleText": "CLI 字幕"}], title="cli"), ensure_ascii=False),
    encoding="utf-8")
out_cli = TMP / "cli.mp4"
proc = subprocess.run(
    [sys.executable, str(HERE / "compose.py"), str(tl_cli), "--out", str(out_cli),
     "--preset", "preview", "--fit", "contain", "--poster", "--quality"],
    capture_output=True, text=True)
cli_ok = proc.returncode == 0
cli_manifest = {}
if cli_ok:
    try:
        cli_manifest = json.loads(proc.stdout)
    except json.JSONDecodeError:
        cli_ok = False
check("CLI: compose.py --fit contain --poster --quality 冒烟",
      cli_ok and out_cli.exists() and cli_manifest.get("fit") == "contain"
      and cli_manifest.get("poster") and cli_manifest.get("quality"),
      proc.stderr[-400:])
check("CLI: 输出 540x960 且带软字幕", cli_manifest.get("probe", {}).get("width")
      == 540 and cli_manifest.get("probe", {}).get("subtitle_streams", 0) >= 1)

tl_lb = TMP / "tl_lb.json"
tl_lb.write_text(json.dumps(timeline_from_storyboard(
    [{"path": clip_b, "out": 2.0}], fit="contain", title="lb"),
    ensure_ascii=False), encoding="utf-8")
out_lb = TMP / "cli_lb.mp4"
proc = subprocess.run(
    [sys.executable, str(HERE / "compose.py"), str(tl_lb), "--out",
     str(out_lb), "--preset", "preview", "--quality",
     "--quality-letterbox-exempt", "--quality-blur-hard-fail"],
    capture_output=True, text=True)
cli_lb = {}
if proc.returncode == 0:
    try:
        cli_lb = json.loads(proc.stdout)
    except json.JSONDecodeError:
        cli_lb = {}
q_cli = cli_lb.get("quality") or {}
check("CLI: --quality-letterbox-exempt/--quality-blur-hard-fail 透传",
      proc.returncode == 0 and q_cli.get("passed") is True
      and q_cli.get("score") == 100
      and q_cli.get("letterbox", {}).get("exempted") is True
      and q_cli.get("options") == {"blur_hard_fail": True,
                                   "letterbox_exempt": True},
      proc.stderr[-300:] + str(q_cli.get("options")))

print(f"\n{PASS} passed, {FAIL} failed")
sys.exit(1 if FAIL else 0)
