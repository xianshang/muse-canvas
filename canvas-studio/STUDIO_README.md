# Muse 画布工作台（Infinite Canvas Studio 二开升级版）

基于 MIT 开源底座 [`basketikun/infinite-canvas`](https://github.com/basketikun/infinite-canvas) 二次开发，打造**本地优先、单账号显式配置、可替换上游模型**的短剧与视频创作工作站。

## 核心架构升级

1. **本地权威数据源（SQLite + SHA-256 内容寻址存储）**
   - `packages/server/src/studio/db.ts`（`node:sqlite` `DatabaseSync` WAL 模式）一次建齐完整 11 张表：`projects`、`storyboard_shots`、`assets`、`prompt_templates`、`prompt_test_records`、`agent_pipelines`、`generation_tasks`、`provider_configs`、`video_export_jobs`、`audio_tracks`、`audio_mix_jobs`。
   - `packages/server/src/studio/cas.ts` + 接管升级后的 `FsStorageAdapter`：全站媒体按 SHA-256 内容寻址去重，避免重复占用磁盘；历史旧目录保持兼容。

2. **可替换单账号 Provider 适配层（`packages/server/src/providers/`）**
   - 严格遵守**单账号 / 显式配置**原则（已移除旧多账号池轮换网关，不做账号池、不做额度绕过、不做非官方网页登录抓包）。
   - `OpenAICompatibleProvider` + 内置 `MockProvider`（零额度全链路跑通真实 PNG/MP4/WAV/ASR）。
   - 支持启动/配置实时 `/v1/models` 能力探测、显式参数翻译与降级提示（`@Image1/[图1]` 双写、`n>1` / `first_frame` / `seconds` 等不支持项绝不静默假装生效）、`Idempotency-Key` 幂等提交、结构化错误分类（`401/403`、`429`、内容审核、`5xx`、协议变更）、AES-256-GCM 凭据加密、可中断恢复的幂等 `GenerationTaskQueue`。

3. **六大核心工作台模块**
   - **画布 & 分镜道**（`/storyboard` + `/canvas/:id`）：以原生画布项目为单一事实源的双向分镜投影视图，支持增删、排序、锁镜、参数修改与「同步回画布」。
   - **创作编排**（`/studio-create`）：灵感 → 剧本与分镜（**确认闸门 1**）→ 角色与场景定妆（**确认闸门 2**）→ 批量生成分镜图（**确认闸门 3**）→ 批量图生视频（**确认闸门 4**），后端强校验未确认禁止批量耗额，支持单条失败重跑与自动复用已锁角色定妆的「续集延续」。
   - **本地资产库**（`/studio-assets`）：分类/标签检索、SHA-256 去重统计、角色定妆锁版防换脸漂移、版权状态标识、一键插入目标画布。
   - **本地提示词库**（`/prompt-library`）：预置 8 套短剧/镜头模板，支持空格多标签搜索、纯提示词/需参考图筛选、实测评分回写、一键插入画布，以及兼容 96 条视频提示词案例库的 JSON 导入导出。
   - **本地合片台**（`/video-studio`）：升级版 FFmpeg 引擎，内置竖屏 9:16 / 横屏 16:9 / 方形 1:1 预设、草稿/标准/高画质档位、`xfade` 转场、ASS 中文字幕烧录（`Noto Sans CJK SC`）、可选水印与混音轨叠加、任务取消、成片自动写回资产库（`final_video`）。
   - **音源频道**（`/audio-studio`）：预置带版权标记的 BGM/音效/环境声/人声库，内置 FFmpeg 多轨混音（对白触发 BGM `sidechaincompress` 自动闪避 + EBU R128 `loudnorm` 响度归一），以及可替换 TTS / ASR 工作区。

## 启动与测试

```bash
pnpm run build:cli                         # 构建前端与 CLI 服务端
pnpm --filter @infinite-canvas/server test # 运行契约测试与全栈集成测试
./start.sh --bg                            # 后台启动并监听 0.0.0.0:17371
./start.sh --status                        # 检查运行状态与 /health
```
