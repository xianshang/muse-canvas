# muse-canvas 完整教程（Windows）：接入 yonglanws 真生成

链路：`工作台(17371) → 渠道调度 → 适配层 adapter(18711) → yonglanws muse2api(18611) → muse.ai`

原则：单账号、本人登录。Cookie / 密码 / Key 明文**绝不发到任何聊天**，只进你自己电脑的本地配置。命令一条一条复制粘贴、逐条回车，不要整段粘贴（会塌成一行）。

前提（已装好可跳过）：Git、Node.js 22+、Python 3.10+（勾 Add to PATH）。PowerShell 若拦脚本，先执行一次：
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force`

## 第 0 步：启动工作台（先确认能开）

```powershell
cd D:\muse-canvas
.\start.bat
```
浏览器自动打开 http://127.0.0.1:17371/ 即成功。这个窗口别关。

## 第 1 步：安装 yonglanws muse2api（新开一个 PowerShell）

```powershell
cd D:\
git clone https://github.com/yonglanws/muse2api.git
cd muse-canvas\p1
python -m venv .venv
.venv\Scripts\pip install -e D:\muse2api
```
装完没有红色报错即可。（路径按你实际克隆位置改。）

## 第 2 步：启动 yonglanws 网关（纯协议驱动）

先自己定两个本地 Key（随便编一串，只有你知道），例如 `my-local-key-1` 和 `my-admin-key-1`，下面两处要用同一个值：

```powershell
$env:MUSE2API_DRIVER="protocol"
$env:MUSE2API_HOST="127.0.0.1"
$env:MUSE2API_PORT="18611"
$env:MUSE2API_API_KEY="my-local-key-1"
$env:MUSE2API_ADMIN_KEY="my-admin-key-1"
$env:MUSE2API_DATA_DIR="D:\muse-canvas\p1\data-yonglanws"
.venv\Scripts\python -m muse2api
```
看到 listening on http://127.0.0.1:18611 就是起来了。**这个窗口别关**，关了网关就停。
- 只监听 127.0.0.1，不要把 18611 暴露到公网。
- 若你访问 muse.ai 需要代理，再加一行：`$env:MUSE2API_UPSTREAM_PROXY="http://127.0.0.1:你的代理端口"`（放在启动命令之前）。

## 第 3 步：导入你的 Muse 账号（只导一个）

1. 浏览器打开 http://127.0.0.1:18611/ ，进「账号池」页，下载 Chrome 插件并安装（开发者模式加载）。
2. 在**已登录 muse.ai** 的浏览器里点插件，一键导入。Cookie 直接交给本地网关，不经过任何服务器和聊天。
3. 回到控制台确认账号状态为可用、能看到额度快照。

只导入一个账号，不用账号池轮转。`data-yonglanws` 目录含登录态：不要提交 git、不要截图外发。

## 第 4 步：启动适配层（再新开一个 PowerShell）

适配层负责模型名映射、幂等防重复扣额度、错误分类、降级明示。工作台不直连 muse2api 原生接口。

```powershell
cd D:\muse-canvas\p1
$env:ADAPTER_PORT="18711"
$env:ADAPTER_API_KEY="my-adapter-key-1"
$env:UPSTREAM_BASE_URL="http://127.0.0.1:18611/v1"
$env:UPSTREAM_API_KEY="my-local-key-1"
$env:UPSTREAM_ADMIN_KEY="my-admin-key-1"
python adapter.py
```
`UPSTREAM_API_KEY` 必须和第 2 步的 `MUSE2API_API_KEY` 一致。不要设 `ADAPTER_MOCK_ERRORS`（那是测试开关）。这个窗口也别关。

## 第 5 步：单镜验收（先只跑一条，确认真出片）

新开 PowerShell：
```powershell
cd D:\muse-canvas\p1
python single_shot.py --adapter http://127.0.0.1:18711/v1 --api-key my-adapter-key-1
```
成功标志：任务创建 → 轮询 completed → 取到真实 mp4（远大于 mock 的 16 字节）→ 入资产库查回。
真实生成可能要几分钟。超时≠失败：记下任务 ID，稍后查原任务，**不要重复提交**（会重复扣额度）。

不要一上来跑全量契约测试（p0/contract_test.py），它会真实创建多条图片/视频任务、消耗额度。

## 第 6 步：把渠道注册进工作台

工作台「渠道调度」页新增渠道：
- 名称：yonglanws-本地
- 分支：yonglanws
- 地址：http://127.0.0.1:18711/v1
- Key：填环境变量名（如 `MUSE2API_KEY_A`），并在启动工作台的窗口里先 `$env:MUSE2API_KEY_A="my-adapter-key-1"`；Key 明文不落库
- 能力：纯提示词 / 单参考图（yonglanws 不支持尾帧和多参考图，适配层会明示降级，不会静默吞掉）
- 并发：1

探测变绿后，队列派单就从 mock 换成真生成。画布侧新建渠道同理：服务地址 http://127.0.0.1:18711 ，Key 填 `my-adapter-key-1`，拉模型应得到 muse-chat / muse-image-2.0 / muse-video-2.0。

## 日常使用顺序

1. 开三个窗口：yonglanws 网关 → adapter → start.bat 工作台（顺序别反）
2. 提示词库选条目 → 画布/分镜道建集拆镜头 → 绑条目和定妆 → 过四道确认门 → 跑队列
3. 出片入资产库 → 合片台粗剪（需 ffmpeg）→ 封面/提示词包在短剧工具箱

## 故障对照表

| 现象 | 原因 | 处理 |
|---|---|---|
| auth_expired / account_available=false | 登录态过期或没导入账号 | 重做第 3 步导入，不要把 Cookie 发给任何人排查 |
| quota_exhausted | 账号额度到限（24h/周滚动） | 停队列等恢复，不要自动重试、不要换号 |
| protocol_error 增多 | 官方协议更新，上游分支还没跟上 | 项目和资产在本地不受影响，等 yonglanws 更新或切换 Provider |
| content_rejected | 提示词被内容审核拒 | 改提示词后只补跑该镜头 |
| 任务长时间 queued | 真实生成慢 | 查原任务 ID，不要重复提交 |
| 端口被占 | 上次窗口没关 | 关掉旧窗口再启动，或换端口并同步改地址 |

## 风险说明

muse2api 是社区逆向适配，不是 Meta 官方 API；平台条款可能不允许自动操作，账号有被限制风险。建议用可承受风险的账号，不要用唯一主力账号试。额度按账号记，撞限额等恢复。
