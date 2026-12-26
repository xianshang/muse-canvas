#!/usr/bin/env python3
"""P4 视频质检：FFmpeg 抽帧统计 + 0–100 评分，纯标准库实现。

移植自 reelgraph-studio/server/src/canvasQuality.js（analyzeVideoQuality）：
- ffmpeg 以 2fps 抽灰度帧（宽 160）到内存，纯 Python 统计每帧平均亮度、
  对比度（标准差）、边缘能量（相邻像素差的归一化均值）、帧间运动量、
  暗帧（均值<22）/亮帧（均值>235）占比；
- 另跑一遍 blackdetect + freezedetect 拿黑场秒数与静帧秒数；
- 按规则扣分：时长不足预期 80%（-25）、短边<480（-10）、大面积黑场或
  过暗（-20）、过曝（-15）、对比度低（-12）、模糊（-15）、静帧/动作停滞（-20）；
  score = 100 - 扣分，>= threshold（默认 75）通过。
- 模糊默认按帧判：逐帧算边缘能量，单帧低于 min_edge_energy 记一帧「偏糊」，
  偏糊帧占比 blur_ratio 达到 max_blur_ratio（默认 0.5，柔焦风格 0.7）才判模糊，
  单个运动镜头或虚焦背景不会把整条拉下水；采样帧不足 3 帧时退回全片平均判定。
- 两个默认关闭的可选开关：blur_hard_fail（判模糊即不通过，分数仍按规则扣 15，
  报告 blocked_by 标 "blur"）；letterbox_exempt（先检测并裁掉上下/左右纯黑边，
  再在有效画面上统计，报告带 letterbox 信息；全黑片或有效区 < 25% 不豁免）。
- 阈值可按摄影风格 style_id / 镜头配方 shot_id 放宽（暗调夜景不误判黑场，
  柔焦风格不误判模糊，稳定机位特写不误判静帧），与 reelgraph 的
  resolveThresholds 同一套规则。

人脸漂移检查是可插拔接口 IdentityChecker：默认 NullIdentityChecker 直接
标注 unavailable 并跳过，不参与打分；接入视觉模型时实现 check() 返回
{"available": True, "face_similarity": 0–100, "identity_drift": bool,
"issues": [...]}，综合分按 技术分*0.45 + 人脸分*0.55 加权（同 reelgraph）。

CLI：
  python3 p4/quality.py video.mp4 [--threshold 75] [--expected-duration 10]
      [--style noir_moody] [--shot stable] [--identity] [--frames-dir DIR]
      [--blur-hard-fail] [--letterbox-exempt] [--out report.json]
退出码：0 通过，1 未通过（--no-fail-exit 可关闭）。
"""
import argparse
import base64
import json
import math
import re
import subprocess
import sys
import time
from pathlib import Path

DEFAULT_THRESHOLD = 75
SAMPLE_WIDTH = 160
SAMPLE_FPS = 2
MIN_BLUR_FRAMES = 3          # fewer sampled frames -> average-based blur rule
DEFAULT_MAX_BLUR_RATIO = 0.5
LETTERBOX_LUMA = 20.0        # row/col mean luma below this counts as bar
LETTERBOX_CONTENT_JUMP = 35.0  # first non-bar row/col must be real picture
LETTERBOX_MIN_EFFECTIVE = 0.25  # smaller effective area is never exempted
_SQUARES = [i * i for i in range(256)]

# 与 reelgraph resolveThresholds 一致的风格/镜头宽容表
DARK_TOLERANT_STYLES = {"noir_moody", "cyber_neon", "cinematic_film",
                        "found_footage", "retro_8mm", "retro_vhs"}
SOFT_TEXTURE_STYLES = {"chinese_ink", "vintage_polaroid", "healing_nature",
                       "retro_8mm", "retro_vhs"}
STATIC_TOLERANT_STYLES = {"vintage_polaroid", "found_footage", "chinese_ink",
                          "commercial_product", "commercial_beauty"}
STATIC_TOLERANT_SHOTS = {"stable", "macro", "classic_three"}


def clamp(value, lo, hi):
    return max(lo, min(hi, value))


def _round(value, digits=1):
    return round(float(value), digits)


# --------------------------------------------------------------------------
# ffmpeg / ffprobe helpers
# --------------------------------------------------------------------------
def probe_video(path):
    """Minimal ffprobe: duration / size / codecs / fps / has_audio."""
    out = subprocess.run(
        ["ffprobe", "-v", "quiet", "-print_format", "json",
         "-show_format", "-show_streams", str(path)],
        capture_output=True, text=True)
    data = json.loads(out.stdout or "{}")
    streams = data.get("streams", [])
    video = next((s for s in streams if s["codec_type"] == "video"), {})
    audio = next((s for s in streams if s["codec_type"] == "audio"), {})
    fps = None
    rate = video.get("r_frame_rate") or ""
    if "/" in rate:
        num, den = rate.split("/", 1)
        try:
            fps = _round(float(num) / float(den), 2) if float(den) else None
        except ValueError:
            fps = None
    duration = float(data.get("format", {}).get("duration")
                     or video.get("duration") or 0)
    return {
        "duration": duration,
        "width": video.get("width") or 0,
        "height": video.get("height") or 0,
        "fps": fps,
        "video_codec": video.get("codec_name"),
        "audio_codec": audio.get("codec_name"),
        "has_audio": bool(audio),
        "size": int(data.get("format", {}).get("size") or 0),
    }


def _ffmpeg(args, timeout=600):
    """Run ffmpeg (2 threads, like the rest of P4), return (stdout, stderr)."""
    cmd = ["ffmpeg", "-threads", "2"] + [str(a) for a in args]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=timeout)
    except FileNotFoundError as e:
        raise RuntimeError("未找到 ffmpeg，请确认已安装并在 PATH 中") from e
    stderr = proc.stderr.decode("utf-8", "replace")
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg 处理失败：{stderr.strip()[-800:]}")
    return proc.stdout, stderr


# --------------------------------------------------------------------------
# frame statistics (pure Python port of canvasQuality.frameStatistics)
# --------------------------------------------------------------------------
def frame_statistics(raw, width, height, crop=None):
    """Statistics over raw 8-bit grayscale frames (width*height each).

    crop=(x0, y0, x1, y1) restricts every frame to a sub-region (used to drop
    letterbox bars before scoring). Per-frame edge energies are returned in
    "edge_energies" so callers can apply the per-frame blur rule.
    """
    width, height = int(width), int(height)
    frame_size = width * height
    frame_count = len(raw) // frame_size if frame_size else 0
    if crop is None:
        x0, y0, x1, y1 = 0, 0, width, height
    else:
        x0 = max(0, min(width, int(crop[0])))
        y0 = max(0, min(height, int(crop[1])))
        x1 = max(0, min(width, int(crop[2])))
        y1 = max(0, min(height, int(crop[3])))
    cw, ch = x1 - x0, y1 - y0
    if not frame_count or cw < 2 or ch < 2:
        return None
    region_size = cw * ch
    edge_norm = max(1, region_size * 2 - cw - ch)
    total_mean = total_contrast = total_edges = total_motion = 0.0
    dark = bright = 0
    edge_energies = []
    prev = None
    get_sq = _SQUARES.__getitem__
    for index in range(frame_count):
        frame = raw[index * frame_size:(index + 1) * frame_size]
        if crop is None:
            region = frame
        else:
            region = b"".join(frame[r * width + x0:r * width + x1]
                              for r in range(y0, y1))
        total = sum(region)
        mean = total / region_size
        square = sum(map(get_sq, region))
        contrast = math.sqrt(max(0.0, square / region_size - mean * mean))
        edges = 0
        for row_no in range(ch):
            row_start = row_no * cw
            row = region[row_start:row_start + cw]
            edges += sum(abs(a - b) for a, b in zip(row, row[1:]))
            if row_no:
                up = region[row_start - cw:row_start]
                edges += sum(abs(a - b) for a, b in zip(row, up))
        edge = edges / edge_norm
        edge_energies.append(_round(edge, 2))
        if prev is not None:
            motion = sum(abs(a - b) for a, b in zip(region, prev))
            total_motion += motion / region_size
        total_mean += mean
        total_contrast += contrast
        total_edges += edge
        if mean < 22:
            dark += 1
        if mean > 235:
            bright += 1
        prev = region
    return {
        "frame_count": frame_count,
        "mean_luma": _round(total_mean / frame_count),
        "contrast": _round(total_contrast / frame_count),
        "edge_energy": _round(total_edges / frame_count, 2),
        "motion": _round(total_motion / max(1, frame_count - 1), 2),
        "dark_ratio": _round(dark / frame_count, 2),
        "bright_ratio": _round(bright / frame_count, 2),
        "edge_energies": edge_energies,
    }


def _percentile(values, q):
    """Linear-interpolated percentile over an already sorted list."""
    if not values:
        return 0.0
    if len(values) == 1:
        return float(values[0])
    pos = (len(values) - 1) * q
    lo, hi = math.floor(pos), math.ceil(pos)
    if lo == hi:
        return float(values[int(pos)])
    return values[lo] + (values[hi] - values[lo]) * (pos - lo)


def _edge_run(means, threshold):
    """Count contiguous below-threshold entries inward from both ends."""
    n = len(means)
    head = 0
    while head < n and means[head] < threshold:
        head += 1
    tail = 0
    while tail < n - head and means[n - 1 - tail] < threshold:
        tail += 1
    return head, tail


def detect_letterbox(raw, width, height):
    """Find uniform black bars on the four edges of the sampled frames.

    Rows/columns whose average luma over all sampled frames stays below
    LETTERBOX_LUMA are counted inward from each edge. A bar only counts when
    the first non-bar row/column jumps to real picture content
    (>= LETTERBOX_CONTENT_JUMP), so an all-black clip or a uniformly dark
    night scene is not mistaken for letterboxing. Returns sample-space
    offsets plus "_crop" (x0, y0, x1, y1) when exempted.
    """
    width, height = int(width), int(height)
    frame_size = width * height
    frame_count = len(raw) // frame_size if frame_size else 0
    base = {"detected": False, "exempted": False, "top": 0, "bottom": 0,
            "left": 0, "right": 0, "effective_area_ratio": 1.0,
            "reason": ""}
    if not frame_count or width < 4 or height < 4:
        return base | {"reason": "采样帧不足，无法检测黑边"}
    row_sums = [0] * height
    col_sums = [0] * width
    for index in range(frame_count):
        frame = raw[index * frame_size:(index + 1) * frame_size]
        for r in range(height):
            row = frame[r * width:(r + 1) * width]
            row_sums[r] += sum(row)
            for c, value in enumerate(row):
                col_sums[c] += value
    row_means = [s / (frame_count * width) for s in row_sums]
    col_means = [s / (frame_count * height) for s in col_sums]
    top, bottom = _edge_run(row_means, LETTERBOX_LUMA)
    left, right = _edge_run(col_means, LETTERBOX_LUMA)
    if top >= height or left >= width:
        return base | {"effective_area_ratio": 0.0,
                       "reason": "整帧近乎全黑，不按黑边豁免"}
    if top and row_means[top] < LETTERBOX_CONTENT_JUMP:
        top = 0
    if bottom and row_means[height - 1 - bottom] < LETTERBOX_CONTENT_JUMP:
        bottom = 0
    if left and col_means[left] < LETTERBOX_CONTENT_JUMP:
        left = 0
    if right and col_means[width - 1 - right] < LETTERBOX_CONTENT_JUMP:
        right = 0
    if not (top or bottom or left or right):
        return base | {"reason": "未检测到黑边"}
    cw, ch = width - left - right, height - top - bottom
    ratio = (cw * ch) / (width * height) if width and height else 0.0
    if cw < 2 or ch < 2 or ratio < LETTERBOX_MIN_EFFECTIVE:
        return base | {"detected": True, "top": top, "bottom": bottom,
                       "left": left, "right": right,
                       "effective_area_ratio": _round(ratio, 3),
                       "reason": f"有效区域过小（{ratio:.0%} < "
                                 f"{LETTERBOX_MIN_EFFECTIVE:.0%}），不豁免"}
    return {"detected": True, "exempted": True, "top": top, "bottom": bottom,
            "left": left, "right": right,
            "effective_area_ratio": _round(ratio, 3),
            "reason": "已裁掉黑边后在有效画面上统计",
            "_crop": (left, top, width - right, height - bottom)}


def _sample_gray(path, fps=SAMPLE_FPS, sample_width=SAMPLE_WIDTH):
    meta = probe_video(path)
    width = meta["width"] or sample_width
    height = meta["height"] or 2
    sample_height = max(2, round((sample_width * height / width) / 2) * 2)
    raw, _ = _ffmpeg([
        "-hide_banner", "-loglevel", "error", "-i", str(path),
        "-vf", f"fps={fps},scale={sample_width}:{sample_height}:"
               f"flags=fast_bilinear,format=gray",
        "-an", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"])
    return raw, sample_width, sample_height, meta


def detect_events(path, duration=None):
    """blackdetect + freezedetect: total black / freeze seconds in the file.

    freezedetect only logs freeze_duration when the freeze ends before EOF,
    so a freeze that runs to the last frame is completed from freeze_start.
    """
    _, stderr = _ffmpeg([
        "-hide_banner", "-loglevel", "info", "-i", str(path),
        "-vf", "blackdetect=d=0.35:pic_th=0.98,"
               "freezedetect=n=-50dB:d=0.8",
        "-an", "-f", "null", "-"])
    black = sum(float(m) for m in
                re.findall(r"black_duration:\s*([\d.]+)", stderr))
    freeze = sum(float(m) for m in
                 re.findall(r"freeze_duration:\s*([\d.]+)", stderr))
    starts = re.findall(r"freeze_start:\s*([\d.]+)", stderr)
    ends = re.findall(r"freeze_end:\s*([\d.]+)", stderr)
    if duration and len(starts) > len(ends):
        freeze += max(0.0, float(duration) - float(starts[len(ends)]))
    return {"black_seconds": _round(black, 2), "freeze_seconds": _round(freeze, 2)}


def resolve_thresholds(style_id="", shot_id="", overrides=None):
    """Style/shot calibrated thresholds (same sets as reelgraph)."""
    dark_tolerant = style_id in DARK_TOLERANT_STYLES
    soft_texture = style_id in SOFT_TEXTURE_STYLES
    static_tolerant = (style_id in STATIC_TOLERANT_STYLES
                       or shot_id in STATIC_TOLERANT_SHOTS)
    rules = {
        "max_dark_ratio": 0.78 if dark_tolerant else 0.45,
        "max_black_ratio": 0.45 if dark_tolerant else 0.2,
        "max_bright_ratio": 0.65 if soft_texture else 0.45,
        "min_contrast": 6 if soft_texture else 10,
        "min_edge_energy": 1.8 if soft_texture else 3.2,
        "max_blur_ratio": 0.7 if soft_texture else DEFAULT_MAX_BLUR_RATIO,
        "min_motion": 0.25 if static_tolerant else 0.9,
        "max_freeze_ratio": 0.75 if static_tolerant else 0.35,
    }
    if overrides:
        rules.update({k: v for k, v in overrides.items() if v is not None})
    return rules


# --------------------------------------------------------------------------
# identity drift: pluggable interface (no vision model by default)
# --------------------------------------------------------------------------
class IdentityChecker:
    """Pluggable face-drift check. Implementations return a dict:

    {"available": True, "face_similarity": 0–100, "identity_drift": bool,
     "issues": [...], "provider": str}
    Return {"available": False, ...} (or raise) to mark the check unavailable;
    an unavailable check never fails the shot on its own.
    """
    name = "abstract"

    def check(self, video_path, frames=None, references=None):
        raise NotImplementedError


class NullIdentityChecker(IdentityChecker):
    """Default: no vision model configured -> explicitly unavailable."""
    name = "unavailable"

    def check(self, video_path, frames=None, references=None):
        return {
            "available": False, "unavailable": True, "provider": "none",
            "face_similarity": None, "identity_drift": None,
            "issues": ["人脸漂移检查不可用：未配置视觉模型，已跳过"],
        }


def extract_identity_frames(video_path, count=5, max_side=512):
    """Grab `count` evenly spaced frames as JPEG bytes (for face comparison)."""
    meta = probe_video(video_path)
    duration = max(0.0, meta["duration"])
    ratios = ([0.5] if count <= 1 else
              [0.08 + 0.84 * i / (count - 1) for i in range(count)])
    frames = []
    for ratio in ratios:
        t = max(0.0, min(max(duration - 0.05, 0.0), duration * ratio))
        stdout, _ = _ffmpeg([
            "-hide_banner", "-loglevel", "error", "-ss", f"{t:.3f}",
            "-i", str(video_path), "-frames:v", "1",
            "-vf", f"scale={max_side}:-2:force_original_aspect_ratio=decrease",
            "-q:v", "3", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"])
        frames.append({
            "time": _round(t, 2),
            "jpeg": stdout,
            "data_url": "data:image/jpeg;base64,"
                        + base64.b64encode(stdout).decode("ascii"),
        })
    return frames


# --------------------------------------------------------------------------
# analyze
# --------------------------------------------------------------------------
def analyze_video_quality(video_path, expected_duration=0,
                          threshold=DEFAULT_THRESHOLD, style_id="",
                          shot_id="", identity_checker=None,
                          identity_references=None, thresholds=None,
                          blur_hard_fail=False, letterbox_exempt=False):
    """Return structured report: score 0–100, passed, issues, technical, identity.

    Blur is judged per frame: the share of sampled frames whose edge energy is
    below min_edge_energy (blur_ratio) must reach max_blur_ratio (default 0.5)
    before the clip counts as blurred; fewer than 3 sampled frames fall back to
    the whole-clip average. blur_hard_fail=True fails the clip as soon as it is
    judged blurred even when the score is still >= threshold (blocked_by gets
    "blur"). letterbox_exempt=True drops black bars on the four edges and
    scores the remaining picture (report gains a "letterbox" section); all-black
    clips or clips with < 25% effective area are never exempted.
    """
    path = Path(video_path)
    if not path.exists():
        raise FileNotFoundError(f"质检视频不存在：{path.name or video_path}")
    raw, sample_w, sample_h, meta = _sample_gray(path)
    if not meta["width"] or not meta["height"]:
        raise ValueError(f"无法读取视频尺寸：{path.name}")
    rules = resolve_thresholds(style_id, shot_id, thresholds)

    letterbox, crop = None, None
    if letterbox_exempt:
        letterbox = detect_letterbox(raw, sample_w, sample_h)
        crop = letterbox.pop("_crop", None)
        sx = meta["width"] / sample_w
        sy = meta["height"] / sample_h
        top_px = int(round(letterbox["top"] * sy))
        bottom_px = int(round(letterbox["bottom"] * sy))
        left_px = int(round(letterbox["left"] * sx))
        right_px = int(round(letterbox["right"] * sx))
        if crop is not None:
            eff_w = max(0, meta["width"] - left_px - right_px)
            eff_h = max(0, meta["height"] - top_px - bottom_px)
            letterbox["effective_area_ratio"] = _round(
                (eff_w * eff_h) / max(1, meta["width"] * meta["height"]), 3)
        else:  # bars refused (all black / effective area too small)
            eff_w, eff_h = meta["width"], meta["height"]
        letterbox.update({
            "top": top_px, "bottom": bottom_px, "left": left_px,
            "right": right_px, "effective_width": eff_w,
            "effective_height": eff_h,
        })

    stats = frame_statistics(raw, sample_w, sample_h, crop=crop) or {}
    edge_energies = stats.pop("edge_energies", []) or []
    events = detect_events(path, meta["duration"])
    duration = meta["duration"]
    expected = float(expected_duration or 0)

    # per-frame blur decision; average fallback when frames are too few
    frame_count = stats.get("frame_count", 0)
    min_edge = rules["min_edge_energy"]
    max_blur_ratio = float(rules.get("max_blur_ratio", DEFAULT_MAX_BLUR_RATIO))
    blur_frames = sum(1 for e in edge_energies if e < min_edge)
    blur_ratio = (blur_frames / frame_count) if frame_count else 0.0
    if frame_count >= MIN_BLUR_FRAMES:
        is_blurred = blur_ratio >= max_blur_ratio
        blur_basis = "per_frame"
    else:
        is_blurred = stats.get("edge_energy", 0) < min_edge
        blur_basis = "average"
    sorted_edges = sorted(edge_energies)

    issues, score = [], 100
    if expected and duration < expected * 0.8:
        score -= 25
        issues.append(f"视频时长 {_round(duration)} 秒，短于预期 {expected:g} 秒")
    if min(meta["width"], meta["height"]) < 480:
        score -= 10
        issues.append(f"输出分辨率偏低（{meta['width']}x{meta['height']}）")
    if (stats.get("dark_ratio", 0) > rules["max_dark_ratio"]
            or events["black_seconds"] > duration * rules["max_black_ratio"]):
        score -= 20
        issues.append("大面积黑场或整体过暗")
    if stats.get("bright_ratio", 0) > rules["max_bright_ratio"]:
        score -= 15
        issues.append("大面积过曝")
    if stats.get("contrast", 0) < rules["min_contrast"]:
        score -= 12
        issues.append("对比度偏低，画面发灰")
    if is_blurred:
        score -= 15
        issues.append("画面疑似持续模糊")
    if duration > 2 and (stats.get("motion", 0) < rules["min_motion"]
                         or events["freeze_seconds"] > duration * rules["max_freeze_ratio"]):
        score -= 20
        issues.append("疑似长时间静帧或动作停滞")
    blocked_by = []
    if is_blurred and blur_hard_fail:
        blocked_by.append("blur")
    technical_score = clamp(round(score), 0, 100)

    identity = None
    if identity_checker is not None:
        provider = getattr(identity_checker, "name", "unknown")
        try:
            frames = extract_identity_frames(path, 5)
            identity = identity_checker.check(
                str(path), frames=frames,
                references=identity_references or [])
            if not isinstance(identity, dict):
                raise TypeError("IdentityChecker.check 必须返回 dict")
            identity.setdefault("provider", provider)
            if identity.get("available") is False:
                identity["unavailable"] = True
                identity.setdefault("identity_drift", None)
                identity.setdefault("face_similarity", None)
                if not identity.get("issues"):
                    identity["issues"] = [f"人脸漂移检查暂不可用（{provider}）"]
        except Exception as e:  # noqa: BLE001 - degrade gracefully, never crash QC
            identity = {
                "available": False, "unavailable": True, "provider": provider,
                "face_similarity": None, "identity_drift": None,
                "issues": [f"人脸漂移检查暂不可用：{str(e)[:160]}"],
            }

    final_score, all_issues = technical_score, list(issues)
    passed = technical_score >= threshold and not blocked_by
    if identity is not None:
        all_issues += [str(i) for i in (identity.get("issues") or []) if i]
        similarity = identity.get("face_similarity")
        if identity.get("available") and isinstance(similarity, (int, float)):
            blended = technical_score * 0.45 + float(similarity) * 0.55
            final_score = clamp(int(math.floor(blended + 0.5)), 0, 100)
            drift = identity.get("identity_drift") is True
            if drift:
                blocked_by.append("identity_drift")
            passed = (final_score >= threshold and not drift
                      and not blocked_by)
        elif identity.get("identity_drift") is True:
            passed = False
            blocked_by.append("identity_drift")

    report = {
        "score": final_score,
        "technical_score": technical_score,
        "passed": bool(passed),
        "threshold": threshold,
        "issues": all_issues,
        "blocked_by": blocked_by,
        "options": {"blur_hard_fail": bool(blur_hard_fail),
                    "letterbox_exempt": bool(letterbox_exempt)},
        "technical": {
            "duration": _round(duration, 2),
            "width": meta["width"], "height": meta["height"],
            "fps": meta.get("fps"), "has_audio": meta["has_audio"],
            "video_codec": meta.get("video_codec"),
            "audio_codec": meta.get("audio_codec"),
            "black_seconds": events["black_seconds"],
            "freeze_seconds": events["freeze_seconds"],
            **stats,
            "blur_ratio": _round(blur_ratio, 2),
            "blur_frames": blur_frames,
            "blur_basis": blur_basis,
            "edge_min": sorted_edges[0] if sorted_edges else 0,
            "edge_p25": _round(_percentile(sorted_edges, 0.25), 2),
            "edge_median": _round(_percentile(sorted_edges, 0.5), 2),
            "rules": rules,
        },
        "identity": identity,
        "checked_at": time.time(),
    }
    if letterbox is not None:
        report["letterbox"] = letterbox
    return report


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------
def main(argv=None):
    ap = argparse.ArgumentParser(description="P4 视频质检（抽帧统计 0–100 分）")
    ap.add_argument("video")
    ap.add_argument("--threshold", type=float, default=DEFAULT_THRESHOLD)
    ap.add_argument("--expected-duration", type=float, default=0)
    ap.add_argument("--style", default="",
                    help="摄影风格 id（noir_moody/cyber_neon/chinese_ink 等会放宽阈值）")
    ap.add_argument("--shot", default="",
                    help="镜头配方 id（stable/macro/classic_three 放宽静帧阈值）")
    ap.add_argument("--identity", action="store_true",
                    help="抽 5 帧走人脸漂移检查（默认实现标注 unavailable 并跳过）")
    ap.add_argument("--frames-dir", default="",
                    help="把 5 张人脸比对抽帧存到该目录")
    ap.add_argument("--blur-hard-fail", action="store_true",
                    help="模糊单独硬拦：判模糊即不通过（分数仍按规则扣 15）")
    ap.add_argument("--letterbox-exempt", action="store_true",
                    help="黑边豁免：先裁掉上下/左右纯黑边再统计（全黑/有效区过小不豁免）")
    ap.add_argument("--out", default="", help="报告另存为 JSON 文件")
    ap.add_argument("--no-fail-exit", action="store_true",
                    help="未通过也返回退出码 0")
    a = ap.parse_args(argv)
    checker = NullIdentityChecker() if a.identity else None
    report = analyze_video_quality(
        a.video, expected_duration=a.expected_duration, threshold=a.threshold,
        style_id=a.style, shot_id=a.shot, identity_checker=checker,
        blur_hard_fail=a.blur_hard_fail,
        letterbox_exempt=a.letterbox_exempt)
    if a.frames_dir:
        out_dir = Path(a.frames_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        for i, frame in enumerate(extract_identity_frames(a.video, 5), 1):
            (out_dir / f"frame{i}_{frame['time']:.2f}s.jpg").write_bytes(frame["jpeg"])
    text = json.dumps(report, ensure_ascii=False, indent=2)
    if a.out:
        Path(a.out).write_text(text, encoding="utf-8")
    print(text)
    return 0 if (report["passed"] or a.no_fail_exit) else 1


if __name__ == "__main__":
    sys.exit(main())
