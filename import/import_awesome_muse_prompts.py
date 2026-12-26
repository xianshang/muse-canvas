#!/usr/bin/env python3
"""把 museaigen/awesome-muse-prompts 的 data/prompts.json 导入本地 MuseCanvas 提示词库。

用法：
    python import/import_awesome_muse_prompts.py                      # 从 GitHub 拉取最新数据集
    python import/import_awesome_muse_prompts.py --source prompts.json  # 用本地已下载的数据集
    python import/import_awesome_muse_prompts.py --no-backup            # 跳过自动备份（不建议）

幂等：以 (origin_type, external_id) 为键，重复运行只会更新已有条目，不会产生重复。
可回滚：每次运行前把 studio.sqlite 备份到同目录 studio.sqlite.bak-<时间戳>。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sqlite3
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB = ROOT / "data" / "studio.sqlite"
DEFAULT_SOURCE = "https://raw.githubusercontent.com/museaigen/awesome-muse-prompts/main/data/prompts.json"
REPO = "museaigen/awesome-muse-prompts"
ORIGIN = "awesome_muse_v2"  # 前端已识别该来源：蓝色标签 + 海报 + 来源仓库链接

DURATION_RE = re.compile(
    r"(\d+(?:\.\d+)?)[- ](?:second|s\b)|duration of (\d+(?:\.\d+)?)|strict duration of (\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*秒",
    re.I,
)
REF_RE = re.compile(r"reference image|first frame|参考图|首帧|identity lock|attached image", re.I)
X_HANDLE_RE = re.compile(r"^https?://(?:www\.)?(?:x\.com|twitter\.com)/([A-Za-z0-9_]+)/", re.I)


def load_dataset(source: str) -> dict:
    if re.match(r"^https?://", source):
        print(f"下载数据集: {source}")
        req = urllib.request.Request(source, headers={"User-Agent": "MuseCanvas-Importer/1.0"})
        with urllib.request.urlopen(req, timeout=60) as resp:
            return json.loads(resp.read().decode("utf-8"))
    p = Path(source)
    if not p.is_absolute():
        p = ROOT / p
    print(f"读取本地数据集: {p}")
    return json.loads(p.read_text(encoding="utf-8"))


def guess_duration(entry: dict, kind: str) -> float:
    for text in (entry.get("promptZh") or "", entry.get("promptEn") or ""):
        m = DURATION_RE.search(text[:1600])
        if m:
            val = float(next(g for g in m.groups() if g))
            if 1 <= val <= 60:
                return val
    return 10.0 if kind == "video" else 5.0


def stable_id(slug: str) -> str:
    return "prm_" + hashlib.md5(f"{ORIGIN}:{slug}".encode()).hexdigest()[:12]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", default=DEFAULT_SOURCE, help="prompts.json 的 URL 或本地路径")
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--no-backup", action="store_true")
    args = ap.parse_args()

    db = Path(args.db)
    if not db.is_absolute():
        db = ROOT / db
    if not db.exists():
        print(f"数据库不存在: {db}", file=sys.stderr)
        return 1

    data = load_dataset(args.source)
    prompts = data.get("prompts") or []
    if not prompts:
        print("数据集中没有 prompts", file=sys.stderr)
        return 1
    topics = {t["slug"]: t for t in (data.get("topics") or [])}
    print(f"数据集: {len(prompts)} 条 / {len(topics)} 个主题, generatedAt={data.get('generatedAt')}")

    if not args.no_backup:
        bak = db.with_name(f"{db.name}.bak-{int(time.time())}")
        shutil.copy2(db, bak)
        print(f"已备份数据库: {bak}")

    conn = sqlite3.connect(db)
    conn.row_factory = sqlite3.Row
    cols = {r[1] for r in conn.execute("PRAGMA table_info(prompt_library)")}
    needed = {"external_id", "origin_type", "source_repo", "poster_url", "video_url", "author_name", "author_url", "original_url"}
    missing = needed - cols
    if missing:
        print(f"缺少字段（请先启动一次工作台以完成迁移）: {sorted(missing)}", file=sys.stderr)
        return 1

    now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    inserted = updated = 0
    for e in prompts:
        slug = e.get("slug") or ""
        if not slug:
            continue
        kind = e.get("kind") or "video"
        topic = topics.get(e.get("topicSlug")) or {}
        category = topic.get("titleZh") or ("图像提示词" if kind == "image" else "其他精选")
        title = (e.get("titleZh") or e.get("titleEn") or slug).strip()
        prompt_zh = (e.get("promptZh") or "").strip()
        prompt_en = (e.get("promptEn") or "").strip()
        prompt_text = prompt_zh or prompt_en
        if not prompt_text:
            continue

        dur = guess_duration(e, kind)
        dur_label = f"{int(dur) if dur.is_integer() else dur}s"
        tags = list(e.get("tagsZh") or [])
        for t in (e.get("tagsEn") or [])[:2]:
            if t not in tags:
                tags.append(t)
        tags.append("awesome-muse-prompts")
        source_url = (e.get("sourceUrl") or "").strip()
        original_url = (e.get("urlZh") or e.get("urlEn") or "").strip()
        notes_parts = [f"英文标题: {e.get('titleEn') or ''}", f"主题: {topic.get('titleEn') or category}"]
        if prompt_en and prompt_en != prompt_zh:
            notes_parts.append(f"英文原文:\n{prompt_en}")
        notes = "\n".join(notes_parts)

        m = X_HANDLE_RE.match(source_url)
        author_name = f"@{m.group(1)}" if m else ""
        author_url = source_url if m else ""

        row = dict(
            id=stable_id(slug),
            title=title,
            category=category,
            scene_name=(e.get("titleEn") or "").strip(),
            duration_label=dur_label,
            tags_json=json.dumps(tags, ensure_ascii=False),
            prompt_text=prompt_text,
            requires_reference=1 if REF_RE.search(prompt_en) or REF_RE.search(prompt_zh) else 0,
            models_json=json.dumps([e.get("modelId") or ("muse-image" if kind == "image" else "muse-video")]),
            duration_sec=dur,
            aspect_ratio=e.get("ratio") or "9:16",
            source_url=source_url or original_url,
            notes=notes,
            test_records_json="[]",
            sample_asset_id=None,
            created_at=now,
            updated_at=now,
            external_id=slug,
            origin_type=ORIGIN,
            author_name=author_name,
            author_url=author_url,
            original_url=original_url,
            source_repo=REPO,
            poster_url=(e.get("coverUrl") or "").strip(),
            video_url=(e.get("resultUrl") or "").strip(),
        )
        existing = conn.execute(
            "SELECT id, created_at FROM prompt_library WHERE origin_type = ? AND external_id = ?",
            (ORIGIN, slug),
        ).fetchone()
        if existing:
            row["id"] = existing["id"]
            row["created_at"] = existing["created_at"]
            sets = ", ".join(f"{k} = :{k}" for k in row if k not in ("id", "created_at"))
            conn.execute(f"UPDATE prompt_library SET {sets} WHERE id = :id", row)
            updated += 1
        else:
            ks = ",".join(row)
            vs = ",".join(f":{k}" for k in row)
            conn.execute(f"INSERT INTO prompt_library ({ks}) VALUES ({vs})", row)
            inserted += 1
    conn.commit()

    total = conn.execute("SELECT COUNT(*) FROM prompt_library").fetchone()[0]
    by_origin = dict(conn.execute("SELECT origin_type, COUNT(*) FROM prompt_library GROUP BY origin_type").fetchall())
    print(f"导入完成: 新增 {inserted}, 更新 {updated}, 跳过 {len(prompts) - inserted - updated}")
    print(f"库内总数 {total}, 按来源 {by_origin}")
    cats = conn.execute(
        "SELECT category, COUNT(*) c FROM prompt_library WHERE origin_type = ? GROUP BY category ORDER BY c DESC", (ORIGIN,)
    ).fetchall()
    print("独立来源分类:", ", ".join(f"{r[0]}({r[1]})" for r in cats))
    conn.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
