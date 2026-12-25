#!/usr/bin/env python3
"""Audio-source channel library: BGM / SFX / ambience / voice.

SQLite metadata + content-addressed files (same dedupe idea as p1 assets).
Every item carries a license tag; unknown-license audio must not silently
ship in a commercial export.
"""
import hashlib
import json
import sqlite3
import time
from pathlib import Path

CATEGORIES = ("bgm", "sfx", "ambience", "voice")
# commercial: 可商用 / attribution: 需署名 / personal: 仅个人 / unknown: 未知
LICENSES = ("commercial", "attribution", "personal", "unknown")


class LicenseError(RuntimeError):
    pass


class AudioLibrary:
    def __init__(self, root):
        self.root = Path(root)
        self.files = self.root / "files"
        self.files.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.root / "audio.db", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("""CREATE TABLE IF NOT EXISTS audio_items (
            id TEXT PRIMARY KEY, sha256 TEXT UNIQUE, category TEXT, title TEXT,
            filename TEXT, mime TEXT, size INTEGER, duration REAL,
            license TEXT DEFAULT 'unknown', source TEXT DEFAULT '',
            attribution TEXT DEFAULT '', tags TEXT DEFAULT '',
            created REAL)""")
        self.db.commit()

    def add_bytes(self, data, category, title="", filename="audio.wav",
                  mime="audio/wav", duration=None, license="unknown",
                  source="", attribution="", tags=""):
        if category not in CATEGORIES:
            raise ValueError(f"category must be one of {CATEGORIES}")
        if license not in LICENSES:
            raise ValueError(f"license must be one of {LICENSES}")
        sha = hashlib.sha256(data).hexdigest()
        row = self.db.execute("SELECT * FROM audio_items WHERE sha256=?",
                              (sha,)).fetchone()
        if row:
            return self._out(row) | {"deduplicated": True}
        ext = Path(filename).suffix or ".wav"
        path = self.files / sha[:2] / f"{sha}{ext}"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        item_id = f"audio_{sha[:16]}"
        self.db.execute(
            "INSERT INTO audio_items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (item_id, sha, category, title, filename, mime, len(data),
             duration, license, source, attribution, tags, time.time()))
        self.db.commit()
        return self.get(item_id) | {"deduplicated": False}

    def add_file(self, path, category, **kw):
        p = Path(path)
        kw.setdefault("filename", p.name)
        kw.setdefault("title", p.stem)
        return self.add_bytes(p.read_bytes(), category, **kw)

    def _out(self, row):
        out = dict(row)
        ext = Path(out["filename"]).suffix or ".wav"
        out["path"] = str(self.files / out["sha256"][:2] /
                          f"{out['sha256']}{ext}")
        return out

    def get(self, item_id):
        row = self.db.execute("SELECT * FROM audio_items WHERE id=?",
                              (item_id,)).fetchone()
        return self._out(row) if row else None

    def list(self, category=None, license=None, limit=100):
        q, args = "SELECT * FROM audio_items WHERE 1=1", []
        if category:
            q += " AND category=?"; args.append(category)
        if license:
            q += " AND license=?"; args.append(license)
        q += " ORDER BY created DESC LIMIT ?"; args.append(limit)
        return [self._out(r) for r in self.db.execute(q, args).fetchall()]

    def check_export(self, item_ids, commercial=False, strict=False):
        """Validate licenses for an export.

        Rules:
        - commercial export: 'personal' and 'unknown' are violations;
          'attribution' is allowed but produces an attribution notice.
        - non-commercial export: 'unknown'/'personal' produce warnings.
        - strict=True turns violations into LicenseError (拦截);
          strict=False returns them as warnings (警告放行).
        Returns {"violations": [...], "warnings": [...], "attributions": [...]}
        """
        violations, warnings, attributions = [], [], []
        for item_id in item_ids:
            item = self.get(item_id)
            if item is None:
                violations.append({"id": item_id, "license": "missing",
                                   "reason": "音源不存在"})
                continue
            lic = item["license"]
            entry = {"id": item_id, "title": item["title"], "license": lic}
            if lic == "attribution":
                attributions.append(entry | {
                    "attribution": item["attribution"] or item["source"]})
            if commercial and lic in ("personal", "unknown"):
                violations.append(entry | {
                    "reason": "未知授权不得商用" if lic == "unknown"
                    else "仅个人授权不得商用"})
            elif lic == "unknown":
                warnings.append(entry | {"reason": "授权未知，导出前请确认"})
            elif lic == "personal" and not commercial:
                warnings.append(entry | {"reason": "仅个人使用授权"})
        if strict and violations:
            raise LicenseError(
                "授权校验拦截: " + json.dumps(violations, ensure_ascii=False))
        return {"violations": violations, "warnings": warnings,
                "attributions": attributions}
