# muse-canvas

本地优先的 AI 短视频创作统一工作台：基于 MIT 开源无限画布内核（`canvas-studio/`）与零依赖 Python 本地调度后端（`p0/`–`p5/`、`channels/`、`features/`、`mcp/`、`unified_bridge.py`），提供无限画布、分镜道、Agent 四道门编排、本地提示词库、SHA-256 资产管理、多渠道能力调度、短剧工具箱、MCP 14 工具连接器、FFmpeg 合片与音源频道。

> **声明**
> - 本项目是**非官方**的第三方工具，与 Meta / Muse 官方无关。
> - 设计为**单账号自用**：只使用你自己的账号会话，凭据只保存在你本地。
> - **不含账号池轮询/额度绕过**：渠道调度只做能力匹配、同集亲和、负载均衡、故障改派与用量记账；额度耗尽时停派并告警，不自动换号继续。
> - **真实生成尚未验收**：目前全部模块以 mock/合成素材验证通过；真实账号单镜生成（质量、耗时、额度、声音漂移）待使用者本人在本地授权后验收。

![统一工作台总览](docs/images/studio-home.png)

## 界面效果图

以下均为本地运行统一工作台（`./start.sh`，`http://127.0.0.1:17371`）在 1440×900 桌面视口下的实景截图（mock 模式）：

### 1. 工作台总览（`/`）与无限画布节点视图（`/canvas/:id`）

统一工作台入口整合本地 SQLite 权威库、SHA-256 内容寻址资产、模型 Provider 适配层与 FFmpeg 引擎状态；点击项目即可进入基于 MIT `infinite-canvas` 的节点连线画布（自动维护 `@Image1` / `[图1]` 角色与场景绑定连线）：

![无限画布节点界面](docs/images/studio-canvas.png)

### 2. 分镜道双向投影视图（`/storyboard`）

按「集 / 场 / 镜」顺序管理分镜轨道，与无限画布共享同一份 SQLite 源数据并实时双向对齐：

![分镜道界面](docs/images/studio-storyboard.png)

### 3. 渠道调度中心（`/channels`）

由 `channels/` 实时驱动：展示单/多参考图与尾帧能力矩阵、同集亲和映射、实时故障改派演练与分渠道记账流水（严守单账号显式配置与额度耗尽停派告警边界）：

![渠道调度中心](docs/images/studio-channels.png)

### 4. 短剧工具箱与 PIL 封面生成（`/toolbox`）

由 `features/` 实时驱动：集成场景卡与拼词、本地 PIL 竖屏/横屏/方形封面真渲染预览、每集提示词包导出、待确认指派与声音锁定授权校验：

![短剧工具箱与封面生成](docs/images/studio-toolbox.png)

### 5. 本地 FFmpeg 合片台（`/video-studio`）

支持多预设（9:16 / 16:9 / 1:1）、`xfade` 转场、`Noto Sans CJK SC` ASS 中文字幕烧录、混音轨叠加与成片自动写回本地资产库：

![本地合片台](docs/images/studio-video.png)

### 6. MCP 生产调度连接器（`/mcp-tools`）

内置 14 个标准 JSON-RPC 2.0 调度工具在线测试台（含明文 `api_key` 拦截与 `confirm=false` 越权拍板拦截安全测试）及 Claude Code / Codex / Cursor `stdio` 配置一键复制：

![MCP 生产调度连接器](docs/images/studio-mcp.png)

<details>
<summary>原生零依赖 Python P5 调度台与封面模板示意（可单独运行 <code>python3 p5/server.py</code> 或通过 <code>/py-console/</code> 访问）</summary>

![原生 P5 调度台示意](docs/images/console-mockup.png)

![封面模板演示](docs/images/cover-demo.png)

</details>

## 统一三层架构

```text
统一画布与前端层  canvas-studio/（基于 MIT basketikun/infinite-canvas 二开）
                 无限画布 / 分镜道 / 创作编排 / 资产库 / 提示词库 / 合片台 / 音源频道 / 模型适配
                 + 渠道调度 (/channels) / 短剧工具箱 (/toolbox) / MCP 连接器 (/mcp-tools)
                 + 原生 Python P5 调度台代理 (/py-console/)
                     ↓ Express 桥接 (/api/muse-py/* -> 127.0.0.1:18765)
本地创作后端      unified_bridge.py + p0/..p5/ + channels/ + features/ + mcp/（数据全在本地）
                 项目 · 资产 · 本地提示词库（SQLite + 文件）
                 Agent 编排 / 四道确认门 / 任务队列 / 渠道调度
                 FFmpeg 合片 / 音源频道 / MCP 14 工具连接器 / 原生 P5 调度台
                     ↓ OpenAI 兼容 /v1 + 扩展字段
接口层            muse2api 或任意 OpenAI 兼容单账号端点（可替换 Provider，不在本仓库内）
```

关键原则：接口层可替换；所有生成任务带幂等键与溯源（提示词、参考资产、模型、参数、任务 ID），超时只查原任务、绝不自动重提重复扣额度；不支持的能力显式降级声明（`x_warnings`），不静默出错。

## 模块清单

| 目录 / 文件 | 内容 | 自动化测试 |
|---|---|---|
| `canvas-studio/` | 统一前端（React/Vite）与 Node/Express 服务端（SQLite+CAS、FFmpeg 合片、Provider 适配、Python 桥接） | 11/11 |
| `unified_bridge.py` | Python 统一 API 桥接（无损扩展 `p5/server.py`，暴露 `channels/`、`features/`、`mcp/` 14 工具与二进制资产流） | 随桥接集成验收 |
| `p0/` | Provider 接口契约 + mock muse2api + 契约测试 | 21/21 |
| `p1/` | muse2api 适配层（模型名映射/幂等/错误分类/降级声明）、资产库最小版、单镜闭环 | 契约 21/21 |
| `p2/` | 本地提示词库（参考图三态、实例化、测试回写）、人物定妆锁定 + `convert_muse_export.py` 导出转换器 | 19/19 |
| `p3/` | Agent 编排：一句话拆剧本→绑定→四道确认门→批量队列→回写、续集复用 | 39/39 |
| `p4/` | FFmpeg 合片（转场/字幕/多轨混音/响度归一）、音源频道与授权标签、TTS/ASR 接口 | 22/22 |
| `channels/` | 渠道调度层：能力派单、同集亲和、故障改派、额度停派、分渠道记账 | 32/32 |
| `mcp/` | MCP 连接器（stdio + JSON-RPC，14 个调度工具，明文凭据与未确认拍板拦截） | 30/30 |
| `features/` | 场景卡、PIL 封面生成、每集提示词包、素材上传、待确认指派、声音锁定与克隆授权校验 | 49/49 |
| `p5/` | 原生零依赖调度台界面（支持独立运行或通过 `/py-console/` 访问） | 34/34 |

各阶段细节见根目录 `*-REPORT.md`，总体方案见 `PLAN.md`。

## 快速启动

### 方式一：一键启动统一工作台（推荐）

要求：Node.js 22+、`pnpm`、Python 3.10+（封面生成需 `Pillow`，合片需系统 `ffmpeg`/`ffprobe`）。

```bash
chmod +x start.sh
./start.sh              # 前台启动：Python 桥接 (127.0.0.1:18765) + 统一工作台 (0.0.0.0:17371)
./start.sh --bg         # 后台守护启动
./start.sh --status     # 查看 Node 与 Python 桥接健康状态
./start.sh --stop       # 同时停止前后端进程
```

启动后访问：
- `http://127.0.0.1:17371/` — 统一工作台首页（无限画布、分镜道、创作编排、资产库、提示词库、合片台、音源频道、模型适配）
- `http://127.0.0.1:17371/channels` — 渠道调度中心（能力匹配、同集亲和、故障改派、额度停派演练）
- `http://127.0.0.1:17371/toolbox` — 短剧工具箱（场景卡、PIL 封面生成预览、每集提示词包导出、待确认指派、声音锁定与授权校验）
- `http://127.0.0.1:17371/mcp-tools` — MCP 14 工具在线测试与 Claude/Cursor `stdio` 配置导出
- `http://127.0.0.1:17371/py-console/` — 原生 Python P5 调度台（零修改代理）

> 首次在空仓库克隆后直接运行 `./start.sh` 时，若尚未导入自己的提示词库，`unified_bridge.py` 会自动在 `data/muse-py/` 下初始化 6 条占位示例提示词，确保开箱可运行；当你按下方步骤导入自有快照到 `p2/data/prompt_library.db` 后，将自动直连你的真实提示词库（只读模式）。


### Windows

装好 Git、Node.js 22+、Python 3.10+（勾选 Add to PATH）后，在 PowerShell 里：

```powershell
corepack enable
git clone https://github.com/xianshang/muse-canvas.git
cd muse-canvas
.\start.bat
```

首次会自动装依赖并构建，完成后浏览器打开 `http://127.0.0.1:17371/`。合片功能另需 ffmpeg 并加入 PATH。

### 方式二：仅启动零依赖 Python 调度台

```bash
python3 p5/server.py          # http://127.0.0.1:18765
```

### mock 演示（不碰真实账号）

```bash
python3 p3/demo.py            # 编排：拆剧本→确认门→批量生成→续集
python3 channels/demo.py      # 双渠道派单与故障改派
python3 mcp/demo.py           # 外部 Agent 经 MCP 驱动整集
python3 features/demo.py      # 场景卡/封面/提示词包/声音锁定
python3 p4/demo.py            # 合片导出演示成片
```

### 导入你自己的提示词库快照

公开仓库**不包含**任何用户私有提示词库数据文件。你可按以下两步导入自有数据（按内容哈希自动去重，可重复执行）：

```bash
# 1) 如原始文件为 Muse 导出格式，可先无损转换为 P2 快照：
python3 p2/convert_muse_export.py /path/to/muse_prompt_library.json p2/data/library_snapshot.json

# 2) 导入本地 P2 SQLite 提示词库：
cd p2
python3 prompt_library.py import-snapshot data/library_snapshot.json
python3 prompt_library.py stats
python3 prompt_library.py search 关键词
```

快照格式与命令见 `p2/README.md`。

### 接入 muse2api（真实生成）

四步，全在你自己的机器上，凭据不经任何聊天/第三方：

1. **跑 muse2api**：自行克隆并启动一个 muse2api 分支（如 yonglanws 纯协议版），在已登录 muse.ai 的浏览器里按其说明导入**你自己的一个账号**。
2. **起适配层**：`p1/adapter.py`，用环境变量指向 muse2api：`UPSTREAM_BASE_URL`、`UPSTREAM_API_KEY`、`UPSTREAM_ADMIN_KEY`（可选）。代码中出现的 `test-key` 只是本地 mock 占位，真实使用请通过环境变量设置你自己的 Key。
3. **注册渠道**：在 `/channels` 页面或 `channels/` 命令行登记该渠道，Key 只存环境变量名（`api_key_env`），不落库明文。
4. **先单镜验收**：跑一条提示词确认出片质量/耗时/额度，再放整集队列。超时不要重复提交，记任务 ID 查原任务。

详细步骤见 `RUN-LOCAL.md` 与 `P1-LOGIN.md`。

## 声音一致性

视频模型逐镜头独立生成，角色声音有漂移风险。`features/` 提供声音锁定档案（与定妆同构）与克隆接口：主角建议本地克隆、配角固定音色库、云克隆作备选；克隆必须填写授权声明（本人/已获授权/虚构音色），未声明拒绝注册。

## 许可证

MIT，见根目录 `LICENSE`；`canvas-studio/` 内保留上游 `basketikun/infinite-canvas` 的 MIT 许可证（`canvas-studio/LICENSE`）。上游接口项目（`muse2api` 各分支）不在本仓库内，使用时请遵守各自许可证与目标平台的服务条款。
