#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Import a short-video Space project export into muse-canvas local data.

Zero-dependency, UTF-8 safe. Reads project-export.json (getproject output)
and writes into the workstation data dir (default: <repo>/data/muse-py):
  orchestrator.db  project / scenes / shots / gates (+ import_records)
  features.db      scene cards
  prompt_library.db characters + locked look versions (created if absent)
  imported/<title>/ outlines, prompt packs, covers/assets/videos manifest,
                    and a full copy of the export for provenance.

Idempotent: re-running updates the same project/shots instead of duplicating.
Shot status mapping: 已生成 -> completed (never re-run), else ready (queued).
Binary files (videos, look/scene images) are NOT in the export; only their
references (fileName/fileUrl) are preserved in the manifest.
"""
import argparse
import hashlib
import json
import re
import sqlite3
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GATES = ("script", "look", "storyboard", "release")


def ep_no(text, default=1):
    m = re.search(r"第\s*(\d+)\s*集", text or "")
    return int(m.group(1)) if m else default


def shot_no(text, fallback):
    m = re.search(r"(\d+)\s*$", str(text or ""))
    return int(m.group(1)) if m else fallback


def ensure_orch_schema(db):
    sys.path.insert(0, str(ROOT / "p3"))
    from orchestrator import SCHEMA
    db.executescript(SCHEMA)
    db.execute("""CREATE TABLE IF NOT EXISTS import_records (
      source_key TEXT PRIMARY KEY, project_id INTEGER, source_title TEXT,
      export_sha256 TEXT, imported_at REAL, summary TEXT)""")


def ensure_features_schema(db):
    sys.path.insert(0, str(ROOT / "features"))
    import features as feat
    db.executescript(feat.SCHEMA)


def ensure_prompt_schema(db):
    sys.path.insert(0, str(ROOT / "p2"))
    import prompt_library as pl
    db.executescript(pl.SCHEMA)


def compose_prompt(shot):
    if (shot.get("prompt") or "").strip():
        return shot["prompt"].strip()
    parts = []
    if shot.get("scene"):
        parts.append(f"场景：{shot['scene']}")
    if shot.get("camera"):
        parts.append(f"镜头：{shot['camera']}")
    if shot.get("visual"):
        parts.append(shot["visual"])
    if shot.get("dialogue"):
        parts.append(f"对白：{shot['dialogue']}")
    if shot.get("lipSync"):
        parts.append(f"口型：{shot['lipSync']}")
    return "\n".join(parts)


def import_project(export_path, data_dir):
    raw = Path(export_path).read_bytes()
    data = json.loads(raw.decode("utf-8"))
    proj = data.get("project") or {}
    title = proj.get("title") or "未命名项目"
    data_dir = Path(data_dir)
    data_dir.mkdir(parents=True, exist_ok=True)
    now = time.time()
    sha = hashlib.sha256(raw).hexdigest()
    source_key = f"short-video-space:{proj.get('id')}:{title}"

    orch = sqlite3.connect(data_dir / "orchestrator.db")
    orch.row_factory = sqlite3.Row
    ensure_orch_schema(orch)

    brief = proj.get("logline") or ""
    row = orch.execute("SELECT project_id FROM import_records WHERE source_key=?",
                       (source_key,)).fetchone()
    if row:
        pid = row[0]
        orch.execute("UPDATE projects SET title=?, brief=?, updated=? WHERE id=?",
                     (title, brief, now, pid))
    else:
        cur = orch.execute(
            "INSERT INTO projects(title,brief,aspect,provider,created,updated)"
            " VALUES(?,?,'9:16','imported',?,?)", (title, brief, now, now))
        pid = cur.lastrowid

    char_names = [c.get("name", "") for c in data.get("characters", []) if c.get("name")]

    # scenes: unique (episode, scene heading) in first-seen order
    scene_ids = {}
    counters = {}
    for s in data.get("shots", []):
        ep = ep_no(s.get("episode"))
        heading = s.get("scene") or "未命名场景"
        key = (ep, heading)
        if key in scene_ids:
            continue
        counters[ep] = counters.get(ep, 0) + 1
        no = counters[ep]
        orch.execute(
            "INSERT INTO scenes(project_id,episode,scene_no,heading,location,summary)"
            " VALUES(?,?,?,?,?,?) ON CONFLICT(project_id,episode,scene_no)"
            " DO UPDATE SET heading=excluded.heading, location=excluded.location",
            (pid, ep, no, heading, heading, ""))
        scene_ids[key] = orch.execute(
            "SELECT id FROM scenes WHERE project_id=? AND episode=? AND scene_no=?",
            (pid, ep, no)).fetchone()[0]

    stats = {"shots": 0, "completed": 0, "ready": 0}
    per_ep_seen = {}
    for idx, s in enumerate(data.get("shots", []), 1):
        ep = ep_no(s.get("episode"))
        sid = scene_ids[(ep, s.get("scene") or "未命名场景")]
        # shot_no must be unique within (project,episode,scene); source shotNo
        # may repeat across scenes, so fall back to a per-scene sequence.
        want = shot_no(s.get("shotNo"), idx)
        used = per_ep_seen.setdefault((ep, sid), set())
        no = want
        while no in used:
            no += 1000
        used.add(no)
        done = (s.get("status") or "") in ("已生成", "done", "completed")
        status = "completed" if done else "ready"
        stats["shots"] += 1
        stats["completed" if done else "ready"] += 1
        chars = "、".join(n for n in char_names
                           if n and n in (s.get("visual") or "") + (s.get("dialogue") or ""))
        orch.execute(
            """INSERT INTO shots(project_id,episode,scene_id,shot_no,description,
                 dialogue,seconds,aspect,keywords,character_name,prompt_override,
                 status,idempotency_key,created,updated)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(project_id,episode,scene_id,shot_no) DO UPDATE SET
                 description=excluded.description, dialogue=excluded.dialogue,
                 seconds=excluded.seconds, keywords=excluded.keywords,
                 character_name=excluded.character_name,
                 prompt_override=excluded.prompt_override,
                 status=CASE WHEN shots.status='completed' THEN 'completed'
                             ELSE excluded.status END,
                 updated=excluded.updated""",
            (pid, ep, sid, no, s.get("visual") or "", s.get("dialogue") or "",
             float(s.get("durationSec") or 10), "9:16",
             f"{s.get('scene','')} {s.get('camera','')}".strip(), chars,
             compose_prompt(s), status,
             f"import:{source_key}:shot:{s.get('id')}", now, now))

    episodes = sorted({ep_no(o.get("episode")) for o in data.get("outlines", [])}
                      | {ep_no(s.get("episode")) for s in data.get("shots", [])})
    for ep in episodes:
        for g in GATES:
            orch.execute("INSERT OR IGNORE INTO gates(project_id,episode,gate,status)"
                         " VALUES(?,?,?,'pending')", (pid, ep, g))

    summary = {"project_id": pid, "title": title, "episodes": episodes,
               "outlines": len(data.get("outlines", [])),
               "prompt_packs": len(data.get("promptPacks", [])),
               "characters": len(data.get("characters", [])),
               "scene_cards": len(data.get("sceneCards", [])),
               "videos_ref": len(data.get("videos", [])),
               "assets_ref": len(data.get("assets", [])), **stats}
    orch.execute(
        "INSERT INTO import_records VALUES(?,?,?,?,?,?)"
        " ON CONFLICT(source_key) DO UPDATE SET export_sha256=excluded.export_sha256,"
        " imported_at=excluded.imported_at, summary=excluded.summary",
        (source_key, pid, title, sha, now, json.dumps(summary, ensure_ascii=False)))
    orch.commit()
    orch.close()

    # characters -> prompt_library.db (locked look versions, image = reference)
    pdb = sqlite3.connect(data_dir / "prompt_library.db")
    ensure_prompt_schema(pdb)
    for c in data.get("characters", []):
        desc = "\n".join(x for x in [c.get("description"), c.get("age"),
                                     c.get("face"), c.get("hair"), c.get("body"),
                                     c.get("outfit"), c.get("temperament"),
                                     c.get("voiceDesc")] if x)
        pdb.execute("INSERT INTO characters(name,description,created) VALUES(?,?,?)"
                    " ON CONFLICT(name) DO UPDATE SET description=excluded.description",
                    (c.get("name"), desc, now))
        cid = pdb.execute("SELECT id FROM characters WHERE name=?",
                          (c.get("name"),)).fetchone()[0]
        ver = int(c.get("lockedVersion") or 1)
        ref = c.get("imageUrl") or c.get("code") or ""
        pdb.execute(
            "INSERT INTO look_versions(character_id,version,asset_id,costume,hairstyle,note,status,created)"
            " VALUES(?,?,?,?,?,?,'locked',?)"
            " ON CONFLICT(character_id,version) DO UPDATE SET asset_id=excluded.asset_id,"
            " note=excluded.note, status='locked'",
            (cid, ver, ref, c.get("outfit") or "", c.get("hair") or "",
             f"导入自短视频空间 {c.get('code','')} lockedFrom={c.get('lockedFrom','')}"
             "（定妆图二进制未随导出，仅保留引用）", now))
    pdb.commit()
    pdb.close()

    # scene cards -> features.db
    fdb = sqlite3.connect(data_dir / "features.db")
    ensure_features_schema(fdb)
    for sc in data.get("sceneCards", []):
        name = f"{sc.get('code','')} {sc.get('name','')}".strip()
        fdb.execute(
            "INSERT INTO scene_cards(name,location,lighting,mood,description,created)"
            " VALUES(?,?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET"
            " location=excluded.location, lighting=excluded.lighting,"
            " mood=excluded.mood, description=excluded.description",
            (name, sc.get("layout") or "", sc.get("lighting") or "",
             sc.get("colorTemp") or "", sc.get("description") or "", now))
        sid = fdb.execute("SELECT id FROM scene_cards WHERE name=?", (name,)).fetchone()[0]
        fdb.execute(
            "INSERT INTO scene_versions(scene_id,version,asset_id,note,status,created)"
            " VALUES(?,1,?,?,'locked',?)"
            " ON CONFLICT(scene_id,version) DO UPDATE SET asset_id=excluded.asset_id",
            (sid, sc.get("imageUrl") or "", "导入自短视频空间（定场图二进制未随导出，仅保留引用）", now))
    fdb.commit()
    fdb.close()

    # preserve outlines / prompt packs / manifest as UTF-8 files
    out = data_dir / "imported" / re.sub(r"[\\/:*?\"<>|]", "_", title)
    out.mkdir(parents=True, exist_ok=True)
    (out / "project-export.json").write_bytes(raw)
    for o in data.get("outlines", []):
        tag = f"ep{ep_no(o.get('episode'))}" if "集" in (o.get("episode") or "") else "series"
        (out / f"outline-{tag}.md").write_text(
            f"# {o.get('title','')}\n\n{o.get('body','')}\n", encoding="utf-8")
    for p in data.get("promptPacks", []):
        (out / f"prompt-pack-ep{ep_no(p.get('episode'))}.md").write_text(
            f"# {p.get('title','')}\n\n{p.get('body','')}\n", encoding="utf-8")
    manifest = {k: data.get(k, []) for k in ("covers", "assets", "videos", "musicItems", "audioTracks")}
    (out / "media-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    summary["files_dir"] = str(out)
    return summary


def main():
    ap = argparse.ArgumentParser(description="Import short-video Space project export")
    ap.add_argument("export", nargs="?", default=str(Path(__file__).parent / "project-export.json"))
    ap.add_argument("--data-dir", default=str(ROOT / "data" / "muse-py"))
    args = ap.parse_args()
    print(json.dumps(import_project(args.export, args.data_dir),
                     ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
