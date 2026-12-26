#!/usr/bin/env python3
"""P4 质检 + 导出演示：真实样本评分、合成坏片检出、带反馈重试循环、
模糊硬拦/黑边豁免开关对比、成片导出（含 fit=contain 黑边豁免）。

用法:
    python3 p4/quality_demo.py [--sample 真实样本.mp4] [--out 报告.json]

真实样本默认用 reelgraph-studio 的现成视频；若路径不存在则只跑合成素材。
所有合成素材由 ffmpeg lavfi 现场生成到临时目录，报告写到 p4/results/。
"""
import argparse
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from compose import (extract_poster, probe, render,  # noqa: E402
                     timeline_from_storyboard)
from quality import (NullIdentityChecker, analyze_video_quality,  # noqa: E402
                     extract_identity_frames)
from quality_gate import (QualityGate, build_retry_prompt,  # noqa: E402
                          generate_with_quality)

DEFAULT_SAMPLE = ("/workspace/reelgraph-studio/server/data/media/"
                  "job_3fd1dc60d0ec30f91f.mp4")


def run_ffmpeg(args):
    proc = subprocess.run(
        ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-threads", "2"]
        + [str(a) for a in args], capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr[-800:])


def synth_good(path, seconds=2.5):
    run_ffmpeg(["-f", "lavfi", "-i", f"mandelbrot=s=540x960:rate=30",
                "-t", seconds, "-f", "lavfi", "-i",
                f"sine=frequency=440:sample_rate=48000:d={seconds}",
                "-c:a", "aac", "-shortest", "-c:v", "libx264",
                "-preset", "veryfast", "-pix_fmt", "yuv420p", path])
    return str(path)


def synth_landscape(path, seconds=2.5):
    run_ffmpeg(["-f", "lavfi", "-i", "mandelbrot=s=1280x720:rate=30",
                "-t", seconds, "-f", "lavfi", "-i",
                f"sine=frequency=440:sample_rate=48000:d={seconds}",
                "-c:a", "aac", "-shortest", "-c:v", "libx264",
                "-preset", "veryfast", "-pix_fmt", "yuv420p", path])
    return str(path)


def synth_contain(path, seconds=2.5):
    """横屏画面放进 540x960 竖屏、上下 pad 纯黑（模拟 fit=contain 成片）。"""
    run_ffmpeg(["-f", "lavfi", "-i", "mandelbrot=s=1280x720:rate=30",
                "-t", seconds, "-f", "lavfi", "-i",
                f"sine=frequency=440:sample_rate=48000:d={seconds}",
                "-vf", "scale=540:960:force_original_aspect_ratio=decrease,"
                       "pad=540:960:(ow-iw)/2:(oh-ih)/2:color=black",
                "-c:a", "aac", "-shortest", "-c:v", "libx264",
                "-preset", "veryfast", "-pix_fmt", "yuv420p", path])
    return str(path)


def synth_bad(path, kind, seconds=2.5):
    if kind == "black":
        src, extra = "color=c=black:s=540x960:r=30", []
    elif kind == "blur":
        src, extra = ("mandelbrot=s=540x960:rate=30,gblur=sigma=45", [])
    elif kind == "frozen":
        src, extra = "color=c=0x336699:s=540x960:r=30", []
    else:
        src, extra = "mandelbrot=s=540x960:rate=30", []
    run_ffmpeg(["-f", "lavfi", "-i", src, "-t", seconds, "-f", "lavfi", "-i",
                f"sine=frequency=330:sample_rate=48000:d={seconds}"]
               + extra + ["-c:a", "aac", "-shortest", "-c:v", "libx264",
                          "-preset", "veryfast", "-pix_fmt", "yuv420p", path])
    return str(path)


def brief(report):
    tech = report.get("technical") or {}
    return {
        "score": report.get("score"), "technical_score": report.get("technical_score"),
        "passed": report.get("passed"), "threshold": report.get("threshold"),
        "issues": report.get("issues"),
        "blocked_by": report.get("blocked_by"), "options": report.get("options"),
        "metrics": {k: tech.get(k) for k in (
            "duration", "width", "height", "has_audio", "black_seconds",
            "freeze_seconds", "mean_luma", "contrast", "edge_energy", "motion",
            "dark_ratio", "bright_ratio", "frame_count", "blur_ratio",
            "blur_frames", "blur_basis", "edge_min", "edge_p25",
            "edge_median")},
        "letterbox": report.get("letterbox"),
        "identity": report.get("identity"),
    }


def main():
    ap = argparse.ArgumentParser(description="P4 质检 + 导出演示")
    ap.add_argument("--sample", default=DEFAULT_SAMPLE)
    ap.add_argument("--out", default=str(HERE / "results" / "quality-demo.json"))
    ap.add_argument("--frames-dir",
                    default=str(HERE / "results" / "quality-demo-frames"))
    args = ap.parse_args()
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    frames_dir = Path(args.frames_dir)
    frames_dir.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="p4-qcdemo-"))
    result = {"generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
              "ffmpeg": subprocess.run(["ffmpeg", "-version"],
                                       capture_output=True, text=True).stdout
              .splitlines()[0]}

    # 1) real sample: technical report + pluggable identity (unavailable)
    sample = Path(args.sample)
    if sample.exists():
        t0 = time.time()
        report = analyze_video_quality(str(sample))
        report_identity = analyze_video_quality(
            str(sample), identity_checker=NullIdentityChecker())
        frames = []
        for i, frame in enumerate(extract_identity_frames(str(sample), 5), 1):
            fpath = frames_dir / f"frame{i}_{frame['time']:.2f}s.jpg"
            fpath.write_bytes(frame["jpeg"])
            frames.append({"time": frame["time"], "path": str(fpath)})
        result["real_sample"] = {
            "path": str(sample), "probe": probe(str(sample)),
            "elapsed_seconds": round(time.time() - t0, 2),
            "report": report, "report_with_identity": report_identity,
            "identity_frames": frames}
        print(f"[real] score={report['score']} passed={report['passed']} "
              f"issues={report['issues']}")
        print(f"[real] identity: available="
              f"{report_identity['identity'].get('available')} "
              f"issues={report_identity['identity'].get('issues')}")
    else:
        result["real_sample"] = {"path": str(sample), "missing": True}
        print(f"[real] 样本不存在，跳过: {sample}")

    # 2) synthetic good / bad clips
    good = synth_good(tmp / "good.mp4")
    bad = {k: synth_bad(tmp / f"{k}.mp4", k)
           for k in ("black", "blur", "frozen")}
    contain = synth_contain(tmp / "contain.mp4")
    half = tmp / "half_blur.mp4"
    run_ffmpeg(["-i", good, "-i", bad["blur"], "-filter_complex",
                "[0:v]trim=0:2.5,setpts=PTS-STARTPTS[a];"
                "[1:v]trim=0:1.0,setpts=PTS-STARTPTS[b];"
                "[a][b]concat=n=2:v=1:a=0[v]",
                "-map", "[v]", "-map", "0:a", "-t", "3.5",
                "-c:v", "libx264", "-preset", "veryfast",
                "-pix_fmt", "yuv420p", "-c:a", "aac", half])
    result["synthetic"] = {
        "good": brief(analyze_video_quality(good)),
        "black": brief(analyze_video_quality(bad["black"])),
        "blur_default_threshold": brief(analyze_video_quality(bad["blur"])),
        "blur_threshold_90": brief(analyze_video_quality(
            bad["blur"], threshold=90)),
        "blur_hard_fail": brief(analyze_video_quality(
            bad["blur"], blur_hard_fail=True)),
        "half_blur": brief(analyze_video_quality(half)),
        "contain_default": brief(analyze_video_quality(contain)),
        "contain_letterbox_exempt": brief(analyze_video_quality(
            contain, letterbox_exempt=True)),
        "black_letterbox_exempt": brief(analyze_video_quality(
            bad["black"], letterbox_exempt=True)),
        "frozen": brief(analyze_video_quality(bad["frozen"])),
    }
    for k, v in result["synthetic"].items():
        print(f"[synthetic] {k}: score={v['score']} passed={v['passed']} "
              f"issues={v['issues']}")

    # 3) retry loop: bad -> feedback -> good
    gate = QualityGate(threshold=75, max_retries=1)
    seen_feedback = []
    # 确定性生成器：第 1 次给黑片，第 2 次给好片
    src_by_attempt = {1: bad["black"], 2: good}

    def gen(feedback, attempt):
        seen_feedback.append(feedback)
        dst = tmp / f"gen_attempt{attempt}.mp4"
        run_ffmpeg(["-i", src_by_attempt[attempt], "-c", "copy", dst])
        return str(dst)

    res = generate_with_quality(gen, gate=gate)
    retry_prompt = build_retry_prompt(res["feedback_history"][0]) \
        if res["feedback_history"] else ""
    result["retry_demo"] = {
        "scenario": "首次生成全黑坏片 -> 自动质检不通过 -> 带问题反馈重试 -> 通过",
        "passed": res["passed"], "attempts": res["attempts"],
        "threshold": res["threshold"], "max_retries": res["max_retries"],
        "feedback_history": res["feedback_history"],
        "retry_prompt": retry_prompt,
        "history": [{"attempt": h["attempt"], "score": h["score"],
                     "passed": h["passed"], "issues": h["issues"],
                     "feedback": h["feedback"]} for h in res["history"]],
    }
    print(f"[retry] attempts={res['attempts']} passed={res['passed']} "
          f"feedback={res['feedback_history']}")

    # 4) blur at strict threshold 90 triggers retry as well
    res_blur = generate_with_quality(
        lambda fb, att: str(bad["blur"]) if att == 1 else good,
        gate=QualityGate(threshold=90, max_retries=1))
    result["blur_retry_demo"] = {
        "scenario": "模糊片在阈值 90 下不通过 -> 重试 -> 通过",
        "passed": res_blur["passed"], "attempts": res_blur["attempts"],
        "feedback_history": res_blur["feedback_history"]}

    # 4b) blur_hard_fail on: blur at default threshold 75 blocks & retries
    res_hard = generate_with_quality(
        lambda fb, att: str(bad["blur"]) if att == 1 else good,
        gate=QualityGate(threshold=75, max_retries=1, blur_hard_fail=True))
    result["blur_hard_fail_retry_demo"] = {
        "scenario": "blur_hard_fail 开启：模糊片 85 分仍不通过（blocked_by "
                    "blur）-> 带反馈重试 -> 通过",
        "passed": res_hard["passed"], "attempts": res_hard["attempts"],
        "feedback_history": res_hard["feedback_history"],
        "history": [{"attempt": h["attempt"], "score": h["score"],
                     "passed": h["passed"],
                     "blocked_by": h["report"].get("blocked_by"),
                     "issues": h["issues"]} for h in res_hard["history"]]}
    print(f"[blur_hard_fail] attempts={res_hard['attempts']} "
          f"passed={res_hard['passed']}")

    # 4c) switches demo: both default off vs on (same clips)
    switches = {
        "scenario": "blur_hard_fail / letterbox_exempt 默认都关；开启后对比同一素材",
        "blur": {
            "default": brief(analyze_video_quality(bad["blur"])),
            "blur_hard_fail": brief(analyze_video_quality(
                bad["blur"], blur_hard_fail=True))},
        "contain_letterbox": {
            "default": brief(analyze_video_quality(contain)),
            "letterbox_exempt": brief(analyze_video_quality(
                contain, letterbox_exempt=True))},
        "black_letterbox": {
            "default": brief(analyze_video_quality(bad["black"])),
            "letterbox_exempt": brief(analyze_video_quality(
                bad["black"], letterbox_exempt=True))},
    }
    if sample.exists():
        switches["real_sample_both_on"] = brief(analyze_video_quality(
            str(sample), blur_hard_fail=True, letterbox_exempt=True))
    result["switches_demo"] = switches
    print(f"[switches] contain default={switches['contain_letterbox']['default']['score']}"
          f" exempt={switches['contain_letterbox']['letterbox_exempt']['score']}"
          f" letterbox={switches['contain_letterbox']['letterbox_exempt']['letterbox']}")

    # 5) export parity demo: real sample + synthetic good, fade, BGM, poster, QC
    bgm = tmp / "bgm.wav"
    run_ffmpeg(["-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:d=10",
                bgm])
    clips = []
    if sample.exists():
        clips.append({"path": str(sample), "trimStart": 0.0, "trimEnd": 1.5,
                      "volume": 0.6, "transition": "fade",
                      "transitionDuration": 0.4,
                      "subtitleText": "真实样本：黄昏街道"})
    clips.append({"path": good, "trimStart": 0.2, "trimEnd": 0.2,
                  "volume": 1.0, "transition": "cut",
                  "subtitleText": "合成补镜：测试图卡"})
    tl = timeline_from_storyboard(
        clips, title="p4 质检导出演示", audio={
            "bgm": {"path": str(bgm), "volume": 0.2, "fade_in": 0.3,
                    "fade_out": 0.5, "ducking": True},
            "dialogue_volume": 1.0})
    cut = tmp / "demo-cut.mp4"
    manifest = render(tl, cut, preset="preview", subtitle_mode="soft",
                      poster=True, quality=True, work_dir=tmp)
    result["export_demo"] = {
        "timeline_clips": [{"path": c["path"], "in": c["in"], "out": c["out"],
                            "volume": c["volume"], "fit": c["fit"],
                            "transition_to_next": c["transition_to_next"]}
                           for c in tl["clips"]],
        "total_duration": manifest["total_duration"],
        "probe": manifest["probe"], "fit": manifest["fit"],
        "loudnorm": manifest.get("loudnorm"),
        "poster_exists": bool(manifest["poster"])
        and Path(manifest["poster"]).exists(),
        "poster_bytes": Path(manifest["poster"]).stat().st_size
        if manifest["poster"] else 0,
        "quality": brief(manifest["quality"]),
        "output": manifest["output"],
    }
    print(f"[export] total={manifest['total_duration']}s "
          f"probe={manifest['probe']['width']}x{manifest['probe']['height']} "
          f"subs={manifest['probe']['subtitle_streams']} "
          f"poster={result['export_demo']['poster_bytes']}B "
          f"qc={manifest['quality']['score']}")

    # 6) fit=contain 成片 + letterbox_exempt：黑边不再被误判模糊
    land = synth_landscape(tmp / "landscape.mp4")
    tl_contain = timeline_from_storyboard(
        [{"path": land, "out": 2.0}], fit="contain",
        title="p4 contain 黑边演示")
    m_contain = render(tl_contain, tmp / "contain-out.mp4", preset="preview",
                       quality=True, quality_letterbox_exempt=True,
                       work_dir=tmp)
    result["contain_export_demo"] = {
        "scenario": "横屏素材 fit=contain 进竖屏：默认按全幅统计会报模糊，"
                    "quality_letterbox_exempt=True 裁掉黑边后 100 分",
        "fit": m_contain["fit"],
        "probe": m_contain["probe"],
        "quality": brief(m_contain["quality"]),
        "output": m_contain["output"],
    }
    print(f"[contain] qc={m_contain['quality']['score']} "
          f"letterbox={m_contain['quality'].get('letterbox')}")

    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2),
                        encoding="utf-8")
    print(f"报告已写入 {out_path}")


if __name__ == "__main__":
    main()
