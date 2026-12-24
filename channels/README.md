# 渠道调度层

统一调度多个 muse2api 渠道（实例）：能力分工、健康故障改派、
负载均衡、分渠道记账。

**硬边界：不做多账号轮询，不做额度耗尽自动换号续跑，不启用/
配置 muse2api 自带账号池轮转。** quota_exhausted 时渠道停派 +
告警，任务进入 waiting_quota 留队列等恢复。

## 用法

```bash
# 注册渠道（Key 只写环境变量名，值放本地环境）
export MUSE2API_KEY_A=...   # 本地配置，不进聊天/日志
python3 channel_scheduler.py add A --branch yonglanws \
  --base-url http://127.0.0.1:18711/v1 --api-key-env MUSE2API_KEY_A \
  --concurrency 1 \
  --capabilities '{"multi_reference":false,"last_frame":false,"max_n":4}'
python3 channel_scheduler.py add B --branch czg \
  --base-url http://127.0.0.1:18712/v1 --api-key-env MUSE2API_KEY_B \
  --concurrency 2 \
  --capabilities '{"multi_reference":true,"last_frame":true,"max_n":4}'

python3 channel_scheduler.py probe        # 健康/能力探测
python3 channel_scheduler.py list
python3 channel_scheduler.py usage        # 分渠道用量
python3 channel_scheduler.py clear B      # 额度恢复后人工放行
```

## 接 P3 编排

```python
from channel_scheduler import ChannelScheduler, ScheduledClient
client = ScheduledClient(ChannelScheduler())
orch.run_queue(project_id, episode, client)   # P3 代码零改动
```

`ScheduledClient` 与 p3 `AdapterClient` 同接口（submit/poll/content），
逐镜头按需求（多参考图/尾帧/n/时长/集）派单，poll/content 按
任务路由回原渠道。

## 演示与测试

```bash
python3 demo.py            # 双 mock 实例 6 镜头分流+改派+quota
python3 test_channels.py   # 32 项
```
