# P5 调度台

零依赖本地统一调度入口：Python 标准库 `http.server` + 原生单页前端，
无构建、无第三方包。

## 启动

```bash
cd ~/workspace/projects/muse-canvas
python3 p5/server.py            # http://127.0.0.1:18765
python3 p5/server.py --port 9000 --data-dir p5/data
```

浏览器打开即可。默认只监听 127.0.0.1。Ctrl-C 停止。

## 板块

- 项目/集列表与进度（镜头完成率、状态分布、队列状态）
- 四道确认门：批准/驳回/重新提交，驳回必须填修改意见，未过门禁止跑队列
- 镜头队列：状态、绑定提示词与三态、渠道派单记录、blocked 原因
- 渠道状态：能力/健康/并发/今日记账，可手动探测
- 提示词库检索：161 条真实库只读直连，分类/标签/关键词/三态筛选
- 待确认事项：指派/截止/逾期，新增与拍板
- 合片入口：选集+预设触发 FFmpeg 真渲染，成片入资产库并显示资产 ID

## 数据与边界

- 演示数据（平安果项目）在 `p5/data/`，首次启动自动种子化；
  编排绑定/回写走 `p5/data/prompt_library.db` 副本，
  真实 161 条库只读检索（SQLite `mode=ro`），tested 计数零污染。
- 真实账号未授权：生成走进程内 mock 渠道（A=yonglanws 能力，
  B=czg 能力），镜头素材为 ffmpeg 合成占位 mp4，界面明确标注 MOCK。
- 不做多账号轮询/换号续跑：额度耗尽渠道停派告警（渠道层既有规则）。

## API

`GET /` 单页 · `GET /api/overview` · `GET /api/projects[/{id}]` ·
`POST /api/gates` · `POST /api/run` · `GET /api/channels?probe=1` ·
`GET /api/prompts/meta` · `GET /api/prompts?keyword&category&tag&ref&limit` ·
`GET/POST /api/todos` · `POST /api/todos/{id}/decide` ·
`POST /api/compose`

错误统一结构：`{"error": {"category": ..., "message": ...}}`。

## 测试与演示

```bash
python3 p5/test_p5.py   # 34 项 API 关键路径（临时数据目录）
python3 p5/demo.py      # 真起服务跑 API + 生成界面示意图
```

演示输出 `p5/results/demo.txt`，界面示意图
`p5/results/console-mockup.png`（PIL 按真实 API 数据绘制，
非浏览器截图，图上已标注）。
