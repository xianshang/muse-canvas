# 本地运行快速开始（P1 真实单镜验收）

前提：Python 3.10+，能正常登录 muse.ai 的 Chrome/Edge。
全程只在你自己的机器上操作，Cookie/密码不要发给任何人，也不要发到聊天里。

## 1. 装 yonglanws muse2api

```bash
git clone https://github.com/yonglanws/muse2api.git
cd muse-canvas-p1/p1
python3 -m venv .venv
.venv/bin/pip install -e /path/to/yonglanws-muse2api
```

Windows 把 `.venv/bin/` 换成 `.venv\Scripts\`。

## 2. 启动网关（纯协议）并导入账号

按 P1-LOGIN.md 第 1、2 步：启动后浏览器打开 http://127.0.0.1:18611/ ，
在账号池页下载插件，在已登录 muse.ai 的浏览器里一键导入（只导一个账号）。

## 3. 启动适配层

按 P1-LOGIN.md 第 3 步，另开终端运行 adapter.py。

## 4. 单镜验收

```bash
python3 single_shot.py --adapter http://127.0.0.1:18711/v1 --api-key <你设的ADAPTER_API_KEY>
```

成功标志：轮询到 completed、取到真实 mp4、入资产库并查回。
超时不要重复提交，记下任务 ID 稍后查原任务。

## 5. 把结果发回 Roman

只发：是否成功、耗时、视频文件大小、报错原文（去掉任何 Key/Cookie）。
不要发 data-yonglanws 目录、不要截图含 Cookie 的页面。
