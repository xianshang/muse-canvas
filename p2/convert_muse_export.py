#!/usr/bin/env python3
"""Convert a Muse Space prompt export JSON into p2/prompt_library.py's exact snapshot schema."""
import argparse
import json
import re
from pathlib import Path


def _extract_num_id(code: str, fallback: int):
    m = re.search(r"(\d+)$", code or "")
    return int(m.group(1)) if m else fallback


def convert(source_path: Path, out_paths: list[Path]) -> dict:
    raw = json.loads(source_path.read_text(encoding="utf-8"))
    items = raw["items"] if isinstance(raw, dict) and "items" in raw else raw

    user_prompts = []
    auto_prompts = []
    builtin_prompts = []

    for idx, it in enumerate(items, start=1):
        code = (it.get("code") or "").strip()
        group = (it.get("sourceGroup") or "").strip().lower()
        if not group:
            if code.startswith("MY"):
                group = "user"
            elif code.startswith("AU"):
                group = "auto"
            else:
                group = "builtin"

        tags_str = it.get("tagsText")
        if not isinstance(tags_str, str):
            tags_val = it.get("tags") or []
            tags_str = " ".join(str(t).strip() for t in tags_val if str(t).strip()) if isinstance(tags_val, list) else str(tags_val)

        # Preserve original Space rawNote verbatim so ref_requirement_of() and classify_provenance()
        # match the exact P2 heuristics (including MY085 ferris-wheel optional reference detection).
        raw_note = (it.get("rawNote") or "").strip()
        if not raw_note:
            raw_note = (it.get("notes") or "").strip()

        entry = {
            "external_id": code or it.get("id") or f"ITEM{idx:03d}",
            "code": code,
            "title": (it.get("title") or "").strip(),
            "category": (it.get("category") or "").strip(),
            "language": (it.get("language") or "中文").strip(),
            "aspect": (it.get("aspectRatio") or "").strip(),
            "duration": (it.get("durationLabel") or (f"{it['durationSec']}秒" if it.get("durationSec") else "")).strip(),
            "needsRef": bool(it.get("requiresReference")),
            "tags": tags_str.strip(),
            "prompt": (it.get("promptText") or "").strip(),
            "negative": (it.get("negativePrompt") or "").strip(),
            "note": raw_note,
            "createdAt": (it.get("createdDate") or "").strip(),
        }
        if it.get("subtitle"):
            entry["subtitle"] = str(it["subtitle"]).strip()
        if it.get("trendNote"):
            entry["trendNote"] = str(it["trendNote"]).strip()
        if it.get("sourceUrl") and "http" not in entry["note"]:
            entry["sourceUrl"] = str(it["sourceUrl"]).strip()

        if group == "user":
            entry["id"] = _extract_num_id(code, idx)
            user_prompts.append(entry)
        elif group == "auto":
            entry["id"] = _extract_num_id(code, idx)
            auto_prompts.append(entry)
        else:
            entry["id"] = it.get("id") or code or f"builtin-{idx}"
            builtin_prompts.append(entry)

    snapshot = {
        "schema": "muse-canvas-p2-snapshot/1.0",
        "source": str(source_path),
        "exportedAt": raw.get("exportedAt", "") if isinstance(raw, dict) else "",
        "userPrompts": user_prompts,
        "autoPrompts": auto_prompts,
        "builtinPrompts": builtin_prompts,
    }

    payload = json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n"
    for out in out_paths:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(payload, encoding="utf-8")

    return {
        "total": len(user_prompts) + len(auto_prompts) + len(builtin_prompts),
        "userPrompts": len(user_prompts),
        "autoPrompts": len(auto_prompts),
        "builtinPrompts": len(builtin_prompts),
        "outputs": [str(p) for p in out_paths],
    }


def main():
    ap = argparse.ArgumentParser(
        description="Convert a Muse prompt export JSON into p2/data/library_snapshot.json"
    )
    ap.add_argument("source_pos", nargs="?", help="Input Muse export JSON path")
    ap.add_argument("out_pos", nargs="?", help="Optional output snapshot JSON path")
    ap.add_argument("--source", help="Input Muse export JSON path")
    ap.add_argument("--out", action="append", default=[], help="Output snapshot JSON path(s)")
    args = ap.parse_args()
    src = args.source or args.source_pos
    if not src:
        ap.error("Please provide the source JSON path (e.g. python3 p2/convert_muse_export.py muse_prompt_library.json)")
    outs = [Path(p) for p in args.out]
    if args.out_pos:
        outs.append(Path(args.out_pos))
    if not outs:
        outs = [Path(__file__).resolve().parent / "data" / "library_snapshot.json"]
    res = convert(Path(src), outs)
    print(json.dumps(res, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
