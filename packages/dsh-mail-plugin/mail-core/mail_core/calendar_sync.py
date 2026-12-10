"""Two-way CalDAV synchronization coordinator.

Separates network I/O from short SQLite lock scopes (matching ``sync.py``) so
CalDAV synchronization never blocks local mail or calendar reads.
"""

from __future__ import annotations

from contextlib import nullcontext
import urllib.parse
from typing import Any, Optional

from . import caldav_client, ical
from .caldav_client import (
    CalDavClient,
    CalDavConflictError,
    CalDavError,
    CalDavNotFoundError,
)
from .protocol import CALDAV_ERROR, CALENDAR_CONFLICT, MailCoreError
from .store import Store, utc_now


def _lock_ctx(db_lock: Any):
    return db_lock if db_lock is not None else nullcontext()


def _event_resource_url(calendar_url: str, event: dict) -> str:
    href = str(event.get("href") or "").strip()
    if href:
        return urllib.parse.urljoin(calendar_url, href)
    safe_uid = urllib.parse.quote(str(event.get("uid") or event.get("id") or "event"), safe="-_.@")
    base = calendar_url.rstrip("/") + "/"
    return urllib.parse.urljoin(base, f"{safe_uid}.ics")


def sync_source(
    store: Store,
    source: dict,
    password: str,
    *,
    db_lock: Any = None,
    force: bool = False,
) -> dict[str, Any]:
    """Run one bidirectional CalDAV sync cycle (Push -> Pull) for ``source``."""
    source_id = str(source["id"])
    if source.get("kind") != "caldav":
        return {
            "sourceId": source_id,
            "skipped": True,
            "pushed": 0,
            "pulled": 0,
            "deleted": 0,
            "conflicts": 0,
        }

    calendar_url = str(source.get("calendarUrl") or "").strip()
    if not calendar_url:
        raise MailCoreError(CALDAV_ERROR, "calendar source has no calendarUrl configured")

    client = CalDavClient(
        username=str(source.get("username") or ""),
        password=password,
    )
    read_only = bool(source.get("readOnly"))

    pushed = 0
    pulled = 0
    deleted_remote = 0
    deleted_local = 0
    conflicts = 0

    try:
        # -- Phase 1: Push local mutations (dirty / deleted) ---------------
        if not read_only:
            with _lock_ctx(db_lock):
                pending = store.list_pending_sync_events(source_id)

            for ev in pending:
                target_url = _event_resource_url(calendar_url, ev)
                if ev["syncState"] == "deleted":
                    try:
                        if ev.get("href"):
                            client.delete_event(target_url, etag=ev.get("etag") or None)
                        with _lock_ctx(db_lock):
                            store.delete_calendar_event(ev["id"], hard_delete=True)
                        deleted_remote += 1
                    except CalDavConflictError:
                        # Remote changed before delete: fetch remote and surface conflict
                        try:
                            remote_ical, remote_etag = client.get_event(target_url)
                        except CalDavError:
                            remote_ical, remote_etag = "", ""
                        with _lock_ctx(db_lock):
                            store.mark_calendar_event_conflict(
                                ev["id"], remote_ical=remote_ical, remote_etag=remote_etag
                            )
                        conflicts += 1
                    continue

                # Push dirty create / update
                ics_text = ical.serialize_event(ev)
                is_new = not bool(ev.get("href"))
                try:
                    new_etag = client.put_event(
                        target_url,
                        ics_text,
                        etag=ev.get("etag") or None,
                        create_only=is_new,
                    )
                    with _lock_ctx(db_lock):
                        store.mark_calendar_event_synced(
                            ev["id"],
                            etag=new_etag,
                            href=target_url,
                            raw_ical=ics_text,
                        )
                    pushed += 1
                except CalDavConflictError:
                    try:
                        remote_ical, remote_etag = client.get_event(target_url)
                    except CalDavError:
                        remote_ical, remote_etag = "", ""
                    with _lock_ctx(db_lock):
                        store.mark_calendar_event_conflict(
                            ev["id"], remote_ical=remote_ical, remote_etag=remote_etag
                        )
                    conflicts += 1

        # -- Phase 2: Pull remote changes ----------------------------------
        remote_ctag = ""
        try:
            remote_ctag = client.get_ctag(calendar_url)
        except CalDavError:
            remote_ctag = ""

        skip_pull = (
            not force
            and bool(remote_ctag)
            and remote_ctag == str(source.get("ctag") or "")
            and pushed == 0
            and deleted_remote == 0
        )

        if not skip_pull:
            remote_etags = client.list_etags(calendar_url)
            with _lock_ctx(db_lock):
                local_events = store.list_calendar_events_by_source(
                    source_id, include_deleted=False
                )

            local_by_href: dict[str, dict] = {}
            for item in local_events:
                if item.get("href"):
                    abs_local = urllib.parse.urljoin(calendar_url, item["href"])
                    local_by_href[abs_local] = item

            to_fetch: list[str] = []
            for href, r_etag in remote_etags.items():
                existing = local_by_href.get(href)
                if existing is None:
                    to_fetch.append(href)
                elif not r_etag or existing.get("etag") != r_etag:
                    to_fetch.append(href)

            fetched = client.multiget(calendar_url, to_fetch) if to_fetch else []
            with _lock_ctx(db_lock):
                for resource in fetched:
                    r_href = resource["href"]
                    r_etag = resource["etag"]
                    r_ical = resource["ical"]
                    parsed = ical.parse_ics(r_ical)
                    for parsed_ev in parsed.get("events", []):
                        existing = store.get_calendar_event_by_uid(
                            parsed_ev["uid"],
                            source_id=source_id,
                            recurrence_id=parsed_ev.get("recurrenceId") or "",
                        )
                        if existing is not None and existing["syncState"] in ("dirty", "conflict"):
                            store.mark_calendar_event_conflict(
                                existing["id"], remote_ical=r_ical, remote_etag=r_etag
                            )
                            conflicts += 1
                            continue
                        store.save_calendar_event(
                            event_id=existing["id"] if existing else None,
                            source_id=source_id,
                            account_id=str(source.get("accountId") or ""),
                            uid=parsed_ev["uid"],
                            etag=r_etag,
                            href=r_href,
                            title=parsed_ev["title"],
                            description=parsed_ev["description"],
                            location=parsed_ev["location"],
                            meeting_url=parsed_ev["meetingUrl"],
                            start_at=parsed_ev["startAt"],
                            end_at=parsed_ev["endAt"],
                            timezone_name=parsed_ev["timezone"],
                            all_day=parsed_ev["allDay"],
                            rrule=parsed_ev["rrule"],
                            exdates=parsed_ev["exdates"],
                            recurrence_id=parsed_ev["recurrenceId"],
                            status=parsed_ev["status"],
                            busy_status=parsed_ev["busyStatus"],
                            organizer_email=parsed_ev["organizerEmail"],
                            organizer_name=parsed_ev["organizerName"],
                            attendees=parsed_ev["attendees"],
                            reminder_minutes=parsed_ev["reminderMinutes"],
                            ical_sequence=parsed_ev["sequence"],
                            raw_ical=r_ical,
                            from_sync=True,
                        )
                        pulled += 1

                # Remove locally synced items that vanished on the remote server
                for abs_local_href, local_item in local_by_href.items():
                    if local_item["syncState"] == "synced" and abs_local_href not in remote_etags:
                        store.delete_calendar_event(local_item["id"], hard_delete=True)
                        deleted_local += 1

        now = utc_now()
        with _lock_ctx(db_lock):
            store.update_calendar_source_sync(
                source_id,
                ctag=remote_ctag if remote_ctag else None,
                last_sync_at=now,
                last_error="",
            )

        return {
            "sourceId": source_id,
            "skipped": skip_pull,
            "pushed": pushed,
            "pulled": pulled,
            "deleted": deleted_remote + deleted_local,
            "conflicts": conflicts,
            "lastSyncAt": now,
        }
    except CalDavError as exc:
        err_msg = caldav_client.describe_error(exc, secrets=(password,))
        with _lock_ctx(db_lock):
            store.update_calendar_source_sync(source_id, last_error=err_msg)
        raise MailCoreError(CALDAV_ERROR, err_msg) from None


def resolve_conflict(
    store: Store,
    source: dict,
    password: str,
    event: dict,
    strategy: str,
    *,
    db_lock: Any = None,
) -> dict[str, Any]:
    """Resolve a CalDAV 412 conflict with ``keep_remote`` or ``keep_local``."""
    clean = str(strategy or "").strip().lower()
    if clean not in ("keep_remote", "keep_local"):
        raise MailCoreError(CALENDAR_CONFLICT, f"unsupported strategy: {strategy!r}")

    if clean == "keep_remote":
        remote_ical = str(event.get("conflictRemoteIcal") or "").strip()
        if not remote_ical:
            # Fetch fresh remote copy if snapshot is empty
            calendar_url = str(source.get("calendarUrl") or "").strip()
            target_url = _event_resource_url(calendar_url, event)
            client = CalDavClient(str(source.get("username") or ""), password)
            try:
                remote_ical, remote_etag = client.get_event(target_url)
            except CalDavNotFoundError:
                with _lock_ctx(db_lock):
                    store.delete_calendar_event(event["id"], hard_delete=True)
                return {"resolved": True, "strategy": "keep_remote", "deleted": True}
            except CalDavError as exc:
                raise MailCoreError(
                    CALDAV_ERROR, caldav_client.describe_error(exc, secrets=(password,))
                ) from None
        else:
            remote_etag = str(event.get("etag") or "")

        parsed = ical.parse_ics(remote_ical)
        parsed_events = parsed.get("events") or []
        if not parsed_events:
            raise MailCoreError(CALENDAR_CONFLICT, "remote conflict payload contains no VEVENT")
        pe = parsed_events[0]
        with _lock_ctx(db_lock):
            updated = store.save_calendar_event(
                event_id=event["id"],
                source_id=event["sourceId"],
                account_id=event["accountId"],
                uid=pe["uid"],
                etag=remote_etag,
                href=event["href"],
                title=pe["title"],
                description=pe["description"],
                location=pe["location"],
                meeting_url=pe["meetingUrl"],
                start_at=pe["startAt"],
                end_at=pe["endAt"],
                timezone_name=pe["timezone"],
                all_day=pe["allDay"],
                rrule=pe["rrule"],
                exdates=pe["exdates"],
                recurrence_id=pe["recurrenceId"],
                status=pe["status"],
                busy_status=pe["busyStatus"],
                organizer_email=pe["organizerEmail"],
                organizer_name=pe["organizerName"],
                attendees=pe["attendees"],
                reminder_minutes=pe["reminderMinutes"],
                ical_sequence=pe["sequence"],
                raw_ical=remote_ical,
                from_sync=True,
            )
        return {"resolved": True, "strategy": "keep_remote", "event": updated}

    # keep_local: push local state using latest remote ETag
    calendar_url = str(source.get("calendarUrl") or "").strip()
    target_url = _event_resource_url(calendar_url, event)
    client = CalDavClient(str(source.get("username") or ""), password)
    ics_text = ical.serialize_event(event)
    try:
        latest_etag = str(event.get("etag") or "")
        if not latest_etag:
            try:
                _, latest_etag = client.get_event(target_url)
            except CalDavNotFoundError:
                latest_etag = ""
        new_etag = client.put_event(
            target_url,
            ics_text,
            etag=latest_etag or None,
            create_only=False,
        )
    except CalDavError as exc:
        raise MailCoreError(
            CALDAV_ERROR, caldav_client.describe_error(exc, secrets=(password,))
        ) from None

    with _lock_ctx(db_lock):
        synced = store.mark_calendar_event_synced(
            event["id"], etag=new_etag, href=target_url, raw_ical=ics_text
        )
    return {"resolved": True, "strategy": "keep_local", "event": synced}
