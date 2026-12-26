#!/usr/bin/env python3
"""Import test for p2/import_studio_library.py: temp studio.sqlite + temp target db.

Covers: empty prompt skip, in-batch/against-db duplicate skip, field mapping,
dry-run (no writes), idempotent rerun, origin filter search.
"""
import json
import sqlite3
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))

from import_studio_library import run_import  # noqa: E402
from prompt_library import PromptLibrary  # noqa: E402

RESULTS = []


def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond)))
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {detail}")
    return cond


SOURCE_SCHEMA = """
CREATE TABLE prompt_library (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL DEFAULT '',
  scene_name TEXT NOT NULL DEFAULT '', duration_label TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]', prompt_text TEXT NOT NULL,
  requires_reference INTEGER NOT NULL DEFAULT 0, models_json TEXT NOT NULL DEFAULT '[]',
  duration_sec REAL NOT NULL DEFAULT 5, aspect_ratio TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
  test_records_json TEXT NOT NULL DEFAULT '[]', sample_asset_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  external_id TEXT NOT NULL DEFAULT '', origin_type TEXT NOT NULL DEFAULT 'muse_space',
  author_name TEXT NOT NULL DEFAULT '', author_url TEXT NOT NULL DEFAULT '',
  original_url TEXT NOT NULL DEFAULT '', source_repo TEXT NOT NULL DEFAULT '',
  poster_url TEXT NOT NULL DEFAULT '', video_url TEXT NOT NULL DEFAULT ''
);
"""

ROWS = [
    # 1) awesome_muse_v2 with prompt -> imported
    ("v2_001", "街头采访动漫英雄", "动作 / 武打", "10s", '["awesome_muse_v2","beatapi"]',
     "Cinematic 10s sequence on a city sidewalk with a caped hero.", 1, 10.0, "16:9",
     "https://x.com/a/status/1", "社区合集条目", "2026-12-25T14:14:46Z",
     "001abc", "awesome_muse_v2", "@creator_a", "https://x.com/a/status/1",
     "BeatAPI/awesome-muse-video-2-prompts"),
    # 2) awesome_muse_v2 without prompt -> skipped as empty
    ("v2_002", "只有标题没有提示词", "动作 / 武打", "10s", '["awesome_muse_v2"]',
     "   ", 0, 10.0, "16:9", "https://x.com/a/status/2", "", "2026-12-25T14:14:46Z",
     "002def", "awesome_muse_v2", "", "", ""),
    # 3) muse_space Chinese prompt, no duration label -> fallback label, ref none
    ("muse_mv001", "微缩圣诞小镇夜曲", "音乐MV", "", '["圣诞夜","微缩 小镇"]',
     "镜头缓缓推近微缩圣诞小镇，灯串随夜曲逐排亮起，暖黄灯光映雪。", 0, 5.0, "9:16",
     "https://muse.ai/s/space/1", "", "2026-12-24T15:39:14Z",
     "", "muse_space", "", "", ""),
    # 4) same title+prompt as row 1, other origin (sorts after awesome_muse_v2)
    #    -> duplicate by content_hash, row 1 wins
    ("amp_dup", "街头采访动漫英雄", "其他案例", "10s", '["awesome_muse_prompts"]',
     "Cinematic 10s sequence on a city sidewalk with a caped hero.", 0, 10.0, "16:9",
     "https://www.museaigen.com/zh/gallery/x", "重复条目", "2026-12-26T00:00:00Z",
     "dup", "muse_space", "", "", ""),
]


def build_source(path):
    db = sqlite3.connect(path)
    db.executescript(SOURCE_SCHEMA)
    rows = [r[:12] + (r[11],) + r[12:] for r in ROWS]  # duplicate created_at as updated_at
    db.executemany(
        "INSERT INTO prompt_library (id,title,category,duration_label,tags_json,prompt_text,"
        "requires_reference,duration_sec,aspect_ratio,source_url,notes,created_at,updated_at,"
        "external_id,origin_type,author_name,author_url,source_repo)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        rows)
    db.commit()
    db.close()


def main():
    tmp = Path(tempfile.mkdtemp(prefix="p2-studio-import-"))
    src = tmp / "studio.sqlite"
    tgt = tmp / "prompt_library.db"
    build_source(src)

    dry = run_import(src, tgt, dry_run=True)
    check("dry-run counts", dry["dry_run"] and dry["total_source"] == 4
          and dry["skipped_empty"] == 1 and dry["candidates"] == 3
          and dry["added"] == 2 and dry["skipped_duplicates"] == 1
          and dry["total_in_db"] == 2, json.dumps(dry, ensure_ascii=False))
    check("dry-run writes nothing", not tgt.exists())

    first = run_import(src, tgt, dry_run=False)
    check("first import counts", first["total_source"] == 4 and first["skipped_empty"] == 1
          and first["candidates"] == 3 and first["added"] == 2
          and first["skipped_duplicates"] == 1 and first["total_in_db"] == 2,
          json.dumps(first, ensure_ascii=False))
    check("origin counts after import",
          first["by_origin"].get("awesome_muse_v2") == 1
          and first["by_origin"].get("muse_space") == 1
          and first["skipped_empty_by_origin"].get("awesome_muse_v2") == 1
          and first["skipped_duplicates_by_origin"].get("muse_space") == 1,
          json.dumps(first["by_origin"], ensure_ascii=False))

    lib = PromptLibrary(tgt)
    v2 = lib.search(origin_type="awesome_muse_v2")
    check("origin filter awesome_muse_v2", len(v2) == 1 and v2[0]["title"] == "街头采访动漫英雄")
    row = v2[0]
    check("field mapping awesome_muse_v2",
          row["external_id"] == "001abc" and row["tags"] == "awesome_muse_v2 beatapi"
          and row["aspect"] == "16:9" and row["duration_text"] == "10s"
          and row["duration_seconds"] == 10.0 and row["ref_requirement"] == "required"
          and row["source_url"] == "https://x.com/a/status/1"
          and row["language"] == "英文"
          and "作者：@creator_a" in row["note"]
          and "BeatAPI/awesome-muse-video-2-prompts" in row["source"]
          and row["provenance_type"] == "unknown"
          and "工作台来源 awesome_muse_v2" in row["provenance_basis"],
          json.dumps({k: row[k] for k in ("external_id", "tags", "aspect", "duration_text",
                                          "ref_requirement", "note", "source",
                                          "provenance_type", "provenance_basis")},
                     ensure_ascii=False))
    ms = lib.search(origin_type="muse_space")
    check("field mapping muse_space (label fallback, zh, ref none, external_id=id)",
          len(ms) == 1 and ms[0]["duration_text"] == "5s" and ms[0]["duration_seconds"] == 5.0
          and ms[0]["language"] == "中文" and ms[0]["ref_requirement"] == "none"
          and ms[0]["external_id"] == "muse_mv001"
          and ms[0]["tags"] == "圣诞夜 微缩 小镇",
          json.dumps({k: ms[0][k] for k in ("duration_text", "language", "ref_requirement",
                                            "external_id", "tags")}, ensure_ascii=False))
    check("keyword + origin search",
          len(lib.search(keyword="圣诞", origin_type="muse_space")) == 1
          and len(lib.search(keyword="圣诞", origin_type="awesome_muse_v2")) == 0)
    st = lib.stats()
    check("stats exposes new origins", st.get("awesome_muse_v2") == 1
          and st.get("muse_space") == 1 and st.get("awesome_muse_prompts") == 0
          and st.get("total") == 2, json.dumps(st, ensure_ascii=False))
    lib.db.close()

    second = run_import(src, tgt, dry_run=False)
    check("rerun idempotent", second["added"] == 0 and second["skipped_duplicates"] == 3
          and second["skipped_empty"] == 1 and second["total_in_db"] == 2,
          json.dumps(second, ensure_ascii=False))

    failed = [r for r in RESULTS if not r[1]]
    print(f"\n{len(RESULTS) - len(failed)}/{len(RESULTS)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
