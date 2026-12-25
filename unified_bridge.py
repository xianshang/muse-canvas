#!/usr/bin/env python3
"""Unified Python API bridge for Infinite Canvas Studio + xianshang/muse-canvas.

Extends p5/server.py (without modifying p5/server.py) on 127.0.0.1:18765,
preserving 100% of original P5 console endpoints while adding REST endpoints
for channels/, features/, and mcp/ (14 tools) sharing the exact same SQLite
databases and in-process MockChannels.
"""
import argparse
import hashlib
import io
import json
import math
import os
import struct
import sys
import time
import wave
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent
for _p in ("p1", "p2", "p3", "p4", "channels", "features"):
    p_str = str(ROOT / _p)
    if p_str not in sys.path:
        sys.path.insert(0, p_str)

from channel_scheduler import STATUSES as CHANNEL_STATUSES  # noqa: E402
from account_pool import (  # noqa: E402
    AccountImportError,
    fetch_account_pool,
    import_accounts,
)
from proxy_pool import ProxyPool, ProxyPoolError  # noqa: E402
from features import COVER_SIZES, Features  # noqa: E402
import importlib.util  # noqa: E402

# Load p5/server.py and mcp/server.py explicitly to avoid module name clash
_p5_spec = importlib.util.spec_from_file_location("muse_p5_server", ROOT / "p5" / "server.py")
p5_server = importlib.util.module_from_spec(_p5_spec)
_p5_spec.loader.exec_module(p5_server)

_mcp_spec = importlib.util.spec_from_file_location("muse_mcp_server", ROOT / "mcp" / "server.py")
_mcp_mod = importlib.util.module_from_spec(_mcp_spec)
_mcp_spec.loader.exec_module(_mcp_mod)
McpServer = _mcp_mod.McpServer
SchedulerTools = _mcp_mod.SchedulerTools
MCP_TOOLS = _mcp_mod.TOOLS
MCP_SERVER_NAME = _mcp_mod.SERVER_NAME
MCP_SERVER_VERSION = _mcp_mod.SERVER_VERSION
MCP_PROTOCOLS = list(_mcp_mod.SUPPORTED_PROTOCOLS)

ApiError = p5_server.ApiError


def _make_demo_wav_bytes(freq=330, duration_s=1.2) -> bytes:
    rate = 16000
    n_samples = int(rate * duration_s)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        frames = b"".join(
            struct.pack("<h", int(7000 * math.sin(2 * math.pi * freq * i / rate)))
            for i in range(n_samples)
        )
        w.writeframes(frames)
    return buf.getvalue()


def _make_placeholder_scene_png(title: str) -> bytes:
    from PIL import Image, ImageDraw
    img = Image.new("RGB", (720, 480), (18, 28, 52))
    draw = ImageDraw.Draw(img, "RGBA")
    for y in range(480):
        t = y / 480
        draw.line([(0, y), (720, y)], fill=(int(18 + 38 * t), int(28 + 24 * t), int(52 + 18 * (1 - t))))
    draw.rectangle([28, 28, 692, 452], outline=(232, 179, 75, 180), width=3)
    draw.text((48, 210), f"SCENE REF PLACEHOLDER: {title[:32]}", fill=(255, 224, 150, 255))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


class UnifiedConsole(p5_server.Console):
    """Extends P5 Console with Features seed data and live MCP SchedulerTools."""

    def __init__(self, data_dir=None, seed=True):
        target_dir = Path(data_dir or (ROOT / "p5" / "data"))
        target_dir.mkdir(parents=True, exist_ok=True)
        prompt_copy = target_dir / "prompt_library.db"
        if not prompt_copy.exists() and not p5_server.REAL_PROMPT_DB.exists():
            self._init_sample_prompt_db(prompt_copy)
        super().__init__(data_dir=data_dir, seed=seed)
        if seed:
            self._seed_features_demo()
        # Wire live MCP SchedulerTools directly onto the same databases and scheduler
        self.mcp_tools = SchedulerTools(
            prompt_db=str(self.prompt_copy),
            orch_db=str(self.orch_db),
            asset_root=str(self.asset_root),
            channels_db=str(self.channels_db),
            compose_dir=str(self.compose_dir),
            features_db=str(self.features_db),
        )
        # Share live objects so MCP calls reflect live MockChannels & Console state
        self.mcp_tools.orch = self.orch
        self.mcp_tools.library = self.orch.library
        self.mcp_tools.scheduler = self.scheduler
        self.mcp_tools.client = self.client
        self.mcp_tools.features = self.features
        self.mcp_server = McpServer(self.mcp_tools)
        self._dispatch_seq = 0
        # Proxy line pool (SQLite table proxy_pool in channels.db + local vault)
        self.proxy_pool = ProxyPool(self.channels_db, self.data_dir)

    def _ro(self):
        if p5_server.REAL_PROMPT_DB.exists():
            return super()._ro()
        import sqlite3
        db = sqlite3.connect(f"file:{self.prompt_copy}?mode=ro", uri=True)
        db.row_factory = sqlite3.Row
        return db

    @staticmethod
    def _init_sample_prompt_db(db_path: Path):
        """Create a minimal synthetic sample prompt DB when p2/data/prompt_library.db is absent (fresh public clone)."""
        from prompt_library import PromptLibrary, normalize_entry
        lib = PromptLibrary(str(db_path))
        samples = [
            ("S01", "真人短视频·街角随手拍示例10秒", "真人短视频", "真人 随手拍 夜景", "none", "冬夜街角手机随手拍真人短镜示例（占位示例，请导入你自己的提示词快照）", "10秒"),
            ("S02", "真人短视频·餐馆对白示例8秒", "真人短视频", "真人 对白 近景", "none", "暖光小店双人近景对白短镜示例（占位示例，请导入你自己的提示词快照）", "8秒"),
            ("S03", "真人短视频·日常镜头示例8秒", "真人短视频", "真人 日常 手持", "none", "室内暖光日常动作手持跟拍示例（占位示例，请导入你自己的提示词快照）", "8秒"),
            ("S04", "真人短视频·转场反应示例10秒", "真人短视频", "真人 情绪 转场", "none", "自然情绪反应三镜头示例（占位示例，请导入你自己的提示词快照）", "10秒"),
            ("S05", "深夜便利店独白参考图示例12秒", "剧情短片", "便利店 独白 夜景", "required", "深夜便利店货架旁角色独白示例，需绑定定妆或参考资产（占位示例）", "12秒"),
            ("S06", "纪实写实·摩天轮夜景示例10秒", "纪实写实", "摩天轮 夜景 可选参考", "optional", "摩天轮灯光背景人物近景示例，支持可选参考图（占位示例）", "10秒"),
        ]
        records = [
            normalize_entry(
                {
                    "external_id": ext_id,
                    "title": title,
                    "category": cat,
                    "tags": tags,
                    "aspect": "9:16",
                    "duration": dur_t,
                    "language": "zh",
                    "ref_requirement": ref_req,
                    "prompt": body,
                    "source": "public-repo-sample",
                    "note": "公开仓库占位示例，请按 README 导入你自己的提示词快照。",
                },
                "builtin_template",
            )
            for ext_id, title, cat, tags, ref_req, body, dur_t in samples
        ]
        lib.import_records(records)
        lib.db.close()

    def _seed_features_demo(self):
        # 1. Seed a demo Scene Card if none exists
        if not self.features.list_scene_cards():
            self.features.create_scene_card(
                "便利店门口夜景",
                location="冬夜24小时便利店门口",
                time_of_day="平安夜深夜",
                lighting="暖黄门头招牌光+室内冷白透光",
                mood="清冷带暖、都市微电影质感",
                description="玻璃门贴着冬日促销贴纸，地面有淡淡霓虹反光。",
            )
            scene_png = _make_placeholder_scene_png("便利店门口夜景")
            asset = self.features.assets.add_bytes(
                scene_png,
                kind="image",
                filename="scene-convenience-store-night-v1.png",
                mime="image/png",
                source="unified-demo-placeholder",
            )
            self.features.lock_scene("便利店门口夜景", asset["id"], note="初始化演示场景锁定 v1")
            shots = self.orch.shots(1, 1)
            if shots:
                self.features.bind_scene_to_shot(shots[0]["id"], "便利店门口夜景", include_scene=True)

        # 2. Seed a demo Voice Profile + mock enrolled voice clone if none exists
        if not self.features.list_voice_profiles():
            wav_path = self.data_dir / "demo-xiaoman-ref.wav"
            if not wav_path.exists():
                wav_path.write_bytes(_make_demo_wav_bytes(330, 1.2))
            imported = self.features.import_media(
                wav_path,
                tags="小满 参考人声 demo",
                source="unified-demo-placeholder",
                license="personal_only",
                project_id=1,
            )
            self.features.enroll_voice_clone(
                "小满",
                imported["asset_id"],
                "平安夜这么冷，你总算来了。",
                authorization="fictional",
                provider_type="mock",
                age="20岁出头女生",
                pitch="中高音清亮",
                pace="偏慢温柔",
                accent="标准普通话",
                emotion_baseline="克制温柔、略带期盼",
                description="短剧女主基准音色（虚构音色 mock 演示）",
            )

        # 3. Seed one rendered PIL cover for Project 1 Ep 1 if none exists
        if not self.features.list_covers(project_id=1, episode=1):
            self.features.make_cover(
                project_id=1,
                episode=1,
                title="便利店门口的平安果",
                subtitle="平安夜 · 第一集",
                size_name="vertical_9_16",
                generated_prompt="冬夜便利店暖黄灯光与雪夜街头（mock 渐变光斑底图）",
            )

    # ---------------- Channels extended ----------------
    def channels_detail(self, probe=False):
        base = self.channels_view(probe=probe)
        affinity = [
            dict(r)
            for r in self.scheduler.db.execute(
                "SELECT episode_key, channel_id, updated FROM affinity ORDER BY updated DESC LIMIT 30"
            ).fetchall()
        ]
        ledger = [
            dict(r)
            for r in self.scheduler.db.execute(
                "SELECT id, ts, day, channel_id, episode_key, shot_ref, task_id, "
                "idempotency_key, action, result, error_category, reason, duration_s "
                "FROM ledger ORDER BY id DESC LIMIT 50"
            ).fetchall()
        ]
        return {
            **base,
            "affinity": affinity,
            "ledger": ledger,
            "alerts": list(self.client.alerts[-20:]),
            "policy": {
                "account_pool_rotation": "由启用 account_rotation 的 muse2api 网关（如渠道 G）在账号池内执行多账号轮询与额度故障转移；单账号实例仍停派留队列",
                "quota_behavior": "网关内轮询渠道遇单号额度耗尽自动切健康账号；全池耗尽才停派 + 告警 + 任务进 waiting_quota 留队列",
                "failover_categories": ["auth_expired", "protocol_error"],
                "failover_idempotency": "保持相同 Idempotency-Key 改派至其他合格渠道",
            },
        }

    def channels_dispatch_test(self, body):
        self._dispatch_seq += 1
        multi_ref = bool(body.get("multi_reference"))
        last_frame = bool(body.get("last_frame"))
        n = max(1, min(int(body.get("n") or 1), 8))
        seconds = int(body.get("seconds") or 8)
        model = (body.get("model") or "muse-video-2.0").strip()
        episode_key = (body.get("episode_key") or "1:ep1").strip()
        shot_ref = (body.get("shot_ref") or f"sim-{self._dispatch_seq}").strip()
        simulate_fault = (body.get("simulate_fault") or "").strip()
        target_channel = (body.get("fault_channel") or "").strip()

        refs = ["asset_ref_1", "asset_ref_2"] if multi_ref else (["asset_ref_1"] if body.get("single_reference") else [])
        # Parse project_id & episode for x_orchestrator so requirements_from_params picks up episode_key
        pid, ep = 1, 1
        if ":ep" in episode_key:
            left, right = episode_key.split(":ep", 1)
            try:
                pid = int(left)
                ep = int(right)
            except ValueError:
                pass
        params = {
            "model": model,
            "prompt": f"[渠道调度验证] {shot_ref}",
            "seconds": seconds,
            "n": n,
            "x_orchestrator": {"project_id": pid, "episode": ep, "shot_id": shot_ref},
        }
        if refs:
            params["reference_images"] = refs
        if last_frame:
            params["last_frame"] = "asset_last_frame"

        idem_key = f"sim-{int(time.time() * 1000)}-{self._dispatch_seq}"

        # Optional fault injection on in-process MockChannels
        mock_map = {"A": self.mock_a, "B": self.mock_b}
        injected = None
        if simulate_fault in ("auth_expired", "protocol_error", "quota_exhausted"):
            # Pick target channel: explicit or the one likely chosen first (B if multi_ref/last_frame else A)
            chosen_target = target_channel if target_channel in mock_map else ("B" if (multi_ref or last_frame) else "A")
            mock_map[chosen_target].fail_submit_category = simulate_fault
            injected = {"channel": chosen_target, "fault": simulate_fault}

        status, resp = self.client.submit(params, idempotency_key=idem_key)

        # If accepted, finish/release task immediately so concurrency slot frees up after demo poll
        finished = None
        if status < 400 and isinstance(resp, dict) and resp.get("id"):
            p_status, p_body = self.client.poll(resp["id"])
            finished = {"poll_status": p_status, "poll_body": p_body}

        # Clear any lingering unconsumed mock fault
        self.mock_a.fail_submit_category = None
        self.mock_b.fail_submit_category = None

        return {
            "ok": status < 400,
            "http_status": status,
            "idempotency_key": idem_key,
            "injected_fault": injected,
            "response": resp,
            "finished": finished,
            "detail": self.channels_detail(probe=False),
        }

    def channel_set_status(self, channel_id, body):
        ch = self.scheduler.get_channel(channel_id)
        if not ch:
            raise ApiError(404, "not_found", f"渠道 {channel_id} 不存在")
        status = (body.get("status") or "").strip()
        note = (body.get("note") or "").strip()
        if status not in CHANNEL_STATUSES:
            raise ApiError(400, "validation", f"status 必须是 {CHANNEL_STATUSES} 之一")
        self.scheduler.set_status(channel_id, status, note)
        return {"channel": self.scheduler.get_channel(channel_id), "detail": self.channels_detail()}

    def channel_clear_status(self, channel_id):
        ch = self.scheduler.get_channel(channel_id)
        if not ch:
            raise ApiError(404, "not_found", f"渠道 {channel_id} 不存在")
        self.scheduler.clear_status(channel_id)
        return {"channel": self.scheduler.get_channel(channel_id), "detail": self.channels_detail()}

    def channel_account_pool(self, channel_id, include_tasks=True):
        """Read-only muse2api account pool view (strictly secret-stripped, no mutations)."""
        ch = self.scheduler.get_channel(channel_id)
        if not ch:
            raise ApiError(404, "not_found", f"渠道 {channel_id} 不存在")
        return fetch_account_pool(ch, include_tasks=include_tasks)

    def channel_account_import(self, channel_id, body):
        """Explicit user-triggered batch import: passthrough to muse2api POST /admin/accounts.

        The only write action in the account pool tab. Cookie text is forwarded
        verbatim and never stored, logged, echoed, or returned.
        """
        ch = self.scheduler.get_channel(channel_id)
        if not ch:
            raise ApiError(404, "not_found", f"渠道 {channel_id} 不存在")
        if not isinstance(body, dict):
            raise ApiError(400, "validation", "请求体必须是 JSON 对象")
        for forbidden in ("cookie", "cookies", "api_key", "password", "token"):
            if forbidden in body and body.get(forbidden):
                raise ApiError(400, "secret_not_allowed",
                               "禁止单独传 cookie/api_key/password/token 字段；账号 Cookie 只放在 batch 文本中透传")
        batch = body.get("batch")
        if batch is None:
            batch = body.get("text")
        try:
            proxy = self.proxy_pool.resolve_import_proxy(
                proxy_id=body.get("proxyId"),
                proxy_text=body.get("proxyText"),
                allow_local=bool(body.get("allowLocal")),
            )
        except ProxyPoolError as exc:
            raise ApiError(exc.status, exc.category, exc.message)
        try:
            return import_accounts(ch, batch, proxy=proxy)
        except AccountImportError as exc:
            raise ApiError(exc.status, exc.category, exc.message)

    def channel_credential_import_start(self, channel_id, body):
        """Start batch email-code / password-totp login via upstream /admin/credential-imports."""
        from channels import account_pool as ap
        ch = self.scheduler.get_channel(channel_id)
        if not ch:
            raise ApiError(404, "not_found", f"渠道 {channel_id} 不存在")
        if not isinstance(body, dict):
            raise ApiError(400, "validation", "请求体必须是 JSON 对象")
        try:
            return ap.start_credential_import(ch, body.get("mode", "email_code"), body.get("raw", ""))
        except ap.AccountImportError as exc:
            raise ApiError(exc.status, exc.category, exc.message)

    def channel_credential_import_status(self, channel_id, job_id):
        from channels import account_pool as ap
        ch = self.scheduler.get_channel(channel_id)
        if not ch:
            raise ApiError(404, "not_found", f"渠道 {channel_id} 不存在")
        try:
            return ap.credential_import_status(ch, job_id)
        except ap.AccountImportError as exc:
            raise ApiError(exc.status, exc.category, exc.message)

    def channel_credential_import_code(self, channel_id, job_id, body):
        from channels import account_pool as ap
        ch = self.scheduler.get_channel(channel_id)
        if not ch:
            raise ApiError(404, "not_found", f"渠道 {channel_id} 不存在")
        if not isinstance(body, dict):
            raise ApiError(400, "validation", "请求体必须是 JSON 对象")
        try:
            return ap.submit_credential_code(ch, job_id, body.get("index"), body.get("code", ""))
        except ap.AccountImportError as exc:
            raise ApiError(exc.status, exc.category, exc.message)

    # ---- Proxy pool (muse2api account-level egress lines; management only) ----
    def _proxy_call(self, fn):
        try:
            return fn()
        except ProxyPoolError as exc:
            raise ApiError(exc.status, exc.category, exc.message)

    def proxy_pool_list(self, channel_id=None):
        return self._proxy_call(lambda: self.proxy_pool.list(channel_id=channel_id))

    def proxy_pool_import(self, body):
        return self._proxy_call(lambda: self.proxy_pool.import_text(
            body.get("text"),
            allow_local=bool(body.get("allowLocal")),
            channel_id=body.get("channelId"),
            default_protocol=(body.get("defaultProtocol") or "http"),
        ))

    def proxy_pool_test(self, body):
        return self._proxy_call(lambda: self.proxy_pool.test_one(
            body.get("id"), timeout_ms=body.get("timeoutMs")))

    def proxy_pool_test_batch(self, body):
        return self._proxy_call(lambda: self.proxy_pool.test_batch(
            ids=body.get("ids"), timeout_ms=body.get("timeoutMs")))

    def _proxy_channel(self, channel_id):
        if not channel_id or not str(channel_id).strip():
            raise ApiError(400, "validation", "缺少 channelId")
        ch = self.scheduler.get_channel(str(channel_id).strip())
        if not ch:
            raise ApiError(404, "not_found", f"渠道 {channel_id} 不存在")
        return ch

    def proxy_pool_bind(self, body):
        ch = self._proxy_channel(body.get("channelId"))
        return self._proxy_call(lambda: self.proxy_pool.bind(
            ch, body.get("proxyId"), body.get("accountId"),
            account_label=body.get("accountLabel") or ""))

    def proxy_pool_unbind(self, body):
        ch = self._proxy_channel(body.get("channelId"))
        return self._proxy_call(lambda: self.proxy_pool.unbind(
            ch, proxy_id=body.get("proxyId"), account_id=body.get("accountId")))

    def proxy_pool_delete(self, body):
        return self._proxy_call(lambda: self.proxy_pool.delete(body.get("id")))

    def channel_register(self, body):
        cid = (body.get("id") or "").strip()
        name = (body.get("name") or "").strip()
        branch = (body.get("branch") or "other").strip()
        base_url = (body.get("base_url") or "").strip()
        api_key_env = (body.get("api_key_env") or "").strip()
        concurrency = int(body.get("concurrency") or 1)
        if not cid or not name or not base_url:
            raise ApiError(400, "validation", "id、name、base_url 必填")
        if "api_key" in body and body.get("api_key"):
            raise ApiError(400, "secret_not_allowed", "禁止传入明文 api_key，只允许传本地环境变量名 api_key_env")
        caps = body.get("capabilities") or {}
        ch = self.scheduler.add_channel(cid, name, branch, base_url, api_key_env, concurrency=concurrency, capabilities=caps)
        return {"channel": ch, "detail": self.channels_detail()}

    # ---------------- Features extended ----------------
    def scenes_overview(self, project_id=1, episode=1):
        cards = self.features.list_scene_cards()
        shots = []
        try:
            for s in self.orch.shots(project_id, episode):
                binding = self.features.shot_scene(s["id"])
                composed = self.features.compose_shot_prompt_with_voice(s["id"])
                shots.append({
                    "id": s["id"],
                    "shot_no": s["shot_no"],
                    "description": s["description"],
                    "dialogue": s["dialogue"],
                    "character_name": s["character_name"],
                    "status": s["status"],
                    "ref_asset_id": s["ref_asset_id"],
                    "scene_binding": binding,
                    "composed_prompt": composed["prompt"],
                })
        except Exception:
            pass
        return {"scenes": cards, "shots": shots}

    def create_scene(self, body):
        name = (body.get("name") or "").strip()
        if not name:
            raise ApiError(400, "validation", "场景卡名称 name 必填")
        card = self.features.create_scene_card(
            name,
            location=(body.get("location") or "").strip(),
            time_of_day=(body.get("time_of_day") or "").strip(),
            lighting=(body.get("lighting") or "").strip(),
            mood=(body.get("mood") or "").strip(),
            description=(body.get("description") or "").strip(),
        )
        return {"scene": card, "scenes": self.features.list_scene_cards()}

    def lock_scene(self, body):
        name = (body.get("name") or "").strip()
        note = (body.get("note") or "").strip()
        asset_id = (body.get("asset_id") or "").strip()
        if not name:
            raise ApiError(400, "validation", "场景卡名称 name 必填")
        if not asset_id:
            png = _make_placeholder_scene_png(f"{name} {note}")
            asset = self.features.assets.add_bytes(
                png,
                kind="image",
                filename=f"scene-{hashlib.sha1(name.encode()).hexdigest()[:8]}-{int(time.time())}.png",
                mime="image/png",
                source="features:scene-placeholder",
            )
            asset_id = asset["id"]
            if not note:
                note = "占位参考图锁定"
        card = self.features.lock_scene(name, asset_id, note=note)
        return {"scene": card, "asset_id": asset_id, "preview_url": f"/api/muse-py/ext/assets/{asset_id}"}

    def bind_scene(self, body):
        shot_id = int(body["shot_id"])
        scene_name = (body.get("scene_name") or "").strip()
        include_scene = bool(body.get("include_scene", True))
        apply_ref = bool(body.get("apply_ref_asset", False))
        out = self.features.bind_scene_to_shot(shot_id, scene_name, include_scene=include_scene, apply_ref_asset=apply_ref)
        composed = self.features.compose_shot_prompt_with_voice(shot_id, include_scene=include_scene)
        return {"binding": out, "composed": composed}

    def covers_list(self, project_id=None, episode=None):
        rows = self.features.list_covers(project_id=project_id, episode=episode)
        for r in rows:
            r["preview_url"] = f"/api/muse-py/ext/assets/{r['asset_id']}"
            try:
                r["manifest_obj"] = json.loads(r.get("manifest") or "{}")
            except Exception:
                r["manifest_obj"] = {}
        return {"covers": rows, "sizes": COVER_SIZES}

    def cover_create(self, body):
        pid = int(body.get("project_id") or 1)
        ep = int(body.get("episode") or 1)
        title = (body.get("title") or "").strip()
        subtitle = (body.get("subtitle") or "").strip()
        size_name = (body.get("size_name") or "vertical_9_16").strip()
        generated_prompt = (body.get("generated_prompt") or "").strip()
        out = self.features.make_cover(
            project_id=pid,
            episode=ep,
            title=title,
            subtitle=subtitle,
            size_name=size_name,
            generated_prompt=generated_prompt,
        )
        out["preview_url"] = f"/api/muse-py/ext/assets/{out['asset_id']}"
        return {"cover": out, "covers": self.covers_list()["covers"]}

    def prompt_pack_view(self, project_id=1, episode=1):
        pack = self.features.build_prompt_pack(project_id, episode)
        md = Features._pack_markdown(pack)
        export_dir = self.data_dir / "prompt-packs"
        exported = self.features.export_prompt_pack(project_id, episode, out_dir=str(export_dir))
        return {
            "pack": pack,
            "markdown": md,
            "validation": exported["validation"],
            "export_paths": {
                "json": exported["json_path"],
                "markdown": exported["markdown_path"],
            },
        }

    def voices_overview(self, project_id=1, episode=1):
        profiles = self.features.list_voice_profiles()
        plan = []
        try:
            plan = self.features.dialogue_tts_plan(project_id, episode)
        except Exception:
            pass
        media = self.features.list_media(kind="audio", limit=30)
        return {
            "profiles": profiles,
            "dialogue_tts_plan": plan,
            "audio_assets": media,
            "authorization_options": Features.CLONE_AUTH_LABELS,
            "provider_types": list(Features.VOICE_PROVIDER_TYPES),
        }

    def voice_lock(self, body):
        char = (body.get("character_name") or "").strip()
        if not char:
            raise ApiError(400, "validation", "角色名 character_name 必填")
        prof = self.features.lock_voice(
            char,
            reference_asset_id=(body.get("reference_asset_id") or "").strip(),
            tts_provider=(body.get("tts_provider") or "mock-tts").strip(),
            voice_id=(body.get("voice_id") or "").strip(),
            note=(body.get("note") or "").strip(),
            age=(body.get("age") or "").strip(),
            pitch=(body.get("pitch") or "").strip(),
            pace=(body.get("pace") or "").strip(),
            accent=(body.get("accent") or "").strip(),
            emotion_baseline=(body.get("emotion_baseline") or "").strip(),
            description=(body.get("description") or "").strip(),
        )
        return {"profile": prof, "overview": self.voices_overview()}

    def voice_enroll(self, body):
        char = (body.get("character_name") or "").strip()
        if not char:
            raise ApiError(400, "validation", "角色名 character_name 必填")
        ref_asset_id = (body.get("reference_asset_id") or "").strip()
        if not ref_asset_id and body.get("use_demo_ref_audio"):
            wav_path = self.data_dir / f"demo-ref-{hashlib.sha1(char.encode()).hexdigest()[:6]}.wav"
            wav_path.write_bytes(_make_demo_wav_bytes(280 + (len(char) * 35) % 240, 1.2))
            imported = self.features.import_media(
                wav_path,
                tags=f"{char} 参考人声 demo",
                source="unified-demo-placeholder",
                license="personal_only",
                project_id=1,
            )
            ref_asset_id = imported["asset_id"]
        out = self.features.enroll_voice_clone(
            char,
            ref_asset_id,
            body.get("reference_text", ""),
            authorization=body.get("authorization", ""),
            provider_type=(body.get("provider_type") or "mock").strip(),
            note=(body.get("note") or "").strip(),
            age=(body.get("age") or "").strip(),
            pitch=(body.get("pitch") or "").strip(),
            pace=(body.get("pace") or "").strip(),
            accent=(body.get("accent") or "").strip(),
            emotion_baseline=(body.get("emotion_baseline") or "").strip(),
            description=(body.get("description") or "").strip(),
        )
        return {"enrolled": out, "overview": self.voices_overview()}

    def voice_synthesize(self, body):
        char = (body.get("character_name") or "").strip()
        text = (body.get("text") or "").strip()
        emotion = (body.get("emotion") or "").strip()
        if not char or not text:
            raise ApiError(400, "validation", "character_name 和 text 必填")
        out = self.features.synthesize_dialogue(char, text, emotion=emotion)
        out["audio_url"] = f"/api/muse-py/ext/assets/{out['asset_id']}"
        return {"synthesis": out}

    # ---------------- MCP extended ----------------
    def mcp_info(self):
        mcp_script = str(ROOT / "mcp" / "server.py")
        stdio_config = {
            "mcpServers": {
                "muse-canvas-scheduler": {
                    "command": "python3",
                    "args": [
                        mcp_script,
                        "--prompt-db", str(self.prompt_copy),
                        "--orch-db", str(self.orch_db),
                        "--asset-root", str(self.asset_root),
                        "--channels-db", str(self.channels_db),
                        "--compose-dir", str(self.compose_dir),
                        "--features-db", str(self.features_db),
                    ],
                }
            }
        }
        return {
            "serverInfo": {"name": MCP_SERVER_NAME, "version": MCP_SERVER_VERSION},
            "protocolVersions": MCP_PROTOCOLS,
            "toolCount": len(MCP_TOOLS),
            "tools": MCP_TOOLS,
            "securityBoundaries": [
                "禁止传入凭证明文参数（api_key / cookie / password / token / secret / authorization 等字段出现即拒绝 secret_not_allowed）",
                "approve_gate / reject_gate 必须显式传 confirm=true（防止 Agent 越权替人工拍板）",
                "单账号渠道额度耗尽停派留队列；启用 account_rotation 的网关由账号池内轮询切号",
                "所有参数按 JSON Schema 严格校验（类型/范围/枚举/禁止未知字段）",
            ],
            "stdioConfig": stdio_config,
            "cliCommand": f"python3 {mcp_script} --prompt-db {self.prompt_copy} --orch-db {self.orch_db} --asset-root {self.asset_root} --channels-db {self.channels_db} --compose-dir {self.compose_dir} --features-db {self.features_db}",
        }

    def mcp_call(self, body):
        name = (body.get("name") or "").strip()
        arguments = body.get("arguments")
        if not name:
            raise ApiError(400, "validation", "工具名 name 必填")
        if arguments is None:
            arguments = {}
        if not isinstance(arguments, dict):
            raise ApiError(400, "validation", "arguments 必须是 JSON 对象")
        rpc_req = {
            "jsonrpc": "2.0",
            "id": int(time.time() * 1000) % 1000000,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        }
        rpc_resp = self.mcp_server.handle(rpc_req)
        return {"request": rpc_req, "response": rpc_resp}


def make_unified_handler(console: UnifiedConsole):
    BaseP5Handler = p5_server.make_handler(console)

    class UnifiedHandler(BaseP5Handler):
        def _send_bytes(self, status, data: bytes, ctype: str, filename: str = ""):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            if filename:
                self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
            self.end_headers()
            self.wfile.write(data)

        def _route(self, method):
            url = urlparse(self.path)
            path = url.path.rstrip("/") or "/"
            qs = parse_qs(url.query)
            q = lambda k, d="": qs.get(k, [d])[0]  # noqa: E731

            if not path.startswith("/api/ext/"):
                return super()._route(method)

            try:
                # ---- Binary asset streaming ----
                if method == "GET" and path.startswith("/api/ext/assets/"):
                    asset_id = path.split("/api/ext/assets/", 1)[1]
                    asset = console.features.assets.get(asset_id)
                    if not asset or not Path(asset["path"]).is_file():
                        raise ApiError(404, "not_found", f"资产 {asset_id} 不存在")
                    data = Path(asset["path"]).read_bytes()
                    mime = asset.get("mime") or "application/octet-stream"
                    return self._send_bytes(200, data, mime)

                # ---- Proxy pool (muse2api account-level egress lines) ----
                if method == "GET" and path == "/api/ext/channels/proxy-pool":
                    return self._send(200, console.proxy_pool_list(
                        channel_id=q("channelId")))
                if method == "POST" and path == "/api/ext/channels/proxy-pool/import":
                    return self._send(200, console.proxy_pool_import(self._body()))
                if method == "POST" and path == "/api/ext/channels/proxy-pool/test":
                    return self._send(200, console.proxy_pool_test(self._body()))
                if method == "POST" and path == "/api/ext/channels/proxy-pool/test-batch":
                    return self._send(200, console.proxy_pool_test_batch(self._body()))
                if method == "POST" and path == "/api/ext/channels/proxy-pool/bind":
                    return self._send(200, console.proxy_pool_bind(self._body()))
                if method == "POST" and path == "/api/ext/channels/proxy-pool/unbind":
                    return self._send(200, console.proxy_pool_unbind(self._body()))
                if method == "POST" and path == "/api/ext/channels/proxy-pool/delete":
                    return self._send(200, console.proxy_pool_delete(self._body()))
                # ---- Channels ----
                if method == "GET" and path == "/api/ext/channels/detail":
                    return self._send(200, console.channels_detail(probe=q("probe") == "1"))
                if method == "POST" and path == "/api/ext/channels/dispatch-test":
                    return self._send(200, console.channels_dispatch_test(self._body()))
                if method == "POST" and path == "/api/ext/channels/register":
                    return self._send(201, console.channel_register(self._body()))
                if method == "POST" and path.startswith("/api/ext/channels/") and path.endswith("/status"):
                    cid = path.split("/")[4]
                    return self._send(200, console.channel_set_status(cid, self._body()))
                if method == "POST" and path.startswith("/api/ext/channels/") and path.endswith("/clear"):
                    cid = path.split("/")[4]
                    return self._send(200, console.channel_clear_status(cid))
                if method == "GET" and path.startswith("/api/ext/channels/") and path.endswith("/account-pool"):
                    cid = path.split("/")[4]
                    return self._send(200, console.channel_account_pool(cid, include_tasks=q("tasks", "1") != "0"))
                if method == "POST" and path.startswith("/api/ext/channels/") and path.endswith("/account-import"):
                    cid = path.split("/")[4]
                    return self._send(200, console.channel_account_import(cid, self._body()))
                if path.startswith("/api/ext/channels/") and "/credential-imports" in path:
                    parts = path.split("/")
                    cid = parts[4]
                    # /api/ext/channels/{cid}/credential-imports
                    if len(parts) == 6 and method == "POST":
                        return self._send(200, console.channel_credential_import_start(cid, self._body()))
                    # /api/ext/channels/{cid}/credential-imports/{job_id}
                    if len(parts) == 7 and method == "GET":
                        return self._send(200, console.channel_credential_import_status(cid, parts[6]))
                    # /api/ext/channels/{cid}/credential-imports/{job_id}/code
                    if len(parts) == 8 and parts[7] == "code" and method == "POST":
                        return self._send(200, console.channel_credential_import_code(cid, parts[6], self._body()))

                # ---- Features: Scenes ----
                if method == "GET" and path == "/api/ext/features/scenes":
                    pid = int(q("project_id", "1"))
                    ep = int(q("episode", "1"))
                    return self._send(200, console.scenes_overview(pid, ep))
                if method == "POST" and path == "/api/ext/features/scenes":
                    return self._send(201, console.create_scene(self._body()))
                if method == "POST" and path == "/api/ext/features/scenes/lock":
                    return self._send(200, console.lock_scene(self._body()))
                if method == "POST" and path == "/api/ext/features/scenes/bind":
                    return self._send(200, console.bind_scene(self._body()))
                if method == "GET" and path == "/api/ext/features/scenes/compose":
                    shot_id = int(q("shot_id", "1"))
                    inc_s = q("include_scene", "1") != "0"
                    inc_v = q("include_voice", "1") != "0"
                    return self._send(200, console.features.compose_shot_prompt_with_voice(shot_id, include_scene=inc_s, include_voice=inc_v))

                # ---- Features: Covers ----
                if method == "GET" and path == "/api/ext/features/covers":
                    pid = int(q("project_id")) if q("project_id") else None
                    ep = int(q("episode")) if q("episode") else None
                    return self._send(200, console.covers_list(pid, ep))
                if method == "POST" and path == "/api/ext/features/covers":
                    return self._send(201, console.cover_create(self._body()))

                # ---- Features: Prompt Pack ----
                if method == "GET" and path == "/api/ext/features/prompt-pack":
                    pid = int(q("project_id", "1"))
                    ep = int(q("episode", "1"))
                    return self._send(200, console.prompt_pack_view(pid, ep))
                if method == "GET" and path == "/api/ext/features/prompt-pack/export":
                    pid = int(q("project_id", "1"))
                    ep = int(q("episode", "1"))
                    fmt = q("format", "md").lower()
                    res = console.prompt_pack_view(pid, ep)
                    if fmt == "json":
                        payload = json.dumps(res["pack"], ensure_ascii=False, indent=2).encode("utf-8")
                        return self._send_bytes(200, payload, "application/json; charset=utf-8", f"project{pid}-ep{ep}-prompt-pack.json")
                    payload = res["markdown"].encode("utf-8")
                    return self._send_bytes(200, payload, "text/markdown; charset=utf-8", f"project{pid}-ep{ep}-prompt-pack.md")

                # ---- Features: Voices ----
                if method == "GET" and path == "/api/ext/features/voices":
                    pid = int(q("project_id", "1"))
                    ep = int(q("episode", "1"))
                    return self._send(200, console.voices_overview(pid, ep))
                if method == "POST" and path == "/api/ext/features/voices":
                    return self._send(200, console.voice_lock(self._body()))
                if method == "POST" and path == "/api/ext/features/voices/enroll":
                    return self._send(200, console.voice_enroll(self._body()))
                if method == "POST" and path == "/api/ext/features/voices/synthesize":
                    return self._send(200, console.voice_synthesize(self._body()))

                # ---- Features: Gate Assign ----
                if method == "POST" and path == "/api/ext/features/assign-gate":
                    b = self._body()
                    res = console.features.assign_gate(
                        int(b.get("project_id") or 1),
                        int(b.get("episode") or 1),
                        (b.get("gate") or "").strip(),
                        (b.get("assignee") or "").strip(),
                        b.get("due_at"),
                    )
                    return self._send(200, {"assignment": res})

                # ---- MCP ----
                if method == "GET" and path == "/api/ext/mcp/info":
                    return self._send(200, console.mcp_info())
                if method == "POST" and path == "/api/ext/mcp/call":
                    return self._send(200, console.mcp_call(self._body()))

                raise ApiError(404, "not_found", f"无此扩展路由 {method} {path}")
            except ApiError as e:
                return self._send(e.status, {"error": {"category": e.category, "message": e.message}})
            except KeyError as e:
                return self._send(404, {"error": {"category": "not_found", "message": str(e)}})
            except (ValueError, TypeError) as e:
                return self._send(400, {"error": {"category": "validation", "message": str(e)}})

    return UnifiedHandler


def serve(port=18765, data_dir=None, host="127.0.0.1"):
    console = UnifiedConsole(data_dir=data_dir)
    server = HTTPServer((host, port), make_unified_handler(console))
    print(
        f"Muse Unified Python Bridge 已启动 http://{host}:{server.server_address[1]} "
        f"(p5 + channels + features + mcp 14 tools, data={console.data_dir})",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        console.close()
    return server


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Muse Canvas 统一 Python 后端桥接服务")
    ap.add_argument("--port", type=int, default=int(os.environ.get("MUSE_PY_PORT", "18765")))
    ap.add_argument("--host", default=os.environ.get("MUSE_PY_HOST", "127.0.0.1"))
    ap.add_argument("--data-dir", default=os.environ.get("MUSE_PY_DATA_DIR", str(ROOT / "p5" / "data")))
    args = ap.parse_args()
    serve(args.port, args.data_dir, args.host)
