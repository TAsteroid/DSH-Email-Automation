"""Microsoft Graph Calendar API v1.0 client & bidirectional sync (pure Python stdlib).

Reuses ``graph_client.graph_request`` and existing Microsoft 365 / Exchange
Online / Outlook.com OAuth 2.0 Bearer tokens:

* Calendar discovery via ``GET /me/calendars`` (with Graph named-color & hex
  normalization and ``canEdit`` read-only detection);
* Bidirectional event sync:
  - Phase 1 Push: create (``POST``), update (``PATCH``), delete (``DELETE``)
    for locally modified/deleted events on writable calendars;
  - Phase 2 Pull: ``GET /me/calendars/{id}/events`` with ``Prefer:
    outlook.timezone="UTC", outlook.body-content-type="text"``, skipping
    unchanged events by ``changeKey`` and reconciling remote deletions;
* Bidirectional Graph ``recurrence`` <-> RFC 5545 ``RRULE`` conversion;
* Actionable 403 diagnostics when ``Calendars.ReadWrite`` scope is missing.
"""

from __future__ import annotations

import re
import urllib.parse
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional

from . import graph_client, ical
from .graph_client import GraphError, GraphHttpOpener
from .store import Store, normalize_hex_color, utc_now

MAX_PAGES = 20

EVENT_SELECT = (
    "id,iCalUId,changeKey,subject,body,bodyPreview,start,end,originalStartTimeZone,"
    "isAllDay,isCancelled,location,onlineMeeting,onlineMeetingUrl,showAs,recurrence,"
    "type,organizer,attendees,isReminderOn,reminderMinutesBeforeStart"
)

_GRAPH_NAMED_COLORS: dict[str, str] = {
    "lightblue": "#3b82f6",
    "lightgreen": "#10b981",
    "lightorange": "#f59e0b",
    "lightgray": "#64748b",
    "lightyellow": "#eab308",
    "lightteal": "#14b8a6",
    "lightpink": "#ec4899",
    "lightbrown": "#78716c",
    "lightred": "#ef4444",
}

_GRAPH_DAY_TO_ICAL: dict[str, str] = {
    "monday": "MO",
    "tuesday": "TU",
    "wednesday": "WE",
    "thursday": "TH",
    "friday": "FR",
    "saturday": "SA",
    "sunday": "SU",
}
_ICAL_DAY_TO_GRAPH: dict[str, str] = {v: k for k, v in _GRAPH_DAY_TO_ICAL.items()}

_GRAPH_INDEX_TO_NUM: dict[str, str] = {
    "first": "1",
    "second": "2",
    "third": "3",
    "fourth": "4",
    "last": "-1",
}
_NUM_TO_GRAPH_INDEX: dict[str, str] = {v: k for k, v in _GRAPH_INDEX_TO_NUM.items()}

_FRAC_SECONDS_RE = re.compile(r"(\d{2}:\d{2}:\d{2})\.\d+")


def _lock_ctx(db_lock: Any):
    return db_lock if db_lock is not None else nullcontext()


def _wrap_graph_error(exc: GraphError) -> GraphError:
    if exc.status == 403:
        return GraphError(
            "Microsoft 账号当前授权缺少日历权限 (Calendars.ReadWrite)，请在 Entra ID 应用注册中添加 "
            "Calendars.ReadWrite 并在「设置 → 邮箱账户」中点击该账号的「重新授权」后重试 "
            f"({exc.message})",
            status=403,
        )
    return exc


def _resolve_graph_color(item: dict[str, Any]) -> str:
    raw_hex = str(item.get("hexColor") or "").strip()
    if raw_hex:
        try:
            return normalize_hex_color(raw_hex, default="")
        except ValueError:
            pass
    named = str(item.get("color") or "").strip().lower()
    return _GRAPH_NAMED_COLORS.get(named, "")


def discover_calendars(
    access_token: str,
    *,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
) -> list[dict[str, Any]]:
    """Discover Microsoft 365 / Outlook.com calendars via ``GET /me/calendars``."""
    calendars: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    next_url = "me/calendars?$select=id,name,hexColor,color,canEdit,isDefaultCalendar&$top=100"

    try:
        for _ in range(MAX_PAGES):
            payload = graph_client.graph_request(
                "GET",
                next_url,
                access_token,
                http_opener=http_opener,
                token_refresher=token_refresher,
            )
            for item in payload.get("value") or []:
                if not isinstance(item, dict):
                    continue
                cal_id = str(item.get("id") or "").strip()
                if not cal_id or cal_id in seen_ids:
                    continue
                seen_ids.add(cal_id)
                name = str(item.get("name") or "").strip() or cal_id
                calendars.append(
                    {
                        "calendarUrl": cal_id,
                        "calendarHomeUrl": graph_client.GRAPH_BASE_URL,
                        "name": name,
                        "color": _resolve_graph_color(item),
                        "readOnly": not bool(item.get("canEdit", True)),
                        "isDefault": bool(item.get("isDefaultCalendar")),
                        "kind": "graph",
                    }
                )
            next_url = str(payload.get("@odata.nextLink") or "").strip()
            if not next_url:
                break
    except GraphError as exc:
        raise _wrap_graph_error(exc) from None

    calendars.sort(key=lambda c: (0 if c.get("isDefault") else 1, c.get("name", "")))
    return calendars


def _parse_graph_dt(dt_obj: Any) -> str:
    """Parse Microsoft Graph ``{dateTime, timeZone}`` into UTC ISO ``YYYY-MM-DDTHH:MM:SSZ``."""
    if not isinstance(dt_obj, dict):
        return ""
    raw = str(dt_obj.get("dateTime") or "").strip()
    if not raw:
        return ""
    # Strip 7-digit Windows fractional seconds like .0000000
    cleaned = _FRAC_SECONDS_RE.sub(r"\1", raw)
    dt = ical.parse_iso_datetime(cleaned)
    if dt is None:
        return ""
    return ical.format_utc_iso(dt)


def _graph_recurrence_to_rrule(recurrence: Any) -> str:
    if not isinstance(recurrence, dict):
        return ""
    pattern = recurrence.get("pattern")
    if not isinstance(pattern, dict):
        return ""
    ptype = str(pattern.get("type") or "").strip().lower()
    interval = int(pattern.get("interval") or 1)
    parts: list[str] = []

    if ptype == "daily":
        parts.append("FREQ=DAILY")
    elif ptype == "weekly":
        parts.append("FREQ=WEEKLY")
        days = [
            _GRAPH_DAY_TO_ICAL[str(d).strip().lower()]
            for d in (pattern.get("daysOfWeek") or [])
            if str(d).strip().lower() in _GRAPH_DAY_TO_ICAL
        ]
        if days:
            parts.append("BYDAY=" + ",".join(days))
    elif ptype == "absolutemonthly":
        parts.append("FREQ=MONTHLY")
        dom = pattern.get("dayOfMonth")
        if dom:
            parts.append(f"BYMONTHDAY={int(dom)}")
    elif ptype == "relativemonthly":
        parts.append("FREQ=MONTHLY")
        idx_code = _GRAPH_INDEX_TO_NUM.get(str(pattern.get("index") or "first").lower(), "1")
        days = [
            f"{idx_code}{_GRAPH_DAY_TO_ICAL[str(d).strip().lower()]}"
            for d in (pattern.get("daysOfWeek") or [])
            if str(d).strip().lower() in _GRAPH_DAY_TO_ICAL
        ]
        if days:
            parts.append("BYDAY=" + ",".join(days))
    elif ptype in ("absoluteyearly", "relativeyearly"):
        parts.append("FREQ=YEARLY")
        month = pattern.get("month")
        if month:
            parts.append(f"BYMONTH={int(month)}")
        dom = pattern.get("dayOfMonth")
        if ptype == "absoluteyearly" and dom:
            parts.append(f"BYMONTHDAY={int(dom)}")
    else:
        return ""

    if interval > 1:
        parts.append(f"INTERVAL={interval}")

    rng = recurrence.get("range")
    if isinstance(rng, dict):
        rtype = str(rng.get("type") or "").strip().lower()
        if rtype == "numbered" and rng.get("numberOfOccurrences"):
            parts.append(f"COUNT={int(rng['numberOfOccurrences'])}")
        elif rtype == "enddate" and rng.get("endDate"):
            end_s = str(rng["endDate"]).strip().replace("-", "")
            if len(end_s) == 8 and end_s.isdigit():
                parts.append(f"UNTIL={end_s}T235959Z")

    return ";".join(parts)


def _rrule_to_graph_recurrence(rrule: str, start_at: str) -> Optional[dict[str, Any]]:
    clean = str(rrule or "").strip()
    if not clean:
        return None
    if clean.upper().startswith("RRULE:"):
        clean = clean[6:].strip()
    kv: dict[str, str] = {}
    for seg in clean.split(";"):
        if "=" in seg:
            k, v = seg.split("=", 1)
            kv[k.strip().upper()] = v.strip().upper()
    freq = kv.get("FREQ", "")
    if freq not in ("DAILY", "WEEKLY", "MONTHLY", "YEARLY"):
        return None

    start_dt = ical.parse_iso_datetime(start_at) or datetime.now(timezone.utc)
    interval = max(1, int(kv["INTERVAL"])) if kv.get("INTERVAL", "").isdigit() else 1
    pattern: dict[str, Any] = {"interval": interval}

    if freq == "DAILY":
        pattern["type"] = "daily"
    elif freq == "WEEKLY":
        pattern["type"] = "weekly"
        days = [
            _ICAL_DAY_TO_GRAPH[d.strip()[-2:]]
            for d in kv.get("BYDAY", "").split(",")
            if d.strip()[-2:] in _ICAL_DAY_TO_GRAPH
        ]
        if not days:
            weekday_names = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
            days = [weekday_names[start_dt.weekday()]]
        pattern["daysOfWeek"] = days
        pattern["firstDayOfWeek"] = "monday"
    elif freq == "MONTHLY":
        byday = kv.get("BYDAY", "")
        if byday:
            first_tok = byday.split(",")[0].strip()
            day_code = first_tok[-2:]
            ord_part = first_tok[:-2] or "1"
            pattern["type"] = "relativeMonthly"
            pattern["index"] = _NUM_TO_GRAPH_INDEX.get(ord_part, "first")
            pattern["daysOfWeek"] = [_ICAL_DAY_TO_GRAPH.get(day_code, "monday")]
        else:
            pattern["type"] = "absoluteMonthly"
            dom = kv.get("BYMONTHDAY", "")
            pattern["dayOfMonth"] = int(dom) if dom.isdigit() else start_dt.day
    elif freq == "YEARLY":
        pattern["type"] = "absoluteYearly"
        bm = kv.get("BYMONTH", "")
        bd = kv.get("BYMONTHDAY", "")
        pattern["month"] = int(bm) if bm.isdigit() else start_dt.month
        pattern["dayOfMonth"] = int(bd) if bd.isdigit() else start_dt.day

    rng: dict[str, Any] = {"startDate": start_dt.date().isoformat()}
    if kv.get("COUNT", "").isdigit():
        rng["type"] = "numbered"
        rng["numberOfOccurrences"] = max(1, int(kv["COUNT"]))
    elif kv.get("UNTIL"):
        u = kv["UNTIL"]
        if len(u) >= 8 and u[:8].isdigit():
            rng["type"] = "endDate"
            rng["endDate"] = f"{u[0:4]}-{u[4:6]}-{u[6:8]}"
        else:
            rng["type"] = "noEnd"
    else:
        rng["type"] = "noEnd"

    return {"pattern": pattern, "range": rng}


def _graph_event_to_local(item: dict[str, Any]) -> Optional[dict[str, Any]]:
    start_iso = _parse_graph_dt(item.get("start"))
    if not start_iso:
        return None
    all_day = bool(item.get("isAllDay"))
    end_iso = _parse_graph_dt(item.get("end"))
    if not end_iso:
        start_dt = ical.parse_iso_datetime(start_iso)
        if start_dt is not None:
            end_iso = ical.format_utc_iso(
                start_dt + (timedelta(days=1) if all_day else timedelta(hours=1))
            )

    raw_tz = (
        str(item.get("originalStartTimeZone") or "").strip()
        or str((item.get("start") or {}).get("timeZone") or "").strip()
    )
    tz_name = ical.normalize_tz_name(raw_tz)

    body = item.get("body") if isinstance(item.get("body"), dict) else {}
    description = str(body.get("content") or item.get("bodyPreview") or "").strip()
    loc = item.get("location") if isinstance(item.get("location"), dict) else {}
    location = str(loc.get("displayName") or "").strip()

    online = item.get("onlineMeeting") if isinstance(item.get("onlineMeeting"), dict) else {}
    meeting_url = (
        str(online.get("joinUrl") or "").strip()
        or str(item.get("onlineMeetingUrl") or "").strip()
        or ical.extract_meeting_url(location, description)
    )

    show_as = str(item.get("showAs") or "busy").strip().lower()
    if item.get("isCancelled"):
        status = "cancelled"
    elif show_as == "tentative":
        status = "tentative"
    else:
        status = "confirmed"

    if show_as == "free":
        busy_status = "free"
    elif show_as == "tentative":
        busy_status = "tentative"
    else:
        busy_status = "busy"

    org = item.get("organizer") if isinstance(item.get("organizer"), dict) else {}
    org_ea = org.get("emailAddress") if isinstance(org.get("emailAddress"), dict) else {}
    organizer_email = str(org_ea.get("address") or "").strip()
    organizer_name = str(org_ea.get("name") or "").strip()

    resp_map = {
        "accepted": "accepted",
        "organizer": "accepted",
        "tentativelyaccepted": "tentative",
        "declined": "declined",
    }
    attendees: list[dict[str, str]] = []
    for att in item.get("attendees") or []:
        if not isinstance(att, dict):
            continue
        ea = att.get("emailAddress") if isinstance(att.get("emailAddress"), dict) else {}
        email = str(ea.get("address") or "").strip()
        if not email:
            continue
        st_obj = att.get("status") if isinstance(att.get("status"), dict) else {}
        rstat = resp_map.get(str(st_obj.get("response") or "").strip().lower(), "needs-action")
        role = (
            "OPT-PARTICIPANT"
            if str(att.get("type") or "").strip().lower() == "optional"
            else "REQ-PARTICIPANT"
        )
        attendees.append(
            {
                "email": email,
                "name": str(ea.get("name") or "").strip(),
                "status": rstat,
                "role": role,
            }
        )

    reminder_minutes: Optional[int] = None
    if item.get("isReminderOn") and isinstance(item.get("reminderMinutesBeforeStart"), (int, float)):
        reminder_minutes = max(0, int(item["reminderMinutesBeforeStart"]))

    rrule = _graph_recurrence_to_rrule(item.get("recurrence"))

    return {
        "href": str(item.get("id") or "").strip(),
        "etag": str(item.get("changeKey") or "").strip(),
        "uid": str(item.get("iCalUId") or item.get("id") or "").strip(),
        "title": str(item.get("subject") or "").strip(),
        "description": description,
        "location": location,
        "meetingUrl": meeting_url,
        "startAt": start_iso,
        "endAt": end_iso,
        "timezone": tz_name,
        "allDay": all_day,
        "rrule": rrule,
        "exdates": [],
        "recurrenceId": "",
        "status": status,
        "busyStatus": busy_status,
        "organizerEmail": organizer_email,
        "organizerName": organizer_name,
        "attendees": attendees,
        "reminderMinutes": reminder_minutes,
    }


def _local_event_to_graph_payload(ev: dict[str, Any]) -> dict[str, Any]:
    all_day = bool(ev.get("allDay"))
    start_dt = ical.parse_iso_datetime(str(ev.get("startAt") or "")) or datetime.now(timezone.utc)
    end_dt = ical.parse_iso_datetime(str(ev.get("endAt") or ""))
    if end_dt is None or end_dt <= start_dt:
        end_dt = start_dt + (timedelta(days=1) if all_day else timedelta(hours=1))

    if all_day:
        start_d = start_dt.date()
        end_d = end_dt.date()
        if end_d <= start_d:
            end_d = start_d + timedelta(days=1)
        start_val = f"{start_d.isoformat()}T00:00:00"
        end_val = f"{end_d.isoformat()}T00:00:00"
    else:
        start_val = start_dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
        end_val = end_dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")

    busy = str(ev.get("busyStatus") or "busy").strip().lower()
    show_as = "free" if busy == "free" else ("tentative" if busy == "tentative" else "busy")

    payload: dict[str, Any] = {
        "subject": str(ev.get("title") or "").strip(),
        "body": {
            "contentType": "text",
            "content": str(ev.get("description") or ""),
        },
        "start": {"dateTime": start_val, "timeZone": "UTC"},
        "end": {"dateTime": end_val, "timeZone": "UTC"},
        "isAllDay": all_day,
        "showAs": show_as,
    }

    location = str(ev.get("location") or "").strip()
    if location:
        payload["location"] = {"displayName": location}

    attendees_out: list[dict[str, Any]] = []
    for att in ev.get("attendees") or []:
        if not isinstance(att, dict) or not str(att.get("email") or "").strip():
            continue
        attendees_out.append(
            {
                "emailAddress": {
                    "address": str(att["email"]).strip(),
                    "name": str(att.get("name") or "").strip(),
                },
                "type": "optional"
                if str(att.get("role") or "").upper() == "OPT-PARTICIPANT"
                else "required",
            }
        )
    if attendees_out:
        payload["attendees"] = attendees_out

    rem_min = ev.get("reminderMinutes")
    if rem_min is None:
        payload["isReminderOn"] = False
    else:
        payload["isReminderOn"] = True
        payload["reminderMinutesBeforeStart"] = max(0, int(rem_min))

    rec = _rrule_to_graph_recurrence(str(ev.get("rrule") or ""), str(ev.get("startAt") or ""))
    if rec is not None:
        payload["recurrence"] = rec

    return payload


def sync_source(
    store: Store,
    source: dict[str, Any],
    access_token: str,
    *,
    db_lock: Any = None,
    force: bool = False,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
) -> dict[str, Any]:
    """Run one bidirectional Microsoft Graph Calendar sync cycle (Push -> Pull)."""
    source_id = str(source["id"])
    calendar_id = str(source.get("calendarUrl") or "").strip()
    if not calendar_id:
        raise GraphError("Microsoft Graph calendar source has no calendarId configured")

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
                            graph_client.graph_request(
                                "DELETE",
                                f"me/calendars/{enc_cal_id}/events/{enc_ev}",
                                access_token,
                                http_opener=http_opener,
                                token_refresher=token_refresher,
                            )
                        except GraphError as exc:
                            if exc.status != 404:
                                raise
                    with _lock_ctx(db_lock):
                        store.delete_calendar_event(ev["id"], hard_delete=True)
                    deleted_remote += 1
                    continue

                payload = _local_event_to_graph_payload(ev)
                if remote_id:
                    enc_ev = urllib.parse.quote(remote_id, safe="")
                    try:
                        resp = graph_client.graph_request(
                            "PATCH",
                            f"me/calendars/{enc_cal_id}/events/{enc_ev}",
                            access_token,
                            json_body=payload,
                            http_opener=http_opener,
                            token_refresher=token_refresher,
                        )
                    except GraphError as exc:
                        if exc.status == 404:
                            resp = graph_client.graph_request(
                                "POST",
                                f"me/calendars/{enc_cal_id}/events",
                                access_token,
                                json_body=payload,
                                http_opener=http_opener,
                                token_refresher=token_refresher,
                            )
                        else:
                            raise
                else:
                    resp = graph_client.graph_request(
                        "POST",
                        f"me/calendars/{enc_cal_id}/events",
                        access_token,
                        json_body=payload,
                        http_opener=http_opener,
                        token_refresher=token_refresher,
                    )
                new_id = str(resp.get("id") or remote_id).strip()
                new_etag = str(resp.get("changeKey") or "").strip()
                new_uid = str(resp.get("iCalUId") or "").strip()
                with _lock_ctx(db_lock):
                    store.mark_calendar_event_synced(
                        ev["id"], etag=new_etag, href=new_id, uid=new_uid
                    )
                if new_id:
                    just_pushed_hrefs.add(new_id)
                pushed += 1

        # -- Phase 2: Pull remote events & reconcile deletions --------------
        prefer_headers = {
            "Prefer": 'outlook.timezone="UTC", outlook.body-content-type="text"',
        }
        next_url = f"me/calendars/{enc_cal_id}/events?$select={EVENT_SELECT}&$top=100"
        remote_items: list[dict[str, Any]] = []
        completed_full_listing = False

        for _ in range(MAX_PAGES):
            page = graph_client.graph_request(
                "GET",
                next_url,
                access_token,
                extra_headers=prefer_headers,
                http_opener=http_opener,
                token_refresher=token_refresher,
            )
            for item in page.get("value") or []:
                if isinstance(item, dict):
                    remote_items.append(item)
            next_url = str(page.get("@odata.nextLink") or "").strip()
            if not next_url:
                completed_full_listing = True
                break

        seen_hrefs: set[str] = set()
        with _lock_ctx(db_lock):
            for item in remote_items:
                parsed = _graph_event_to_local(item)
                if parsed is None:
                    continue
                if parsed["href"]:
                    seen_hrefs.add(parsed["href"])

                existing = (
                    store.get_calendar_event_by_href(source_id, parsed["href"])
                    if parsed["href"]
                    else None
                )
                if existing is None:
                    existing = store.get_calendar_event_by_uid(
                        parsed["uid"], source_id=source_id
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
                    from_sync=True,
                )
                pulled += 1

            if completed_full_listing:
                local_events = store.list_calendar_events_by_source(
                    source_id, include_deleted=False
                )
                for local_ev in local_events:
                    if (
                        local_ev["syncState"] == "synced"
                        and local_ev.get("href")
                        and local_ev["href"] not in seen_hrefs
                        and local_ev["href"] not in just_pushed_hrefs
                    ):
                        store.delete_calendar_event(local_ev["id"], hard_delete=True)
                        deleted_local += 1

        now = utc_now()
        with _lock_ctx(db_lock):
            store.update_calendar_source_sync(
                source_id,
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
    except GraphError as exc:
        wrapped = _wrap_graph_error(exc)
        with _lock_ctx(db_lock):
            store.update_calendar_source_sync(source_id, last_error=wrapped.message)
        raise wrapped from None
