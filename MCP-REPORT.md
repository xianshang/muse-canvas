# MCP 调度连接器报告

## 做了什么

`mcp/server.py`：零依赖手写 MCP server（stdio 传输、逐行 JSON-RPC 2.0），
把 P2 提示词库、P3 编排、P4 合片、渠道调度暴露为 10 个工具。任何
MCP 客户端（Claude Code / Codex / 其他 Agent）接上后一次调用驱动
整集生产，解决短视频空间「只能逐个给 Muse 派任务、无法统一调度」
的问题。

与画布自带 MCP 分工：画布 MCP 管节点操作，本连接器管生产调度，
可同时注册并存（配置见 `mcp/README.md`）。

## 工具清单

| 工具 | 说明 |
|---|---|
| `search_prompts` | 关键词/分类/标签/参考图三态检索，返回摘要 |
| `create_episode` | 一句话拆剧本建集；给 project_id 续写新集 |
| `bind_shots` | 绑提示词/定妆锁定/参考资产，含推荐候选；占位资产须显式 placeholder 并标注 |
| `gate_status` | 四道确认门 + 镜头状态 |
| `approve_gate` / `reject_gate` | 人工拍板，须显式 `confirm=true`，防 Agent 误批 |
| `run_queue` | 过门后经渠道调度批量生成；未过门结构化拒绝 |
| `channel_status` | 渠道能力/状态/并发/用量，可选健康探测 |
| `compose_episode` | 合片导出入资产库；镜头未齐默认拒绝 |
| `project_status` | 进度/门禁/镜头汇总 |

每工具 inputSchema 完整（必填/枚举/范围/未知字段拒绝）；错误返回
`isError` + 结构化 `{category, message, detail}`，不抛裸堆栈。
未知工具走 JSON-RPC `-32602`，未知方法 `-32601`，解析失败 `-32700`。

## 协议实现

手写零依赖（本机无官方 mcp SDK，也不必引入）：`initialize` 按
2025-06-18 / 2025-03-26 / 2024-11-05 协商版本（不支持的版本回最新），
`notifications/initialized` 等通知无响应，`ping`、`tools/list`、
`tools/call`（content 文本 + structuredContent 双份返回）。

## 安全边界

- 工具参数出现 Cookie/密码/API Key/token 等字段直接拒绝
  （`secret_not_allowed`，含嵌套）；渠道配置只允许 `api_key_env`
  写环境变量名，明文 Key 字段拒绝加载。
- `approve_gate`/`reject_gate` 须 `confirm=true`，描述中标注人工拍板。
- 不做账号轮询换号：渠道层边界不变，额度耗尽停派告警留队列。

## 演示结果（mcp/results/demo.txt）

模拟外部 Agent 全链路通过：initialize（2025-06-18）→ tools/list
10 工具 → search_prompts（库 161 条）→ create_episode（3 场 6 镜头）
→ 未过门 run_queue 被拒（gate_not_approved）→ bind_shots（小满占位
定妆锁定、镜头 4 必须参考图条目+占位参考资产，6 镜头全 ready）
→ 四道门批准（confirm=false 被拒）→ run_queue mock 双渠道 6/6 完成
→ channel_status → compose_episode（预览档 540x960、18.0s、字幕轨、
成片入资产库）→ project_status 6/6。

说明：演示镜头均为纯提示词/单参考，按亲和+能力最简规则全派 A 渠道
（yonglanws 模拟），B 渠道（czg 模拟）注册并探测正常；多参考图/
尾帧分流已在渠道层演示验证。演示用库副本，真实 161 条库
tested 仍为 0，未污染。mock 渠道返回 ffmpeg 合成 mp4，合片真实渲染
（为此给 `channels/mock_channel.py` 加了可选 `content_bytes` 参数，
渠道层测试回归 32/32）。

## 测试（mcp/results/test-output.txt）

30/30 通过：版本协商、通知无响应、parse error、工具列表完整性、
未知工具/方法、参数校验（超范围/未知字段/必填/枚举）、凭证明文
拒绝（含嵌套）、未过门拒绝、防误批、跳门拒绝、无渠道结构化错误、
合片未齐拒绝、项目不存在。

## 怎么接客户端

见 `mcp/README.md`：通用 `.mcp.json`、Claude Code、Codex
`config.toml` 配置片段，及与画布 MCP 并存注册方式。渠道先按
README 写配置 JSON（地址 + api_key_env），Key 放客户端 env。

## 遗留

- 只有 stdio 本地传输；HTTP/SSE 远程传输与鉴权未做（远程接 Agent
  前必须先做鉴权，本地 stdio 靠进程边界）。
- 真实生成仍等账号授权：渠道地址换成真实适配层即可，工具层不变。
- 拆剧本仍是规则模板（ScriptProvider 可替换真实 LLM）。
- czg 渠道能力声明为演示假设，真实接入需契约实测回填。
- 单进程串行处理请求；长队列 run_queue 同步阻塞，远程/并发场景
  需改异步任务+进度通知（MCP progress notification）。
