# P0 Provider 契约层

- `CONTRACT.md` — muse2api 统一契约（画布只认这一份）
- `mock_muse2api.py` — 零依赖 mock 服务（Python 标准库）
  - 启动：`python3 mock_muse2api.py --port 18699 --api-key test-key`
  - 画布渠道配置：服务地址填 `http://127.0.0.1:18699` 或 `http://127.0.0.1:18699/v1`，
    分组 API Key 填 `test-key`，模型从列表拉取后按用途选调用方式：
    文本选 Responses/Chat、生图选 Images 协议、视频选 Videos 扩展协议。
- `contract_test.py` — 契约测试（默认自带 mock；也可 `--base-url/--api-key` 打真实 Provider）
- `canvas_channel_probe.mts` — 用画布自己的渠道代码对 mock 实测模型拉取
- `results/` — 实测输出存档
