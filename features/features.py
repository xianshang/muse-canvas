#!/usr/bin/env python3
"""功能对齐补齐：场景卡 / 封面 / 每集提示词包 / 素材上传 / 待确认指派。

对齐对象是和避分享的「短视频项目空间」功能清单（只读参考，未改其数据）。
本模块自有 SQLite（features/data/features.db），只按 id 引用 p1 资产库、
p2 提示词库、p3 编排库、channels 记账库，不改它们的结构。

场景卡与人物定妆同构：锁定版固定引用、换版显式操作、旧版 superseded
留历史。镜头绑场景卡后，实例化拼词规则明确：include_scene=True（默认）
时在提示词前拼「[场景：名] 地点，时间，光线，氛围。」；关闭则不拼。
必须参考图镜头可用场景锁定版参考图作资产绑定来源（bind 时显式
apply_ref_asset=True 才写入编排库 ref_asset_id，不静默绑定）。

封面本地 PIL 合成（底图：定妆图/成片抽帧/生图渠道 mock/纯色渐变占位，
占位明确标注）；提示词包 Markdown+JSON 双导出且可回读校验；
素材导入做类型校验+sha256 去重+授权标注；待确认指派与 P3 四道门衔接。
"""
import argparse
import hashlib
import json
import mimetypes
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parent
for _p in ("p1", "p2", "p3", "p4", "channels"):
    sys.path.insert(0, str(ROOT / _p))

from assets import AssetLibrary              # noqa: E402
from prompt_library import PromptLibrary     # noqa: E402
from orchestrator import Orchestrator, GATES, GATE_LABELS  # noqa: E402

DEFAULT_DB = HERE / "data" / "features.db"
LICENSES = ("commercial", "attribution", "personal_only", "unknown")
LICENSE_LABELS = {"commercial": "可商用", "attribution": "需署名",
                  "personal_only": "仅个人", "unknown": "未知授权"}
MEDIA_KINDS = {".png": "image", ".jpg": "image", ".jpeg": "image",
               ".webp": "image", ".gif": "image",
               ".mp3": "audio", ".wav": "audio", ".m4a": "audio",
               ".aac": "audio", ".flac": "audio", ".ogg": "audio",
               ".mp4": "video", ".mov": "video", ".webm": "video",
               ".mkv": "video"}
COVER_SIZES = {"vertical_9_16": (1080, 1920), "square_1_1": (1080, 1080)}
FONT_CANDIDATES = [
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]

SCHEMA = """
CREATE TABLE IF NOT EXISTS scene_cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  location TEXT DEFAULT '', time_of_day TEXT DEFAULT '',
  lighting TEXT DEFAULT '', mood TEXT DEFAULT '',
  description TEXT DEFAULT '', created REAL);
CREATE TABLE IF NOT EXISTS scene_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scene_id INTEGER NOT NULL REFERENCES scene_cards(id),
  version INTEGER NOT NULL,
  asset_id TEXT NOT NULL,             -- 参考图资产 id（p1 资产库）
  note TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'locked',  -- locked / superseded
  created REAL,
  UNIQUE(scene_id, version));
CREATE TABLE IF NOT EXISTS scene_prompts (
  scene_id INTEGER NOT NULL, prompt_id INTEGER NOT NULL,
  PRIMARY KEY (scene_id, prompt_id));
CREATE TABLE IF NOT EXISTS shot_scenes (
  shot_id INTEGER PRIMARY KEY,
  scene_id INTEGER NOT NULL, scene_version_id INTEGER,
  include_scene INTEGER NOT NULL DEFAULT 1, bound_at REAL);
CREATE TABLE IF NOT EXISTS covers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL, episode INTEGER NOT NULL,
  asset_id TEXT NOT NULL, size_name TEXT NOT NULL,
  title TEXT DEFAULT '', background_source TEXT DEFAULT '',
  manifest TEXT DEFAULT '{}', created REAL);
CREATE TABLE IF NOT EXISTS media_imports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id TEXT NOT NULL, kind TEXT NOT NULL, filename TEXT DEFAULT '',
  tags TEXT DEFAULT '', source TEXT DEFAULT '',
  license TEXT NOT NULL DEFAULT 'unknown',
  project_id INTEGER, deduplicated INTEGER DEFAULT 0, created REAL);
CREATE TABLE IF NOT EXISTS todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, project_id INTEGER, episode INTEGER,
  shot_id INTEGER, gate TEXT DEFAULT '',
  assignee TEXT NOT NULL DEFAULT '', due_at REAL,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending/approved/rejected
  note TEXT DEFAULT '', created REAL, decided_at REAL);
CREATE TABLE IF NOT EXISTS gate_assignees (
  project_id INTEGER NOT NULL, episode INTEGER NOT NULL, gate TEXT NOT NULL,
  assignee TEXT NOT NULL DEFAULT '', due_at REAL, updated REAL,
  PRIMARY KEY (project_id, episode, gate));
"""


def _now():
    return time.time()


def parse_due(value):
    """Accept epoch float or 'YYYY-MM-DD[ HH:MM]' local time."""
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        return float(value)
    for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return time.mktime(time.strptime(str(value), fmt))
        except ValueError:
            continue
    raise ValueError(f"截止时间格式无法解析: {value!r}（用 YYYY-MM-DD HH:MM）")


class Features:
    def __init__(self, db_path=DEFAULT_DB, prompt_db=None, orch_db=None,
                 asset_root=None, channels_db=None):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.db_path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self.db.commit()
        self.asset_root = asset_root or str(ROOT / "p1" / "assets")
        self.orch_db = orch_db or str(ROOT / "p3" / "data" / "orchestrator.db")
        self.channels_db = channels_db or str(
            ROOT / "channels" / "data" / "channels.db")
        self.library = PromptLibrary(prompt_db) if prompt_db else PromptLibrary()
        self.assets = AssetLibrary(self.asset_root)
        self._orch = None

    @property
    def orch(self):
        if self._orch is None:
            self._orch = Orchestrator(self.orch_db, None, self.asset_root)
            self._orch.library = self.library
        return self._orch

    # ======================================================================
    # 1. 场景卡
    # ======================================================================
    def create_scene_card(self, name, location="", time_of_day="",
                          lighting="", mood="", description=""):
        cur = self.db.execute(
            "INSERT OR IGNORE INTO scene_cards (name,location,time_of_day,"
            "lighting,mood,description,created) VALUES (?,?,?,?,?,?,?)",
            (name, location, time_of_day, lighting, mood, description, _now()))
        self.db.commit()
        return self.get_scene_card(name) | {"created_new": bool(cur.rowcount)}

    def _scene(self, name):
        row = self.db.execute("SELECT * FROM scene_cards WHERE name=?",
                              (name,)).fetchone()
        if not row:
            raise KeyError(f"scene card {name} not found")
        return dict(row)

    def lock_scene(self, name, asset_id, note=""):
        """First lock = v1; locking again is an explicit version switch."""
        card = self.create_scene_card(name)
        cur_max = self.db.execute(
            "SELECT MAX(version) FROM scene_versions WHERE scene_id=?",
            (card["id"],)).fetchone()[0] or 0
        self.db.execute(
            "UPDATE scene_versions SET status='superseded'"
            " WHERE scene_id=? AND status='locked'", (card["id"],))
        self.db.execute(
            "INSERT INTO scene_versions (scene_id,version,asset_id,note,"
            "status,created) VALUES (?,?,?,?,'locked',?)",
            (card["id"], cur_max + 1, asset_id, note, _now()))
        self.db.commit()
        return self.get_scene_card(name)

    def get_scene_card(self, name):
        card = self._scene(name)
        locked = self.db.execute(
            "SELECT * FROM scene_versions WHERE scene_id=? AND status='locked'",
            (card["id"],)).fetchone()
        card["locked"] = dict(locked) if locked else None
        card["history"] = [dict(r) for r in self.db.execute(
            "SELECT * FROM scene_versions WHERE scene_id=? ORDER BY version",
            (card["id"],)).fetchall()]
        card["linked_prompt_ids"] = [r[0] for r in self.db.execute(
            "SELECT prompt_id FROM scene_prompts WHERE scene_id=?",
            (card["id"],)).fetchall()]
        card["bound_shot_ids"] = [r[0] for r in self.db.execute(
            "SELECT shot_id FROM shot_scenes WHERE scene_id=?",
            (card["id"],)).fetchall()]
        return card

    def list_scene_cards(self):
        return [self.get_scene_card(r["name"]) for r in self.db.execute(
            "SELECT name FROM scene_cards ORDER BY id").fetchall()]

    def link_scene_prompt(self, name, prompt_id):
        card = self._scene(name)
        if not self.library.get(prompt_id):
            raise KeyError(f"prompt id {prompt_id} not found")
        self.db.execute("INSERT OR IGNORE INTO scene_prompts VALUES (?,?)",
                        (card["id"], prompt_id))
        self.db.commit()
        return {"scene": name, "prompt_id": prompt_id, "linked": True}

    def scene_prompt_text(self, name):
        """拼词片段（规则固定）：[场景：名] 地点，时间，光线，氛围。描述"""
        card = self._scene(name)
        parts = [p for p in (card["location"], card["time_of_day"],
                             card["lighting"], card["mood"]) if p]
        text = f"[场景：{card['name']}]"
        if parts:
            text += " " + "，".join(parts) + "。"
        if card["description"]:
            text += card["description"]
        return text

    def bind_scene_to_shot(self, shot_id, scene_name, include_scene=True,
                           apply_ref_asset=False):
        """绑镜头并快照锁定版本。apply_ref_asset=True 且镜头条目必须
        参考图、且尚无 ref 资产时，用场景锁定版参考图作绑定来源。"""
        card = self.get_scene_card(scene_name)
        shot = self.orch.get_shot(shot_id)
        locked = card["locked"]
        self.db.execute(
            "INSERT OR REPLACE INTO shot_scenes VALUES (?,?,?,?,?)",
            (shot_id, card["id"], locked["id"] if locked else None,
             1 if include_scene else 0, _now()))
        self.db.commit()
        applied_ref = ""
        if apply_ref_asset and locked and not shot["ref_asset_id"] \
                and shot["prompt_id"]:
            prompt = self.library.get(shot["prompt_id"])
            if prompt["ref_requirement"] == "required":
                self.orch.bind_ref_asset(shot_id, locked["asset_id"])
                applied_ref = locked["asset_id"]
        return {"shot_id": shot_id, "scene": scene_name,
                "scene_version": locked["version"] if locked else None,
                "scene_asset_id": locked["asset_id"] if locked else "",
                "include_scene": bool(include_scene),
                "applied_ref_asset_id": applied_ref,
                "scene_prompt_text": self.scene_prompt_text(scene_name),
                "shot_status": self.orch.get_shot(shot_id)["status"]}

    def shot_scene(self, shot_id):
        row = self.db.execute(
            "SELECT ss.*, sc.name AS scene_name, sv.version AS scene_version,"
            " sv.asset_id AS scene_asset_id FROM shot_scenes ss"
            " JOIN scene_cards sc ON sc.id=ss.scene_id"
            " LEFT JOIN scene_versions sv ON sv.id=ss.scene_version_id"
            " WHERE ss.shot_id=?", (shot_id,)).fetchone()
        return dict(row) if row else None

    def compose_shot_prompt(self, shot_id, include_scene=None):
        """实例化拼词：场景片段（可关闭）+ 镜头描述 + 台词 + 条目模板。"""
        shot = self.orch.get_shot(shot_id)
        binding = self.shot_scene(shot_id)
        use_scene = bool(binding) and (
            binding["include_scene"] if include_scene is None
            else include_scene)
        segments = []
        if use_scene:
            segments.append(self.scene_prompt_text(binding["scene_name"]))
        segments.append(shot["description"])
        if shot["dialogue"]:
            segments.append(f"台词：「{shot['dialogue']}」")
        if shot["prompt_id"]:
            prompt = self.library.get(shot["prompt_id"])
            segments.append(f"[绑定条目模板] {prompt['prompt']}")
        return {"shot_id": shot_id, "include_scene": use_scene,
                "scene": binding["scene_name"] if binding else "",
                "prompt": "\n".join(s for s in segments if s)}


    # ======================================================================
    # 1b. 声音锁定（与人物定妆同构的角色声音档案）
    # ======================================================================
    def _voice_schema(self):
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS voice_profiles (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          character_name TEXT UNIQUE NOT NULL,
          age TEXT DEFAULT '', pitch TEXT DEFAULT '', pace TEXT DEFAULT '',
          accent TEXT DEFAULT '', emotion_baseline TEXT DEFAULT '',
          description TEXT DEFAULT '', created REAL);
        CREATE TABLE IF NOT EXISTS voice_versions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          profile_id INTEGER NOT NULL REFERENCES voice_profiles(id),
          version INTEGER NOT NULL,
          reference_asset_id TEXT DEFAULT '',   -- 参考音频资产（可空）
          tts_provider TEXT DEFAULT '', voice_id TEXT DEFAULT '',
          note TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT 'locked',
          created REAL, UNIQUE(profile_id, version));
        """)
        self.db.commit()

    def create_voice_profile(self, character_name, age="", pitch="",
                             pace="", accent="", emotion_baseline="",
                             description=""):
        self._voice_schema()
        cur = self.db.execute(
            "INSERT OR IGNORE INTO voice_profiles (character_name,age,pitch,"
            "pace,accent,emotion_baseline,description,created)"
            " VALUES (?,?,?,?,?,?,?,?)",
            (character_name, age, pitch, pace, accent, emotion_baseline,
             description, _now()))
        self.db.commit()
        return self.get_voice_profile(character_name) | {
            "created_new": bool(cur.rowcount)}

    def _voice_profile_row(self, character_name):
        self._voice_schema()
        row = self.db.execute(
            "SELECT * FROM voice_profiles WHERE character_name=?",
            (character_name,)).fetchone()
        if not row:
            raise KeyError(f"voice profile {character_name} not found")
        return dict(row)

    def lock_voice(self, character_name, reference_asset_id="",
                   tts_provider="", voice_id="", note="", **profile_kw):
        """锁定声音版本；再锁=显式换版，旧版 superseded 留历史。"""
        self.create_voice_profile(character_name, **profile_kw)
        prof = self._voice_profile_row(character_name)
        cur_max = self.db.execute(
            "SELECT MAX(version) FROM voice_versions WHERE profile_id=?",
            (prof["id"],)).fetchone()[0] or 0
        self.db.execute(
            "UPDATE voice_versions SET status='superseded'"
            " WHERE profile_id=? AND status='locked'", (prof["id"],))
        self.db.execute(
            "INSERT INTO voice_versions (profile_id,version,"
            "reference_asset_id,tts_provider,voice_id,note,status,created)"
            " VALUES (?,?,?,?,?,?,'locked',?)",
            (prof["id"], cur_max + 1, reference_asset_id, tts_provider,
             voice_id, note, _now()))
        self.db.commit()
        return self.get_voice_profile(character_name)

    def get_voice_profile(self, character_name):
        prof = self._voice_profile_row(character_name)
        locked = self.db.execute(
            "SELECT * FROM voice_versions WHERE profile_id=?"
            " AND status='locked'", (prof["id"],)).fetchone()
        prof["locked"] = dict(locked) if locked else None
        prof["history"] = [dict(r) for r in self.db.execute(
            "SELECT * FROM voice_versions WHERE profile_id=? ORDER BY version",
            (prof["id"],)).fetchall()]
        return prof

    def list_voice_profiles(self):
        self._voice_schema()
        return [self.get_voice_profile(r["character_name"])
                for r in self.db.execute(
                    "SELECT character_name FROM voice_profiles ORDER BY id"
                ).fetchall()]

    def voice_prompt_text(self, character_name):
        """拼词片段：[声音：角色] 年龄，音高，语速，口音，情绪基线。"""
        prof = self._voice_profile_row(character_name)
        parts = [p for p in (prof["age"], prof["pitch"], prof["pace"],
                             prof["accent"], prof["emotion_baseline"]) if p]
        text = f"[声音：{character_name}]"
        if parts:
            text += " " + "，".join(parts) + "。"
        if prof["description"]:
            text += prof["description"]
        locked = self.get_voice_profile(character_name)["locked"]
        if locked and locked["voice_id"]:
            text += f"（锁定 voice_id={locked['voice_id']} v{locked['version']}）"
        return text

    def compose_shot_prompt_with_voice(self, shot_id, include_scene=None,
                                       include_voice=True):
        """场景+声音拼词。声音描述进提示词只能缓解逐镜头漂移；
        一致性主力是合片对白轨走锁定 voice_id 的独立 TTS。"""
        out = self.compose_shot_prompt(shot_id, include_scene)
        shot = self.orch.get_shot(shot_id)
        voice_text, locked = "", None
        if include_voice and shot["character_name"] and shot["dialogue"]:
            try:
                locked = self.get_voice_profile(
                    shot["character_name"])["locked"]
                voice_text = self.voice_prompt_text(shot["character_name"])
            except KeyError:
                voice_text = ""
        if voice_text:
            out["prompt"] = voice_text + "\n" + out["prompt"]
        out["include_voice"] = bool(voice_text)
        out["voice_locked"] = locked
        return out

    def dialogue_tts_plan(self, project_id, episode):
        """合片对白轨计划：有台词镜头逐条给锁定 voice_id（mock TTS），
        无锁定档案的镜头标记 keep_generated_audio 并说明漂移风险。"""
        plan = []
        for shot in self.orch.shots(project_id, episode):
            if not shot["dialogue"]:
                continue
            locked = None
            if shot["character_name"]:
                try:
                    locked = self.get_voice_profile(
                        shot["character_name"])["locked"]
                except KeyError:
                    locked = None
            if locked and locked["voice_id"]:
                plan.append({
                    "shot_id": shot["id"], "character": shot["character_name"],
                    "dialogue": shot["dialogue"], "mode": "tts_locked_voice",
                    "tts_provider": locked["tts_provider"] or "mock-tts",
                    "voice_id": locked["voice_id"],
                    "voice_version": locked["version"],
                    "reference_asset_id": locked["reference_asset_id"],
                    "note": "独立对白轨替换生成原声，音色由锁定 voice_id 保证一致"})
            else:
                plan.append({
                    "shot_id": shot["id"], "character": shot["character_name"],
                    "dialogue": shot["dialogue"],
                    "mode": "keep_generated_audio",
                    "note": "无锁定声音档案：保留视频模型生成原声，"
                            "逐镜头独立生成有音色漂移风险"})
        return plan

    # ======================================================================
    # 2. 封面生成（PIL 本地合成）
    # ======================================================================
    def _font(self, size):
        from PIL import ImageFont
        for path in FONT_CANDIDATES:
            if Path(path).exists():
                try:
                    # Noto CJK 是 TTC 合集，index 0 是日文变体（JP），
                    # 汉字字形会错（如「门」渲染成日式字形）；简体中文
                    # 在 index 2（SC），必须显式指定。
                    index = 2 if path.endswith(".ttc") else 0
                    return ImageFont.truetype(path, size, index=index)
                except OSError:
                    continue
        return ImageFont.load_default()

    def _cover_background(self, width, height, background_asset_id="",
                          background_path="", generated_prompt=""):
        """底图来源优先级：显式资产/文件 > 生图渠道 mock > 渐变占位。
        返回 (PIL Image, source_label)。占位与 mock 明确标注。"""
        from PIL import Image, ImageDraw
        path = background_path
        label = ""
        if background_asset_id:
            asset = self.assets.get(background_asset_id)
            if not asset:
                raise KeyError(f"background asset {background_asset_id} not found")
            path, label = asset["path"], f"asset:{background_asset_id}"
        if path:
            img = Image.open(path).convert("RGB")
            scale = max(width / img.width, height / img.height)
            img = img.resize((int(img.width * scale) + 1,
                              int(img.height * scale) + 1))
            x = (img.width - width) // 2
            y = (img.height - height) // 2
            return img.crop((x, y, x + width, y + height)), label or f"file:{path}"
        if generated_prompt:
            # 生图渠道 mock：本地合成夜景渐变+光斑，标注非真实生图
            img = Image.new("RGB", (width, height), (16, 24, 48))
            draw = ImageDraw.Draw(img, "RGBA")
            for i in range(height):
                t = i / height
                draw.line([(0, i), (width, i)],
                          fill=(int(16 + 40 * t), int(24 + 30 * t),
                                int(48 + 20 * (1 - t))))
            seed = int(hashlib.sha256(
                generated_prompt.encode()).hexdigest()[:8], 16)
            for k in range(60):
                x = (seed >> (k % 24)) % width
                y = (seed * (k + 7)) % (height * 2 // 3)
                r = 3 + (k % 5) * 4
                draw.ellipse([x - r, y - r, x + r, y + r],
                             fill=(255, 214, 140, 90))
            return img, f"image-channel-mock:{generated_prompt[:60]}"
        img = Image.new("RGB", (width, height), (24, 28, 40))
        draw = ImageDraw.Draw(img)
        for i in range(height):
            t = i / height
            draw.line([(0, i), (width, i)],
                      fill=(int(24 + 30 * t), int(28 + 22 * t),
                            int(40 + 34 * t)))
        return img, "placeholder-gradient（占位底图，非真实画面）"

    def make_cover(self, project_id, episode, title="", subtitle="",
                   size_name="vertical_9_16", background_asset_id="",
                   background_path="", generated_prompt="",
                   extract_frame_asset_id="", out_path=""):
        """模板排版封面：底图 + 暗角 + 标题/集号/副标题，入资产库。"""
        from PIL import ImageDraw
        if size_name not in COVER_SIZES:
            raise ValueError(f"size_name 必须是 {sorted(COVER_SIZES)} 之一")
        project = self.orch.get_project(project_id)
        title = title or project["title"]
        width, height = COVER_SIZES[size_name]
        frame_note = ""
        if extract_frame_asset_id and not background_asset_id:
            asset = self.assets.get(extract_frame_asset_id)
            if not asset:
                raise KeyError(f"frame asset {extract_frame_asset_id} not found")
            tmp = HERE / "data" / f"cover-frame-{extract_frame_asset_id}.png"
            tmp.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(
                ["ffmpeg", "-y", "-v", "error", "-i", asset["path"],
                 "-frames:v", "1", str(tmp)], check=True)
            background_path = str(tmp)
            frame_note = f"成片抽帧:{extract_frame_asset_id}"
        img, bg_source = self._cover_background(
            width, height, background_asset_id, background_path,
            generated_prompt)
        if frame_note:
            bg_source = frame_note
        draw = ImageDraw.Draw(img, "RGBA")
        # 底部暗角渐变保证标题可读
        band = height // 2
        for i in range(band):
            alpha = int(200 * (i / band) ** 1.5)
            draw.rectangle([0, height - band + i, width, height - band + i + 1],
                           fill=(0, 0, 0, alpha))
        margin = width // 12
        ep_text = f"第 {episode} 集"
        ep_font = self._font(max(36, width // 18))
        draw.text((margin, height - band // 2 - width // 6), ep_text,
                  font=ep_font, fill=(255, 214, 140, 255))
        title_font = self._font(max(64, width // 9))
        # 标题逐字换行（中文无空格）
        lines, line = [], ""
        for ch in title:
            if draw.textlength(line + ch, font=title_font) > width - 2 * margin:
                lines.append(line); line = ch
            else:
                line += ch
        if line:
            lines.append(line)
        y = height - band // 2 - width // 6 + width // 12
        for ln in lines[:3]:
            draw.text((margin, y), ln, font=title_font, fill=(255, 255, 255, 255))
            y += int(width / 9 * 1.25)
        if subtitle:
            draw.text((margin, y + 10), subtitle,
                      font=self._font(max(32, width // 22)),
                      fill=(220, 226, 240, 255))
        import io
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        data = buf.getvalue()
        manifest = {"project_id": project_id, "episode": episode,
                    "title": title, "subtitle": subtitle,
                    "size_name": size_name, "width": width, "height": height,
                    "background_source": bg_source,
                    "template": "bottom-title-v1", "renderer": "PIL"}
        asset = self.assets.add_bytes(
            data, kind="image",
            filename=f"cover-project{project_id}-ep{episode}-{size_name}.png",
            mime="image/png", prompt=title, model="cover-template-v1",
            params=manifest, source="features:cover")
        self.db.execute(
            "INSERT INTO covers (project_id,episode,asset_id,size_name,title,"
            "background_source,manifest,created) VALUES (?,?,?,?,?,?,?,?)",
            (project_id, episode, asset["id"], size_name, title, bg_source,
             json.dumps(manifest, ensure_ascii=False), _now()))
        self.db.commit()
        if out_path:
            Path(out_path).parent.mkdir(parents=True, exist_ok=True)
            Path(out_path).write_bytes(data)
        return {"asset_id": asset["id"], "path": asset["path"],
                "out_path": out_path, "width": width, "height": height,
                "size_name": size_name, "title": title, "episode": episode,
                "background_source": bg_source, "manifest": manifest,
                "deduplicated": asset.get("deduplicated", False)}

    def list_covers(self, project_id=None, episode=None):
        q, args = "SELECT * FROM covers WHERE 1=1", []
        if project_id is not None:
            q += " AND project_id=?"; args.append(project_id)
        if episode is not None:
            q += " AND episode=?"; args.append(episode)
        return [dict(r) for r in self.db.execute(
            q + " ORDER BY id", args).fetchall()]


    # ======================================================================
    # 1c. 声音克隆（授权门 + Provider 接口，mock 走通，不下大模型）
    # ======================================================================
    CLONE_AUTHORIZATIONS = ("self", "authorized", "fictional")
    CLONE_AUTH_LABELS = {"self": "本人声音", "authorized": "已获授权",
                         "fictional": "虚构音色（非真人）"}
    VOICE_PROVIDER_TYPES = ("local_qwen", "cloud_tts", "mock")

    def _clone_schema(self):
        self._voice_schema()
        cols = {r[1] for r in self.db.execute(
            "PRAGMA table_info(voice_versions)").fetchall()}
        for col, ddl in (("reference_text", "TEXT DEFAULT ''"),
                         ("authorization", "TEXT DEFAULT ''"),
                         ("provider_type", "TEXT DEFAULT 'mock'")):
            if col not in cols:
                self.db.execute(
                    f"ALTER TABLE voice_versions ADD COLUMN {col} {ddl}")
        self.db.commit()

    def enroll_voice_clone(self, character_name, reference_asset_id,
                           reference_text, authorization,
                           provider_type="mock", provider=None,
                           note="", **profile_kw):
        """克隆注册：无授权声明（本人/已获授权/虚构音色）直接拒绝，
        不进入任何 Provider。mock enroll 生成确定性 voice_id 并锁定版本。"""
        self._clone_schema()
        if authorization not in self.CLONE_AUTHORIZATIONS:
            raise ValueError(
                "声音克隆必须声明授权：self（本人）/ authorized（已获授权）"
                "/ fictional（虚构音色）；未声明不得克隆")
        if provider_type not in self.VOICE_PROVIDER_TYPES:
            raise ValueError(f"provider_type 必须是 {self.VOICE_PROVIDER_TYPES}")
        if not reference_asset_id:
            raise ValueError("克隆需要参考音频资产ID（先经素材导入入库）")
        if not (reference_text or "").strip():
            raise ValueError("克隆需要参考文本（参考音频对应的逐字稿）")
        asset = self.assets.get(reference_asset_id)
        if not asset:
            raise KeyError(f"reference asset {reference_asset_id} not found")
        if asset["kind"] != "audio":
            raise ValueError(f"参考资产 kind={asset['kind']}，克隆参考必须是音频")
        provider = provider or MockVoiceCloneProvider()
        enrolled = provider.enroll(asset["path"], reference_text,
                                   {"character_name": character_name,
                                    "authorization": authorization,
                                    "provider_type": provider_type})
        locked = self.lock_voice(
            character_name, reference_asset_id=reference_asset_id,
            tts_provider=provider_type, voice_id=enrolled["voice_id"],
            note=note or f"克隆注册（{self.CLONE_AUTH_LABELS[authorization]}）",
            **profile_kw)
        self.db.execute(
            "UPDATE voice_versions SET reference_text=?, authorization=?,"
            " provider_type=? WHERE id=?",
            (reference_text, authorization, provider_type,
             locked["locked"]["id"]))
        self.db.commit()
        out = self.get_voice_profile(character_name)
        out["enroll"] = enrolled
        out["authorization_label"] = self.CLONE_AUTH_LABELS[authorization]
        return out

    def synthesize_dialogue(self, character_name, text, emotion="",
                            provider=None):
        """用锁定克隆音色合成一句对白（mock：正弦占位音，明确标注），
        入资产库供合片对白轨使用。"""
        self._clone_schema()
        prof = self.get_voice_profile(character_name)
        locked = prof["locked"]
        if not locked or not locked["voice_id"]:
            raise ValueError(
                f"角色「{character_name}」无锁定 voice_id，先 enroll 克隆"
                "或 lock_voice 固定音色")
        provider = provider or MockVoiceCloneProvider()
        result = provider.synthesize(locked["voice_id"], text, emotion)
        asset = self.assets.add_bytes(
            result["audio_bytes"], kind="audio",
            filename=f"tts-{character_name}-{locked['voice_id']}.wav",
            mime="audio/wav", prompt=text, model=locked["tts_provider"],
            params={"character": character_name, "voice_id": locked["voice_id"],
                    "voice_version": locked["version"], "emotion": emotion,
                    "provider_type": locked.get("provider_type", "mock"),
                    "mock": result.get("mock", True)},
            source="features:voice-clone-tts")
        return {"asset_id": asset["id"], "path": asset["path"],
                "character": character_name, "text": text,
                "emotion": emotion, "voice_id": locked["voice_id"],
                "voice_version": locked["version"],
                "provider_type": locked.get("provider_type", "mock"),
                "mock": result.get("mock", True),
                "note": result.get("note", "")}

    # ======================================================================
    # 3. 每集提示词包（Markdown + JSON，可回读校验）
    # ======================================================================
    def _channel_records(self, shot_id):
        if not Path(self.channels_db).exists():
            return []
        db = sqlite3.connect(self.channels_db)
        db.row_factory = sqlite3.Row
        try:
            rows = db.execute(
                "SELECT ts,channel_id,episode_key,task_id,action,result,"
                "error_category,reason FROM ledger WHERE shot_ref=?"
                " ORDER BY id", (str(shot_id),)).fetchall()
            return [dict(r) for r in rows]
        except sqlite3.OperationalError:
            return []
        finally:
            db.close()

    def build_prompt_pack(self, project_id, episode):
        project = self.orch.get_project(project_id)
        view = self.orch.project_view(project_id)
        scenes = [s for s in view["scenes"] if s["episode"] == episode]
        if not scenes:
            raise KeyError(f"project {project_id} episode {episode} not found")
        shots_out = []
        for shot in self.orch.shots(project_id, episode):
            prompt = self.library.get(shot["prompt_id"]) \
                if shot["prompt_id"] else None
            look = None
            if shot["character_name"]:
                try:
                    look = self.library.get_locked_look(
                        shot["character_name"])["locked"]
                except KeyError:
                    look = None
            scene = self.shot_scene(shot["id"])
            voice = None
            if shot["character_name"]:
                try:
                    voice = self.get_voice_profile(
                        shot["character_name"])["locked"]
                except KeyError:
                    voice = None
            composed = self.compose_shot_prompt_with_voice(shot["id"])
            shots_out.append({
                "shot_id": shot["id"], "scene_id": shot["scene_id"],
                "shot_no": shot["shot_no"],
                "description": shot["description"],
                "dialogue": shot["dialogue"], "seconds": shot["seconds"],
                "aspect": shot["aspect"], "status": shot["status"],
                "character": shot["character_name"],
                "prompt_entry": None if not prompt else {
                    "prompt_id": prompt["id"], "title": prompt["title"],
                    "prompt": prompt["prompt"],
                    "negative": prompt["negative"],
                    "ref_requirement": prompt["ref_requirement"],
                    "provenance_type": prompt["provenance_type"],
                    "source_url": prompt["source_url"]},
                "composed_prompt": composed["prompt"],
                "look": None if not look else {
                    "version": look["version"], "asset_id": look["asset_id"],
                    "costume": look["costume"], "hairstyle": look["hairstyle"]},
                "scene_card": None if not scene else {
                    "name": scene["scene_name"],
                    "version": scene["scene_version"],
                    "asset_id": scene["scene_asset_id"],
                    "include_scene": bool(scene["include_scene"])},
                "voice": None if not voice else {
                    "version": voice["version"], "voice_id": voice["voice_id"],
                    "tts_provider": voice["tts_provider"]},
                "ref_asset_id": shot["ref_asset_id"],
                "task_id": shot["task_id"], "asset_id": shot["asset_id"],
                "channel_records": self._channel_records(shot["id"]),
            })
        pack = {
            "pack_version": 1, "exported_at": _now(),
            "project": {k: project.get(k) for k in
                        ("id", "title", "brief", "aspect", "provider")},
            "episode": episode,
            "outline": [{"scene_no": s["scene_no"], "heading": s["heading"],
                         "location": s["location"], "summary": s["summary"]}
                        for s in scenes],
            "gates": [{"gate": g["gate"], "label": GATE_LABELS[g["gate"]],
                       "status": g["status"], "note": g["note"]}
                      for g in self.orch.gates(project_id, episode)],
            "shots": shots_out,
            "dialogue_tts_plan": self.dialogue_tts_plan(project_id, episode),
            "covers": self.list_covers(project_id, episode),
        }
        pack["checksum"] = hashlib.sha256(json.dumps(
            {k: v for k, v in pack.items() if k != "exported_at"},
            ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        return pack

    @staticmethod
    def _pack_markdown(pack):
        p = pack["project"]
        lines = [f"# 《{p['title']}》第 {pack['episode']} 集提示词包", "",
                 f"- 梗概：{p['brief']}", f"- 画幅：{p['aspect']}",
                 f"- 校验和：`{pack['checksum'][:16]}…`", "", "## 大纲", ""]
        for s in pack["outline"]:
            lines.append(f"- {s['heading']} {s['location']}：{s['summary']}")
        lines += ["", "## 确认门", ""]
        for g in pack["gates"]:
            lines.append(f"- {g['label']}（{g['gate']}）：{g['status']}"
                         + (f"（{g['note']}）" if g["note"] else ""))
        lines += ["", "## 分镜", ""]
        for s in pack["shots"]:
            lines.append(f"### 镜头 {s['shot_no']}（#{s['shot_id']}，"
                         f"{s['seconds']}s，{s['status']}）")
            lines.append(f"- 描述：{s['description']}")
            if s["dialogue"]:
                lines.append(f"- 台词：{s['dialogue']}")
            e = s["prompt_entry"]
            if e:
                lines.append(f"- 条目：#{e['prompt_id']} {e['title']}"
                             f"（三态 {e['ref_requirement']}，"
                             f"出处 {e['provenance_type']}）")
                lines.append(f"- 提示词正文：{e['prompt']}")
                if e["negative"]:
                    lines.append(f"- 负面提示词：{e['negative']}")
            else:
                lines.append("- 条目：未绑定")
            lines.append(f"- 实例化拼词：{s['composed_prompt']}")
            if s["look"]:
                lines.append(f"- 定妆：{s['character']} v{s['look']['version']}"
                             f" 资产 {s['look']['asset_id']}")
            if s["scene_card"]:
                lines.append(f"- 场景卡：{s['scene_card']['name']}"
                             f" v{s['scene_card']['version']}"
                             f" 资产 {s['scene_card']['asset_id']}")
            if s["voice"]:
                lines.append(f"- 声音锁定：voice_id={s['voice']['voice_id']}"
                             f" v{s['voice']['version']}")
            if s["asset_id"]:
                lines.append(f"- 成片资产：{s['asset_id']}（task {s['task_id']}）")
            for rec in s["channel_records"]:
                lines.append(f"- 渠道派单：{rec['channel_id']} {rec['action']}"
                             f" {rec['result']} {rec['reason']}".rstrip())
            lines.append("")
        return "\n".join(lines)

    def export_prompt_pack(self, project_id, episode, out_dir=""):
        pack = self.build_prompt_pack(project_id, episode)
        out_dir = Path(out_dir or (HERE / "results" / "prompt-packs"))
        out_dir.mkdir(parents=True, exist_ok=True)
        stem = f"project{project_id}-ep{episode}-prompt-pack"
        json_path = out_dir / f"{stem}.json"
        md_path = out_dir / f"{stem}.md"
        json_path.write_text(json.dumps(pack, ensure_ascii=False, indent=2),
                             encoding="utf-8")
        md_path.write_text(self._pack_markdown(pack), encoding="utf-8")
        return {"project_id": project_id, "episode": episode,
                "json_path": str(json_path), "markdown_path": str(md_path),
                "shots": len(pack["shots"]), "checksum": pack["checksum"],
                "validation": self.validate_prompt_pack(json_path)}

    @staticmethod
    def validate_prompt_pack(json_path):
        """回读校验：结构完整 + 校验和一致 + 每镜头必填字段齐全。"""
        pack = json.loads(Path(json_path).read_text(encoding="utf-8"))
        problems = []
        for key in ("project", "episode", "outline", "gates", "shots",
                    "checksum"):
            if key not in pack:
                problems.append(f"缺字段 {key}")
        for s in pack.get("shots", []):
            for key in ("shot_id", "description", "seconds", "status",
                        "composed_prompt"):
                if key not in s:
                    problems.append(f"镜头 {s.get('shot_id')} 缺 {key}")
        expect = hashlib.sha256(json.dumps(
            {k: v for k, v in pack.items()
             if k not in ("exported_at", "checksum")},
            ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        if expect != pack.get("checksum"):
            problems.append("校验和不一致（文件被改动或损坏）")
        return {"ok": not problems, "problems": problems,
                "shots": len(pack.get("shots", [])),
                "episode": pack.get("episode")}

    # ======================================================================
    # 4. 素材上传管理
    # ======================================================================
    def import_media(self, path, tags="", source="", license="unknown",
                     project_id=None, kind=""):
        if license not in LICENSES:
            raise ValueError(f"license 必须是 {LICENSES} 之一")
        p = Path(path)
        if not p.is_file():
            raise FileNotFoundError(f"素材文件不存在: {path}")
        ext = p.suffix.lower()
        detected = MEDIA_KINDS.get(ext)
        if not detected:
            raise ValueError(
                f"不支持的素材类型 {ext or '无扩展名'}；"
                f"支持 {sorted(MEDIA_KINDS)}")
        if kind and kind != detected:
            raise ValueError(f"声明 kind={kind} 与扩展名判定 {detected} 不一致")
        data = p.read_bytes()
        if not data:
            raise ValueError("素材文件为空")
        mime = mimetypes.guess_type(p.name)[0] or "application/octet-stream"
        asset = self.assets.add_bytes(
            data, kind=detected, filename=p.name, mime=mime,
            params={"tags": tags, "license": license,
                    "project_id": project_id},
            source=source or "features:media-import")
        asset = self.assets.get(asset["id"]) | {
            "deduplicated": asset.get("deduplicated", False)}
        self.db.execute(
            "INSERT INTO media_imports (asset_id,kind,filename,tags,source,"
            "license,project_id,deduplicated,created) VALUES (?,?,?,?,?,?,?,?,?)",
            (asset["id"], detected, p.name, tags, source, license, project_id,
             1 if asset.get("deduplicated") else 0, _now()))
        self.db.commit()
        return {"asset_id": asset["id"], "kind": detected,
                "filename": p.name, "size": len(data), "mime": mime,
                "tags": tags, "source": source, "license": license,
                "license_label": LICENSE_LABELS[license],
                "project_id": project_id,
                "deduplicated": bool(asset.get("deduplicated")),
                "path": asset["path"]}

    def list_media(self, project_id=None, kind="", license="", limit=50):
        q, args = "SELECT * FROM media_imports WHERE 1=1", []
        if project_id is not None:
            q += " AND project_id=?"; args.append(project_id)
        if kind:
            q += " AND kind=?"; args.append(kind)
        if license:
            q += " AND license=?"; args.append(license)
        rows = [dict(r) for r in self.db.execute(
            q + " ORDER BY id DESC LIMIT ?", (*args, limit)).fetchall()]
        for r in rows:
            r["license_label"] = LICENSE_LABELS.get(r["license"], r["license"])
        return rows

    # ======================================================================
    # 5. 待确认指派（与 P3 四道门衔接）
    # ======================================================================
    def create_todo(self, title, assignee="", project_id=None, episode=None,
                    shot_id=None, gate="", due_at=None, note=""):
        if gate and gate not in GATES:
            raise ValueError(f"gate 必须是 {GATES} 之一")
        cur = self.db.execute(
            "INSERT INTO todos (title,project_id,episode,shot_id,gate,"
            "assignee,due_at,note,created) VALUES (?,?,?,?,?,?,?,?,?)",
            (title, project_id, episode, shot_id, gate, assignee,
             parse_due(due_at), note, _now()))
        self.db.commit()
        if gate and project_id is not None and episode is not None:
            self.assign_gate(project_id, episode, gate, assignee, due_at)
        return self._todo(cur.lastrowid)

    def _todo(self, todo_id):
        row = self.db.execute("SELECT * FROM todos WHERE id=?",
                              (todo_id,)).fetchone()
        if not row:
            raise KeyError(f"todo {todo_id} not found")
        return self._todo_view(dict(row))

    @staticmethod
    def _todo_view(t, now=None):
        now = now or _now()
        t["overdue"] = bool(t["status"] == "pending" and t["due_at"]
                            and t["due_at"] < now)
        t["due_text"] = (time.strftime("%Y-%m-%d %H:%M",
                                       time.localtime(t["due_at"]))
                         if t["due_at"] else "")
        if t["gate"]:
            t["gate_label"] = GATE_LABELS.get(t["gate"], t["gate"])
        return t

    def decide_todo(self, todo_id, status, note=""):
        if status not in ("approved", "rejected"):
            raise ValueError("status 必须是 approved/rejected")
        t = self._todo(todo_id)
        if t["status"] != "pending":
            raise ValueError(f"待确认事项 #{todo_id} 已是 {t['status']}，"
                             "不能重复拍板")
        self.db.execute(
            "UPDATE todos SET status=?, note=?, decided_at=? WHERE id=?",
            (status, note or t["note"], _now(), todo_id))
        self.db.commit()
        return self._todo(todo_id)

    def assign_gate(self, project_id, episode, gate, assignee, due_at=None):
        if gate not in GATES:
            raise ValueError(f"gate 必须是 {GATES} 之一")
        self.db.execute(
            "INSERT OR REPLACE INTO gate_assignees VALUES (?,?,?,?,?,?)",
            (project_id, episode, gate, assignee, parse_due(due_at), _now()))
        self.db.commit()
        return {"project_id": project_id, "episode": episode, "gate": gate,
                "gate_label": GATE_LABELS[gate], "assignee": assignee,
                "due_at": parse_due(due_at)}

    def list_todos(self, assignee="", status="", project_id=None,
                   overdue_only=False, limit=100):
        q, args = "SELECT * FROM todos WHERE 1=1", []
        if assignee:
            q += " AND assignee=?"; args.append(assignee)
        if status:
            q += " AND status=?"; args.append(status)
        if project_id is not None:
            q += " AND project_id=?"; args.append(project_id)
        rows = [self._todo_view(dict(r)) for r in self.db.execute(
            q + " ORDER BY (due_at IS NULL), due_at, id LIMIT ?",
            (*args, limit)).fetchall()]
        if overdue_only:
            rows = [r for r in rows if r["overdue"]]
        gates = [dict(r) for r in self.db.execute(
            "SELECT * FROM gate_assignees ORDER BY project_id, episode"
        ).fetchall()]
        for g in gates:
            g["gate_label"] = GATE_LABELS.get(g["gate"], g["gate"])
            try:
                g["gate_status"] = next(
                    x["status"] for x in self.orch.gates(
                        g["project_id"], g["episode"])
                    if x["gate"] == g["gate"])
            except Exception:
                g["gate_status"] = "unknown"
        return {"todos": rows, "pending": sum(
                    1 for r in rows if r["status"] == "pending"),
                "overdue": sum(1 for r in rows if r["overdue"]),
                "gate_assignees": gates}


# --------------------------------------------------------------------------
# 声音克隆 Provider 接口（enroll → voice_id；synthesize → 音频）
# 路线：local_qwen（本地千问类，隐私好、吃机器）/ cloud_tts（效果稳、
# 按量付费、参考音频出本地）/ mock（占位验证）。本轮只 mock，不下大模型。
# --------------------------------------------------------------------------
class VoiceCloneProvider:
    name = "abstract"
    provider_type = "mock"

    def enroll(self, reference_audio_path, reference_text, meta=None):
        raise NotImplementedError

    def synthesize(self, voice_id, text, emotion=""):
        raise NotImplementedError


class MockVoiceCloneProvider(VoiceCloneProvider):
    """占位实现：voice_id 由参考音频内容哈希确定性生成；合成音为
    正弦 WAV 并明确标注 mock，非真实克隆音色。"""
    name = "mock-voice-clone"
    provider_type = "mock"

    def enroll(self, reference_audio_path, reference_text, meta=None):
        data = Path(reference_audio_path).read_bytes()
        digest = hashlib.sha256(data + reference_text.encode()).hexdigest()
        return {"voice_id": f"mockvoice_{digest[:12]}", "mock": True,
                "provider": self.name,
                "note": "mock enroll：未做真实克隆训练，voice_id 为内容哈希占位"}

    def synthesize(self, voice_id, text, emotion=""):
        import io
        import math
        import struct
        import wave
        rate, seconds = 16000, max(1.0, min(6.0, len(text) * 0.22))
        base = 180 + (int(hashlib.sha256(voice_id.encode()).hexdigest()[:4],
                          16) % 120)
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
            frames = b"".join(
                struct.pack("<h", int(9000 * math.sin(
                    2 * math.pi * base * i / rate)
                    * (0.7 + 0.3 * math.sin(2 * math.pi * 2 * i / rate))))
                for i in range(int(rate * seconds)))
            w.writeframes(frames)
        return {"audio_bytes": buf.getvalue(), "mock": True,
                "provider": self.name,
                "note": "mock 合成：正弦占位音，非真实克隆音色"}


def _print(obj):
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def main():
    ap = argparse.ArgumentParser(description="功能对齐：场景卡/封面/提示词包/"
                                             "素材/待确认/声音锁定")
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--prompt-db", default=None)
    ap.add_argument("--orch-db", default=None)
    ap.add_argument("--asset-root", default=None)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("scene-create"); p.add_argument("name")
    p.add_argument("--location", default=""); p.add_argument("--time", default="")
    p.add_argument("--lighting", default=""); p.add_argument("--mood", default="")
    p.add_argument("--description", default="")
    p = sub.add_parser("scene-lock"); p.add_argument("name")
    p.add_argument("asset_id"); p.add_argument("--note", default="")
    p = sub.add_parser("scene-show"); p.add_argument("name")
    sub.add_parser("scene-list")
    p = sub.add_parser("scene-bind"); p.add_argument("shot", type=int)
    p.add_argument("name"); p.add_argument("--no-scene", action="store_true")
    p.add_argument("--apply-ref", action="store_true")
    p = sub.add_parser("voice-lock"); p.add_argument("character")
    p.add_argument("--age", default=""); p.add_argument("--pitch", default="")
    p.add_argument("--pace", default=""); p.add_argument("--accent", default="")
    p.add_argument("--emotion", default=""); p.add_argument("--description", default="")
    p.add_argument("--ref-asset", default=""); p.add_argument("--provider", default="")
    p.add_argument("--voice-id", default="")
    p = sub.add_parser("voice-enroll"); p.add_argument("character")
    p.add_argument("ref_asset_id"); p.add_argument("reference_text")
    p.add_argument("--authorization", required=True,
                   choices=list(Features.CLONE_AUTHORIZATIONS))
    p.add_argument("--provider-type", default="mock",
                   choices=list(Features.VOICE_PROVIDER_TYPES))
    p = sub.add_parser("voice-show"); p.add_argument("character")
    p = sub.add_parser("cover"); p.add_argument("project", type=int)
    p.add_argument("--episode", type=int, default=1)
    p.add_argument("--title", default=""); p.add_argument("--subtitle", default="")
    p.add_argument("--size", default="vertical_9_16", choices=sorted(COVER_SIZES))
    p.add_argument("--bg-asset", default=""); p.add_argument("--gen-prompt", default="")
    p.add_argument("--out", default="")
    p = sub.add_parser("pack-export"); p.add_argument("project", type=int)
    p.add_argument("--episode", type=int, default=1); p.add_argument("--out-dir", default="")
    p = sub.add_parser("pack-validate"); p.add_argument("path")
    p = sub.add_parser("media-import"); p.add_argument("path")
    p.add_argument("--tags", default=""); p.add_argument("--source", default="")
    p.add_argument("--license", default="unknown", choices=list(LICENSES))
    p.add_argument("--project", type=int)
    p = sub.add_parser("media-list"); p.add_argument("--project", type=int)
    p.add_argument("--kind", default="")
    p = sub.add_parser("todo-create"); p.add_argument("title")
    p.add_argument("--assignee", default=""); p.add_argument("--project", type=int)
    p.add_argument("--episode", type=int); p.add_argument("--shot", type=int)
    p.add_argument("--gate", default=""); p.add_argument("--due", default="")
    p.add_argument("--note", default="")
    p = sub.add_parser("todo-list"); p.add_argument("--assignee", default="")
    p.add_argument("--status", default=""); p.add_argument("--overdue", action="store_true")
    p = sub.add_parser("todo-decide"); p.add_argument("id", type=int)
    p.add_argument("status", choices=["approved", "rejected"])
    p.add_argument("--note", default="")
    a = ap.parse_args()
    f = Features(a.db, a.prompt_db, a.orch_db, a.asset_root)
    try:
        if a.cmd == "scene-create":
            _print(f.create_scene_card(a.name, a.location, a.time, a.lighting,
                                       a.mood, a.description))
        elif a.cmd == "scene-lock":
            _print(f.lock_scene(a.name, a.asset_id, a.note))
        elif a.cmd == "scene-show":
            _print(f.get_scene_card(a.name))
        elif a.cmd == "scene-list":
            _print(f.list_scene_cards())
        elif a.cmd == "scene-bind":
            _print(f.bind_scene_to_shot(a.shot, a.name, not a.no_scene,
                                        a.apply_ref))
        elif a.cmd == "voice-lock":
            _print(f.lock_voice(a.character, a.ref_asset, a.provider,
                                a.voice_id, age=a.age, pitch=a.pitch,
                                pace=a.pace, accent=a.accent,
                                emotion_baseline=a.emotion,
                                description=a.description))
        elif a.cmd == "voice-enroll":
            _print(f.enroll_voice_clone(a.character, a.ref_asset_id,
                                        a.reference_text, a.authorization,
                                        a.provider_type))
        elif a.cmd == "voice-show":
            _print(f.get_voice_profile(a.character))
        elif a.cmd == "cover":
            _print(f.make_cover(a.project, a.episode, a.title, a.subtitle,
                                a.size, background_asset_id=a.bg_asset,
                                generated_prompt=a.gen_prompt, out_path=a.out))
        elif a.cmd == "pack-export":
            _print(f.export_prompt_pack(a.project, a.episode, a.out_dir))
        elif a.cmd == "pack-validate":
            _print(f.validate_prompt_pack(a.path))
        elif a.cmd == "media-import":
            _print(f.import_media(a.path, a.tags, a.source, a.license,
                                  a.project))
        elif a.cmd == "media-list":
            _print(f.list_media(a.project, a.kind))
        elif a.cmd == "todo-create":
            _print(f.create_todo(a.title, a.assignee, a.project, a.episode,
                                 a.shot, a.gate, a.due or None, a.note))
        elif a.cmd == "todo-list":
            _print(f.list_todos(a.assignee, a.status,
                                overdue_only=a.overdue))
        elif a.cmd == "todo-decide":
            _print(f.decide_todo(a.id, a.status, a.note))
    except (KeyError, ValueError, FileNotFoundError) as e:
        print(f"ERROR: {e}")
        raise SystemExit(2)


if __name__ == "__main__":
    main()
