# P3 报告：Agent 编排（mock 全链路）

日期：2026-12-24。真实账号仍未授权，未碰账号/Cookie；生成经 p1 适配层
打 p0 mock 上游。研究仓库未改动。

## 交付

- `p3/orchestrator.py`：编排层 + CLI，零依赖。
- `p3/demo.py`：端到端演示（自起 mock+适配层，用 p2 库副本，真实 161 条
  库 `tested` 仍为 0，未被 mock 回写污染）。
- `p3/test_p3.py`：39 项测试全过，输出 `p3/results/test-output.txt`；
  演示全程输出 `p3/results/demo.txt`。

## 数据模型

独立 SQLite `p3/data/orchestrator.db`（不与 p2 同库）：编排状态是运行态
（队列/门/任务），与提示词库内容数据生命周期不同，独立库便于整项目
备份/重置；提示词条目与资产只存 ID 引用。表：`projects`（含
queue_state）、`scenes`（项目×集×场）、`shots`（描述/台词/时长/画幅/
角色/绑定条目/参考资产/定妆版本快照/状态/任务ID/资产ID/幂等键/轮次/
尝试数/错误分类）、`gates` + `gate_events`、`shot_events`（审计流水）。

拆剧本是可替换 Provider：`ScriptProvider.breakdown(brief, context)`
返回场次/镜头结构；现实现 `RuleTemplateProvider` 是规则+模板
（便利店平安果有专用模板，通用梗概按句拆场、每场全景+近景两镜头），
**不是真实 LLM**，项目记录里 `provider=rule-template-mock` 如实标注。
换 LLM（经适配层 chat 或外部）只需实现同一接口。

## 分镜绑定与三态分流

`recommend` 按镜头关键词在提示词库打分推荐候选（标题命中权重更高），
人工 `bind` 选定；绑定时按条目参考图三态分流：

- 纯提示词（none）：直接 `ready`；若绑了参考图资产则 `blocked` 并说明
  拒绝理由，不静默改走图生视频。
- 必须参考图（required）：优先显式绑定资产，其次角色定妆锁定版
  （快照 `look_version_id`）；两者皆缺 → `blocked` + 原因。
- 可选（optional，摩天轮条目）：可绑可不绑，实例化时标注本次选择。

实例化复用 P2 `instantiate`（时长收紧声明、纯提示词拒绝加图等规矩
不变），镜头描述+台词为正文，条目模板与出处随 `x_prompt_library` /
`x_orchestrator` 透传留痕。

## 人工确认门

四道门按集独立：剧本定版 → 定妆锁版 → 分镜确认 → 出片确认。
状态机 `pending → approved/rejected`，`rejected → pending`（改后重提），
`approved` 为终态；非法跃迁、跳门批准均被拒并说明。附加校验：定妆门
要求本集所有具名角色都有锁定定妆版；分镜门要求所有镜头已绑定条目
（blocked 镜头可带原因过门，补资产后单独放行，不必整集重审）。
四门未全批准时 `run` 直接拒绝。CLI：`gates` 查看待确认，
`approve/reject/resubmit --note` 决策，事件流水留痕。

## 批量队列与失败策略

过门后按镜头顺序批量实例化提交，每镜头独立幂等键
`p3-proj{id}-ep{n}-shot{id}-r{轮次}`。失败分类处理（提交与轮询
failed 两处一致，真实上游视频失败是异步的）：

| 分类 | 策略 |
|---|---|
| `auth_expired` / `quota_exhausted` | 立即停队列不重试；当前镜头回 `ready`，其余未提交；项目 `queue_state=stopped_*` 记录原因 |
| `protocol_error` | 同幂等键重试（上限 2 次，适配层保证不重复创建）；超限标 `failed`，队列继续，人工 `retry` 显式重提（轮次+1 换新键） |
| `content_rejected` | 标 `needs_prompt_fix`，队列继续；`fix-prompt` 改写后回 `ready` 重提 |
| 其他/校验 | 标 `failed` 带分类与消息 |

断点续跑：镜头状态与 task_id 落库；重启后 `submitted` 镜头只轮询原
任务、绝不重复提交，`completed` 镜头跳过。回写：成片入 p1 资产库
（参数含项目/集/镜头/条目/定妆版本/幂等键），提示词条目
`record_test` 回写 tested/资产ID/方法（pure_prompt 或 with_reference）；
`progress` 汇总总数/完成/失败/blocked/待改。

持续续写：`append` 新增一集（新四道门），同角色镜头自动复用上一集
提示词绑定并重新快照当前定妆锁定版。

## 演示结果（`p3/results/demo.txt`）

「平安夜，女生在便利店门口捧着平安果等人」→ 3 场 6 镜头 → 推荐+绑定
（4 纯提示词、镜头4 绑必须参考图的「深夜emo便利店独白」#130 被
blocked、镜头6 绑可选参考的摩天轮条目 #7）→ 未过门 `run` 被拒 →
定妆门因小满无锁定版被拒，锁 v1 后四门 CLI 批准 → 批量 mock 生成
5 完成 + 1 blocked → 补绑参考资产后只补跑镜头4（其余 skipped，
不重复提交）→ 6/6 → 续写第 2 集（复用绑定与定妆）→ 四门批准 →
2 镜头完成 → 总进度 8/8。提示词库副本回写 tested=6 条。

一个如实说明：mock 上游每条视频返回相同字节，资产库按 sha256 去重，
8 个镜头共享 1 个视频资产（去重行为本身正确，真实生成字节不同不会
合并）；镜头与资产的关联参数各自完整。

## 测试（39/39）

覆盖：拆剧本结构、provider 标注、三态分流（纯/必须/可选/纯绑图被拒）、
未过门不能生成、跳门/非法跃迁/驳回重提/定妆与分镜门校验、批量
5+1 blocked、幂等键唯一、资产与条目回写、补绑定放行不重跑、续写复用、
auth/quota 停队列（含轮询侧 quota）、protocol 同键重试与超限 failed、
content 待改提示词闭环、断点续跑不重复提交。

## 没做到的

- 真实 LLM 拆剧本：只有接口与规则模板；台词质量、场次划分需 LLM 或
  人工剧本导入（结构已支持，后续加 `--script-json` 即可）。
- 画布 UI 接入：编排状态未同步到 infinite-canvas 节点；P4 与合片页
  一起接（镜头=节点、门=画布上的确认徽标）。
- 真实生成：仍等 Alejandro 本人授权账号后单镜验收，再把队列指向
  真实上游；届时需实测真实耗时/额度与轮询节奏（当前 poll 间隔为
  mock 优化的 0.2s，真实链路要放宽并加退避）。
- 队列为单进程顺序执行；并发批量与优先级留待真实额度模型明确后做。
- 推荐打分是关键词级；语义推荐等 LLM provider 一起做。

## P4 建议（合片 + 音源频道）

1. 合片：以镜头完成资产为时间线素材（集→场→镜头顺序即粗剪序），
   FFmpeg trim/concat/xfade 转场、字幕（台词字段现成）、竖屏预设导出；
   合片前加第五道「成片确认」门复用现有状态机。
2. 音源频道：BGM/SFX/环境音资产分类入库（复用 p1 资产库 + 授权标签），
   对白/BGM/SFX 多轨、ducking、loudnorm；TTS/ASR 做可替换 provider，
   与拆剧本 provider 同一模式。
3. 画布接入：本地服务暴露项目/镜头/门状态 API，画布节点回显生成状态
   与 blocked 原因；确认门可在画布上点批，CLI 保留为兜底。
