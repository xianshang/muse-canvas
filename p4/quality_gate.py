#!/usr/bin/env python3
"""P4 质检闸门：单镜生成后自动质检，不达标带问题反馈重试，记录尝试历史。

移植自 reelgraph-studio routes/canvases.js 的 inspectCompletedVideo：
- threshold 默认 75，max_retries 默认 1（即最多生成 1 + max_retries 次）；
- 每次尝试的质检报告进 history（attempt / score / passed / issues / path）；
- 不通过且还有重试额度时，把 issues 拼成 feedback 交给下一次生成，
  prompt 里按 reelgraph 的模板追加「自动质检重试修正｜最高优先级」；
- 质检本身不可用（unavailable，例如视频读不出来）时不触发重试、不阻塞出片。
- 两个可选开关（默认关）：blur_hard_fail（判模糊即不通过，分数照扣 15）、
  letterbox_exempt（先裁掉上下/左右纯黑边再统计）；都原样透传给
  analyze_video_quality，并出现在 config() 里。

三个入口：
- QualityGate：单视频 inspect()/feedback()/can_retry()，带阈值/重试配置；
- generate_with_quality(generate_fn, ...)：通用重试循环，generate_fn(feedback, attempt)
  返回视频路径（或 (path, meta)）；
- ShotQualityGate：接入 p3 编排器的适配器（expected_duration 取镜头 seconds，
  style/shot 取镜头字段），由 Orchestrator(quality_gate=...) 调用。
"""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from quality import (DEFAULT_THRESHOLD, analyze_video_quality,  # noqa: E402
                     clamp)

DEFAULT_MAX_RETRIES = 1


def format_feedback(report):
    """Turn a failed report into the problem text fed to the next attempt."""
    issues = [str(i).strip() for i in (report.get("issues") or [])
              if str(i).strip()]
    score, threshold = report.get("score"), report.get("threshold")
    if issues:
        head = f"质检得分 {score}/{threshold}：" if score is not None else ""
        return head + "；".join(issues)
    if score is not None:
        return f"质检得分 {score}/{threshold}，未达到通过线"
    return "上一版综合质量未达到通过分数"


def build_retry_prompt(feedback, identity_hint=False):
    """Prompt block appended on retry (same wording as reelgraph)."""
    text = ("【自动质检重试修正｜最高优先级】\n"
            f"上一版存在：{str(feedback)[:600]}。"
            "本次必须针对这些问题修正，保持原有人物、服装、场景和动作设计不变；"
            "不得复制上一版的缺陷。")
    if identity_hint:
        text += ("尤其必须严格恢复身份参考中的同一张脸，"
                 "禁止平均脸、换脸和帧间五官漂移。")
    return text


class QualityGate:
    """Threshold + retry policy + report/feedback helpers for one video."""

    def __init__(self, threshold=DEFAULT_THRESHOLD,
                 max_retries=DEFAULT_MAX_RETRIES, expected_duration=0,
                 style_id="", shot_id="", identity_checker=None,
                 identity_references=None, thresholds=None,
                 blur_hard_fail=False, letterbox_exempt=False):
        self.threshold = clamp(float(threshold), 1, 100)
        self.max_retries = max(0, int(max_retries))
        self.expected_duration = float(expected_duration or 0)
        self.style_id = style_id or ""
        self.shot_id = shot_id or ""
        self.identity_checker = identity_checker
        self.identity_references = identity_references or []
        self.thresholds = thresholds
        self.blur_hard_fail = bool(blur_hard_fail)
        self.letterbox_exempt = bool(letterbox_exempt)

    def inspect(self, video_path, attempt=1, expected_duration=None):
        report = analyze_video_quality(
            video_path,
            expected_duration=(self.expected_duration
                               if expected_duration is None
                               else expected_duration),
            threshold=self.threshold, style_id=self.style_id,
            shot_id=self.shot_id, identity_checker=self.identity_checker,
            identity_references=self.identity_references,
            thresholds=self.thresholds,
            blur_hard_fail=self.blur_hard_fail,
            letterbox_exempt=self.letterbox_exempt)
        report["attempt"] = attempt
        return report

    def feedback(self, report):
        return format_feedback(report)

    def can_retry(self, report, attempt):
        """attempt is 1-based; max_retries is how many extra tries are allowed."""
        return (not report.get("passed")
                and not report.get("unavailable")
                and int(attempt) <= self.max_retries)

    def config(self):
        return {"threshold": self.threshold, "max_retries": self.max_retries,
                "expected_duration": self.expected_duration,
                "style_id": self.style_id, "shot_id": self.shot_id,
                "blur_hard_fail": self.blur_hard_fail,
                "letterbox_exempt": self.letterbox_exempt,
                "identity": (getattr(self.identity_checker, "name", None)
                             if self.identity_checker is not None else None)}


class ShotQualityGate(QualityGate):
    """Adapter for the P3 orchestrator: expected duration comes from the shot."""

    def __init__(self, threshold=DEFAULT_THRESHOLD,
                 max_retries=DEFAULT_MAX_RETRIES, use_shot_seconds=True,
                 **kw):
        super().__init__(threshold=threshold, max_retries=max_retries, **kw)
        self.use_shot_seconds = use_shot_seconds

    def inspect(self, video_path, shot=None, attempt=1, expected_duration=None):
        shot = dict(shot or {})
        if expected_duration is None:
            expected_duration = (float(shot.get("seconds") or 0)
                                 if self.use_shot_seconds
                                 else self.expected_duration)
        report = analyze_video_quality(
            video_path, expected_duration=expected_duration,
            threshold=self.threshold,
            style_id=shot.get("style_id") or self.style_id,
            shot_id=str(shot.get("shot_no") or "") or self.shot_id,
            identity_checker=self.identity_checker,
            identity_references=self.identity_references,
            thresholds=self.thresholds,
            blur_hard_fail=self.blur_hard_fail,
            letterbox_exempt=self.letterbox_exempt)
        report["attempt"] = attempt
        return report


def generate_with_quality(generate_fn, gate=None, **gate_kwargs):
    """Run generate_fn(feedback, attempt) until it passes QC or retries run out.

    generate_fn receives feedback=None on the first attempt and the issue text
    on retries; it returns a video path or (path, meta). Returns:
    {"passed", "attempts", "history": [...], "feedback_history": [...],
     "final": report, "final_path", "threshold", "max_retries"}.
    A QC failure (unavailable report) never triggers a retry and is reported.
    """
    gate = gate or QualityGate(**gate_kwargs)
    history, feedback_history = [], []
    feedback, attempt = None, 0
    final, final_path = None, None
    while True:
        attempt += 1
        produced = generate_fn(feedback, attempt)
        meta = None
        if isinstance(produced, (tuple, list)):
            path = produced[0]
            meta = produced[1] if len(produced) > 1 else None
        else:
            path = produced
        try:
            report = gate.inspect(path, attempt=attempt)
        except Exception as e:  # noqa: BLE001 - QC must never block the pipeline
            report = {
                "score": None, "passed": True, "threshold": gate.threshold,
                "unavailable": True,
                "issues": [f"自动质检未完成：{str(e)[:200]}"],
                "technical": None, "identity": None, "attempt": attempt,
                "checked_at": time.time(),
            }
        entry = {"attempt": attempt, "path": str(path), "feedback": feedback,
                 "score": report.get("score"),
                 "passed": bool(report.get("passed")),
                 "issues": list(report.get("issues") or []),
                 "report": report}
        if meta is not None:
            entry["meta"] = meta
        history.append(entry)
        final, final_path = report, path
        if (report.get("passed") or report.get("unavailable")
                or not gate.can_retry(report, attempt)):
            break
        feedback = gate.feedback(report)
        feedback_history.append(feedback)
    return {"passed": bool(final.get("passed")), "attempts": attempt,
            "history": history, "feedback_history": feedback_history,
            "final": final, "final_path": str(final_path),
            "threshold": gate.threshold, "max_retries": gate.max_retries}
