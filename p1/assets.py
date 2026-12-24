#!/usr/bin/env python3
"""Minimal local asset library: SQLite metadata + content-addressed files."""
import hashlib
import json
import sqlite3
import time
from pathlib import Path


class AssetLibrary:
    def __init__(self, root):
        self.root = Path(root)
        self.files = self.root / "files"
        self.files.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.root / "assets.db", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("""CREATE TABLE IF NOT EXISTS assets (
            id TEXT PRIMARY KEY, sha256 TEXT UNIQUE, kind TEXT, filename TEXT,
            mime TEXT, size INTEGER, prompt TEXT, model TEXT, params TEXT,
            task_id TEXT, source TEXT, created REAL)""")
        self.db.commit()

    def add_bytes(self, data, kind="video", filename="asset.bin", mime="application/octet-stream",
                  prompt="", model="", params=None, task_id="", source=""):
        sha = hashlib.sha256(data).hexdigest()
        row = self.db.execute("SELECT * FROM assets WHERE sha256=?", (sha,)).fetchone()
        if row:
            return dict(row) | {"deduplicated": True}
        ext = Path(filename).suffix or ".bin"
        path = self.files / sha[:2] / f"{sha}{ext}"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        asset_id = f"asset_{sha[:16]}"
        self.db.execute("INSERT INTO assets VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                        (asset_id, sha, kind, filename, mime, len(data), prompt, model,
                         json.dumps(params or {}, ensure_ascii=False), task_id, source,
                         time.time()))
        self.db.commit()
        return self.get(asset_id) | {"deduplicated": False}

    def get(self, asset_id):
        row = self.db.execute("SELECT * FROM assets WHERE id=?", (asset_id,)).fetchone()
        if not row:
            return None
        out = dict(row)
        out["params"] = json.loads(out["params"] or "{}")
        ext = Path(out["filename"]).suffix or ".bin"
        out["path"] = str(self.files / out["sha256"][:2] / f"{out['sha256']}{ext}")
        return out

    def list(self, kind=None, limit=50):
        q = "SELECT id FROM assets"
        args = []
        if kind:
            q += " WHERE kind=?"; args.append(kind)
        q += " ORDER BY created DESC LIMIT ?"; args.append(limit)
        return [self.get(r[0]) for r in self.db.execute(q, args).fetchall()]


if __name__ == "__main__":
    import sys
    lib = AssetLibrary(Path(__file__).parent / "assets")
    print(json.dumps(lib.list(), ensure_ascii=False, indent=2))
