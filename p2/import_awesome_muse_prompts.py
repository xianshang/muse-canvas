#!/usr/bin/env python3
"""把 museaigen/awesome-muse-prompts 仓库的提示词补进 P2 本地提示词库。

来源：GitHub 仓库 museaigen/awesome-muse-prompts
  - README.md / README_ZH.md 与 topics/*.md / topics/*.zh.md 的卡片（<pre> 是正文）
  - data/prompts.json 提供结构化元数据（标题/专题/模型/画幅/标签/原帖/原始页面）
  用 --repo 指向本地克隆；不传时先用 /workspace/awesome-muse-prompts，
  再不行就从 raw.githubusercontent.com 下载到临时目录（纯标准库）。

口径与库里已有的 108 条 awesome_muse_prompts 一致：
- origin_type = awesome_muse_prompts，external_id = museaigen gallery slug；
- 中文正文进 prompt，英文标题/标签/提示词进 note，仓库与作者进 source；
- 库里已有同 slug 的跳过；同标题同正文（content_hash）的也跳过；
- 支持 --dry-run（不写库），可反复运行。
"""
import argparse
import glob
import hashlib
import html
import json
import re
import sqlite3
import sys
import tempfile
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from prompt_library import (  # noqa: E402
    DEFAULT_DB, ORIGINS, REF_NONE, REF_REQUIRED, PromptLibrary, classify_provenance,
)

ORIGIN = "awesome_muse_prompts"
SOURCE_REPO = "museaigen/awesome-muse-prompts"
RAW_BASE = "https://raw.githubusercontent.com/museaigen/awesome-muse-prompts/main"
DEFAULT_REPO = Path("/workspace/awesome-muse-prompts")
DEFAULT_TARGET = DEFAULT_DB.resolve()
PLACEHOLDER_RE = re.compile(
    r"@image\s*\d+|\[图\s*\d+\]|@图\s*\d+|参考图|参考图片|第一张图|图\s*1", re.IGNORECASE)
CARD_RE = re.compile(r"<td[^>]*>(.*?)</td>", re.S)
PRE_RE = re.compile(r"<pre>(.*?)</pre>", re.S)
SLUG_RE = re.compile(r"gallery/([a-z0-9\-]+)")
HANDLE_RE = re.compile(r"(?:x\.com|twitter\.com)/([^/?#]+)")


# ---------- repo loading ----------
def _download(url, dest):
    req = urllib.request.Request(url, headers={"User-Agent": "muse-canvas-ld/1.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        dest.write_bytes(resp.read())


def _download_repo(dest):
    dest = Path(dest)
    (dest / "data").mkdir(parents=True, exist_ok=True)
    (dest / "topics").mkdir(parents=True, exist_ok=True)
    _download(f"{RAW_BASE}/data/prompts.json", dest / "data" / "prompts.json")
    for name in ("README.md", "README_ZH.md"):
        _download(f"{RAW_BASE}/{name}", dest / name)
    data = json.loads((dest / "data" / "prompts.json").read_text(encoding="utf-8"))
    for topic in data.get("topics", []):
        slug = topic["slug"]
        for suffix in (".md", ".zh.md"):
            _download(f"{RAW_BASE}/topics/{slug}{suffix}", dest / "topics" / f"{slug}{suffix}")
    return dest


def ensure_repo(repo=None):
    """返回含 README.md / README_ZH.md / topics/ / data/prompts.json 的目录。"""
    if repo:
        p = Path(repo)
        if not (p / "data" / "prompts.json").exists():
            raise SystemExit(f"repo not found or missing data/prompts.json: {p}")
        return p
    if (DEFAULT_REPO / "data" / "prompts.json").exists():
        return DEFAULT_REPO
    return _download_repo(tempfile.mkdtemp(prefix="amp-repo-"))


def _clean_text(text):
    return html.unescape(text or "").replace("\r\n", "\n").replace("\r", "\n").strip()


def parse_cards(text):
    """卡片表格：每个 <td> 里 gallery 链接给出 slug，<pre> 给出正文。"""
    out = {}
    for m in CARD_RE.finditer(text or ""):
        chunk = m.group(1)
        pre = PRE_RE.search(chunk)
        if not pre:
            continue
        slug = SLUG_RE.search(chunk)
        if not slug:
            continue
        out[slug.group(1)] = _clean_text(pre.group(1))
    return out


def collect_markdown(repo_dir):
    """README + topics/*.md 的全部卡片正文，返回 (中文 {slug: body}, 英文 {slug: body})。"""
    repo_dir = Path(repo_dir)
    zh, en = {}, {}
    zh_files = [repo_dir / "README_ZH.md"] + sorted(
        Path(p) for p in glob.glob(str(repo_dir / "topics" / "*.zh.md")))
    en_files = [repo_dir / "README.md"] + sorted(
        Path(p) for p in glob.glob(str(repo_dir / "topics" / "*.md"))
        if not p.endswith(".zh.md"))
    for f in zh_files:
        if f.exists():
            zh.update(parse_cards(f.read_text(encoding="utf-8")))
    for f in en_files:
        if f.exists():
            en.update(parse_cards(f.read_text(encoding="utf-8")))
    return zh, en


# ---------- record building ----------
def _topic_category(item, topics):
    topic_slug = (item.get("topicSlug") or "").strip()
    if topic_slug and topic_slug in topics:
        return topics[topic_slug]["titleZh"]
    if (item.get("kind") or "").strip() == "image":
        return "图像提示词（Muse Image）"
    return "其他视频示例"


def author_handle(url):
    m = HANDLE_RE.search(url or "")
    return f"@{m.group(1)}" if m else ""


def build_record(item, topics, zh_body, en_body, now_iso):
    """repo 条目 -> P2 prompts 记录（与工作台已导入的 108 条同口径）。"""
    slug = (item.get("slug") or "").strip()
    title = (item.get("titleZh") or "").strip() or (item.get("titleEn") or "").strip() or slug
    prompt = (zh_body or _clean_text(item.get("promptZh"))).strip()
    prompt_en = (en_body or _clean_text(item.get("promptEn"))).strip()
    topic_slug = (item.get("topicSlug") or "").strip()
    topic_title = topics.get(topic_slug, {}).get("titleZh", "") if topic_slug else ""
    category = _topic_category(item, topics)
    source_url = (item.get("sourceUrl") or "").strip()
    page_url = (item.get("urlZh") or item.get("urlEn") or "").strip()
    model_name = (item.get("modelName") or item.get("modelId") or "").strip()
    model_id = (item.get("modelId") or "").strip()
    handle = author_handle(source_url)
    tags = []
    for tag in [ORIGIN, model_name, topic_slug or category,
                *[(t or "").strip() for t in (item.get("tagsZh") or [])]]:
        if tag and tag not in tags:
            tags.append(tag)

    note = "\n".join(line for line in [
        "独立来源：awesome-muse-prompts（Museaigen 示例集）",
        f"来源仓库：{SOURCE_REPO}",
        "来源仓库标注许可：MIT（仅指仓库；提示词与素材权利归原作者）",
        f"原始页面：{page_url}" if page_url else "",
        f"专题：{topic_title}（{topic_slug}）" if topic_slug else "",
        f"作者：{handle}" if handle else "",
        f"原帖：{source_url}" if source_url else "",
        f"模型：{model_name}（{model_id}）" if model_name else "",
        f"英文标题：{(item.get('titleEn') or '').strip()}" if item.get("titleEn") else "",
        f"英文标签：{', '.join(item.get('tagsEn') or [])}" if item.get("tagsEn") else "",
        f"英文提示词：{prompt_en}" if prompt_en else "",
    ] if line)

    prov, basis = classify_provenance(ORIGIN, note)
    if prov == "unknown":
        basis = f"工作台来源 {ORIGIN}，备注未标明出处类型"

    rec = {
        "origin_type": ORIGIN,
        "external_id": slug,
        "title": title,
        "category": category,
        "tags": " ".join(tags),
        "aspect": (item.get("ratio") or "").strip(),
        "duration_text": "5s",
        "duration_seconds": 5.0,
        "language": "中文",
        "ref_requirement": REF_REQUIRED if PLACEHOLDER_RE.search(prompt) else REF_NONE,
        "prompt": prompt,
        "negative": "",
        "note": note,
        "source": f"{SOURCE_REPO} · {handle}" if handle else SOURCE_REPO,
        "source_url": source_url or page_url,
        "provenance_type": prov,
        "provenance_basis": basis,
        "source_created_at": now_iso,
    }
    rec["content_hash"] = hashlib.sha256(
        (title + "\n" + prompt).encode("utf-8")).hexdigest()
    return rec


# ---------- import ----------
def _existing(target_path):
    p = Path(target_path)
    if not p.exists():
        return set(), set(), {}
    db = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
    try:
        hashes = {r[0] for r in db.execute("SELECT content_hash FROM prompts")}
        slugs = {r[0] for r in db.execute(
            "SELECT external_id FROM prompts WHERE origin_type=? AND external_id<>''",
            (ORIGIN,))}
        counts = dict(db.execute("SELECT origin_type, COUNT(*) FROM prompts GROUP BY 1"))
    finally:
        db.close()
    return hashes, slugs, counts


def run_import(repo=None, target=DEFAULT_TARGET, dry_run=False):
    repo_dir = ensure_repo(repo)
    data = json.loads((repo_dir / "data" / "prompts.json").read_text(encoding="utf-8"))
    items = data.get("prompts", [])
    topics = {t["slug"]: t for t in data.get("topics", [])}
    zh_md, en_md = collect_markdown(repo_dir)

    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    records, mismatch = [], []
    for item in items:
        slug = (item.get("slug") or "").strip()
        zh_body, en_body = zh_md.get(slug), en_md.get(slug)
        if (item.get("promptZh") or "").strip() and zh_body is not None \
                and _clean_text(item.get("promptZh")) != zh_body:
            mismatch.append(slug)
        records.append(build_record(item, topics, zh_body, en_body, now_iso))

    md_slugs = set(zh_md) | set(en_md)
    json_slugs = {(i.get("slug") or "").strip() for i in items}

    if dry_run:
        seen, existing_slugs, existing_counts = _existing(target)
        added = existing = dup = 0
        added_by_origin, dup_by_origin = {}, {}
        for rec in records:
            if rec["external_id"] in existing_slugs:
                existing += 1
            elif rec["content_hash"] in seen:
                dup += 1
                dup_by_origin[ORIGIN] = dup_by_origin.get(ORIGIN, 0) + 1
            else:
                seen.add(rec["content_hash"])
                added += 1
                added_by_origin[ORIGIN] = added_by_origin.get(ORIGIN, 0) + 1
        final_counts = dict(existing_counts)
        if added:
            final_counts[ORIGIN] = final_counts.get(ORIGIN, 0) + added
        total_in_db = sum(final_counts.values())
    else:
        lib = PromptLibrary(target)
        try:
            hashes, slugs, _ = _existing(target)
            to_add, existing, dup = [], 0, 0
            dup_by_origin = {}
            for rec in records:
                if rec["external_id"] in slugs:
                    existing += 1
                elif rec["content_hash"] in hashes:
                    dup += 1
                    dup_by_origin[ORIGIN] = dup_by_origin.get(ORIGIN, 0) + 1
                else:
                    hashes.add(rec["content_hash"])
                    slugs.add(rec["external_id"])
                    to_add.append(rec)
            res = lib.import_records(to_add)
            added = res["added"]
            dup += res["skipped_duplicates"]
            added_by_origin = {ORIGIN: added}
            final_counts = {o: lib.count(o) for o in ORIGINS}
            total_in_db = res["total_in_db"]
        finally:
            lib.db.close()

    return {
        "source": str(repo_dir),
        "db": str(target),
        "dry_run": bool(dry_run),
        "repo_prompts": len(items),
        "markdown_prompts": {"zh": len(zh_md), "en": len(en_md),
                             "union": len(md_slugs)},
        "markdown_not_in_json": sorted(md_slugs - json_slugs),
        "json_not_in_markdown": sorted(json_slugs - md_slugs),
        "markdown_body_mismatch": mismatch,
        "candidates": len(records),
        "added": added,
        "skipped_existing": existing,
        "skipped_duplicates": dup,
        "total_in_db": total_in_db,
        "by_origin": final_counts,
        "added_by_origin": added_by_origin,
        "skipped_duplicates_by_origin": dup_by_origin,
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description="导入 museaigen/awesome-muse-prompts 到 P2 提示词库")
    ap.add_argument("--repo", default="", help="本地克隆目录（默认 /workspace/awesome-muse-prompts，缺则下载）")
    ap.add_argument("--db", "--target", dest="db", default=str(DEFAULT_TARGET),
                    help="P2 提示词库 prompt_library.db 路径")
    ap.add_argument("--dry-run", action="store_true", help="只统计，不写库")
    args = ap.parse_args(argv)
    result = run_import(args.repo or None, args.db, args.dry_run)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
