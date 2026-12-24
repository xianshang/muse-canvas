#!/usr/bin/env python3
"""Compositing timeline: shots -> one finished cut via FFmpeg.

Timeline dict:
{
  "title": str, "episode": int (optional),
  "clips": [{"path": str, "asset_id": str?, "shot_id": int?,
             "in": float, "out": float|None, "dialogue": str,
             "transition_to_next": "cut"|"xfade", "transition_duration": float}],
  "audio": {
     "bgm": {"path": str, "item_id": str?, "volume": 0.25,
             "fade_in": 0.5, "fade_out": 1.0, "ducking": True},
     "sfx": [{"path": str, "item_id": str?, "at": float, "volume": 0.8}],
     "dialogue_volume": 1.0
  }
}

Video chain is built left-to-right: cut = concat filter, xfade = xfade +
acrossfade, so mixed transitions keep exact schedule math.
"""
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "p1"))
from assets import AssetLibrary  # noqa: E402

PRESETS = {
    "short_drama_9_16": {"width": 1080, "height": 1920, "fps": 30,
                         "crf": 20, "audio_bitrate": "160k"},
    "landscape_16_9": {"width": 1920, "height": 1080, "fps": 30,
                       "crf": 20, "audio_bitrate": "160k"},
    "preview": {"width": 540, "height": 960, "fps": 30,
                "crf": 28, "audio_bitrate": "96k"},
}
SAMPLE_RATE = 48000


def ffmpeg_version():
    out = subprocess.run(["ffmpeg", "-version"], capture_output=True,
                         text=True).stdout.splitlines()
    return out[0] if out else "unknown"


def probe(path):
    out = subprocess.run(
        ["ffprobe", "-v", "quiet", "-print_format", "json",
         "-show_format", "-show_streams", str(path)],
        capture_output=True, text=True)
    data = json.loads(out.stdout or "{}")
    streams = data.get("streams", [])
    video = next((s for s in streams if s["codec_type"] == "video"), {})
    audio = next((s for s in streams if s["codec_type"] == "audio"), {})
    subs = [s for s in streams if s["codec_type"] == "subtitle"]
    return {
        "duration": float(data.get("format", {}).get("duration", 0)),
        "width": video.get("width"), "height": video.get("height"),
        "video_codec": video.get("codec_name"),
        "audio_codec": audio.get("codec_name"),
        "sample_rate": int(audio["sample_rate"]) if audio else None,
        "subtitle_streams": len(subs),
        "size": int(data.get("format", {}).get("size", 0)),
    }


def clip_duration(clip):
    if clip.get("out") is None:
        raise ValueError("clip 需要 out 点（或先 probe 补齐）")
    dur = float(clip["out"]) - float(clip.get("in", 0))
    if dur <= 0:
        raise ValueError(f"clip 时长必须为正: {clip}")
    return dur


def compute_schedule(clips):
    """Return per-clip start/duration and total; xfade overlaps neighbours."""
    schedule, t = [], 0.0
    for i, clip in enumerate(clips):
        dur = clip_duration(clip)
        schedule.append({"index": i, "start": round(t, 3),
                         "duration": round(dur, 3)})
        trans = clip.get("transition_to_next", "cut")
        overlap = float(clip.get("transition_duration", 0.5)) \
            if trans == "xfade" and i < len(clips) - 1 else 0.0
        if overlap >= dur:
            raise ValueError("转场时长必须小于镜头时长")
        t += dur - overlap
    return schedule, round(t, 3)


def _srt_time(sec):
    ms = int(round(sec * 1000))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def build_srt(clips, schedule):
    cues = []
    for clip, shot in zip(clips, schedule):
        text = (clip.get("dialogue") or "").strip()
        if not text:
            continue
        start = shot["start"] + 0.1
        end = shot["start"] + shot["duration"] - 0.1
        cues.append((start, max(end, start + 0.5), text))
    return "\n\n".join(
        f"{i}\n{_srt_time(a)} --> {_srt_time(b)}\n{text}"
        for i, (a, b, text) in enumerate(cues, 1)) + ("\n" if cues else "")


def timeline_from_episode(orch_db, asset_root, project_id, episode):
    """Read completed shots of one episode from the P3 orchestrator DB."""
    import sqlite3
    db = sqlite3.connect(orch_db)
    db.row_factory = sqlite3.Row
    rows = db.execute(
        "SELECT * FROM shots WHERE project_id=? AND episode=? "
        "ORDER BY scene_id, shot_no", (project_id, episode)).fetchall()
    lib = AssetLibrary(asset_root)
    clips, missing = [], []
    for r in rows:
        if r["status"] != "completed" or not r["asset_id"]:
            missing.append({"shot_id": r["id"], "status": r["status"]})
            continue
        asset = lib.get(r["asset_id"])
        if not asset:
            missing.append({"shot_id": r["id"], "status": "asset_missing"})
            continue
        dur = probe(asset["path"])["duration"] or r["seconds"]
        clips.append({"path": asset["path"], "asset_id": r["asset_id"],
                      "shot_id": r["id"], "in": 0.0, "out": float(dur),
                      "dialogue": r["dialogue"] or "",
                      "transition_to_next": "cut",
                      "transition_duration": 0.5})
    return {"title": f"project{project_id}-ep{episode}", "episode": episode,
            "clips": clips, "missing": missing, "audio": {}}


def build_mix_filter(dialogue_label, bgm_label, sfx_labels, total,
                     bgm_cfg=None):
    """Filter fragment mixing dialogue + ducked BGM + timed SFX.

    Inputs are already-normalized labels; returns (filter_str, out_label).
    Ducking: BGM through sidechaincompress keyed by a split of dialogue.
    """
    bgm_cfg = bgm_cfg or {}
    parts, mix_inputs = [], []
    if bgm_label and bgm_cfg.get("ducking", True):
        parts.append(f"[{dialogue_label}]asplit=2[dlg][key]")
        parts.append(f"[{bgm_label}][key]sidechaincompress="
                     f"threshold=0.02:ratio=8:attack=20:release=300[bgmduck]")
        mix_inputs += ["[dlg]", "[bgmduck]"]
    else:
        mix_inputs.append(f"[{dialogue_label}]")
        if bgm_label:
            mix_inputs.append(f"[{bgm_label}]")
    mix_inputs += [f"[{s}]" for s in sfx_labels]
    if len(mix_inputs) == 1:
        parts.append(f"{mix_inputs[0]}anull[amixed]")
    else:
        parts.append("".join(mix_inputs) +
                     f"amix=inputs={len(mix_inputs)}:duration=first:"
                     f"normalize=0[amixed]")
    parts.append("[amixed]loudnorm=I=-14:TP=-1.5:LRA=11,"
                 "alimiter=limit=0.95[aout]")
    return ";".join(parts), "aout"


def render(timeline, out_path, preset="preview", subtitle_mode="soft",
           commercial=False, strict_license=False, audio_lib=None,
           work_dir=None):
    """Render timeline to out_path; returns manifest dict."""
    clips = timeline["clips"]
    if not clips:
        raise ValueError("时间线没有镜头")
    cfg = dict(PRESETS[preset])
    cfg.update(timeline.get("preset_overrides", {}))
    schedule, total = compute_schedule(clips)
    audio = timeline.get("audio") or {}

    # license gate before any rendering work
    license_report = {"violations": [], "warnings": [], "attributions": []}
    item_ids = []
    if audio.get("bgm", {}).get("item_id"):
        item_ids.append(audio["bgm"]["item_id"])
    item_ids += [s["item_id"] for s in audio.get("sfx", []) if s.get("item_id")]
    if item_ids:
        if audio_lib is None:
            raise ValueError("时间线引用了音源 item_id 但未提供 audio_lib")
        license_report = audio_lib.check_export(
            item_ids, commercial=commercial, strict=strict_license)

    work = Path(work_dir or Path(out_path).parent)
    work.mkdir(parents=True, exist_ok=True)
    srt_text = build_srt(clips, schedule)
    srt_path = work / (Path(out_path).stem + ".srt")
    if srt_text:
        srt_path.write_text(srt_text, encoding="utf-8")

    inputs, filters = [], []
    for clip in clips:
        inputs += ["-i", clip["path"]]
    bgm = audio.get("bgm")
    bgm_idx = None
    if bgm:
        bgm_idx = len(clips)
        inputs += ["-stream_loop", "-1", "-i", bgm["path"]]
    sfx = audio.get("sfx", [])
    sfx_start = len(clips) + (1 if bgm else 0)
    for s in sfx:
        inputs += ["-i", s["path"]]

    w, h, fps = cfg["width"], cfg["height"], cfg["fps"]
    for i, clip in enumerate(clips):
        start_in, dur = float(clip.get("in", 0)), clip_duration(clip)
        filters.append(
            f"[{i}:v]trim=start={start_in}:duration={dur},setpts=PTS-STARTPTS,"
            f"scale={w}:{h}:force_original_aspect_ratio=increase,"
            f"crop={w}:{h},fps={fps},setsar=1,settb=AVTB,format=yuv420p[v{i}]")
        filters.append(
            f"[{i}:a]atrim=start={start_in}:duration={dur},"
            f"asetpts=PTS-STARTPTS,aresample={SAMPLE_RATE},"
            f"volume={audio.get('dialogue_volume', 1.0)}[a{i}]")

    vcur, acur, cur_dur = "v0", "a0", schedule[0]["duration"]
    for i in range(1, len(clips)):
        prev = clips[i - 1]
        trans = prev.get("transition_to_next", "cut")
        td = float(prev.get("transition_duration", 0.5))
        if trans == "xfade":
            offset = cur_dur - td
            filters.append(
                f"[{vcur}][v{i}]xfade=transition=fade:duration={td}:"
                f"offset={offset:.3f},settb=AVTB[vx{i}]")
            filters.append(f"[{acur}][a{i}]acrossfade=d={td}[ax{i}]")
            cur_dur += schedule[i]["duration"] - td
        else:
            filters.append(f"[{vcur}][v{i}]concat=n=2:v=1:a=0,settb=AVTB[vx{i}]")
            filters.append(f"[{acur}][a{i}]concat=n=2:v=0:a=1[ax{i}]")
            cur_dur += schedule[i]["duration"]
        vcur, acur = f"vx{i}", f"ax{i}"

    if subtitle_mode == "burn" and srt_text:
        esc = str(srt_path).replace("\\", "/").replace(":", "\\:") \
            .replace("'", "\\'")
        filters.append(f"[{vcur}]subtitles='{esc}':force_style="
                       f"'FontSize=18,Outline=1'[vfinal]")
        vcur = "vfinal"

    bgm_label = None
    if bgm:
        fade_in = float(bgm.get("fade_in", 0.5))
        fade_out = float(bgm.get("fade_out", 1.0))
        filters.append(
            f"[{bgm_idx}:a]atrim=0:{total},asetpts=PTS-STARTPTS,"
            f"aresample={SAMPLE_RATE},volume={bgm.get('volume', 0.25)},"
            f"afade=t=in:st=0:d={fade_in},"
            f"afade=t=out:st={max(0, total - fade_out):.3f}:d={fade_out}[bgm]")
        bgm_label = "bgm"
    sfx_labels = []
    for j, s in enumerate(sfx):
        delay = int(float(s.get("at", 0)) * 1000)
        filters.append(
            f"[{sfx_start + j}:a]aresample={SAMPLE_RATE},"
            f"volume={s.get('volume', 0.8)},adelay={delay}:all=1[sfx{j}]")
        sfx_labels.append(f"sfx{j}")

    mix_filter, aout = build_mix_filter(acur, bgm_label, sfx_labels, total,
                                        bgm or {})
    filters.append(mix_filter)

    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
           "-threads", "2"] + inputs + [
        "-filter_complex", ";".join(filters),
        "-map", f"[{vcur}]", "-map", f"[{aout}]"]
    if subtitle_mode == "soft" and srt_text:
        cmd = cmd[:cmd.index("-filter_complex")] + \
            ["-i", str(srt_path)] + cmd[cmd.index("-filter_complex"):]
        cmd += ["-map", f"{sfx_start + len(sfx)}:s", "-c:s", "mov_text",
                "-metadata:s:s:0", "language=zho"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", str(cfg["crf"]),
            "-r", str(fps), "-c:a", "aac", "-b:a", cfg["audio_bitrate"],
            "-ar", str(SAMPLE_RATE), "-t", f"{total:.3f}",
            "-movflags", "+faststart", str(out_path)]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg 合片失败:\n{proc.stderr[-2000:]}")

    manifest = {
        "title": timeline.get("title", ""), "episode": timeline.get("episode"),
        "preset": preset, "preset_config": cfg,
        "subtitle_mode": subtitle_mode if srt_text else "none",
        "schedule": schedule, "total_duration": total,
        "clips": [{"shot_id": c.get("shot_id"), "asset_id": c.get("asset_id"),
                   "path": c["path"], "in": c.get("in", 0), "out": c["out"],
                   "transition_to_next": c.get("transition_to_next", "cut")}
                  for c in clips],
        "audio_items": item_ids, "license_report": license_report,
        "commercial": commercial, "strict_license": strict_license,
        "ffmpeg": ffmpeg_version(), "output": str(out_path),
        "probe": probe(out_path),
    }
    return manifest


def render_and_ingest(timeline, out_path, asset_root, **kw):
    manifest = render(timeline, out_path, **kw)
    lib = AssetLibrary(asset_root)
    asset = lib.add_bytes(
        Path(out_path).read_bytes(), kind="final_cut",
        filename=Path(out_path).name, mime="video/mp4",
        prompt=timeline.get("title", ""), model="ffmpeg-compose",
        params={"preset": manifest["preset"],
                "episode": manifest["episode"],
                "clips": manifest["clips"],
                "audio_items": manifest["audio_items"],
                "license_report": manifest["license_report"],
                "ffmpeg": manifest["ffmpeg"]},
        source="p4-compose")
    manifest["asset_id"] = asset["id"]
    manifest["asset_deduplicated"] = asset.get("deduplicated", False)
    return manifest


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser(description="P4 合片")
    ap.add_argument("timeline_json")
    ap.add_argument("--out", required=True)
    ap.add_argument("--preset", default="preview", choices=list(PRESETS))
    ap.add_argument("--subtitle", default="soft",
                    choices=["soft", "burn", "none"])
    ap.add_argument("--commercial", action="store_true")
    ap.add_argument("--strict-license", action="store_true")
    args = ap.parse_args()
    tl = json.loads(Path(args.timeline_json).read_text(encoding="utf-8"))
    print(json.dumps(render(tl, args.out, preset=args.preset,
                            subtitle_mode=args.subtitle,
                            commercial=args.commercial,
                            strict_license=args.strict_license),
                     ensure_ascii=False, indent=2))
