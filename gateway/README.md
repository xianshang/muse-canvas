# muse-canvas 外挂路由网关

独立进程，零依赖 Python。工作台/画布只连一个 OpenAI 兼容入口，
网关按请求特征把请求路由到不同的 muse2api 适配层实例（渠道）：

```
工作台 / 画布 / MCP
        ↓  http://127.0.0.1:18721/v1   （唯一入口）
   路由网关 gateway/gateway.py
        ├─ 渠道 A：yonglanws 适配层 http://127.0.0.1:18711/v1（纯提示词/单参考）
        └─ 渠道 B：czg 适配层       http://127.0.0.1:18712/v1（多参考图/尾帧）
```

## 路由规则

- 多参考图（`reference_images`/`image[]` 多于 1 张）或 `last_frame`
  → 只派具备该能力的渠道；
- 纯提示词 / 单参考 → 能力最简的可用渠道（强渠道留给真需要的镜头）；
- 亲和头 `x-project-id` + `x-episode-id`：同集同渠道；
- 并发上限、健康探测（`/healthz` + `/v1/models` + `account_available`），
  探测失败自动摘除、恢复自动回池；
- 故障改派：`auth_expired` / `protocol_error` 改派其他合格渠道，
  `Idempotency-Key` 不变；
- video 任务亲和：轮询 / 取内容 / DELETE 回创建时的渠道，映射落
  SQLite（`gateway/data/gateway.db`），网关重启可恢复；
- 分渠道记账：`GET /gateway/usage`；状态：`GET /gateway/status`；
  手动探测：`POST /gateway/probe`；额度恢复后人工放行：
  `POST /gateway/channels/<id>/clear`。

## 硬边界（不可配置关闭）

- 不做多账号轮询 / 账号池 / 额度耗尽换号续跑；
- `quota_exhausted`：该渠道停派 + 告警，任务记 `waiting_quota` 并返回
  429，**绝不改派其他渠道续跑**；额度窗口恢复后人工 clear；
- 渠道 Key 只写环境变量名（`api_key_env`），配置里出现 `api_key`
  明文字段会被拒绝启动；Key 不落库、不进日志；
- 错误分类 `x_error_category` 透传，响应带 `x_gateway.channel` 和
  `x-gateway-channel` 头标明实际路由。

## 接口

| 接口 | 说明 |
|---|---|
| `GET /healthz` | 网关存活 |
| `GET /v1/models` | 聚合模型 + `x_capabilities` + `x_channels` 渠道状态 |
| `POST /v1/chat/completions` | 转发，`stream=true` 时 SSE 流式透传 |
| `POST /v1/responses` | 转发（含 SSE） |
| `POST /v1/images/generations` | 转发 |
| `POST /v1/images/edits` | multipart 原样透传，按图片部件数路由 |
| `POST /v1/videos` | 创建（JSON 或 multipart），任务绑定渠道 |
| `GET /v1/videos/{id}` | 轮询（回原渠道） |
| `GET /v1/videos/{id}/content` | 取内容（回原渠道） |
| `DELETE /v1/videos/{id}` | 取消（回原渠道） |
| `GET /gateway/status` / `GET /gateway/usage` | 渠道状态 / 分渠道记账 |

可选：设置环境变量 `GATEWAY_API_KEY` 后，网关入口要求
`Authorization: Bearer <该值>`。

## 启动

先按 `docs/TUTORIAL-WINDOWS-YONGLANWS.md` 起好适配层
（yonglanws 适配层 18711；czg 适配层同理换端口 18712，
上游指向 czg 实例）。然后复制配置、改地址、起网关：

Windows PowerShell（在仓库根目录，整条复制）：

```powershell
Copy-Item gateway\channels.example.json gateway\channels.json
$env:MUSE2API_KEY_A = "<A 适配层的本地 Key>"
$env:MUSE2API_KEY_B = "<B 适配层的本地 Key>"
python gateway\gateway.py
```

macOS / Linux：

```bash
cp gateway/channels.example.json gateway/channels.json
MUSE2API_KEY_A=... MUSE2API_KEY_B=... python3 gateway/gateway.py
```

默认监听 `127.0.0.1:18721`，`--port` / `--config` / `--db` 可改。
只有一个渠道时删掉配置里另一个即可，路由退化为直通 + 记账。

## 工作台改指网关

工作台渠道调度页 / 画布渠道设置里，把渠道地址从适配层地址
（`http://127.0.0.1:18711/v1`）改成网关入口
`http://127.0.0.1:18721/v1`，Key 填网关 Key（没设 `GATEWAY_API_KEY`
则任意占位）。之后所有生成请求经网关按能力分流，工作台不用再
逐镜头选渠道。验证：浏览器打开 `http://127.0.0.1:18721/v1/models`，
应看到聚合模型和 `x_channels` 里各渠道状态。

## 测试

```bash
python3 gateway/test_gateway.py   # 25 项，mock 双适配层，不耗额度
```

mock 适配层在 `gateway/mock_adapter.py`，只模拟接口形状，
不是真实生成。真实 muse2api 实例接入后，能力声明以实测回填
`channels.json` 为准。
