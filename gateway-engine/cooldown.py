"""账号额度冷却的时间计算。

muse.ai 的额度面板只给出重置日期（例如 ``Weekly limit resets on Jan 2``），
没有年份也没有时区。这里统一按下面规则换算成冷却截止时间：

* 时区固定为 **UTC**（可用环境变量 ``MUSE2API_QUOTA_RESET_TZ`` 覆盖，例如 ``Asia/Shanghai``）；
  额度面板上的日期按该时区的 00:00 解释。
* 没写年份时取「最近一次未来的那个日期」（跨年自动进位到下一年）。
* 周额度重置不会超过 7 天，解析结果比当前时间晚 8 天以上就视为过期快照，改用回退规则。
* 重置日就是今天、但 00:00 已经过去：冷却到当天 23:59:59（不超过 24 小时），
  避免因为上游时区比我们晚而提前放号，也避免直接跳到下一年。
* 没有可用的重置日期时，回退到 **下一个周一 00:00（同一时区）**。
"""
from __future__ import annotations

import os
import re
import time
import unicodedata
from datetime import datetime, time as dtime, timedelta, timezone
from zoneinfo import ZoneInfo

DEFAULT_TZ = "UTC"

_MONTHS = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
    "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7,
    "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9, "oct": 10,
    "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
}
_WEEKDAYS_EN = {
    "mon": 0, "monday": 0, "tue": 1, "tues": 1, "tuesday": 1, "wed": 2,
    "wednesday": 2, "thu": 3, "thur": 3, "thurs": 3, "thursday": 3,
    "fri": 4, "friday": 4, "sat": 5, "saturday": 5, "sun": 6, "sunday": 6,
}
_WEEKDAYS_ZH = {"一": 0, "二": 1, "三": 2, "四": 3, "五": 4, "六": 5, "日": 6, "天": 6}

_EN_DATE = re.compile(
    r"^(?:on\s+)?([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?"
    r"(?:\s*,?\s*(\d{4}))?"
    r"(?:\s*(?:at\s+)?(\d{1,2}):(\d{2})\s*(am|pm)?)?$")
_ISO_DATE = re.compile(
    r"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?$")
_MD_DATE = re.compile(r"^(\d{1,2})[-/](\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?$")
_ZH_DATE = re.compile(
    r"^(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?(?:\s*(\d{1,2})\s*[:时点]\s*(\d{1,2})?\s*分?)?$")
_ZH_WEEKDAY = re.compile(
    r"^(?:下(?:个)?)?(?:週|周|星期|禮拜|礼拜)\s*([一二三四五六日天])$")


def _zone(tz_name: str | None):
    name = tz_name or os.environ.get("MUSE2API_QUOTA_RESET_TZ") or DEFAULT_TZ
    try:
        return ZoneInfo(name)
    except Exception:  # noqa: BLE001 - 时区名写错时退回 UTC
        return timezone.utc


def _hour(value: str | None, ampm: str | None = None) -> int | None:
    if value is None:
        return None
    try:
        h = int(value)
    except ValueError:
        return None
    if ampm:
        h = h % 12 + (12 if ampm.lower() == "pm" else 0)
    return h if 0 <= h <= 23 else None


def parse_reset_spec(text) -> dict | None:
    """把重置时间文案解析成 {"kind": "date", month, day, hour?, minute?, year?}
    或 {"kind": "weekday", weekday}；无法识别返回 None。"""
    raw = unicodedata.normalize("NFKC", str(text or "")).strip()
    raw = raw.strip(" .。\t\r\n")
    if not raw:
        return None
    low = re.sub(r"\s+", " ", raw).lower()

    m = _EN_DATE.match(low)
    if m and m.group(1) in _MONTHS:
        hour = _hour(m.group(4), m.group(6))
        return {"kind": "date", "month": _MONTHS[m.group(1)], "day": int(m.group(2)),
                "year": int(m.group(3)) if m.group(3) else None,
                "hour": hour if hour is not None else 0,
                "minute": int(m.group(5)) if m.group(5) else 0}

    m = _ISO_DATE.match(low)
    if m:
        return {"kind": "date", "year": int(m.group(1)), "month": int(m.group(2)),
                "day": int(m.group(3)),
                "hour": _hour(m.group(4)) or 0,
                "minute": int(m.group(5)) if m.group(5) else 0}

    m = _MD_DATE.match(low)
    if m:
        return {"kind": "date", "year": None, "month": int(m.group(1)),
                "day": int(m.group(2)),
                "hour": _hour(m.group(3)) or 0,
                "minute": int(m.group(4)) if m.group(4) else 0}

    m = _ZH_DATE.match(raw)
    if m:
        return {"kind": "date", "year": None, "month": int(m.group(1)),
                "day": int(m.group(2)),
                "hour": _hour(m.group(3)) or 0,
                "minute": int(m.group(4)) if m.group(4) else 0}

    m = _ZH_WEEKDAY.match(raw)
    if m:
        return {"kind": "weekday", "weekday": _WEEKDAYS_ZH[m.group(1)]}

    m = re.match(r"^(?:next\s+)?([a-z]+)$", low)
    if m and m.group(1) in _WEEKDAYS_EN:
        return {"kind": "weekday", "weekday": _WEEKDAYS_EN[m.group(1)]}
    return None


def parse_weekly_reset(text, now: float | None = None,
                       tz_name: str | None = None) -> int | None:
    """把额度面板的 weekly_reset 文案解析成 unix 时间戳；无法可靠解析返回 None。"""
    spec = parse_reset_spec(text)
    if not spec:
        return None
    now = time.time() if now is None else float(now)
    tz = _zone(tz_name)
    now_dt = datetime.fromtimestamp(now, tz)

    if spec["kind"] == "weekday":
        ahead = (spec["weekday"] - now_dt.weekday()) % 7
        if ahead == 0:  # 就是今天：零点已过，冷却到当天结束
            return int(datetime.combine(now_dt.date(), dtime(23, 59, 59), tzinfo=tz).timestamp())
        target = now_dt.date() + timedelta(days=ahead)
        return int(datetime.combine(target, dtime(0, 0), tzinfo=tz).timestamp())

    hour = spec.get("hour") or 0
    minute = spec.get("minute") or 0
    explicit_year = spec.get("year")
    year = explicit_year or now_dt.year
    try:
        cand = datetime(year, spec["month"], spec["day"], hour, minute, tzinfo=tz)
    except ValueError:  # 非法日期（例如 2 月 30 日）
        return None
    if explicit_year:
        return int(cand.timestamp()) if cand > now_dt else None
    if cand.date() < now_dt.date():
        try:
            cand = cand.replace(year=cand.year + 1)
        except ValueError:  # 2 月 29 日
            return None
    if cand <= now_dt:
        if cand.date() == now_dt.date():
            return int(datetime.combine(now_dt.date(), dtime(23, 59, 59), tzinfo=tz).timestamp())
        return None
    if cand - now_dt > timedelta(days=8):
        return None  # 周重置不可能超过 7 天：快照过期或文案异常
    return int(cand.timestamp())


def next_week_start(now: float | None = None, tz_name: str | None = None) -> int:
    """回退规则：下一个周一 00:00（严格晚于当前时间，同一时区）。"""
    now = time.time() if now is None else float(now)
    tz = _zone(tz_name)
    now_dt = datetime.fromtimestamp(now, tz)
    ahead = (0 - now_dt.weekday()) % 7
    if ahead == 0:
        ahead = 7
    target = now_dt.date() + timedelta(days=ahead)
    return int(datetime.combine(target, dtime(0, 0), tzinfo=tz).timestamp())


def resolve_cooldown_until(weekly_reset, now: float | None = None,
                           tz_name: str | None = None) -> tuple[int, str]:
    """返回 (冷却截止时间戳, 依据)。依据为 weekly_reset 或 fallback_next_monday。"""
    now = time.time() if now is None else float(now)
    ts = parse_weekly_reset(weekly_reset, now, tz_name)
    if ts and ts > now:
        return int(ts), "weekly_reset"
    return next_week_start(now, tz_name), "fallback_next_monday"


def format_utc(ts: int | float | None) -> str:
    """冷却截止时间的统一展示格式（总是 UTC）。"""
    if not ts:
        return "?"
    return time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(int(ts)))
