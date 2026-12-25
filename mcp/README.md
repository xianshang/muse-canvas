# muse-canvas MCP 调度连接器

把 muse-canvas 的生产调度暴露成 MCP 工具：任何 MCP 客户端
（Claude Code、Codex、其他 Agent）接上后，一次调用驱动整集生产——
检索提示词 → 拆剧本建集 → 分镜绑定 → 人工确认门 → 渠道派单批量
生成 → 合片导出。不用再逐个给 Muse 派任务。

与画布自带 MCP 的分工：画布 MCP（`npx @basketikun/infinite-canvas mcp`）
管画布节点操作；本连接器管生产调度。两者可同时注册，互不冲突。

## 工具

| 工具 | 用途 |
|---|---|
| `search_prompts` | 检索本地提示词库（关键词/分类/标签/参考图三态） |
| `create_episode` | 一句话梗概拆剧本建集（给 project_id 则续写） |
| `bind_shots` | 镜头绑提示词/定妆/参考资产，含推荐候选 |
| `gate_status` | 查看四道确认门状态 |
| `approve_gate` / `reject_gate` | 批准/驳回确认门（人工拍板，须 `confirm=true`） |
| `run_queue` | 过门后批量生成，经渠道调度派单 |
| `channel_status` | 渠道能力/状态/用量 |
| `compose_episode` | 合片导出，成片入资产库 |
| `project_status` | 项目进度汇总 |
| `scene_card` | 场景卡建/锁版/绑镜头/关联条目（与定妆同构） |
| `make_cover` | 每集封面模板合成（竖屏 1080x1920 / 方图） |
| `export_prompt_pack` | 每集提示词包导出（Markdown+JSON，带校验和） |
| `list_todos` | 待确认指派清单（逾期标记+确认门指派人） |

共 14 个工具。声音锁定/克隆（授权声明门 + mock Provider）在
`features/` 层，暂未暴露为 MCP 工具。

安全边界：工具不接受 Cookie/密码/API Key 明文；渠道 Key 只走本地
环境变量；确认门须用户拍板后显式 `confirm=true`；不做账号轮询换号，
额度耗尽渠道停派告警。

## 渠道配置

先写渠道配置 JSON（Key 只写环境变量名，不写明文）：

```json
{"channels": [
  {"id": "A", "name": "yonglanws 实例", "branch": "yonglanws",
   "base_url": "http://127.0.0.1:18711/v1",
   "api_key_env": "MUSE2API_KEY_A", "concurrency": 1,
   "capabilities": {"multi_reference": false, "single_reference": true,
                    "last_frame": false, "max_n": 4,
                    "seconds_min": 4, "seconds_max": 30,
                    "models": ["muse-video-2.0"]}},
  {"id": "B", "name": "czg 实例", "branch": "czg",
   "base_url": "http://127.0.0.1:18712/v1",
   "api_key_env": "MUSE2API_KEY_B", "concurrency": 2,
   "capabilities": {"multi_reference": true, "single_reference": true,
                    "last_frame": true, "max_n": 4,
                    "seconds_min": 4, "seconds_max": 30,
                    "models": ["muse-video-2.0"]}}
]}
```

## 客户端配置

通用（stdio）：

```json
{"mcpServers": {
  "muse-canvas-scheduler": {
    "command": "python3",
    "args": ["/path/to/muse-canvas/mcp/server.py",
             "--channels-config", "/path/to/channels.json"],
    "env": {"MUSE2API_KEY_A": "<本地适配层Key>",
            "MUSE2API_KEY_B": "<本地适配层Key>"}}}}
```

Claude Code：把上面存为项目根 `.mcp.json`（或 `claude mcp add`），
重启后 `/mcp` 应能看到 `muse-canvas-scheduler` 及 10 个工具。

Codex：`~/.codex/config.toml` 加：

```toml
[mcp_servers.muse-canvas-scheduler]
command = "python3"
args = ["/path/to/muse-canvas/mcp/server.py",
        "--channels-config", "/path/to/channels.json"]
env = { MUSE2API_KEY_A = "<本地适配层Key>", MUSE2API_KEY_B = "<本地适配层Key>" }
```

与画布 MCP 并存：两个 server 并列注册即可，例如 `.mcp.json` 里同时有
`infinite-canvas`（npx 画布 MCP）和 `muse-canvas-scheduler`（本连接器）；
Agent 操作节点走前者，跑整集生产走后者。

数据路径可用环境变量覆盖：`MUSE_CANVAS_PROMPT_DB`、
`MUSE_CANVAS_ORCH_DB`、`MUSE_CANVAS_ASSET_ROOT`、
`MUSE_CANVAS_CHANNELS_DB`、`MUSE_CANVAS_COMPOSE_DIR`、
`MUSE_CANVAS_FEATURES_DB`（场景卡/封面/素材/指派/声音库）
（或对应 `--prompt-db` 等 CLI 参数）。

## 演示与测试

```bash
python3 mcp/demo.py      # 外部 Agent 全链路演示（mock 双渠道）
python3 mcp/test_mcp.py  # 协议/校验/安全/门禁测试
```

演示用提示词库副本与临时目录，不污染真实库；mock 渠道返回合成 mp4，
合片为真实 FFmpeg 渲染。输出存档 `mcp/results/`。
