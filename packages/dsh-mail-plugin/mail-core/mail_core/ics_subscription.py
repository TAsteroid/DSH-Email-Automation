"""Read-only HTTP(S) / webcal ``.ics`` calendar subscription sync (pure stdlib).

Supports subscribing to any private or public iCalendar feed URL (such as
Google Calendar private iCal addresses for App Password Gmail users, Outlook
published ICS links, or public holiday calendars):

* Normalizes ``webcal://`` and ``webcals://`` URLs to ``https://`` and rejects
  non-HTTP schemes;
* Probes a feed (``probe_ics_url``) to extract ``X-WR-CALNAME`` and event count;
* Syncs with conditional ``If-None-Match`` (``ETag``) and ``If-Modified-Since``
  (``Last-Modified``) headers so unchanged feeds return ``304 Not Modified``
  with zero SQLite writes;
* Reconciles full-feed snapshots cleanly (upserting VEVENTs and pruning events
  removed from the remote feed), always read-only.
"""

from __future__ import annotations

import ssl
import urllib.error
import urllib.parse
import urllib.request
from contextlib import nullcontext
from typing import Any, Callable, Optional

from . import ical
from .protocol import CALDAV_ERROR, MailCoreError
from .store import Store, utc_now

DEFAULT_TIMEOUT = 25.0
MAX_ICS_BYTES = 10 * 1024 * 1024

# Signature: (url, headers, timeout) -> (status, resp_headers, resp_bytes)
IcsHttpOpener = Callable[
    [str, dict[str, str], float],
    tuple[int, dict[str, str], bytes],
]


def _lock_ctx(db_lock: Any):
    return db_lock if db_lock is not None else nullcontext()


def normalize_subscription_url(raw_url: str) -> str:
    """Validate and normalize an ICS subscription URL (``http``, ``https``, ``webcal``)."""
    text = str(raw_url or "").strip()
    if not text:
        raise ValueError("calendar subscription URL is required")
    low = text.lower()
    if low.startswith("webcal://"):
        text = "https://" + text[len("webcal://") :]
    elif low.startswith("webcals://"):
        text = "https://" + text[len("webcals://") :]
    parsed = urllib.parse.urlsplit(text)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise ValueError("subscription URL must use http://, https://, or webcal://")
    return text


def _default_name_from_url(url: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    segs = [urllib.parse.unquote(s) for s in parsed.path.split("/") if s]
    if segs:
        tail = segs[-1]
        if tail.lower().endswith(".ics"):
            tail = tail[:-4]
        if tail and tail.lower() not in ("basic", "calendar", "ical"):
            return tail
    return parsed.hostname or "ICS 订阅日历"


def default_http_opener(
    url: str,
    headers: dict[str, str],
    timeout: float = DEFAULT_TIMEOUT,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, headers=headers, method="GET")
    context = ssl.create_default_context()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=context) as resp:
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            data = resp.read(MAX_ICS_BYTES + 1)
            if len(data) > MAX_ICS_BYTES:
                raise MailCoreError(
                    CALDAV_ERROR,
                    f"ICS feed exceeds size limit ({MAX_ICS_BYTES // (1024 * 1024)} MB)",
                )
            return int(resp.status), resp_headers, data
    except urllib.error.HTTPError as exc:
        resp_headers = (
            {k.lower(): v for k, v in exc.headers.items()} if exc.headers else {}
        )
        if int(exc.code) == 304:
            return 304, resp_headers, b""
        return int(exc.code), resp_headers, b""
    except MailCoreError:
        raise
    except (urllib.error.URLError, OSError, ssl.SSLError, TimeoutError) as exc:
        raise MailCoreError(
            CALDAV_ERROR, f"ICS subscription network error: {type(exc).__name__}: {exc}"
        ) from None


def _decode_ics_bytes(raw: bytes) -> str:
    if raw.startswith(b"\xef\xbb\xbf"):
        raw = raw[3:]
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("utf-8", "replace")


def probe_ics_url(
    raw_url: str,
    *,
    http_opener: Optional[IcsHttpOpener] = None,
    timeout: float = DEFAULT_TIMEOUT,
) -> dict[str, Any]:
    """Fetch and parse an ICS feed URL to preview its calendar metadata."""
    url = normalize_subscription_url(raw_url)
    opener = http_opener or default_http_opener
    headers = {
        "Accept": "text/calendar, text/plain;q=0.9, */*;q=0.5",
        "User-Agent": "DSH-Mail-Plugin/Calendar",
    }
    status, _, body = opener(url, headers, timeout)
    if status >= 400:
        raise MailCoreError(CALDAV_ERROR, f"ICS subscription HTTP {status}")
    text = _decode_ics_bytes(body)
    if "BEGIN:VCALENDAR" not in text.upper():
        raise MailCoreError(
            CALDAV_ERROR, "Remote URL did not return a valid iCalendar (VCALENDAR) document"
        )
    parsed = ical.parse_ics(text)
    events = parsed.get("events") or []
    name = str(parsed.get("calendarName") or "").strip() or _default_name_from_url(url)
    return {
        "calendarUrl": url,
        "calendarHomeUrl": "",
        "name": name,
        "color": "",
        "readOnly": True,
        "kind": "ics_url",
        "eventCount": len(events),
    }


def sync_source(
    store: Store,
    source: dict[str, Any],
    *,
    db_lock: Any = None,
    force: bool = False,
    http_opener: Optional[IcsHttpOpener] = None,
) -> dict[str, Any]:
    """Pull a read-only ``ics_url`` subscription with ETag/Last-Modified support."""
    source_id = str(source["id"])
    raw_url = str(source.get("calendarUrl") or source.get("caldavUrl") or "").strip()
    try:
        url = normalize_subscription_url(raw_url)
    except ValueError as exc:
        raise MailCoreError(CALDAV_ERROR, str(exc)) from None

    opener = http_opener or default_http_opener
    headers = {
        "Accept": "text/calendar, text/plain;q=0.9, */*;q=0.5",
        "User-Agent": "DSH-Mail-Plugin/Calendar",
    }
    if not force:
        if source.get("ctag"):
            headers["If-None-Match"] = str(source["ctag"]).strip()
        if source.get("syncToken"):
            headers["If-Modified-Since"] = str(source["syncToken"]).strip()

    try:
        status, resp_headers, body = opener(url, headers, DEFAULT_TIMEOUT)
        if status == 304:
            now = utc_now()
            with _lock_ctx(db_lock):
                store.update_calendar_source_sync(source_id, last_sync_at=now, last_error="")
            return {
                "sourceId": source_id,
                "skipped": True,
                "pushed": 0,
                "pulled": 0,
                "deleted": 0,
                "conflicts": 0,
                "lastSyncAt": now,
            }

        if status >= 400:
            raise MailCoreError(CALDAV_ERROR, f"ICS subscription HTTP {status}")

        text = _decode_ics_bytes(body)
        if "BEGIN:VCALENDAR" not in text.upper():
            raise MailCoreError(
                CALDAV_ERROR, "Remote URL did not return a valid iCalendar (VCALENDAR) document"
            )
        parsed = ical.parse_ics(text)
        events = parsed.get("events") or []

        pulled = 0
        deleted_local = 0
        seen_keys: set[tuple[str, str]] = set()

        with _lock_ctx(db_lock):
            for ev in events:
                uid = str(ev.get("uid") or "").strip()
                if not uid:
                    continue
                rec_id = str(ev.get("recurrenceId") or "").strip()
                seen_keys.add((uid, rec_id))
                existing = store.get_calendar_event_by_uid(
                    uid, source_id=source_id, recurrence_id=rec_id
                )
                store.save_calendar_event(
                    event_id=existing["id"] if existing else None,
                    source_id=source_id,
                    account_id=str(source.get("accountId") or ""),
                    uid=uid,
                    title=ev["title"],
                    description=ev["description"],
                    location=ev["location"],
                    meeting_url=ev["meetingUrl"],
                    start_at=ev["startAt"],
                    end_at=ev["endAt"],
                    timezone_name=ev["timezone"],
                    all_day=ev["allDay"],
                    rrule=ev["rrule"],
                    exdates=ev["exdates"],
                    recurrence_id=rec_id,
                    status=ev["status"],
                    busy_status=ev["busyStatus"],
                    organizer_email=ev["organizerEmail"],
                    organizer_name=ev["organizerName"],
                    attendees=ev["attendees"],
                    reminder_minutes=ev["reminderMinutes"],
                    ical_sequence=ev["sequence"],
                    from_sync=True,
                )
                pulled += 1

            local_events = store.list_calendar_events_by_source(
                source_id, include_deleted=False
            )
            for local_ev in local_events:
                key = (str(local_ev.get("uid") or ""), str(local_ev.get("recurrenceId") or ""))
                if key not in seen_keys:
                    store.delete_calendar_event(local_ev["id"], hard_delete=True)
                    deleted_local += 1

            now = utc_now()
            new_etag = str(resp_headers.get("etag") or "").strip()
            new_lm = str(resp_headers.get("last-modified") or "").strip()
            store.update_calendar_source_sync(
                source_id,
                ctag=new_etag if new_etag else None,
                sync_token=new_lm if new_lm else None,
                last_sync_at=now,
                last_error="",
            )

        return {
            "sourceId": source_id,
            "skipped": False,
            "pushed": 0,
            "pulled": pulled,
            "deleted": deleted_local,
            "conflicts": 0,
            "lastSyncAt": now,
        }
    except MailCoreError as exc:
        with _lock_ctx(db_lock):
            store.update_calendar_source_sync(source_id, last_error=exc.message)
        raise
