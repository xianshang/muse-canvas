# muse2api Provider 统一契约（P0）

画布与本地创作服务只认本契约，不认任何 muse2api 分支的私有字段。
分支差异在 Provider 适配层翻译；不支持的能力必须显式降级或报错，
不允许假装参数生效。

## 通用约定

- Base URL 形如 `http://127.0.0.1:<port>/v1`（画布渠道填根地址或带 /v1 均可，
  画布 `buildModelApiUrl` 会自动补 /v1）。
- 鉴权：`Authorization: Bearer <api_key>`。无 key / 错 key 返回 401。
- 错误信封（OpenAI 形状 + 扩展分类）：
  ```json
  {"error": {"message": "...", "type": "...", "code": "...", "param": null},
   "x_error_category": "auth_expired|quota_exhausted|protocol_error|content_rejected|validation|idempotency_conflict|not_found"}
  ```
- 幂等：媒体创建 POST 应带 `Idempotency-Key`。同 key + 同请求指纹返回原任务；
  同 key + 不同请求返回 409 `idempotency_conflict`。
  超时/断线后只查询原任务，不自动重复提交。
- 能力探测：`GET /v1/models` 返回模型列表；扩展字段 `x_capabilities`
  声明该 Provider 真实支持项，界面按此启用/禁用控件。

## 模型命名

| 用途 | 契约模型名 | 说明 |
| --- | --- | --- |
| 文本/Agent | `muse-chat` | 分支别名（muse-spark / muse-default 等）由适配层映射 |
| 生图 | `muse-image-2.0` | 兼容别名 muse-image / muse-image-2 |
| 生视频 | `muse-video-2.0` | 兼容别名 muse-video / muse-video-2 |

## 接口

### GET /v1/models
返回 `{object:"list", data:[{id, object:"model", owned_by, x_capabilities:{...}}]}`。

### POST /v1/chat/completions
JSON：`model, messages[], stream?, n?`。非流式返回标准 choices；
流式返回 SSE `data: {...}` 以 `data: [DONE]` 结尾。

### POST /v1/images/generations
JSON：`model, prompt, n?（默认1）, size?, response_format?（url|b64_json）,
reference_images?（data URL 数组，扩展）`。
返回 `{created, data:[{url|b64_json, revised_prompt?}]}`，data 长度等于 n。

### POST /v1/images/edits
两种形状都必须接受：
- multipart/form-data：`model, prompt, n?, size?` + 文件字段 `image`（单张）
  或 `image[]`（多张，重复提交）。
- JSON：`model, prompt, reference_images[]（data URL）, n?, size?`。
返回同 generations。

### POST /v1/videos
两种形状都必须接受：
- JSON：`model, prompt, seconds?|duration?, size?（像素或画幅）, ratio?,
  first_frame?, last_frame?, images?/image_urls?, input_reference?,
  video_mode?（edit|extend）`。参考图为 data URL 或公网 URL；
  私网/loopback URL 默认拒绝（防 SSRF），本地素材走 data URL 或 multipart。
- multipart/form-data：文本字段同上 + 文件字段
  `first_frame`、`last_frame`、`image[]`、`images`、`input_reference`、
  `video[]`、`audio[]`（与画布 Videos 扩展协议脚本对齐）。
返回任务对象：`{id, object:"video", model, status:"queued", progress, created_at, seconds, size}`。

### GET /v1/videos/{id}
状态机：`queued -> in_progress -> completed | failed | cancelled`。
completed 时可带 `video_url`；无 URL 时客户端取 `/content`。

### GET /v1/videos/{id}/content
返回视频二进制（`video/mp4`）。未完成返回 409。

### 取消
`DELETE /v1/videos/{id}` 或 `POST /v1/videos/{id}/cancel`：
未完成任务置 `cancelled` 并返回任务对象；已完成返回 409。

## 参数语义与降级

- `seconds/duration`：4–30 秒，超出收紧到边界并在响应中回显实际值。
- `size`：像素（1280x720）或画幅（9:16 等六种）；只支持画幅的分支按最接近比例处理，
  响应回显实际 size/ratio。
- `n`：图片一次多张；视频不接受 n（传了返回 400 或明确忽略并回显，禁止静默多扣额度）。
- `first_frame/last_frame`：首尾帧角色必须与普通参考图区分；
  分支只支持首帧时，last_frame 降级为普通参考图并在 `x_warnings` 中声明。
- 参考图顺序即编号顺序（@Image1、@Image2…），适配层负责把编号写进提示词对照表。

## 错误分类

| 分类 | 典型状态 | 客户端动作 |
| --- | --- | --- |
| auth_expired | 401/403 | 提示重新登录/授权，不重试 |
| quota_exhausted | 429/503 | 提示额度与恢复时间，不自动换号 |
| protocol_error | 502/503 | 提示协议/上游异常，可稍后查原任务 |
| content_rejected | 400/422 | 展示拒绝原因，改提示词 |
| validation | 400 | 修请求参数 |
| idempotency_conflict | 409 | 查原任务，不新建 |
| not_found | 404 | 任务不存在/已清理 |
