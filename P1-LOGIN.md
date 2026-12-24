# P1 真实账号接入准备（Alejandro 本人操作）

原则：单账号、本人登录、凭据只进本地配置，**绝不经聊天发送 Cookie/密码/API Key 明文**。
Roman 不索要、不提取、不保存任何真实凭据；下面每一步都由你本人在自己的机器上完成。

## 1. 启动 yonglanws（纯协议驱动）

在装有本项目代码的机器上：

```bash
cd ~/workspace/projects/muse-canvas/p1
MUSE2API_DRIVER=protocol \
MUSE2API_HOST=127.0.0.1 MUSE2API_PORT=18611 \
MUSE2API_API_KEY=<你自己设的本地Key> \
MUSE2API_ADMIN_KEY=<你自己设的管理Key> \
MUSE2API_DATA_DIR=$PWD/data-yonglanws \
.venv/bin/python -m muse2api
```

- 如需代理访问 muse.ai，另加 `MUSE2API_UPSTREAM_PROXY=http://<你的代理>:<端口>`。
- 只监听 127.0.0.1，不要把 18611 直接暴露公网；远程访问走 SSH 隧道或带 TLS 的反代。
- 首次启动若未设 `MUSE2API_API_KEY` 会自动生成并存到 `data-yonglanws/api_key`。

## 2. 导入你的 Muse 登录（任选其一）

方式 A（推荐，浏览器插件）：浏览器打开 `http://127.0.0.1:18611/` 控制台，
在「账号池」页下载 Chrome 插件，在已登录 muse.ai 的浏览器里一键导入。
插件读取的是 httpOnly Cookie 并直接交给本地网关，不经过任何聊天或第三方服务器。

方式 B（手动）：从已登录 muse.ai 的浏览器导出 Cookie（至少 `hatch_sess` 与
`hatch_native_auth_device`），在本机终端用 curl 调 `POST /admin/accounts` 导入
（命令格式见 yonglanws README「放入一个 muse.ai 账号」）。
Cookie 只出现在你本机终端与本地 `data-yonglanws/accounts.json` 里；
该目录不要提交 git、不要截图外发，备份时加密。

只导入一个账号。不用批量导入、不用账号池轮转。

## 3. 启动适配层指向真实上游

```bash
cd ~/workspace/projects/muse-canvas/p1
ADAPTER_PORT=18711 ADAPTER_API_KEY=<画布要填的Key> \
UPSTREAM_BASE_URL=http://127.0.0.1:18611/v1 \
UPSTREAM_API_KEY=<第1步的MUSE2API_API_KEY> \
python3 adapter.py
```

注意不要开 `ADAPTER_MOCK_ERRORS`（那是契约测试用的模拟开关）。

## 4. 先打契约测试，再出片

```bash
# 先打适配层（统一契约）
python3 ../p0/contract_test.py --base-url http://127.0.0.1:18711/v1 --api-key <ADAPTER_API_KEY>
```

注意：契约测试会真实创建图片/视频任务，**会消耗账号额度**（含 n=2 生图、
两条视频、幂等重放）。真实链路建议先只跑下面第 5 步的单镜验收，
确认形状无误后再决定是否全量跑契约测试；跑之前先看控制台的额度快照。

## 5. 单镜验收（一条真人纯提示词）

```bash
cd ~/workspace/projects/muse-canvas/p1
python3 single_shot.py --adapter http://127.0.0.1:18711/v1 --api-key <ADAPTER_API_KEY>
```

验收标准：任务创建成功 → 轮询到 completed → 取到真实 mp4（远大于 mock 的 16 字节）
→ 入资产库并能查回（提示词/模型/参数/任务ID 齐全）。真实生成可能要几分钟，
脚本轮询上限 120 秒，超时不等于失败：记下任务 ID，稍后用
`GET /v1/videos/{id}` 查原任务，不要重复提交（会重复扣额度）。

画布侧：新建渠道，服务地址填 `http://127.0.0.1:18711`，分组 Key 填
`ADAPTER_API_KEY`，拉模型应得到 muse-chat / muse-image-2.0 / muse-video-2.0；
生图选 Images、视频选 Videos 扩展、文本选 Responses。

## 额度与风险注意事项

- muse2api 是社区逆向适配，不是 Meta 官方 API；平台条款可能不允许自动操作，
  账号有被限制风险，建议用可承受风险的账号，不要用唯一主力账号试。
- 额度按账号记：视频有滚动 24h / 周限额，撞限额时适配层返回
  `quota_exhausted` 分类，不要自动重试或换号，等恢复时间。
- 登录态会过期：出现 `auth_expired` 时重新走第 2 步导入，不要把 Cookie 发给任何人排查。
- 协议可能因官方更新突然失效：表现为 `protocol_error` 增多。此时项目与资产
  在本地不受影响，等上游分支更新或切换 Provider（czg）即可。
