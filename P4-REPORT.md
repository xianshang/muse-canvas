# P4 报告：合片 + 音源频道

日期：2026-12-24（Asia/Shanghai）。真实账号未碰；镜头素材为本地合成测试片段
（色块+正弦音），不冒充真实生成。

## 环境

- ffmpeg / ffprobe 9.1 本机可用；xfade、acrossfade、sidechaincompress、
  loudnorm、subtitles(libass)、drawtext、libx264、mov_text 均在。
- 内存紧：ffmpeg 限 2 线程，演示用 540x960。

## 合片管线（p4/compose.py）

- 时间线输入两种：独立 JSON，或 `timeline_from_episode()` 直接读 P3 编排库
  某集已完成镜头（镜头序即粗剪序，台词带入字幕，未完成镜头列入 missing）。
  合片是统一调度流水线的一环，可由编排层按集调用，不需逐个手工派活。
- 每镜头：入/出点裁剪 → scale+crop 统一画幅 → fps/setsar/settb 归一 →
  音频 aresample 48k。转场左到右链式构建：cut=concat，xfade=xfade+acrossfade，
  两种可混排，调度表（compute_schedule）与实际时长严格一致。
- 字幕：台词按调度表生成 SRT，软字幕（mov_text 轨）或烧录（libass）二选一。
- 预设：short_drama_9_16（1080x1920）、landscape_16_9（1920x1080）、
  preview（540x960 低码率）；均含 loudnorm I=-14/TP=-1.5 + limiter。
- 成片入 p1 资产库（kind=final_cut），params 带来源清单：镜头资产/shot_id、
  裁剪与转场、音源 item、授权校验报告、ffmpeg 版本、预设。

## 音源频道（p4/audio_library.py）

- 四类：BGM / SFX / 环境音 / 人声；SQLite+内容寻址文件，sha256 去重。
- 授权标签：commercial 可商用 / attribution 需署名 / personal 仅个人 /
  unknown 未知，带来源与署名文本。
- 导出校验：商用导出时 personal/unknown 为违规，attribution 放行并产出
  署名清单；严格模式违规直接拦截（LicenseError，在渲染前），非严格模式
  返回违规/警告清单；非商用未知授权只警告。
- 多轨混音：对白轨 + BGM 轨（sidechaincompress ducking 避让对白，
  音量/淡入淡出可调，循环铺满）+ SFX 轨（adelay 定点触发）→ amix →
  loudnorm。

## TTS/ASR（p4/speech.py）

Provider 接口已定义（synthesize / transcribe / align_cues），mock 实现：
MockTTS 生成占位双音轨（明确标注非真实语音），MockASR 回显已知台词为
带时间 cues。真实模型（如本地 faster-whisper、TTS 服务）后续同接口接入。

## 演示（p4/demo.py，输出 p4/results/）

- 6 段合成镜头（3 场 6 镜头结构，色块+不同音调+SHOT 编号），每段裁 3s，
  转场 cut/xfade 混排（2 处 xfade 各重叠 0.5s）；合成和弦 BGM（自生成，
  可商用）+ 合成门铃 SFX 于 12.2s 触发；台词软字幕。
- 成片 `results/demo-final-9x16.mp4`：17.0s（18 - 2x0.5，与调度表一致），
  540x960 h264 30fps，aac 48kHz，1 条 mov_text 字幕轨，263KB；
  实测响度 -13.4 LUFS（目标 -14）。已入资产库 asset_1b97b55a1deb9954，
  manifest 在 results/demo-manifest.json。
- 授权拦截演示：未知授权 BGM + 商用 + 严格模式，渲染前被拦截，
  报错含音源 id/标题/原因，未产生文件。

## 测试

22/22 通过（results/test-output.txt）：调度时长（cut/xfade/裁剪）、
转场非法被拒、字幕时间轴、音源去重、四种授权组合、ducking/loudnorm
滤镜生成、mock TTS/ASR、真实小规格渲染后 ffprobe 校验
（时长/分辨率/音轨/字幕轨）。

## 没做到的

- 真实镜头素材合片：等账号授权出真片后用 timeline_from_episode 直读验证。
- 真实 TTS/ASR：接口就绪，模型未接（内存与授权原因）。
- 画布时间线 UI：合片目前是 CLI/编排调用，无拖拽时间线界面。
- loudnorm 单遍动态模式；成片级可加两遍测量模式提升精度。
- 环境音轨未单独演示（与 BGM 同机制，类别已支持）。

## P5 建议

桌面打包：本地服务（编排+提示词库+资产+合片）打包为单机应用，
画布前端接本地 API（节点回显镜头状态、确认门点批、时间线预览），
一键登录授权（会话加密保存），双驱动切换（纯协议优先、浏览器兜底）。
统一调度是核心卖点：一个编排层管拆剧本→绑定→生成→合片全流水线，
而不是把任务逐个派给单个 Muse。

## 2026-12-27 增补：视频质检 + 导出补齐（移植自 reelgraph-studio）

只移植两块能力到现有 p4/p3，不换项目、不动提示词库/声音参考/账号绑定；
纯标准库 + 系统 ffmpeg 6.1.1，未装任何新依赖。

### 新增

- `p4/quality.py`：Python 版质检（对齐 reelgraph `canvasQuality.js` 评分）。2fps 抽 160 宽
  灰度帧算亮度/对比度/边缘能量/帧间运动/暗亮占比；`blackdetect`/`freezedetect` 检黑场与静帧；
  时长短于预期 80% 扣 25、短边 <480 扣 10、黑场/过暗 -20、过曝 -15、低对比 -12、模糊 -15、
  静帧 -20；0–100 分，默认阈值 75，可按风格/机位放宽（`resolve_thresholds`）。
  人脸漂移做成可插拔 `IdentityChecker`：默认 `NullIdentityChecker` 标注
  `available=false/unavailable=true` 不扣分不阻塞；接入后按技术 0.45/人脸 0.55 加权，
  `identity_drift=true` 直接不通过。CLI：`python3 p4/quality.py video.mp4 [--threshold 75]
  [--expected-duration 5] [--style ...] [--shot ...] [--identity] [--frames-dir DIR] [--out r.json]`。
- `p4/quality_gate.py`：`QualityGate`/`ShotQualityGate`（默认阈值 75、最多重试 1 次）、
  `generate_with_quality` 重试循环、`build_retry_prompt` 反馈模板。
- `p3/orchestrator.py`：可选 `quality_gate`；新表 `shot_quality` 记录每次尝试
  （attempt/asset_id/score/passed/issues/feedback/report_json/created）；未通过且未超重试
  次数则镜头回 `ready`、`generation_round+1`（幂等键变化）、`error_category=quality_retry`，
  下一轮提示词追加问题反馈块并带 `params.x_quality`；最终未通过标 `quality_warning` 仍交付。
  `run_queue` summary 增加 `quality_reports`/`quality_retries`；CLI `run ... --quality
  --quality-threshold --quality-retries`、`quality <shot>` 回读历史。不传 `--quality` 行为不变。
- `mcp/server.py`：`run_queue` 加 `quality_threshold`/`quality_retries`，`compose_episode`
  加 `quality`/`quality_threshold`，均为可选。
- `p4/compose.py` 补齐导出差异（原有能力保留）：`timeline_from_storyboard()` 接 reelgraph
  分镜字段（顺序、trimStart/trimEnd、volume、transition/transitionDuration、subtitleText）；
  逐镜头 `volume` 0–2；无音轨镜头自动补 `anullsrc`；`fit=cover|contain`（默认 cover 裁切，
  contain 加黑边）；转场除 cut/xfade 外支持 `fadeblack`/`slideleft`/`wipeleft`/`dissolve` 等
  xfade 原生类型，且校验转场时长小于相邻镜头时长；`extract_poster()` 封面抽帧；
  `render(..., poster=True, quality=True)`；CLI 加 `--fit/--poster/--quality/--quality-threshold`。
  分镜顺序合并、片头片尾裁剪、BGM ducking/淡入淡出/SFX 定点、loudnorm、软/烧录字幕、
  横竖画幅归一原已具备，未重复造。
- `p4/test_quality.py`（45 项）、`p4/test_export.py`（32 项）、`p4/quality_demo.py`。

### 真实样本结果（reelgraph job_3fd1dc60d0ec30f91f.mp4，720x1280 5.0s 24fps）

- 评分 100/100，通过，无问题项；平均亮度 74.8、对比度 35.9、边缘能量 6.65、运动 25.8、
  暗/亮占比 0、黑场 0s、静帧 0s。内容为黄昏街道穿米色风衣女子行走。
- 带 `--identity`：`available=false, unavailable=true, provider=none`，问题「人脸漂移检查不可用：
  未配置视觉模型，已跳过」，抽 5 帧（0.40s/1.45s/2.50s/3.55s/4.60s）存
  `p4/results/quality-demo-frames/`，报告在 `p4/results/quality-demo.json`。
- 合成对照：好片（mandelbrot）100 通过；全黑 33 不通过（黑场 2.47s）；静帧 53 不通过；
  过曝 38 不通过；模糊（gblur sigma=45）85 分、只报「画面疑似持续模糊」。

### 发现 / 修复

- 模糊是单项问题只扣 15 分，默认 75 线拦不住（85 分仍通过）；要拦需阈值 ≥90 或叠加其它问题。
  演示里用阈值 90 触发重试。默认阈值保持 75 不动；后续已改按帧判模糊，并加了默认关闭的
  `blur_hard_fail` 硬拦开关（判模糊即不通过、分数仍 85），等真实出片几镜后再决定要不要开。
- ffmpeg 6.1 的 `freezedetect` 在静帧持续到片尾时只打 `freeze_start` 不带 duration，
  `detect_events` 用片尾补齐 freeze_seconds，否则静帧会漏检。
- 单遍 `loudnorm` 遇整条纯数字静音（全部镜头无音轨且无 BGM/SFX）会输出 NaN，AAC 编码报错或
  被 limiter 变成满幅噪声；现自动预检混音是否全静音，静音则跳过 loudnorm（manifest 记录
  `loudnorm:false`），也可用 `audio.loudnorm=false` 手动关。有声混音不受影响。
- `add_bytes` 去重分支返回的资产 dict 不带 `path`，质检前按 asset_id 回查路径。

### 测试

`test_p4.py` 22/22、`test_quality.py` 45/45（后又补到 75/75）、`test_export.py` 32/32（后又补到 35/35）、
`p3/test_p3.py` 39/39 全绿
（均为 `python3 <file>` 脚本式断言，仓库测试不是 pytest 用例）。`mcp/test_mcp.py` 依赖本机不存在的
`p2/data/prompt_library.db`，属环境既有情况，未跑。

### 还缺

- 真实视觉模型的人脸漂移检查未接（接口和抽帧已就绪，缺 provider/密钥）。
- `fit=contain` 的黑边可能被质检的暗场占比/黑场检测计入，也会把全幅边缘能量摊薄而误报模糊
  （可开 `letterbox_exempt` 解决：先裁掉纯黑边再统计，默认关）。
- loudnorm 仍为单遍动态模式；两遍测量精度更高但要多解码一遍。
- 合片时间线仍只有 CLI/函数入口，无拖拽 UI；MCP 侧只透传质检参数，未跑端到端。

## 2026-12-27 增补（二）：质检按帧判模糊 + 两个默认关闭的开关

默认阈值仍 75，未全局改 90；不装新依赖（纯标准库 + ffmpeg/ffprobe）。

### 改动

- **按帧判模糊（默认规则，无开关）**：2fps 采样后每帧单独算边缘能量，单帧 < `min_edge_energy`
  记偏糊帧，`blur_ratio = 偏糊帧 / 总帧数` ≥ `max_blur_ratio` 才判「画面疑似持续模糊」。
  `max_blur_ratio` 进 `resolve_thresholds`：默认 0.5，柔焦类风格（chinese_ink/vintage_polaroid/
  healing_nature/retro_8mm/retro_vhs）放宽到 0.7，可用 `thresholds={"max_blur_ratio": ...}` 覆盖；
  采样帧数 < 3 时退回原来的全片平均边缘能量判定。`technical` 保留原字段，新增 `blur_ratio`、
  `blur_frames`、`frame_count`、`blur_basis`（per_frame/average）和逐帧边缘摘要
  `edge_min`/`edge_p25`/`edge_median`（不把整张逐帧列表塞进报告）。
- **`blur_hard_fail`（默认关）**：开启后一旦判模糊直接 `passed=False`，分数仍按原规则扣 15（85 分）；
  报告顶层 `blocked_by` 记 `["blur"]`（未硬拦时为空列表），`options` 记两个开关状态。
- **`letterbox_exempt`（默认关）**：跨帧行/列平均亮度 < 20 从四边向内连续计数找纯黑边，
  并要求紧邻有效画面的第一行/列均值 ≥ 35（防夜景/暗调画面误判）；裁掉后暗场/过暗/对比度/
  边缘/模糊/运动都在有效画面上统计。报告加 `letterbox = {detected, exempted, top, bottom,
  left, right（换算回原分辨率像素）, effective_area_ratio, effective_width, effective_height,
  reason}`。整帧近乎全黑不豁免；有效区 < 25% 不豁免（照常按全幅扣分）。开关关着时行为与
  之前完全一致，报告里没有 `letterbox` 键。
- **参数透传**：`analyze_video_quality(..., blur_hard_fail=False, letterbox_exempt=False)`；
  `QualityGate`/`ShotQualityGate` 接受并透传、`config()` 带上两键；`quality.py` CLI
  `--blur-hard-fail`/`--letterbox-exempt`；`compose.py` `render(..., quality_blur_hard_fail=False,
  quality_letterbox_exempt=False)` 与 CLI `--quality-blur-hard-fail`/`--quality-letterbox-exempt`；
  `p3/orchestrator.py run` 加同名两开关；`mcp/server.py` 的 `run_queue`/`compose_episode` 加
  `quality_blur_hard_fail`/`quality_letterbox_exempt`（默认 false，描述已写明）。
- 测试：`test_quality.py` 45 → 75 项（逐帧 blur_ratio 好片 0/模糊片 1、半糊片不判模糊、
  帧数 <3 回退平均、`max_blur_ratio` 覆盖、`blur_hard_fail` 开关两态与 `blocked_by`、
  `letterbox_exempt` 开关对黑边片的差异与 `letterbox` 字段、纯黑片与有效区 <25% 不豁免、
  两闸门透传、硬拦触发重试、CLI 两开关）；`test_export.py` 32 → 35 项（compose render 与
  CLI 的 `quality_*` 开关透传）；`test_p4.py` 22/22、`p3/test_p3.py` 39/39 仍全绿。
- `quality_demo.py` 重跑：新增半糊片、contain 黑边片、纯黑片开豁免、`switches_demo` 对比、
  `blur_hard_fail` 重试与 `contain_export_demo`，结果写 `p4/results/quality-demo.json`。

### 开关开/关分数对比（同一素材，阈值 75）

| 素材 | 默认（两开关关） | 开 `blur_hard_fail` | 开 `letterbox_exempt` |
| --- | --- | --- | --- |
| 真实样本 job_3fd1dc60d0ec30f91f.mp4（720x1280 5.0s） | 100 通过；逐帧边缘 5.91–7.2（min 5.91 / p25 6.56 / median 6.63 / 均值 6.65），blur_ratio 0 | 100 通过 | 100 通过，未检测到黑边 |
| contain 黑边合成片（横屏 mandelbrot 放进 540x960 上下黑边） | 85 通过，报「画面疑似持续模糊」（全幅边缘 2.21、blur_ratio 1.0） | 85 不通过，blocked_by `["blur"]` | 100 通过：检测到上下黑边各 328px、有效区 540x304 占 31.7%，裁后边缘 5.18、blur_ratio 0，不再判模糊；与 `blur_hard_fail` 同开仍 100 通过 |
| 模糊合成片（gblur sigma=45） | 85 通过，报模糊（逐帧 0.72–0.81） | 85 不通过，blocked_by `["blur"]` | — |
| 半糊合成片（清晰 2.5s + 模糊 1.0s） | 100 通过：blur_ratio 0.29 < 0.5，不再判模糊 | 100 通过 | — |
| 纯黑合成片 | 33 不通过 | — | 33 不通过：整帧近乎全黑不豁免（letterbox.detected=false） |
| 有效区过小的黑边片（200x112 画面塞进 540x960） | 不通过 | — | 仍不通过：letterbox.detected=true、exempted=false（有效区 12% < 25%），照常按全幅扣分 |
