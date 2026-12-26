#!/usr/bin/env python3
"""把工作台（infinite-canvas-studio）的提示词总库导进 P2 本地提示词库。

源：/workspace/infinite-canvas-studio/data/studio.sqlite 的 prompt_library 表
目标：/workspace/muse-canvas-ld/p2/data/prompt_library.db（PromptLibrary）

规则：
- prompt_text 为空的条目（只有标题和原帖链接）不导入，只计数；
- origin_type 原样保留：awesome_muse_v2 / awesome_muse_prompts / muse_space；
- 去重沿用 prompts.content_hash = sha256(title + "\\n" + prompt)，与已有条目
  （包括之前从 Space 快照导入的 161 条）重复的自动跳过，可反复运行；
- 纯标准库，支持 --dry-run（不写库、不建库）。
"""
import argparse
import hashlib
import json
import re
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from prompt_library import (  # noqa: E402
    DEFAULT_DB, ORIGINS, REF_NONE, REF_REQUIRED, PromptLibrary, classify_provenance,
)

DEFAULT_SOURCE = Path("/workspace/infinite-canvas-studio/data/studio.sqlite")
DEFAULT_TARGET = DEFAULT_DB.resolve()
CJK_RE = re.compile(r"[\u4e00-\u9fff]")


def parse_tags(tags_json):
    """tags_json 数组 -> 空格分隔 tags 字符串（条目内部空白也拆开，保证 --tag 可查）。"""
    raw = (tags_json or "").strip()
    if not raw:
        return ""
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        data = [raw]
    if not isinstance(data, list):
        data = [data]
    tokens = []
    for item in data:
        if item is None:
            continue
        tokens.extend(str(item).split())
    return " ".join(t for t in tokens if t)


def _seconds(value):
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def content_hash(title, prompt):
    return hashlib.sha256((title.strip() + "\n" + prompt.strip()).encode("utf-8")).hexdigest()


def normalize_row(row):
    """studio.prompt_library 一行 -> P2 prompts 记录（字段映射见模块说明）。"""
    origin = (row["origin_type"] or "").strip() or "local"
    title = (row["title"] or "").strip()
    prompt = (row["prompt_text"] or "").strip()
    secs = _seconds(row["duration_sec"])
    duration_text = (row["duration_label"] or "").strip()
    if not duration_text and secs is not None:
        duration_text = f"{secs:g}s"

    note = (row["notes"] or "").strip()
    author = (row["author_name"] or "").strip()
    repo = (row["source_repo"] or "").strip()
    extra = []
    if author and author not in note:
        extra.append(f"作者：{author}")
    if repo and repo not in note:
        extra.append(f"来源仓库：{repo}")
    if extra:
        note = "\n".join([note] + extra) if note else "\n".join(extra)

    source = " · ".join(p for p in (repo, author) if p) or origin
    prov, basis = classify_provenance(origin, note)
    if prov == "unknown":
        basis = f"工作台来源 {origin}，备注未标明出处类型"

    rec = {
        "origin_type": origin,
        "external_id": (row["external_id"] or "").strip() or (row["id"] or "").strip(),
        "title": title,
        "category": (row["category"] or "").strip(),
        "tags": parse_tags(row["tags_json"]),
        "aspect": (row["aspect_ratio"] or "").strip(),
        "duration_text": duration_text,
        "duration_seconds": secs,
        "language": "中文" if CJK_RE.search(prompt) else "英文",
        "ref_requirement": REF_REQUIRED if row["requires_reference"] else REF_NONE,
        "prompt": prompt,
        "negative": "",
        "note": note,
        "source": source,
        "source_url": (row["source_url"] or "").strip() or (row["original_url"] or "").strip(),
        "provenance_type": prov,
        "provenance_basis": basis,
        "source_created_at": row["created_at"] or "",
    }
    rec["content_hash"] = content_hash(rec["title"], rec["prompt"])
    return rec


def load_source(source_path):
    """读 studio.sqlite 的 prompt_library，返回 (全部行, 非空行)。"""
    src = sqlite3.connect(f"file:{Path(source_path)}?mode=ro", uri=True)
    src.row_factory = sqlite3.Row
    try:
        exists = src.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompt_library'"
        ).fetchone()
        if not exists:
            raise SystemExit(f"source has no prompt_library table: {source_path}")
        rows = src.execute("SELECT * FROM prompt_library ORDER BY origin_type, id").fetchall()
    finally:
        src.close()
    filled, empty = [], []
    for row in rows:
        (filled if (row["prompt_text"] or "").strip() else empty).append(row)
    return rows, filled, empty


def _existing(target_path):
    """读取目标库现有 content_hash 与各 origin 计数；库不存在时返回空。"""
    p = Path(target_path)
    if not p.exists():
        return set(), {}
    db = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
    try:
        hashes = {r[0] for r in db.execute("SELECT content_hash FROM prompts")}
        counts = dict(db.execute("SELECT origin_type, COUNT(*) FROM prompts GROUP BY 1"))
    finally:
        db.close()
    return hashes, counts


def run_import(source=DEFAULT_SOURCE, target=DEFAULT_TARGET, dry_run=False):
    source, target = Path(source), Path(target)
    if not source.exists():
        raise SystemExit(f"source database not found: {source}")
    rows, filled, empty = load_source(source)

    empty_by_origin = {}
    for row in empty:
        o = row["origin_type"] or ""
        empty_by_origin[o] = empty_by_origin.get(o, 0) + 1

    records = [normalize_row(row) for row in filled]
    candidates_by_origin = {}
    for rec in records:
        candidates_by_origin[rec["origin_type"]] = candidates_by_origin.get(rec["origin_type"], 0) + 1

    if dry_run:
        seen, existing_counts = _existing(target)
        added = dup = 0
        added_by_origin, dup_by_origin = {}, {}
        for rec in records:
            h = rec["content_hash"]
            if h in seen:
                dup += 1
                dup_by_origin[rec["origin_type"]] = dup_by_origin.get(rec["origin_type"], 0) + 1
            else:
                seen.add(h)
                added += 1
                added_by_origin[rec["origin_type"]] = added_by_origin.get(rec["origin_type"], 0) + 1
        final_counts = dict(existing_counts)
        for o, n in added_by_origin.items():
            final_counts[o] = final_counts.get(o, 0) + n
        total_in_db = sum(final_counts.values())
    else:
        lib = PromptLibrary(target)
        try:
            res = lib.import_records(records)
            added, dup = res["added"], res["skipped_duplicates"]
            added_by_origin = {o: v["added"] for o, v in res["by_origin"].items()}
            dup_by_origin = {o: v["skipped"] for o, v in res["by_origin"].items()}
            final_counts = {o: lib.count(o) for o in ORIGINS}
            for o, n in res["by_origin"].items():  # 未列进 ORIGINS 的未知来源也报出来
                if o not in final_counts:
                    final_counts[o] = lib.count(o)
            total_in_db = res["total_in_db"]
        finally:
            lib.db.close()

    return {
        "source": str(source),
        "db": str(target),
        "dry_run": bool(dry_run),
        "total_source": len(rows),
        "skipped_empty": len(empty),
        "candidates": len(records),
        "added": added,
        "skipped_duplicates": dup,
        "total_in_db": total_in_db,
        "by_origin": final_counts,
        "added_by_origin": added_by_origin,
        "skipped_duplicates_by_origin": dup_by_origin,
        "skipped_empty_by_origin": empty_by_origin,
        "candidates_by_origin": candidates_by_origin,
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description="导入工作台提示词总库到 P2 提示词库")
    ap.add_argument("--source", default=str(DEFAULT_SOURCE), help="studio.sqlite 路径")
    ap.add_argument("--db", "--target", dest="db", default=str(DEFAULT_TARGET),
                    help="P2 提示词库 prompt_library.db 路径")
    ap.add_argument("--dry-run", action="store_true", help="只统计，不写库")
    args = ap.parse_args(argv)
    result = run_import(args.source, args.db, args.dry_run)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
