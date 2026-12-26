# P4 合片 + 音源频道 + 视频质检
- `compose.py` — 合片时间线：镜头裁剪、cut/淡化/多类 xfade 转场、画幅/帧率/采样率归一、
  台词 SRT 字幕（软字幕/烧录）、导出预设、loudnorm、成片入资产库 + 来源清单。
  `timeline_from_episode()` 可直接读 P3 编排库某集的已完成镜头，
  合片是统一调度流水线里可被编排层调用的一环，不是手工孤岛。
  - `timeline_from_storyboard(items, title, episode, audio, fit)`：接 reelgraph 风格分镜
    （`path`/`file`、`trimStart`/`trimEnd`、`volume`、`transition`、`transitionDuration`、
    `subtitleText`/`dialogue`），按给定顺序成片。
  - 画幅统一 `fit`：`cover`（默认，裁切铺满）或 `contain`（等比缩放加黑边），可整条时间线设，
    也可逐镜头覆盖。无音轨镜头自动补 `anullsrc` 静音轨。
  - 逐镜头原声 `volume` 0–2（乘 `audio.dialogue_volume`）；BGM/SFX 混音、ducking、淡入淡出同前。
  - 转场：`cut` 硬切；`xfade`/`fade` 交叉淡化；`fadeblack`/`slideleft`/`wipeleft`/`dissolve`
    等 ffmpeg xfade 原生类型透传。转场时长必须小于相邻镜头时长。
  - 全静音混音自动跳过 loudnorm（单遍 loudnorm 遇纯数字静音会输出 NaN，AAC 编码报错），
    也可用 `audio.loudnorm=false` 手动关闭；manifest 的 `loudnorm` 字段记录是否启用。
  - `extract_poster(video, poster_path=None, at=None)`：默认 30% 处（最多 1s）抽 JPEG 封面。
  - `render(..., poster=True, quality=True, quality_threshold=75, quality_blur_hard_fail=False,
    quality_letterbox_exempt=False)`：成片抽封面、跑质检并写入
    manifest（`poster`/`quality`/`loudnorm`/`fit`/`clips[].volume`）。后两个开关原样传给
    `analyze_video_quality`（CLI：`--quality-blur-hard-fail` / `--quality-letterbox-exempt`）。
- `quality.py` — Python 版视频质检（纯标准库 + ffmpeg/ffprobe，评分规则对齐 reelgraph
  `canvasQuality.js`）：2fps 抽 160 宽灰度帧算亮度/对比度/边缘清晰度/运动/暗亮占比，
  `blackdetect`+`freezedetect` 检黑场与静帧，检时长短于预期 80%、短边 < 480。
  0–100 分，默认阈值 75；风格/机位阈值校准 `resolve_thresholds(style_id, shot_id, overrides)`。
  - 模糊判定按帧（默认规则，无开关）：每帧算边缘能量，单帧 < `min_edge_energy` 记偏糊帧，
    `blur_ratio = 偏糊帧数 / 帧数` ≥ `max_blur_ratio`（`resolve_thresholds` 里，默认 0.5，
    柔焦风格 0.7，可用 `thresholds` 覆盖）才判「画面疑似持续模糊」；采样帧数 < 3 时退回
    原来的全片平均边缘能量判定。单个运动镜头/虚焦背景不再把整条拉下水。
  - `analyze_video_quality(video_path, expected_duration=0, threshold=75, style_id="", shot_id="",
    identity_checker=None, identity_references=None, thresholds=None,
    blur_hard_fail=False, letterbox_exempt=False)` → 报告
    `{score, technical_score, passed, threshold, issues, blocked_by, options, technical{...metrics, rules},
    identity, checked_at}`（开 `letterbox_exempt` 时多一个 `letterbox` 字段）。
    `technical` 保留原字段，新增 `blur_ratio`/`blur_frames`/`frame_count`/`blur_basis`
    与逐帧边缘摘要 `edge_min`/`edge_p25`/`edge_median`（不塞整张逐帧列表）。
  - 两个可选开关默认都关，等真实出片几镜后再决定：
    - `blur_hard_fail`：一旦判模糊直接 `passed=False`（分数仍按原规则扣 15 即 85 分），
      `blocked_by` 记 `["blur"]`；关着时模糊片 85 分照常通过。
    - `letterbox_exempt`：先按「跨帧行/列平均亮度 < 20 且紧邻有效行均值 ≥ 35」从四边向内
      连续计数检测上下/左右纯黑边并裁掉，暗场/过暗/对比度/边缘/模糊/运动都在有效画面上统计；
      `letterbox = {detected, exempted, top, bottom, left, right（换算回原分辨率像素）,
      effective_area_ratio, effective_width, effective_height, reason}`。整帧近乎全黑、
      或有效区 < 25%（`LETTERBOX_MIN_EFFECTIVE`）不豁免，照常按全幅扣分。关着时行为与原来
      完全一致（报告里没有 `letterbox` 键）。
  - 人脸漂移可插拔接口 `IdentityChecker`（`check(frames, references)` 返回
    `{available, face_similarity, identity_drift, issues}`）；默认 `NullIdentityChecker`
    标注 `available=false, unavailable=true` 并附问题说明，不参与扣分也不阻塞通过。
    接入后按技术分 0.45 / 人脸分 0.55 加权，`identity_drift=true` 直接不通过。
  - `extract_identity_frames(video, count=5)`：在 8%–92% 均匀取 5 帧 JPEG（data_url）。
  - CLI：`python3 quality.py video.mp4 [--threshold 75] [--expected-duration 5]
    [--style noir_moody] [--shot stable] [--identity] [--frames-dir DIR]
    [--blur-hard-fail] [--letterbox-exempt] [--out report.json] [--no-fail-exit]`，
    退出码 0 通过 / 1 未通过。
- `quality_gate.py` — 单镜生成后的质检闸门：
  `QualityGate(threshold=75, max_retries=1, ..., blur_hard_fail=False, letterbox_exempt=False)`、
  `ShotQualityGate`（读 p3 镜头 dict 的 `seconds`/`style`/`shot_id` 作期望时长与阈值校准），
  两个开关存成属性、`inspect()` 透传给 `analyze_video_quality` 并出现在 `config()` 里；
  `generate_with_quality(generate_fn, gate)`
  通用重试循环（`generate_fn(feedback, attempt)` 返回路径或 `(路径, meta)`），返回
  `{passed, attempts, history[], feedback_history, final, final_path, threshold, max_retries}`；
  `build_retry_prompt(feedback)` 生成带问题清单的修正提示词块。质检不可用/抛错时降级为
  通过且不重试。
- `audio_library.py` — 音源库：BGM/SFX/环境音/人声四类，授权标签
  （可商用/需署名/仅个人/未知），商用导出校验，未知授权严格模式拦截。
- `speech.py` — TTS/ASR Provider 接口 + mock 实现（占位音轨/回显台词，
  不是真实语音模型）。
- `demo.py` — 合成 6 段测试镜头 + BGM + SFX，导出竖屏成片并演示授权拦截。
- `quality_demo.py` — 质检 + 导出演示：真实样本（默认
  `/workspace/reelgraph-studio/server/data/media/job_3fd1dc60d0ec30f91f.mp4`）评分与抽帧、
  合成好片/黑片/模糊片/静帧片/半糊片/contain 黑边片评分、黑片触发带反馈重试、
  阈值 90 下模糊片重试、`blur_hard_fail` 下模糊片 85 分仍不通过并重试、
  `switches_demo`（模糊片、contain 黑边片、纯黑片、真实样本在开关开/关下的分数对比）、
  真实样本+合成镜头混剪（淡化转场+BGM+软字幕+封面+成片质检）、
  `contain_export_demo`（横屏素材 `fit=contain` 进竖屏 + `quality_letterbox_exempt=True`），
  报告写 `results/quality-demo.json`，抽帧在 `results/quality-demo-frames/`。
- `test_p4.py` — 22 项测试；`test_quality.py` — 75 项测试（质检+逐帧模糊+两开关+闸门+p3 集成）；
  `test_export.py` — 35 项测试（导出补齐 + 质检开关透传）。

## 与分镜出片流程（p3）的接线
- `Orchestrator(..., quality_gate=ShotQualityGate(...))` 或 CLI：
  `python3 p3/orchestrator.py run <project> --episode 1 --quality --quality-threshold 75 --quality-retries 1
  [--quality-blur-hard-fail] [--quality-letterbox-exempt]`。
  不传 `--quality` 时行为与原来完全一致；后两个开关默认关，只在传了 `--quality` 时生效。
- 每个镜头生成并入资产库后自动质检，记录到 `shot_quality` 表（attempt/asset_id/score/passed/
  issues/feedback/report_json/created）。未通过且未超重试次数：镜头回到 `ready`、
  `generation_round+1`（幂等键随之变化）、`error_category=quality_retry`，下一轮提示词追加
  `build_retry_prompt(feedback)` 并在 `params.x_quality` 标记 `{attempt, feedback}`。
  最终仍未通过：`error_category=quality_warning`，镜头仍 completed（交付不阻塞）。
  `run_queue` 的 summary 增加 `quality_reports` 与 `quality_retries`；事件
  `quality_retry`/`quality_passed`/`quality_failed`；`python3 p3/orchestrator.py quality <shot>`
  回读尝试历史；`orch.quality_history(shot_id)` 同数据。
- MCP：`run_queue` 新增可选 `quality_threshold`(1–100)/`quality_retries`(0–5)（仅本次调用生效，
  结束恢复原闸门）以及 `quality_blur_hard_fail`/`quality_letterbox_exempt`(bool，默认 false)；
  `compose_episode` 新增 `quality`(bool)/`quality_threshold`/`quality_blur_hard_fail`/
  `quality_letterbox_exempt`，返回带 `quality`。

## 运行
`python3 demo.py` / `python3 test_p4.py` / `python3 test_quality.py` / `python3 test_export.py` /
`python3 quality_demo.py`
CLI 合片：`python3 compose.py timeline.json --out final.mp4 --preset preview [--fit cover|contain] [--subtitle soft|burn|none] [--poster] [--quality] [--quality-threshold 75] [--quality-blur-hard-fail] [--quality-letterbox-exempt]`
CLI 质检：`python3 quality.py final.mp4 --threshold 75 [--expected-duration 15] [--identity] [--blur-hard-fail] [--letterbox-exempt]`
