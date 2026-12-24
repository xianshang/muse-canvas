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
