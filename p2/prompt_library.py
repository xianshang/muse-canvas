#!/usr/bin/env python3
"""P2 local prompt library + character look (定妆) assets.

Zero-dependency (stdlib sqlite3). Fields align with the 视频提示词案例库
Space template. Reference-image requirement is three-state and taken
strictly from the source entry: none (纯提示词) / required / optional.
"""
import argparse
import hashlib
import json
import re
import sqlite3
import time
from pathlib import Path

HERE = Path(__file__).parent
DEFAULT_DB = HERE / "data" / "prompt_library.db"

REF_NONE, REF_REQUIRED, REF_OPTIONAL = "none", "required", "optional"
# 前四个来自 Space 快照；后三个来自工作台（infinite-canvas-studio）提示词总库，
# 由 import_studio_library.py 原样保留来源类型。
ORIGINS = ("self_built", "auto_collected", "builtin_template", "local",
           "awesome_muse_v2", "awesome_muse_prompts", "muse_space")
SIZE_BY_ASPECT = {"9:16": "720x1280", "16:9": "1280x720", "1:1": "1024x1024",
                  "4:3": "1024x768", "3:4": "768x1024", "21:9": "1280x544"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  origin_type TEXT NOT NULL,          -- 见 ORIGINS：Space 快照四类 + 工作台三类
  external_id TEXT,                   -- id/code in the source Space (MY091/AU005/MV065...)
  title TEXT NOT NULL,
  category TEXT DEFAULT '',
  tags TEXT DEFAULT '',               -- space-separated, as in the Space
  aspect TEXT DEFAULT '',
  duration_text TEXT DEFAULT '',
  duration_seconds REAL,
  language TEXT DEFAULT '',
  ref_requirement TEXT NOT NULL DEFAULT 'none',  -- none/required/optional
  prompt TEXT NOT NULL,
  negative TEXT DEFAULT '',
  note TEXT DEFAULT '',
  source TEXT DEFAULT '',             -- platform/creator text from the note
  source_url TEXT DEFAULT '',
  provenance_type TEXT DEFAULT 'unknown', -- creator_original/adapted_template/reverse_engineered/auto_generated/builtin_template/unknown
  provenance_basis TEXT DEFAULT '',
  content_hash TEXT UNIQUE NOT NULL,
  source_created_at TEXT DEFAULT '',
  imported_at REAL,
  tested INTEGER DEFAULT 0,
  test_score REAL,
  test_asset_id TEXT DEFAULT '',
  test_note TEXT DEFAULT '',
  test_at REAL
);
CREATE TABLE IF NOT EXISTS prompt_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prompt_id INTEGER NOT NULL REFERENCES prompts(id),
  score REAL, asset_id TEXT DEFAULT '', note TEXT DEFAULT '',
  method TEXT DEFAULT '',             -- pure_prompt / with_reference / ...
  created REAL
);
CREATE TABLE IF NOT EXISTS characters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  description TEXT DEFAULT '',
  created REAL
);
CREATE TABLE IF NOT EXISTS look_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id INTEGER NOT NULL REFERENCES characters(id),
  version INTEGER NOT NULL,
  asset_id TEXT NOT NULL,             -- asset id in p1 asset library
  costume TEXT DEFAULT '',
  hairstyle TEXT DEFAULT '',
  note TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'locked',  -- locked / superseded
  created REAL,
  UNIQUE(character_id, version)
);
CREATE TABLE IF NOT EXISTS character_prompts (
  character_id INTEGER NOT NULL REFERENCES characters(id),
  prompt_id INTEGER NOT NULL REFERENCES prompts(id),
  PRIMARY KEY (character_id, prompt_id)
);
"""


def parse_duration_seconds(text):
    m = re.search(r"(\d+(?:\.\d+)?)\s*秒", text or "")
    return float(m.group(1)) if m else None


def extract_url(note):
    m = re.search(r"https?://\S+", note or "")
    return m.group(0).rstrip("）)。，,") if m else ""


def classify_provenance(origin_type, note):
    """Heuristic from the entry's own note; basis kept for audit."""
    note = note or ""
    if origin_type == "auto_collected":
        return "auto_generated", "自动采集条目"
    if origin_type == "builtin_template":
        return "builtin_template", "Space 内置模板"
    if "反推" in note:
        return "reverse_engineered", "备注含「反推」"
    if re.search(r"改写|改编|基于.+整理|整理改写|模板", note):
        return "adapted_template", "备注含改写/改编/模板字样"
    if re.search(r"原提示词|提示词原文|完整提示词|忠实节选|原文", note):
        return "creator_original", "备注标明原文/原提示词（节选亦属原文摘录）"
    return "unknown", "备注未标明出处类型"


def ref_requirement_of(entry):
    """Three-state, strictly from source: needsRef flag + explicit optional wording."""
    if entry.get("needsRef"):
        return REF_REQUIRED
    note = entry.get("note", "")
    if "可选建议" in note or "可选" in note and "没有投喂" in note:
        return REF_OPTIONAL
    return REF_NONE


def normalize_entry(entry, origin_type, external_prefix=""):
    note = entry.get("note", "") or ""
    prov, basis = classify_provenance(origin_type, note)
    if entry.get("external_id"):
        ext = str(entry["external_id"])
    else:
        raw = entry.get("code") or entry.get("id")
        ext = f"{external_prefix}{raw}" if raw is not None and external_prefix else (
            str(raw) if raw is not None else "")
    rec = {
        "origin_type": origin_type,
        "external_id": ext,
        "title": entry.get("title", "").strip(),
        "category": entry.get("category", "") or "",
        "tags": entry.get("tags", "") or "",
        "aspect": entry.get("aspect", "") or "",
        "duration_text": entry.get("duration", "") or "",
        "duration_seconds": parse_duration_seconds(entry.get("duration", "")),
        "language": entry.get("language", "") or "",
        "ref_requirement": entry.get("ref_requirement") or ref_requirement_of(entry),
        "prompt": (entry.get("prompt", "") or "").strip(),
        "negative": entry.get("negative", "") or "",
        "note": note,
        "source": entry.get("source", "") or _source_text(note),
        "source_url": extract_url(note),
        "provenance_type": prov,
        "provenance_basis": basis,
        "source_created_at": entry.get("createdAt", "") or "",
    }
    rec["content_hash"] = hashlib.sha256(
        (rec["title"] + "\n" + rec["prompt"]).encode("utf-8")).hexdigest()
    return rec


def _source_text(note):
    m = re.match(r"来源([^。\n]{1,60})", note or "")
    return m.group(1).strip() if m else ""


class PromptLibrary:
    def __init__(self, db_path=DEFAULT_DB):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.db_path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self.db.commit()

    # ---------- import ----------
    def import_records(self, records):
        """Idempotent: dedupe by content_hash (title+prompt)."""
        added = skipped = 0
        by_origin = {}
        for rec in records:
            cur = self.db.execute(
                """INSERT OR IGNORE INTO prompts
                   (origin_type,external_id,title,category,tags,aspect,duration_text,
                    duration_seconds,language,ref_requirement,prompt,negative,note,
                    source,source_url,provenance_type,provenance_basis,content_hash,
                    source_created_at,imported_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (rec["origin_type"], rec["external_id"], rec["title"], rec["category"],
                 rec["tags"], rec["aspect"], rec["duration_text"], rec["duration_seconds"],
                 rec["language"], rec["ref_requirement"], rec["prompt"], rec["negative"],
                 rec["note"], rec["source"], rec["source_url"], rec["provenance_type"],
                 rec["provenance_basis"], rec["content_hash"], rec["source_created_at"],
                 time.time()))
            o = by_origin.setdefault(rec["origin_type"], {"added": 0, "skipped": 0})
            if cur.rowcount:
                added += 1; o["added"] += 1
            else:
                skipped += 1; o["skipped"] += 1
        self.db.commit()
        return {"added": added, "skipped_duplicates": skipped, "by_origin": by_origin,
                "total_in_db": self.count()}

    def import_snapshot(self, snapshot_path):
        data = json.loads(Path(snapshot_path).read_text(encoding="utf-8"))
        records = []
        for e in data.get("userPrompts", []):
            records.append(normalize_entry(e, "self_built", "MY"))
        for e in data.get("autoPrompts", []):
            records.append(normalize_entry(e, "auto_collected", "AU"))
        for e in data.get("builtinPrompts", []):
            records.append(normalize_entry(e, "builtin_template", "MV"))
        return self.import_records(records)

    # ---------- query ----------
    def count(self, origin_type=None):
        if origin_type:
            return self.db.execute("SELECT COUNT(*) FROM prompts WHERE origin_type=?",
                                   (origin_type,)).fetchone()[0]
        return self.db.execute("SELECT COUNT(*) FROM prompts").fetchone()[0]

    def stats(self):
        out = {"total": self.count()}
        for o in ORIGINS:
            out[o] = self.count(o)
        out["by_ref_requirement"] = dict(self.db.execute(
            "SELECT ref_requirement, COUNT(*) FROM prompts GROUP BY 1").fetchall())
        out["by_provenance"] = dict(self.db.execute(
            "SELECT provenance_type, COUNT(*) FROM prompts GROUP BY 1").fetchall())
        out["tested"] = self.db.execute(
            "SELECT COUNT(*) FROM prompts WHERE tested=1").fetchone()[0]
        return out

    def search(self, keyword="", category="", tag="", ref_requirement="",
               max_seconds=None, min_seconds=None, origin_type="", limit=50):
        q = "SELECT * FROM prompts WHERE 1=1"
        args = []
        if keyword:
            q += " AND (title LIKE ? OR prompt LIKE ? OR tags LIKE ? OR note LIKE ?)"
            args += [f"%{keyword}%"] * 4
        if category:
            q += " AND category=?"; args.append(category)
        if tag:
            q += " AND (' '||tags||' ') LIKE ?"; args.append(f"% {tag} %")
        if ref_requirement:
            q += " AND ref_requirement=?"; args.append(ref_requirement)
        if origin_type:
            q += " AND origin_type=?"; args.append(origin_type)
        if max_seconds is not None:
            q += " AND duration_seconds IS NOT NULL AND duration_seconds<=?"
            args.append(max_seconds)
        if min_seconds is not None:
            q += " AND duration_seconds IS NOT NULL AND duration_seconds>=?"
            args.append(min_seconds)
        q += " ORDER BY origin_type, external_id LIMIT ?"; args.append(limit)
        return [dict(r) for r in self.db.execute(q, args).fetchall()]

    def get(self, prompt_id):
        row = self.db.execute("SELECT * FROM prompts WHERE id=?", (prompt_id,)).fetchone()
        return dict(row) if row else None

    def get_by_title(self, title):
        row = self.db.execute("SELECT * FROM prompts WHERE title=?", (title,)).fetchone()
        return dict(row) if row else None

    # ---------- instantiate ----------
    def instantiate(self, prompt_id, reference_asset_ids=None, seconds=None,
                    model="muse-video-2.0"):
        """Turn an entry into P0-contract video task params.

        Pure-prompt entries never get a reference image added; entries that
        require one fail loudly without a bound asset id.
        """
        p = self.get(prompt_id)
        if not p:
            raise KeyError(f"prompt id {prompt_id} not found")
        refs = list(reference_asset_ids or [])
        warnings = []
        req = p["ref_requirement"]
        if req == REF_NONE and refs:
            raise ValueError(
                f"「{p['title']}」是纯提示词条目（来源标注无需参考图），"
                "实例化拒绝自动加参考图；如确要变体测试请新建条目并标注。")
        if req == REF_REQUIRED and not refs:
            raise ValueError(
                f"「{p['title']}」需要参考图，必须绑定资产ID（--ref-asset），"
                "缺失不静默降级为纯提示词。")
        secs = seconds if seconds is not None else p["duration_seconds"]
        if secs is None:
            raise ValueError(
                f"「{p['title']}」时长未注明（{p['duration_text'] or '空'}），"
                "实例化需显式给 --seconds。")
        if secs > 30:
            warnings.append(f"时长 {secs}s 超出契约上限 30s，已收紧到 30s")
            secs = 30
        if secs < 4:
            warnings.append(f"时长 {secs}s 低于契约下限 4s，已收紧到 4s")
            secs = 4
        task = {
            "model": model,
            "prompt": p["prompt"],
            "negative_prompt": p["negative"],
            "seconds": secs,
            "ratio": p["aspect"],
            "size": SIZE_BY_ASPECT.get(p["aspect"], ""),
            "x_prompt_library": {
                "prompt_id": p["id"], "title": p["title"],
                "origin_type": p["origin_type"], "external_id": p["external_id"],
                "ref_requirement": req,
                "provenance_type": p["provenance_type"],
                "source_url": p["source_url"],
            },
        }
        if refs:
            task["input_reference"] = refs[0]
            task["x_reference_asset_ids"] = refs
            if req == REF_OPTIONAL:
                task["x_reference_note"] = "来源标注参考图为可选建议，本次显式绑定"
        elif req == REF_OPTIONAL:
            task["x_reference_note"] = "来源标注参考图为可选建议，本次按纯提示词生成"
        if warnings:
            task["x_warnings"] = warnings
        return task

    # ---------- test writeback ----------
    def record_test(self, prompt_id, score=None, asset_id="", note="", method=""):
        if not self.get(prompt_id):
            raise KeyError(f"prompt id {prompt_id} not found")
        now = time.time()
        self.db.execute(
            "INSERT INTO prompt_tests (prompt_id,score,asset_id,note,method,created)"
            " VALUES (?,?,?,?,?,?)", (prompt_id, score, asset_id, note, method, now))
        self.db.execute(
            "UPDATE prompts SET tested=1, test_score=?, test_asset_id=?,"
            " test_note=?, test_at=? WHERE id=?",
            (score, asset_id, note, now, prompt_id))
        self.db.commit()
        return self.get(prompt_id)

    # ---------- character looks （定妆） ----------
    def create_character(self, name, description=""):
        cur = self.db.execute(
            "INSERT OR IGNORE INTO characters (name,description,created) VALUES (?,?,?)",
            (name, description, time.time()))
        self.db.commit()
        row = self.db.execute("SELECT * FROM characters WHERE name=?", (name,)).fetchone()
        return dict(row) | {"created_new": bool(cur.rowcount)}

    def _character(self, name):
        row = self.db.execute("SELECT * FROM characters WHERE name=?", (name,)).fetchone()
        if not row:
            raise KeyError(f"character {name} not found")
        return dict(row)

    def lock_look(self, character_name, asset_id, costume="", hairstyle="", note=""):
        """First lock = v1. Locking again is an explicit version switch."""
        ch = self.create_character(character_name)
        cur_max = self.db.execute(
            "SELECT MAX(version) FROM look_versions WHERE character_id=?",
            (ch["id"],)).fetchone()[0] or 0
        self.db.execute(
            "UPDATE look_versions SET status='superseded'"
            " WHERE character_id=? AND status='locked'", (ch["id"],))
        version = cur_max + 1
        self.db.execute(
            "INSERT INTO look_versions (character_id,version,asset_id,costume,"
            "hairstyle,note,status,created) VALUES (?,?,?,?,?,?,'locked',?)",
            (ch["id"], version, asset_id, costume, hairstyle, note, time.time()))
        self.db.commit()
        return self.get_locked_look(character_name)

    def get_locked_look(self, character_name):
        ch = self._character(character_name)
        row = self.db.execute(
            "SELECT * FROM look_versions WHERE character_id=? AND status='locked'",
            (ch["id"],)).fetchone()
        if not row:
            return {"character": ch["name"], "locked": None}
        return {"character": ch["name"], "locked": dict(row)}

    def look_history(self, character_name):
        ch = self._character(character_name)
        return [dict(r) for r in self.db.execute(
            "SELECT * FROM look_versions WHERE character_id=? ORDER BY version",
            (ch["id"],)).fetchall()]

    def link_character_prompt(self, character_name, prompt_id):
        ch = self._character(character_name)
        if not self.get(prompt_id):
            raise KeyError(f"prompt id {prompt_id} not found")
        self.db.execute(
            "INSERT OR IGNORE INTO character_prompts VALUES (?,?)", (ch["id"], prompt_id))
        self.db.commit()
        return {"character": character_name, "prompt_id": prompt_id, "linked": True}

    def list_characters(self):
        out = []
        for r in self.db.execute("SELECT * FROM characters ORDER BY id").fetchall():
            ch = dict(r)
            ch["locked_look"] = self.get_locked_look(ch["name"])["locked"]
            ch["linked_prompt_ids"] = [x[0] for x in self.db.execute(
                "SELECT prompt_id FROM character_prompts WHERE character_id=?",
                (ch["id"],)).fetchall()]
            out.append(ch)
        return out


def _print(obj):
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def main():
    ap = argparse.ArgumentParser(description="P2 本地提示词库 + 定妆资产")
    ap.add_argument("--db", default=str(DEFAULT_DB))
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("import-snapshot"); p.add_argument("path")
    sub.add_parser("stats")
    p = sub.add_parser("list"); p.add_argument("--limit", type=int, default=20)
    p.add_argument("--origin", default="")
    p = sub.add_parser("search"); p.add_argument("keyword", nargs="?", default="")
    p.add_argument("--category", default=""); p.add_argument("--tag", default="")
    p.add_argument("--origin", default="")
    p.add_argument("--ref", default="", choices=["", "none", "required", "optional"])
    p.add_argument("--max-seconds", type=float); p.add_argument("--min-seconds", type=float)
    p.add_argument("--limit", type=int, default=20)
    p = sub.add_parser("show"); p.add_argument("id", type=int)
    p = sub.add_parser("instantiate"); p.add_argument("id", type=int)
    p.add_argument("--ref-asset", action="append", default=[])
    p.add_argument("--seconds", type=float)
    p = sub.add_parser("record-test"); p.add_argument("id", type=int)
    p.add_argument("--score", type=float); p.add_argument("--asset-id", default="")
    p.add_argument("--note", default=""); p.add_argument("--method", default="")
    p = sub.add_parser("look-lock"); p.add_argument("character"); p.add_argument("asset_id")
    p.add_argument("--costume", default=""); p.add_argument("--hairstyle", default="")
    p.add_argument("--note", default="")
    p = sub.add_parser("look-show"); p.add_argument("character")
    p = sub.add_parser("look-history"); p.add_argument("character")
    p = sub.add_parser("look-link"); p.add_argument("character"); p.add_argument("prompt_id", type=int)
    sub.add_parser("look-list")
    a = ap.parse_args()
    lib = PromptLibrary(a.db)
    try:
        if a.cmd == "import-snapshot":
            _print(lib.import_snapshot(a.path))
        elif a.cmd == "stats":
            _print(lib.stats())
        elif a.cmd == "list":
            rows = lib.search(origin_type=a.origin, limit=a.limit)
            for r in rows:
                print(f"#{r['id']} [{r['origin_type']}/{r['external_id']}] {r['title']}"
                      f" | {r['category']} | {r['aspect']} {r['duration_text']}"
                      f" | ref={r['ref_requirement']}")
        elif a.cmd == "search":
            rows = lib.search(a.keyword, a.category, a.tag, a.ref,
                              a.max_seconds, a.min_seconds, origin_type=a.origin,
                              limit=a.limit)
            for r in rows:
                print(f"#{r['id']} [{r['origin_type']}/{r['external_id']}] {r['title']}"
                      f" | {r['category']} | {r['aspect']} {r['duration_text']}"
                      f" | ref={r['ref_requirement']} | tags={r['tags']}")
            print(f"-- {len(rows)} 条")
        elif a.cmd == "show":
            _print(lib.get(a.id))
        elif a.cmd == "instantiate":
            _print(lib.instantiate(a.id, a.ref_asset, a.seconds))
        elif a.cmd == "record-test":
            _print(lib.record_test(a.id, a.score, a.asset_id, a.note, a.method))
        elif a.cmd == "look-lock":
            _print(lib.lock_look(a.character, a.asset_id, a.costume, a.hairstyle, a.note))
        elif a.cmd == "look-show":
            _print(lib.get_locked_look(a.character))
        elif a.cmd == "look-history":
            _print(lib.look_history(a.character))
        elif a.cmd == "look-link":
            _print(lib.link_character_prompt(a.character, a.prompt_id))
        elif a.cmd == "look-list":
            _print(lib.list_characters())
    except (KeyError, ValueError) as e:
        print(f"ERROR: {e}")
        raise SystemExit(2)


if __name__ == "__main__":
    main()
