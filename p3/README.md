# P3 Agent 编排

零依赖。`orchestrator.py` 是编排层：梗概 → 拆剧本 → 分镜绑定提示词库条目
与定妆锁定版 → 四道人工确认门 → 批量生成队列（经 p1 适配层，P3 为 mock
上游）→ 资产与提示词测试回写 → 持续续写。

## 快速演示

```bash
python3 p3/demo.py        # 端到端：便利店平安果 3场6镜头 + 续写第2集
python3 p3/test_p3.py     # 39 项测试（状态机/三态/失败策略/幂等/续跑）
```

演示用 p2 提示词库的**副本**（`p3/data/demo/`），mock 回写不污染真实
161 条库；服务（p0 mock + p1 适配层）由演示脚本自起自停。

## CLI

```bash
python3 p3/orchestrator.py create "平安夜，女生在便利店门口捧着平安果等人"
python3 p3/orchestrator.py recommend <shot_id>
python3 p3/orchestrator.py bind <shot_id> <prompt_id> [--character 小满]
python3 p3/orchestrator.py bind-asset <shot_id> <asset_id>
python3 p3/orchestrator.py gates <project_id> [--episode N]
python3 p3/orchestrator.py approve|reject|resubmit <project_id> <gate> [--note ...]
# gate: script 剧本定版 / look 定妆锁版 / storyboard 分镜确认 / release 出片确认
python3 p3/orchestrator.py run <project_id> [--episode N]   # 需适配层在跑
python3 p3/orchestrator.py append <project_id> "续写梗概"
python3 p3/orchestrator.py progress <project_id>
python3 p3/orchestrator.py fix-prompt <shot_id> "改写后的提示词"
python3 p3/orchestrator.py retry <shot_id>
```

默认库：编排状态 `p3/data/orchestrator.db`（独立库，见报告说明选择理由），
提示词库 p2、资产库 p1 以 ID 引用。`--db/--prompt-db/--asset-root/--adapter`
可覆盖。

## 规矩（与 P1/P2 一致）

- 参考图三态严格分流：纯提示词拒绝绑参考图；必须参考图缺定妆/资产则
  镜头 `blocked` 并写明原因，不静默降级；可选参考可绑可不绑并标注。
- 四道确认门未全批准，`run` 直接拒绝；门按顺序批准，驳回须改后重提。
- 每镜头独立幂等键；`auth_expired`/`quota_exhausted` 停队列不重试，
  `protocol_error` 同键重试有上限，`content_rejected` 标待改提示词。
- 已提交镜头断点续跑只轮询原任务，不重复提交；已完成镜头永不重跑。
- 拆剧本是规则+模板 mock（`RuleTemplateProvider`），不是真实 LLM；
  接口 `ScriptProvider.breakdown()` 已留好，换 LLM 只实现这一个方法。
