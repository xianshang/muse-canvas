"""检查并确保本机 Clash Verge 出口可访问 muse.ai。

背景：Clash Verge 的 GLOBAL 选择器若停在 DIRECT（直连），本机所有境外流量
都会 TLS 握手超时；而网关的邮箱验证码自动登录必须让 Edge 打开 muse.ai。
本脚本只通过 mihomo 运行时控制管道查询/切换选中节点，不改任何配置文件、
不落库任何凭据，可由 start.bat / 管理网关.bat 在启动前调用。

退出码：0 = 出口可用；1 = 出口不可用（会打印原因，启动流程可继续但不保证登录可用）。
"""
from __future__ import annotations

import json
import os
import re
import sys
import urllib.parse
import urllib.request

PROXY_URL = "http://127.0.0.1:7897"
TEST_URL = "https://muse.ai/"
CFG_YAML = os.path.join(
    os.environ.get("APPDATA", os.path.expanduser("~")),
    "io.github.clash-verge-rev.clash-verge-rev", "clash-verge.yaml",
)
PIPE_HINT = "verge-mihomo-sidecar"


def find_pipe() -> str | None:
    """优先读运行配置里的 external-controller-pipe，再回退枚举命名管道。"""
    try:
        with open(CFG_YAML, encoding="utf-8") as f:
            for line in f:
                m = re.match(r"\s*external-controller-pipe:\s*(\S+)", line)
                if m:
                    p = m.group(1).strip().strip("'\"")
                    if p and p.startswith("\\\\"):
                        return p
    except OSError:
        pass
    try:
        for name in os.listdir("\\\\.\\pipe\\"):
            if PIPE_HINT in name.lower():
                return "\\\\.\\pipe\\" + name
    except OSError:
        pass
    return None


def req(pipe: str, path: str, method: str = "GET", body=None, timeout: float = 6.0):
    payload = json.dumps(body).encode() if body is not None else b""
    hdr = (f"{method} {path} HTTP/1.1\r\nHost: localhost\r\n"
           f"Content-Length: {len(payload)}\r\nConnection: close\r\n\r\n").encode()
    with open(pipe, "r+b", buffering=0) as f:
        f.write(hdr + payload)
        data = b""
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            data += chunk
    _, _, raw = data.partition(b"\r\n\r\n")
    status = data.split(b"\r\n", 1)[0].decode(errors="replace")
    try:
        return status, json.loads(raw.decode(errors="replace") or "{}")
    except Exception:
        return status, {}


def probe_muse() -> bool:
    try:
        op = urllib.request.build_opener(urllib.request.ProxyHandler(
            {"http": PROXY_URL, "https": PROXY_URL}))
        with op.open(TEST_URL, timeout=10) as r:
            r.read(512)
            return r.status == 200
    except Exception:
        return False


def main() -> int:
    pipe = find_pipe()
    if not pipe:
        print("[出口检查] 未找到 Clash 控制管道（Clash Verge 可能未运行）", flush=True)
        return 1 if not probe_muse() else 0

    try:
        status, d = req(pipe, "/proxies/GLOBAL")
        now = d.get("now") or ""
        print(f"[出口检查] GLOBAL 当前节点: {now}", flush=True)
    except Exception as exc:
        print(f"[出口检查] 控制管道读取失败: {type(exc).__name__}", flush=True)
        return 1 if not probe_muse() else 0

    if probe_muse():
        print("[出口检查] muse.ai 可访问，无需调整", flush=True)
        return 0

    # 出口不通：在候选节点里挑一个延迟可用的切过去
    candidates = [n for n in d.get("all", [])
                  if n not in ("DIRECT", "REJECT")
                  and not any(k in n for k in ("剩余流量", "套餐到期", "官网", "域名发布页"))]
    best, best_delay = None, None
    for name in candidates[:24]:
        try:
            st, r = req(pipe, "/proxies/%s/delay?url=%s&timeout=3000" % (
                urllib.parse.quote(name),
                urllib.parse.quote("http://www.gstatic.com/generate_204", safe="")),
                timeout=5.0)
            delay = r.get("delay")
            if isinstance(delay, int) and (best_delay is None or delay < best_delay):
                best, best_delay = name, delay
        except Exception:
            continue
    if not best:
        print("[出口检查] 未找到可用代理节点，请检查 Clash Verge 订阅与节点", flush=True)
        return 1

    try:
        st, _ = req(pipe, "/proxies/GLOBAL", "PUT", {"name": best})
        print(f"[出口检查] 已切换 GLOBAL -> {best} (延迟 {best_delay}ms), {st}", flush=True)
    except Exception as exc:
        print(f"[出口检查] 切换节点失败: {type(exc).__name__}", flush=True)
        return 1

    ok = probe_muse()
    print(f"[出口检查] 切换后 muse.ai: {'可访问' if ok else '仍不可访问'}", flush=True)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
