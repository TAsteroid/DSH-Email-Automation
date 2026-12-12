"""Pure-stdlib RFC 5545 (iCalendar) & RFC 6047 (iMIP) engine.

Provides:
- Line unfolding / 75-octet folding and RFC 5545 text escaping
- Timezone resolution via stdlib ``zoneinfo`` with Windows TZID mapping and
  fixed-offset fallbacks (works on Windows even without ``tzdata`` installed)
- ``parse_ics`` for VCALENDAR / VEVENT / VALARM / ATTENDEE / ORGANIZER / VTIMEZONE
- ``serialize_event``, ``export_events_ics``, ``build_invite_ics``,
  ``build_cancel_ics``, and ``build_rsvp_ics``
- ``expand_event_occurrences`` for DAILY / WEEKLY / MONTHLY / YEARLY RRULEs
  with INTERVAL, COUNT, UNTIL, BYDAY (including ordinals like ``2MO`` / ``-1FR``),
  BYMONTHDAY, EXDATE, and RECURRENCE-ID overrides
- ``detect_conflicts`` and ``find_free_slots`` for scheduling & AI collaboration
"""

from __future__ import annotations

import calendar
import re
import uuid
from datetime import date, datetime, time, timedelta, timezone, tzinfo
from typing import Any, Iterable, Optional

try:
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
except ImportError:  # pragma: no cover - Python 3.9+ always has zoneinfo
    ZoneInfo = None  # type: ignore[assignment]
    ZoneInfoNotFoundError = Exception  # type: ignore[assignment,misc]

DEFAULT_PRODID = "-//DSH Mail Plugin//Calendar//EN"
DEFAULT_TIMEZONE = "Asia/Shanghai"
MAX_RRULE_OCCURRENCES = 500
MAX_RRULE_ITERATIONS = 5000

# Common Windows TZIDs emitted by Outlook / Exchange / AliMail -> IANA names.
WINDOWS_TZ_MAP: dict[str, str] = {
    "china standard time": "Asia/Shanghai",
    "taipei standard time": "Asia/Taipei",
    "singapore standard time": "Asia/Singapore",
    "tokyo standard time": "Asia/Tokyo",
    "korea standard time": "Asia/Seoul",
    "utc": "UTC",
    "coordinated universal time": "UTC",
    "gmt standard time": "Europe/London",
    "greenwich standard time": "UTC",
    "w. europe standard time": "Europe/Berlin",
    "central europe standard time": "Europe/Budapest",
    "romance standard time": "Europe/Paris",
    "eastern standard time": "America/New_York",
    "central standard time": "America/Chicago",
    "mountain standard time": "America/Denver",
    "pacific standard time": "America/Los_Angeles",
    "india standard time": "Asia/Kolkata",
    "aus eastern standard time": "Australia/Sydney",
}

# Static offset fallbacks when OS tzdata is unavailable (e.g. minimal Windows).
FALLBACK_TZ_OFFSETS: dict[str, int] = {
    "utc": 0,
    "gmt": 0,
    "etc/utc": 0,
    "etc/gmt": 0,
    "asia/shanghai": 8 * 60,
    "asia/chongqing": 8 * 60,
    "asia/hong_kong": 8 * 60,
    "asia/taipei": 8 * 60,
    "asia/singapore": 8 * 60,
    "asia/tokyo": 9 * 60,
    "asia/seoul": 9 * 60,
    "asia/kolkata": 5 * 60 + 30,
    "europe/london": 0,
    "europe/berlin": 60,
    "europe/paris": 60,
    "america/new_york": -5 * 60,
    "america/chicago": -6 * 60,
    "america/denver": -7 * 60,
    "america/los_angeles": -8 * 60,
    "australia/sydney": 10 * 60,
}

WEEKDAY_CODES = ("MO", "TU", "WE", "TH", "FR", "SA", "SU")
WEEKDAY_TO_INDEX = {code: idx for idx, code in enumerate(WEEKDAY_CODES)}

_OFFSET_RE = re.compile(r"^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$", re.IGNORECASE)
_DURATION_RE = re.compile(
    r"^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$",
    re.IGNORECASE,
)
_BYDAY_RE = re.compile(r"^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$", re.IGNORECASE)
_MEETING_URL_RE = re.compile(
    r"https?://[^\s<>\"')\]}]+",
    re.IGNORECASE,
)
_MEETING_HOST_HINTS = (
    "meeting.tencent.com",
    "wemeet.qq.com",
    "vc.feishu.cn",
    "meetings.feishu.cn",
    "vc.larksuite.com",
    "meeting.dingtalk.com",
    "alimeeting",
    "zoom.us",
    "zoom.com",
    "teams.microsoft.com",
    "teams.live.com",
    "meet.google.com",
    "webex.com",
    "meet.jit.si",
)


def utc_now_dt() -> datetime:
    return datetime.now(timezone.utc)


def format_utc_iso(dt: datetime) -> str:
    """Format an aware datetime as ``YYYY-MM-DDTHH:MM:SSZ``."""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso_datetime(value: str) -> Optional[datetime]:
    """Parse ISO-8601 date or datetime string to an aware UTC ``datetime``."""
    text = str(value or "").strip()
    if not text:
        return None
    if text.endswith("Z") or text.endswith("z"):
        text = text[:-1] + "+00:00"
    try:
        if len(text) == 10 and text[4] == "-" and text[7] == "-":
            parsed_date = date.fromisoformat(text)
            return datetime.combine(parsed_date, time.min, tzinfo=timezone.utc)
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def normalize_tz_name(tz_name: str) -> str:
    """Map Windows TZIDs or quoted TZIDs to canonical IANA names when possible."""
    cleaned = str(tz_name or "").strip().strip('"').strip("'")
    if not cleaned:
        return DEFAULT_TIMEZONE
    if cleaned.startswith("/"):
        # Strip Mozilla/Apple TZID prefix like "/mozilla.org/20050126_1/Asia/Shanghai"
        parts = [p for p in cleaned.split("/") if p]
        if len(parts) >= 2:
            candidate = "/".join(parts[-2:])
            if candidate.lower() in FALLBACK_TZ_OFFSETS or _try_zoneinfo(candidate) is not None:
                return candidate
    mapped = WINDOWS_TZ_MAP.get(cleaned.lower())
    return mapped or cleaned


def _try_zoneinfo(name: str) -> Optional[tzinfo]:
    if ZoneInfo is None or not name:
        return None
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, KeyError, ValueError, OSError):
        return None


def _parse_fixed_offset(text: str) -> Optional[timezone]:
    match = _OFFSET_RE.match(str(text or "").strip())
    if not match:
        return None
    sign = 1 if match.group(1) == "+" else -1
    hours = int(match.group(2))
    minutes = int(match.group(3) or "0")
    if hours > 23 or minutes > 59:
        return None
    return timezone(timedelta(minutes=sign * (hours * 60 + minutes)))


def resolve_tzinfo(
    tz_name: Optional[str],
    vtimezones: Optional[dict[str, timezone]] = None,
) -> tzinfo:
    """Resolve a TZID to a ``tzinfo``, always returning a valid fallback."""
    raw = str(tz_name or "").strip().strip('"').strip("'")
    if not raw:
        return timezone.utc
    if vtimezones and raw in vtimezones:
        return vtimezones[raw]
    canonical = normalize_tz_name(raw)
    if vtimezones and canonical in vtimezones:
        return vtimezones[canonical]
    zi = _try_zoneinfo(canonical)
    if zi is not None:
        return zi
    fixed = _parse_fixed_offset(canonical)
    if fixed is not None:
        return fixed
    fallback_mins = FALLBACK_TZ_OFFSETS.get(canonical.lower())
    if fallback_mins is not None:
        return timezone(timedelta(minutes=fallback_mins))
    return timezone.utc


def unfold_lines(raw_text: str) -> list[str]:
    """Unfold RFC 5545 folded lines (CRLF/LF followed by single space or tab)."""
    text = str(raw_text or "").replace("\r\n", "\n").replace("\r", "\n")
    unfolded: list[str] = []
    for line in text.split("\n"):
        if line and line[0] in (" ", "\t") and unfolded:
            unfolded[-1] += line[1:]
        else:
            unfolded.append(line)
    return unfolded


def fold_line(line: str, limit: int = 75) -> str:
    """Fold one RFC 5545 content line so no segment exceeds 75 UTF-8 octets."""
    raw = str(line or "")
    encoded = raw.encode("utf-8")
    if len(encoded) <= limit:
        return raw
    pieces: list[str] = []
    current = ""
    current_bytes = 0
    max_bytes = limit
    for ch in raw:
        ch_bytes = len(ch.encode("utf-8"))
        if current and current_bytes + ch_bytes > max_bytes:
            pieces.append(current)
            current = " " + ch
            current_bytes = 1 + ch_bytes
            max_bytes = limit
        else:
            current += ch
            current_bytes += ch_bytes
    if current:
        pieces.append(current)
    return "\r\n".join(pieces)


def unescape_text(value: str) -> str:
    """Unescape RFC 5545 TEXT escapes (``\\n``, ``\\N``, ``\\,``, ``\\;``, ``\\\\``)."""
    out: list[str] = []
    text = str(value or "")
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            nxt = text[i + 1]
            if nxt in ("n", "N"):
                out.append("\n")
            elif nxt in (",", ";", "\\"):
                out.append(nxt)
            else:
                out.append(nxt)
            i += 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def escape_text(value: str) -> str:
    """Escape a string as RFC 5545 TEXT."""
    text = str(value or "").replace("\r\n", "\n").replace("\r", "\n")
    text = text.replace("\\", "\\\\")
    text = text.replace(";", "\\;").replace(",", "\\,")
    text = text.replace("\n", "\\n")
    return text


def _escape_param(value: str) -> str:
    """Quote a property parameter value when it contains reserved characters."""
    cleaned = str(value or "").replace('"', "'").replace("\r", " ").replace("\n", " ").strip()
    if any(ch in cleaned for ch in (";", ":", ",")):
        return f'"{cleaned}"'
    return cleaned


def _parse_content_line(line: str) -> Optional[tuple[str, dict[str, str], str]]:
    """Split ``NAME;P1=V1;P2="V2:x":VALUE`` into ``(name, params, value)``."""
    if not line or ":" not in line:
        return None
    in_quotes = False
    colon_idx = -1
    for idx, ch in enumerate(line):
        if ch == '"':
            in_quotes = not in_quotes
        elif ch == ":" and not in_quotes:
            colon_idx = idx
            break
    if colon_idx <= 0:
        return None

    head = line[:colon_idx]
    value = line[colon_idx + 1 :]

    # Split head on unquoted semicolons
    parts: list[str] = []
    buf: list[str] = []
    in_quotes = False
    for ch in head:
        if ch == '"':
            in_quotes = not in_quotes
            buf.append(ch)
        elif ch == ";" and not in_quotes:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    parts.append("".join(buf))

    name = parts[0].strip().upper()
    if not name:
        return None
    params: dict[str, str] = {}
    for raw_param in parts[1:]:
        if "=" not in raw_param:
            continue
        k, v = raw_param.split("=", 1)
        k_clean = k.strip().upper()
        v_clean = v.strip()
        if len(v_clean) >= 2 and v_clean[0] == '"' and v_clean[-1] == '"':
            v_clean = v_clean[1:-1]
        if k_clean:
            params[k_clean] = v_clean
    return name, params, value


def parse_ical_duration(value: str) -> Optional[timedelta]:
    """Parse an RFC 5545 DURATION value such as ``-PT15M`` or ``PT1H30M``."""
    match = _DURATION_RE.match(str(value or "").strip())
    if not match:
        return None
    sign = -1 if match.group(1) == "-" else 1
    weeks = int(match.group(2) or 0)
    days = int(match.group(3) or 0)
    hours = int(match.group(4) or 0)
    minutes = int(match.group(5) or 0)
    seconds = int(match.group(6) or 0)
    return sign * timedelta(weeks=weeks, days=days, hours=hours, minutes=minutes, seconds=seconds)


def _parse_ical_dt(
    value: str,
    params: dict[str, str],
    vtimezones: Optional[dict[str, timezone]] = None,
) -> tuple[Optional[datetime], bool, str]:
    """Parse an iCalendar DATE or DATE-TIME value.

    Returns ``(utc_datetime, is_all_day, tz_name)``.
    """
    raw = str(value or "").strip()
    if not raw:
        return None, False, DEFAULT_TIMEZONE
    value_type = (params.get("VALUE") or "").upper()
    tzid_raw = params.get("TZID") or ""

    # All-day date: YYYYMMDD
    if value_type == "DATE" or (len(raw) == 8 and raw.isdigit()):
        try:
            d = datetime.strptime(raw[:8], "%Y%m%d").date()
        except ValueError:
            return None, False, DEFAULT_TIMEZONE
        tz_name = normalize_tz_name(tzid_raw) if tzid_raw else DEFAULT_TIMEZONE
        return datetime.combine(d, time.min, tzinfo=timezone.utc), True, tz_name

    # Date-time: YYYYMMDDTHHMMSS[Z]
    is_utc = raw.endswith("Z") or raw.endswith("z")
    core = raw[:-1] if is_utc else raw
    try:
        if len(core) == 15 and core[8] in ("T", "t"):
            naive = datetime.strptime(core.upper(), "%Y%m%dT%H%M%S")
        elif len(core) == 13 and core[8] in ("T", "t"):
            naive = datetime.strptime(core.upper(), "%Y%m%dT%H%M")
        else:
            parsed = parse_iso_datetime(raw)
            if parsed is None:
                return None, False, DEFAULT_TIMEZONE
            return parsed, False, normalize_tz_name(tzid_raw) if tzid_raw else "UTC"
    except ValueError:
        return None, False, DEFAULT_TIMEZONE

    if is_utc:
        return naive.replace(tzinfo=timezone.utc), False, "UTC"

    tz_name = normalize_tz_name(tzid_raw) if tzid_raw else DEFAULT_TIMEZONE
    tz = resolve_tzinfo(tzid_raw or DEFAULT_TIMEZONE, vtimezones)
    aware = naive.replace(tzinfo=tz)
    return aware.astimezone(timezone.utc), False, tz_name


def extract_meeting_url(*texts: str) -> str:
    """Find the first recognizable online meeting URL across location/description/url."""
    for text in texts:
        if not text:
            continue
        for match in _MEETING_URL_RE.finditer(str(text)):
            url = match.group(0).rstrip(".,;:")
            low = url.lower()
            if any(hint in low for hint in _MEETING_HOST_HINTS):
                return url
    return ""


def _strip_mailto(value: str) -> str:
    text = str(value or "").strip()
    if text.lower().startswith("mailto:"):
        text = text[7:]
    return text.strip()


def _parse_tzoffset(value: str) -> Optional[timezone]:
    raw = str(value or "").strip()
    if len(raw) not in (5, 7) or raw[0] not in ("+", "-"):
        return None
    sign = 1 if raw[0] == "+" else -1
    try:
        hours = int(raw[1:3])
        minutes = int(raw[3:5])
    except ValueError:
        return None
    return timezone(timedelta(minutes=sign * (hours * 60 + minutes)))


def parse_ics(raw_ics: str) -> dict[str, Any]:
    """Parse an iCalendar payload into ``{"method": str, "calendarName": str, "events": list[dict]}``."""
    lines = unfold_lines(raw_ics)
    method = ""
    calendar_name = ""
    vtimezones: dict[str, timezone] = {}
    events: list[dict[str, Any]] = []

    stack: list[str] = []
    cur_tzid = ""
    cur_tz_offset: Optional[timezone] = None
    cur_event: Optional[dict[str, Any]] = None
    cur_alarm_trigger: Optional[str] = None
    in_standard_or_daylight = False

    for line in lines:
        parsed = _parse_content_line(line)
        if parsed is None:
            continue
        name, params, value = parsed

        if name == "BEGIN":
            comp = value.strip().upper()
            stack.append(comp)
            if comp == "VTIMEZONE":
                cur_tzid = ""
                cur_tz_offset = None
            elif comp in ("STANDARD", "DAYLIGHT") and "VTIMEZONE" in stack:
                in_standard_or_daylight = True
            elif comp == "VEVENT":
                cur_event = {
                    "uid": "",
                    "sequence": 0,
                    "title": "",
                    "description": "",
                    "location": "",
                    "meetingUrl": "",
                    "url": "",
                    "dtstart": None,
                    "dtstart_params": {},
                    "dtend": None,
                    "dtend_params": {},
                    "duration": None,
                    "rrule": "",
                    "exdates": [],
                    "recurrenceId": "",
                    "status": "confirmed",
                    "busyStatus": "busy",
                    "organizerEmail": "",
                    "organizerName": "",
                    "attendees": [],
                    "reminderMinutes": None,
                }
            elif comp == "VALARM":
                cur_alarm_trigger = None
            continue

        if name == "END":
            comp = value.strip().upper()
            if stack and stack[-1] == comp:
                stack.pop()
            if comp == "VTIMEZONE":
                if cur_tzid and cur_tz_offset is not None:
                    vtimezones[cur_tzid] = cur_tz_offset
                    vtimezones[normalize_tz_name(cur_tzid)] = cur_tz_offset
                cur_tzid = ""
                cur_tz_offset = None
            elif comp in ("STANDARD", "DAYLIGHT"):
                in_standard_or_daylight = False
            elif comp == "VALARM" and cur_event is not None:
                if cur_alarm_trigger:
                    dur = parse_ical_duration(cur_alarm_trigger)
                    if dur is not None and dur.total_seconds() <= 0:
                        mins = int(abs(dur.total_seconds()) // 60)
                        if cur_event["reminderMinutes"] is None or mins < cur_event["reminderMinutes"]:
                            cur_event["reminderMinutes"] = mins
                cur_alarm_trigger = None
            elif comp == "VEVENT" and cur_event is not None:
                built = _finalize_parsed_event(cur_event, vtimezones, method, raw_ics)
                if built is not None:
                    events.append(built)
                cur_event = None
            continue

        current_comp = stack[-1] if stack else ""

        if current_comp == "VCALENDAR":
            if name == "METHOD":
                method = value.strip().upper()
            elif name in ("X-WR-CALNAME", "NAME") and not calendar_name:
                calendar_name = unescape_text(value.strip())
            continue

        if current_comp == "VTIMEZONE":
            if name == "TZID":
                cur_tzid = value.strip()
            continue

        if in_standard_or_daylight and current_comp in ("STANDARD", "DAYLIGHT"):
            if name == "TZOFFSETTO":
                parsed_off = _parse_tzoffset(value)
                if parsed_off is not None and (current_comp == "STANDARD" or cur_tz_offset is None):
                    cur_tz_offset = parsed_off
            continue

        if current_comp == "VALARM":
            if name == "TRIGGER":
                cur_alarm_trigger = value.strip()
            continue

        if current_comp == "VEVENT" and cur_event is not None:
            if name == "UID":
                cur_event["uid"] = value.strip()
            elif name == "SEQUENCE":
                try:
                    cur_event["sequence"] = int(value.strip())
                except ValueError:
                    pass
            elif name == "SUMMARY":
                cur_event["title"] = unescape_text(value)
            elif name == "DESCRIPTION":
                cur_event["description"] = unescape_text(value)
            elif name == "LOCATION":
                cur_event["location"] = unescape_text(value)
            elif name == "URL":
                cur_event["url"] = value.strip()
            elif name == "DTSTART":
                cur_event["dtstart"] = value.strip()
                cur_event["dtstart_params"] = params
            elif name == "DTEND":
                cur_event["dtend"] = value.strip()
                cur_event["dtend_params"] = params
            elif name == "DURATION":
                cur_event["duration"] = parse_ical_duration(value)
            elif name == "RRULE":
                cur_event["rrule"] = value.strip()
            elif name == "EXDATE":
                for item in value.split(","):
                    dt_val, _, _ = _parse_ical_dt(item.strip(), params, vtimezones)
                    if dt_val is not None:
                        iso = format_utc_iso(dt_val)
                        if iso not in cur_event["exdates"]:
                            cur_event["exdates"].append(iso)
            elif name == "RECURRENCE-ID":
                dt_val, _, _ = _parse_ical_dt(value.strip(), params, vtimezones)
                if dt_val is not None:
                    cur_event["recurrenceId"] = format_utc_iso(dt_val)
            elif name == "STATUS":
                st = value.strip().lower()
                if st in ("confirmed", "tentative", "cancelled"):
                    cur_event["status"] = st
            elif name == "TRANSP":
                if value.strip().upper() == "TRANSPARENT":
                    cur_event["busyStatus"] = "free"
            elif name == "ORGANIZER":
                cur_event["organizerEmail"] = _strip_mailto(value)
                cur_event["organizerName"] = unescape_text(params.get("CN") or "")
            elif name == "ATTENDEE":
                addr = _strip_mailto(value)
                if addr:
                    partstat_raw = (params.get("PARTSTAT") or "NEEDS-ACTION").upper()
                    status_map = {
                        "ACCEPTED": "accepted",
                        "DECLINED": "declined",
                        "TENTATIVE": "tentative",
                        "NEEDS-ACTION": "needs-action",
                        "DELEGATED": "delegated",
                    }
                    cur_event["attendees"].append(
                        {
                            "email": addr,
                            "name": unescape_text(params.get("CN") or ""),
                            "status": status_map.get(partstat_raw, "needs-action"),
                            "role": (params.get("ROLE") or "REQ-PARTICIPANT").upper(),
                        }
                    )

    return {"method": method, "calendarName": calendar_name, "events": events}


def _finalize_parsed_event(
    raw_ev: dict[str, Any],
    vtimezones: dict[str, timezone],
    method: str,
    raw_ics: str,
) -> Optional[dict[str, Any]]:
    if not raw_ev["dtstart"]:
        return None
    start_dt, all_day, tz_name = _parse_ical_dt(
        raw_ev["dtstart"], raw_ev["dtstart_params"], vtimezones
    )
    if start_dt is None:
        return None

    end_dt: Optional[datetime] = None
    if raw_ev["dtend"]:
        end_dt, end_all_day, _ = _parse_ical_dt(
            raw_ev["dtend"], raw_ev["dtend_params"], vtimezones
        )
        if end_all_day:
            all_day = True
    elif raw_ev["duration"] is not None:
        end_dt = start_dt + raw_ev["duration"]

    if end_dt is None or end_dt <= start_dt:
        end_dt = start_dt + (timedelta(days=1) if all_day else timedelta(hours=1))

    meeting_url = raw_ev["url"] or extract_meeting_url(raw_ev["location"], raw_ev["description"])
    status = raw_ev["status"]
    if method == "CANCEL":
        status = "cancelled"

    busy_status = raw_ev["busyStatus"]
    if status == "tentative" and busy_status == "busy":
        busy_status = "tentative"

    return {
        "uid": raw_ev["uid"] or f"{uuid.uuid4().hex}@dsh-mail.local",
        "sequence": int(raw_ev["sequence"] or 0),
        "method": method or "PUBLISH",
        "title": raw_ev["title"],
        "description": raw_ev["description"],
        "location": raw_ev["location"],
        "meetingUrl": meeting_url,
        "startAt": format_utc_iso(start_dt),
        "endAt": format_utc_iso(end_dt),
        "timezone": tz_name or DEFAULT_TIMEZONE,
        "allDay": bool(all_day),
        "rrule": raw_ev["rrule"],
        "exdates": list(raw_ev["exdates"]),
        "recurrenceId": raw_ev["recurrenceId"],
        "status": status,
        "busyStatus": busy_status,
        "organizerEmail": raw_ev["organizerEmail"],
        "organizerName": raw_ev["organizerName"],
        "attendees": raw_ev["attendees"],
        "reminderMinutes": raw_ev["reminderMinutes"],
        "rawIcal": raw_ics,
    }


def _format_ical_dt_utc(dt: datetime) -> str:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def _format_ical_date(dt: datetime) -> str:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%Y%m%d")


def _event_to_vevent_lines(
    event: dict[str, Any],
    *,
    method: Optional[str] = None,
    dtstamp: Optional[datetime] = None,
) -> list[str]:
    """Serialize one event dictionary into RFC 5545 ``VEVENT`` lines."""
    now = dtstamp or utc_now_dt()
    uid = str(event.get("uid") or f"{uuid.uuid4().hex}@dsh-mail.local").strip()
    start_dt = parse_iso_datetime(str(event.get("startAt") or ""))
    end_dt = parse_iso_datetime(str(event.get("endAt") or ""))
    if start_dt is None:
        raise ValueError("event startAt is required")
    all_day = bool(event.get("allDay"))
    if end_dt is None or end_dt <= start_dt:
        end_dt = start_dt + (timedelta(days=1) if all_day else timedelta(hours=1))

    lines: list[str] = [
        "BEGIN:VEVENT",
        f"UID:{uid}",
        f"DTSTAMP:{_format_ical_dt_utc(now)}",
        f"SEQUENCE:{int(event.get('sequence') or event.get('icalSequence') or 0)}",
    ]

    if all_day:
        lines.append(f"DTSTART;VALUE=DATE:{_format_ical_date(start_dt)}")
        lines.append(f"DTEND;VALUE=DATE:{_format_ical_date(end_dt)}")
    else:
        lines.append(f"DTSTART:{_format_ical_dt_utc(start_dt)}")
        lines.append(f"DTEND:{_format_ical_dt_utc(end_dt)}")

    title = str(event.get("title") or "").strip()
    if title:
        lines.append(f"SUMMARY:{escape_text(title)}")
    description = str(event.get("description") or "")
    if description:
        lines.append(f"DESCRIPTION:{escape_text(description)}")
    location = str(event.get("location") or "").strip()
    if location:
        lines.append(f"LOCATION:{escape_text(location)}")
    meeting_url = str(event.get("meetingUrl") or "").strip()
    if meeting_url:
        lines.append(f"URL:{meeting_url}")

    rrule = str(event.get("rrule") or "").strip()
    if rrule:
        lines.append(f"RRULE:{rrule}")

    exdates = event.get("exdates") or []
    if exdates:
        formatted_ex = []
        for ex in exdates:
            ex_dt = parse_iso_datetime(str(ex))
            if ex_dt is not None:
                formatted_ex.append(
                    _format_ical_date(ex_dt) if all_day else _format_ical_dt_utc(ex_dt)
                )
        if formatted_ex:
            if all_day:
                lines.append(f"EXDATE;VALUE=DATE:{','.join(formatted_ex)}")
            else:
                lines.append(f"EXDATE:{','.join(formatted_ex)}")

    recurrence_id = str(event.get("recurrenceId") or "").strip()
    if recurrence_id:
        rec_dt = parse_iso_datetime(recurrence_id)
        if rec_dt is not None:
            if all_day:
                lines.append(f"RECURRENCE-ID;VALUE=DATE:{_format_ical_date(rec_dt)}")
            else:
                lines.append(f"RECURRENCE-ID:{_format_ical_dt_utc(rec_dt)}")

    status = str(event.get("status") or "confirmed").strip().upper()
    if method == "CANCEL":
        status = "CANCELLED"
    if status in ("CONFIRMED", "TENTATIVE", "CANCELLED"):
        lines.append(f"STATUS:{status}")

    busy_status = str(event.get("busyStatus") or "busy").strip().lower()
    lines.append("TRANSP:TRANSPARENT" if busy_status == "free" else "TRANSP:OPAQUE")

    organizer_email = str(event.get("organizerEmail") or "").strip()
    organizer_name = str(event.get("organizerName") or "").strip()
    if organizer_email:
        cn_part = f";CN={_escape_param(organizer_name)}" if organizer_name else ""
        lines.append(f"ORGANIZER{cn_part}:mailto:{organizer_email}")

    partstat_out = {
        "accepted": "ACCEPTED",
        "declined": "DECLINED",
        "tentative": "TENTATIVE",
        "needs-action": "NEEDS-ACTION",
        "delegated": "DELEGATED",
    }
    for att in event.get("attendees") or []:
        if not isinstance(att, dict):
            continue
        email_addr = str(att.get("email") or "").strip()
        if not email_addr:
            continue
        att_name = str(att.get("name") or "").strip()
        att_status = partstat_out.get(str(att.get("status") or "").lower(), "NEEDS-ACTION")
        att_role = str(att.get("role") or "REQ-PARTICIPANT").strip().upper()
        params_str = f";ROLE={_escape_param(att_role)};PARTSTAT={att_status}"
        if method == "REQUEST":
            params_str += ";RSVP=TRUE"
        if att_name:
            params_str += f";CN={_escape_param(att_name)}"
        lines.append(f"ATTENDEE{params_str}:mailto:{email_addr}")

    reminder = event.get("reminderMinutes")
    if reminder is not None and method != "CANCEL":
        try:
            mins = int(reminder)
        except (TypeError, ValueError):
            mins = -1
        if mins >= 0:
            lines.extend(
                [
                    "BEGIN:VALARM",
                    "ACTION:DISPLAY",
                    f"DESCRIPTION:{escape_text(title or 'Event Reminder')}",
                    f"TRIGGER:-PT{mins}M",
                    "END:VALARM",
                ]
            )

    lines.append("END:VEVENT")
    return lines


def serialize_event(
    event: dict[str, Any],
    *,
    method: Optional[str] = None,
    prodid: str = DEFAULT_PRODID,
    dtstamp: Optional[datetime] = None,
) -> str:
    """Serialize one event into a complete RFC 5545 ``VCALENDAR`` document."""
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        f"PRODID:{prodid}",
        "CALSCALE:GREGORIAN",
    ]
    if method:
        lines.append(f"METHOD:{method.strip().upper()}")
    lines.extend(_event_to_vevent_lines(event, method=method, dtstamp=dtstamp))
    lines.append("END:VCALENDAR")
    return "\r\n".join(fold_line(line) for line in lines) + "\r\n"


def export_events_ics(
    events: Iterable[dict[str, Any]],
    *,
    calendar_name: str = "DSH Mail Calendar",
    prodid: str = DEFAULT_PRODID,
    dtstamp: Optional[datetime] = None,
) -> str:
    """Export multiple events into a single ``.ics`` file string."""
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        f"PRODID:{prodid}",
        "CALSCALE:GREGORIAN",
        f"X-WR-CALNAME:{escape_text(calendar_name)}",
    ]
    for event in events:
        lines.extend(_event_to_vevent_lines(event, dtstamp=dtstamp))
    lines.append("END:VCALENDAR")
    return "\r\n".join(fold_line(line) for line in lines) + "\r\n"


def build_invite_ics(
    event: dict[str, Any],
    *,
    organizer_email: str = "",
    organizer_name: str = "",
    sequence: Optional[int] = None,
    dtstamp: Optional[datetime] = None,
) -> str:
    """Build an RFC 6047 ``METHOD:REQUEST`` iMIP invitation."""
    payload = dict(event)
    if organizer_email:
        payload["organizerEmail"] = organizer_email
    if organizer_name:
        payload["organizerName"] = organizer_name
    if sequence is not None:
        payload["sequence"] = int(sequence)
    return serialize_event(payload, method="REQUEST", dtstamp=dtstamp)


def build_cancel_ics(
    event: dict[str, Any],
    *,
    organizer_email: str = "",
    organizer_name: str = "",
    sequence: Optional[int] = None,
    dtstamp: Optional[datetime] = None,
) -> str:
    """Build an RFC 6047 ``METHOD:CANCEL`` cancellation notice."""
    payload = dict(event)
    if organizer_email:
        payload["organizerEmail"] = organizer_email
    if organizer_name:
        payload["organizerName"] = organizer_name
    if sequence is not None:
        payload["sequence"] = int(sequence)
    payload["status"] = "cancelled"
    return serialize_event(payload, method="CANCEL", dtstamp=dtstamp)


def build_rsvp_ics(
    invite: dict[str, Any],
    *,
    attendee_email: str,
    attendee_name: str = "",
    partstat: str = "accepted",
    dtstamp: Optional[datetime] = None,
) -> str:
    """Build an RFC 6047 ``METHOD:REPLY`` iMIP response for an attendee."""
    clean_status = str(partstat or "").strip().lower()
    if clean_status not in ("accepted", "tentative", "declined"):
        raise ValueError(f"unsupported RSVP status: {partstat!r}")
    reply_event = {
        "uid": invite.get("uid"),
        "sequence": int(invite.get("sequence") or invite.get("icalSequence") or 0),
        "title": invite.get("title") or "",
        "description": invite.get("description") or "",
        "location": invite.get("location") or "",
        "startAt": invite.get("startAt"),
        "endAt": invite.get("endAt"),
        "allDay": bool(invite.get("allDay")),
        "recurrenceId": invite.get("recurrenceId") or "",
        "status": "confirmed" if clean_status != "tentative" else "tentative",
        "organizerEmail": invite.get("organizerEmail") or "",
        "organizerName": invite.get("organizerName") or "",
        "attendees": [
            {
                "email": attendee_email.strip(),
                "name": attendee_name.strip(),
                "status": clean_status,
                "role": "REQ-PARTICIPANT",
            }
        ],
    }
    return serialize_event(reply_event, method="REPLY", dtstamp=dtstamp)


# -- RRULE expansion -------------------------------------------------------


def parse_rrule(rrule: str) -> dict[str, str]:
    """Parse ``FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE`` into an uppercase key dict."""
    text = str(rrule or "").strip()
    if text.upper().startswith("RRULE:"):
        text = text[6:].strip()
    parsed: dict[str, str] = {}
    for part in text.split(";"):
        part = part.strip()
        if not part or "=" not in part:
            continue
        k, v = part.split("=", 1)
        parsed[k.strip().upper()] = v.strip().upper()
    return parsed


def _parse_byday(raw: str) -> list[tuple[Optional[int], int]]:
    items: list[tuple[Optional[int], int]] = []
    for token in raw.split(","):
        match = _BYDAY_RE.match(token.strip())
        if not match:
            continue
        ordinal = int(match.group(1)) if match.group(1) else None
        weekday = WEEKDAY_TO_INDEX[match.group(2).upper()]
        items.append((ordinal, weekday))
    return items


def _add_months(year: int, month: int, delta: int) -> tuple[int, int]:
    total = (year * 12 + (month - 1)) + delta
    return total // 12, (total % 12) + 1


def _dates_for_month_byday(year: int, month: int, byday: list[tuple[Optional[int], int]]) -> list[date]:
    days_in_month = calendar.monthrange(year, month)[1]
    all_days = [date(year, month, d) for d in range(1, days_in_month + 1)]
    results: set[date] = set()
    for ordinal, wd in byday:
        matching = [d for d in all_days if d.weekday() == wd]
        if ordinal is None:
            results.update(matching)
        elif ordinal > 0 and ordinal <= len(matching):
            results.add(matching[ordinal - 1])
        elif ordinal < 0 and abs(ordinal) <= len(matching):
            results.add(matching[ordinal])
    return sorted(results)


def _dates_for_month_bymonthday(year: int, month: int, raw: str) -> list[date]:
    days_in_month = calendar.monthrange(year, month)[1]
    results: set[date] = set()
    for token in raw.split(","):
        try:
            num = int(token.strip())
        except ValueError:
            continue
        if num > 0 and num <= days_in_month:
            results.add(date(year, month, num))
        elif num < 0:
            target = days_in_month + 1 + num
            if 1 <= target <= days_in_month:
                results.add(date(year, month, target))
    return sorted(results)


def _parse_rrule_until(raw: str) -> Optional[datetime]:
    text = str(raw or "").strip()
    if not text:
        return None
    if len(text) == 8 and text.isdigit():
        d = datetime.strptime(text, "%Y%m%d").date()
        return datetime.combine(d, time(23, 59, 59), tzinfo=timezone.utc)
    dt, _, _ = _parse_ical_dt(text, {})
    return dt


def expand_event_occurrences(
    event: dict[str, Any],
    range_start: str | datetime,
    range_end: str | datetime,
    *,
    exceptions: Optional[dict[str, dict[str, Any]]] = None,
    max_occurrences: int = MAX_RRULE_OCCURRENCES,
) -> list[dict[str, Any]]:
    """Expand one event (single or recurring) into instances intersecting ``[range_start, range_end)``.

    ``exceptions`` maps ``recurrenceId`` (UTC ISO) -> override event dict.
    """
    win_start = range_start if isinstance(range_start, datetime) else parse_iso_datetime(range_start)
    win_end = range_end if isinstance(range_end, datetime) else parse_iso_datetime(range_end)
    if win_start is None or win_end is None or win_end <= win_start:
        return []

    start_dt = parse_iso_datetime(str(event.get("startAt") or ""))
    end_dt = parse_iso_datetime(str(event.get("endAt") or ""))
    if start_dt is None:
        return []
    all_day = bool(event.get("allDay"))
    if end_dt is None or end_dt <= start_dt:
        end_dt = start_dt + (timedelta(days=1) if all_day else timedelta(hours=1))
    duration = end_dt - start_dt

    rrule_str = str(event.get("rrule") or "").strip()
    if not rrule_str:
        if end_dt > win_start and start_dt < win_end:
            return [dict(event)]
        return []

    rule = parse_rrule(rrule_str)
    freq = rule.get("FREQ", "")
    if freq not in ("DAILY", "WEEKLY", "MONTHLY", "YEARLY"):
        if end_dt > win_start and start_dt < win_end:
            return [dict(event)]
        return []

    try:
        interval = max(1, int(rule.get("INTERVAL", "1")))
    except ValueError:
        interval = 1

    count: Optional[int] = None
    if "COUNT" in rule:
        try:
            count = max(1, int(rule["COUNT"]))
        except ValueError:
            count = None

    until_dt = _parse_rrule_until(rule["UNTIL"]) if "UNTIL" in rule else None
    byday = _parse_byday(rule["BYDAY"]) if "BYDAY" in rule else []
    bymonthday = rule.get("BYMONTHDAY", "")
    bymonth_raw = rule.get("BYMONTH", "")
    bymonths: list[int] = []
    if bymonth_raw:
        for tok in bymonth_raw.split(","):
            try:
                m = int(tok.strip())
                if 1 <= m <= 12:
                    bymonths.append(m)
            except ValueError:
                pass
        bymonths = sorted(set(bymonths))

    tz_name = str(event.get("timezone") or DEFAULT_TIMEZONE)
    tz = timezone.utc if all_day else resolve_tzinfo(tz_name)
    base_local = start_dt.astimezone(tz)
    base_time = base_local.time()
    base_date = base_local.date()

    exdates_set = {
        format_utc_iso(parsed)
        for ex in (event.get("exdates") or [])
        if (parsed := parse_iso_datetime(str(ex))) is not None
    }
    exc_map = exceptions or {}

    def _to_utc(d: date) -> datetime:
        if all_day:
            return datetime.combine(d, time.min, tzinfo=timezone.utc)
        return datetime.combine(d, base_time, tzinfo=tz).astimezone(timezone.utc)

    results: list[dict[str, Any]] = []
    emitted_total = 0
    step = 0

    while step < MAX_RRULE_ITERATIONS and len(results) < max_occurrences:
        candidates: list[date] = []

        if freq == "DAILY":
            candidates = [base_date + timedelta(days=step * interval)]
        elif freq == "WEEKLY":
            week_start = base_date - timedelta(days=base_date.weekday()) + timedelta(weeks=step * interval)
            target_weekdays = sorted({wd for _, wd in byday}) if byday else [base_date.weekday()]
            candidates = [
                week_start + timedelta(days=wd)
                for wd in target_weekdays
                if (week_start + timedelta(days=wd)) >= base_date
            ]
        elif freq == "MONTHLY":
            y, m = _add_months(base_date.year, base_date.month, step * interval)
            if byday:
                candidates = [d for d in _dates_for_month_byday(y, m, byday) if d >= base_date]
            elif bymonthday:
                candidates = [d for d in _dates_for_month_bymonthday(y, m, bymonthday) if d >= base_date]
            else:
                max_day = calendar.monthrange(y, m)[1]
                if base_date.day <= max_day:
                    cand = date(y, m, base_date.day)
                    if cand >= base_date:
                        candidates = [cand]
        elif freq == "YEARLY":
            y = base_date.year + step * interval
            months = bymonths or [base_date.month]
            for m in months:
                if byday:
                    candidates.extend(d for d in _dates_for_month_byday(y, m, byday) if d >= base_date)
                elif bymonthday:
                    candidates.extend(d for d in _dates_for_month_bymonthday(y, m, bymonthday) if d >= base_date)
                else:
                    max_day = calendar.monthrange(y, m)[1]
                    if base_date.day <= max_day:
                        cand = date(y, m, base_date.day)
                        if cand >= base_date:
                            candidates.append(cand)
            candidates.sort()

        step += 1

        # Quick stop if this period's earliest possible date is already beyond window/until.
        if candidates:
            first_utc = _to_utc(candidates[0])
            if first_utc >= win_end:
                break
            if until_dt is not None and first_utc > until_dt:
                break

        stop_all = False
        for cand_date in candidates:
            occ_start = _to_utc(cand_date)
            if until_dt is not None and occ_start > until_dt:
                stop_all = True
                break
            if count is not None and emitted_total >= count:
                stop_all = True
                break

            emitted_total += 1
            occ_start_iso = format_utc_iso(occ_start)
            if occ_start_iso in exdates_set:
                continue

            if occ_start_iso in exc_map:
                override = exc_map[occ_start_iso]
                ov_start = parse_iso_datetime(str(override.get("startAt") or ""))
                ov_end = parse_iso_datetime(str(override.get("endAt") or ""))
                if ov_start and ov_end and ov_end > win_start and ov_start < win_end:
                    results.append(dict(override))
                continue

            occ_end = occ_start + duration
            if occ_start >= win_end:
                stop_all = True
                break
            if occ_end > win_start and occ_start < win_end:
                item = dict(event)
                item["startAt"] = occ_start_iso
                item["endAt"] = format_utc_iso(occ_end)
                item["occurrenceStartAt"] = occ_start_iso
                item["isRecurringInstance"] = True
                results.append(item)
                if len(results) >= max_occurrences:
                    stop_all = True
                    break

        if stop_all:
            break

    return results


# -- conflict detection & free/busy ---------------------------------------


def detect_conflicts(
    events: Iterable[dict[str, Any]],
    start_at: str | datetime,
    end_at: str | datetime,
    *,
    exclude_event_id: Optional[str] = None,
    exclude_uid: Optional[str] = None,
) -> list[dict[str, Any]]:
    """Return busy events overlapping ``[start_at, end_at)``."""
    target_start = start_at if isinstance(start_at, datetime) else parse_iso_datetime(start_at)
    target_end = end_at if isinstance(end_at, datetime) else parse_iso_datetime(end_at)
    if target_start is None or target_end is None or target_end <= target_start:
        return []

    conflicts: list[dict[str, Any]] = []
    for event in events:
        if exclude_event_id and event.get("id") == exclude_event_id:
            continue
        if exclude_uid and event.get("uid") == exclude_uid:
            continue
        if str(event.get("status") or "").lower() == "cancelled":
            continue
        if str(event.get("busyStatus") or "busy").lower() == "free":
            continue
        ev_start = parse_iso_datetime(str(event.get("startAt") or ""))
        ev_end = parse_iso_datetime(str(event.get("endAt") or ""))
        if ev_start is None or ev_end is None:
            continue
        if ev_start < target_end and ev_end > target_start:
            conflicts.append(event)
    conflicts.sort(key=lambda item: str(item.get("startAt") or ""))
    return conflicts


def find_free_slots(
    events: Iterable[dict[str, Any]],
    range_start: str | datetime,
    range_end: str | datetime,
    duration_minutes: int = 30,
    *,
    work_start_hour: int = 9,
    work_end_hour: int = 18,
    tz_name: str = DEFAULT_TIMEZONE,
    include_weekends: bool = False,
    max_slots: int = 50,
) -> dict[str, Any]:
    """Compute merged busy intervals and available free slots within working hours."""
    win_start = range_start if isinstance(range_start, datetime) else parse_iso_datetime(range_start)
    win_end = range_end if isinstance(range_end, datetime) else parse_iso_datetime(range_end)
    if win_start is None or win_end is None or win_end <= win_start:
        return {"busy": [], "freeSlots": []}

    duration = timedelta(minutes=max(5, int(duration_minutes)))
    tz = resolve_tzinfo(tz_name)

    # Collect & merge busy intervals clamped to [win_start, win_end]
    raw_busy: list[tuple[datetime, datetime]] = []
    for event in events:
        if str(event.get("status") or "").lower() == "cancelled":
            continue
        if str(event.get("busyStatus") or "busy").lower() == "free":
            continue
        ev_start = parse_iso_datetime(str(event.get("startAt") or ""))
        ev_end = parse_iso_datetime(str(event.get("endAt") or ""))
        if ev_start is None or ev_end is None or ev_end <= win_start or ev_start >= win_end:
            continue
        raw_busy.append((max(ev_start, win_start), min(ev_end, win_end)))
    raw_busy.sort(key=lambda pair: pair[0])

    merged_busy: list[tuple[datetime, datetime]] = []
    for s, e in raw_busy:
        if merged_busy and s <= merged_busy[-1][1]:
            merged_busy[-1] = (merged_busy[-1][0], max(merged_busy[-1][1], e))
        else:
            merged_busy.append((s, e))

    # Walk local calendar days intersecting [win_start, win_end)
    local_start_day = win_start.astimezone(tz).date()
    local_end_day = win_end.astimezone(tz).date()
    free_slots: list[dict[str, Any]] = []
    cur_day = local_start_day

    ws_hour = max(0, min(23, int(work_start_hour)))
    we_hour = max(ws_hour + 1, min(24, int(work_end_hour)))

    while cur_day <= local_end_day and len(free_slots) < max_slots:
        if include_weekends or cur_day.weekday() < 5:
            day_open = datetime.combine(cur_day, time(ws_hour, 0), tzinfo=tz).astimezone(timezone.utc)
            if we_hour == 24:
                day_close = datetime.combine(cur_day + timedelta(days=1), time.min, tzinfo=tz).astimezone(timezone.utc)
            else:
                day_close = datetime.combine(cur_day, time(we_hour, 0), tzinfo=tz).astimezone(timezone.utc)

            seg_start = max(day_open, win_start)
            seg_end = min(day_close, win_end)
            if seg_end > seg_start:
                cursor = seg_start
                for b_start, b_end in merged_busy:
                    if b_end <= cursor:
                        continue
                    if b_start >= seg_end:
                        break
                    if b_start > cursor and (b_start - cursor) >= duration:
                        free_slots.append(
                            {
                                "startAt": format_utc_iso(cursor),
                                "endAt": format_utc_iso(b_start),
                                "durationMinutes": int((b_start - cursor).total_seconds() // 60),
                            }
                        )
                        if len(free_slots) >= max_slots:
                            break
                    cursor = max(cursor, b_end)
                if len(free_slots) < max_slots and seg_end > cursor and (seg_end - cursor) >= duration:
                    free_slots.append(
                        {
                            "startAt": format_utc_iso(cursor),
                            "endAt": format_utc_iso(seg_end),
                            "durationMinutes": int((seg_end - cursor).total_seconds() // 60),
                        }
                    )
        cur_day += timedelta(days=1)

    return {
        "busy": [
            {"startAt": format_utc_iso(s), "endAt": format_utc_iso(e)}
            for s, e in merged_busy
        ],
        "freeSlots": free_slots,
    }
