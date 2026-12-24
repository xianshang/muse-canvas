import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import express from "express";
import { FsStorage } from "../storage/fs-storage.js";
import { checkFfmpegHealth, VideoStudioService } from "./ffmpeg.js";
import { mountVideo } from "../server/video.js";

function runFfmpeg(args: string[]) {
    return new Promise<void>((resolve, reject) => {
        const proc = spawn("ffmpeg", args, { stdio: "ignore" });
        proc.once("error", reject);
        proc.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`))));
    });
}

describe("Local FFmpeg Video Stitching & Export Service", () => {
    it("uploads clips, stitches video + silent video + still image with crossfade, streams Range MP4, and saves to workspace", async () => {
        const health = await checkFfmpegHealth();
        assert.equal(health.available, true, "ffmpeg/ffprobe must be installed");

        const dir = await mkdtemp(path.join(tmpdir(), "video-studio-"));
        const storage = await FsStorage.open(dir);
        const video = await VideoStudioService.open(storage);
        const app = express();
        mountVideo(app, video);
        const server = createServer(app);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

        try {
            // 生成 3 个合成测试素材：有声视频(2s)、无声视频(2s, 不同分辨率)、静态图 PNG
            const clip1Path = path.join(dir, "clip1.mp4");
            const clip2Path = path.join(dir, "clip2.mp4");
            const imgPath = path.join(dir, "still.png");

            await Promise.all([
                runFfmpeg([
                    "-y",
                    "-f", "lavfi", "-i", "color=c=blue:s=640x360:d=2:r=30",
                    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    clip1Path,
                ]),
                runFfmpeg([
                    "-y",
                    "-f", "lavfi", "-i", "color=c=red:s=320x240:d=2:r=24",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p",
                    clip2Path,
                ]),
                runFfmpeg([
                    "-y",
                    "-f", "lavfi", "-i", "color=c=green:s=480x480:d=1",
                    "-frames:v", "1",
                    imgPath,
                ]),
            ]);

            // 1) 上传两个视频片段和一张图片
            const up1Res = await fetch(`${baseUrl}/api/video/upload`, {
                method: "POST",
                headers: { "content-type": "video/mp4", "x-file-name": "clip1.mp4" },
                body: await readFile(clip1Path),
            });
            assert.equal(up1Res.status, 201);
            const up1 = (await up1Res.json()).clip;

            const up2Res = await fetch(`${baseUrl}/api/video/upload`, {
                method: "POST",
                headers: { "content-type": "video/mp4", "x-file-name": "clip2.mp4" },
                body: await readFile(clip2Path),
            });
            assert.equal(up2Res.status, 201);
            const up2 = (await up2Res.json()).clip;
            assert.equal(up2.probe.hasAudio, false);

            const upImgRes = await fetch(`${baseUrl}/api/video/upload`, {
                method: "POST",
                headers: { "content-type": "image/png", "x-file-name": "still.png" },
                body: await readFile(imgPath),
            });
            assert.equal(upImgRes.status, 201);
            const upImg = (await upImgRes.json()).clip;

            // 2) 同步提交拼接导出（带 0.4s fade 转场与写回工作区资产）
            const exportRes = await fetch(`${baseUrl}/api/video/export?sync=true`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    title: "Smoke Test Stitch",
                    width: 640,
                    height: 360,
                    fps: 30,
                    format: "mp4",
                    preset: "ultrafast",
                    transition: "fade",
                    transitionDuration: 0.4,
                    saveToWorkspace: true,
                    clips: [
                        { source: { type: "upload", fileId: up1.fileId }, trimStart: 0, trimEnd: 1.5 },
                        { source: { type: "upload", fileId: up2.fileId }, trimStart: 0, trimEnd: 1.5 },
                        { source: { type: "upload", fileId: upImg.fileId }, duration: 1.5 },
                    ],
                }),
            });
            assert.equal(exportRes.status, 200);
            const { job } = await exportRes.json();
            assert.equal(job.status, "completed");
            assert.equal(job.probe.width, 640);
            assert.equal(job.probe.height, 360);
            assert.equal(job.probe.hasVideo, true);
            assert.equal(job.probe.hasAudio, true);
            // 1.5 + 1.5 + 1.5 - 0.4 - 0.4 = 3.7s 左右
            assert.ok(job.probe.duration >= 3.2 && job.probe.duration <= 4.3, `Unexpected duration: ${job.probe.duration}`);
            assert.ok(job.workspaceAssetKey);

            // 3) 验证 HTTP Range 流式播放返回 206 Partial Content
            const rangeRes = await fetch(`${baseUrl}${job.outputUrl}`, {
                headers: { range: "bytes=0-1023" },
            });
            assert.equal(rangeRes.status, 206);
            assert.equal((await rangeRes.arrayBuffer()).byteLength, 1024);

            // 4) 验证成片已成功写入画布工作区 media 资产集合
            const asset = await storage.openAsset("media", job.workspaceAssetKey);
            assert.ok(asset, "Exported MP4 must exist in workspace media storage");
            assert.equal(asset.mime, "video/mp4");
            await asset.handle.close();
        } finally {
            await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
            await storage.close();
            await rm(dir, { recursive: true, force: true });
        }
    });
});
