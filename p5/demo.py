#!/usr/bin/env python3
"""P5 调度台演示：真起服务，用 HTTP 跑通关键 API，并生成界面示意图。

本机无无头浏览器/wkhtmltoimage，截图用 PIL 按真实 API 返回数据绘制，
图上明确标注「界面示意图（PIL 绘制，非浏览器截图）」，不冒充真截图。
字体 Noto Sans CJK TTC 必须 index=2（简体 SC），index=0 是日文变体。
"""
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote

HERE = Path(__file__).resolve().parent
PORT = 18767
BASE = f"http://127.0.0.1:{PORT}"
RESULTS = HERE / "results"
FONT = "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"


def req(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + quote(path, safe="/?&=:%"), data=data,
                               method=method,
                               headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            raw = resp.read().decode()
            return resp.status, (json.loads(raw) if raw.startswith("{")
                                 else raw)
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode())


def draw_mockup(ov, view, channels, todos, prompts, out_path):
    """按真实 API 数据绘制调度台示意图（非浏览器截图）。"""
    from PIL import Image, ImageDraw, ImageFont

    def font(size):
        return ImageFont.truetype(FONT, size, index=2)  # SC 简体

    W, H = 1440, 1020
    img = Image.new("RGB", (W, H), (15, 20, 32))
    d = ImageDraw.Draw(img)
    card, line = (24, 32, 52), (42, 53, 80)
    text, muted, accent = (232, 236, 244), (147, 160, 186), (232, 179, 75)
    ok, bad, warn = (76, 195, 138), (229, 83, 75), (232, 179, 75)
    st_color = {"approved": ok, "completed": ok, "available": ok,
                "pending": warn, "ready": warn, "blocked": bad,
                "rejected": bad, "failed": bad}

    d.text((36, 26), "muse-canvas 调度台", font=font(34), fill=text)
    d.rounded_rectangle([420, 30, 540, 64], 6, fill=warn)
    d.text((436, 36), "MOCK 演示", font=font(20), fill=(26, 20, 5))
    d.text((560, 38), "统一调度入口 · 真实账号未授权，生成走 mock 渠道",
           font=font(19), fill=muted)
    d.rounded_rectangle([36, 84, W - 36, 128], 8, fill=(60, 44, 10),
                        outline=accent)
    d.text((52, 94), "界面示意图（PIL 按真实 API 数据绘制，非浏览器截图）"
           "——本机无无头浏览器，真界面请启动服务后浏览器打开",
           font=font(20), fill=accent)

    def panel(x, y, w, h, title):
        d.rounded_rectangle([x, y, x + w, y + h], 10, fill=card,
                            outline=line)
        d.text((x + 18, y + 12), title, font=font(22), fill=accent)
        return y + 52

    p = ov["projects"][0]
    pr = p["progress"]
    y = panel(36, 148, W - 72, 118, "项目 / 集进度")
    d.text((54, y), f"{p['title']}　第{pr['episodes'][0]}集　"
           f"镜头 {pr['completed']}/{pr['total_shots']}　"
           + "　".join(f"{k} {v}" for k, v in pr["by_status"].items()),
           font=font(21), fill=text)
    pct = pr["completed"] / max(pr["total_shots"], 1)
    d.rounded_rectangle([54, y + 38, W - 90, y + 54], 6, fill=(16, 24, 40))
    d.rounded_rectangle([54, y + 38, 54 + (W - 144) * pct, y + 54], 6,
                        fill=ok)

    y = panel(36, 286, W - 72, 150, "四道确认门（可点批准 / 驳回，驳回必填意见）")
    gw = (W - 72 - 36 - 30) / 4
    for i, g in enumerate(view["gates"]):
        x = 54 + i * (gw + 10)
        d.rounded_rectangle([x, y, x + gw, y + 82], 8,
                            outline=line)
        d.text((x + 14, y + 10), g["label"], font=font(21), fill=text)
        d.text((x + 14, y + 42), g["status"], font=font(19),
               fill=st_color.get(g["status"], muted))

    y = panel(36, 456, 880, 300, "镜头队列（状态 / 绑定提示词 / 渠道派单 / blocked 原因）")
    for s in view["shots"][:6]:
        d.text((54, y), f"#{s['id']} {s['description'][:26]}",
               font=font(18), fill=text)
        d.text((560, y), s["status"], font=font(18),
               fill=st_color.get(s["status"], muted))
        d.text((700, y), f"渠道 {s['channel_id'] or '未派单'}",
               font=font(18), fill=muted)
        y += 30
        if s["blocked_reason"]:
            d.text((74, y), s["blocked_reason"][:52], font=font(15),
                   fill=bad)
            y += 24

    y = panel(936, 456, W - 936 - 36, 300, "渠道状态 / 待确认")
    for c in channels["channels"]:
        u = channels["usage"]["channels"].get(c["id"], {})
        d.text((954, y), f"{c['id']} · {c['name']}", font=font(19),
               fill=text)
        y += 30
        d.text((954, y), f"{c['effective_status']} · 并发 "
               f"{c['in_flight']}/{c['concurrency']} · 提交 "
               f"{u.get('submitted', 0)} 完成 {u.get('completed', 0)}",
               font=font(17), fill=muted)
        y += 40
    d.text((954, y), f"待确认 {todos['pending']} 条 · 逾期 "
           f"{todos['overdue']} 条", font=font(19),
           fill=bad if todos["overdue"] else text)

    y = panel(36, 776, W - 72, 208, "提示词库检索（真实库只读）/ 合片")
    st = ov["prompt_stats"]
    d.text((54, y), f"共 {st['total']} 条 · 纯提示词 "
           f"{st['by_ref_requirement'].get('none', 0)} · 必须参考图 "
           f"{st['by_ref_requirement'].get('required', 0)} · 可选 "
           f"{st['by_ref_requirement'].get('optional', 0)} · "
           f"tested {st['tested']}", font=font(19), fill=text)
    y += 36
    for pmt in prompts["prompts"][:3]:
        d.text((54, y), f"{pmt['title'][:44]}　[{pmt['ref_label']}]",
               font=font(17), fill=muted)
        y += 28
    d.text((54, y + 6), "合片：选集触发 FFmpeg 真渲染，成片入资产库"
           "（素材为 mock 占位）", font=font(18), fill=text)
    img.save(out_path)
    return out_path


def main():
    RESULTS.mkdir(parents=True, exist_ok=True)
    proc = subprocess.Popen(
        [sys.executable, str(HERE / "server.py"), "--port", str(PORT)],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    log = []
    try:
        for _ in range(60):
            try:
                s, _ = req("GET", "/api/healthz")
                if s == 200:
                    break
            except Exception:
                time.sleep(0.25)
        log.append(f"服务启动 {BASE}（一条命令：python3 p5/server.py）")

        s, ov = req("GET", "/api/overview")
        pid = ov["projects"][0]["id"]
        log.append(f"GET /api/overview -> 项目「{ov['projects'][0]['title']}」"
                   f" 提示词 {ov['prompt_stats']['total']} 条"
                   f" 待办 {ov['todos_pending']}（逾期 {ov['todos_overdue']}）")

        s, e = req("POST", "/api/gates",
                   {"project_id": pid, "episode": 1, "gate": "storyboard",
                    "action": "reject", "note": ""})
        log.append(f"驳回不填意见 -> {s} {e['error']['message']}")
        for gate in ("storyboard", "release"):
            s, d = req("POST", "/api/gates",
                       {"project_id": pid, "episode": 1, "gate": gate,
                        "action": "approve", "note": "调度台演示批准"})
            log.append(f"批准 {gate} -> {s} "
                       f"{d.get('gate', {}).get('status', d)}")

        s, run = req("POST", "/api/run", {"project_id": pid, "episode": 1})
        log.append(f"POST /api/run -> completed {run['completed']}"
                   f" blocked {[b['shot_id'] for b in run['blocked']]}"
                   f" skipped {run['skipped_completed']}")

        s, ch = req("GET", "/api/channels?probe=1")
        for c in ch["channels"]:
            u = ch["usage"]["channels"].get(c["id"], {})
            log.append(f"渠道 {c['id']} {c['name']} {c['effective_status']}"
                       f" 并发 {c['in_flight']}/{c['concurrency']}"
                       f" 记账 {u}")

        s, prompts = req("GET", "/api/prompts?keyword=真人&ref=none&limit=5")
        log.append(f"提示词检索 真人+纯提示词 -> 命中 {prompts['count']} 条，"
                   f"首条「{prompts['prompts'][0]['title']}」")

        s, todos = req("GET", "/api/todos")
        log.append(f"待确认 {todos['pending']} 条，逾期 {todos['overdue']} 条")

        s, comp = req("POST", "/api/compose",
                      {"project_id": pid, "episode": 1, "preset": "preview",
                       "allow_partial": True})
        log.append(f"POST /api/compose -> asset {comp['asset_id']}"
                   f" clips {comp['clips']} 时长 "
                   f"{comp['probe']['duration']}s 输出 {comp['output']}")

        s, view = req("GET", f"/api/projects/{pid}")
        s, ov = req("GET", "/api/overview")
        shot = draw_mockup(ov, view, ch, todos, prompts,
                           RESULTS / "console-mockup.png")
        log.append(f"界面示意图（PIL 绘制，非浏览器截图）: {shot}")
        log.append("DEMO OK")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
        log.append("服务已停止（验证完即停，省内存）")
    out = "\n".join(log)
    print(out)
    (RESULTS / "demo.txt").write_text(out + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
