#!/usr/bin/env python3
"""muse-canvas MCP 连接器：生产调度工具（stdio, JSON-RPC 2.0, 零依赖）。

与画布自带 MCP 分工：画布 MCP 管节点操作，本连接器管生产调度——
提示词检索、拆剧本建集、分镜绑定、四道确认门、渠道派单批量生成、
合片导出、项目进度。任何 MCP 客户端（Claude Code / Codex / 其他
Agent）接上后，一次调用驱动整集生产，不用逐个派任务。

安全边界：
- 工具参数不接受 Cookie/密码/API Key/token 明文（出现即拒绝）；
  渠道 Key 只走本地环境变量（channels 配置里只写 api_key_env 变量名）。
- approve_gate / reject_gate 必须显式 confirm=true，这是人工拍板动作，
  Agent 不得在未获用户确认时自行批准。
- 不做账号轮询换号：渠道层边界不变，额度耗尽停派告警。

配置（环境变量或 CLI 参数，CLI 优先）：
  MUSE_CANVAS_PROMPT_DB / --prompt-db      提示词库 SQLite
  MUSE_CANVAS_ORCH_DB / --orch-db          编排库 SQLite
  MUSE_CANVAS_ASSET_ROOT / --asset-root    资产库目录
  MUSE_CANVAS_CHANNELS_DB / --channels-db  渠道注册/记账 SQLite
  MUSE_CANVAS_CHANNELS_CONFIG / --channels-config  渠道配置 JSON 文件
  MUSE_CANVAS_COMPOSE_DIR / --compose-dir  合片输出目录
  MUSE_CANVAS_FEATURES_DB / --features-db  场景卡/封面/素材/指派/声音库
"""
import argparse
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parent
for _p in ("p1", "p2", "p3", "p4", "channels", "features"):
    sys.path.insert(0, str(ROOT / _p))

from prompt_library import PromptLibrary          # noqa: E402
from orchestrator import Orchestrator, GateError, GATES, GATE_LABELS  # noqa
from channel_scheduler import ChannelScheduler, ScheduledClient  # noqa: E402
import compose as compose_mod                     # noqa: E402
from features import Features, COVER_SIZES       # noqa: E402

SERVER_NAME = "muse-canvas-scheduler"
SERVER_VERSION = "0.1.0"
SUPPORTED_PROTOCOLS = ("2025-06-18", "2025-03-26", "2024-11-05")
SECRET_KEYS = {"cookie", "cookies", "password", "passwd", "api_key",
               "apikey", "token", "access_token", "secret",
               "authorization", "session"}


class ToolError(Exception):
    def __init__(self, category, message, detail=None):
        super().__init__(message)
        self.category = category
        self.message = message
        self.detail = detail or {}


# --------------------------------------------------------------------------
# 参数校验（按 inputSchema 子集：type/required/enum/items/范围/未知字段）
# --------------------------------------------------------------------------
def _reject_secrets(obj, path="arguments"):
    if isinstance(obj, dict):
        for k, v in obj.items():
            if str(k).lower() in SECRET_KEYS:
                raise ToolError(
                    "secret_not_allowed",
                    f"{path}.{k}：工具不接受凭证明文参数；渠道 Key 只走"
                    "本地环境变量，Cookie/密码不要传给连接器")
            _reject_secrets(v, f"{path}.{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            _reject_secrets(v, f"{path}[{i}]")


def _check_type(value, typ, path):
    ok = {"string": isinstance(value, str),
          "integer": isinstance(value, int) and not isinstance(value, bool),
          "number": isinstance(value, (int, float))
          and not isinstance(value, bool),
          "boolean": isinstance(value, bool),
          "array": isinstance(value, list),
          "object": isinstance(value, dict)}.get(typ, True)
    if not ok:
        raise ToolError("invalid_params",
                        f"{path} 应为 {typ}，实际 {type(value).__name__}")


def validate(value, schema, path="arguments"):
    typ = schema.get("type")
    if typ:
        _check_type(value, typ, path)
    if "enum" in schema and value not in schema["enum"]:
        raise ToolError("invalid_params",
                        f"{path} 必须是 {schema['enum']} 之一，实际 {value!r}")
    if typ == "string" and len(value) < schema.get("minLength", 0):
        raise ToolError("invalid_params", f"{path} 不能为空")
    if typ in ("integer", "number"):
        if "minimum" in schema and value < schema["minimum"]:
            raise ToolError("invalid_params",
                            f"{path} 必须 >= {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"]:
            raise ToolError("invalid_params",
                            f"{path} 必须 <= {schema['maximum']}")
    if typ == "array":
        if len(value) < schema.get("minItems", 0):
            raise ToolError("invalid_params", f"{path} 至少 "
                            f"{schema['minItems']} 项")
        if "items" in schema:
            for i, v in enumerate(value):
                validate(v, schema["items"], f"{path}[{i}]")
    if typ == "object":
        props = schema.get("properties", {})
        for req in schema.get("required", []):
            if req not in value:
                raise ToolError("invalid_params", f"{path}.{req} 必填")
        if schema.get("additionalProperties") is False:
            unknown = sorted(set(value) - set(props))
            if unknown:
                raise ToolError("invalid_params",
                                f"{path} 未知字段 {unknown}，"
                                f"只接受 {sorted(props)}")
        for k, v in value.items():
            if k in props:
                validate(v, props[k], f"{path}.{k}")


def _obj(props, required=()):
    return {"type": "object", "properties": props,
            "required": list(required), "additionalProperties": False}


INT = {"type": "integer", "minimum": 1}
STR = {"type": "string"}
BOOL = {"type": "boolean"}
GATE_ENUM = {"type": "string", "enum": list(GATES)}

TOOLS = [
    {"name": "search_prompts",
     "description": "检索本地提示词库（161 条）：按关键词/分类/标签/参考图"
                    "三态（none=纯提示词, required=必须参考图, "
                    "optional=可选）筛选，返回条目摘要（不含全文）。"
                    "绑定分镜前先用它找候选。",
     "inputSchema": _obj({
         "keyword": STR, "category": STR, "tag": STR,
         "ref_requirement": {"type": "string",
                             "enum": ["none", "required", "optional"]},
         "max_seconds": {"type": "number", "minimum": 1},
         "limit": {"type": "integer", "minimum": 1, "maximum": 100}})},
    {"name": "create_episode",
     "description": "一句话梗概拆剧本建集：不给 project_id 新建项目第 1 集；"
                    "给 project_id 则续写新一集（复用定妆与绑定）。"
                    "拆解为规则模板（非真实 LLM），返回场次/镜头/确认门。",
     "inputSchema": _obj({
         "brief": {"type": "string", "minLength": 1},
         "title": STR, "aspect": {"type": "string",
                                  "enum": ["9:16", "16:9", "1:1"]},
         "project_id": INT}, required=["brief"])},
    {"name": "bind_shots",
     "description": "镜头绑定提示词条目/定妆/参考资产。bindings 逐镜头给 "
                    "prompt_id（可带 character_name、ref_asset_id；"
                    "ref_placeholder=true 时生成明确标注的占位参考资产，"
                    "仅供 mock/演示）。look_locks 锁定角色定妆版"
                    "（asset_id 必填，或 placeholder=true 生成占位定妆，"
                    "仅供演示）。include_recommendations=true 附带每镜头"
                    "推荐候选。纯提示词绑参考图、必须参考图缺资产都会"
                    "显式 blocked 并写明原因，不静默降级。",
     "inputSchema": _obj({
         "project_id": INT, "episode": INT,
         "bindings": {"type": "array", "items": _obj({
             "shot_id": INT, "prompt_id": INT, "character_name": STR,
             "ref_asset_id": STR, "ref_placeholder": BOOL},
             required=["shot_id"])},
         "look_locks": {"type": "array", "items": _obj({
             "character_name": {"type": "string", "minLength": 1},
             "asset_id": STR, "placeholder": BOOL,
             "costume": STR, "hairstyle": STR, "note": STR},
             required=["character_name"])},
         "include_recommendations": BOOL},
         required=["project_id", "episode"])},
    {"name": "gate_status",
     "description": "查看某集四道确认门状态（剧本定版 script / 定妆锁版 "
                    "look / 分镜确认 storyboard / 出片确认 release）与"
                    "镜头绑定概况。批准前先看这里。",
     "inputSchema": _obj({"project_id": INT, "episode": INT},
                         required=["project_id", "episode"])},
    {"name": "approve_gate",
     "description": "批准一道确认门。这是人工拍板动作：调用前必须已获用户"
                    "明确确认，并显式传 confirm=true；Agent 不得自行批准。"
                    "按顺序批准，定妆门要求具名角色都有锁定版，分镜门"
                    "要求镜头全绑定。",
     "inputSchema": _obj({
         "project_id": INT, "episode": INT, "gate": GATE_ENUM,
         "note": STR, "confirm": BOOL},
         required=["project_id", "episode", "gate", "confirm"])},
    {"name": "reject_gate",
     "description": "驳回一道确认门（人工拍板，须 confirm=true，note 写"
                    "驳回原因）。驳回后需改后重提（resubmit 不在本工具集，"
                    "驳回状态下 approve 会被状态机拒绝并说明）。",
     "inputSchema": _obj({
         "project_id": INT, "episode": INT, "gate": GATE_ENUM,
         "note": STR, "confirm": BOOL},
         required=["project_id", "episode", "gate", "confirm"])},
    {"name": "run_queue",
     "description": "过四道门后批量生成该集镜头：经渠道调度层按能力派单"
                    "到 muse2api 渠道，幂等不重复提交，登录失效/协议错误"
                    "改派，额度耗尽停队列告警（不换号续跑）。未过门返回"
                    "gate_not_approved 错误。返回完成/blocked/失败进度。"
                    "可选 quality_threshold/quality_retries：单镜生成后"
                    "自动质检，不达标带问题反馈重试并记录每次尝试。"
                    "quality_blur_hard_fail=true 时判模糊即不通过（默认关）；"
                    "quality_letterbox_exempt=true 时先裁掉纯黑边再统计"
                    "（默认关）。",
     "inputSchema": _obj({
         "project_id": INT, "episode": INT, "probe_channels": BOOL,
         "quality_threshold": {"type": "number", "minimum": 1,
                               "maximum": 100},
         "quality_retries": {"type": "integer", "minimum": 0,
                             "maximum": 5},
         "quality_blur_hard_fail": BOOL,
         "quality_letterbox_exempt": BOOL},
         required=["project_id", "episode"])},
    {"name": "channel_status",
     "description": "渠道状态：每个 muse2api 渠道的能力/状态/并发/今日"
                    "用量与分渠道记账汇总。probe=true 先做健康探测"
                    "（挂掉自动摘除，恢复自动回池）。",
     "inputSchema": _obj({"probe": BOOL})},
    {"name": "compose_episode",
     "description": "合片导出：按镜头序粗剪已完成镜头，台词字幕、响度归一，"
                    "成片入资产库并返回资产 ID 与 ffprobe 参数。镜头未齐"
                    "时默认报错（allow_partial=true 才允许部分合片并列出"
                    "缺失镜头）。quality=true 时对成片自动质检并返回"
                    "0–100 评分与问题清单；quality_blur_hard_fail（判模糊即"
                    "不通过）与 quality_letterbox_exempt（先裁纯黑边再统计）"
                    "默认关。",
     "inputSchema": _obj({
         "project_id": INT, "episode": INT,
         "preset": {"type": "string",
                    "enum": ["preview", "short_drama_9_16",
                             "landscape_16_9"]},
         "subtitle_mode": {"type": "string",
                           "enum": ["soft", "burn", "none"]},
         "allow_partial": BOOL, "quality": BOOL,
         "quality_threshold": {"type": "number", "minimum": 1,
                               "maximum": 100},
         "quality_blur_hard_fail": BOOL,
         "quality_letterbox_exempt": BOOL},
         required=["project_id", "episode"])},
    {"name": "project_status",
     "description": "项目进度汇总：镜头总数/完成/失败/blocked、各集确认门"
                    "状态、队列状态。",
     "inputSchema": _obj({"project_id": INT}, required=["project_id"])},
    {"name": "scene_card",
     "description": "场景卡（与人物定妆同构）：action=create 建卡（地点/时间/"
                    "光线/氛围）、lock 锁定参考图版本（再锁=显式换版，"
                    "旧版留历史；asset_id 必填或 placeholder=true 占位，"
                    "仅演示）、bind 绑镜头（include_scene 控制拼词，"
                    "apply_ref_asset=true 时必须参考图镜头可用场景参考图"
                    "作绑定来源）、link_prompt 关联提示词条目、show/list 查看。",
     "inputSchema": _obj({
         "action": {"type": "string",
                    "enum": ["create", "lock", "bind", "link_prompt",
                             "show", "list"]},
         "name": STR, "location": STR, "time_of_day": STR,
         "lighting": STR, "mood": STR, "description": STR,
         "asset_id": STR, "placeholder": BOOL, "note": STR,
         "shot_id": INT, "prompt_id": INT,
         "include_scene": BOOL, "apply_ref_asset": BOOL},
         required=["action"])},
    {"name": "make_cover",
     "description": "生成每集封面：模板排版（标题/集号/副标题）本地合成，"
                    "竖屏 1080x1920 或方图 1080x1080。底图可给资产 ID"
                    "（定妆图）、成片抽帧资产 ID、生图提示词（mock 渠道，"
                    "明确标注），都不给用占位渐变。封面入资产库带来源清单。",
     "inputSchema": _obj({
         "project_id": INT, "episode": INT, "title": STR, "subtitle": STR,
         "size_name": {"type": "string", "enum": sorted(COVER_SIZES)},
         "background_asset_id": STR, "extract_frame_asset_id": STR,
         "generated_prompt": STR},
         required=["project_id", "episode"])},
    {"name": "export_prompt_pack",
     "description": "一键导出每集提示词包（Markdown+JSON）：大纲、场次、"
                    "每镜头提示词正文/负面/三态/定妆与场景锁定版本/声音"
                    "锁定/台词/时长/渠道派单记录/成片资产 ID，含校验和"
                    "并回读校验完整性。",
     "inputSchema": _obj({
         "project_id": INT, "episode": INT, "out_dir": STR},
         required=["project_id", "episode"])},
    {"name": "list_todos",
     "description": "待确认指派清单：按指派人/状态/项目筛选，逾期标记，"
                    "附四道确认门的指派人与当前门状态。拍板（approve/"
                    "reject）走 CLI 或确认门工具，本工具只读。",
     "inputSchema": _obj({
         "assignee": STR,
         "status": {"type": "string",
                    "enum": ["pending", "approved", "rejected"]},
         "project_id": INT, "overdue_only": BOOL})},
]
TOOL_MAP = {t["name"]: t for t in TOOLS}


# --------------------------------------------------------------------------
# 工具实现
# --------------------------------------------------------------------------
class SchedulerTools:
    def __init__(self, prompt_db=None, orch_db=None, asset_root=None,
                 channels_db=None, channels_config=None, compose_dir=None,
                 features_db=None):
        self.prompt_db = prompt_db
        self.orch_db = orch_db or str(ROOT / "p3" / "data" / "orchestrator.db")
        self.asset_root = asset_root or str(ROOT / "p1" / "assets")
        self.compose_dir = Path(compose_dir or (HERE / "data" / "compose"))
        self.library = PromptLibrary(prompt_db) if prompt_db else PromptLibrary()
        self.orch = Orchestrator(self.orch_db, prompt_db, self.asset_root)
        self.scheduler = ChannelScheduler(
            channels_db or str(ROOT / "channels" / "data" / "channels.db"))
        if channels_config:
            self._load_channels(Path(channels_config))
        self.features = Features(
            features_db or str(ROOT / "features" / "data" / "features.db"),
            prompt_db, self.orch_db, self.asset_root,
            channels_db or str(ROOT / "channels" / "data" / "channels.db"))
        self.features.library = self.library
        self.features._orch = self.orch

    def _load_channels(self, path):
        data = json.loads(path.read_text(encoding="utf-8"))
        for ch in data.get("channels", data if isinstance(data, list) else []):
            if "api_key" in ch or "cookie" in ch:
                raise ToolError(
                    "secret_not_allowed",
                    f"渠道配置 {ch.get('id')} 含明文凭据字段；只允许 "
                    "api_key_env 写环境变量名")
            self.scheduler.add_channel(
                ch["id"], ch.get("name", ch["id"]), ch.get("branch", ""),
                ch["base_url"], ch.get("api_key_env", ""),
                concurrency=ch.get("concurrency", 1),
                capabilities=ch.get("capabilities"))

    # -- helpers -----------------------------------------------------------
    @staticmethod
    def _shot_summary(s):
        return {k: s.get(k) for k in
                ("id", "episode", "scene_id", "shot_no", "description",
                 "dialogue", "seconds", "aspect", "character_name",
                 "prompt_id", "ref_asset_id", "look_version_id", "status",
                 "blocked_reason", "task_id", "asset_id", "error_category")}

    def _gates_view(self, project_id, episode):
        return [{"gate": g["gate"], "label": GATE_LABELS[g["gate"]],
                 "status": g["status"], "note": g["note"]}
                for g in self.orch.gates(project_id, episode)]

    # -- tools -------------------------------------------------------------
    def search_prompts(self, a):
        rows = self.library.search(
            keyword=a.get("keyword", ""), category=a.get("category", ""),
            tag=a.get("tag", ""),
            ref_requirement=a.get("ref_requirement", ""),
            max_seconds=a.get("max_seconds"), limit=a.get("limit", 20))
        return {"count": len(rows), "library_total": self.library.count(),
                "prompts": [{k: r.get(k) for k in
                             ("id", "title", "category", "tags", "aspect",
                              "duration_seconds", "ref_requirement",
                              "provenance_type", "origin_type", "tested")}
                            for r in rows]}

    def create_episode(self, a):
        if a.get("project_id"):
            out = self.orch.append_episode(a["project_id"], a["brief"])
            episode = out["episode"]
        else:
            view = self.orch.create_project(
                a["brief"], a.get("title", ""), a.get("aspect", "9:16"))
            out, episode = {}, 1
            a = {**a, "project_id": view["project"]["id"]}
        pid = a["project_id"]
        view = self.orch.project_view(pid)
        return {"project_id": pid, "episode": episode,
                "title": view["project"]["title"],
                "provider": view["project"]["provider"],
                "provider_note": "规则+模板拆解，非真实 LLM",
                "scenes": [s for s in view["scenes"]
                           if s["episode"] == episode],
                "shots": [self._shot_summary(s)
                          for s in self.orch.shots(pid, episode)],
                "gates": self._gates_view(pid, episode),
                **({"reused_bindings": out.get("reused_bindings", [])}
                   if out else {})}

    def bind_shots(self, a):
        pid, ep = a["project_id"], a["episode"]
        self.orch.get_project(pid)
        locked = []
        for lock in a.get("look_locks", []):
            asset_id = lock.get("asset_id", "")
            if not asset_id:
                if not lock.get("placeholder"):
                    raise ToolError(
                        "invalid_params",
                        f"look_locks 角色「{lock['character_name']}」缺 "
                        "asset_id；占位定妆须显式 placeholder=true"
                        "（仅供 mock/演示）")
                asset = self.orch.assets.add_bytes(
                    f"placeholder-look-{lock['character_name']}".encode(),
                    kind="image",
                    filename=f"placeholder-look-{lock['character_name']}.png",
                    mime="image/png", source="mcp-placeholder-look",
                    prompt="占位定妆（非真实定妆图）")
                asset_id = asset["id"]
            out = self.library.lock_look(
                lock["character_name"], asset_id,
                costume=lock.get("costume", ""),
                hairstyle=lock.get("hairstyle", ""),
                note=lock.get("note", ""))
            locked.append({"character_name": lock["character_name"],
                           "asset_id": asset_id,
                           "version": out["locked"]["version"],
                           "placeholder": bool(lock.get("placeholder"))})
        bound = []
        for b in a.get("bindings", []):
            shot = self.orch.get_shot(b["shot_id"])
            if shot["project_id"] != pid or shot["episode"] != ep:
                raise ToolError(
                    "invalid_params",
                    f"镜头 {b['shot_id']} 不属于 project {pid} ep{ep}")
            if b.get("prompt_id"):
                shot = self.orch.bind_prompt(
                    b["shot_id"], b["prompt_id"], b.get("character_name"))
            ref_id = b.get("ref_asset_id", "")
            if not ref_id and b.get("ref_placeholder"):
                asset = self.orch.assets.add_bytes(
                    f"placeholder-ref-shot{b['shot_id']}".encode(),
                    kind="image",
                    filename=f"placeholder-ref-shot{b['shot_id']}.png",
                    mime="image/png", source="mcp-placeholder-ref",
                    prompt="占位参考图（非真实参考图）")
                ref_id = asset["id"]
            if ref_id:
                shot = self.orch.bind_ref_asset(b["shot_id"], ref_id)
            bound.append(self._shot_summary(shot))
        shots = [self._shot_summary(s) for s in
                 self.orch.refresh_project(pid, ep)]
        out = {"project_id": pid, "episode": ep, "locked_looks": locked,
               "bound": bound, "shots": shots,
               "gates": self._gates_view(pid, ep)}
        if a.get("include_recommendations"):
            out["recommendations"] = {
                str(s["id"]): self.orch.recommend(s["id"])
                for s in self.orch.shots(pid, ep)}
        return out

    def gate_status(self, a):
        pid, ep = a["project_id"], a["episode"]
        self.orch.get_project(pid)
        shots = self.orch.refresh_project(pid, ep)
        return {"project_id": pid, "episode": ep,
                "gates": self._gates_view(pid, ep),
                "all_approved": self.orch.gates_approved(pid, ep),
                "shots": [self._shot_summary(s) for s in shots]}

    def _gate_decide(self, a, approve):
        if a.get("confirm") is not True:
            raise ToolError(
                "confirmation_required",
                "确认门是人工拍板动作：须先获用户明确确认并传 "
                "confirm=true，Agent 不得自行批准/驳回")
        fn = self.orch.approve_gate if approve else self.orch.reject_gate
        g = fn(a["project_id"], a["episode"], a["gate"], a.get("note", ""))
        return {"project_id": a["project_id"], "episode": a["episode"],
                "gate": g["gate"], "label": GATE_LABELS[g["gate"]],
                "status": g["status"], "note": g["note"],
                "gates": self._gates_view(a["project_id"], a["episode"])}

    def approve_gate(self, a):
        return self._gate_decide(a, True)

    def reject_gate(self, a):
        return self._gate_decide(a, False)

    def run_queue(self, a):
        pid, ep = a["project_id"], a["episode"]
        self.orch.get_project(pid)
        if not self.orch.gates_approved(pid, ep):
            pending = [g for g in self._gates_view(pid, ep)
                       if g["status"] != "approved"]
            raise ToolError(
                "gate_not_approved",
                "未过确认门，禁止批量生成："
                + "、".join(f"{g['label']}({g['status']})" for g in pending),
                {"pending_gates": pending})
        if not self.scheduler.list_channels():
            raise ToolError(
                "no_channel",
                "未注册任何 muse2api 渠道：先在本地渠道配置里注册"
                "（地址+api_key_env），连接器不接受 Key 明文")
        probes = (self.scheduler.probe_all(force=True)
                  if a.get("probe_channels", True) else [])
        client = ScheduledClient(self.scheduler)
        previous_gate = self.orch.quality_gate
        if any(a.get(k) is not None for k in (
                "quality_threshold", "quality_retries",
                "quality_blur_hard_fail", "quality_letterbox_exempt")):
            from quality_gate import ShotQualityGate
            self.orch.quality_gate = ShotQualityGate(
                threshold=a.get("quality_threshold", 75),
                max_retries=a.get("quality_retries", 1),
                blur_hard_fail=bool(a.get("quality_blur_hard_fail", False)),
                letterbox_exempt=bool(
                    a.get("quality_letterbox_exempt", False)))
        try:
            summary = self.orch.run_queue(pid, ep, client)
        finally:
            self.orch.quality_gate = previous_gate
        return {"project_id": pid, "episode": ep, "probes": probes,
                "alerts": client.alerts, **summary,
                "usage": self.scheduler.usage_summary()}

    def channel_status(self, a):
        probes = (self.scheduler.probe_all(force=True)
                  if a.get("probe") else [])
        channels = [{k: ch.get(k) for k in
                     ("id", "name", "branch", "base_url", "api_key_env",
                      "concurrency", "in_flight", "capabilities", "status",
                      "effective_status", "status_note", "today_usage")}
                    for ch in self.scheduler.list_channels()]
        return {"channels": channels, "probes": probes,
                "usage": self.scheduler.usage_summary(),
                "note": "额度耗尽渠道停派告警，不换号续跑"}

    def compose_episode(self, a):
        pid, ep = a["project_id"], a["episode"]
        self.orch.get_project(pid)
        timeline = compose_mod.timeline_from_episode(
            self.orch_db, self.asset_root, pid, ep)
        if timeline["missing"] and not a.get("allow_partial"):
            raise ToolError(
                "incomplete_episode",
                f"镜头未齐，不能合片：缺失 {timeline['missing']}；"
                "先 run_queue 补齐，或显式 allow_partial=true 部分合片",
                {"missing": timeline["missing"],
                 "ready_clips": len(timeline["clips"])})
        if not timeline["clips"]:
            raise ToolError("incomplete_episode", "没有已完成镜头可合片",
                            {"missing": timeline["missing"]})
        preset = a.get("preset", "preview")
        self.compose_dir.mkdir(parents=True, exist_ok=True)
        out_path = self.compose_dir / f"project{pid}-ep{ep}-{preset}.mp4"
        manifest = compose_mod.render_and_ingest(
            timeline, out_path, self.asset_root, preset=preset,
            subtitle_mode=a.get("subtitle_mode", "soft"),
            quality=bool(a.get("quality", False)),
            quality_threshold=a.get("quality_threshold", 75),
            quality_blur_hard_fail=bool(
                a.get("quality_blur_hard_fail", False)),
            quality_letterbox_exempt=bool(
                a.get("quality_letterbox_exempt", False)))
        return {"project_id": pid, "episode": ep,
                "asset_id": manifest["asset_id"],
                "output": manifest["output"], "preset": preset,
                "probe": manifest["probe"],
                "clips": len(timeline["clips"]),
                "missing": timeline["missing"],
                "license_report": manifest["license_report"],
                "quality": manifest.get("quality"),
                "ffmpeg": manifest["ffmpeg"]}

    def project_status(self, a):
        pid = a["project_id"]
        project = self.orch.get_project(pid)
        episodes = sorted({s["episode"] for s in self.orch.shots(pid)})
        return {"project": {k: project.get(k) for k in
                            ("id", "title", "brief", "aspect", "provider",
                             "queue_state", "queue_note")},
                "progress": self.orch.progress(pid),
                "gates_by_episode": {str(ep): self._gates_view(pid, ep)
                                     for ep in episodes},
                "shots": [self._shot_summary(s)
                          for s in self.orch.shots(pid)]}

    def scene_card(self, a):
        f, action = self.features, a["action"]
        if action == "list":
            return {"scene_cards": f.list_scene_cards()}
        name = a.get("name", "")
        if not name:
            raise ToolError("invalid_params", f"action={action} 需要 name")
        if action == "create":
            return f.create_scene_card(
                name, a.get("location", ""), a.get("time_of_day", ""),
                a.get("lighting", ""), a.get("mood", ""),
                a.get("description", ""))
        if action == "show":
            return f.get_scene_card(name)
        if action == "lock":
            asset_id = a.get("asset_id", "")
            if not asset_id:
                if not a.get("placeholder"):
                    raise ToolError(
                        "invalid_params",
                        "lock 需要 asset_id；占位场景图须显式 "
                        "placeholder=true（仅供 mock/演示）")
                asset = self.orch.assets.add_bytes(
                    f"placeholder-scene-{name}".encode(), kind="image",
                    filename=f"placeholder-scene-{name}.png",
                    mime="image/png", source="mcp-placeholder-scene",
                    prompt="占位场景参考图（非真实场景图）")
                asset_id = asset["id"]
            out = f.lock_scene(name, asset_id, a.get("note", ""))
            out["placeholder"] = bool(a.get("placeholder"))
            return out
        if action == "bind":
            if not a.get("shot_id"):
                raise ToolError("invalid_params", "bind 需要 shot_id")
            return f.bind_scene_to_shot(
                a["shot_id"], name, a.get("include_scene", True),
                a.get("apply_ref_asset", False))
        if action == "link_prompt":
            if not a.get("prompt_id"):
                raise ToolError("invalid_params", "link_prompt 需要 prompt_id")
            return f.link_scene_prompt(name, a["prompt_id"])
        raise ToolError("invalid_params", f"未知 action {action}")

    def make_cover(self, a):
        return self.features.make_cover(
            a["project_id"], a["episode"], title=a.get("title", ""),
            subtitle=a.get("subtitle", ""),
            size_name=a.get("size_name", "vertical_9_16"),
            background_asset_id=a.get("background_asset_id", ""),
            generated_prompt=a.get("generated_prompt", ""),
            extract_frame_asset_id=a.get("extract_frame_asset_id", ""))

    def export_prompt_pack(self, a):
        return self.features.export_prompt_pack(
            a["project_id"], a["episode"], a.get("out_dir", ""))

    def list_todos(self, a):
        return self.features.list_todos(
            assignee=a.get("assignee", ""), status=a.get("status", ""),
            project_id=a.get("project_id"),
            overdue_only=a.get("overdue_only", False))

    def call(self, name, arguments):
        if name not in TOOL_MAP:
            raise ToolError("unknown_tool",
                            f"未知工具 {name}，可用: {sorted(TOOL_MAP)}")
        arguments = arguments or {}
        if not isinstance(arguments, dict):
            raise ToolError("invalid_params", "arguments 必须是对象")
        _reject_secrets(arguments)
        validate(arguments, TOOL_MAP[name]["inputSchema"])
        try:
            return getattr(self, name)(arguments)
        except ToolError:
            raise
        except GateError as e:
            raise ToolError("gate_error", str(e))
        except KeyError as e:
            raise ToolError("not_found", str(e).strip("'"))
        except (ValueError, FileNotFoundError) as e:
            raise ToolError("invalid_params", str(e))
        except Exception as e:  # 不抛裸堆栈给客户端
            raise ToolError("internal_error",
                            f"{type(e).__name__}: {e}"[:500])


# --------------------------------------------------------------------------
# MCP / JSON-RPC 2.0 over stdio（逐行 JSON）
# --------------------------------------------------------------------------
class McpServer:
    def __init__(self, tools):
        self.tools = tools
        self.initialized = False

    @staticmethod
    def _result(req_id, result):
        return {"jsonrpc": "2.0", "id": req_id, "result": result}

    @staticmethod
    def _error(req_id, code, message, data=None):
        err = {"code": code, "message": message}
        if data is not None:
            err["data"] = data
        return {"jsonrpc": "2.0", "id": req_id, "error": err}

    def handle(self, msg):
        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" \
                or "method" not in msg:
            return self._error(msg.get("id") if isinstance(msg, dict) else None,
                               -32600, "Invalid Request")
        method, req_id = msg["method"], msg.get("id")
        params = msg.get("params") or {}
        is_notification = "id" not in msg
        if method == "initialize":
            client_ver = params.get("protocolVersion", "")
            version = client_ver if client_ver in SUPPORTED_PROTOCOLS \
                else SUPPORTED_PROTOCOLS[0]
            self.initialized = True
            return self._result(req_id, {
                "protocolVersion": version,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": SERVER_NAME,
                               "version": SERVER_VERSION},
                "instructions": "muse-canvas 生产调度连接器：检索提示词→"
                                "建集→绑定→人工确认门→渠道派单生成→合片。"
                                "确认门须用户拍板后 confirm=true 批准；"
                                "不接受凭证明文；不做账号轮询换号。"})
        if is_notification:
            return None  # notifications/initialized 等无需回复
        if method == "ping":
            return self._result(req_id, {})
        if method == "tools/list":
            return self._result(req_id, {"tools": TOOLS})
        if method == "tools/call":
            name = params.get("name", "")
            try:
                out = self.tools.call(name, params.get("arguments") or {})
            except ToolError as e:
                if e.category == "unknown_tool":
                    return self._error(req_id, -32602, e.message,
                                       {"category": e.category})
                payload = {"error": {"category": e.category,
                                     "message": e.message,
                                     "detail": e.detail}}
                return self._result(req_id, {
                    "content": [{"type": "text",
                                 "text": json.dumps(payload,
                                                    ensure_ascii=False)}],
                    "structuredContent": payload, "isError": True})
            return self._result(req_id, {
                "content": [{"type": "text",
                             "text": json.dumps(out, ensure_ascii=False)}],
                "structuredContent": out, "isError": False})
        return self._error(req_id, -32601, f"Method not found: {method}")

    def serve(self, stdin=None, stdout=None):
        stdin = stdin or sys.stdin
        stdout = stdout or sys.stdout
        for line in stdin:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                resp = self._error(None, -32700, "Parse error")
                stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
                stdout.flush()
                continue
            resp = self.handle(msg)
            if resp is not None:
                stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
                stdout.flush()


def main():
    ap = argparse.ArgumentParser(description="muse-canvas MCP 调度连接器")
    ap.add_argument("--prompt-db",
                    default=os.environ.get("MUSE_CANVAS_PROMPT_DB"))
    ap.add_argument("--orch-db",
                    default=os.environ.get("MUSE_CANVAS_ORCH_DB"))
    ap.add_argument("--asset-root",
                    default=os.environ.get("MUSE_CANVAS_ASSET_ROOT"))
    ap.add_argument("--channels-db",
                    default=os.environ.get("MUSE_CANVAS_CHANNELS_DB"))
    ap.add_argument("--channels-config",
                    default=os.environ.get("MUSE_CANVAS_CHANNELS_CONFIG"))
    ap.add_argument("--compose-dir",
                    default=os.environ.get("MUSE_CANVAS_COMPOSE_DIR"))
    ap.add_argument("--features-db",
                    default=os.environ.get("MUSE_CANVAS_FEATURES_DB"))
    a = ap.parse_args()
    tools = SchedulerTools(a.prompt_db, a.orch_db, a.asset_root,
                           a.channels_db, a.channels_config, a.compose_dir,
                           a.features_db)
    McpServer(tools).serve()


if __name__ == "__main__":
    main()
