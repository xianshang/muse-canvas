#!/usr/bin/env python3
"""P2 acceptance tests: import counts, dedupe, search, instantiate,
test writeback, character look lock/switch. Uses a temp DB."""
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from prompt_library import PromptLibrary  # noqa: E402

SNAPSHOT = Path(__file__).parent / "data" / "library_snapshot.json"
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond), detail))
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {detail}")
    return cond


def main():
    tmp = tempfile.mkdtemp(prefix="p2-test-")
    lib = PromptLibrary(Path(tmp) / "test.db")
    snap = json.loads(SNAPSHOT.read_text(encoding="utf-8"))
    n_self = len(snap.get("userPrompts", []))
    n_auto = len(snap.get("autoPrompts", []))
    n_builtin = len(snap.get("builtinPrompts", []))

    r1 = lib.import_snapshot(SNAPSHOT)
    check("import counts", r1["added"] == n_self + n_auto + n_builtin,
          f"added={r1['added']} self={n_self} auto={n_auto} builtin={n_builtin}")
    st = lib.stats()
    check("stats by origin",
          st["self_built"] == n_self and st["auto_collected"] == n_auto
          and st["builtin_template"] == n_builtin, json.dumps(st, ensure_ascii=False))

    r2 = lib.import_snapshot(SNAPSHOT)
    check("re-import dedupe", r2["added"] == 0
          and r2["skipped_duplicates"] == n_self + n_auto + n_builtin
          and lib.count() == n_self + n_auto + n_builtin, json.dumps(r2, ensure_ascii=False))

    ferris = lib.get_by_title("纪实写实·摩天轮男生自拍女生靠肩10秒")
    check("ferris-wheel ref=optional (pure prompt, optional suggestion only)",
          ferris and ferris["ref_requirement"] == "optional",
          f"ref={ferris['ref_requirement'] if ferris else None} "
          f"prov={ferris['provenance_type'] if ferris else None}")

    pure = lib.search(ref_requirement="none", limit=1000)
    req = lib.search(ref_requirement="required", limit=1000)
    check("search by ref_requirement", len(pure) > 0 and len(req) > 0,
          f"none={len(pure)} required={len(req)}")
    kw = lib.search(keyword="摩天轮")
    check("keyword search", any("摩天轮" in r["title"] for r in kw), f"hits={len(kw)}")
    cat = lib.search(category="纪实写实", limit=1000)
    check("category search", len(cat) > 0 and all(r["category"] == "纪实写实" for r in cat),
          f"hits={len(cat)}")
    tag = lib.search(tag="抖音", limit=1000)
    check("tag search", len(tag) > 0 and all("抖音" in r["tags"].split() for r in tag),
          f"hits={len(tag)}")
    short = lib.search(max_seconds=8, limit=1000)
    check("duration filter", len(short) > 0
          and all(r["duration_seconds"] <= 8 for r in short), f"hits={len(short)}")

    # instantiate: pure prompt must not gain a reference image
    p0 = pure[0]
    task = lib.instantiate(p0["id"])
    check("instantiate pure prompt", task["model"] == "muse-video-2.0"
          and "input_reference" not in task and task["prompt"] == p0["prompt"],
          f"title={p0['title']} seconds={task['seconds']} ratio={task['ratio']}")
    try:
        lib.instantiate(p0["id"], reference_asset_ids=["asset_x"])
        check("pure prompt rejects reference asset", False)
    except ValueError as e:
        check("pure prompt rejects reference asset", True, str(e)[:60])

    # instantiate: required reference fails without asset, works with asset
    r0 = req[0]
    try:
        lib.instantiate(r0["id"])
        check("required-ref without asset errors", False)
    except ValueError as e:
        check("required-ref without asset errors", True, str(e)[:60])
    task2 = lib.instantiate(r0["id"], reference_asset_ids=["asset_look_v1"])
    check("required-ref with asset instantiates",
          task2.get("input_reference") == "asset_look_v1"
          and task2["x_reference_asset_ids"] == ["asset_look_v1"],
          f"title={r0['title']}")

    # optional: no asset -> pure, with asset -> declared optional
    t_opt = lib.instantiate(ferris["id"])
    check("optional-ref without asset = pure prompt",
          "input_reference" not in t_opt and "可选" in t_opt.get("x_reference_note", ""))
    t_opt2 = lib.instantiate(ferris["id"], reference_asset_ids=["asset_a"])
    check("optional-ref with asset declared",
          t_opt2.get("input_reference") == "asset_a"
          and "可选" in t_opt2.get("x_reference_note", ""))

    # test writeback
    lib.record_test(ferris["id"], score=4.5, asset_id="asset_test_1",
                    note="纯提示词实测", method="pure_prompt")
    after = lib.get(ferris["id"])
    check("test writeback", after["tested"] == 1 and after["test_score"] == 4.5
          and after["test_asset_id"] == "asset_test_1")

    # character look lock / switch / history
    lib.lock_look("谢母", "asset_look_a", costume="深色旗袍", hairstyle="盘发")
    locked = lib.get_locked_look("谢母")["locked"]
    check("look lock v1", locked["version"] == 1 and locked["asset_id"] == "asset_look_a"
          and locked["status"] == "locked")
    lib.lock_look("谢母", "asset_look_b", costume="深色旗袍", hairstyle="盘发",
                  note="换版：面部更清晰")
    locked2 = lib.get_locked_look("谢母")["locked"]
    hist = lib.look_history("谢母")
    check("look switch v2 keeps history",
          locked2["version"] == 2 and locked2["asset_id"] == "asset_look_b"
          and len(hist) == 2 and hist[0]["status"] == "superseded"
          and hist[0]["asset_id"] == "asset_look_a")
    lib.link_character_prompt("谢母", ferris["id"])
    chars = lib.list_characters()
    check("character-prompt link", chars and ferris["id"] in chars[0]["linked_prompt_ids"])

    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
