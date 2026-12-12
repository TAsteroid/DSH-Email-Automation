"""Google Calendar REST API v3 client & bidirectional sync (pure Python stdlib).

Supports Google OAuth 2.0 Bearer tokens (reusing existing Gmail OAuth accounts):

* Calendar list discovery (``GET /users/me/calendarList``);
* Bidirectional event sync:
  - Phase 1 Push: create (``POST``), update (``PATCH``), delete (``DELETE``)
    for locally modified/deleted events on writable calendars;
  - Phase 2 Pull: incremental sync via ``syncToken`` with automatic ``410 Gone``
    full-resync recovery, cancelled-event removal, and recurrence preservation
    (``singleEvents=false``);
* Rate-limit retry (429/503 ``Retry-After``), single 401 token refresh retry,
  actionable 403 scope/API-not-enabled diagnostics, and strict token redaction.
"""

from __future__ import annotations

import json
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Iterable, Optional

from . import ical
from .protocol import CALDAV_ERROR, MailCoreError
from .store import Store, normalize_hex_color, utc_now

GOOGLE_CALENDAR_BASE_URL = "https://www.googleapis.com/calendar/v3"
DEFAULT_TIMEOUT = 25.0
MAX_RETRIES_429 = 3
MAX_RETRY_DELAY = 30.0
MAX_PAGES = 30

# Signature: (method, url, body_bytes_or_none, headers, timeout) -> (status, resp_headers, resp_bytes)
GoogleHttpOpener = Callable[
    [str, str, Optional[bytes], dict[str, str], float],
    tuple[int, dict[str, str], bytes],
]


class GoogleCalendarError(MailCoreError):
    """Google Calendar API call failed."""

    def __init__(self, message: str, *, status: int = 0) -> None:
        super().__init__(CALDAV_ERROR, message)
        self.status = status


class GoogleGoneError(GoogleCalendarError):
    """HTTP 410 Gone — Google Calendar syncToken expired and must be reset."""

    def __init__(self, message: str) -> None:
        super().__init__(message, status=410)


def _lock_ctx(db_lock: Any):
    return db_lock if db_lock is not None else nullcontext()


def _redact(text: Any, secrets_to_hide: Iterable[str] = ()) -> str:
    cleaned = " ".join(str(text or "").split())
    for secret in secrets_to_hide:
        if secret and len(str(secret)) >= 4:
            cleaned = cleaned.replace(str(secret), "***")
    return cleaned


def default_http_opener(
    method: str,
    url: str,
    body: Optional[bytes],
    headers: dict[str, str],
    timeout: float = DEFAULT_TIMEOUT,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    context = ssl.create_default_context()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=context) as resp:
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            return int(resp.status), resp_headers, resp.read()
    except urllib.error.HTTPError as exc:
        resp_body = b""
        try:
            resp_body = exc.read()
        except Exception:
            pass
        resp_headers = (
            {k.lower(): v for k, v in exc.headers.items()} if exc.headers else {}
        )
        return int(exc.code), resp_headers, resp_body
    except (urllib.error.URLError, OSError, ssl.SSLError, TimeoutError) as exc:
        raise GoogleCalendarError(
            f"Google Calendar network error: {type(exc).__name__}: {exc}"
        ) from None


def _parse_error_info(status: int, body: bytes, secrets_to_hide: Iterable[str]) -> tuple[str, str]:
    reason = ""
    message = ""
    try:
        parsed = json.loads(body.decode("utf-8", "replace"))
        if isinstance(parsed, dict):
            err = parsed.get("error")
            if isinstance(err, dict):
                message = str(err.get("message") or "").strip()
                errors = err.get("errors")
                if isinstance(errors, list) and errors and isinstance(errors[0], dict):
                    reason = str(errors[0].get("reason") or "").strip()
                if not reason:
                    reason = str(err.get("status") or "").strip()
            elif isinstance(err, str):
                reason = err.strip()
                message = str(parsed.get("error_description") or "").strip()
    except ValueError:
        message = body.decode("utf-8", "replace").strip()[:300]
    detail = f"{reason}: {message}" if reason and message else (message or reason or f"HTTP {status}")
    return reason, _redact(detail, secrets_to_hide)


def _retry_delay(resp_headers: dict[str, str], attempt: int) -> float:
    raw = str(resp_headers.get("retry-after") or "").strip()
    if raw:
        try:
            return min(max(0.1, float(raw)), MAX_RETRY_DELAY)
        except ValueError:
            pass
    return min(float(2**attempt), 15.0)


def google_request(
    method: str,
    path_or_url: str,
    access_token: str,
    *,
    json_body: Optional[dict[str, Any]] = None,
    timeout: float = DEFAULT_TIMEOUT,
    http_opener: Optional[GoogleHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    """Execute one authenticated Google Calendar v3 JSON request with retry."""
    opener = http_opener or default_http_opener
    url = (
        path_or_url
        if path_or_url.startswith("http://") or path_or_url.startswith("https://")
        else f"{GOOGLE_CALENDAR_BASE_URL}/{path_or_url.lstrip('/')}"
    )
    body_bytes: Optional[bytes] = None
    if json_body is not None:
        body_bytes = json.dumps(json_body, ensure_ascii=False).encode("utf-8")

    token = str(access_token or "").strip()
    seen_tokens = [token] if token else []
    refreshed = False

    for attempt in range(MAX_RETRIES_429 + 1):
        headers: dict[str, str] = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
        }
        if body_bytes is not None:
            headers["Content-Type"] = "application/json; charset=utf-8"

        status, resp_headers, resp_body = opener(method.upper(), url, body_bytes, headers, timeout)

        if status == 401 and token_refresher is not None and not refreshed:
            refreshed = True
            token = str(token_refresher() or "").strip()
            if token:
                seen_tokens.append(token)
            continue

        if status in (429, 503) and attempt < MAX_RETRIES_429:
            sleep_fn(_retry_delay(resp_headers, attempt))
            continue

        if status == 410:
            _, detail = _parse_error_info(status, resp_body, seen_tokens)
            raise GoogleGoneError(detail)

        if status == 403:
            reason, detail = _parse_error_info(status, resp_body, seen_tokens)
            low = f"{reason} {detail}".lower()
            if "insufficient" in low or "scope" in low:
                raise GoogleCalendarError(
                    "Google 账号当前授权缺少日历权限，请在「设置 → 邮箱账户」中点击该账号的「重新授权」后重试 "
                    f"({detail})",
                    status=403,
                )
            if "accessnotconfigured" in low or "has not been used" in low or "calendar api" in low:
                raise GoogleCalendarError(
                    "Google Cloud 项目尚未启用 Google Calendar API，请在 Google Cloud Console 启用后重试 "
                    f"({detail})",
                    status=403,
                )
            raise GoogleCalendarError(f"Google Calendar 403: {detail}", status=403)

        if status >= 400:
            _, detail = _parse_error_info(status, resp_body, seen_tokens)
            raise GoogleCalendarError(f"Google Calendar HTTP {status}: {detail}", status=status)

        if status == 204 or not resp_body.strip():
            return {}
        try:
            parsed = json.loads(resp_body.decode("utf-8", "replace"))
            return parsed if isinstance(parsed, dict) else {}
        except ValueError as exc:
            raise GoogleCalendarError(f"Invalid Google Calendar JSON response: {exc}") from None

    raise GoogleCalendarError("Google Calendar request exhausted retries", status=429)


def discover_calendars(
    access_token: str,
    *,
    http_opener: Optional[GoogleHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
) -> list[dict[str, Any]]:
    """Discover all Google calendars visible to the authorized account."""
    calendars: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    page_token = ""

    for _ in range(MAX_PAGES):
        qs: dict[str, str] = {"minAccessRole": "reader", "maxResults": "250"}
        if page_token:
            qs["pageToken"] = page_token
        payload = google_request(
            "GET",
            f"users/me/calendarList?{urllib.parse.urlencode(qs)}",
            access_token,
            http_opener=http_opener,
            token_refresher=token_refresher,
        )
        for item in payload.get("items") or []:
            if not isinstance(item, dict):
                continue
            cal_id = str(item.get("id") or "").strip()
            if not cal_id or cal_id in seen_ids:
                continue
            seen_ids.add(cal_id)
            name = (
                str(item.get("summaryOverride") or "").strip()
                or str(item.get("summary") or "").strip()
                or cal_id
            )
            raw_color = str(item.get("backgroundColor") or "").strip()
            try:
                color = normalize_hex_color(raw_color, default="")
            except ValueError:
                color = ""
            role = str(item.get("accessRole") or "").strip().lower()
            read_only = role not in ("owner", "writer")
            calendars.append(
                {
                    "calendarUrl": cal_id,
                    "calendarHomeUrl": GOOGLE_CALENDAR_BASE_URL,
                    "name": name,
                    "color": color,
                    "readOnly": read_only,
                    "isDefault": bool(item.get("primary")),
                    "kind": "google",
                }
            )
        page_token = str(payload.get("nextPageToken") or "").strip()
        if not page_token:
            break

    # Put primary calendar first
    calendars.sort(key=lambda c: (0 if c.get("isDefault") else 1, c.get("name", "")))
    return calendars


def _extract_google_meeting_url(item: dict[str, Any], location: str, description: str) -> str:
    hangout = str(item.get("hangoutLink") or "").strip()
    if hangout:
        return hangout
    conf = item.get("conferenceData")
    if isinstance(conf, dict):
        for ep in conf.get("entryPoints") or []:
            if isinstance(ep, dict) and str(ep.get("entryPointType") or "").lower() == "video":
                uri = str(ep.get("uri") or "").strip()
                if uri:
                    return uri
    return ical.extract_meeting_url(location, description)


def _parse_google_dt(dt_obj: Any) -> tuple[str, bool, str]:
    """Return ``(utc_iso, all_day, tz_name)`` from a Google start/end dict."""
    if not isinstance(dt_obj, dict):
        return "", False, ical.DEFAULT_TIMEZONE
    if dt_obj.get("date"):
        date_str = str(dt_obj["date"]).strip()
        parsed = ical.parse_iso_datetime(date_str)
        if parsed is None:
            return "", True, ical.DEFAULT_TIMEZONE
        return ical.format_utc_iso(parsed), True, ical.DEFAULT_TIMEZONE
    dt_str = str(dt_obj.get("dateTime") or "").strip()
    tz_name = ical.normalize_tz_name(str(dt_obj.get("timeZone") or ""))
    parsed = ical.parse_iso_datetime(dt_str)
    if parsed is None:
        return "", False, tz_name
    return ical.format_utc_iso(parsed), False, tz_name


def _parse_google_recurrence(lines: Any) -> tuple[str, list[str]]:
    rrule = ""
    exdates: list[str] = []
    if not isinstance(lines, list):
        return rrule, exdates
    for raw in lines:
        line = str(raw or "").strip()
        upper = line.upper()
        if upper.startswith("RRULE:") and not rrule:
            rrule = line[6:].strip()
        elif upper.startswith("EXDATE"):
            if ":" in line:
                _, vals = line.split(":", 1)
                for token in vals.split(","):
                    t = token.strip()
                    dt = ical.parse_iso_datetime(t)
                    if dt is None and len(t) >= 8 and t[:8].isdigit():
                        try:
                            if len(t) >= 15 and t[8] == "T":
                                dt = datetime.strptime(t[:15], "%Y%m%dT%H%M%S").replace(
                                    tzinfo=timezone.utc
                                )
                            else:
                                dt = datetime.strptime(t[:8], "%Y%m%d").replace(
                                    tzinfo=timezone.utc
                                )
                        except ValueError:
                            dt = None
                    if dt is not None:
                        exdates.append(ical.format_utc_iso(dt))
    return rrule, sorted(set(exdates))


def _google_event_to_local(item: dict[str, Any]) -> Optional[dict[str, Any]]:
    start_iso, all_day, tz_name = _parse_google_dt(item.get("start"))
    if not start_iso:
        return None
    end_iso, _, _ = _parse_google_dt(item.get("end"))
    if not end_iso:
        start_dt = ical.parse_iso_datetime(start_iso)
        if start_dt is not None:
            end_iso = ical.format_utc_iso(
                start_dt + (timedelta(days=1) if all_day else timedelta(hours=1))
            )

    location = str(item.get("location") or "").strip()
    description = str(item.get("description") or "")
    meeting_url = _extract_google_meeting_url(item, location, description)
    rrule, exdates = _parse_google_recurrence(item.get("recurrence"))

    rec_id = ""
    orig_start = item.get("originalStartTime")
    if isinstance(orig_start, dict):
        rec_iso, _, _ = _parse_google_dt(orig_start)
        rec_id = rec_iso

    raw_status = str(item.get("status") or "confirmed").strip().lower()
    status = raw_status if raw_status in ("confirmed", "tentative", "cancelled") else "confirmed"
    busy_status = (
        "free"
        if str(item.get("transparency") or "").strip().lower() == "transparent"
        else "busy"
    )

    org = item.get("organizer") if isinstance(item.get("organizer"), dict) else {}
    organizer_email = str(org.get("email") or "").strip()
    organizer_name = str(org.get("displayName") or "").strip()

    status_map = {
        "accepted": "accepted",
        "tentative": "tentative",
        "declined": "declined",
        "needsaction": "needs-action",
    }
    attendees: list[dict[str, str]] = []
    for att in item.get("attendees") or []:
        if not isinstance(att, dict):
            continue
        email = str(att.get("email") or "").strip()
        if not email:
            continue
        rstat = status_map.get(
            str(att.get("responseStatus") or "").strip().lower(), "needs-action"
        )
        attendees.append(
            {
                "email": email,
                "name": str(att.get("displayName") or "").strip(),
                "status": rstat,
                "role": "OPT-PARTICIPANT" if att.get("optional") else "REQ-PARTICIPANT",
            }
        )

    reminder_minutes: Optional[int] = None
    rem_obj = item.get("reminders")
    if isinstance(rem_obj, dict) and not rem_obj.get("useDefault"):
        overrides = rem_obj.get("overrides")
        if isinstance(overrides, list):
            mins = [
                int(o["minutes"])
                for o in overrides
                if isinstance(o, dict) and isinstance(o.get("minutes"), (int, float))
            ]
            if mins:
                reminder_minutes = max(0, min(mins))

    return {
        "href": str(item.get("id") or "").strip(),
        "etag": str(item.get("etag") or "").strip(),
        "uid": str(item.get("iCalUID") or item.get("id") or "").strip(),
        "title": str(item.get("summary") or "").strip(),
        "description": description,
        "location": location,
        "meetingUrl": meeting_url,
        "startAt": start_iso,
        "endAt": end_iso,
        "timezone": tz_name,
        "allDay": all_day,
        "rrule": rrule,
        "exdates": exdates,
        "recurrenceId": rec_id,
        "status": status,
        "busyStatus": busy_status,
        "organizerEmail": organizer_email,
        "organizerName": organizer_name,
        "attendees": attendees,
        "reminderMinutes": reminder_minutes,
        "sequence": int(item.get("sequence") or 0),
    }


def _local_event_to_google_payload(ev: dict[str, Any]) -> dict[str, Any]:
    all_day = bool(ev.get("allDay"))
    tz_name = ical.normalize_tz_name(str(ev.get("timezone") or ical.DEFAULT_TIMEZONE))
    start_dt = ical.parse_iso_datetime(str(ev.get("startAt") or "")) or datetime.now(timezone.utc)
    end_dt = ical.parse_iso_datetime(str(ev.get("endAt") or ""))
    if end_dt is None or end_dt <= start_dt:
        end_dt = start_dt + (timedelta(days=1) if all_day else timedelta(hours=1))

    if all_day:
        start_date = start_dt.date()
        end_date = end_dt.date()
        if end_date <= start_date:
            end_date = start_date + timedelta(days=1)
        start_field: dict[str, Any] = {"date": start_date.isoformat()}
        end_field: dict[str, Any] = {"date": end_date.isoformat()}
    else:
        start_field = {"dateTime": ical.format_utc_iso(start_dt), "timeZone": tz_name}
        end_field = {"dateTime": ical.format_utc_iso(end_dt), "timeZone": tz_name}

    payload: dict[str, Any] = {
        "summary": str(ev.get("title") or "").strip(),
        "description": str(ev.get("description") or ""),
        "location": str(ev.get("location") or "").strip(),
        "start": start_field,
        "end": end_field,
        "status": str(ev.get("status") or "confirmed").strip().lower(),
        "transparency": "transparent"
        if str(ev.get("busyStatus") or "busy").strip().lower() == "free"
        else "opaque",
    }

    rrule = str(ev.get("rrule") or "").strip()
    if rrule:
        rec_lines = [rrule if rrule.upper().startswith("RRULE:") else f"RRULE:{rrule}"]
        exdates = [str(x).strip() for x in (ev.get("exdates") or []) if str(x).strip()]
        if exdates:
            formatted_ex: list[str] = []
            for ex in exdates:
                ex_dt = ical.parse_iso_datetime(ex)
                if ex_dt is not None:
                    formatted_ex.append(ex_dt.strftime("%Y%m%dT%H%M%SZ"))
            if formatted_ex:
                rec_lines.append("EXDATE:" + ",".join(formatted_ex))
        payload["recurrence"] = rec_lines

    attendees_out: list[dict[str, Any]] = []
    for att in ev.get("attendees") or []:
        if not isinstance(att, dict) or not str(att.get("email") or "").strip():
            continue
        item: dict[str, Any] = {"email": str(att["email"]).strip()}
        if att.get("name"):
            item["displayName"] = str(att["name"]).strip()
        if str(att.get("role") or "").upper() == "OPT-PARTICIPANT":
            item["optional"] = True
        attendees_out.append(item)
    if attendees_out:
        payload["attendees"] = attendees_out

    rem_min = ev.get("reminderMinutes")
    if rem_min is not None:
        payload["reminders"] = {
            "useDefault": False,
            "overrides": [{"method": "popup", "minutes": max(0, int(rem_min))}],
        }

    return payload


def sync_source(
    store: Store,
    source: dict[str, Any],
    access_token: str,
    *,
    db_lock: Any = None,
    force: bool = False,
    http_opener: Optional[GoogleHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
) -> dict[str, Any]:
    """Run one bidirectional Google Calendar v3 sync cycle (Push -> Pull)."""
    source_id = str(source["id"])
    calendar_id = str(source.get("calendarUrl") or "").strip()
    if not calendar_id:
        raise GoogleCalendarError("Google calendar source has no calendarId configured")

    enc_cal_id = urllib.parse.quote(calendar_id, safe="")
    read_only = bool(source.get("readOnly"))

    pushed = 0
    pulled = 0
    deleted_remote = 0
    deleted_local = 0
    just_pushed_hrefs: set[str] = set()

    try:
        # -- Phase 1: Push local dirty / deleted events ---------------------
        if not read_only:
            with _lock_ctx(db_lock):
                pending = store.list_pending_sync_events(source_id)

            for ev in pending:
                remote_id = str(ev.get("href") or "").strip()
                if ev["syncState"] == "deleted":
                    if remote_id:
                        enc_ev = urllib.parse.quote(remote_id, safe="")
                        try:
                            google_request(
                                "DELETE",
                                f"calendars/{enc_cal_id}/events/{enc_ev}",
                                access_token,
                                http_opener=http_opener,
                                token_refresher=token_refresher,
                            )
                        except GoogleCalendarError as exc:
                            if exc.status not in (404, 410):
                                raise
                    with _lock_ctx(db_lock):
                        store.delete_calendar_event(ev["id"], hard_delete=True)
                    deleted_remote += 1
                    continue

                payload = _local_event_to_google_payload(ev)
                if remote_id:
                    enc_ev = urllib.parse.quote(remote_id, safe="")
                    try:
                        resp = google_request(
                            "PATCH",
                            f"calendars/{enc_cal_id}/events/{enc_ev}",
                            access_token,
                            json_body=payload,
                            http_opener=http_opener,
                            token_refresher=token_refresher,
                        )
                    except GoogleCalendarError as exc:
                        if exc.status == 404:
                            resp = google_request(
                                "POST",
                                f"calendars/{enc_cal_id}/events",
                                access_token,
                                json_body=payload,
                                http_opener=http_opener,
                                token_refresher=token_refresher,
                            )
                        else:
                            raise
                else:
                    resp = google_request(
                        "POST",
                        f"calendars/{enc_cal_id}/events",
                        access_token,
                        json_body=payload,
                        http_opener=http_opener,
                        token_refresher=token_refresher,
                    )
                new_id = str(resp.get("id") or remote_id).strip()
                new_etag = str(resp.get("etag") or "").strip()
                new_uid = str(resp.get("iCalUID") or "").strip()
                with _lock_ctx(db_lock):
                    store.mark_calendar_event_synced(
                        ev["id"], etag=new_etag, href=new_id, uid=new_uid
                    )
                if new_id:
                    just_pushed_hrefs.add(new_id)
                pushed += 1

        # -- Phase 2: Pull remote changes (syncToken incremental or full) ---
        sync_token = "" if force else str(source.get("syncToken") or "").strip()
        is_full_sync = not bool(sync_token)

        def _fetch_all_pages(use_sync_token: str) -> tuple[list[dict[str, Any]], str]:
            collected: list[dict[str, Any]] = []
            next_page = ""
            next_sync = ""
            for _ in range(MAX_PAGES):
                qs: dict[str, str] = {"maxResults": "250"}
                if use_sync_token:
                    qs["syncToken"] = use_sync_token
                    qs["showDeleted"] = "true"
                else:
                    qs["singleEvents"] = "false"
                    qs["showDeleted"] = "false"
                if next_page:
                    qs["pageToken"] = next_page
                page = google_request(
                    "GET",
                    f"calendars/{enc_cal_id}/events?{urllib.parse.urlencode(qs)}",
                    access_token,
                    http_opener=http_opener,
                    token_refresher=token_refresher,
                )
                for item in page.get("items") or []:
                    if isinstance(item, dict):
                        collected.append(item)
                if page.get("nextSyncToken"):
                    next_sync = str(page["nextSyncToken"]).strip()
                next_page = str(page.get("nextPageToken") or "").strip()
                if not next_page:
                    break
            return collected, next_sync

        try:
            remote_items, next_sync_token = _fetch_all_pages(sync_token)
        except GoogleGoneError:
            # Expired syncToken -> clear and perform full resync
            is_full_sync = True
            remote_items, next_sync_token = _fetch_all_pages("")

        seen_remote_hrefs: set[str] = set()
        with _lock_ctx(db_lock):
            for item in remote_items:
                remote_id = str(item.get("id") or "").strip()
                if remote_id:
                    seen_remote_hrefs.add(remote_id)

                raw_status = str(item.get("status") or "").strip().lower()
                if raw_status == "cancelled":
                    existing = (
                        store.get_calendar_event_by_href(source_id, remote_id)
                        if remote_id
                        else None
                    )
                    if existing is None and item.get("iCalUID"):
                        existing = store.get_calendar_event_by_uid(
                            str(item["iCalUID"]), source_id=source_id
                        )
                    if existing is not None and existing["syncState"] == "synced":
                        store.delete_calendar_event(existing["id"], hard_delete=True)
                        deleted_local += 1
                    continue

                parsed = _google_event_to_local(item)
                if parsed is None:
                    continue

                existing = (
                    store.get_calendar_event_by_href(source_id, parsed["href"])
                    if parsed["href"]
                    else None
                )
                if existing is None:
                    existing = store.get_calendar_event_by_uid(
                        parsed["uid"],
                        source_id=source_id,
                        recurrence_id=parsed["recurrenceId"],
                    )
                if existing is not None and existing["syncState"] in ("dirty", "conflict"):
                    continue
                if (
                    existing is not None
                    and not force
                    and parsed["etag"]
                    and existing.get("etag") == parsed["etag"]
                ):
                    continue

                store.save_calendar_event(
                    event_id=existing["id"] if existing else None,
                    source_id=source_id,
                    account_id=str(source.get("accountId") or ""),
                    uid=parsed["uid"],
                    etag=parsed["etag"],
                    href=parsed["href"],
                    title=parsed["title"],
                    description=parsed["description"],
                    location=parsed["location"],
                    meeting_url=parsed["meetingUrl"],
                    start_at=parsed["startAt"],
                    end_at=parsed["endAt"],
                    timezone_name=parsed["timezone"],
                    all_day=parsed["allDay"],
                    rrule=parsed["rrule"],
                    exdates=parsed["exdates"],
                    recurrence_id=parsed["recurrenceId"],
                    status=parsed["status"],
                    busy_status=parsed["busyStatus"],
                    organizer_email=parsed["organizerEmail"],
                    organizer_name=parsed["organizerName"],
                    attendees=parsed["attendees"],
                    reminder_minutes=parsed["reminderMinutes"],
                    ical_sequence=parsed["sequence"],
                    from_sync=True,
                )
                pulled += 1

            if is_full_sync:
                local_events = store.list_calendar_events_by_source(
                    source_id, include_deleted=False
                )
                for local_ev in local_events:
                    if (
                        local_ev["syncState"] == "synced"
                        and local_ev.get("href")
                        and local_ev["href"] not in seen_remote_hrefs
                        and local_ev["href"] not in just_pushed_hrefs
                    ):
                        store.delete_calendar_event(local_ev["id"], hard_delete=True)
                        deleted_local += 1

        now = utc_now()
        with _lock_ctx(db_lock):
            store.update_calendar_source_sync(
                source_id,
                sync_token=next_sync_token if next_sync_token else None,
                last_sync_at=now,
                last_error="",
            )

        return {
            "sourceId": source_id,
            "skipped": False,
            "pushed": pushed,
            "pulled": pulled,
            "deleted": deleted_remote + deleted_local,
            "conflicts": 0,
            "lastSyncAt": now,
        }
    except GoogleCalendarError as exc:
        with _lock_ctx(db_lock):
            store.update_calendar_source_sync(source_id, last_error=exc.message)
        raise
