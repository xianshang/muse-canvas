# P0 报告：基线跑通 + Provider 契约层

日期：2026-12-24（Asia/Shanghai）
范围：只做 P0。未登录任何 Muse 账号，未索要 Cookie，未做账号池/额度规避功能。
未修改研究仓库业务代码（basketikun 仓库 git status 干净，仅新增 node_modules 421M）。

## 结论速览

- 画布基线：**跑通**。basketikun/infinite-canvas v1.1.0（commit 1eff1c6），
  过滤安装 web 工作区依赖后 Vite dev server 正常启动并返回页面。
- Provider 契约：**已定版并实测**。契约文档 + 零依赖 mock + 契约测试 21/21 通过。
- 画布渠道指向 muse2api：**已用画布自己的代码对 mock 实测**，模型拉取成功。
- 三个 muse2api 分支兼容矩阵：已按 README/代码只读核对（未实测真实账号链路）。
- 真实 muse2api 单账号连通：**未实测**（需要 Alejandro 本人登录授权，属 P1 前置）。

## 1. 画布基线验证

环境：Node v24.22.1、无 pnpm（corepack 不在 PATH）、内存 7.8GiB 且可用一度低于 200MiB。

实际命令与结果：

```
npx -y pnpm@12.6.0 --version        -> 12.6.0
NODE_OPTIONS=--max-old-space-size=768 CI=true \
  npx -y pnpm@12.6.0 install --filter @infinite-canvas/web... \
  --frozen-lockfile --ignore-scripts --network-concurrency=4
  -> Progress: resolved 811, downloaded 746, added 811, done
  -> Done in 3m 4.5s using pnpm v12.6.0, exit=0, node_modules 421M

pnpm --filter @infinite-canvas/web dev --port 3100 --host 127.0.0.1
  -> VITE v7.3.7 ready in 631 ms, Local: http://127.0.0.1:3100/
curl http://127.0.0.1:3100/          -> HTTP 200, 1225B, <title>无限画布</title>
curl /src/main.tsx                   -> HTTP 200, 2271B（模块正常转译）
curl /logo.svg                       -> HTTP 200
```

说明与边界：

- 只装了 `@infinite-canvas/web...` 过滤集（811 包），未装 docs/desktop/cli/plugins 全量。
- `--ignore-scripts` 跳过了 esbuild/sharp 构建脚本；Vite 仍可运行（esbuild 走平台可选包）。
  后续若某插件需要 sharp 原生构建，需单独补跑。
- 未做生产构建（vite build）与浏览器内交互验收；dev server 返回与模块转译已验证。
- dev server 运行期间可用内存一度降至约 103MiB，验证后已停掉。
  本机内存是后续开发的硬约束：画布 dev + muse2api 浏览器驱动同机运行大概率吃紧，
  优先纯协议驱动或分机部署。

## 2. Provider 契约层（p0/）

- `p0/CONTRACT.md`：统一契约。能力探测、chat、images generations/edits、
  videos 创建/轮询/取内容/取消、multipart、first_frame/last_frame、image[]、
  n、seconds/size、幂等键、错误分类（auth_expired / quota_exhausted /
  protocol_error / content_rejected / validation / idempotency_conflict / not_found）。
- `p0/mock_muse2api.py`：Python 标准库零依赖 mock，实现上述全部契约面，
  含幂等冲突 409、seconds 收紧 4–30、状态机 queued→in_progress→completed、
  DELETE 取消、X-Mock-Error 错误分类模拟。
- `p0/contract_test.py`：契约测试，可打 mock 也可打真实 Provider
  （`--base-url/--api-key`）。

实测结果（存档 `p0/results/contract-test-output.txt`）：

```
PASS models_list / models_capabilities / auth_rejected
PASS chat_completions / chat_stream_sse
PASS images_generations_n2
PASS images_edits_multipart_image_array (refs=2)
PASS images_edits_json_reference_images
PASS videos_create_json_first_last_frame (seconds 99->30)
PASS videos_idempotency_same_task / videos_idempotency_conflict_409
PASS videos_poll_completed / videos_content_bytes
PASS videos_create_multipart_frames (first_frame/last_frame/image[])
PASS videos_cancel_delete / videos_not_found_404
PASS error_category_auth/quota/protocol/content
SUMMARY 21/21 passed, exit=0
```

## 3. 画布渠道如何指向 muse2api（已实测）

代码依据（basketikun 仓库）：

- 渠道结构：`packages/shared/src/channels.ts` — ModelChannel { id, name, baseUrl, groups[] }，
  分组内含 apiKey 与 models[]（name + capability + scriptId）。
- 地址拼接：`packages/model-runtime/src/script.ts` 的 `buildModelApiUrl` —
  baseUrl 带不带 `/v1` 都行，缺了自动补。
- 模型拉取：`packages/model-runtime/src/channels.ts` 的 `fetchChannelModels` —
  `GET {base}/v1/models` + `Authorization: Bearer <key>`，取 `data[].id`。
- 调用脚本：`packages/model-runtime/src/call-scripts/openai.ts` —
  生图 `openai-image`（/images/generations、multipart /images/edits，多图用 `image[]`）；
  视频 `openai-video`（multipart /videos，单 `input_reference`）与
  `openai-multimodal-video`（扩展协议：`first_frame`/`last_frame`/`image[]`/`video[]`/`audio[]`
  + seconds/size/mode，轮询 `/{id}`，完成取 `/{id}/content`）；
  文本 `openai-text`（/responses 流式）。

实测（`p0/canvas_channel_probe.mts`，用仓库自带 tsx 直接 import 画布源码，
存档 `p0/results/canvas-channel-probe.txt`）：

```
PASS canvas_channel baseUrl=http://127.0.0.1:18701
  endpoint=http://127.0.0.1:18701/v1/models
  models=["muse-chat","muse-image-2.0","muse-video-2.0"]
PASS canvas_channel baseUrl=http://127.0.0.1:18701/v1  (同上)
PASS canvas_channel_wrong_key error=无法获取模型列表，请检查分组密钥和访问权限。
```

即：画布里新建渠道，服务地址填 muse2api 地址、分组填其 API Key、
拉模型后给每个模型选对应调用方式，即可指向 muse2api。无需改画布代码即可完成 P1 接入验证；
我们的适配层负责把分支差异翻译成契约形状（尤其视频 multipart 扩展字段与状态名）。

注意一个对齐点：画布文本脚本走 `/v1/responses`，czg 与 yonglanws 支持，
Anagnoraxis 兼容模式不支持 Responses（只有 chat completions），
选它做 Provider 时文本需另配 chat 脚本或在适配层转译。

## 4. 三分支兼容矩阵（只读核对，未实测真实链路）

图例：● 支持 ◐ 部分/形状不同 ○ 不支持 ? 未验证

| 契约项 | czg86389-hub | yonglanws | Anagnoraxis（兼容模式） |
| --- | --- | --- | --- |
| GET /v1/models | ● muse-video-2.0 等 | ● 仅 muse-chat/image/video | ● muse-default/image/video |
| chat completions | ● | ● 含 tools、n>1 | ● 文本+图片 data URL |
| chat 流式 SSE | ● | ● | ● |
| Responses API | ● 纯文本 | ● 完整 | ○ |
| images/generations | ● | ● | ● n 只能 1 |
| images/edits multipart | ● 重复 `image` 字段 | ● `image`/`image[]` | ○ 仅 JSON |
| images/edits JSON 参考图 | ● images 数组 | ◐ generations 带 image 字段 | ● reference_images |
| 图片 n>1 | ◐ 字段声明，未见实际多张逻辑 | ● schema n=1..10 | ○ n 只能 1 |
| videos 创建 JSON | ● | ● Sora 形状 | ● 202 异步 |
| videos 创建 multipart | ○ 仅 JSON | ● input_reference 单参考 | ○ 仅 JSON（高级模式另有） |
| first_frame | ◐ 第一素材图片作起始画面，无字段 | ● input_reference→first_frame | ◐ reference_images，无角色区分 |
| last_frame | ○ | ○ | ○ |
| 多参考图 image[] | ◐ JSON images 有序数组 + @ImageN | ◐ 图片编辑支持；视频仅单参考 | ◐ reference_images 最多 4 张 |
| seconds/duration | ● duration/seconds 4–30 收紧 | ● seconds/size | ○ 软提示词，无原生控制 |
| size/画幅 | ● 六画幅+像素近似 | ● size | ○ |
| 轮询 GET /videos/{id} | ● status completed 映射 | ● queued/in_progress/completed/failed | ● 含 unknown 态 |
| GET /videos/{id}/content | ● 支持 Range | ● variant 缩略图等 | ● 鉴权下载 |
| 取消视频 | ○ 无路由（仅 admin 删任务） | ◐ DELETE 删除（非取消语义） | ○ 明示无取消端点 |
| 幂等键 | ◐ 仅 /v1/images/tasks | ○ 代码未见 Idempotency-Key | ● 媒体 POST 必带，冲突 409 |
| 错误分类 | ◐ HTTP+中文 detail，额度 503 | ◐ OpenAI 错误信封 | ◐ 严格校验，未知字段 400 |

依据文件（节选）：

- czg：`app.py` 路由表与 ImageRequest/VideoRequest 定义、README 视频/参考素材章节、
  `tests/test_async_images.py`（幂等与 multipart）。
- yonglanws：`src/muse2api/api/routes/{videos,images,chat,responses,models}.py`、
  `src/muse2api/api/schemas.py`、README 接口表。代码中未检索到 Idempotency-Key。
- Anagnoraxis：`README.md` 兼容模式表与边界、`docs/api.md` 端点表
  （明示无 Responses、无删除/取消、n=1、图片编辑不接受 multipart）。

矩阵要点：

- 没有一个分支全契约覆盖。画布扩展协议（multipart 首尾帧+image[]）三家都不完整：
  czg 强在 JSON 多参考与时长画幅，yonglanws 强在 OpenAI 形状与 multipart，
  Anagnoraxis 强在幂等与单用户安全模型。
- 适配层必须做三件事：① 把画布 multipart 扩展字段翻译成各分支的 JSON/单参考形状，
  last_frame 降级为普通参考图并声明；② 统一状态名与错误分类；
  ③ 在本地创作服务侧实现幂等与取消语义（分支不支持时本地标记取消、停止轮询，
  不假装上游已取消）。
- P1 选型建议：先用 czg 跑视频单镜闭环（时长/画幅/多参考最接近画布需求），
  同时用同一契约测试打 yonglanws 验证可替换性；Anagnoraxis 作为安全定位备选，
  但其 n=1、无 Responses、无 seconds 控制会拖慢 P1。

## 5. 阻塞与风险

- 本机内存紧（可用一度约 100MiB）：画布 dev server + 浏览器驱动版 muse2api 同机风险高。
  对策：纯协议驱动优先，或 muse2api 放服务器、画布本地连。
- 真实链路未实测：三个分支都需本人账号登录授权后才能验证生成质量、额度与协议稳定性。
  P0 只验证了契约形状与画布渠道对接，不代表真实出图/出片可用。
- 画布处于开发阶段，本地存储格式可能变化；项目数据权威放本地创作服务（见 PLAN.md）。
- muse2api 为社区逆向适配，官方改协议可致中断；契约层与 Provider 可替换是主要防线。

## 6. P1 入口（前置条件）

1. Alejandro 本人完成一个 muse2api 分支的单账号登录授权（建议先 czg），
   拿到本地 base_url 与 API Key（不经聊天传递明文，本地配置）。
2. 用 `p0/contract_test.py --base-url <地址>/v1 --api-key <key>` 打真实 Provider，
   记录与矩阵不符项，适配层据此翻译。
3. 画布新建渠道指向该地址，模型选调用方式：生图 Images、视频 Videos 扩展（经适配层）、
   文本 Responses；完成单镜闭环：节点→生图/图生视频→结果回画布→入资产库。
4. 内存方案确认：同机纯协议 / 分机部署二选一，避免浏览器驱动与画布抢内存。
