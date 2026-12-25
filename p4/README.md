# P4 合片 + 音源频道

- `compose.py` — 合片时间线：镜头裁剪、cut/xfade 转场、画幅/帧率/采样率归一、
  台词 SRT 字幕（软字幕/烧录）、导出预设、loudnorm、成片入资产库 + 来源清单。
  `timeline_from_episode()` 可直接读 P3 编排库某集的已完成镜头，
  合片是统一调度流水线里可被编排层调用的一环，不是手工孤岛。
- `audio_library.py` — 音源库：BGM/SFX/环境音/人声四类，授权标签
  （可商用/需署名/仅个人/未知），商用导出校验，未知授权严格模式拦截。
- `speech.py` — TTS/ASR Provider 接口 + mock 实现（占位音轨/回显台词，
  不是真实语音模型）。
- `demo.py` — 合成 6 段测试镜头 + BGM + SFX，导出竖屏成片并演示授权拦截。
- `test_p4.py` — 22 项测试。

运行：`python3 demo.py` / `python3 test_p4.py`
CLI 合片：`python3 compose.py timeline.json --out final.mp4 --preset preview`
