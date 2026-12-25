import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCommand } from "./ffmpeg.js";
import {
    buildFeedbackRerollPrompt,
    evaluateVideoQc,
    parseBlackdetect,
    parseBlurdetect,
    parseFreezedetect,
    parseSignalstats,
    runVideoQcFile,
} from "./video-qc.js";

async function synth(filePath: string, args: string[]): Promise<void> {
    await runCommand("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args, filePath]);
}

test("纯函数：blackdetect / freezedetect（未闭合用总时长补全）/ signalstats / blurdetect(nan 忽略) 解析", () => {
    const black = parseBlackdetect(
        "[blackdetect @ 0x1] black_start:0 black_end:1.95833 black_duration:1.95833\n[blackdetect @ 0x1] black_start:2.5 black_end:2.5 black_duration:0",
    );
    assert.equal(black.length, 1);
    assert.deepEqual(black[0], { startSec: 0, endSec: 1.96, durationSec: 1.96 });

    const openFreeze = parseFreezedetect("lavfi.freezedetect.freeze_start: 0\n", 3);
    assert.deepEqual(openFreeze, [{ startSec: 0, endSec: 3, durationSec: 3 }]);

    const closedFreeze = parseFreezedetect(
        "lavfi.freezedetect.freeze_start: 0.5\nlavfi.freezedetect.freeze_duration: 1.2\nlavfi.freezedetect.freeze_end: 1.7\n",
        4,
    );
    assert.equal(closedFreeze.length, 1);
    assert.deepEqual(closedFreeze[0], { startSec: 0.5, endSec: 1.7, durationSec: 1.2 });

    const luma = parseSignalstats(
        [
            "frame:0 pts:0 pts_time:0",
            "lavfi.signalstats.YMIN=16",
            "lavfi.signalstats.YAVG=126.5",
            "lavfi.signalstats.YMAX=235",
            "frame:1 pts:1 pts_time:0.04",
            "lavfi.signalstats.YMIN=16",
            "lavfi.signalstats.YAVG=130.5",
            "lavfi.signalstats.YMAX=235",
        ].join("\n"),
    );
    assert.equal(luma.frames, 2);
    assert.equal(luma.avg, 128.5);
    assert.equal(luma.min, 16);
    assert.equal(luma.max, 235);

    const blur = parseBlurdetect(
        ["lavfi.blur=nan", "lavfi.blur=4.5", "lavfi.blur=6.5", "lavfi.blur=nan"].join("\n"),
    );
    assert.equal(blur.frames, 2);
    assert.equal(blur.mean, 5.5);
    assert.equal(blur.max, 6.5);
    assert.deepEqual(parseBlurdetect("lavfi.blur=nan"), { mean: null, max: null, frames: 0 });
});

test("纯函数：evaluateVideoQc 判定时长/黑场/曝光/模糊/静帧并生成中文问题列表", () => {
    const clean = evaluateVideoQc(
        {
            durationSec: 5,
            width: 720,
            height: 1280,
            fps: 25,
            hasAudio: true,
            videoCodec: "h264",
            luma: { avg: 120, min: 20, max: 220, frames: 125 },
            blur: { mean: 5, max: 8, frames: 125 },
            blackSegments: [],
            freezeSegments: [],
        },
        { targetDurationSec: 5 },
    );
    assert.equal(clean.passed, true);
    assert.deepEqual(clean.issues, []);

    const bad = evaluateVideoQc(
        {
            durationSec: 1.2,
            width: 720,
            height: 1280,
            fps: 25,
            hasAudio: false,
            videoCodec: "h264",
            luma: { avg: 15, min: 16, max: 16, frames: 30 },
            blur: { mean: 40, max: 46, frames: 30 },
            blackSegments: [{ startSec: 0, endSec: 1.2, durationSec: 1.2 }],
            freezeSegments: [{ startSec: 0, endSec: 1.2, durationSec: 1.2 }],
        },
        { targetDurationSec: 5 },
    );
    assert.equal(bad.passed, false);
    const codes = bad.issues.map((i) => i.code);
    for (const code of ["duration", "black", "underexposed", "blur", "freeze"]) {
        assert.ok(codes.includes(code as never), `应包含问题项 ${code}`);
    }
    assert.ok(bad.issues.some((i) => i.label.includes("黑场 0.0–1.2s")));
    assert.ok(bad.issues.some((i) => i.label.includes("静帧 0.0–1.2s")));

    const bright = evaluateVideoQc({
        durationSec: 2,
        width: 320,
        height: 240,
        fps: 25,
        hasAudio: false,
        videoCodec: "h264",
        luma: { avg: 235, min: 235, max: 235, frames: 50 },
        blur: { mean: null, max: null, frames: 0 },
        blackSegments: [],
        freezeSegments: [],
    });
    assert.equal(bright.passed, false);
    assert.deepEqual(
        bright.issues.map((i) => i.code),
        ["overexposed"],
    );
});

test("纯函数：buildFeedbackRerollPrompt 把具体问题拼进提示词作为修正说明", () => {
    const prompt = buildFeedbackRerollPrompt(
        "雨夜霓虹中女主回头望向镜头",
        [
            { label: "黑场 0.0–2.0s", detail: "检测到 2.00s 连续黑场（pix_th=0.1）。" },
            { label: "画面模糊", detail: "blurdetect 平均模糊度 40（阈值 ≤ 25）。" },
        ],
        "结尾镜头稍微拉远",
    );
    assert.ok(prompt.startsWith("雨夜霓虹中女主回头望向镜头"));
    assert.ok(prompt.includes("【质检问题修正要求】"));
    assert.ok(prompt.includes("1. 黑场 0.0–2.0s：检测到 2.00s 连续黑场"));
    assert.ok(prompt.includes("2. 画面模糊：blurdetect 平均模糊度 40"));
    assert.ok(prompt.includes("补充修正要求：结尾镜头稍微拉远"));
    assert.ok(prompt.includes("保持人物身份与服装"));

    // 无问题且无补充说明时原样返回
    assert.equal(buildFeedbackRerollPrompt("  原始提示词  ", []), "原始提示词");
});

test("ffmpeg 合成视频实测：清晰动态视频通过，黑场/静帧/过曝/模糊/时长不符分别检出", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "muse-video-qc-"));
    try {
        const good = path.join(dir, "good.mp4");
        await synth(good, [
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=320x240:rate=25:duration=2",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=2",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
        ]);
        const goodResult = await runVideoQcFile(good, { targetDurationSec: 2 });
        assert.equal(goodResult.passed, true, `清晰动态视频应通过质检：${JSON.stringify(goodResult.issues)}`);
        assert.equal(goodResult.metrics.hasAudio, true);
        assert.ok(goodResult.metrics.blur.mean !== null && goodResult.metrics.blur.mean < 25);
        assert.ok(goodResult.metrics.luma.avg !== null && goodResult.metrics.luma.avg > 38);

        // 时长不符：2s 视频按 6s 目标质检
        const durationResult = await runVideoQcFile(good, { targetDurationSec: 6 });
        assert.equal(durationResult.passed, false);
        assert.ok(durationResult.issues.some((i) => i.code === "duration" && i.label === "时长不足"));

        // 黑场视频：黑场 + 欠曝 + 静帧
        const black = path.join(dir, "black.mp4");
        await synth(black, ["-f", "lavfi", "-i", "color=c=black:size=320x240:rate=25:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
        const blackResult = await runVideoQcFile(black, { targetDurationSec: 2 });
        assert.equal(blackResult.passed, false);
        assert.ok(blackResult.issues.some((i) => i.code === "black"));
        assert.ok(blackResult.issues.some((i) => i.code === "underexposed"));
        assert.ok(blackResult.metrics.blackSegments.length >= 1);

        // 静态灰场：静帧（freeze_start 未闭合时用总时长补全）
        const gray = path.join(dir, "gray.mp4");
        await synth(gray, ["-f", "lavfi", "-i", "color=c=gray:size=320x240:rate=25:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
        const grayResult = await runVideoQcFile(gray, { targetDurationSec: 2 });
        assert.equal(grayResult.passed, false);
        const freezeIssue = grayResult.issues.find((i) => i.code === "freeze");
        assert.ok(freezeIssue, "静态画面应检出静帧");
        assert.ok(grayResult.metrics.freezeSegments[0].endSec >= 1.9);

        // 过曝白场
        const white = path.join(dir, "white.mp4");
        await synth(white, ["-f", "lavfi", "-i", "color=c=white:size=320x240:rate=25:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
        const whiteResult = await runVideoQcFile(white, { targetDurationSec: 2 });
        assert.ok(whiteResult.issues.some((i) => i.code === "overexposed"));

        // 重度模糊动态画面
        const blurry = path.join(dir, "blurry.mp4");
        await synth(blurry, [
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=320x240:rate=25:duration=2,boxblur=20:3",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
        ]);
        const blurResult = await runVideoQcFile(blurry, { targetDurationSec: 2 });
        assert.equal(blurResult.passed, false);
        assert.ok(blurResult.issues.some((i) => i.code === "blur"));
        assert.ok(blurResult.metrics.blur.mean !== null && blurResult.metrics.blur.mean > 25);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
