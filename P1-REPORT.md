# P1 报告：接 yonglanws + 适配层 + 单镜闭环（mock 上游）

日期：2026-12-24（Asia/Shanghai）
范围：不碰真实账号。yonglanws 以 mock 驱动本地运行；真实生成未实测。
未改研究仓库业务代码（yonglanws / basketikun 两仓库 git status 均干净）。

## 结论速览

- yonglanws 本地跑通：venv 最小安装（无 dev/matting，114M），mock 驱动启动，
  `/healthz` 200、`/v1/models` 正常。
- 原始契约测试直打 yonglanws：**5/21**。失败主因是模型名与契约不一致，
  其余为真实形状偏差（见下）。
- 适配层 `p1/adapter.py`（零依赖）翻译后，同一契约测试打适配层：**21/21**
  （其中 4 项错误分类经适配层测试开关 `ADAPTER_MOCK_ERRORS=1` 模拟，
  真实上游错误分类靠状态码/消息映射，未实测）。
- 单镜闭环跑通（mock 上游）：真人纯提示词 → 创建 → 幂等重放同任务 →
  轮询 completed → 取内容 → 入资产库 → 查回，全部成功。
- 画布渠道指向适配层：用画布自带代码实测拉模型成功
  （muse-chat / muse-image-2.0 / muse-video-2.0），错 Key 正确报错。

## 1. yonglanws 本地运行

```
python3 -m venv p1/.venv
.venv/bin/pip install --no-cache-dir -e research/yonglanws_muse2api
  -> muse2api-0.18.1 及 42 个依赖，exit=0，.venv 114M
MUSE2API_DRIVER=mock MUSE2API_PORT=18611 ... .venv/bin/python -m muse2api
  -> muse2api listening on http://127.0.0.1:18611 (driver=mock)
GET /healthz   -> 200 {"ok":true,"version":"0.18.1"}
GET /v1/models -> muse-chat / muse-image / muse-video（无 -2.0 后缀）
```

## 2. 与统一契约的偏差清单（实测，存档 p1/results/）

直打结果 `contract-test-yonglanws-raw.txt`：5/21。形状探针
`yonglanws-shape-probe.txt`、`yonglanws-video-lifecycle.txt`。

| # | 偏差 | 实测证据 | 适配层处理 |
| --- | --- | --- | --- |
| 1 | 模型名无 -2.0 后缀，契约名直接 404 | muse-image-2.0 生图/视频均 404；muse-image/muse-video 正常；视频另接受 sora-2 | 双向映射 muse-image-2.0↔muse-image、muse-video-2.0↔muse-video |
| 2 | 无 x_capabilities | /v1/models 无扩展字段 | 适配层汇总能力探测并注入（含 last_frame:false 等声明） |
| 3 | images/edits 只收 multipart | JSON reference_images 返回 400 "at least one image file is required"；multipart image 与 image[] 均 200 | JSON 参考图 data URL 转 multipart image[] 转发 |
| 4 | seconds 不收紧、超界报错 | seconds=99 返回 400 "must be between 1 and 60"；响应 seconds 为字符串 "5" | 适配层收紧 4–30 并回显整数 |
| 5 | first_frame/last_frame/image[] 字段被静默忽略 | JSON 与 multipart 画布帧字段均 200 创建，但代码只读 input_reference/image（routes/videos.py）；不报错也不生效 | first_frame→input_reference；last_frame 丢弃并 x_warnings 明示；多参考只转发第一张并警告 |
| 6 | 无幂等键 | 同 Idempotency-Key 两次创建得到两个不同任务 | 适配层本地幂等（SQLite 指纹）：同键同请求回放原响应，冲突 409 |
| 7 | 无取消语义 | DELETE 已完成=删除成功后 GET 404；DELETE 进行中=400 video_not_finished | 适配层本地取消：标记 cancelled 停轮询，x_warnings 明示上游可能仍完成并扣额度；已完成取消返回 409 |
| 8 | 错误无分类字段 | OpenAI 错误信封有 code（如 model_not_found/invalid_request/not_found），无 x_error_category | 按状态码+code+消息映射四类分类注入 |
| 9 | 状态形状基本对齐 | queued→in_progress→completed，progress 0→100，result.url 带媒体地址，/content 返回 video/mp4 | 归一化 seconds 整数、video_url 提升、状态名映射兜底 |

对齐项（无需适配）：chat 与 SSE、Responses、images n=2 真多张、
multipart edits image[]、视频轮询/取内容、鉴权 401、未知模型 404。

## 3. 适配层（p1/adapter.py）

零依赖 stdlib HTTP 服务，对上暴露 P0 统一契约，对下可配置
`UPSTREAM_BASE_URL/UPSTREAM_API_KEY`。实现：模型名映射、能力探测汇总、
本地幂等（SQLite）、last_frame 降级声明、参考图裁剪警告、seconds 收紧、
画幅转像素、JSON edits 转 multipart、本地取消、错误分类、chat/responses 透传。
`ADAPTER_MOCK_ERRORS=1` 为测试专用错误模拟开关，默认关，生产勿开。

契约测试打适配层（`results/contract-test-adapter.txt`）：21/21。
诚实标注：4 项 error_category 靠测试开关模拟，非真实上游错误实测；
其余 17 项为真实经适配层打 yonglanws mock 的结果。

## 4. 单镜闭环与资产库

- `p1/assets.py`：SQLite + 内容哈希寻址文件（sha256 去重），
  记录提示词/模型/参数/任务ID/来源。
- `p1/single_shot.py` 实测（`results/single-shot.txt`）：真人纯提示词
  （便利店平安果 10 秒）创建任务 video_10a23bb14e0e4cc4，幂等重放同任务，
  轮询 completed，取内容 16 字节 mock mp4，入资产库
  asset_6e4af70508766c98 并查回成功（路径存在）。
- 画布探针 `p1/canvas_channel_probe.mts`（`results/canvas-channel-probe-adapter.txt`）：
  baseUrl 带不带 /v1 均拉到三个契约模型名，错 Key 正确报错。

## 5. 未实测项

- 真实账号登录、真实生图/生视频质量与耗时、真实额度与限额行为、
  纯协议驱动连 muse.ai 的稳定性：全部未实测，需 Alejandro 本人授权后验收
  （步骤见 P1-LOGIN.md）。
- 适配层错误分类对真实上游错误的映射准确性（目前仅状态码/消息规则 + mock 模拟）。
- 画布 UI 内完整节点生成流程（本轮只验证渠道拉模型，节点出图/出片待真实上游）。

## 6. 下一步

1. Alejandro 按 P1-LOGIN.md 完成单账号导入，适配层切真实上游。
2. 先单镜验收（一条真人纯提示词），再决定是否全量契约测试（耗额度）。
3. 真实形状偏差回填适配层；随后 P2 本地提示词库导入与定妆资产。
4. 内存：本机可用一度约 300MiB，画布 dev 与网关同机需克制；
   纯协议驱动已是最轻方案，仍紧则分机部署。

## 7. 纯协议驱动无账号实测（2026-12-24 23:02 Asia/Shanghai，Roman 环境）

范围：`MUSE2API_DRIVER=protocol`、127.0.0.1:18611、临时数据目录（测后已删）、
本地自设测试 Key（未存档）。**未导入任何账号**，未使用任何运行时会话/凭据。
原始输出存档 `p1/results/protocol-no-account.txt`（Key 已脱敏核对）。

### 结果

- **协议驱动能启动**：yonglanws 0.18.1 `ready (driver=protocol)`，
  `/healthz` 200，`/v1/models` 200（muse-chat/muse-image/muse-video），
  无 Key 401 `invalid_api_key`。控制台根页 200（103KB HTML），
  `/admin/status` 200：`driver.ok=true, accounts=0, connections=0, connected=0`，
  `accounts.available=0`；`/admin/accounts` 200 `{"data":[]}`。
- **无账号错误形状（真实上游，非 mock）**：
  - chat / images：HTTP 503，
    `{"error":{"message":"no usable account in pool","type":"server_error","code":"no_account_available"}}`，
    毫秒级返回（本地短路，未连 muse.ai）。
  - videos：创建先返回 200 `queued`，轮询变 `failed`，
    `error={code:"no_account_available", message:"no usable account in pool"}`。
    即视频的无账号失败是异步的，调用方必须轮询才能发现。
- **适配层分类：初测误分类，已修复并复测**。初测 chat/images 被分到
  `protocol_error`（503 兜底规则），能力探测也未标注账号可用性。修复：
  `error_category` 识别 `no_account_available`/`no usable account` →
  `auth_expired`；视频 failed 任务在体注入 `x_error_category`；
  `/v1/models` 新增 `account_available`（配 `UPSTREAM_ADMIN_KEY` 时探
  `/admin/status`，未配则 `null` 并注明未验证）。复测：chat/images 503 +
  `x_error_category=auth_expired`，视频轮询 failed + `auth_expired`，
  能力探测 `account_available=false, accounts_available_count=0` 并附说明。
- **网络层**：无账号时请求在本地账号池短路，**没有实际连接 muse.ai**，
  因此本机直连/代理连通性本轮未验证，不做猜测。环境里存在通用代理变量，
  本轮未设置 `MUSE2API_UPSTREAM_PROXY`。
- 测后两服务均已停（18611/18711 端口释放），临时数据目录已删除。

### 真实单镜还差什么

只差 Alejandro 本人授权的账号会话导入（P1-LOGIN.md 方式 A/B，本地完成，
凭据不经聊天）。导入后：适配层切真实上游（带 `UPSTREAM_ADMIN_KEY` 以便
能力探测诚实标注）→ 先跑一条真人纯提示词单镜验收 → 记录真实耗时/额度/
错误形状并回填适配层。协议连 muse.ai 的网络路径（直连或代理）也要在
那一步实测确认。
