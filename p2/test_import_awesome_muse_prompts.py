#!/usr/bin/env python3
"""Import test for p2/import_awesome_muse_prompts.py with a temp fixture repo.

Covers: markdown body as prompt source (CRLF normalized), existing slug skip,
content_hash duplicate skip, field mapping, dry-run, idempotent rerun.
"""
import json
import sqlite3
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))

from import_awesome_muse_prompts import run_import  # noqa: E402
from prompt_library import PromptLibrary  # noqa: E402

RESULTS = []


def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond)))
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {detail}")
    return cond


def card(slug, prompt):
    return (f'<td width="33.3%" valign="top"><a href="https://www.museaigen.com/gallery/{slug}">'
            f'<img src="x.jpg" /></a><br/><details><summary>📋 View Prompt</summary>'
            f'<pre>{prompt}</pre></details></td>')


def make_item(slug, title, prompt, **kw):
    item = {
        "slug": slug, "topicSlug": "t1", "kind": "video",
        "modelId": "muse-video", "modelName": "Muse Video", "ratio": "9:16",
        "titleZh": title, "titleEn": kw.pop("titleEn", "Title " + slug),
        "promptZh": prompt, "promptEn": "English body for " + slug,
        "tagsZh": ["人像"], "tagsEn": ["Portrait"],
        "sourceUrl": "https://x.com/alice/status/1",
        "urlZh": f"https://www.museaigen.com/zh/gallery/{slug}",
        "urlEn": f"https://www.museaigen.com/gallery/{slug}",
        "updatedAt": "2026-12-20T00:00:00.000Z",
    }
    item.update(kw)
    return item


def build_repo(root):
    (root / "data").mkdir(parents=True)
    (root / "topics").mkdir(parents=True)
    items = [
        make_item("new-one", "新条目一", "中文正文第一段\r\n参考图：严格按参考图人物生成。"),
        make_item("existing-one", "已有条目", "已有正文。"),
        make_item("dup-of-new", "新条目一", "中文正文第一段\r\n参考图：严格按参考图人物生成。"),
        make_item("img-one", "图像条目", "图像正文：静物摄影，暖光。", kind="image",
                  topicSlug=None, ratio="1:1"),
    ]
    topics = [{"slug": "t1", "titleZh": "测试专题", "titleEn": "Test Topic"}]
    (root / "data" / "prompts.json").write_text(
        json.dumps({"generatedAt": "2026-12-22T00:00:00.000Z", "topics": topics,
                    "prompts": items}, ensure_ascii=False), encoding="utf-8")
    # 中文正文用 LF（与 json 的 CRLF 只差换行，归一后应一致）
    (root / "README_ZH.md").write_text(
        "<table><tr>" + card("new-one", "中文正文第一段\n参考图：严格按参考图人物生成。")
        + card("existing-one", "已有正文。") + "</tr></table>", encoding="utf-8")
    (root / "topics" / "t1.zh.md").write_text(
        "<table><tr>" + card("dup-of-new", "中文正文第一段\n参考图：严格按参考图人物生成。")
        + card("img-one", "图像正文：静物摄影，暖光。") + "</tr></table>", encoding="utf-8")
    (root / "README.md").write_text(
        "<table><tr>" + card("new-one", "English body for new-one") + "</tr></table>",
        encoding="utf-8")
    (root / "topics" / "t1.md").write_text(
        "<table><tr>" + card("existing-one", "English body for existing-one")
        + card("dup-of-new", "English body for dup-of-new")
        + card("img-one", "English body for img-one") + "</tr></table>", encoding="utf-8")


def main():
    tmp = Path(tempfile.mkdtemp(prefix="p2-amp-import-"))
    repo = tmp / "repo"
    tgt = tmp / "prompt_library.db"
    build_repo(repo)

    lib = PromptLibrary(tgt)
    lib.import_records([{
        "origin_type": "awesome_muse_prompts", "external_id": "existing-one",
        "title": "已有条目", "category": "测试专题", "tags": "awesome_muse_prompts",
        "aspect": "9:16", "duration_text": "5s", "duration_seconds": 5.0,
        "language": "中文", "ref_requirement": "none", "prompt": "已有正文。",
        "negative": "", "note": "", "source": "museaigen/awesome-muse-prompts",
        "source_url": "", "provenance_type": "unknown", "provenance_basis": "",
        "content_hash": __import__("hashlib").sha256("已有条目\n已有正文。".encode()).hexdigest(),
        "source_created_at": "",
    }])
    lib.db.close()

    dry = run_import(repo, tgt, dry_run=True)
    check("dry-run counts", dry["dry_run"] and dry["repo_prompts"] == 4
          and dry["markdown_prompts"]["zh"] == 4 and dry["markdown_prompts"]["en"] == 4
          and dry["markdown_body_mismatch"] == []
          and dry["added"] == 2 and dry["skipped_existing"] == 1
          and dry["skipped_duplicates"] == 1 and dry["total_in_db"] == 3,
          json.dumps({k: dry[k] for k in ("repo_prompts", "markdown_prompts",
                                          "markdown_body_mismatch", "added",
                                          "skipped_existing", "skipped_duplicates",
                                          "total_in_db")}, ensure_ascii=False))
    check("dry-run writes nothing",
          sqlite3.connect(tgt).execute("SELECT COUNT(*) FROM prompts").fetchone()[0] == 1)

    first = run_import(repo, tgt, dry_run=False)
    check("first import counts", first["added"] == 2 and first["skipped_existing"] == 1
          and first["skipped_duplicates"] == 1 and first["total_in_db"] == 3,
          json.dumps(first, ensure_ascii=False))
    check("origin count", first["by_origin"].get("awesome_muse_prompts") == 3
          and first["added_by_origin"] == {"awesome_muse_prompts": 2})

    lib = PromptLibrary(tgt)
    rows = lib.search(origin_type="awesome_muse_prompts", limit=100)
    by_slug = {r["external_id"]: r for r in rows}
    r = by_slug.get("new-one")
    check("markdown body as prompt, CRLF normalized",
          r is not None and r["prompt"] == "中文正文第一段\n参考图：严格按参考图人物生成。"
          and "\r" not in r["prompt"])
    check("field mapping new-one",
          r["title"] == "新条目一" and r["category"] == "测试专题"
          and r["tags"] == "awesome_muse_prompts Muse Video t1 人像"
          and r["aspect"] == "9:16" and r["duration_text"] == "5s"
          and r["duration_seconds"] == 5.0 and r["ref_requirement"] == "required"
          and r["source"] == "museaigen/awesome-muse-prompts · @alice"
          and r["source_url"] == "https://x.com/alice/status/1"
          and r["language"] == "中文"
          and "英文提示词：English body for new-one" in r["note"]
          and "原始页面：https://www.museaigen.com/zh/gallery/new-one" in r["note"]
          and "专题：测试专题（t1）" in r["note"]
          and r["provenance_type"] == "unknown"
          and "工作台来源 awesome_muse_prompts" in r["provenance_basis"],
          json.dumps({k: r[k] for k in ("title", "category", "tags", "aspect",
                                        "ref_requirement", "source", "source_url")},
                     ensure_ascii=False))
    img = by_slug.get("img-one")
    check("image kind without topic falls back to image category",
          img is not None and img["category"] == "图像提示词（Muse Image）"
          and img["aspect"] == "1:1" and img["ref_requirement"] == "none"
          and img["tags"] == "awesome_muse_prompts Muse Video 图像提示词（Muse Image） 人像",
          json.dumps({k: img[k] for k in ("category", "tags", "aspect")}, ensure_ascii=False))
    check("existing slug kept untouched, duplicate skipped",
          by_slug["existing-one"]["prompt"] == "已有正文。" and "dup-of-new" not in by_slug)
    lib.db.close()

    second = run_import(repo, tgt, dry_run=False)
    check("rerun idempotent", second["added"] == 0 and second["skipped_existing"] == 3
          and second["skipped_duplicates"] == 1 and second["total_in_db"] == 3,
          json.dumps({k: second[k] for k in ("added", "skipped_existing",
                                             "skipped_duplicates", "total_in_db")}))

    failed = [r for r in RESULTS if not r[1]]
    print(f"\n{len(RESULTS) - len(failed)}/{len(RESULTS)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
