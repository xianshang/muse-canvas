#!/usr/bin/env python3
"""P4 质检测试：抽帧统计、坏片检出（黑场/过曝/模糊/静帧/时长/分辨率）、
人脸漂移可插拔接口、重试闸门、p3 编排器单镜自动质检 + 带反馈重试 + 历史。

素材全部由 ffmpeg lavfi 现场合成（mandelbrot 运动画面 = 好片；黑/白/模糊/
静帧/短/低清 = 坏片），不依赖任何真实账号或外部文件。
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / "p3"))
sys.path.insert(0, str(ROOT / "p1"))
sys.path.insert(0, str(ROOT / "p2"))
from quality import (IdentityChecker, NullIdentityChecker,  # noqa: E402
                     analyze_video_quality, extract_identity_frames,
                     frame_statistics, resolve_thresholds)
from quality_gate import (QualityGate, ShotQualityGate,  # noqa: E402
                          build_retry_prompt, generate_with_quality)
from orchestrator import Orchestrator  # noqa: E402
from prompt_library import PromptLibrary, normalize_entry  # noqa: E402

PASS = FAIL = 0
DUR = 2.5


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


def synth_good(path, seconds=DUR, size="540x960", audio=True):
    args = ["-f", "lavfi", "-i", f"mandelbrot=s={size}:rate=30", "-t", seconds]
    if audio:
        args += ["-f", "lavfi", "-i",
                 f"sine=frequency=440:sample_rate=48000:d={seconds}",
                 "-c:a", "aac", "-shortest"]
    else:
        args += ["-an"]
    args += ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", path]
    run_ffmpeg(args)


def synth_color(path, color, seconds=DUR):
    run_ffmpeg(["-f", "lavfi", "-i",
                f"color=c={color}:s=540x960:r=30:d={seconds}",
                "-f", "lavfi", "-i",
                f"sine=frequency=440:sample_rate=48000:d={seconds}",
                "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-shortest", path])


class FakeIdentity(IdentityChecker):
    name = "fake-vision"

    def __init__(self, similarity=90, drift=False, fail=False):
        self.similarity, self.drift, self.fail = similarity, drift, fail
        self.seen = None

    def check(self, video_path, frames=None, references=None):
        if self.fail:
            raise RuntimeError("vision model offline")
        self.seen = {"frames": len(frames or []), "references": references}
        return {"available": True, "face_similarity": self.similarity,
                "identity_drift": self.drift,
                "issues": ["第3帧五官漂移"] if self.drift else []}


class VideoClient:
    """P3 adapter stand-in returning real mp4 bytes, one payload per submit."""

    def __init__(self, payloads):
        self.payloads = list(payloads)
        self.submits = []
        self.tasks = {}
        self._n = 0

    def submit(self, params, key):
        self.submits.append({"key": key, "prompt": params["prompt"],
                             "x_quality": params.get("x_quality")})
        self._n += 1
        task_id = f"vid_q{self._n}"
        self.tasks[task_id] = self.payloads[
            min(self._n - 1, len(self.payloads) - 1)]
        return 200, {"id": task_id, "status": "queued"}

    def poll(self, task_id):
        return 200, {"id": task_id, "status": "completed", "progress": 100}

    def content(self, task_id):
        return 200, self.tasks[task_id]


def make_orch(tmp, gate=None):
    tmp = Path(tmp)
    lib = PromptLibrary(tmp / "prompts.db")
    lib.import_records([normalize_entry({
        "title": "质检测试·纯提示词", "category": "纪实写实", "tags": "真人 夜",
        "aspect": "9:16", "duration": "4秒", "prompt": "纯提示词模板正文",
        "note": "来源测试。"}, "self_built")])
    orch = Orchestrator(tmp / "orch.db", tmp / "prompts.db",
                        tmp / "assets", quality_gate=gate)
    pure = lib.search("质检测试")[0]
    view = orch.create_project("只拍一个镜头")
    pid = view["project"]["id"]
    for s in view["shots"]:
        orch.bind_prompt(s["id"], pure["id"])
    orch.db.execute("UPDATE shots SET seconds=? WHERE project_id=?", (DUR, pid))
    orch.db.commit()
    for gate_name in ("script", "look", "storyboard", "release"):
        orch.approve_gate(pid, 1, gate_name, "test")
    return orch, pid, view["shots"]


def main():
    # --- frame_statistics: pure python, no ffmpeg ---
    raw = bytes([128]) * (4 * 4)
    stats = frame_statistics(raw, 4, 4)
    check("统计: 均匀灰帧 亮度128 对比度0",
          stats["mean_luma"] == 128 and stats["contrast"] == 0
          and stats["edge_energy"] == 0, str(stats))
    raw = bytes([10]) * 16 + bytes([250]) * 16
    stats = frame_statistics(raw, 4, 4)
    check("统计: 暗帧/亮帧占比与帧间运动",
          stats["dark_ratio"] == 0.5 and stats["bright_ratio"] == 0.5
          and stats["motion"] == 240, str(stats))
    checker = bytes([0, 255] * 2) * 4
    stats = frame_statistics(checker, 4, 4)
    check("统计: 棋盘格有对比度与边缘能量",
          stats["contrast"] > 50 and stats["edge_energy"] > 50, str(stats))

    # --- threshold calibration ---
    base = resolve_thresholds()
    dark = resolve_thresholds(style_id="noir_moody")
    soft = resolve_thresholds(style_id="chinese_ink")
    stable = resolve_thresholds(shot_id="stable")
    check("阈值: 暗调风格放宽黑场",
          dark["max_dark_ratio"] > base["max_dark_ratio"]
          and dark["max_black_ratio"] > base["max_black_ratio"])
    check("阈值: 柔焦风格放宽模糊/对比度",
          soft["min_edge_energy"] < base["min_edge_energy"]
          and soft["min_contrast"] < base["min_contrast"])
    check("阈值: 柔焦风格放宽逐帧模糊占比（默认 0.5）",
          base["max_blur_ratio"] == 0.5
          and soft["max_blur_ratio"] > base["max_blur_ratio"],
          str(soft["max_blur_ratio"]))
    check("阈值: 稳定机位放宽运动/静帧",
          stable["min_motion"] < base["min_motion"]
          and stable["max_freeze_ratio"] > base["max_freeze_ratio"])

    with tempfile.TemporaryDirectory(prefix="p4-qc-") as td:
        td = Path(td)
        good, black, blur = td / "good.mp4", td / "black.mp4", td / "blur.mp4"
        frozen, white = td / "frozen.mp4", td / "white.mp4"
        short, lowres, silent = td / "short.mp4", td / "lowres.mp4", td / "silent.mp4"
        synth_good(good)
        synth_color(black, "black")
        synth_color(frozen, "0x336699")
        synth_color(white, "white")
        run_ffmpeg(["-i", good, "-vf", "gblur=sigma=45",
                    "-c:v", "libx264", "-preset", "veryfast", "-c:a", "copy",
                    blur])
        synth_good(short, seconds=1.2)
        synth_good(lowres, size="270x480")
        synth_good(silent, audio=False)

        # --- good clip ---
        rep = analyze_video_quality(good, expected_duration=DUR)
        tech = rep["technical"]
        check("好片: 通过且满分", rep["passed"] and rep["score"] == 100
              and rep["issues"] == [], str(rep))
        check("好片: 统计合理",
              tech["motion"] > 0.9 and tech["edge_energy"] > 3.2
              and tech["contrast"] > 10 and tech["has_audio"]
              and abs(tech["duration"] - DUR) < 0.2, str(tech))

        # --- black / frozen / overexposed ---
        rep = analyze_video_quality(black, expected_duration=DUR)
        tech = rep["technical"]
        check("坏片: 黑场被检出且不通过",
              (not rep["passed"]) and "大面积黑场或整体过暗" in rep["issues"]
              and tech["dark_ratio"] == 1.0 and tech["black_seconds"] > 1.5
              and rep["score"] <= 40, str(rep))
        rep = analyze_video_quality(frozen, expected_duration=DUR)
        tech = rep["technical"]
        check("坏片: 静帧被检出且不通过",
              (not rep["passed"]) and "疑似长时间静帧或动作停滞" in rep["issues"]
              and tech["motion"] == 0 and tech["freeze_seconds"] > 1.5, str(tech))
        rep = analyze_video_quality(white, expected_duration=DUR)
        tech = rep["technical"]
        check("坏片: 过曝被检出且不通过",
              (not rep["passed"]) and "大面积过曝" in rep["issues"]
              and tech["bright_ratio"] == 1.0, str(tech))

        # --- blur: detected, -15 only (parity with reelgraph scoring) ---
        rep = analyze_video_quality(blur, expected_duration=DUR)
        check("坏片: 模糊被检出（边缘能量低）",
              "画面疑似持续模糊" in rep["issues"]
              and rep["technical"]["edge_energy"] < 1.0
              and rep["score"] == 85, str(rep["issues"]) + str(rep["score"]))
        rep = analyze_video_quality(blur, expected_duration=DUR, threshold=90)
        check("坏片: 模糊片在阈值 90 下不通过", not rep["passed"])
        rep = analyze_video_quality(
            blur, expected_duration=DUR, thresholds={"min_edge_energy": 0.5})
        check("阈值覆盖: 放宽边缘阈值后不再判模糊",
              "画面疑似持续模糊" not in rep["issues"] and rep["score"] == 100)

        # --- per-frame blur judgement (default, no switch) ---
        rep = analyze_video_quality(good, expected_duration=DUR)
        tech = rep["technical"]
        check("逐帧模糊: 好片 blur_ratio=0 且带边缘摘要",
              tech["blur_ratio"] == 0.0 and tech["blur_frames"] == 0
              and tech["frame_count"] >= 3
              and tech["blur_basis"] == "per_frame"
              and 0 < tech["edge_min"] <= tech["edge_p25"]
              <= tech["edge_median"]
              and "edge_energies" not in tech, str(tech))
        check("默认: 报告带 blocked_by/options 且无 letterbox 字段",
              rep["blocked_by"] == []
              and rep["options"] == {"blur_hard_fail": False,
                                     "letterbox_exempt": False}
              and "letterbox" not in rep, str(rep.get("options")))
        rep = analyze_video_quality(blur, expected_duration=DUR)
        tech = rep["technical"]
        check("逐帧模糊: 模糊片 blur_ratio=1 且每帧都糊",
              tech["blur_ratio"] == 1.0
              and tech["blur_frames"] == tech["frame_count"]
              and tech["blur_basis"] == "per_frame"
              and "画面疑似持续模糊" in rep["issues"]
              and rep["score"] == 85 and rep["passed"], str(tech))

        # half blurred: clear 2.5s + blurred 1.0s -> blur_ratio ~0.29 < 0.5
        half_blur = td / "half_blur.mp4"
        run_ffmpeg(["-i", good, "-i", blur, "-filter_complex",
                    "[0:v]trim=0:2.5,setpts=PTS-STARTPTS[a];"
                    "[1:v]trim=0:1.0,setpts=PTS-STARTPTS[b];"
                    "[a][b]concat=n=2:v=1:a=0[v]",
                    "-map", "[v]", "-map", "0:a", "-t", "3.5",
                    "-c:v", "libx264", "-preset", "veryfast",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", half_blur])
        rep = analyze_video_quality(half_blur)
        tech = rep["technical"]
        check("逐帧模糊: 半糊片（糊帧占比 <0.5）不再判模糊",
              0 < tech["blur_ratio"] < 0.5 and tech["blur_frames"] >= 1
              and tech["frame_count"] >= 3
              and "画面疑似持续模糊" not in rep["issues"]
              and rep["score"] == 100 and rep["passed"], str(tech))
        rep = analyze_video_quality(
            half_blur, thresholds={"max_blur_ratio": 0.1})
        check("逐帧模糊: thresholds 覆盖 max_blur_ratio 后判模糊",
              "画面疑似持续模糊" in rep["issues"] and rep["score"] == 85)

        # too few frames (<3): fall back to whole-clip average edge
        tiny_good, tiny_blur = td / "tiny_good.mp4", td / "tiny_blur.mp4"
        synth_good(tiny_good, seconds=0.8, audio=False)
        run_ffmpeg(["-i", tiny_good, "-vf", "gblur=sigma=45",
                    "-c:v", "libx264", "-preset", "veryfast", tiny_blur])
        rep = analyze_video_quality(tiny_good)
        tech = rep["technical"]
        check("逐帧模糊: 帧数 <3 退回全片平均（好片）",
              tech["frame_count"] < 3 and tech["blur_basis"] == "average"
              and tech["blur_ratio"] == 0.0 and rep["score"] == 100
              and "画面疑似持续模糊" not in rep["issues"], str(tech))
        rep = analyze_video_quality(tiny_blur)
        tech = rep["technical"]
        check("逐帧模糊: 帧数 <3 退回全片平均（模糊片）",
              tech["frame_count"] < 3 and tech["blur_basis"] == "average"
              and tech["blur_ratio"] == 1.0 and tech["edge_energy"] < 1.0
              and "画面疑似持续模糊" in rep["issues"]
              and rep["score"] == 85, str(tech))

        # --- blur_hard_fail switch (off by default) ---
        rep = analyze_video_quality(blur, expected_duration=DUR)
        check("模糊硬拦: 默认关闭时模糊片 85 分仍通过",
              rep["passed"] and rep["score"] == 85 and rep["blocked_by"] == []
              and rep["options"]["blur_hard_fail"] is False)
        rep = analyze_video_quality(blur, expected_duration=DUR,
                                    blur_hard_fail=True)
        check("模糊硬拦: 开启后 85 分但不通过且 blocked_by=[blur]",
              (not rep["passed"]) and rep["score"] == 85
              and rep["technical_score"] == 85
              and rep["blocked_by"] == ["blur"]
              and "画面疑似持续模糊" in rep["issues"]
              and rep["options"]["blur_hard_fail"] is True,
              str(rep["blocked_by"]))
        rep = analyze_video_quality(good, expected_duration=DUR,
                                    blur_hard_fail=True)
        check("模糊硬拦: 好片开开关仍 100 通过",
              rep["passed"] and rep["score"] == 100
              and rep["blocked_by"] == [])

        # --- letterbox_exempt switch (off by default) ---
        contain = td / "contain.mp4"
        run_ffmpeg(["-f", "lavfi", "-i", "mandelbrot=s=1280x720:rate=30",
                    "-t", DUR, "-f", "lavfi", "-i",
                    f"sine=frequency=440:sample_rate=48000:d={DUR}",
                    "-vf", "scale=540:960:force_original_aspect_ratio=decrease,"
                           "pad=540:960:(ow-iw)/2:(oh-ih)/2:color=black",
                    "-c:a", "aac", "-shortest", "-c:v", "libx264",
                    "-preset", "veryfast", "-pix_fmt", "yuv420p", contain])
        rep = analyze_video_quality(contain, expected_duration=DUR)
        check("黑边: 默认不豁免时按全幅统计判模糊（85 分通过）",
              rep["passed"] and rep["score"] == 85
              and "画面疑似持续模糊" in rep["issues"]
              and "letterbox" not in rep
              and rep["technical"]["blur_ratio"] == 1.0, str(rep["issues"]))
        rep = analyze_video_quality(contain, expected_duration=DUR,
                                    letterbox_exempt=True)
        lb = rep.get("letterbox", {})
        tech = rep["technical"]
        check("黑边: 开启豁免后检测到上下黑边并裁掉",
              lb.get("detected") is True and lb.get("exempted") is True
              and lb.get("top") == 328 and lb.get("bottom") == 328
              and lb.get("left") == 0 and lb.get("right") == 0
              and 0.25 < lb.get("effective_area_ratio", 0) < 0.4
              and lb.get("effective_width") == 540
              and lb.get("effective_height") == 304, str(lb))
        check("黑边: 裁后有效画面不再判模糊且 100 分通过",
              rep["passed"] and rep["score"] == 100 and rep["issues"] == []
              and tech["blur_ratio"] == 0.0 and tech["edge_energy"] > 3.2
              and tech["frame_count"] >= 3, str(tech))
        rep = analyze_video_quality(contain, expected_duration=DUR,
                                    letterbox_exempt=True,
                                    blur_hard_fail=True)
        check("黑边: 豁免 + 模糊硬拦同时开，裁后清晰仍通过",
              rep["passed"] and rep["score"] == 100
              and rep["blocked_by"] == [])
        rep = analyze_video_quality(black, expected_duration=DUR,
                                    letterbox_exempt=True)
        lb = rep.get("letterbox", {})
        check("黑边: 纯黑片开豁免仍不通过（整帧全黑不豁免）",
              (not rep["passed"]) and "大面积黑场或整体过暗" in rep["issues"]
              and lb.get("detected") is False and lb.get("exempted") is False
              and "全黑" in lb.get("reason", "") and rep["score"] <= 40,
              str(lb))
        rep_off = analyze_video_quality(black, expected_duration=DUR)
        check("黑边: 纯黑片开/关豁免分数一致",
              rep["score"] == rep_off["score"],
              f"{rep['score']} vs {rep_off['score']}")
        tiny_contain = td / "tiny_contain.mp4"
        run_ffmpeg(["-f", "lavfi", "-i", "mandelbrot=s=1280x720:rate=30",
                    "-t", DUR, "-f", "lavfi", "-i",
                    f"sine=frequency=440:sample_rate=48000:d={DUR}",
                    "-vf", "scale=200:112,"
                           "pad=540:960:(ow-iw)/2:(oh-ih)/2:color=black",
                    "-c:a", "aac", "-shortest", "-c:v", "libx264",
                    "-preset", "veryfast", "-pix_fmt", "yuv420p",
                    tiny_contain])
        rep = analyze_video_quality(tiny_contain, expected_duration=DUR,
                                    letterbox_exempt=True)
        lb = rep.get("letterbox", {})
        check("黑边: 有效区 <25% 不豁免且照常按全幅扣分",
              lb.get("detected") is True and lb.get("exempted") is False
              and lb.get("effective_area_ratio", 1) < 0.25
              and "有效区域过小" in lb.get("reason", "")
              and (not rep["passed"])
              and rep["technical"]["dark_ratio"] == 1.0, str(lb))

        # --- duration / resolution / silent ---
        rep = analyze_video_quality(short, expected_duration=DUR)
        check("坏片: 时长短于预期被检出",
              any("短于预期" in i for i in rep["issues"]) and rep["score"] == 75,
              str(rep["issues"]))
        rep = analyze_video_quality(short, expected_duration=DUR, threshold=80)
        check("坏片: 短片在阈值 80 下不通过", not rep["passed"])
        rep = analyze_video_quality(lowres, expected_duration=DUR)
        check("坏片: 低分辨率被检出",
              any("分辨率偏低" in i for i in rep["issues"])
              and rep["score"] == 90, str(rep["issues"]))
        rep = analyze_video_quality(silent, expected_duration=DUR)
        check("无音轨视频仍可质检",
              rep["passed"] and rep["technical"]["has_audio"] is False)

        # --- identity interface ---
        frames = extract_identity_frames(good, 5)
        check("人脸抽帧: 5 张 JPEG data URL",
              len(frames) == 5 and all(f["jpeg"][:2] == b"\xff\xd8"
                                       and f["data_url"].startswith(
                                           "data:image/jpeg;base64,")
                                       for f in frames))
        rep = analyze_video_quality(good, expected_duration=DUR,
                                    identity_checker=NullIdentityChecker())
        ident = rep["identity"]
        check("人脸接口: 默认不可用并标注跳过",
              ident["available"] is False and ident["unavailable"] is True
              and any("不可用" in i for i in ident["issues"])
              and rep["score"] == rep["technical_score"] and rep["passed"])
        fake = FakeIdentity(similarity=90)
        rep = analyze_video_quality(good, expected_duration=DUR,
                                    identity_checker=fake,
                                    identity_references=["ref_look_v1"])
        check("人脸接口: 接入后按 0.45/0.55 加权",
              rep["identity"]["available"] and rep["score"] == 95
              and rep["passed"] and fake.seen["frames"] == 5
              and fake.seen["references"] == ["ref_look_v1"], str(rep))
        rep = analyze_video_quality(good, expected_duration=DUR,
                                    identity_checker=FakeIdentity(40, drift=True))
        check("人脸接口: 漂移判定不通过并带问题",
              (not rep["passed"]) and rep["score"] == 67
              and "第3帧五官漂移" in rep["issues"], str(rep))
        rep = analyze_video_quality(good, expected_duration=DUR,
                                    identity_checker=FakeIdentity(fail=True))
        check("人脸接口: 检查抛错时优雅降级",
              rep["identity"]["unavailable"] is True and rep["passed"]
              and any("暂不可用" in i for i in rep["issues"]), str(rep))

        # --- quality gate: feedback + retry loop ---
        gate = QualityGate(threshold=75, max_retries=1,
                           expected_duration=DUR)
        bad = gate.inspect(black, attempt=1)
        check("闸门: 黑场不通过、可重试 1 次",
              (not bad["passed"]) and gate.can_retry(bad, 1)
              and not gate.can_retry(bad, 2))
        feedback = gate.feedback(bad)
        check("闸门: 反馈含分数与问题",
              "质检得分" in feedback and "大面积黑场" in feedback
              and "75" in feedback, feedback)
        check("闸门: 重试提示词模板",
              "【自动质检重试修正｜最高优先级】" in build_retry_prompt(feedback)
              and "不得复制上一版的缺陷" in build_retry_prompt(feedback))
        calls = []

        def gen(fb, attempt):
            calls.append((fb, attempt))
            return [black, good][attempt - 1]

        result = generate_with_quality(gen, gate)
        check("重试循环: 坏片→重试→好片通过",
              result["passed"] and result["attempts"] == 2
              and len(result["history"]) == 2
              and result["history"][0]["passed"] is False
              and result["history"][1]["passed"] is True
              and result["final_path"] == str(good), str(result["attempts"]))
        check("重试循环: 首次无反馈、重试带反馈",
              calls[0][0] is None and calls[1][0] == result["feedback_history"][0]
              and "大面积黑场" in calls[1][0])
        result = generate_with_quality(lambda fb, a: black, QualityGate(
            threshold=75, max_retries=0, expected_duration=DUR))
        check("重试循环: max_retries=0 不重试",
              result["attempts"] == 1 and result["passed"] is False)
        result = generate_with_quality(lambda fb, a: black, QualityGate(
            threshold=75, max_retries=1, expected_duration=DUR))
        check("重试循环: 重试后仍坏则返回未通过",
              result["attempts"] == 2 and result["passed"] is False
              and len(result["feedback_history"]) == 1)
        result = generate_with_quality(lambda fb, a: td / "missing.mp4",
                                       QualityGate(threshold=75, max_retries=2))
        check("重试循环: 质检不可用不触发重试",
              result["attempts"] == 1 and result["passed"] is True
              and result["final"]["unavailable"] is True
              and any("自动质检未完成" in i for i in result["final"]["issues"]),
              str(result["final"]))

        # --- gate pass-through for blur_hard_fail / letterbox_exempt ---
        gate_on = QualityGate(threshold=75, max_retries=1,
                              expected_duration=DUR, blur_hard_fail=True,
                              letterbox_exempt=True)
        gate_off = QualityGate(threshold=75, max_retries=1,
                               expected_duration=DUR)
        check("闸门: config() 带上两个新开关（默认关）",
              gate_on.config()["blur_hard_fail"] is True
              and gate_on.config()["letterbox_exempt"] is True
              and gate_off.config()["blur_hard_fail"] is False
              and gate_off.config()["letterbox_exempt"] is False
              and gate_on.config()["threshold"] == 75, str(gate_on.config()))
        rep = gate_on.inspect(blur, attempt=1)
        check("闸门: blur_hard_fail 透传（模糊片不通过且 blocked_by）",
              (not rep["passed"]) and rep["score"] == 85
              and rep["blocked_by"] == ["blur"], str(rep["blocked_by"]))
        check("闸门: 模糊硬拦反馈带模糊问题与分数",
              "画面疑似持续模糊" in gate_on.feedback(rep)
              and "85" in gate_on.feedback(rep), gate_on.feedback(rep))
        rep = gate_off.inspect(blur, attempt=1)
        check("闸门: 默认不透传时模糊片 85 分通过",
              rep["passed"] and rep["blocked_by"] == [])
        rep = gate_on.inspect(contain, attempt=1)
        check("闸门: letterbox_exempt 透传到报告",
              rep["passed"] and rep["score"] == 100
              and rep.get("letterbox", {}).get("exempted") is True
              and rep["blocked_by"] == [], str(rep.get("letterbox")))
        rep = gate_off.inspect(contain, attempt=1)
        check("闸门: 默认不豁免黑边片（85 分报模糊）",
              rep["passed"] and rep["score"] == 85
              and "letterbox" not in rep)
        shot_gate = ShotQualityGate(threshold=75, max_retries=1,
                                    blur_hard_fail=True,
                                    letterbox_exempt=True)
        check("单镜闸门: config() 带上两个新开关",
              shot_gate.config()["blur_hard_fail"] is True
              and shot_gate.config()["letterbox_exempt"] is True)
        rep = shot_gate.inspect(blur, shot={"seconds": DUR})
        check("单镜闸门: blur_hard_fail 透传",
              (not rep["passed"]) and rep["blocked_by"] == ["blur"]
              and rep["score"] == 85, str(rep["blocked_by"]))
        rep = shot_gate.inspect(contain, shot={"seconds": DUR})
        check("单镜闸门: letterbox_exempt 透传",
              rep["passed"] and rep["score"] == 100
              and rep.get("letterbox", {}).get("exempted") is True)
        result = generate_with_quality(
            lambda fb, a: blur,
            QualityGate(threshold=75, max_retries=1, expected_duration=DUR,
                        blur_hard_fail=True))
        check("重试循环: 模糊硬拦触发重试并带模糊反馈",
              result["attempts"] == 2 and result["passed"] is False
              and result["history"][0]["report"]["blocked_by"] == ["blur"]
              and "画面疑似持续模糊" in result["feedback_history"][0])

        # --- CLI switches ---
        cli = [sys.executable, str(HERE / "quality.py")]
        proc = subprocess.run(
            cli + [str(blur), "--expected-duration", str(DUR),
                   "--blur-hard-fail"], capture_output=True, text=True)
        out = json.loads(proc.stdout) if proc.stdout.strip() else {}
        check("CLI: --blur-hard-fail 模糊片退出码 1 且 blocked_by=[blur]",
              proc.returncode == 1 and out.get("score") == 85
              and out.get("passed") is False
              and out.get("blocked_by") == ["blur"],
              proc.stderr[-300:])
        proc = subprocess.run(
            cli + [str(contain), "--expected-duration", str(DUR),
                   "--letterbox-exempt"], capture_output=True, text=True)
        out = json.loads(proc.stdout) if proc.stdout.strip() else {}
        check("CLI: --letterbox-exempt 黑边片退出码 0 且豁免生效",
              proc.returncode == 0 and out.get("score") == 100
              and out.get("passed") is True
              and out.get("letterbox", {}).get("exempted") is True
              and out.get("options", {}).get("letterbox_exempt") is True,
              proc.stderr[-300:])

        good_bytes, black_bytes = good.read_bytes(), black.read_bytes()

        # --- p3 orchestrator: auto QC after each shot, retry with feedback ---
        with tempfile.TemporaryDirectory(prefix="p4-orch-") as otd:
            orch, pid, shots = make_orch(
                otd, ShotQualityGate(threshold=75, max_retries=1))
            client = VideoClient([black_bytes, good_bytes, good_bytes])
            summary = orch.run_queue(pid, 1, client)
            first = shots[0]["id"]
            hist = orch.quality_history(first)
            check("编排器: 坏片重试后 2 镜完成",
                  len(summary["completed"]) == 2 and len(client.submits) == 3,
                  str(summary))
            check("编排器: 首镜尝试历史 2 条（失败→通过）",
                  len(hist) == 2 and [h["passed"] for h in hist] == [False, True]
                  and hist[0]["score"] <= 40 and hist[1]["score"] == 100,
                  str(hist))
            check("编排器: 失败记录含黑场问题",
                  any("大面积黑场" in i for i in hist[0]["issues"])
                  and "大面积黑场" in hist[0]["feedback"])
            check("编排器: 两次尝试资产不同",
                  hist[0]["asset_id"] != hist[1]["asset_id"]
                  and hist[0]["asset_id"] and hist[1]["asset_id"])
            first_submit, retry_submit = client.submits[0], client.submits[1]
            check("编排器: 首次提示词无重试块",
                  "自动质检重试修正" not in first_submit["prompt"])
            check("编排器: 重试提示词带问题反馈",
                  "【自动质检重试修正｜最高优先级】" in retry_submit["prompt"]
                  and "大面积黑场" in retry_submit["prompt"]
                  and "质检得分" in retry_submit["prompt"])
            check("编排器: 重试换幂等键并带 x_quality",
                  first_submit["key"] != retry_submit["key"]
                  and retry_submit["x_quality"]["attempt"] == 2)
            shot1 = orch.get_shot(first)
            check("编排器: 镜头完成且指向通过版资产",
                  shot1["status"] == "completed"
                  and shot1["asset_id"] == hist[1]["asset_id"]
                  and shot1["error_category"] == "")
            check("编排器: summary 记录质检报告与重试",
                  len(summary["quality_reports"]) == 2
                  and summary["quality_retries"] == [first]
                  and summary["quality_reports"][0]["attempts"] == 2)
            reopened = Orchestrator(Path(otd) / "orch.db",
                                    Path(otd) / "prompts.db",
                                    Path(otd) / "assets")
            check("编排器: 质检历史落库可回读",
                  len(reopened.quality_history(first)) == 2)

        # max_retries=0: deliver with quality_warning, never retry
        with tempfile.TemporaryDirectory(prefix="p4-orch0-") as otd:
            orch, pid, shots = make_orch(
                otd, ShotQualityGate(threshold=75, max_retries=0))
            client = VideoClient([black_bytes, black_bytes])
            summary = orch.run_queue(pid, 1, client)
            first = shots[0]["id"]
            shot1 = orch.get_shot(first)
            check("编排器: 0 重试只生成 1 次",
                  len(client.submits) == 2
                  and len(orch.quality_history(first)) == 1)
            check("编排器: 0 重试仍交付但标 quality_warning",
                  shot1["status"] == "completed"
                  and shot1["error_category"] == "quality_warning"
                  and summary["quality_retries"] == [])

        # max_retries=2: fails twice, passes on 3rd attempt
        with tempfile.TemporaryDirectory(prefix="p4-orch2-") as otd:
            orch, pid, shots = make_orch(
                otd, ShotQualityGate(threshold=75, max_retries=2))
            client = VideoClient([black_bytes, black_bytes, good_bytes,
                                  good_bytes])
            summary = orch.run_queue(pid, 1, client)
            first = shots[0]["id"]
            hist = orch.quality_history(first)
            check("编排器: 重试 2 次后通过（历史 3 条）",
                  [h["passed"] for h in hist] == [False, False, True]
                  and summary["quality_reports"][0]["attempts"] == 3
                  and len(client.submits) == 4, str(hist))

        # no gate: original behaviour untouched
        with tempfile.TemporaryDirectory(prefix="p4-orch-nogate-") as otd:
            orch, pid, shots = make_orch(otd)
            client = VideoClient([good_bytes, good_bytes])
            summary = orch.run_queue(pid, 1, client)
            check("编排器: 未装闸门时行为不变",
                  len(summary["completed"]) == 2
                  and summary["quality_reports"] == []
                  and orch.quality_history(shots[0]["id"]) == []
                  and len(client.submits) == 2)

    print(f"\n{PASS} passed, {FAIL} failed")
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    main()
