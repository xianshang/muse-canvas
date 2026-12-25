# features：短视频项目空间功能对齐

对齐和避「短视频项目空间」的功能清单（只读参考，未改其数据），
补齐五块 + 声音锁定/克隆。自有 SQLite `data/features.db`，
只按 id 引用 p1 资产库 / p2 提示词库 / p3 编排库 / channels 记账库。

| 模块 | 内容 |
|---|---|
| 场景卡 | 与人物定妆同构：地点/时间/光线/氛围、参考图锁定版本+换版历史、关联镜头/提示词条目；拼词规则 `[场景：名] 地点，时间，光线，氛围。描述`，可关闭；必须参考图镜头可用场景参考图作绑定来源（显式 apply） |
| 声音锁定 | 角色声音档案（年龄/音高/语速/口音/情绪基线）+ 锁定版本；拼词 `[声音：角色] …` 可关闭；合片对白轨计划按锁定 voice_id 走 TTS 替换生成原声 |
| 声音克隆 | 授权门：本人/已获授权/虚构音色，未声明拒绝；参考音频+参考文本；Provider 类型 local_qwen/cloud_tts/mock；`VoiceCloneProvider` 接口 enroll→voice_id、synthesize→音频资产，本轮 mock 走通，不下大模型 |
| 封面 | PIL 模板排版，竖屏 1080x1920 / 方图 1080x1080；底图=定妆资产/成片抽帧/生图渠道 mock/占位渐变（标注来源）；入资产库带 manifest |
| 提示词包 | 每集 Markdown+JSON：大纲/场次/每镜头正文·负面·三态·定妆与场景版本·声音锁定·台词·时长·渠道派单记录·成片资产；sha256 校验和，回读校验可检出篡改 |
| 素材上传 | 图片/音频/视频导入：扩展名类型校验、sha256 去重、标签/来源/授权（可商用/需署名/仅个人/未知）、按项目关联 |
| 待确认指派 | 事项/关联集·镜头·确认门/指派人/截止/状态/备注；逾期标记；门指派人与 P3 四道门状态联动 |

## 用法

```bash
python3 features/demo.py          # 平安果全链路演示，产物在 features/results/
python3 features/test_features.py # 49 项测试
python3 features/features.py scene-create 便利店门口夜景 --location 冬夜便利店门口 --lighting 暖黄招牌光
python3 features/features.py cover 1 --episode 1 --gen-prompt "冬夜便利店门口红苹果"
python3 features/features.py pack-export 1 --episode 1
python3 features/features.py media-import ./prop.png --license commercial --project 1
python3 features/features.py todo-create "确认出片口型" --assignee Alejandro --project 1 --episode 1 --gate release --due "2026-12-25 20:00"
python3 features/features.py voice-enroll 小满 <参考音频资产ID> "参考文本" --authorization fictional
```

MCP 侧新增 4 工具（10→14）：`scene_card`、`make_cover`、
`export_prompt_pack`、`list_todos`，见 `../mcp/README.md`。

声音漂移说明：视频模型逐镜头独立生成，同一角色音色必然有漂移风险；
声音描述拼词只能缓解，一致性主力是独立对白轨（锁定 voice_id 的 TTS
替换生成原声）。真实漂移程度等真实账号验收实测。
