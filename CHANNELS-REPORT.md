# muse-canvas 渠道调度层报告

日期：2026-12-24（Asia/Shanghai）
范围：mock 双实例验证；真实账号未授权，未碰账号/Cookie；
研究仓库未改，代码在 `channels/`。

## 边界声明（硬边界）

- **不做多账号轮询，不做额度耗尽自动换号续跑。**
- **不启用、不配置 muse2api 自带账号池轮转功能**（czg/yonglanws
  源码中的账号池不在本层使用范围内；每个渠道按单账号语义接入）。
- 调度目的仅限：能力分工、健康故障改派、负载均衡、分渠道记账。
- `quota_exhausted` 时：该渠道停派 + 告警，任务记
  `waiting_quota` 留队列等恢复（人工/定时 `clear`），
  **不改派到其他账号续跑**。演示与测试均验证了这一点
  （quota 时另一渠道未收到该任务）。

## 设计

```text
P3 编排队列（逐镜头）
      ↓ ScheduledClient.submit(params, 幂等键)
渠道调度层 channels/channel_scheduler.py
  注册表(SQLite)：名称/分支/base_url/Key环境变量名/并发/能力/状态/用量
  探测：/healthz + /v1/models(x_capabilities.account_available)
  派单：能力过滤 → 同集亲和 → 能力最简合格渠道 → 负载最少
  记账 ledger：渠道/任务ID/耗时/结果/错误分类/派单理由
      ↓ 每渠道一个适配层地址
muse2api 实例（yonglanws / czg / 其他）
```

- 渠道状态：`available / auth_expired / quota_exhausted / down`，
  `busy` 为派生状态（可用但并发满）。探测失败自动摘除，
  恢复后自动回池；`quota_exhausted` 不被探测覆盖，等恢复窗口
  人工/定时清除，避免刚停派又被探活放行。
- 本地 Key 只存环境变量名（`api_key_env`），不明文落库；
  测试验证数据库文件不含 Key 明文。
- 派单无合格渠道返回 `blocked + 每渠道原因`（能力不支持/
  状态/并发满），不硬塞、不静默降级。
- 故障改派仅 `auth_expired` / `protocol_error`：标记渠道、
  改派其他合格渠道、**幂等键不变**；`content_rejected`
  原样返回待改提示词，不改派。
- 与 P3 衔接：`ScheduledClient` 与 p3 `AdapterClient` 同接口
  （submit/poll/content），`orch.run_queue(..., client)` 零改动；
  poll/content 按任务路由表回原渠道。P3 原测试复跑 39/39。

## 演示结果（channels/results/demo.txt）

A=yonglanws 能力（纯提示词/单参考，并发 1），
B=czg 能力（多参考图/尾帧，并发 2），一集 6 镜头：

| 镜头 | 需求 | 派单 | 理由 |
|---|---|---|---|
| 1 | 纯提示词 | A | 能力最简合格，锁同集亲和 |
| 2 | 纯提示词 | A | 同集亲和 |
| 3 | 多参考图 | B | 能力匹配（A 不支持） |
| 4 | 尾帧 | B | 能力匹配（A 不支持） |
| 5 | 单参考 | A | 同集亲和 |
| 6 | 多参考图 | B | 能力匹配 |

- 并发：只派单不释放时第 1 单占 A，第 2 单因 A 并发满改派 B。
- A 中途 down：探测摘除（status=down），纯提示词镜头改派 B；
  A 恢复后探测自动回池。
- 提交时 A 返回 auth_expired：改派 B 成功，幂等键不变，
  A 标记 auth_expired。
- B 返回 quota_exhausted：渠道停派、产生告警、任务
  waiting_quota 留队列，未改派 A；后续多参考镜头 blocked
  并写明原因（A 不支持多参考图、B quota_exhausted）；
  人工 clear 后恢复派单。
- 用量分渠道汇总：A submitted/completed 3、failover 1；
  B submitted/completed 5、waiting_quota 1（演示全程口径）。

## 测试

`channels/test_channels.py` 32/32 通过
（channels/results/test-output.txt）：能力过滤（多参考/尾帧/
n/时长）、亲和、并发满改派、负载均衡、探测摘除/恢复、
auth/protocol 改派且幂等键不变、quota 停派+告警+不换号+
不被探测覆盖+恢复、content 不改派、记账汇总、Key 不明文落库。
P3 回归 39/39。

## 真实接入时如何填渠道

1. 每个 muse2api 实例先经 p1 适配层暴露统一契约地址
   （或确认其本身满足 P0 契约），适配层负责模型名映射、
   幂等、错误分类、account_available 探测。
2. 本地环境变量放各渠道 Key，注册时只填变量名：

   ```bash
   export MUSE2API_KEY_A=...   # 本地配置，不经聊天
   python3 channels/channel_scheduler.py add A --branch yonglanws \
     --base-url http://127.0.0.1:18711/v1 \
     --api-key-env MUSE2API_KEY_A --concurrency 1 \
     --capabilities '{"multi_reference":false,"last_frame":false,"max_n":4,"seconds_min":4,"seconds_max":30,"models":["muse-video-2.0"]}'
   ```

3. 能力声明按分支实测填写（yonglanws：单参考、无尾帧；
   czg：多参考/尾帧，接入时以契约测试结果为准，不照宣传填）。
4. 每个渠道只导入本人授权的单个账号会话（见 P1-LOGIN.md），
   不启用实例自带账号池轮转。
5. `probe` 确认 healthz/models/account_available 后，
   P3 编排把 client 换成 ScheduledClient 即可。

## 遗留

- 真实双渠道（yonglanws + czg）未接入：czg 分支尚未跑通
  契约测试，能力声明目前是演示假设，真实接入时需先实测回填。
- 探测为手动/按间隔调用，未做常驻守护进程；P5 界面阶段
  可做调度台（渠道状态、用量、告警、确认门一屏）。
- quota 恢复为人工 clear；可加定时恢复（按额度窗口），
  但恢复只放行本渠道，不涉及换号。
- 并发为进程内计数 + SQLite in_flight，多进程调度需加锁
  或单调度进程，当前单机单进程够用。
