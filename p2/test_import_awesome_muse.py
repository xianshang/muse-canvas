#!/usr/bin/env python3
"""Unit tests for p2/import_awesome_muse.py (local sqlite fixtures only)."""
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import import_awesome_muse as imp  # noqa: E402


OLD_SCHEMA = """
CREATE TABLE prompt_library (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT '',
    scene_name TEXT NOT NULL DEFAULT '',
    duration_label TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    prompt_text TEXT NOT NULL DEFAULT '',
    requires_reference INTEGER NOT NULL DEFAULT 0,
    models_json TEXT NOT NULL DEFAULT '[]',
    duration_sec REAL NOT NULL DEFAULT 5,
    aspect_ratio TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    test_records_json TEXT NOT NULL DEFAULT '[]',
    sample_asset_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""

CASES = [
    {
        "id": "c1",
        "prompt": "@Image1 雨夜霓虹中女主回头，@Image2 推近",
        "title_zh": "雨夜回眸",
        "title": "Rainy night glance",
        "title_en": "Rainy night glance",
        "category": "电影 / 剧情",
        "duration": 20,
        "ratio": "16:9",
        "model": "Muse Video 2",
        "original_url": "https://x.com/creator_a/status/1001",
        "video_url": "https://example.com/v1.mp4",
        "poster_url": "https://example.com/p1.webp",
        "author": {"name": "Creator A", "url": "https://x.com/creator_a"},
        "source": {
            "id": "src_a",
            "repo": "example/awesome-muse-video-2-prompts",
            "url": "https://github.com/example/awesome-muse-video-2-prompts",
            "license": "MIT",
        },
    },
    {
        "id": "c2",
        "prompt": "",
        "title": "No prompt demo",
        "title_zh": "",
        "category": "动作 / 武打",
        "duration": "30s",
        "ratio": "",
        "model": "Muse Video 2",
        "original_url": "https://x.com/creator_b/status/1002",
        "video_url": "",
        "image": "https://example.com/p2.jpg",
        "author": {"name": "", "url": "https://x.com/creator_b"},
        "source": {"id": "src_b", "repo": "example/awesome-muse-video-2-prompts", "license": "MIT"},
    },
    {
        "id": "c3",
        "prompt": "无参考图的城市延时摄影",
        "title": "城市延时",
        "category": "其他案例",
        "duration": None,
        "ratio": "9:16",
        "model": "Meta Muse Video 2",
        "original_url": "",
        "author": None,
        "source": {},
    },
]


class ImportAwesomeMuseTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db_path = Path(self.tmp.name) / "studio.sqlite"
        self.db = sqlite3.connect(self.db_path)
        self.addCleanup(self.db.close)
        self.db.executescript(OLD_SCHEMA)
        self.db.execute(
            """INSERT INTO prompt_library
               (id,title,category,scene_name,duration_label,tags_json,prompt_text,
                requires_reference,models_json,duration_sec,aspect_ratio,source_url,notes,
                test_records_json,sample_asset_id,created_at,updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                "muse_mv065", "既有 Muse Space 条目", "既有分类", "既有条目", "8s", '["既有"]',
                "既有提示词", 1, '["Muse Video 2"]', 8, "16:9", "https://muse.ai/s/share-demo",
                "[编号 MV065]", "[]", None, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z",
            ),
        )
        self.db.commit()

    def test_load_cases_local_and_invalid(self):
        path = Path(self.tmp.name) / "cases.json"
        path.write_text(json.dumps({"count": 2, "cases": CASES[:2]}, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(len(imp.load_cases(str(path))), 2)
        list_path = Path(self.tmp.name) / "list.json"
        list_path.write_text(json.dumps(CASES[:1], ensure_ascii=False), encoding="utf-8")
        self.assertEqual(len(imp.load_cases(str(list_path))), 1)
        bad_path = Path(self.tmp.name) / "bad.json"
        bad_path.write_text(json.dumps({"foo": 1}), encoding="utf-8")
        with self.assertRaises(ValueError):
            imp.load_cases(str(bad_path))

    def test_ensure_schema_adds_columns_and_indexes(self):
        imp.ensure_schema(self.db)
        cols = {row[1] for row in self.db.execute("PRAGMA table_info(prompt_library)").fetchall()}
        for name, _ in imp.COLUMN_MIGRATIONS:
            self.assertIn(name, cols)
        indexes = {row[1] for row in self.db.execute("PRAGMA index_list(prompt_library)").fetchall()}
        self.assertIn("idx_prompt_library_origin", indexes)
        self.assertIn("idx_prompt_library_external", indexes)
        row = self.db.execute(
            "SELECT origin_type, external_id FROM prompt_library WHERE id='muse_mv065'"
        ).fetchone()
        self.assertEqual(row, ("muse_space", ""))

    def test_import_fields_idempotent_update_and_preserve_existing(self):
        imp.ensure_schema(self.db)
        first = imp.import_cases(self.db, CASES, "fixture")
        self.assertEqual(first["total_cases"], 3)
        self.assertEqual(first["with_prompt"], 2)
        self.assertEqual(first["without_prompt"], 1)
        self.assertEqual(first["added"], 3)
        self.assertEqual(first["updated"], 0)
        self.assertEqual(first["skipped"], 0)
        self.assertEqual(first["origin_count"], 3)
        self.assertEqual(first["total_in_db"], 4)
        self.assertEqual(first["errors"], [])

        # 既有条目原样保留
        old = self.db.execute(
            "SELECT title, prompt_text, origin_type, external_id, notes FROM prompt_library WHERE id='muse_mv065'"
        ).fetchone()
        self.assertEqual(old, ("既有 Muse Space 条目", "既有提示词", "muse_space", "", "[编号 MV065]"))

        c1 = self.db.execute(
            "SELECT * FROM prompt_library WHERE id=?", (f"{imp.ORIGIN}_c1",)
        ).fetchone()
        cols = [d[0] for d in self.db.execute("SELECT * FROM prompt_library LIMIT 1").description]
        r1 = dict(zip(cols, c1))
        self.assertEqual(r1["external_id"], "c1")
        self.assertEqual(r1["origin_type"], "awesome_muse_v2")
        self.assertEqual(r1["title"], "雨夜回眸")
        self.assertEqual(r1["category"], "电影 / 剧情")
        self.assertEqual(r1["prompt_text"], "@Image1 雨夜霓虹中女主回头，@Image2 推近")
        self.assertEqual(r1["requires_reference"], 1)
        self.assertEqual(r1["duration_label"], "20s")
        self.assertEqual(r1["duration_sec"], 20.0)
        self.assertEqual(r1["aspect_ratio"], "16:9")
        self.assertEqual(r1["models_json"], '["Muse Video 2"]')
        self.assertEqual(r1["author_name"], "Creator A")
        self.assertEqual(r1["author_url"], "https://x.com/creator_a")
        self.assertEqual(r1["original_url"], "https://x.com/creator_a/status/1001")
        self.assertEqual(r1["source_repo"], "example/awesome-muse-video-2-prompts")
        self.assertEqual(r1["poster_url"], "https://example.com/p1.webp")
        self.assertEqual(r1["video_url"], "https://example.com/v1.mp4")
        self.assertIn("独立来源：awesome-muse-video-2-prompts（非官方社区合集）", r1["notes"])
        self.assertIn("来源仓库标注许可：MIT（仅指仓库；提示词与素材权利归原作者）", r1["notes"])

        # 空提示词条目标注明确，作者从 x.com URL 回退
        c2 = self.db.execute(
            "SELECT title, prompt_text, requires_reference, author_name, poster_url, duration_label, notes, source_url "
            "FROM prompt_library WHERE id=?",
            (f"{imp.ORIGIN}_c2",),
        ).fetchone()
        self.assertEqual(c2[0], "No prompt demo")
        self.assertEqual(c2[1], "")
        self.assertEqual(c2[2], 0)
        self.assertEqual(c2[3], "@creator_b")
        self.assertEqual(c2[4], "https://example.com/p2.jpg")
        self.assertEqual(c2[5], "30s")
        self.assertIn("仅标题/原帖，无提示词", c2[6])
        self.assertEqual(c2[7], "https://x.com/creator_b/status/1002")

        # 无 source repo / 无 original_url 时回退到合集仓库
        c3 = self.db.execute(
            "SELECT author_name, author_url, source_url, duration_label, duration_sec, source_repo, notes "
            "FROM prompt_library WHERE id=?",
            (f"{imp.ORIGIN}_c3",),
        ).fetchone()
        self.assertEqual(c3[0], "")
        self.assertEqual(c3[1], "")
        self.assertEqual(c3[2], imp.SOURCE_REPO_URL)
        self.assertEqual(c3[3], "")
        self.assertEqual(c3[4], 5.0)
        self.assertEqual(c3[5], "")
        self.assertNotIn("标注许可", c3[6])

        # 二次导入幂等
        second = imp.import_cases(self.db, CASES, "fixture")
        self.assertEqual((second["added"], second["updated"], second["skipped"]), (0, 0, 3))
        self.assertEqual(second["total_in_db"], 4)

        # 同一 external_id 内容变更 -> 更新而非重复
        changed = [dict(CASES[0], title_zh="雨夜回眸·修订版", prompt="")]
        third = imp.import_cases(self.db, changed, "fixture")
        self.assertEqual((third["added"], third["updated"], third["skipped"]), (0, 1, 0))
        self.assertEqual(third["origin_count"], 3)
        self.assertEqual(third["total_in_db"], 4)
        row = self.db.execute(
            "SELECT title, prompt_text FROM prompt_library WHERE origin_type=? AND external_id='c1'",
            (imp.ORIGIN,),
        ).fetchone()
        self.assertEqual(row, ("雨夜回眸·修订版", ""))
        count = self.db.execute(
            "SELECT COUNT(*) FROM prompt_library WHERE external_id='c1'"
        ).fetchone()[0]
        self.assertEqual(count, 1)

    def test_dry_run_does_not_write(self):
        imp.ensure_schema(self.db)
        result = imp.import_cases(self.db, CASES, "fixture", dry_run=True)
        self.assertEqual(result["added"], 3)
        self.assertEqual(result["origin_count"], 0)
        self.assertEqual(result["total_in_db"], 1)
        self.assertTrue(result["dry_run"])

    def test_case_without_id_reports_error(self):
        imp.ensure_schema(self.db)
        result = imp.import_cases(self.db, [{"title": "坏数据"}], "fixture")
        self.assertEqual(result["added"], 0)
        self.assertEqual(len(result["errors"]), 1)
        self.assertIn("case without id", result["errors"][0])


if __name__ == "__main__":
    unittest.main()
