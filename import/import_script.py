#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Generic import of an EXISTING script / storyboard into muse-canvas.

The workstation originally only broke down a one-sentence brief, plus a
dedicated importer for the short-video Space export. This fills the gap
Alejandro named on 2026-12-25 ("为什么不支持已有剧本分镜"): bring your own
script or shot table and it becomes episodes -> scenes -> shot queue,
ready for the four gates and batch generation. No generation happens here.

Accepted inputs (UTF-8; .txt/.md/.csv/.tsv/.json):
  1. Script text   第X集 / 第X场 headings, action paragraphs, 角色：台词 lines.
                   Each action paragraph (with following dialogue) = one shot.
  2. Storyboard    Markdown table, CSV/TSV, or JSON list of shot objects.
                   Columns recognised (CN or EN): 集/episode 场/scene
                   镜/shot 画面/visual/description 台词/dialogue
                   时长/duration/seconds 人物/character 提示词/prompt
                   状态/status (已生成/completed shots are never re-run).

Usage:
  python import/import_script.py my-script.md --dry-run     # parse preview
  python import/import_script.py my-script.md --title 我的剧
  python import/import_script.py shots.csv --data-dir D:\\MuseCanvas\\data\\muse-py

Idempotent: same file content + title updates the same project in place;
completed shots keep their status. Gates start pending (by design).
"""
import argparse
import csv
import hashlib
import io
import json
import re
import sqlite3
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GATES = ("script", "look", "storyboard", "release")

EP_RE = re.compile(r"^#*\s*第\s*(\d+)\s*集\b[:：]?\s*(.*)$")
SCENE_RE = re.compile(
    r"^#*\s*(?:第\s*(\d+)\s*场|【\s*场景\s*[:：]?\s*([^】]*)】|"
    r"(内景|外景|室内|室外)\s*[·・:：\-—]\s*(.+))[:：]?\s*(.*)$")
DIALOGUE_RE = re.compile(r"^([^\s：:，。！？、]{1,8})\s*[：:]\s*(.+)$")
SHOT_LINE_RE = re.compile(r"^[-*]?\s*(?:镜头|镜)\s*(\d+)\s*[：:.、]?\s*(.*)$")
DURATION_RE = re.compile(r"[（(]\s*(\d+(?:\.\d+)?)\s*(?:秒|s)\s*[)）]")

COLMAP = {
    "episode": ("集", "集数", "episode", "ep"), "scene": ("场", "场景", "scene"),
    "shot": ("镜", "镜头", "镜号", "shot", "shotno", "shot_no"),
    "visual": ("画面", "画面描述", "visual", "description", "desc"),
    "dialogue": ("台词", "对白", "dialogue", "line"),
    "seconds": ("时长", "秒", "duration", "durationsec", "seconds", "sec"),
    "character": ("人物", "角色", "character", "characters"),
    "prompt": ("提示词", "prompt", "prompt_override"),
    "status": ("状态", "status"),
    "camera": ("镜头语言", "机位", "camera"),
}


def _num(text, default=None):
    m = re.search(r"\d+(?:\.\d+)?", str(text or ""))
    return float(m.group()) if m else default


def _shot(ep, scene, visual, dialogue="", seconds=10, character="",
          prompt="", status="", camera=""):
    visual = (visual or "").strip()
    if not prompt:
        parts = [p for p in (f"镜头：{camera}" if camera else "", visual,
                             f"对白：{dialogue}" if dialogue else "") if p]
        prompt = "\n".join(parts)
    done = str(status).strip() in ("已生成", "完成", "done", "completed")
    return {"episode": int(ep or 1), "scene": (scene or "未命名场景").strip(),
            "visual": visual, "dialogue": (dialogue or "").strip(),
            "seconds": float(seconds or 10), "character": (character or "").strip(),
            "prompt": prompt.strip(), "done": done, "camera": camera or ""}


def parse_script(text):
    """Script text -> (title_hint, [shots])."""
    shots, title = [], ""
    ep, scene, pending = 1, "第1场", None

    def flush():
        nonlocal pending
        if pending and (pending["visual"] or pending["dialogue"]):
            shots.append(_shot(ep, scene, **pending))
        pending = None

    for raw in text.splitlines():
        line = raw.strip().strip("*")
        if not line or line.startswith(("---", "===")):
            continue
        m = EP_RE.match(line)
        if m:
            flush(); ep = int(m.group(1)); scene = "第1场"; continue
        m = SCENE_RE.match(line)
        if m:
            flush()
            scene = (f"第{m.group(1)}场" if m.group(1)
                     else (m.group(2) or f"{m.group(3)}·{m.group(4)}").strip())
            rest = (m.group(5) or "").strip()
            if rest:  # heading tail is location/time, not a shot
                scene = f"{scene} {rest}"
            continue
        if line.startswith("#"):
            if not title:
                title = line.lstrip("# ").strip()
            continue
        m = SHOT_LINE_RE.match(line)
        if m:
            flush()
            pending = {"visual": m.group(2), "dialogue": "", "character": ""}
            continue
        m = DIALOGUE_RE.match(line)
        if m and not re.search(r"[，。！？]$", m.group(1)):
            if pending is None:
                pending = {"visual": "", "dialogue": "", "character": ""}
            pending["dialogue"] = (pending["dialogue"] + " " + m.group(2)).strip()
            names = [n for n in pending["character"].split("、") if n]
            if m.group(1) not in names:
                names.append(m.group(1))
            pending["character"] = "、".join(names)
            continue
        # action paragraph: starts a new shot (dialogue lines attach after)
        flush()
        dur = DURATION_RE.search(line)
        pending = {"visual": DURATION_RE.sub("", line).strip(), "dialogue": "",
                   "character": "", "seconds": float(dur.group(1)) if dur else 10}
    flush()
    return title, shots


def _norm_row(row):
    out = {}
    for key, val in row.items():
        k = re.sub(r"[\s_]+", "", str(key or "")).lower()
        for field, aliases in COLMAP.items():
            if k in [re.sub(r"[\s_]+", "", a).lower() for a in aliases]:
                out[field] = val
    return out


def parse_table(text):
    """Markdown table / CSV / TSV / JSON list -> [shots] (empty if not a table)."""
    text = text.strip()
    rows = []
    if text.startswith(("[", "{")):
        try:
            data = json.loads(text)
            rows = data if isinstance(data, list) else data.get("shots", [])
        except json.JSONDecodeError:
            return []
    else:
        lines = [l for l in text.splitlines() if l.strip()]
        if lines and lines[0].count("|") >= 2:
            cells = [[c.strip() for c in l.strip().strip("|").split("|")]
                     for l in lines if not re.match(r"^[\|\s:\-]+$", l)]
            if len(cells) >= 2:
                rows = [dict(zip(cells[0], r)) for r in cells[1:]]
        elif lines and ("," in lines[0] or "\t" in lines[0]):
            delim = "\t" if "\t" in lines[0] else ","
            rows = list(csv.DictReader(io.StringIO(text), delimiter=delim))
    shots = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        r = _norm_row(row)
        if not (r.get("visual") or r.get("prompt")):
            continue
        shots.append(_shot(_num(r.get("episode"), 1), r.get("scene"),
                           r.get("visual") or r.get("prompt"), r.get("dialogue"),
                           _num(r.get("seconds"), 10), r.get("character"),
                           r.get("prompt") or "", r.get("status"), r.get("camera")))
    return shots


def parse_file(path):
    raw = Path(path).read_bytes()
    text = raw.decode("utf-8-sig")
    shots = parse_table(text)
    if shots:
        return Path(path).stem, shots, raw, "storyboard"
    title, shots = parse_script(text)
    return title or Path(path).stem, shots, raw, "script"


def import_script(path, data_dir, title=""):
    hint, shots, raw, kind = parse_file(path)
    title = title or hint
    if not shots:
        raise ValueError("没有解析出任何镜头：检查格式（剧本需有动作段落/台词行，"
                         "分镜表需有画面或提示词列）")
    data_dir = Path(data_dir); data_dir.mkdir(parents=True, exist_ok=True)
    now, sha = time.time(), hashlib.sha256(raw).hexdigest()
    source_key = f"script-file:{title}:{sha[:16]}"

    sys.path.insert(0, str(ROOT / "p3"))
    from orchestrator import SCHEMA
    db = sqlite3.connect(data_dir / "orchestrator.db"); db.row_factory = sqlite3.Row
    db.executescript(SCHEMA)
    db.execute("""CREATE TABLE IF NOT EXISTS import_records (
      source_key TEXT PRIMARY KEY, project_id INTEGER, source_title TEXT,
      export_sha256 TEXT, imported_at REAL, summary TEXT)""")
    row = db.execute("SELECT project_id FROM import_records WHERE source_key=?",
                     (source_key,)).fetchone()
    if row:
        pid = row[0]
        db.execute("UPDATE projects SET title=?, updated=? WHERE id=?", (title, now, pid))
    else:
        pid = db.execute(
            "INSERT INTO projects(title,brief,aspect,provider,created,updated)"
            " VALUES(?,?,'9:16','imported-script',?,?)",
            (title, f"导入自 {Path(path).name}（{kind}）", now, now)).lastrowid

    scene_ids, counters, per_scene = {}, {}, {}
    stats = {"shots": 0, "completed": 0, "ready": 0, "pending_binding": 0}
    for s in shots:
        key = (s["episode"], s["scene"])
        if key not in scene_ids:
            counters[s["episode"]] = counters.get(s["episode"], 0) + 1
            no = counters[s["episode"]]
            db.execute(
                "INSERT INTO scenes(project_id,episode,scene_no,heading,location,summary)"
                " VALUES(?,?,?,?,?,'') ON CONFLICT(project_id,episode,scene_no)"
                " DO UPDATE SET heading=excluded.heading, location=excluded.location",
                (pid, s["episode"], no, s["scene"], s["scene"]))
            scene_ids[key] = db.execute(
                "SELECT id FROM scenes WHERE project_id=? AND episode=? AND scene_no=?",
                (pid, s["episode"], no)).fetchone()[0]
        sid = scene_ids[key]
        per_scene[sid] = per_scene.get(sid, 0) + 1
        status = "completed" if s["done"] else ("ready" if s["prompt"] else "pending_binding")
        stats["shots"] += 1; stats[status] += 1
        db.execute(
            """INSERT INTO shots(project_id,episode,scene_id,shot_no,description,
                 dialogue,seconds,aspect,keywords,character_name,prompt_override,
                 status,idempotency_key,created,updated)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(project_id,episode,scene_id,shot_no) DO UPDATE SET
                 description=excluded.description, dialogue=excluded.dialogue,
                 seconds=excluded.seconds, character_name=excluded.character_name,
                 prompt_override=excluded.prompt_override,
                 status=CASE WHEN shots.status='completed' THEN 'completed'
                             ELSE excluded.status END,
                 updated=excluded.updated""",
            (pid, s["episode"], sid, per_scene[sid], s["visual"], s["dialogue"],
             s["seconds"], "9:16", s["camera"], s["character"], s["prompt"],
             status, f"import:{source_key}:{stats['shots']}", now, now))
    episodes = sorted({s["episode"] for s in shots})
    for ep in episodes:
        for g in GATES:
            db.execute("INSERT OR IGNORE INTO gates(project_id,episode,gate,status)"
                       " VALUES(?,?,?,'pending')", (pid, ep, g))
    summary = {"project_id": pid, "title": title, "kind": kind,
               "episodes": episodes, "scenes": len(scene_ids), **stats}
    db.execute("INSERT INTO import_records VALUES(?,?,?,?,?,?)"
               " ON CONFLICT(source_key) DO UPDATE SET imported_at=excluded.imported_at,"
               " summary=excluded.summary",
               (source_key, pid, title, sha, now, json.dumps(summary, ensure_ascii=False)))
    db.commit(); db.close()
    # keep the source file beside the data for provenance
    out = data_dir / "imported" / re.sub(r"[\\/:*?\"<>|]", "_", title)
    out.mkdir(parents=True, exist_ok=True)
    (out / Path(path).name).write_bytes(raw)
    summary["files_dir"] = str(out)
    return summary


def main():
    ap = argparse.ArgumentParser(description="Import existing script/storyboard")
    ap.add_argument("file")
    ap.add_argument("--title", default="")
    ap.add_argument("--data-dir", default=str(ROOT / "data" / "muse-py"))
    ap.add_argument("--dry-run", action="store_true", help="只解析预览，不写库")
    args = ap.parse_args()
    if args.dry_run:
        hint, shots, _, kind = parse_file(args.file)
        print(json.dumps({"title": args.title or hint, "kind": kind,
                          "episodes": sorted({s["episode"] for s in shots}),
                          "scenes": len({(s["episode"], s["scene"]) for s in shots}),
                          "shots": len(shots),
                          "preview": shots[:3]}, ensure_ascii=False, indent=2))
        return
    print(json.dumps(import_script(args.file, args.data_dir, args.title),
                     ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
