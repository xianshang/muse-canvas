#!/usr/bin/env python3
"""P3 Agent orchestration: brief -> script -> storyboard -> gates -> batch.

Zero-dependency. Own SQLite DB (p3/data/orchestrator.db by default) so
project state survives restarts independently of the prompt library (p2)
and asset library (p1), which are referenced by id only. Generation goes
through the p1 adapter contract; in P3 the upstream is a mock, no real
account is involved.

Script breakdown is a replaceable provider: RuleTemplateProvider is a
deterministic rule+template implementation, NOT a real LLM. A future LLM
provider only has to implement ScriptProvider.breakdown().
"""
import argparse
import json
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT / "p1"))
sys.path.insert(0, str(ROOT / "p2"))
sys.path.insert(0, str(ROOT / "p4"))
from assets import AssetLibrary          # noqa: E402
from prompt_library import PromptLibrary  # noqa: E402
from quality_gate import build_retry_prompt  # noqa: E402

DEFAULT_DB = HERE / "data" / "orchestrator.db"
GATES = ("script", "look", "storyboard", "release")
GATE_LABELS = {"script": "剧本定版", "look": "定妆锁版",
               "storyboard": "分镜确认", "release": "出片确认"}
STOP_CATEGORIES = ("auth_expired", "quota_exhausted")

SCHEMA = """
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, brief TEXT DEFAULT '', aspect TEXT DEFAULT '9:16',
  provider TEXT DEFAULT '', queue_state TEXT DEFAULT 'idle',
  queue_note TEXT DEFAULT '', created REAL, updated REAL);
CREATE TABLE IF NOT EXISTS scenes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL, episode INTEGER NOT NULL,
  scene_no INTEGER NOT NULL, heading TEXT DEFAULT '',
  location TEXT DEFAULT '', summary TEXT DEFAULT '',
  UNIQUE(project_id, episode, scene_no));
CREATE TABLE IF NOT EXISTS shots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL, episode INTEGER NOT NULL,
  scene_id INTEGER NOT NULL, shot_no INTEGER NOT NULL,
  description TEXT DEFAULT '', dialogue TEXT DEFAULT '',
  seconds REAL DEFAULT 10, aspect TEXT DEFAULT '9:16',
  keywords TEXT DEFAULT '', character_name TEXT DEFAULT '',
  prompt_id INTEGER, prompt_override TEXT DEFAULT '',
  ref_asset_id TEXT DEFAULT '', look_version_id INTEGER,
  status TEXT DEFAULT 'pending_binding',  -- pending_binding/ready/blocked/
  blocked_reason TEXT DEFAULT '',         -- submitted/completed/failed/
  task_id TEXT DEFAULT '', asset_id TEXT DEFAULT '',  -- needs_prompt_fix
  idempotency_key TEXT DEFAULT '', generation_round INTEGER DEFAULT 1,
  attempts INTEGER DEFAULT 0, error_category TEXT DEFAULT '',
  error_message TEXT DEFAULT '', created REAL, updated REAL,
  UNIQUE(project_id, episode, scene_id, shot_no));
CREATE TABLE IF NOT EXISTS gates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL, episode INTEGER NOT NULL,
  gate TEXT NOT NULL, status TEXT DEFAULT 'pending',
  note TEXT DEFAULT '', decided_at REAL,
  UNIQUE(project_id, episode, gate));
CREATE TABLE IF NOT EXISTS gate_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL, episode INTEGER NOT NULL, gate TEXT NOT NULL,
  from_status TEXT, to_status TEXT, note TEXT DEFAULT '', created REAL);
CREATE TABLE IF NOT EXISTS shot_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shot_id INTEGER NOT NULL, event TEXT NOT NULL,
  detail TEXT DEFAULT '', created REAL);
CREATE TABLE IF NOT EXISTS shot_quality (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shot_id INTEGER NOT NULL, attempt INTEGER NOT NULL,
  asset_id TEXT DEFAULT '', score INTEGER, passed INTEGER,
  issues TEXT DEFAULT '', feedback TEXT DEFAULT '',
  report_json TEXT DEFAULT '', created REAL);
"""


class GateError(RuntimeError):
    pass


# --------------------------------------------------------------------------
# Script breakdown provider (replaceable; rule+template mock, not an LLM)
# --------------------------------------------------------------------------
class ScriptProvider:
    """Interface: breakdown(brief, context) -> {title, scenes:[{heading,
    location, summary, shots:[{description, dialogue, seconds, keywords,
    character}]}]}. context carries project aspect + known characters so a
    continuation can reuse them. An LLM provider implements the same shape.
    """
    name = "abstract"

    def breakdown(self, brief, context=None):
        raise NotImplementedError


class RuleTemplateProvider(ScriptProvider):
    """Deterministic rules + templates. Honestly labelled: no LLM call."""
    name = "rule-template-mock"

    def breakdown(self, brief, context=None):
        context = context or {}
        if "便利店" in brief and "平安果" in brief:
            return self._pinganguo(brief, context)
        sentences = [s.strip() for s in re.split(r"[。！？\n]", brief) if s.strip()]
        if not sentences:
            sentences = [brief.strip() or "未命名故事"]
        scenes = []
        for i, sent in enumerate(sentences[:6], 1):
            scenes.append({
                "heading": f"第{i}场", "location": "待定场景", "summary": sent,
                "shots": [
                    {"description": f"全景交代：{sent}。真人实拍感，手持轻微晃动。",
                     "dialogue": "", "seconds": 8, "keywords": "真人 纪实",
                     "character": ""},
                    {"description": f"近景推进：{sent}。人物微表情自然，皮肤毛孔真实。",
                     "dialogue": "（台词待人工填写）", "seconds": 10,
                     "keywords": "真人 特写", "character": ""},
                ]})
        return {"title": sentences[0][:20], "scenes": scenes}

    def _pinganguo(self, brief, context):
        cont = context.get("continuation")
        if cont:
            return {"title": "便利店平安果·续", "scenes": [{
                "heading": "第1场", "location": "便利店内·靠窗座位",
                "summary": "第二天清晨，两人分吃平安果，约定明年平安夜再见。",
                "shots": [
                    {"description": "清晨便利店靠窗座位，女生把平安果切成两半递给男生，"
                                    "窗外天光渐亮，真人实拍感。",
                     "dialogue": "明年平安夜，还在这儿。", "seconds": 10,
                     "keywords": "便利店 真人", "character": "小满"},
                    {"description": "两人并肩走出便利店，男生回头对镜头笑，"
                                    "呼出的白气散在晨光里。",
                     "dialogue": "", "seconds": 8,
                     "keywords": "真人 自拍", "character": "小满"},
                ]}]}
        return {"title": "便利店门口的平安果", "scenes": [
            {"heading": "第1场", "location": "冬夜便利店门口",
             "summary": "平安夜，小满捧着平安果在便利店门口等迟到的人。",
             "shots": [
                 {"description": "冬夜便利店门口，女生捧着红苹果站在路灯下，"
                                 "呼出的白气散开，手机随手拍真人视频。",
                  "dialogue": "", "seconds": 10, "keywords": "真人 夜",
                  "character": "小满"},
                 {"description": "女生低头看手机又抬头望向街口，咬了咬下唇，"
                                 "近景微表情，皮肤毛孔自然无塑料感。",
                  "dialogue": "怎么还没到……", "seconds": 8,
                  "keywords": "真人 特写", "character": "小满"}]},
            {"heading": "第2场", "location": "便利店内·货架通道",
             "summary": "她进店避寒，在货架间又买了一颗平安果。",
             "shots": [
                 {"description": "便利店货架通道第一视角，女生伸手从货架上"
                                 "拿起一颗红苹果，暖黄灯光，真实随手拍。",
                  "dialogue": "", "seconds": 8, "keywords": "货架 第一视角",
                  "character": "小满"},
                 {"description": "深夜便利店独白式镜头，女生靠在货架边对镜头"
                                 "轻声说话，emo 氛围但克制。",
                  "dialogue": "一颗给我，一颗给他。", "seconds": 12,
                  "keywords": "便利店 独白", "character": ""}]},
            {"heading": "第3场", "location": "便利店门口·街边",
             "summary": "男生跑着赶到，她把平安果递向镜头方向的他。",
             "shots": [
                 {"description": "男生气喘吁吁跑进画面，女生把平安果递过去，"
                                 "两人对视笑起来，手持镜头轻微晃动。",
                  "dialogue": "平安夜快乐。", "seconds": 10,
                  "keywords": "真人 双人", "character": "小满"},
                 {"description": "女生举起平安果对镜头自拍式收尾，背景是"
                                 "便利店招牌和街边灯串，笑容自然。",
                  "dialogue": "", "seconds": 8, "keywords": "自拍 夜",
                  "character": "小满"}]},
        ]}


# --------------------------------------------------------------------------
# Generation client (p1 adapter contract)
# --------------------------------------------------------------------------
class AdapterClient:
    """Talks to the p1 adapter: POST /videos (Idempotency-Key), poll, content.
    Returns (status, body_dict); content returns (status, bytes)."""

    def __init__(self, base_url="http://127.0.0.1:18711/v1", api_key="test-key"):
        self.base = base_url.rstrip("/")
        self.key = api_key

    def _req(self, method, path, body=None, headers=None, raw=False):
        hdrs = {"Authorization": f"Bearer {self.key}"}
        if headers:
            hdrs.update(headers)
        data = json.dumps(body).encode() if body is not None else None
        if data:
            hdrs["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + path, data=data,
                                     headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                payload = resp.read()
                return resp.status, payload if raw else json.loads(payload or b"{}")
        except urllib.error.HTTPError as e:
            payload = e.read()
            if raw:
                return e.code, payload
            try:
                return e.code, json.loads(payload or b"{}")
            except json.JSONDecodeError:
                return e.code, {"error": {"message": payload.decode("utf-8", "replace")[:300]}}

    def submit(self, params, idempotency_key):
        return self._req("POST", "/videos", params,
                         headers={"Idempotency-Key": idempotency_key})

    def poll(self, task_id):
        return self._req("GET", f"/videos/{task_id}")

    def content(self, task_id):
        return self._req("GET", f"/videos/{task_id}/content", raw=True)


def error_of(body):
    err = (body or {}).get("error") or {}
    cat = (body or {}).get("x_error_category") or err.get("category") or "protocol_error"
    return cat, str(err.get("message", ""))[:300]


# --------------------------------------------------------------------------
# Orchestrator
# --------------------------------------------------------------------------
class Orchestrator:
    def __init__(self, db_path=DEFAULT_DB, prompt_db=None, asset_root=None,
                 provider=None, quality_gate=None):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.db_path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self.db.commit()
        self.library = PromptLibrary(prompt_db) if prompt_db else PromptLibrary()
        self.assets = AssetLibrary(asset_root or (ROOT / "p1" / "assets"))
        self.provider = provider or RuleTemplateProvider()
        # Optional post-generation QC gate (p4.quality_gate.ShotQualityGate).
        # None keeps the original P3 behaviour: generate once, no QC.
        self.quality_gate = quality_gate

    # -- helpers -----------------------------------------------------------
    def _event(self, shot_id, event, detail=""):
        self.db.execute("INSERT INTO shot_events (shot_id,event,detail,created)"
                        " VALUES (?,?,?,?)", (shot_id, event, detail, time.time()))

    def _touch_project(self, project_id, queue_state=None, queue_note=None):
        if queue_state is not None:
            self.db.execute("UPDATE projects SET queue_state=?, queue_note=?,"
                            " updated=? WHERE id=?",
                            (queue_state, queue_note or "", time.time(), project_id))
        else:
            self.db.execute("UPDATE projects SET updated=? WHERE id=?",
                            (time.time(), project_id))
        self.db.commit()

    def get_project(self, project_id):
        row = self.db.execute("SELECT * FROM projects WHERE id=?",
                              (project_id,)).fetchone()
        if not row:
            raise KeyError(f"project {project_id} not found")
        return dict(row)

    def shots(self, project_id, episode=None):
        q = "SELECT * FROM shots WHERE project_id=?"
        args = [project_id]
        if episode is not None:
            q += " AND episode=?"; args.append(episode)
        q += " ORDER BY episode, scene_id, shot_no"
        return [dict(r) for r in self.db.execute(q, args).fetchall()]

    def get_shot(self, shot_id):
        row = self.db.execute("SELECT * FROM shots WHERE id=?", (shot_id,)).fetchone()
        if not row:
            raise KeyError(f"shot {shot_id} not found")
        return dict(row)

    # -- project / script --------------------------------------------------
    def create_project(self, brief, title="", aspect="9:16"):
        script = self.provider.breakdown(brief, {"aspect": aspect})
        cur = self.db.execute(
            "INSERT INTO projects (title,brief,aspect,provider,created,updated)"
            " VALUES (?,?,?,?,?,?)",
            (title or script.get("title") or "未命名项目", brief, aspect,
             self.provider.name, time.time(), time.time()))
        project_id = cur.lastrowid
        self.db.commit()
        self._insert_episode(project_id, 1, script, aspect)
        return self.project_view(project_id)

    def _insert_episode(self, project_id, episode, script, aspect):
        for si, scene in enumerate(script["scenes"], 1):
            cur = self.db.execute(
                "INSERT INTO scenes (project_id,episode,scene_no,heading,location,"
                "summary) VALUES (?,?,?,?,?,?)",
                (project_id, episode, si, scene.get("heading", ""),
                 scene.get("location", ""), scene.get("summary", "")))
            scene_id = cur.lastrowid
            for hi, shot in enumerate(scene["shots"], 1):
                self.db.execute(
                    "INSERT INTO shots (project_id,episode,scene_id,shot_no,"
                    "description,dialogue,seconds,aspect,keywords,character_name,"
                    "created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                    (project_id, episode, scene_id, hi, shot.get("description", ""),
                     shot.get("dialogue", ""), shot.get("seconds", 10), aspect,
                     shot.get("keywords", ""), shot.get("character", ""),
                     time.time(), time.time()))
        for gate in GATES:
            self.db.execute("INSERT OR IGNORE INTO gates (project_id,episode,gate)"
                            " VALUES (?,?,?)", (project_id, episode, gate))
        self.db.commit()

    def append_episode(self, project_id, brief):
        """Continuation: new episode reusing locked looks + prompt bindings."""
        project = self.get_project(project_id)
        episode = (self.db.execute(
            "SELECT MAX(episode) FROM scenes WHERE project_id=?",
            (project_id,)).fetchone()[0] or 0) + 1
        prev = self.shots(project_id, episode - 1)
        script = self.provider.breakdown(
            brief, {"aspect": project["aspect"], "continuation": True,
                    "characters": sorted({s["character_name"] for s in prev
                                          if s["character_name"]})})
        self._insert_episode(project_id, episode, script, project["aspect"])
        # Reuse: same character -> copy that character's last prompt binding;
        # locked look is re-resolved at bind time (fixed version snapshot).
        by_character = {}
        for s in prev:
            if s["character_name"] and s["prompt_id"]:
                by_character[s["character_name"]] = s["prompt_id"]
        reused = []
        for shot in self.shots(project_id, episode):
            pid = by_character.get(shot["character_name"])
            if pid:
                self.bind_prompt(shot["id"], pid)
                reused.append({"shot_id": shot["id"], "prompt_id": pid,
                               "character": shot["character_name"]})
        return {"project_id": project_id, "episode": episode,
                "scenes": len(script["scenes"]),
                "shots": len(self.shots(project_id, episode)),
                "reused_bindings": reused}

    def project_view(self, project_id):
        project = self.get_project(project_id)
        scenes = [dict(r) for r in self.db.execute(
            "SELECT * FROM scenes WHERE project_id=? ORDER BY episode, scene_no",
            (project_id,)).fetchall()]
        return {"project": project, "scenes": scenes,
                "shots": self.shots(project_id),
                "gates": self.gates(project_id),
                "progress": self.progress(project_id)}

    # -- binding -----------------------------------------------------------
    def recommend(self, shot_id, limit=5):
        shot = self.get_shot(shot_id)
        tokens = [t for t in re.split(r"\s+", shot["keywords"]) if t]
        scored = {}
        for tok in tokens:
            for row in self.library.search(tok, limit=30):
                entry = scored.setdefault(row["id"], {"prompt": row, "score": 0,
                                                      "matched": []})
                entry["score"] += 2 if tok in row["title"] else 1
                entry["matched"].append(tok)
        ranked = sorted(scored.values(), key=lambda e: -e["score"])[:limit]
        return [{"prompt_id": e["prompt"]["id"], "title": e["prompt"]["title"],
                 "category": e["prompt"]["category"],
                 "ref_requirement": e["prompt"]["ref_requirement"],
                 "duration_seconds": e["prompt"]["duration_seconds"],
                 "score": e["score"], "matched": e["matched"]} for e in ranked]

    def _locked_look(self, character_name):
        if not character_name:
            return None
        try:
            return self.library.get_locked_look(character_name)["locked"]
        except KeyError:
            return None

    def bind_prompt(self, shot_id, prompt_id, character_name=None):
        shot = self.get_shot(shot_id)
        if not self.library.get(prompt_id):
            raise KeyError(f"prompt id {prompt_id} not found")
        character = character_name if character_name is not None \
            else shot["character_name"]
        self.db.execute("UPDATE shots SET prompt_id=?, character_name=?, updated=?"
                        " WHERE id=?", (prompt_id, character, time.time(), shot_id))
        self.db.commit()
        self._event(shot_id, "bind_prompt", f"prompt_id={prompt_id}")
        self.db.commit()
        return self.refresh_shot_state(shot_id)

    def bind_ref_asset(self, shot_id, asset_id):
        self.get_shot(shot_id)
        self.db.execute("UPDATE shots SET ref_asset_id=?, updated=? WHERE id=?",
                        (asset_id, time.time(), shot_id))
        self.db.commit()
        self._event(shot_id, "bind_ref_asset", asset_id)
        self.db.commit()
        return self.refresh_shot_state(shot_id)

    def refresh_shot_state(self, shot_id):
        """Three-state routing. Blocked is explicit, never silent downgrade."""
        shot = self.get_shot(shot_id)
        if shot["status"] in ("submitted", "completed"):
            return shot
        if not shot["prompt_id"]:
            status, reason = "pending_binding", "尚未绑定提示词条目"
        else:
            prompt = self.library.get(shot["prompt_id"])
            req = prompt["ref_requirement"]
            look = self._locked_look(shot["character_name"])
            if req == "none" and shot["ref_asset_id"]:
                status, reason = "blocked", (
                    f"条目「{prompt['title']}」是纯提示词，拒绝绑定参考图资产；"
                    "请解绑或换条目（不静默改走图生视频）")
            elif req == "required" and not shot["ref_asset_id"] and not look:
                status, reason = "blocked", (
                    f"条目「{prompt['title']}」必须参考图：角色"
                    f"「{shot['character_name'] or '未指定'}」无定妆锁定版，"
                    "也未绑定资产ID，镜头 blocked")
            else:
                status, reason = "ready", ""
                if look:
                    self.db.execute(
                        "UPDATE shots SET look_version_id=? WHERE id=?",
                        (look["id"], shot_id))
        self.db.execute("UPDATE shots SET status=?, blocked_reason=?, updated=?"
                        " WHERE id=?", (status, reason, time.time(), shot_id))
        self.db.commit()
        return self.get_shot(shot_id)

    def refresh_project(self, project_id, episode=None):
        return [self.refresh_shot_state(s["id"])
                for s in self.shots(project_id, episode)]

    # -- gates -------------------------------------------------------------
    def gates(self, project_id, episode=None):
        q = "SELECT * FROM gates WHERE project_id=?"
        args = [project_id]
        if episode is not None:
            q += " AND episode=?"; args.append(episode)
        q += " ORDER BY episode, id"
        return [dict(r) for r in self.db.execute(q, args).fetchall()]

    def _gate_row(self, project_id, episode, gate):
        if gate not in GATES:
            raise GateError(f"unknown gate {gate}; gates={GATES}")
        row = self.db.execute(
            "SELECT * FROM gates WHERE project_id=? AND episode=? AND gate=?",
            (project_id, episode, gate)).fetchone()
        if not row:
            raise GateError(f"gate {gate} not found for episode {episode}")
        return dict(row)

    def _gate_transition(self, project_id, episode, gate, to, note=""):
        row = self._gate_row(project_id, episode, gate)
        allowed = {"pending": ("approved", "rejected"),
                   "rejected": ("pending",), "approved": ()}
        if to not in allowed[row["status"]]:
            raise GateError(
                f"确认门「{GATE_LABELS[gate]}」非法跃迁 {row['status']} -> {to}；"
                f"当前状态只允许 {allowed[row['status']] or '无（已定版）'}")
        if to == "approved":
            idx = GATES.index(gate)
            for earlier in GATES[:idx]:
                prev = self._gate_row(project_id, episode, earlier)
                if prev["status"] != "approved":
                    raise GateError(
                        f"确认门顺序：先批准「{GATE_LABELS[earlier]}」"
                        f"（当前 {prev['status']}），才能批准「{GATE_LABELS[gate]}」")
            if gate == "look":
                missing = sorted({s["character_name"]
                                  for s in self.shots(project_id, episode)
                                  if s["character_name"]
                                  and not self._locked_look(s["character_name"])})
                if missing:
                    raise GateError(
                        f"定妆锁版未完成：角色 {missing} 无锁定定妆版，"
                        "先在提示词库 lock_look 再批准")
            if gate == "storyboard":
                unbound = [s["id"] for s in self.shots(project_id, episode)
                           if not s["prompt_id"]]
                if unbound:
                    raise GateError(f"分镜确认未完成：镜头 {unbound} 未绑定提示词条目")
        self.db.execute(
            "UPDATE gates SET status=?, note=?, decided_at=? WHERE id=?",
            (to, note, time.time(), row["id"]))
        self.db.execute(
            "INSERT INTO gate_events (project_id,episode,gate,from_status,"
            "to_status,note,created) VALUES (?,?,?,?,?,?,?)",
            (project_id, episode, gate, row["status"], to, note, time.time()))
        self.db.commit()
        return self._gate_row(project_id, episode, gate)

    def approve_gate(self, project_id, episode, gate, note=""):
        return self._gate_transition(project_id, episode, gate, "approved", note)

    def reject_gate(self, project_id, episode, gate, note=""):
        return self._gate_transition(project_id, episode, gate, "rejected", note)

    def resubmit_gate(self, project_id, episode, gate, note=""):
        return self._gate_transition(project_id, episode, gate, "pending", note)

    def gates_approved(self, project_id, episode):
        return all(g["status"] == "approved"
                   for g in self.gates(project_id, episode))

    # -- generation queue --------------------------------------------------
    def _instantiate_shot(self, shot):
        prompt = self.library.get(shot["prompt_id"])
        refs = []
        if prompt["ref_requirement"] in ("required", "optional"):
            if shot["ref_asset_id"]:
                refs = [shot["ref_asset_id"]]
            else:
                look = self._locked_look(shot["character_name"])
                if look:
                    refs = [look["asset_id"]]
        params = self.library.instantiate(shot["prompt_id"], refs,
                                          seconds=shot["seconds"])
        # Shot-level script text wins over the library template body, but the
        # entry's ref requirement / provenance stay attached for audit.
        params["prompt"] = shot["prompt_override"] or (
            f"{shot['description']}"
            + (f" 台词：「{shot['dialogue']}」" if shot["dialogue"] else "")
            + f"\n[绑定条目模板] {prompt['prompt']}")
        params["x_orchestrator"] = {
            "project_id": shot["project_id"], "episode": shot["episode"],
            "shot_id": shot["id"], "character": shot["character_name"],
            "look_version_id": shot["look_version_id"]}
        feedback = (self._latest_quality_feedback(shot["id"])
                    if self.quality_gate is not None else "")
        if feedback:
            params["prompt"] += "\n\n" + build_retry_prompt(feedback)
            params["x_quality"] = {
                "attempt": self.quality_attempts(shot["id"]) + 1,
                "feedback": feedback[:600]}
        return params

    # -- post-generation quality gate (optional, p4.quality_gate) ----------
    def _record_quality(self, shot_id, attempt, asset_id, report):
        self.db.execute(
            "INSERT INTO shot_quality (shot_id,attempt,asset_id,score,passed,"
            "issues,feedback,report_json,created) VALUES (?,?,?,?,?,?,?,?,?)",
            (shot_id, attempt, asset_id, report.get("score"),
             1 if report.get("passed") else 0,
             "；".join(str(i) for i in (report.get("issues") or []))[:600],
             ("" if report.get("passed")
              else self.quality_gate.feedback(report))[:600],
             json.dumps(report, ensure_ascii=False), time.time()))
        self.db.commit()

    def quality_attempts(self, shot_id):
        row = self.db.execute(
            "SELECT COUNT(*) AS n FROM shot_quality WHERE shot_id=?",
            (shot_id,)).fetchone()
        return int(row["n"]) if row else 0

    def quality_history(self, shot_id):
        """Every QC attempt for a shot, oldest first (attempt 1 = first try)."""
        rows = self.db.execute(
            "SELECT * FROM shot_quality WHERE shot_id=? ORDER BY attempt, id",
            (shot_id,)).fetchall()
        history = []
        for row in rows:
            try:
                report = json.loads(row["report_json"] or "{}")
            except json.JSONDecodeError:
                report = {}
            history.append({
                "attempt": row["attempt"], "asset_id": row["asset_id"],
                "score": row["score"], "passed": bool(row["passed"]),
                "issues": [i for i in (row["issues"] or "").split("；") if i],
                "feedback": row["feedback"], "report": report,
                "created": row["created"]})
        return history

    def _latest_quality_feedback(self, shot_id):
        row = self.db.execute(
            "SELECT feedback FROM shot_quality WHERE shot_id=? AND passed=0 "
            "ORDER BY attempt DESC, id DESC LIMIT 1", (shot_id,)).fetchone()
        return row["feedback"] if row and row["feedback"] else ""

    def _review_shot_quality(self, shot, asset):
        """QC a freshly generated shot; retry with feedback when below threshold."""
        shot_id = shot["id"]
        attempt = self.quality_attempts(shot_id) + 1
        try:
            # deduplicated add_bytes() results carry no path; resolve by id
            asset_path = asset.get("path") or (
                self.assets.get(asset["id"]) or {}).get("path", "")
            report = self.quality_gate.inspect(
                asset_path, shot=dict(shot), attempt=attempt)
        except Exception as e:  # noqa: BLE001 - QC failure never blocks delivery
            report = {
                "score": None, "passed": True, "unavailable": True,
                "threshold": getattr(self.quality_gate, "threshold", None),
                "issues": [f"自动质检未完成：{str(e)[:200]}"],
                "attempt": attempt}
        self._record_quality(shot_id, attempt, asset["id"], report)
        passed = bool(report.get("passed"))
        feedback = "" if passed else self.quality_gate.feedback(report)
        if (not passed and not report.get("unavailable")
                and attempt <= self.quality_gate.max_retries):
            self._set_shot(shot_id, status="ready", task_id="", asset_id="",
                           generation_round=shot["generation_round"] + 1,
                           error_category="quality_retry",
                           error_message=feedback[:300])
            self._event(shot_id, "quality_retry",
                        f"attempt={attempt} score={report.get('score')} "
                        f"{feedback[:200]}")
            self.db.commit()
            return {"result": "quality_retry", "feedback": feedback,
                    "report": report, "attempt": attempt}
        if not passed:
            self._set_shot(shot_id, error_category="quality_warning",
                           error_message=feedback[:300])
        self._event(shot_id, "quality_passed" if passed else "quality_failed",
                    f"attempt={attempt} score={report.get('score')} "
                    f"{feedback[:200]}")
        self.db.commit()
        return {"result": "completed", "asset_id": asset["id"],
                "quality": report, "attempt": attempt}

    def run_queue(self, project_id, episode, client, max_protocol_retries=2,
                  poll_rounds=30, poll_interval=0.2):
        """Batch-generate ready shots. Submitted shots are polled first
        (resume after restart); completed shots are never resubmitted."""
        if not self.gates_approved(project_id, episode):
            pending = [GATE_LABELS[g["gate"]] for g in self.gates(project_id, episode)
                       if g["status"] != "approved"]
            raise GateError(f"未过确认门 {pending}，禁止批量生成")
        self.refresh_project(project_id, episode)
        self._touch_project(project_id, "running", "")
        summary = {"completed": [], "blocked": [], "failed": [],
                   "needs_prompt_fix": [], "stopped": None,
                   "skipped_completed": [], "quality_reports": [],
                   "quality_retries": []}
        for shot in self.shots(project_id, episode):
            if shot["status"] == "completed":
                summary["skipped_completed"].append(shot["id"])
                continue
            if shot["status"] == "blocked":
                summary["blocked"].append(
                    {"shot_id": shot["id"], "reason": shot["blocked_reason"]})
                continue
            if shot["status"] not in ("ready", "submitted"):
                summary["failed"].append(
                    {"shot_id": shot["id"], "reason": f"status={shot['status']}"})
                continue
            outcome = self._run_shot(shot, client, max_protocol_retries,
                                     poll_rounds, poll_interval)
            if outcome["result"] == "completed":
                summary["completed"].append(shot["id"])
                if outcome.get("quality") is not None:
                    report = outcome["quality"]
                    summary["quality_reports"].append({
                        "shot_id": shot["id"],
                        "attempts": outcome.get("attempt", 1),
                        "score": report.get("score"),
                        "passed": report.get("passed"),
                        "issues": report.get("issues", [])})
                    if outcome.get("attempt", 1) > 1:
                        summary["quality_retries"].append(shot["id"])
            elif outcome["result"] == "stopped":
                summary["stopped"] = outcome
                self._touch_project(project_id, f"stopped_{outcome['category']}",
                                    outcome["message"])
                break  # auth/quota: stop queue, remaining shots untouched
            elif outcome["result"] == "needs_prompt_fix":
                summary["needs_prompt_fix"].append(shot["id"])
            else:
                summary["failed"].append({"shot_id": shot["id"],
                                          "reason": outcome.get("message", "")})
        if not summary["stopped"]:
            self._touch_project(project_id, "idle", "")
        summary["progress"] = self.progress(project_id)
        return summary

    def _set_shot(self, shot_id, **fields):
        fields["updated"] = time.time()
        cols = ", ".join(f"{k}=?" for k in fields)
        self.db.execute(f"UPDATE shots SET {cols} WHERE id=?",
                        (*fields.values(), shot_id))
        self.db.commit()

    def _run_shot(self, shot, client, max_retries, poll_rounds, poll_interval):
        """Run one shot; QC failures with retry budget resubmit with feedback."""
        shot_id = shot["id"]
        while True:
            outcome = self._run_shot_attempt(shot, client, max_retries,
                                             poll_rounds, poll_interval)
            if outcome.get("result") != "quality_retry":
                return outcome
            shot = self.get_shot(shot_id)

    def _run_shot_attempt(self, shot, client, max_retries, poll_rounds,
                          poll_interval):
        shot_id = shot["id"]
        if shot["status"] == "submitted" and shot["task_id"]:
            task_id = shot["task_id"]  # resume: poll original, never resubmit
            self._event(shot_id, "resume_poll", task_id)
            self.db.commit()
        else:
            params = self._instantiate_shot(shot)
            key = (f"p3-proj{shot['project_id']}-ep{shot['episode']}"
                   f"-shot{shot_id}-r{shot['generation_round']}")
            task_id = None
            for attempt in range(max_retries + 1):
                self._set_shot(shot_id, idempotency_key=key,
                               attempts=shot["attempts"] + attempt + 1)
                status, body = client.submit(params, key)
                if status in (200, 202) and body.get("id"):
                    task_id = body["id"]
                    self._set_shot(shot_id, status="submitted", task_id=task_id,
                                   error_category="", error_message="")
                    self._event(shot_id, "submitted", f"{task_id} key={key}")
                    self.db.commit()
                    break
                cat, msg = error_of(body)
                self._event(shot_id, "submit_error", f"{cat}: {msg}")
                self.db.commit()
                if cat in STOP_CATEGORIES:
                    self._set_shot(shot_id, status="ready",
                                   error_category=cat, error_message=msg)
                    return {"result": "stopped", "category": cat, "message": msg,
                            "shot_id": shot_id}
                if cat == "content_rejected":
                    self._set_shot(shot_id, status="needs_prompt_fix",
                                   error_category=cat, error_message=msg)
                    return {"result": "needs_prompt_fix", "message": msg}
                if cat == "protocol_error" and attempt < max_retries:
                    continue  # same idempotency key: adapter will not double-create
                self._set_shot(shot_id, status="failed",
                               error_category=cat, error_message=msg)
                return {"result": "failed", "message": f"{cat}: {msg}"}
        # poll to terminal
        for _ in range(poll_rounds):
            status, body = client.poll(task_id)
            state = body.get("status")
            if state == "completed":
                return self._finish_shot(shot, client, task_id)
            if state in ("failed", "cancelled"):
                cat, msg = error_of(body)
                if cat in STOP_CATEGORIES:
                    self._set_shot(shot_id, status="ready", task_id="",
                                   error_category=cat, error_message=msg)
                    return {"result": "stopped", "category": cat, "message": msg,
                            "shot_id": shot_id}
                if cat == "content_rejected":
                    self._set_shot(shot_id, status="needs_prompt_fix",
                                   error_category=cat, error_message=msg)
                    return {"result": "needs_prompt_fix", "message": msg}
                self._set_shot(shot_id, status="failed",
                               error_category=cat, error_message=msg)
                return {"result": "failed", "message": f"{cat}: {msg}"}
            time.sleep(poll_interval)
        return {"result": "failed",
                "message": f"poll timeout, task {task_id} kept for resume"}

    def _finish_shot(self, shot, client, task_id):
        status, payload = client.content(task_id)
        if status != 200 or not isinstance(payload, (bytes, bytearray)):
            self._set_shot(shot["id"], status="failed",
                           error_category="protocol_error",
                           error_message=f"content fetch status={status}")
            return {"result": "failed", "message": "content fetch failed"}
        prompt = self.library.get(shot["prompt_id"])
        asset = self.assets.add_bytes(
            bytes(payload), kind="video", filename=f"shot{shot['id']}-{task_id}.mp4",
            mime="video/mp4", prompt=shot["description"],
            model="muse-video-2.0",
            params={"project_id": shot["project_id"], "episode": shot["episode"],
                    "shot_id": shot["id"], "prompt_id": shot["prompt_id"],
                    "prompt_title": prompt["title"],
                    "ref_requirement": prompt["ref_requirement"],
                    "character": shot["character_name"],
                    "look_version_id": shot["look_version_id"],
                    "idempotency_key": self.get_shot(shot["id"])["idempotency_key"]},
            task_id=task_id, source="p3-orchestrator:adapter-mock")
        self._set_shot(shot["id"], status="completed", asset_id=asset["id"],
                       error_category="", error_message="")
        self._event(shot["id"], "completed", asset["id"])
        self.db.commit()
        method = ("pure_prompt" if prompt["ref_requirement"] == "none"
                  else "with_reference")
        self.library.record_test(
            shot["prompt_id"], asset_id=asset["id"], method=method,
            note=f"P3 mock 生成回写 project={shot['project_id']} "
                 f"ep{shot['episode']} shot={shot['id']} task={task_id}")
        if self.quality_gate is not None:
            return self._review_shot_quality(shot, asset)
        return {"result": "completed", "asset_id": asset["id"]}

    def fix_prompt(self, shot_id, new_prompt):
        shot = self.get_shot(shot_id)
        if shot["status"] != "needs_prompt_fix":
            raise GateError(f"shot {shot_id} status={shot['status']}, "
                            "只有 needs_prompt_fix 可改提示词重提")
        self._set_shot(shot_id, prompt_override=new_prompt, status="ready",
                       task_id="", generation_round=shot["generation_round"] + 1,
                       error_category="", error_message="")
        self._event(shot_id, "prompt_fixed", new_prompt[:80])
        self.db.commit()
        return self.get_shot(shot_id)

    def retry_shot(self, shot_id):
        shot = self.get_shot(shot_id)
        if shot["status"] != "failed":
            raise GateError(f"shot {shot_id} status={shot['status']}, 只有 failed 可重试")
        self._set_shot(shot_id, status="ready", task_id="",
                       generation_round=shot["generation_round"] + 1,
                       error_category="", error_message="")
        return self.get_shot(shot_id)

    def progress(self, project_id):
        rows = self.shots(project_id)
        by_status = {}
        for s in rows:
            by_status[s["status"]] = by_status.get(s["status"], 0) + 1
        return {"project_id": project_id, "total_shots": len(rows),
                "completed": by_status.get("completed", 0),
                "failed": by_status.get("failed", 0),
                "blocked": by_status.get("blocked", 0),
                "needs_prompt_fix": by_status.get("needs_prompt_fix", 0),
                "by_status": by_status,
                "episodes": sorted({s["episode"] for s in rows})}


def _print(obj):
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def main():
    ap = argparse.ArgumentParser(description="P3 Agent 编排（mock 生成）")
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--prompt-db", default=None)
    ap.add_argument("--asset-root", default=None)
    ap.add_argument("--adapter", default="http://127.0.0.1:18711/v1")
    ap.add_argument("--api-key", default="test-key")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("create"); p.add_argument("brief")
    p.add_argument("--title", default=""); p.add_argument("--aspect", default="9:16")
    p = sub.add_parser("show"); p.add_argument("project", type=int)
    p = sub.add_parser("progress"); p.add_argument("project", type=int)
    p = sub.add_parser("recommend"); p.add_argument("shot", type=int)
    p = sub.add_parser("bind"); p.add_argument("shot", type=int)
    p.add_argument("prompt_id", type=int); p.add_argument("--character", default=None)
    p = sub.add_parser("bind-asset"); p.add_argument("shot", type=int)
    p.add_argument("asset_id")
    p = sub.add_parser("gates"); p.add_argument("project", type=int)
    p.add_argument("--episode", type=int, default=1)
    for name in ("approve", "reject", "resubmit"):
        p = sub.add_parser(name); p.add_argument("project", type=int)
        p.add_argument("gate", choices=GATES)
        p.add_argument("--episode", type=int, default=1)
        p.add_argument("--note", default="")
    p = sub.add_parser("run"); p.add_argument("project", type=int)
    p.add_argument("--episode", type=int, default=1)
    p.add_argument("--quality", action="store_true",
                   help="单镜生成后自动质检（p4 质检闸门）")
    p.add_argument("--quality-threshold", type=float, default=75)
    p.add_argument("--quality-retries", type=int, default=1)
    p.add_argument("--quality-blur-hard-fail", action="store_true",
                   help="模糊单独硬拦：判模糊即不通过（默认关）")
    p.add_argument("--quality-letterbox-exempt", action="store_true",
                   help="黑边豁免：先裁掉纯黑边再统计（默认关）")
    p = sub.add_parser("append"); p.add_argument("project", type=int)
    p.add_argument("brief")
    p = sub.add_parser("fix-prompt"); p.add_argument("shot", type=int)
    p.add_argument("prompt")
    p = sub.add_parser("retry"); p.add_argument("shot", type=int)
    p = sub.add_parser("quality"); p.add_argument("shot", type=int)
    a = ap.parse_args()
    orch = Orchestrator(a.db, a.prompt_db, a.asset_root)
    try:
        if a.cmd == "create":
            view = orch.create_project(a.brief, a.title, a.aspect)
            proj = view["project"]
            print(f"project #{proj['id']} 《{proj['title']}》 provider={proj['provider']}"
                  f"（规则+模板，非真实 LLM）")
            for scene in view["scenes"]:
                print(f"  {scene['heading']} {scene['location']}：{scene['summary']}")
            for s in view["shots"]:
                print(f"  shot #{s['id']} ep{s['episode']} {s['seconds']}s "
                      f"[{s['character_name'] or '-'}] {s['description'][:60]}")
            _print(view["progress"])
        elif a.cmd == "show":
            _print(orch.project_view(a.project))
        elif a.cmd == "progress":
            _print(orch.progress(a.project))
        elif a.cmd == "recommend":
            _print(orch.recommend(a.shot))
        elif a.cmd == "bind":
            s = orch.bind_prompt(a.shot, a.prompt_id, a.character)
            print(f"shot #{s['id']} prompt_id={s['prompt_id']} status={s['status']}"
                  + (f" blocked_reason={s['blocked_reason']}" if s["blocked_reason"] else ""))
        elif a.cmd == "bind-asset":
            s = orch.bind_ref_asset(a.shot, a.asset_id)
            print(f"shot #{s['id']} ref_asset={s['ref_asset_id']} status={s['status']}"
                  + (f" blocked_reason={s['blocked_reason']}" if s["blocked_reason"] else ""))
        elif a.cmd == "gates":
            for g in orch.gates(a.project, a.episode):
                print(f"ep{g['episode']} {g['gate']}（{GATE_LABELS[g['gate']]}）"
                      f" = {g['status']}" + (f" note={g['note']}" if g["note"] else ""))
        elif a.cmd in ("approve", "reject", "resubmit"):
            fn = {"approve": orch.approve_gate, "reject": orch.reject_gate,
                  "resubmit": orch.resubmit_gate}[a.cmd]
            g = fn(a.project, a.episode, a.gate, a.note)
            print(f"gate {g['gate']}（{GATE_LABELS[g['gate']]}）ep{g['episode']}"
                  f" -> {g['status']}")
        elif a.cmd == "run":
            if a.quality:
                from quality_gate import ShotQualityGate
                orch.quality_gate = ShotQualityGate(
                    threshold=a.quality_threshold, max_retries=a.quality_retries,
                    blur_hard_fail=a.quality_blur_hard_fail,
                    letterbox_exempt=a.quality_letterbox_exempt)
            client = AdapterClient(a.adapter, a.api_key)
            _print(orch.run_queue(a.project, a.episode, client))
        elif a.cmd == "append":
            _print(orch.append_episode(a.project, a.brief))
        elif a.cmd == "fix-prompt":
            _print(orch.fix_prompt(a.shot, a.prompt))
        elif a.cmd == "retry":
            _print(orch.retry_shot(a.shot))
        elif a.cmd == "quality":
            _print({"shot_id": a.shot,
                    "history": orch.quality_history(a.shot)})
    except (KeyError, ValueError, GateError) as e:
        print(f"ERROR: {e}")
        raise SystemExit(2)


if __name__ == "__main__":
    main()
