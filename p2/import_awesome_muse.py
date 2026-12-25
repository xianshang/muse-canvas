#!/usr/bin/env python3
"""Import awesome-muse-video-2-prompts cases into the local prompt library.

Data source: https://github.com/xianyu110/awesome-muse-video-2-prompts
(unofficial community collection whose repository is MIT licensed). The
collection's MIT license does not grant rights to individual prompts, images
or videos; those remain with their original authors and upstream repositories.
The script accepts either a local cases.json path or an http(s) raw URL and
writes into the workbench `prompt_library` SQLite table with origin_type =
`awesome_muse_v2`.

Idempotent by (origin_type, external_id): re-running never creates duplicates
and never touches rows from other origins.
"""
import argparse
import json
import re
import sqlite3
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ORIGIN = "awesome_muse_v2"
DEFAULT_REMOTE = "https://raw.githubusercontent.com/xianyu110/awesome-muse-video-2-prompts/main/data/cases.json"
SOURCE_REPO_URL = "https://github.com/xianyu110/awesome-muse-video-2-prompts"
PLACEHOLDER_RE = re.compile(r"@image\s*\d+|\[图\s*\d+\]|@图\s*\d+", re.IGNORECASE)

COLUMN_MIGRATIONS = [
    ("external_id", "TEXT NOT NULL DEFAULT ''"),
    ("origin_type", "TEXT NOT NULL DEFAULT 'muse_space'"),
    ("author_name", "TEXT NOT NULL DEFAULT ''"),
    ("author_url", "TEXT NOT NULL DEFAULT ''"),
    ("original_url", "TEXT NOT NULL DEFAULT ''"),
    ("source_repo", "TEXT NOT NULL DEFAULT ''"),
    ("poster_url", "TEXT NOT NULL DEFAULT ''"),
    ("video_url", "TEXT NOT NULL DEFAULT ''"),
]


def default_db_path():
    """Locate the workbench studio.sqlite for both repo layouts."""
    here = Path(__file__).resolve()
    for base in [here.parent, *here.parents]:
        if (base / "canvas-studio").is_dir():
            return base / "canvas-studio" / "data" / "studio.sqlite"
        if (base / "data" / "studio.sqlite").exists():
            return base / "data" / "studio.sqlite"
        if base.name == "muse-backend" and (base.parent / "data").is_dir():
            return base.parent / "data" / "studio.sqlite"
    return Path.cwd() / "data" / "studio.sqlite"


def load_cases(source):
    """Read cases.json from a local path or an http(s) URL."""
    if source.startswith(("http://", "https://")):
        req = urllib.request.Request(source, headers={"User-Agent": "muse-canvas-workbench/1.0"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
    else:
        raw = Path(source).read_text(encoding="utf-8")
    data = json.loads(raw)
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for key in ("cases", "items", "data"):
            if isinstance(data.get(key), list):
                return data[key]
    raise ValueError("unrecognized cases.json structure: expected a list or an object with a 'cases' list")


def ensure_schema(db):
    exists = db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='prompt_library'"
    ).fetchone()
    if not exists:
        raise RuntimeError(
            "prompt_library table not found; start the studio once or pass --db pointing to studio.sqlite"
        )
    cols = {row[1] for row in db.execute("PRAGMA table_info(prompt_library)").fetchall()}
    for name, ddl in COLUMN_MIGRATIONS:
        if name not in cols:
            db.execute(f"ALTER TABLE prompt_library ADD COLUMN {name} {ddl}")
    db.execute("CREATE INDEX IF NOT EXISTS idx_prompt_library_origin ON prompt_library(origin_type)")
    db.execute("CREATE INDEX IF NOT EXISTS idx_prompt_library_category ON prompt_library(category)")
    db.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_prompt_library_external "
        "ON prompt_library(origin_type, external_id) WHERE external_id <> ''"
    )
    db.commit()


def _clean(value):
    return "" if value is None else str(value).strip()


def _parse_duration(raw):
    """Return (label, seconds) from values like 20, '30s', '15 秒' or None."""
    if raw is None or raw == "":
        return "", 5.0
    text = str(raw).strip()
    m = re.search(r"(\d+(?:\.\d+)?)", text)
    if not m:
        return text, 5.0
    seconds = float(m.group(1))
    label = text if re.search(r"[a-zA-Z\u4e00-\u9fff]", text) else f"{int(seconds) if seconds.is_integer() else seconds}s"
    if re.fullmatch(r"\d+(?:\.\d+)?", label):
        label = f"{label}s"
    return label, seconds


def _author_name(author, original_url):
    name = _clean((author or {}).get("name"))
    if name:
        return name
    url = _clean((author or {}).get("url")) or original_url
    m = re.search(r"(?:x\.com|twitter\.com)/([^/?#]+)", url or "")
    return f"@{m.group(1)}" if m else ""


def _source_repo_url(repo, original_url):
    if not repo:
        return SOURCE_REPO_URL
    return f"https://github.com/{repo}"


def build_row(case, now_iso):
    """Map one awesome-muse-video-2 case to a prompt_library row dict."""
    case_id = _clean(case.get("id"))
    if not case_id:
        raise ValueError("case without id")
    prompt = _clean(case.get("prompt"))
    title = _clean(case.get("title_zh")) or _clean(case.get("title")) or _clean(case.get("title_en")) or f"案例 {case_id}"
    category = _clean(case.get("category")) or "其他案例"
    source = case.get("source") or {}
    author = case.get("author") or {}
    original_url = _clean(case.get("original_url"))
    repo = _clean(source.get("repo"))
    source_url = _clean(source.get("url"))
    poster_url = _clean(case.get("poster_url")) or _clean(case.get("image"))
    duration_label, duration_sec = _parse_duration(case.get("duration"))
    ratio = _clean(case.get("ratio"))
    model = _clean(case.get("model"))
    author_name = _author_name(author, original_url)
    author_url = _clean(author.get("url")) or original_url
    license_name = _clean(source.get("license"))
    notes = "\n".join(
        line
        for line in [
            "独立来源：awesome-muse-video-2-prompts（非官方社区合集）",
            f"来源仓库：{repo}" if repo else "",
            f"来源仓库标注许可：{license_name}（仅指仓库；提示词与素材权利归原作者）"
            if license_name
            else "",
            f"作者：{author_name}" if author_name else "",
            f"原帖：{original_url}" if original_url else "",
            "仅标题/原帖，无提示词" if not prompt else "",
        ]
        if line
    )
    tags = [ORIGIN]
    if _clean(source.get("id")):
        tags.append(_clean(source.get("id")))
    return {
        "id": f"{ORIGIN}_{case_id}",
        "external_id": case_id,
        "origin_type": ORIGIN,
        "title": title,
        "category": category,
        "scene_name": title,
        "duration_label": duration_label,
        "duration_sec": duration_sec,
        "tags_json": json.dumps(tags, ensure_ascii=False),
        "prompt_text": prompt,
        "requires_reference": 1 if PLACEHOLDER_RE.search(prompt) else 0,
        "models_json": json.dumps([model] if model else [], ensure_ascii=False),
        "aspect_ratio": ratio,
        "source_url": original_url or source_url or _source_repo_url(repo, original_url),
        "notes": notes,
        "author_name": author_name,
        "author_url": author_url,
        "original_url": original_url,
        "source_repo": repo,
        "poster_url": poster_url,
        "video_url": _clean(case.get("video_url")),
        "updated_at": now_iso,
    }


COMPARE_FIELDS = [
    "title", "category", "scene_name", "duration_label", "duration_sec", "tags_json",
    "prompt_text", "requires_reference", "models_json", "aspect_ratio", "source_url",
    "notes", "author_name", "author_url", "original_url", "source_repo", "poster_url",
    "video_url",
]


def import_cases(db, cases, source_label="", dry_run=False):
    """Upsert cases into prompt_library, deduped by (origin_type, external_id)."""
    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    added = updated = skipped = 0
    with_prompt = 0
    errors = []
    for case in cases:
        try:
            row = build_row(case, now_iso)
        except ValueError as exc:
            errors.append(str(exc))
            continue
        if row["prompt_text"]:
            with_prompt += 1
        existing = db.execute(
            "SELECT id, created_at, " + ", ".join(COMPARE_FIELDS) +
            " FROM prompt_library WHERE origin_type=? AND external_id=?",
            (ORIGIN, row["external_id"]),
        ).fetchone()
        if existing is None:
            added += 1
            if dry_run:
                continue
            db.execute(
                """INSERT INTO prompt_library
                   (id, external_id, origin_type, title, category, scene_name, duration_label,
                    duration_sec, tags_json, prompt_text, requires_reference, models_json,
                    aspect_ratio, source_url, notes, test_records_json, sample_asset_id,
                    created_at, updated_at, author_name, author_url, original_url,
                    source_repo, poster_url, video_url)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'[]',NULL,?,?,?,?,?,?,?,?)""",
                (
                    row["id"], row["external_id"], row["origin_type"], row["title"],
                    row["category"], row["scene_name"], row["duration_label"],
                    row["duration_sec"], row["tags_json"], row["prompt_text"],
                    row["requires_reference"], row["models_json"], row["aspect_ratio"],
                    row["source_url"], row["notes"], now_iso, now_iso,
                    row["author_name"], row["author_url"], row["original_url"],
                    row["source_repo"], row["poster_url"], row["video_url"],
                ),
            )
            continue
        existing_id = existing[0]
        existing_values = dict(zip(["id", "created_at", *COMPARE_FIELDS], existing))
        changed = any(existing_values.get(f) != row[f] for f in COMPARE_FIELDS)
        if not changed:
            skipped += 1
            continue
        updated += 1
        if dry_run:
            continue
        assignments = ", ".join(f"{f}=?" for f in COMPARE_FIELDS) + ", updated_at=?"
        db.execute(
            f"UPDATE prompt_library SET {assignments} WHERE id=?",
            [row[f] for f in COMPARE_FIELDS] + [now_iso, existing_id],
        )
    if not dry_run:
        db.commit()
    total_origin = db.execute(
        "SELECT COUNT(*) FROM prompt_library WHERE origin_type=?", (ORIGIN,)
    ).fetchone()[0]
    total_all = db.execute("SELECT COUNT(*) FROM prompt_library").fetchone()[0]
    return {
        "origin_type": ORIGIN,
        "source": source_label,
        "total_cases": len(cases),
        "with_prompt": with_prompt,
        "without_prompt": len(cases) - with_prompt - len(errors),
        "added": added,
        "updated": updated,
        "skipped": skipped,
        "errors": errors,
        "origin_count": total_origin,
        "total_in_db": total_all,
        "dry_run": dry_run,
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description="导入 awesome-muse-video-2-prompts 独立来源提示词库")
    ap.add_argument("--source", default=DEFAULT_REMOTE, help="本地 cases.json 路径或 http(s) raw URL")
    ap.add_argument("--db", default="", help="studio.sqlite 路径（默认自动定位工作台数据目录）")
    ap.add_argument("--dry-run", action="store_true", help="只统计，不写入数据库")
    args = ap.parse_args(argv)
    db_path = Path(args.db) if args.db else default_db_path()
    if not db_path.exists():
        print(f"database not found: {db_path}", file=sys.stderr)
        return 2
    cases = load_cases(args.source)
    db = sqlite3.connect(db_path)
    try:
        ensure_schema(db)
        result = import_cases(db, cases, args.source, dry_run=args.dry_run)
    finally:
        db.close()
    result["db"] = str(db_path)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
