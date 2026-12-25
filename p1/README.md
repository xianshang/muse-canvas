# P1：yonglanws 适配层 + 单镜闭环（mock 上游）

```
画布 / 本地服务 --统一契约--> adapter.py (18711) --yonglanws 形状--> muse2api (18611)
```

## 启动（mock 全链路，不需账号）

```bash
# 1. yonglanws mock 驱动
cd p1
MUSE2API_DRIVER=mock MUSE2API_HOST=127.0.0.1 MUSE2API_PORT=18611 \
MUSE2API_API_KEY=test-key MUSE2API_ADMIN_KEY=test-admin \
MUSE2API_DATA_DIR=$PWD/data-yonglanws .venv/bin/python -m muse2api

# 2. 适配层
ADAPTER_PORT=18711 ADAPTER_API_KEY=test-key \
UPSTREAM_BASE_URL=http://127.0.0.1:18611/v1 UPSTREAM_API_KEY=test-key \
python3 adapter.py

# 3. 验证
python3 ../p0/contract_test.py --base-url http://127.0.0.1:18711/v1 --api-key test-key
python3 single_shot.py
../research/basketikun_infinite-canvas/node_modules/.bin/tsx canvas_channel_probe.mts
```

真实账号接入见 `../P1-LOGIN.md`。适配层配置项见 adapter.py 头部注释；
`ADAPTER_MOCK_ERRORS=1` 仅用于契约测试的错误分类模拟，生产不要开。
