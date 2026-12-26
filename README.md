# muse-canvas

本地优先的 AI 短视频创作统一工作台：基于 MIT 开源无限画布内核（`canvas-studio/`）与零依赖 Python 本地调度后端（`p0/`–`p5/`、`channels/`、`features/`、`mcp/`、`unified_bridge.py`），默认打开 **WorkBuddy 风格三栏单页创作工作台**（左栏对话 + 智能 5 模式拖入续接、中栏 5 阶段可视流水线与一键切换无限画布、右栏 4 标签项目资产抽屉），并将全部分镜道、Agent 四道门编排、本地提示词库、SHA-256 资产管理、多渠道能力调度、短剧工具箱、MCP 14 工具连接器、FFmpeg 合片、音源频道与原生 P5 调度台收口在右上角「高级工具」菜单。

> **声明**
> - 本项目是**非官方**的第三方工具，与 Meta / Muse 官方无关。
> - **本地自部署、多账号账号池**：只在你自己的机器上运行；账号凭据（浏览器 Cookie、邮箱、密码、2FA、验证码）只保存在本地，不进仓库。支持浏览器 Cookie 导入、邮箱验证码批量登录、邮箱+密码+2FA 批量登录，并附带内置临时邮箱工具（`gateway-engine/tools/mailtm_otp.py`）用于接收 6 位登录验证码。
> - **支持账号池轮询**：渠道可开启 `account_rotation`（`capabilities.account_rotation`），由上游 muse2api 多账号网关（本仓库内嵌的 `gateway-engine/`）在账号池内轮询，并在单账号异常或额度不足时自动切到健康账号重试；未开启该能力的单账号渠道仍在额度耗尽时停派 + 告警 + 任务进 `waiting_quota` 留队列。
> - **真实生成尚未验收**：目前全部模块以 mock/合成素材验证通过；真实账号单镜生成（质量、耗时、额度、声音漂移）待使用者本人在本地授权后验收。

![三栏单页创作工作台](docs/images/studio-home.png)

## 三栏单页创作工作台与智能 5 模式导入

首页（`/`）采用极简顶栏（项目切换 / `+ 新建项目`、`流水线 / 无限画布` 切换、Provider 与 FFmpeg 状态胶囊、`高级工具` 下拉菜单）+ 三栏单页工作区：

- **左栏 · 创作助手与智能 5 模式导入（`POST /api/studio/intake`）**：支持直接粘贴或整栏拖入 `.txt` / `.md` / `.json` / `.csv` / `.png` / `.jpg` / `.webp` / `.mp4` / `.mov` / `.webm` / `.mp3` / `.wav` / `.m4a` / `.zip`，自动识别 5 种起点并跳至准确阶段续接（绝不覆盖已有资产）：
  1. **一句话创意** → 自动拆解剧本、角色与分镜，停在第 1 步确认卡；
  2. **现成大纲/剧本**（文本或 `.txt`/`.md`）→ 跳过写剧本，提取角色/场景与分镜，停在第 2 步角色定妆；
  3. **现成分镜表**（JSON / CSV / Markdown 表格 / 编号文本）→ 直接生成分镜卡片并同步无限画布，停在第 2–3 步；
  4. **现成素材**（图片 / 视频 / 音频）→ 通过 SHA-256 CAS 入库去重并按角色/分镜/音视频归类，挂入当前项目；
  5. **半成品打包项目（`.zip`）**→ 纯 Node 安全解压（严格拦截 `../`、绝对路径、符号链接 Zip-Slip 与超限 Zip-Bomb），解析剧本、分镜与已有图/视频/音频资产并精准续接到尚未完成的阶段。
- **内联确认卡片与内置提示词速选**：每次导入或推进均在对话流内生成带缩略图预览的交互式确认卡（批量耗额前强制人工确认）；底部内嵌可实时搜索的提示词案例库浮层。
- **中栏 · 5 阶段可视流水线 / 无限画布一键切换**：顶部实时显示 `1. 剧本 → 2. 角色定妆 → 3. 分镜图 → 4. 分镜视频 → 5. 混音成片` 进度徽章，支持在线改剧本、定妆锁版、分镜内联编辑提示词与台词、单镜重绘图/重抽视频与本地 FFmpeg 混音成片；一键切至项目专属无侧栏无限画布节点视图（`/canvas-embed/:id`）。
- **右栏 · 4 标签项目资产抽屉**：清晰划分 `角色定妆`（一键锁版/解锁防换脸）、`分镜图`、`视频音轨`（内联播放）、`最终成片`（内联播放与一键下载），支持直接上传与一键复用至中栏当前工作流。

## 社区提示词库与分镜

支持将 [awesome-muse-video-2-prompts](https://github.com/xianyu110/awesome-muse-video-2-prompts) 非官方社区索引导入本地 SQLite。仓库以 MIT 协议发布（Copyright © 2026 xianyu110；[许可证](https://github.com/xianyu110/awesome-muse-video-2-prompts/blob/main/LICENSE)）；案例提示词、示例图和视频的权利属于各原作者或上游仓库，使用前请核对原帖及[第三方声明](https://github.com/xianyu110/awesome-muse-video-2-prompts/blob/main/THIRD_PARTY_NOTICES.md)，勿将合集的 MIT 许可视为所有案例素材的授权。

首次启动工作台并初始化数据库后，在仓库根目录运行：

```bash
python3 p2/import_awesome_muse.py                     # 从社区索引的 raw 数据导入
python3 p2/import_awesome_muse.py --source cases.json # 或导入自行下载的文件
python3 p2/import_awesome_muse.py --dry-run           # 仅预览变更
```

按来源 ID 幂等更新，不覆盖其他来源；数据、SQLite 和用户私有快照不随代码提交。案例数量以上游同步时的数据为准。提示词库支持来源、分类、完整提示词状态与关键词筛选，保留作者、原帖和来源仓库链接；只有标题或原帖而无完整提示词的条目不可套用。先在首页流水线选中分镜，再从提示词库点击「套用到当前分镜」：这会替换该分镜原提示词并显示 `@ImageN` 与首尾帧、角色及场景的实际参考顺序，同时保留原有素材绑定。批量生成前仍需人工确认。

![提示词库与分镜参考映射示例](docs/images/studio-prompt-library.png)

## 账号池面板、批量登录、首尾帧适配与固定参考重抽

- **Muse2API 账号池面板（`/channels` →「账号池」）**：后端新增只读代理路由 `GET /api/ext/channels/:id/account-pool`（`unified_bridge.py` + `channels/account_pool.py`），按渠道 `base_url` 去掉尾部 `/v1` 得到管理根地址，只读取 `api_key_env` 环境变量名对应的密钥并以 `Authorization: Bearer` 调用上游 `GET /admin/accounts` 与 `GET /admin/tasks`；密钥不落盘、不回显、不写日志。响应强制剥离 `cookies` / `cookie_header` / `proxy` 凭据 / 密码 / Token 等敏感字段，仅展示账号 `id`、名称、启用/健康状态、周额度快照、视频冷却截止时间与原因、最近使用时间及最近任务账号归属；上游不可达、超时、鉴权失败或未配置环境变量均返回明确状态。页面本身不提供启停、切号或轮换开关（轮换由上游 muse2api 网关按账号池执行）；写入动作只有显式弹窗「批量导入账号」与「邮箱验证码批量登录」。
- **muse2api 首尾帧适配**：`OpenAICompatibleProvider` 探测到上游为 muse2api（或显式选择 `compat_endpoint` 驱动模式）时，把 OpenAI 风格 `first_frame` 映射为 `image`；存在 `last_frame` 时将其追加为 `images` 最后一张参考图，并在提示词中明确说明「最后一张参考图是目标结束画面（尾帧）」，同时按需发送 `video_mode`（`standard` / `extend` / `edit`）与 `videos` 续接链；对原生支持 `last_frame` 的上游保持 `first_frame` / `last_frame` 原样透传。渠道能力语义区分 `last_frame_mode: native`（原生透传）与 `image_append`（muse2api 尾帧参考图适配），降级说明如实反映非原生尾帧约束。
- **固定参考重抽**：分镜单镜重绘/重抽（`POST /api/studio/projects/:projectId/shots/:shotId/regenerate` 与流水线卡片按钮）始终锁定 `characterAssetIds`、`sceneAssetId` 与视频首帧 `firstFrameAssetId`（缺省回退 `imageAssetId`），支持可选 `lastFrameAssetId` 与 `videoMode`；保持原提示词、画幅比例、`durationSec` 与参考图顺序不变，并在响应中返回 `lockedReferences`。界面文案为「固定角色/场景/首帧参考重抽」，不承诺 seed 确定性。

## 续集链、自动质检与固定 TTS 音色

以下能力为独立实现（思路参考 reelgraph-studio 的「续集链」与「自动质检重抽」，未使用其代码或任何资源），全部基于本地 SQLite 与本地 FFmpeg/ffprobe，批量出片与重抽仍受人工确认约束：

- **视频续集链（镜头接续）**：分镜记录新增 `continueFromShotId` / `continuationMode`。可在流水线卡片为单镜指定「续接上一镜」，或通过 `PATCH /api/studio/projects/:projectId/continuation` 按集开启「整集连续续接」（`extend` 成片续拍 / `last_frame` 尾帧作首帧）。续接时自动附加连续性约束（人物、服装、场景、光线、动作惯性、镜头轴线连续）：`extend` 把上一镜成片经 `videos` / `inputVideos` 加 `video_mode: "extend"` 传给 muse2api 兼容通道；`last_frame` 用 FFmpeg 抽取上一镜尾帧作为本镜首帧，并保持「尾帧首帧 → 本镜尾帧（如有）→ 角色定妆图 → 场景图 → 原分镜首帧」的参考顺序，不乱序。`GET /api/studio/projects/:projectId/video-chain` 返回整条链状态；批量出片按依赖顺序串行执行，上一镜未出片或失败时下游标记 `blocked` 且不调用 Provider，UI 逐镜显示链状态徽章。
- **上一镜音轨声线参考**：续接时从上一镜成片提取音轨（mp3，失败回退 wav）并缓存为项目内 `continuation_audio` 资产，通过 muse2api 兼容通道的 `audios` 字段随下一镜提交（此时强制 multipart 上传），提示词补充声线、音色与环境音与上一段保持一致；若上一镜成片没有音轨则跳过 `audios`，并在链条状态与卡片上标明「上一镜无音轨 · 已跳过声线参考」。
- **纯本地自动质检**：视频生成完成后由 ffprobe/ffmpeg 自动检测时长达标（容差 20%，最小 0.5s）、黑场（`blackdetect`）、过曝/欠曝（`signalstats` 平均亮度阈值）、模糊（`blurdetect` 块模糊度）与静帧（`freezedetect`），不做需要外部视觉 Provider 的人脸相似度漂移检测。每次尝试的指标、问题项（如 `0.0–3.0s 静帧`、`0–2s 黑场`、时长不足）与是否通过写入 SQLite `shot_qc_records`，`GET /api/studio/projects/:projectId/shots/:shotId/qc` 可查看该镜头全部历史；流水线卡片显示上次质检结果、问题标签与「已用 / 上限」重抽次数。
- **带问题反馈重抽**：`POST /api/studio/projects/:projectId/shots/:shotId/qc-reroll` 必须携带 `confirm: true`（界面先弹出确认，说明消耗额度与具体问题）；后端把问题清单拼成「【质检问题修正要求】…」附加修正说明并入提示词重抽，同时仍锁定原角色/场景/首尾帧参考。重试上限默认 1 次，可在流水线「带反馈重抽最多重试」设为 1–3 次并持久化到项目记忆（`PATCH /api/studio/projects/:projectId/voice` 的 `qcMaxRetries`），达到上限返回 409 `QC_RETRY_LIMIT`，不会自动无限扣额度；新视频作为新资产保存并通过 `parentAssetId` 指向旧版本，历史尝试记录不覆盖。
- **固定 TTS 音色（旁白/台词一致）**：`PATCH /api/studio/projects/:projectId/voice` 可为项目设置固定旁白音色 `ttsVoice` 并为每个角色设置固定音色 `characters[].voice`；`POST /api/studio/projects/:projectId/shots/:shotId/narration`（卡片「生成旁白（固定音色）」按钮）按「显式指定 > 台词开头「角色名：」对应的角色音色 > 项目固定旁白音色 > 默认音色」解析音色，自动去掉「旁白：」/角色名前缀后送入 TTS，并把音色与来源写入音轨资产标签与 metadata，与既有 FFmpeg 合片、字幕与 BGM 压低混音直接衔接。

## 角色设计：结构化设定卡、三视图定妆板、统一参考顺序与抽卡版本管理

以下能力为独立实现（思路参考 reelgraph-studio 的角色设定卡与抽卡版本管理，未复制其代码或资源），全部基于本地 SQLite 与本地资产存储，不做需要外部视觉 Provider 的人脸相似度检测：

- **结构化角色设定卡（8 项固定字段）**：每个角色在项目记忆 `memory.characters[]` 中保存 `profile`（年龄感、脸型与五官特征、发型发色、服装、配饰、体态、气质、标志物）、`profileConfirmed` / `profileLocked` / `profileDraft`。`PATCH /api/studio/projects/:projectId/characters/:name` 支持 `{ profile }` 保存、`{ confirm: true }` 确认、`{ lock: true }` 锁定、`{ unlock: true }` 解锁；任一字段为空时确认/锁定返回 409 `PROFILE_INCOMPLETE` 并列出缺项。锁定后所有定妆生成、分镜提示词、单镜重绘/重抽、续集链都通过同一套拼装函数（`buildCharacterDesignPrompt` / `buildCharacterConsistencyClause`）原样引用这 8 项固定设定，不再使用「电影级角色定妆照，主角，面部特征稳定」这类兜底泛化描述。导入剧本只识别到角色名时，系统给出结构化草稿（`profileDraft: true`）并在阶段 2 提示补全，确认前闸门 2 会拦截定妆与锁版，不会盲生。
- **三视图定妆板（正面 / 侧面 / 四分之三侧面）**：`POST /api/studio/projects/:projectId/characters/:name/views`（可带 `angles` 重抽单张或整套）按同一设定卡提示词 + 统一画风与光线描述为每个视角各生成一张定妆图并登记为新版本；`POST .../characters/:name/views/upload` 支持上传自己的参考图替换某视角（同样保留为新版本）；`POST .../characters/:name/versions/:versionId/main`（`{ lock: true }`）把某版本设为主锚点并锁版，其余未淘汰版本自动成为该角色的多视角参考图（`memory.characters[].views`，主锚点所在视角不重复列出）。
- **全项目统一参考图排序**：`packages/server/src/studio/reference-order.ts` 的 `buildReferenceOrder` 固定排序为「角色主锚点（多角色按项目角色顺序）→ 该角色其他视角图 → 遗留角色参考 → 场景图 → 首帧 → 尾帧」，按 `assetId` 去重。批量生成、单镜重绘/重抽、提示词库套用（`@ImageN` 映射与图例）、续集链（`last_frame` 尾帧作首帧）、画布参考连线全部调用同一个排序函数，保证顺序不会乱。
- **抽卡版本管理**：新增 SQLite 表 `character_versions`，每次定妆生成/重抽/上传都新增版本并记录版本号、图片资产、视角、设定卡快照、实际使用提示词、时间、是否主锚点与状态（`candidate` 待选 / `locked` 已锁版 / `eliminated` 已淘汰），不覆盖旧版本。`POST .../versions/:versionId/eliminate` 淘汰坏版本（保留记录，已淘汰版本不可设为主锚点）、`POST .../versions/:versionId/restore` 恢复；锁版后引用它的分镜在 `GET /api/studio/projects/:projectId/workspace` 的 `shotCharacterVersions` 与重抽响应的 `characterVersionRefs` 中返回引用版本（如 `林晚 v1·已锁版`），流水线分镜卡片显示「引用版本 @Image1 林晚 v1·已锁版」。
- **验证方式**：`packages/server/src/studio/character-design.test.ts` 覆盖设定卡拼装与锁定引用、三视图/主锚点、统一排序函数在各路径一致、版本历史与锁版/淘汰/恢复/上传替换、仅名字草稿拦截；未使用真实 Muse 账号 Cookie，定妆图由内置 Mock Provider 生成占位图完成全链路验证（Node 36 项测试、Python 290 项测试全部通过）。

## 代理线路池与批量导入账号（muse2api 账号层出口）

工作台只负责线路管理、连通性实测与按号固定绑定，不修改 muse2api 的轮询逻辑；代理出口落在 muse2api 的账号层（`GET /admin/accounts`、`PATCH /admin/accounts/{aid}`）。全部实现为本地 SQLite + 标准库，无新增第三方依赖：

- **代理池（`/channels` →「代理池 账号层出口」）**：`channels/proxy_pool.py` 在渠道库新增 `proxy_pool` 表，保存名称、协议（HTTP / SOCKS5 / SOCKS5H）、host、port、用户名、密码、健康状态（`ok` / `failed` / `untested`）、最近实测出口 IP / 国家地区 / 延迟与最近测试时间。密码用本机 `data_dir/proxy_vault.key`（0600 权限，首次自动生成）做 HMAC-SHA256 CTR 加密 + MAC 校验后落库，任何接口只返回 `has_password` 与用户名，绝不回显明文。
- **多格式批量导入**：`parse_proxy_line` 自动识别 `host:port:user:pass`、`host:port`、`user:pass@host:port`、`http://...`、`socks5://...`、`socks5h://...`、`http://user:pass@host:port`，每行可用 `#` 备注或整行注释。VLESS / Trojan / Hysteria2 / Shadowsocks 与机场订阅链接不会被解析，界面明确提示先在本机用 xray / sing-box 转为本地 SOCKS5 或 HTTP 入口（如 `socks5://127.0.0.1:1080`）再导入。
- **SSRF 校验**：`validate_proxy_target` 拒绝非法 host / port，并拦截回环、私网、链路本地与云元数据地址（如 `169.254.169.254`）以及任意内网段扫描；仅当显式勾选「允许本地回环入口」时放行 `127.0.0.1` / `localhost` 并在线路上标注「本地入口」。
- **真实连通性测试**：服务端实际经该代理（HTTP `CONNECT` 或 SOCKS5 握手）请求公网 IP 查询接口（默认 `https://ipinfo.io/json`，可用环境变量 `MUSE_PROXY_IP_ECHO_URL` 覆盖为自建/内网回显地址），超时可控，返回真实出口 IP、国家 / 地区 / 城市与耗时并落库健康状态；支持单条测试与并发批量测试（`POST /api/ext/channels/:cid/proxy-pool/test`，`proxyIds` 可选）。
- **按号固定绑定（不轮换）**：复用只读账号池读取 muse2api 账号 `id` / 标签（不暴露 Cookie）；绑定调用 `POST /api/ext/channels/:cid/proxy-pool/bind`，由后端用渠道的 `api_key_env` 环境变量名取密钥并 `PATCH /admin/accounts/{aid}` 提交 `{"proxy": {"server": "http://host:port", "username": "...", "password": "..."}}`，解绑提交 `{"proxy": null}`；密钥只在请求时从环境变量读取，不落库不回显。一条线路固定绑一个账号，同一线路再次绑定其它账号会提示并需先解绑，不做按请求轮换；已绑定线路在账号池卡片中显示线路名、出口 IP、国家地区、延迟与健康状态。
- **批量导入账号（浏览器 Cookie 导入）**：`/channels` →「账号池（只读）」页签页头新增「批量导入账号」按钮。弹窗粘贴多行文本，格式与 muse2api `POST /admin/accounts` 的 `batch` 一致（每行 `标签 | cookie串`，标签可省略，`#` 开头为注释），可选从代理池选一条线路（或现场粘贴一条新线路，按代理池规则校验并先入库，测试连通后才可用于导入）。后端 `POST /api/ext/channels/:cid/account-import` 只做透传：用 `api_key_env` 鉴权调用上游，请求体仅含 `batch` 与可选 `proxy` 对象；Cookie 文本不写入 SQLite、不写日志、不回显，响应只返回 `added` 数量、标签列表、`account_ids`、`essential_missing`、`warning` 等非敏感摘要（上游错误信息中的 Cookie 片段也会被替换为 `[redacted]`），导入成功后自动刷新账号列表。账号池页签其余部分保持只读，写入 muse2api 的动作只有「批量导入账号」与「邮箱验证码批量登录」两个显式弹窗。
- **验证方式**：`channels/test_proxy_pool.py`（24 项：多格式解析、密码加密与不回显、SSRF 校验、真实经本地 HTTP CONNECT 代理测试、并发批量测试、健康状态落库、绑定 / 解绑 PATCH 调用与错误处理、同线路重复绑定提示）与 `channels/test_account_import.py`（22 项：透传请求构造与鉴权、响应摘要、Cookie 不回显 / 不落库 / 不进日志、上游错误脱敏、状态码映射、参数校验、代理线路解析与 `proxyId` 绑定、mock 渠道端到端）全部通过；界面用内置 mock 渠道（`channels/mock_channel.py` 支持 `PATCH /admin/accounts/{aid}` 与 `POST /admin/accounts`）与本地演示 HTTP 代理实测，均为合成数据，未使用真实 Muse 账号 Cookie。

## 界面效果图

以下均为本地运行统一工作台（`./start.sh`，`http://127.0.0.1:17371`）在 1440×900 桌面视口下的实景截图（mock 模式）：

### 1. 三栏单页创作工作台（`/`）与无限画布节点视图（`/canvas/:id`）

左栏对话流自动识别 5 种输入并弹出内联人工确认卡片，中栏实时联动 5 阶段可视化流水线与单镜重试，右栏提供 4 标签锁版资产抽屉；点击顶栏「无限画布」即可无缝切入基于 MIT `infinite-canvas` 的节点连线画布（自动维护 `@Image1` / `[图1]` 角色与场景绑定连线）：

![智能导入与内联确认卡联动](docs/images/studio-3col-intake.png)

![无限画布节点界面](docs/images/studio-canvas.png)

### 2. 分镜道双向投影视图（`/storyboard`）

按「集 / 场 / 镜」顺序管理分镜轨道，与无限画布共享同一份 SQLite 源数据并实时双向对齐：

![分镜道界面](docs/images/studio-storyboard.png)

### 3. 渠道调度中心（`/channels`）

由 `channels/` 实时驱动：展示单/多参考图与尾帧能力矩阵、同集亲和映射、实时故障改派演练与分渠道记账流水（单账号渠道额度耗尽停派告警留队列；启用 `account_rotation` 的网关渠道由上游账号池轮询切号）：

![渠道调度中心](docs/images/studio-channels.png)

### 3.1 账号池面板与尾帧语义适配（`/channels`、`/providers`）

「账号池」标签页展示上游账号的可用 / 忙碌 / 冷却中 / 异常状态、周额度快照、视频冷却截止时间与原因、最近使用时间及最近任务账号归属（响应已剥离全部凭据）；登记渠道与 Provider Center 可显式区分原生尾帧透传与 muse2api 尾帧参考图适配：

![账号池面板](docs/images/studio-account-pool.png)

![渠道尾帧语义选项](docs/images/studio-tail-frame-options.png)

![Provider 视频驱动模式](docs/images/studio-provider-mode.png)

### 3.2 续集链、自动质检与固定 TTS 音色（`/` 流水线）

分镜区顶部可开启「整集连续续接」并设定项目/角色固定 TTS 音色与带反馈重抽上限；每镜卡片显示续接方式、链状态徽章、声线参考状态与本地质检结果（历史尝试、问题标签、已用/上限、质检与带反馈重抽按钮）：

![续集链与固定 TTS 音色设置](docs/images/continuation-chain-ui.png)

![续接链状态与上一镜音轨声线参考](docs/images/audio-voice-reference.png)

![本地质检结果与带反馈重抽](docs/images/qc-feedback-reroll.png)

### 3.3 角色设定卡、三视图定妆板与抽卡版本管理（`/` 流水线 · 阶段 2）

阶段 2 每个角色一张结构化设定卡（8 项字段可编辑、保存、确认、锁定/解锁），锁定后只读；三视图定妆板显示正面 / 侧面 / 四分之三侧面缩略图、主锚点角标与已锁版版本号，支持重抽单张/整套、设为主锚点、上传替换；抽卡版本历史列出每次生成/重抽的版本号、视角、状态（待选 / 已锁版 / 已淘汰）、设定卡快照与操作按钮。分镜卡片同时显示引用版本（`@Image1 林晚 v1·已锁版`）：

![结构化角色设定卡编辑与主锚点标识](docs/images/character-card-editor.png)

![三视图定妆板与抽卡版本历史](docs/images/character-turnaround-versions.png)

![分镜引用版本与统一参考顺序](docs/images/character-shot-ref-version.png)

### 3.4 代理线路池与批量导入账号（`/channels`）

「代理池 账号层出口」页签：左侧批量导入线路（含格式说明、VLESS/Trojan/Hysteria2/订阅转换提示与本地回环入口开关），右侧把线路固定绑定到账号池中的 muse2api 账号；下方线路卡片展示协议、加密凭据状态、实测出口 IP / 国家地区 / 延迟、健康徽标与绑定账号，支持单条 / 批量测试、绑定与解绑。账号池页签每张账号卡片展示绑定的代理线路（出口 IP、国家地区、延迟与健康状态），页头「批量导入账号」弹窗支持粘贴多行 `标签 | cookie串` 并附带一条代理线路，导入后只显示非敏感摘要：

![代理线路池面板](docs/images/proxy-pool-panel.png)

![代理线路列表、出口 IP 与健康状态](docs/images/proxy-pool-lines.png)

![账号池卡片展示绑定线路](docs/images/account-pool-bound-proxy.png)

![批量导入账号弹窗与导入摘要](docs/images/account-import-modal.png)
### 3.5 批量登录与账号池轮换（本地部署）
- **邮箱验证码 / 邮箱+密码+2FA 批量登录**：`/channels` →「账号池」页签页头的「邮箱验证码批量登录」弹窗提供两种模式：`email_code`（每行一个邮箱，`#` 开头为注释，每批最多 50 个）与 `password_totp`（每行 `邮箱----密码----2FA链接`，2FA 链接以 `https://2fa.live/tok/` 开头）。前端调用后端 `POST /api/ext/channels/:id/credential-imports`（`{"mode": ..., "raw": ...}`）创建内存任务，`GET /api/ext/channels/:id/credential-imports/:jobId` 轮询进度，`POST /api/ext/channels/:id/credential-imports/:jobId/code` 提交 `{"index": ..., "code": ...}`（4–8 位数字；`email_code` 模式下每个账号等待人工输入 6 位验证码，超时 300 秒）。后端按渠道 `api_key_env` 取 Bearer 密钥透传给上游 muse2api 的 `/admin/credential-imports`；邮箱、密码、2FA 链接、验证码与 Cookie 只在网关内存中处理，不落库、不写日志、不回显。登录成功后 Cookie 自动写入网关账号池参与轮询（实现见 `gateway-engine/credential_import.py`、`channels/account_pool.py` 与 `unified_bridge.py`）。
- **内置临时邮箱收码**：`python3 gateway-engine/tools/mailtm_otp.py` 通过 mail.tm 申请临时邮箱地址并轮询打印收到的 6 位验证码，可配合 `email_code` 模式使用。
- **账号池轮换**：内嵌网关 `gateway-engine/`（muse2api 1.6.9，`start.bat` 默认在 `127.0.0.1:18610` 启动）自带多账号池，生成请求经 `gateway-engine/app.py` 的 `AccountPoolManager` 按 `gateway-engine/store.py` 的 `pick_account` 轮转；单账号遇到异常或「账号额度不足」时自动切换到备用账号重试一次。渠道侧用能力字段 `capabilities.account_rotation: true` 声明该渠道接入的是多账号网关：渠道调度层据此把网关返回的 `quota_exhausted` 视为全池耗尽才停派告警，未开启该能力的单账号渠道仍在额度耗尽时停派 + 告警 + 任务进 `waiting_quota` 留队列。该字段随渠道登记写入（`POST /api/ext/channels/register` 的 `capabilities`，或 `python3 channels/channel_scheduler.py add <id> --base-url ... --capabilities '{"account_rotation": true}'`）；`/channels` 登记表单目前不会自动带上该字段，已登记渠道可用同一接口按 `id` 重新提交完整 `capabilities` 覆盖。`gateway/channels.example.json` 目前只含 A/B 两个单账号示例渠道，未预置 `account_rotation` 字段，接入多账号网关时按上述方式在 `capabilities` 中添加。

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
接口层            muse2api 多账号网关（本仓库内嵌 gateway-engine/）或任意 OpenAI 兼容端点（可替换 Provider）
```

关键原则：接口层可替换；所有生成任务带幂等键与溯源（提示词、参考资产、模型、参数、任务 ID），超时只查原任务、绝不自动重提重复扣额度；不支持的能力显式降级声明（`x_warnings`），不静默出错。

## 模块清单

| 目录 / 文件 | 内容 | 自动化测试 |
|---|---|---|
| `canvas-studio/` | 统一前端（WorkBuddy 风格三栏单页工作台 + 11 项高级工具）与 Node/Express 服务端（智能 5 模式导入与安全 ZIP 续接、SQLite+CAS、FFmpeg 合片、Provider 适配、Python 桥接） | 13/13 |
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
- `http://127.0.0.1:17371/` — WorkBuddy 风格三栏单页创作工作台（左栏对话与 5 模式智能导入、中栏 5 阶段流水线/无限画布切换、右栏 4 标签资产抽屉；右上角「高级工具」一键直达全部 11 项专业路由）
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

1. **跑 muse2api**：使用本仓库内嵌的多账号网关 `gateway-engine/`（`start.bat` 会在 `127.0.0.1:18610` 启动，也可自行克隆其它 muse2api 分支），在已登录 muse.ai 的浏览器里按其说明导入**你自己的账号**（可用账号池页签的「批量导入账号」或「邮箱验证码批量登录」导入多个）。
2. **起适配层**：`p1/adapter.py`，用环境变量指向 muse2api：`UPSTREAM_BASE_URL`、`UPSTREAM_API_KEY`、`UPSTREAM_ADMIN_KEY`（可选）。代码中出现的 `test-key` 只是本地 mock 占位，真实使用请通过环境变量设置你自己的 Key。
3. **注册渠道**：在 `/channels` 页面或 `channels/` 命令行登记该渠道，Key 只存环境变量名（`api_key_env`），不落库明文。
4. **先单镜验收**：跑一条提示词确认出片质量/耗时/额度，再放整集队列。超时不要重复提交，记任务 ID 查原任务。

详细步骤见 `RUN-LOCAL.md` 与 `P1-LOGIN.md`。

## 声音一致性

视频模型逐镜头独立生成，角色声音有漂移风险。`features/` 提供声音锁定档案（与定妆同构）与克隆接口：主角建议本地克隆、配角固定音色库、云克隆作备选；克隆必须填写授权声明（本人/已获授权/虚构音色），未声明拒绝注册。

## 许可证

MIT，见根目录 `LICENSE`；`canvas-studio/` 内保留上游 `basketikun/infinite-canvas` 的 MIT 许可证（`canvas-studio/LICENSE`）。上游接口项目（`muse2api` 各分支）不在本仓库内，使用时请遵守各自许可证与目标平台的服务条款。
