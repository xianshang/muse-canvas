#!/usr/bin/env python3
"""P4 demo: synthesize 6 test shots + BGM + SFX locally, compose a vertical
final cut, and demonstrate strict license blocking. No real generation,
no account: color blocks + sine tones only, clearly test material."""
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from audio_library import AudioLibrary, LicenseError  # noqa: E402
from compose import render_and_ingest, probe  # noqa: E402
from speech import MockTTS  # noqa: E402

RESULTS = HERE / "results"
WORK = RESULTS / "demo-material"
ASSETS = HERE / "data" / "assets"
AUDIO = HERE / "data" / "audio"

# 3 场 6 镜头, mirrors the P3 demo structure
SHOTS = [
    ("0x2b3a55", 440, "平安夜，雪下得不大。", "cut"),
    ("0x54426b", 494, "小满在便利店门口等了很久。", "xfade"),
    ("0x7a4a3a", 523, "手里的平安果都捂热了。", "cut"),
    ("0x3a5a4a", 587, "他说十点到，现在十点零七。", "xfade"),
    ("0x8a6a2a", 659, "门铃响了，是他。", "cut"),
    ("0xb05a3a", 784, "平安果给你，平安夜快乐。", "cut"),
]
SHOT_SECONDS = 3.0


def run(cmd):
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr[-1500:])


def synth_shots():
    WORK.mkdir(parents=True, exist_ok=True)
    paths = []
    for i, (color, freq, _line, _t) in enumerate(SHOTS, 1):
        path = WORK / f"shot{i}.mp4"
        run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
             "-threads", "2",
             "-f", "lavfi", "-i",
             f"color=c={color}:s=540x960:r=30:d={SHOT_SECONDS + 1}",
             "-f", "lavfi", "-i",
             f"sine=frequency={freq}:sample_rate=48000:d={SHOT_SECONDS + 1}",
             "-vf", f"drawtext=text='SHOT {i}':fontsize=64:fontcolor=white:"
                    f"x=(w-text_w)/2:y=(h-text_h)/2",
             "-af", "volume=0.25",
             "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
             "-c:a", "aac", "-shortest", str(path)])
        paths.append(path)
    return paths


def synth_bgm():
    path = WORK / "bgm-chord.wav"
    # soft C-major chord pad, self-generated => commercial license is honest
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", "sine=frequency=261.63:sample_rate=48000:d=20",
         "-f", "lavfi", "-i", "sine=frequency=329.63:sample_rate=48000:d=20",
         "-f", "lavfi", "-i", "sine=frequency=392.00:sample_rate=48000:d=20",
         "-filter_complex",
         "[0][1][2]amix=inputs=3:normalize=0,volume=0.12,"
         "afade=t=in:st=0:d=1,afade=t=out:st=18:d=2[a]",
         "-map", "[a]", str(path)])
    return path


def synth_sfx():
    path = WORK / "sfx-doorbell.wav"
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i",
         "sine=frequency=1318:sample_rate=48000:d=0.6",
         "-af", "volume=0.5,afade=t=out:st=0.2:d=0.4", str(path)])
    return path


def main():
    RESULTS.mkdir(parents=True, exist_ok=True)
    shot_paths = synth_shots()
    bgm_path, sfx_path = synth_bgm(), synth_sfx()

    lib = AudioLibrary(AUDIO)
    bgm_item = lib.add_file(bgm_path, "bgm", title="合成和弦垫(演示)",
                            license="commercial",
                            source="ffmpeg sine 合成,自生成")
    sfx_item = lib.add_file(sfx_path, "sfx", title="合成门铃(演示)",
                            license="commercial",
                            source="ffmpeg sine 合成,自生成")
    # unknown-license item needs distinct bytes to avoid dedupe with bgm
    unknown_path = WORK / "bgm-unknown.wav"
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:d=5",
         "-af", "volume=0.1", str(unknown_path)])
    unknown_item = lib.add_file(unknown_path, "bgm",
                                title="来源不明BGM(演示)",
                                license="unknown", source="未记录")

    # mock TTS placeholder for one line, to exercise the speech interface
    tts = MockTTS().synthesize(SHOTS[5][2], WORK / "tts-placeholder.wav")
    print(f"mock TTS: {tts['provider']} -> {tts['seconds']:.2f}s")

    clips = []
    for i, (path, (_c, _f, line, trans)) in enumerate(
            zip(shot_paths, SHOTS), 1):
        clips.append({"path": str(path), "shot_id": i,
                      "in": 0.5, "out": 0.5 + SHOT_SECONDS,
                      "dialogue": line, "transition_to_next": trans,
                      "transition_duration": 0.5})
    timeline = {
        "title": "平安果(演示合片)", "episode": 1, "clips": clips,
        "audio": {
            "bgm": {"path": bgm_item["path"], "item_id": bgm_item["id"],
                    "volume": 0.5, "fade_in": 0.5, "fade_out": 1.5,
                    "ducking": True},
            "sfx": [{"path": sfx_item["path"], "item_id": sfx_item["id"],
                     "at": 12.2, "volume": 0.9}],
            "dialogue_volume": 1.0,
        },
    }

    # 1) strict commercial export with unknown-license BGM must be blocked
    bad = json.loads(json.dumps(timeline))
    bad["audio"]["bgm"] = {"path": unknown_item["path"],
                           "item_id": unknown_item["id"], "volume": 0.5}
    try:
        render_and_ingest(bad, RESULTS / "should-not-exist.mp4", ASSETS,
                          preset="preview", subtitle_mode="soft",
                          commercial=True, strict_license=True,
                          audio_lib=lib, work_dir=RESULTS)
        print("LICENSE BLOCK: FAILED (render went through)")
    except LicenseError as e:
        print(f"LICENSE BLOCK: OK -> {e}")

    # 2) licensed render, vertical preview preset, soft subtitles
    out = RESULTS / "demo-final-9x16.mp4"
    manifest = render_and_ingest(
        timeline, out, ASSETS, preset="preview", subtitle_mode="soft",
        commercial=True, strict_license=True, audio_lib=lib,
        work_dir=RESULTS)
    (RESULTS / "demo-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"output": str(out), "probe": manifest["probe"],
                      "total_duration": manifest["total_duration"],
                      "asset_id": manifest["asset_id"],
                      "license_report": manifest["license_report"]},
                     ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
