"""Mailbox synchronisation: IMAP/POP3 -> ``messages`` table.

This module owns the cursor rules from ``docs/IPC_PROTOCOL.md``:

* IMAP uses ``UIDVALIDITY`` + ``last_uid`` from ``sync_state``.  A changed
  UIDVALIDITY deletes the folder's cached rows (they no longer address the
  same messages) and restarts from UID 1.
* POP3 has no cursor: the most recent ``limit`` messages are re-read on every
  run and de-duplicated through the stable ``UIDL``-derived uid.
* ``INSERT OR IGNORE`` + the UNIQUE constraint make a repeated sync a no-op;
  ``stored`` counts only rows the database actually accepted.
* Messages already stored are never rolled back on a network error: the
  cursor and error status are persisted, and the next run resumes from there.
"""

from __future__ import annotations

from contextlib import nullcontext
import hashlib
import imaplib
import poplib
import re
import ssl
import sys
from datetime import datetime, timezone
from typing import Any, Iterable, Optional

from . import imap_client, mime_parse, pop3_client
from .protocol import MailCoreError, bad_request
from .store import Store

DEFAULT_FOLDER = "INBOX"
DEFAULT_LIMIT = 50
MAX_LIMIT = 200

# How many UIDs one FLAGS refresh command may carry (keeps the command line
# short on servers with thousands of messages).
SEEN_REFRESH_CHUNK = 200

# How many full messages one pipelined IMAP UID FETCH command requests at once.
# Keeps round-trips low while capping single-response memory.
FETCH_BATCH_SIZE = 10

_RFC822_SIZE = re.compile(rb"RFC822\.SIZE\s+(\d+)", re.IGNORECASE)
_UIDVALIDITY_IN_STATUS = re.compile(r"UIDVALIDITY\s+(\d+)", re.IGNORECASE)
_UID_IN_RESPONSE = re.compile(rb"UID\s+(\d+)", re.IGNORECASE)
_FLAGS = re.compile(rb"FLAGS\s*\(([^)]*)\)", re.IGNORECASE)

# imaplib errors that mean "the server or the network failed" (as opposed to a
# bug in this module).
_IMAP_FAILURES = (imaplib.IMAP4.error, OSError, ssl.SSLError, ValueError)
_POP3_FAILURES = (poplib.error_proto, OSError, ssl.SSLError, ValueError)


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _log(message: str) -> None:
    """Diagnostics go to stderr only; stdout is the protocol channel."""
    print(f"[mail-core] {message}", file=sys.stderr, flush=True)


def _redact(text: Any, secret: str) -> str:
    value = str(text)
    if secret:
        value = value.replace(secret, "***")
    return value


def _text(data: Any) -> str:
    """Flatten an imaplib payload into a readable one-line error detail."""
    if isinstance(data, (bytes, bytearray)):
        return bytes(data).decode("utf-8", "replace")
    if isinstance(data, (list, tuple)):
        return " ".join(_text(item) for item in data if item is not None)
    return "" if data is None else str(data)


def _lock_ctx(db_lock: Any):
    return db_lock if db_lock is not None else nullcontext()


def _record_error(
    store: Store,
    account_id: str,
    folder: str,
    *,
    uidvalidity: int,
    last_uid: int,
    error: str,
    db_lock: Any = None,
) -> None:
    """Persist the failure without masking the original exception."""
    try:
        with _lock_ctx(db_lock):
            store.set_sync_state(
                account_id,
                folder,
                uidvalidity=int(uidvalidity),
                last_uid=int(last_uid),
                last_sync_at=_now(),
                status="error",
                error=str(error)[:500],
            )
    except Exception:  # pragma: no cover - only a broken database gets here
        pass


def _result(
    account_id: str,
    folder: str,
    uidvalidity: int,
    fetched: int,
    stored: int,
    skipped: int,
    last_uid: int,
    started_at: str,
) -> dict:
    return {
        "accountId": account_id,
        "folder": folder,
        "uidValidity": int(uidvalidity),
        "fetched": fetched,
        "stored": stored,
        "skipped": skipped,
        "lastUid": int(last_uid),
        "startedAt": started_at,
        "finishedAt": _now(),
    }


def _fallback_message_id(
    account_id: str, folder: str, uidvalidity: int, uid: int
) -> str:
    """Stable Message-ID for mail that arrives without one.

    Derived from the row identity (account + folder + UIDVALIDITY + UID), so
    it survives a ``sync.reset`` and repeated syncs of the same message.
    """
    seed = f"{account_id}\0{folder}\0{int(uidvalidity)}\0{int(uid)}"
    return f"<{hashlib.sha1(seed.encode('utf-8')).hexdigest()}@mail-core>"


def _parse(
    account_id: str,
    folder: str,
    uidvalidity: int,
    uid: int,
    raw: bytes,
    size: int,
) -> dict:
    return mime_parse.parse_message(
        raw,
        size,
        fallback_message_id=_fallback_message_id(
            account_id, folder, uidvalidity, uid
        ),
    )


_JUNK_FOLDER_RE = re.compile(r"junk|spam|垃圾", re.IGNORECASE)


def resolve_junk_folder(store: Store, account_id: str) -> str:
    """Return the account's cached Junk/Spam folder name, or ``'Junk'``."""
    folders = store.list_folders(account_id)
    for folder in folders:
        flags = [str(flag).lower() for flag in folder.get("flags", [])]
        if any(flag == "\\junk" or flag.endswith("junk") for flag in flags):
            name = str(folder.get("name") or "").strip()
            if name:
                return name
    for folder in folders:
        name = str(folder.get("name") or "").strip()
        if name and _JUNK_FOLDER_RE.search(name):
            return name
    return "Junk"


def process_message_invites(
    store: Store,
    account_id: str,
    message_id: str,
    invites: Iterable[dict],
) -> list[dict]:
    """Persist parsed iMIP invitations and reconcile REPLY/CANCEL against local events."""
    saved_list: list[dict] = []
    for inv in invites or ():
        uid = str(inv.get("uid") or "").strip()
        if not uid:
            continue
        method = str(inv.get("method") or "REQUEST").strip().upper()
        sequence = int(inv.get("sequence") or 0)
        existing_event = store.get_calendar_event_by_uid(uid)
        linked_event_id = existing_event["id"] if existing_event else ""

        saved = store.save_message_invite(
            message_id=message_id,
            account_id=account_id,
            uid=uid,
            sequence=sequence,
            method=method,
            title=str(inv.get("title") or ""),
            description=str(inv.get("description") or ""),
            location=str(inv.get("location") or ""),
            meeting_url=str(inv.get("meetingUrl") or ""),
            start_at=str(inv.get("startAt") or ""),
            end_at=str(inv.get("endAt") or ""),
            timezone_name=str(inv.get("timezone") or "Asia/Shanghai"),
            all_day=bool(inv.get("allDay")),
            rrule=str(inv.get("rrule") or ""),
            organizer_email=str(inv.get("organizerEmail") or ""),
            organizer_name=str(inv.get("organizerName") or ""),
            attendees=inv.get("attendees") or [],
            raw_ical=str(inv.get("rawIcal") or ""),
            linked_event_id=linked_event_id,
        )
        saved_list.append(saved)

        if existing_event is not None:
            if method == "REPLY":
                for attendee in inv.get("attendees") or []:
                    if not isinstance(attendee, dict):
                        continue
                    email_addr = str(attendee.get("email") or "").strip()
                    partstat = str(attendee.get("status") or "").strip().lower()
                    if email_addr and partstat in ("accepted", "tentative", "declined"):
                        store.update_event_attendee_status(
                            existing_event["id"], email_addr, partstat
                        )
            elif method == "CANCEL":
                store.mark_event_cancelled_from_invite(
                    existing_event["id"], sequence=sequence
                )
    return saved_list


def _insert(
    store: Store,
    account_id: str,
    folder: str,
    uidvalidity: int,
    uid: int,
    parsed: dict,
    *,
    todo_state: str = "",
    seen: bool = False,
) -> bool:
    target_folder = folder
    effective_todo = todo_state
    if folder.upper() == DEFAULT_FOLDER and store.is_sender_blocked(
        parsed.get("fromAddr", "")
    ):
        target_folder = resolve_junk_folder(store, account_id)
        effective_todo = ""
    inserted = store.insert_message(
        account_id=account_id,
        folder=target_folder,
        uidvalidity=uidvalidity,
        uid=uid,
        message_id=parsed["messageId"],
        in_reply_to=parsed["inReplyTo"],
        references=parsed["references"],
        subject=parsed["subject"],
        from_addr=parsed["fromAddr"],
        to_addr=parsed["toAddr"],
        cc_addr=parsed["ccAddr"],
        date=parsed["date"],
        snippet=parsed["snippet"],
        body_text=parsed["text"],
        body_html=parsed["html"],
        size=parsed["size"],
        seen=seen,
        attachments=parsed.get("attachments", []),
        todo_state=effective_todo,
    )
    invites = parsed.get("invites") or []
    if inserted and invites:
        msg_row_id = store.get_message_row_id_by_locator(
            account_id, target_folder, uidvalidity, uid
        )
        if msg_row_id:
            process_message_invites(store, account_id, msg_row_id, invites)
    return inserted


def run_sync(
    store: Store,
    account: dict,
    password: str,
    folder: str = DEFAULT_FOLDER,
    limit: int = DEFAULT_LIMIT,
    *,
    db_lock: Any = None,
    graph_http_opener: Any = None,
    token_refresher: Any = None,
) -> dict:
    """Sync one folder (or one POP3 mailbox) and return the protocol result."""
    receive_protocol = account.get("protocol") or "imap"
    if receive_protocol == "pop3":
        return _sync_pop3(store, account, password, folder, limit, db_lock=db_lock)
    if receive_protocol == "graph":
        from . import graph_client

        return graph_client.sync_folder(
            store,
            account,
            password,
            folder,
            limit,
            db_lock=db_lock,
            http_opener=graph_http_opener,
            token_refresher=token_refresher,
        )
    return _sync_imap(store, account, password, folder, limit, db_lock=db_lock)


def run_account_sync(
    store: Store,
    account: dict,
    password: str,
    folders: Iterable[str],
    limit: int = DEFAULT_LIMIT,
    *,
    db_lock: Any = None,
    graph_http_opener: Any = None,
    token_refresher: Any = None,
) -> dict:
    """Sync multiple folders of one account on a single warm IMAP connection.

    POP3 has no server-side folders, so it runs a single POP3 sync.  Per-folder
    errors are isolated so one unavailable folder never blocks the remaining
    folders of the same account.
    """
    account_id = str(account["id"])
    target_folders = list(dict.fromkeys(str(f).strip() for f in folders if str(f).strip()))
    if not target_folders:
        target_folders = [DEFAULT_FOLDER]

    receive_protocol = account.get("protocol") or "imap"
    if receive_protocol == "pop3":
        folder = target_folders[0]
        try:
            res = _sync_pop3(store, account, password, folder, limit, db_lock=db_lock)
            return {"accountId": account_id, "results": [res]}
        except MailCoreError as exc:
            return {
                "accountId": account_id,
                "results": [{"accountId": account_id, "folder": folder, "error": exc.message}],
            }
    if receive_protocol == "graph":
        from . import graph_client

        return graph_client.sync_account(
            store,
            account,
            password,
            target_folders,
            limit,
            db_lock=db_lock,
            http_opener=graph_http_opener,
            token_refresher=token_refresher,
        )

    return _sync_imap_account(
        store, account, password, target_folders, limit, db_lock=db_lock
    )


# -- IMAP ------------------------------------------------------------------


def _read_uidvalidity(connection, mailbox: str) -> Optional[int]:
    """Read UIDVALIDITY from the SELECT/EXAMINE response.

    ``mailbox`` is the wire token (see :func:`imap_client.encode_mailbox`).
    Falls back to ``STATUS`` for servers that do not include it untagged.
    Returns ``None`` when the server refuses to report one.
    """
    try:
        _type, data = connection.response("UIDVALIDITY")
    except Exception:
        data = None
    if data:
        for item in data:
            if item is None:
                continue
            try:
                return int(_text(item).strip())
            except (TypeError, ValueError):
                continue
    try:
        status, data = connection.status(mailbox, "(UIDVALIDITY)")
        if status == "OK":
            match = _UIDVALIDITY_IN_STATUS.search(_text(data))
            if match:
                return int(match.group(1))
    except Exception:
        pass
    return None


def _parse_search(data: Any) -> list[int]:
    uids: set[int] = set()
    for item in data or []:
        text = _text(item)
        for token in text.split():
            if token.isdigit():
                uids.add(int(token))
    return sorted(uids)


def _parse_seen_flags(head: Any) -> bool:
    """``True`` when the FETCH response carries the ``\\Seen`` flag.

    Missing/odd ``FLAGS`` data is not an error: the message is simply treated
    as unread, which matches what an empty or absent flag list means.
    """
    if not isinstance(head, (bytes, bytearray)):
        return False
    match = _FLAGS.search(bytes(head))
    if match is None:
        return False
    return any(
        flag.strip().upper() == b"\\SEEN" for flag in match.group(1).split()
    )


def _parse_flags_entries(data: Any) -> dict[int, bool]:
    """Map ``uid -> seen`` from a ``UID FETCH ... (UID FLAGS)`` response.

    The leading number of an untagged FETCH line is the message *sequence*
    number, not the UID (``* 117 FETCH (UID 456 FLAGS (\\Seen))``), so only
    the explicit ``UID`` field is usable as a key.  Lines without it are
    skipped rather than being mis-keyed.
    """
    entries: dict[int, bool] = {}
    for item in data or []:
        if isinstance(item, tuple):
            head = item[0] if item else b""
        else:
            head = item
        if not isinstance(head, (bytes, bytearray)):
            continue
        raw = bytes(head)
        match = _UID_IN_RESPONSE.search(raw)
        if match is None:
            continue
        entries[int(match.group(1))] = _parse_seen_flags(raw)
    return entries


def _refresh_seen_flags(
    store: Store,
    connection,
    account_id: str,
    folder: str,
    uidvalidity: int,
    *,
    db_lock: Any = None,
) -> int:
    """Refresh ``seen`` for the UIDs already stored in one folder.

    New mail already carries FLAGS in its body FETCH, but mail indexed by an
    earlier run (or read in another client) would otherwise stay unread
    forever.  Only locally-known UIDs of *this* account/folder are refreshed,
    in chunks of :data:`SEEN_REFRESH_CHUNK`, and each chunk is written in a
    single SQLite transaction under ``db_lock`` (network I/O runs unlocked).
    """
    try:
        with _lock_ctx(db_lock):
            uids = sorted(store.list_message_uids(account_id, folder, uidvalidity))
    except Exception as exc:
        _log(f"FLAGS refresh skipped: {type(exc).__name__}")
        return 0

    updated = 0
    for start in range(0, len(uids), SEEN_REFRESH_CHUNK):
        chunk = uids[start : start + SEEN_REFRESH_CHUNK]
        try:
            status, data = connection.uid(
                "FETCH", ",".join(str(uid) for uid in chunk), "(UID FLAGS)"
            )
        except _IMAP_FAILURES as exc:
            _log(f"FLAGS refresh skipped: {type(exc).__name__}")
            return updated
        if status != "OK":
            _log(f"FLAGS refresh skipped: FETCH returned {status}")
            return updated
        chunk_set = set(chunk)
        flag_map = {
            uid: seen
            for uid, seen in _parse_flags_entries(data).items()
            if uid in chunk_set
        }
        if chunk and not flag_map:
            # Never stay silent again: zero matches for a non-empty request
            # means the response format changed (or the UIDs are gone).
            _log(
                f"FLAGS refresh matched 0/{len(chunk)} UIDs in {folder}; "
                "check the FETCH UID response format"
            )
            continue
        try:
            with _lock_ctx(db_lock):
                updated += store.batch_set_message_seen_flags(
                    account_id, folder, flag_map
                )
        except Exception as exc:
            _log(f"FLAGS refresh write skipped: {type(exc).__name__}")
            return updated
    return updated


def _fetch_one(connection, uid: int) -> tuple[bytes, int, bool]:
    """Fetch one full message; returns ``(raw_bytes, rfc822_size, seen)``."""
    status, data = connection.uid(
        "FETCH", str(uid), "(UID FLAGS RFC822.SIZE BODY.PEEK[])"
    )
    if status != "OK":
        raise imap_client.ImapError(
            f"FETCH {uid} failed: {_text(data)}"
        )

    raw: Optional[bytes] = None
    size: Optional[int] = None
    seen = False
    for item in data or []:
        if not isinstance(item, tuple):
            continue
        head = item[0] if item else b""
        head_bytes = bytes(head) if isinstance(head, (bytes, bytearray)) else b""
        match = _RFC822_SIZE.search(head_bytes)
        if match:
            size = int(match.group(1))
        if _parse_seen_flags(head_bytes):
            seen = True
        # A literal response is ``(head, literal_bytes)``.
        for part in item[1:]:
            if isinstance(part, (bytes, bytearray)):
                raw = bytes(part)
                break
        if raw is not None:
            break

    if raw is None:
        raise imap_client.ImapError(f"FETCH {uid} returned no message body")
    return raw, size if size is not None else len(raw), seen


def _fetch_batch(
    connection, uids: list[int]
) -> dict[int, tuple[bytes, int, bool]]:
    """Fetch a small batch of messages in one IMAP UID FETCH round-trip.

    Parses every ``(head, literal_bytes)`` response keyed by its explicit
    ``UID`` token.  Any UID missing from the batch response (or if a server
    rejects multi-UID body FETCH) transparently falls back to ``_fetch_one``.
    """
    if not uids:
        return {}
    if len(uids) == 1:
        uid = uids[0]
        return {uid: _fetch_one(connection, uid)}

    results: dict[int, tuple[bytes, int, bool]] = {}
    uid_set = set(uids)
    try:
        status, data = connection.uid(
            "FETCH",
            ",".join(str(uid) for uid in uids),
            "(UID FLAGS RFC822.SIZE BODY.PEEK[])",
        )
    except _IMAP_FAILURES:
        status, data = "ERR", None

    if status == "OK":
        for item in data or []:
            if not isinstance(item, tuple) or not item:
                continue
            head = item[0]
            if not isinstance(head, (bytes, bytearray)):
                continue
            head_bytes = bytes(head)
            uid_match = _UID_IN_RESPONSE.search(head_bytes)
            if uid_match is None:
                continue
            uid = int(uid_match.group(1))
            if uid not in uid_set:
                continue
            raw: Optional[bytes] = None
            for part in item[1:]:
                if isinstance(part, (bytes, bytearray)):
                    raw = bytes(part)
                    break
            if raw is None:
                continue
            size_match = _RFC822_SIZE.search(head_bytes)
            size = int(size_match.group(1)) if size_match else len(raw)
            seen = _parse_seen_flags(head_bytes)
            results[uid] = (raw, size, seen)

    for uid in uids:
        if uid not in results:
            results[uid] = _fetch_one(connection, uid)
    return results


def _todo_registration(store: Store, account_id: str, folder: str) -> tuple[bool, str]:
    """Decide whether this normal sync registers follow-ups, and with what state.

    Only the INBOX is auto-registered: the account's first normal INBOX sync
    is a *baseline* (its mail is not "new", so ``todo_state`` stays empty) and
    flips ``todo_baseline_done``; every later INBOX sync inserts new mail as
    ``pending``.  Backfills never call this, so historical imports stay empty.
    """
    if folder.strip().upper() != "INBOX":
        return False, ""
    if not store.get_todo_baseline_done(account_id):
        return True, ""
    return True, "pending"


def _open_imap_session(account: dict, password: str):
    connection = imap_client.connect(
        account["imapHost"],
        int(account["imapPort"]),
        account["imapSecurity"],
    )
    try:
        imap_client.login_connection(
            connection,
            account["username"],
            password,
            auth_type=str(account.get("authType") or "password"),
        )
    except _IMAP_FAILURES as exc:
        try:
            connection.logout()
        except Exception:
            pass
        raise imap_client.ImapError(
            f"login failed: {_redact(exc, password)}"
        ) from None
    return connection


def _sync_imap_folder(
    store: Store,
    connection,
    account: dict,
    password: str,
    folder: str,
    limit: int,
    *,
    db_lock: Any = None,
) -> dict:
    account_id = str(account["id"])
    started_at = _now()
    with _lock_ctx(db_lock):
        register_todos, todo_state = _todo_registration(store, account_id, folder)
        state = store.get_sync_state(account_id, folder) or {}
    previous_uidvalidity = state.get("uidvalidity")
    last_uid = int(state.get("lastUid") or 0)
    uidvalidity = int(previous_uidvalidity or 0)
    fetched = stored = skipped = 0
    # ``folder`` is the decoded name used by the database and the UI; the
    # server only accepts its modified UTF-7 (optionally quoted) form.
    wire_folder = imap_client.encode_mailbox(folder)

    try:
        try:
            status, data = connection.select(wire_folder)
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"SELECT {folder} failed: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(f"SELECT {folder} failed: {_text(data)}")

        server_uidvalidity = _read_uidvalidity(connection, wire_folder)
        uidvalidity_reset = (
            server_uidvalidity is not None
            and previous_uidvalidity is not None
            and int(previous_uidvalidity) != int(server_uidvalidity)
        )
        search_start = 1 if uidvalidity_reset else last_uid + 1

        try:
            status, data = connection.uid("SEARCH", None, f"UID {search_start}:*")
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"UID SEARCH failed: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(f"UID SEARCH failed: {_text(data)}")

        if uidvalidity_reset:
            # Old UIDs no longer mean the same messages: rebuild this folder.
            with _lock_ctx(db_lock):
                store.delete_messages(account_id, folder)
            last_uid = 0
        if server_uidvalidity is not None:
            uidvalidity = int(server_uidvalidity)

        # ``UID n:*`` returns the last message even when its UID is below n;
        # filtering by ``> last_uid`` keeps a repeated sync truly empty.
        pending = [uid for uid in _parse_search(data) if uid > last_uid]
        # 新邮件优先：待拉数量超过一次限额时，取最新的一批。
        # 否则首次同步会从最旧的邮件开始往里灌，界面上永远先看到很久以前的信。
        uids = pending[-limit:] if len(pending) > limit else pending

        for start in range(0, len(uids), FETCH_BATCH_SIZE):
            batch = uids[start : start + FETCH_BATCH_SIZE]
            fetched_map = _fetch_batch(connection, batch)
            parsed_batch = []
            for uid in batch:
                raw, size, seen = fetched_map[uid]
                parsed_batch.append(
                    (uid, seen, _parse(account_id, folder, uidvalidity, uid, raw, size))
                )
            with _lock_ctx(db_lock):
                for uid, seen, parsed in parsed_batch:
                    inserted = _insert(
                        store,
                        account_id,
                        folder,
                        uidvalidity,
                        uid,
                        parsed,
                        todo_state=todo_state,
                        seen=seen,
                    )
                    fetched += 1
                    if inserted:
                        stored += 1
                    else:
                        skipped += 1
                    last_uid = uid

        # Refresh the read state of mail that was already indexed: a message
        # read in another client must show up as read here too.  This never
        # fails the sync (errors are logged inside).
        _refresh_seen_flags(
            store, connection, account_id, folder, uidvalidity, db_lock=db_lock
        )
    except MailCoreError as exc:
        _record_error(
            store,
            account_id,
            folder,
            uidvalidity=uidvalidity,
            last_uid=last_uid,
            error=exc.message,
            db_lock=db_lock,
        )
        raise
    except _IMAP_FAILURES as exc:
        message = _redact(exc, password)
        _record_error(
            store,
            account_id,
            folder,
            uidvalidity=uidvalidity,
            last_uid=last_uid,
            error=message,
            db_lock=db_lock,
        )
        raise imap_client.ImapError(f"sync {folder} failed: {message}") from None

    with _lock_ctx(db_lock):
        store.set_sync_state(
            account_id,
            folder,
            uidvalidity=uidvalidity,
            last_uid=last_uid,
            last_sync_at=_now(),
            status="idle",
            error="",
        )
        if register_todos:
            # First successful normal INBOX sync becomes the baseline; later ones
            # register new arrivals as pending (see ``_todo_registration``).
            store.set_todo_baseline_done(account_id)
    return _result(
        account_id,
        folder,
        uidvalidity,
        fetched,
        stored,
        skipped,
        last_uid,
        started_at,
    )


def _sync_imap(
    store: Store,
    account: dict,
    password: str,
    folder: str,
    limit: int,
    *,
    db_lock: Any = None,
) -> dict:
    account_id = str(account["id"])
    with _lock_ctx(db_lock):
        state = store.get_sync_state(account_id, folder) or {}
    uidvalidity = int(state.get("uidvalidity") or 0)
    last_uid = int(state.get("lastUid") or 0)
    connection = None
    try:
        connection = _open_imap_session(account, password)
        return _sync_imap_folder(
            store, connection, account, password, folder, limit, db_lock=db_lock
        )
    except MailCoreError as exc:
        if connection is None:
            _record_error(
                store,
                account_id,
                folder,
                uidvalidity=uidvalidity,
                last_uid=last_uid,
                error=exc.message,
                db_lock=db_lock,
            )
        raise
    except _IMAP_FAILURES as exc:
        message = _redact(exc, password)
        if connection is None:
            _record_error(
                store,
                account_id,
                folder,
                uidvalidity=uidvalidity,
                last_uid=last_uid,
                error=message,
                db_lock=db_lock,
            )
        raise imap_client.ImapError(f"sync {folder} failed: {message}") from None
    finally:
        if connection is not None:
            try:
                connection.logout()
            except Exception:
                pass


def _sync_imap_account(
    store: Store,
    account: dict,
    password: str,
    folders: list[str],
    limit: int,
    *,
    db_lock: Any = None,
) -> dict:
    """Sync all requested folders of one IMAP account over one shared connection."""
    account_id = str(account["id"])
    results: list[dict] = []
    folders_changed = False
    connection = None
    try:
        try:
            connection = _open_imap_session(account, password)
        except (MailCoreError, _IMAP_FAILURES) as exc:
            message = exc.message if isinstance(exc, MailCoreError) else _redact(exc, password)
            for folder in folders:
                with _lock_ctx(db_lock):
                    state = store.get_sync_state(account_id, folder) or {}
                _record_error(
                    store,
                    account_id,
                    folder,
                    uidvalidity=int(state.get("uidvalidity") or 0),
                    last_uid=int(state.get("lastUid") or 0),
                    error=message,
                    db_lock=db_lock,
                )
                results.append({"accountId": account_id, "folder": folder, "error": message})
            return {"accountId": account_id, "results": results, "foldersChanged": False}

        # Best-effort LIST on the already-open IMAP session so folders created/renamed/deleted
        # in other clients appear in the sidebar automatically without manual "Test connection".
        try:
            list_status, list_data = connection.list()
            if list_status == "OK":
                parsed_folders = imap_client.parse_list_response(list_data)
                if parsed_folders:
                    with _lock_ctx(db_lock):
                        previous_folders = store.list_folders(account_id)
                        if parsed_folders != previous_folders:
                            store.replace_folders(account_id, parsed_folders)
                            folders_changed = True
        except Exception as exc:
            _log(f"folder list refresh skipped for {account_id}: {type(exc).__name__}")

        for folder in folders:
            if connection is None:
                try:
                    connection = _open_imap_session(account, password)
                except (MailCoreError, _IMAP_FAILURES) as exc:
                    message = exc.message if isinstance(exc, MailCoreError) else _redact(exc, password)
                    results.append({"accountId": account_id, "folder": folder, "error": message})
                    continue
            try:
                res = _sync_imap_folder(
                    store, connection, account, password, folder, limit, db_lock=db_lock
                )
                results.append(res)
            except MailCoreError as exc:
                results.append({"accountId": account_id, "folder": folder, "error": exc.message})
                # A socket drop leaves the connection unusable for subsequent folders;
                # close it so the next folder reconnects cleanly.
                if "SELECT " not in exc.message:
                    try:
                        connection.logout()
                    except Exception:
                        pass
                    connection = None
    finally:
        if connection is not None:
            try:
                connection.logout()
            except Exception:
                pass
    return {"accountId": account_id, "results": results, "foldersChanged": folders_changed}


# -- POP3 ------------------------------------------------------------------


def _parse_uidl(lines: Any) -> list[tuple[int, str]]:
    entries: list[tuple[int, str]] = []
    for raw in lines or []:
        text = raw.decode("ascii", "replace") if isinstance(
            raw, (bytes, bytearray)
        ) else str(raw)
        parts = text.split()
        if len(parts) >= 2 and parts[0].isdigit():
            entries.append((int(parts[0]), parts[1]))
    return entries


def _pop3_uid(uidl: str, ordinal: int) -> int:
    """Derive the integer uid the messages table keys a POP3 message by.

    The digits of the stable ``UIDL`` are used ("its integer part"); a UIDL
    with no digits is hashed so repeated syncs still map to the same uid.
    """
    digits = re.findall(r"\d+", uidl or "")
    if digits:
        value = int("".join(digits))
        if value > 0:
            return value
    digest = hashlib.sha1(
        (uidl or f"#{ordinal}").encode("utf-8", "replace")
    ).digest()
    return int.from_bytes(digest[:4], "big") & 0x7FFFFFFF or ordinal


def _sync_pop3(
    store: Store,
    account: dict,
    password: str,
    folder: str,
    limit: int,
    *,
    db_lock: Any = None,
) -> dict:
    account_id = str(account["id"])
    started_at = _now()
    with _lock_ctx(db_lock):
        register_todos, todo_state = _todo_registration(store, account_id, folder)
        state = store.get_sync_state(account_id, folder) or {}
        local_uids = store.list_message_uids(account_id, folder, 0)
    last_uid = int(state.get("lastUid") or 0)
    fetched = stored = skipped = 0
    batch_last_uid = last_uid
    connection = None

    try:
        connection = pop3_client.connect(
            account["imapHost"],
            int(account["imapPort"]),
            account["imapSecurity"],
        )
        try:
            connection.user(account["username"])
            connection.pass_(password)
        except _POP3_FAILURES as exc:
            raise pop3_client.Pop3Error(
                f"login failed: {_redact(exc, password)}"
            ) from None

        try:
            _status, lines, _octets = connection.uidl()
        except _POP3_FAILURES as exc:
            raise pop3_client.Pop3Error(
                f"UIDL failed: {_redact(exc, password)}"
            ) from None
        entries = sorted(_parse_uidl(lines))
        # No server cursor: only the most recent ``limit`` messages are read.
        selected = entries[-limit:] if limit < len(entries) else entries

        for message_number, uidl in selected:
            uid = _pop3_uid(uidl, message_number)
            if uid in local_uids:
                skipped += 1
                batch_last_uid = max(batch_last_uid, uid)
                continue
            try:
                _status, body_lines, _octets = connection.retr(message_number)
            except _POP3_FAILURES as exc:
                raise pop3_client.Pop3Error(
                    f"RETR {message_number} failed: {_redact(exc, password)}"
                ) from None
            raw = b"\r\n".join(body_lines)
            if body_lines:
                raw += b"\r\n"
            parsed = _parse(account_id, folder, 0, uid, raw, len(raw))
            with _lock_ctx(db_lock):
                inserted = _insert(
                    store, account_id, folder, 0, uid, parsed, todo_state=todo_state
                )
            fetched += 1
            if inserted:
                stored += 1
            else:
                skipped += 1
            local_uids.add(uid)
            batch_last_uid = max(batch_last_uid, uid)
    except MailCoreError as exc:
        _record_error(
            store,
            account_id,
            folder,
            uidvalidity=0,
            last_uid=batch_last_uid,
            error=exc.message,
            db_lock=db_lock,
        )
        raise
    except _POP3_FAILURES as exc:
        message = _redact(exc, password)
        _record_error(
            store,
            account_id,
            folder,
            uidvalidity=0,
            last_uid=batch_last_uid,
            error=message,
            db_lock=db_lock,
        )
        raise pop3_client.Pop3Error(f"sync failed: {message}") from None
    finally:
        if connection is not None:
            try:
                connection.quit()
            except Exception:
                try:
                    connection.close()
                except Exception:
                    pass

    with _lock_ctx(db_lock):
        store.set_sync_state(
            account_id,
            folder,
            uidvalidity=0,
            last_uid=batch_last_uid,
            last_sync_at=_now(),
            status="idle",
            error="",
        )
        if register_todos:
            store.set_todo_baseline_done(account_id)
    return _result(
        account_id,
        folder,
        0,
        fetched,
        stored,
        skipped,
        batch_last_uid,
        started_at,
    )


# -- history backfill ------------------------------------------------------

# IMAP ``SEARCH BEFORE`` wants ``d-Mon-yyyy``.  The month names are hard-coded
# so the command does not depend on the process locale.
_MONTHS = (
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
)


def normalize_before(value: str) -> str:
    """Normalise ``history.backfill``'s ``before`` to protocol UTC form.

    Accepts a date (``2026-11-03``), a naive datetime or full ISO-8601 with
    ``Z`` / offset.  Raises ``BAD_REQUEST`` for anything unparsable.
    """
    text = str(value).strip()
    if not text:
        raise bad_request("field before must be an ISO-8601 date")
    candidate = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        moment = datetime.fromisoformat(candidate)
    except ValueError:
        raise bad_request("field before must be an ISO-8601 date") from None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    try:
        return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, ValueError):
        raise bad_request("field before must be an ISO-8601 date") from None


def _imap_before_date(before: str) -> str:
    moment = datetime.strptime(before, "%Y-%m-%dT%H:%M:%SZ")
    return f"{moment.day:02d}-{_MONTHS[moment.month - 1]}-{moment.year:04d}"


def backfill_history(
    store: Store,
    account: dict,
    password: str,
    folder: str,
    before: str,
    limit: int = DEFAULT_LIMIT,
    *,
    db_lock: Any = None,
    graph_http_opener: Any = None,
    token_refresher: Any = None,
) -> dict:
    """Fetch messages older than ``before`` that are not in the local index.

    This is deliberately separate from the forward cursor: it never changes
    ``sync_state.last_uid``, and messages it already stored are skipped (by
    UID) so repeated calls keep returning ``stored = 0``.
    """
    receive_protocol = account.get("protocol") or "imap"
    if receive_protocol == "pop3":
        return _backfill_pop3(
            store, account, password, folder, before, limit, db_lock=db_lock
        )
    if receive_protocol == "graph":
        from . import graph_client

        return graph_client.backfill_history(
            store,
            account,
            password,
            folder,
            before,
            limit,
            db_lock=db_lock,
            http_opener=graph_http_opener,
            token_refresher=token_refresher,
        )
    return _backfill_imap(
        store, account, password, folder, before, limit, db_lock=db_lock
    )


def _backfill_imap(
    store: Store,
    account: dict,
    password: str,
    folder: str,
    before: str,
    limit: int,
    *,
    db_lock: Any = None,
) -> dict:
    account_id = str(account["id"])
    wire_folder = imap_client.encode_mailbox(folder)
    fetched = stored = 0
    connection = None

    try:
        connection = _open_imap_session(account, password)

        try:
            status, data = connection.select(wire_folder)
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"SELECT {folder} failed: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(f"SELECT {folder} failed: {_text(data)}")

        uidvalidity = _read_uidvalidity(connection, wire_folder) or 0
        with _lock_ctx(db_lock):
            local_uids = store.list_message_uids(account_id, folder, uidvalidity)

        try:
            status, data = connection.uid(
                "SEARCH", None, f"BEFORE {_imap_before_date(before)}"
            )
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"UID SEARCH BEFORE failed: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(
                f"UID SEARCH BEFORE failed: {_text(data)}"
            )

        # Ascending UIDs: the oldest candidates first is exactly what a
        # historical backfill wants.  The date re-check below keeps servers
        # (and test fakes) that ignore BEFORE from storing newer mail.
        candidates = [
            uid for uid in _parse_search(data) if uid not in local_uids
        ][:limit]

        for start in range(0, len(candidates), FETCH_BATCH_SIZE):
            batch = candidates[start : start + FETCH_BATCH_SIZE]
            fetched_map = _fetch_batch(connection, batch)
            parsed_batch = []
            for uid in batch:
                raw, size, seen = fetched_map[uid]
                parsed = _parse(account_id, folder, uidvalidity, uid, raw, size)
                if not parsed["date"] or parsed["date"] >= before:
                    continue
                parsed_batch.append((uid, seen, parsed))
            with _lock_ctx(db_lock):
                for uid, seen, parsed in parsed_batch:
                    if _insert(
                        store, account_id, folder, uidvalidity, uid, parsed, seen=seen
                    ):
                        stored += 1
                    fetched += 1
    except MailCoreError:
        raise
    except _IMAP_FAILURES as exc:
        raise imap_client.ImapError(
            f"backfill {folder} failed: {_redact(exc, password)}"
        ) from None
    finally:
        if connection is not None:
            try:
                connection.logout()
            except Exception:
                pass

    with _lock_ctx(db_lock):
        return _backfill_result(
            store, account_id, folder, before, fetched, stored
        )


def _backfill_pop3(
    store: Store,
    account: dict,
    password: str,
    folder: str,
    before: str,
    limit: int,
    *,
    db_lock: Any = None,
) -> dict:
    account_id = str(account["id"])
    fetched = stored = 0
    connection = None

    try:
        connection = pop3_client.connect(
            account["imapHost"],
            int(account["imapPort"]),
            account["imapSecurity"],
        )
        try:
            connection.user(account["username"])
            connection.pass_(password)
        except _POP3_FAILURES as exc:
            raise pop3_client.Pop3Error(
                f"login failed: {_redact(exc, password)}"
            ) from None

        try:
            _status, lines, _octets = connection.uidl()
        except _POP3_FAILURES as exc:
            raise pop3_client.Pop3Error(
                f"UIDL failed: {_redact(exc, password)}"
            ) from None

        with _lock_ctx(db_lock):
            local_uids = store.list_message_uids(account_id, folder, 0)
        candidates: list[tuple[int, int]] = []
        for message_number, uidl in sorted(_parse_uidl(lines)):
            uid = _pop3_uid(uidl, message_number)
            if uid in local_uids:
                continue
            candidates.append((message_number, uid))
            if len(candidates) >= limit:
                break

        for message_number, uid in candidates:
            try:
                _status, body_lines, _octets = connection.retr(message_number)
            except _POP3_FAILURES as exc:
                raise pop3_client.Pop3Error(
                    f"RETR {message_number} failed: {_redact(exc, password)}"
                ) from None
            raw = b"\r\n".join(body_lines)
            if body_lines:
                raw += b"\r\n"
            parsed = _parse(account_id, folder, 0, uid, raw, len(raw))
            if not parsed["date"] or parsed["date"] >= before:
                continue
            with _lock_ctx(db_lock):
                if _insert(store, account_id, folder, 0, uid, parsed):
                    stored += 1
            fetched += 1
    except MailCoreError:
        raise
    except _POP3_FAILURES as exc:
        raise pop3_client.Pop3Error(
            f"backfill failed: {_redact(exc, password)}"
        ) from None
    finally:
        if connection is not None:
            try:
                connection.quit()
            except Exception:
                try:
                    connection.close()
                except Exception:
                    pass

    with _lock_ctx(db_lock):
        return _backfill_result(
            store, account_id, folder, before, fetched, stored
        )


def _backfill_result(
    store: Store,
    account_id: str,
    folder: str,
    before: str,
    fetched: int,
    stored: int,
) -> dict:
    return {
        "accountId": account_id,
        "folder": folder,
        "before": before,
        "fetched": fetched,
        "stored": stored,
        "oldestDate": store.oldest_message_date(account_id, folder),
    }


# -- attachment metadata backfill -----------------------------------------


def backfill_attachment_metadata(
    store: Store,
    account: dict,
    password: str,
    folder: Optional[str] = None,
    limit: int = DEFAULT_LIMIT,
) -> dict:
    """Re-parse old messages that predate the v8 attachment table.

    Messages synced after v8 already carry their attachment metadata, so this
    only touches rows whose ``attachments_synced`` flag is still 0.  The raw
    body is fetched again (attachment *files* are not downloaded here), the
    MIME parts are parsed, and the message is marked synced.

    Failures are per message: a UID that vanished from the server (the usual
    cause of ``FETCH ... returned no message body``) or a single unreadable
    message is counted in ``skipped`` and left marked unsynced for the next
    run, while the rest of the batch continues.
    """
    receive_protocol = account.get("protocol") or "imap"
    if receive_protocol == "pop3":
        return _backfill_attachments_pop3(
            store, account, password, folder, limit
        )
    if receive_protocol == "graph":
        return _attachment_backfill_result(str(account["id"]), folder or "", 0, 0, 0, [])
    return _backfill_attachments_imap(store, account, password, folder, limit)


MAX_BACKFILL_ERRORS = 5

# A single damaged/deleted message must not abort a whole backfill batch, so
# per-message failures are caught and reported in ``errors`` instead.
_IMAP_BACKFILL_FAILURES = (MailCoreError,) + _IMAP_FAILURES
_POP3_BACKFILL_FAILURES = (MailCoreError,) + _POP3_FAILURES


def _attachment_backfill_result(
    account_id: str,
    folder: str,
    scanned: int,
    updated: int,
    skipped: int,
    errors: list[dict],
) -> dict:
    return {
        "accountId": account_id,
        "folder": folder or "",
        "scanned": scanned,
        "updated": updated,
        "skipped": skipped,
        "errors": errors[:MAX_BACKFILL_ERRORS],
    }


def _add_backfill_error(errors: list[dict], message_id: str, reason: str) -> None:
    """Record at most ``MAX_BACKFILL_ERRORS`` failure details."""
    if len(errors) < MAX_BACKFILL_ERRORS:
        errors.append(
            {"messageId": message_id, "reason": str(reason)[:300]}
        )


def _backfill_attachments_imap(
    store: Store,
    account: dict,
    password: str,
    folder: Optional[str],
    limit: int,
) -> dict:
    account_id = str(account["id"])
    pending = store.pending_attachment_messages(account_id, folder, limit)
    if not pending:
        return _attachment_backfill_result(account_id, folder or "", 0, 0, 0, [])

    # One SELECT per folder; messages arrive grouped by folder from the store.
    by_folder: dict[str, list[dict]] = {}
    for message in pending:
        by_folder.setdefault(message["folder"], []).append(message)

    scanned = updated = skipped = 0
    errors: list[dict] = []
    connection = None
    try:
        connection = imap_client.connect(
            account["imapHost"],
            int(account["imapPort"]),
            account["imapSecurity"],
        )
        try:
            imap_client.login_connection(
                connection,
                account["username"],
                password,
                auth_type=str(account.get("authType") or "password"),
            )
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"login failed: {_redact(exc, password)}"
            ) from None

        for folder_name, messages in by_folder.items():
            wire_folder = imap_client.encode_mailbox(folder_name)
            try:
                status, data = connection.select(wire_folder)
            except _IMAP_FAILURES as exc:
                raise imap_client.ImapError(
                    f"SELECT {folder_name} failed: {_redact(exc, password)}"
                ) from None
            if status != "OK":
                raise imap_client.ImapError(
                    f"SELECT {folder_name} failed: {_text(data)}"
                )

            server_uidvalidity = _read_uidvalidity(connection, wire_folder)
            expected = {message["uidvalidity"] for message in messages}
            uidvalidity_changed = (
                server_uidvalidity is not None
                and bool(expected)
                and expected != {server_uidvalidity}
            )

            for message in messages:
                scanned += 1
                if uidvalidity_changed:
                    skipped += 1
                    _add_backfill_error(
                        errors,
                        str(message["id"]),
                        f"UIDVALIDITY changed for {folder_name}; run sync.run first",
                    )
                    continue
                try:
                    raw, size, _seen = _fetch_one(connection, message["uid"])
                    parsed = _parse(
                        account_id,
                        folder_name,
                        message["uidvalidity"],
                        message["uid"],
                        raw,
                        size,
                    )
                    store.replace_attachments(
                        str(message["id"]), parsed.get("attachments", [])
                    )
                    updated += 1
                except _IMAP_BACKFILL_FAILURES as exc:
                    # The UID can be gone (FETCH returns no body) or the server
                    # can reject one part of the mailbox; keep going with the
                    # rest and leave this message marked unsynced for a retry.
                    skipped += 1
                    reason = (
                        exc.message
                        if isinstance(exc, MailCoreError)
                        else _redact(exc, password)
                    )
                    _add_backfill_error(errors, str(message["id"]), reason)
    except MailCoreError:
        raise
    except _IMAP_FAILURES as exc:
        raise imap_client.ImapError(
            f"attachment backfill failed: {_redact(exc, password)}"
        ) from None
    finally:
        if connection is not None:
            try:
                connection.logout()
            except Exception:
                pass

    return _attachment_backfill_result(
        account_id, folder or "", scanned, updated, skipped, errors
    )


def _backfill_attachments_pop3(
    store: Store,
    account: dict,
    password: str,
    folder: Optional[str],
    limit: int,
) -> dict:
    account_id = str(account["id"])
    pending = store.pending_attachment_messages(account_id, folder, limit)
    if not pending:
        return _attachment_backfill_result(account_id, folder or "", 0, 0, 0, [])

    scanned = updated = skipped = 0
    errors: list[dict] = []
    connection = None
    try:
        connection = pop3_client.connect(
            account["imapHost"],
            int(account["imapPort"]),
            account["imapSecurity"],
        )
        try:
            connection.user(account["username"])
            connection.pass_(password)
        except _POP3_FAILURES as exc:
            raise pop3_client.Pop3Error(
                f"login failed: {_redact(exc, password)}"
            ) from None

        try:
            _status, lines, _octets = connection.uidl()
        except _POP3_FAILURES as exc:
            raise pop3_client.Pop3Error(
                f"UIDL failed: {_redact(exc, password)}"
            ) from None

        by_uid: dict[int, int] = {}
        for message_number, uidl in _parse_uidl(lines):
            by_uid[_pop3_uid(uidl, message_number)] = message_number

        for message in pending:
            scanned += 1
            message_number = by_uid.get(int(message["uid"]))
            if message_number is None:
                skipped += 1
                _add_backfill_error(
                    errors,
                    str(message["id"]),
                    "message not found on the POP3 server",
                )
                continue
            try:
                _status, body_lines, _octets = connection.retr(message_number)
                raw = b"\r\n".join(body_lines)
                if body_lines:
                    raw += b"\r\n"
                parsed = _parse(
                    account_id, message["folder"], 0, message["uid"], raw, len(raw)
                )
                store.replace_attachments(
                    str(message["id"]), parsed.get("attachments", [])
                )
                updated += 1
            except _POP3_BACKFILL_FAILURES as exc:
                skipped += 1
                reason = (
                    exc.message
                    if isinstance(exc, MailCoreError)
                    else _redact(exc, password)
                )
                _add_backfill_error(errors, str(message["id"]), reason)
    except MailCoreError:
        raise
    except _POP3_FAILURES as exc:
        raise pop3_client.Pop3Error(
            f"attachment backfill failed: {_redact(exc, password)}"
        ) from None
    finally:
        if connection is not None:
            try:
                connection.quit()
            except Exception:
                try:
                    connection.close()
                except Exception:
                    pass

    return _attachment_backfill_result(
        account_id, folder or "", scanned, updated, skipped, errors
    )


# -- one-off commands ------------------------------------------------------


def mark_read_remote(
    account: dict,
    password: str,
    folder: str,
    uid: int,
) -> None:
    """STORE ``\\Seen`` on the server for one message (IMAP only).

    Errors are raised so the caller can log them and still keep the local
    flag: refusing to mark a message read because the network blinked would
    be the wrong trade-off.
    """
    connection = None
    try:
        connection = imap_client.connect(
            account["imapHost"],
            int(account["imapPort"]),
            account["imapSecurity"],
        )
        try:
            imap_client.login_connection(
                connection,
                account["username"],
                password,
                auth_type=str(account.get("authType") or "password"),
            )
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"login failed: {_redact(exc, password)}"
            ) from None

        wire_folder = imap_client.encode_mailbox(folder)
        try:
            status, data = connection.select(wire_folder)
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"SELECT {folder} failed: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(f"SELECT {folder} failed: {_text(data)}")

        try:
            status, data = connection.uid(
                "STORE", str(uid), "+FLAGS", r"(\Seen)"
            )
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"STORE {uid} +FLAGS failed: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(
                f"STORE {uid} +FLAGS failed: {_text(data)}"
            )
    finally:
        if connection is not None:
            try:
                connection.logout()
            except Exception:
                pass


def _imap_session(account: dict, password: str):
    """Open + login; caller owns logout in its own ``finally``."""
    connection = imap_client.connect(
        account["imapHost"],
        int(account["imapPort"]),
        account["imapSecurity"],
    )
    try:
        imap_client.login_connection(
            connection,
            account["username"],
            password,
            auth_type=str(account.get("authType") or "password"),
        )
    except _IMAP_FAILURES as exc:
        try:
            connection.logout()
        except Exception:
            pass
        raise imap_client.ImapError(
            f"login failed: {_redact(exc, password)}"
        ) from None
    return connection


def mark_seen_remote(
    account: dict,
    password: str,
    folder: str,
    uids: list[int],
    seen: bool,
) -> None:
    """Batch ``UID STORE +FLAGS/-FLAGS (\\Seen)`` for one account/folder."""
    if not uids:
        return
    connection = None
    try:
        connection = _imap_session(account, password)
        wire_folder = imap_client.encode_mailbox(folder)
        try:
            status, data = connection.select(wire_folder)
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"SELECT {folder} failed: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(f"SELECT {folder} failed: {_text(data)}")

        flag = "+FLAGS" if seen else "-FLAGS"
        try:
            status, data = connection.uid(
                "STORE", ",".join(str(int(uid)) for uid in uids), flag, r"(\Seen)"
            )
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"STORE {flag} \\Seen failed: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(
                f"STORE {flag} \\Seen failed: {_text(data)}"
            )
    finally:
        if connection is not None:
            try:
                connection.logout()
            except Exception:
                pass


def move_messages_remote(
    account: dict,
    password: str,
    source: str,
    target: str,
    uids: list[int],
) -> None:
    """Move UIDs from ``source`` to ``target`` (MOVE, else COPY+EXPUNGE).

    The target folder is selected first so a nonexistent destination fails
    before anything is copied.  ``UID MOVE`` is used when the server
    advertises MOVE; a NO answer also falls back to the COPY path.
    """
    if not uids:
        return
    uid_set = ",".join(str(int(uid)) for uid in uids)
    connection = None
    try:
        connection = _imap_session(account, password)
        target_wire = imap_client.encode_mailbox(target)
        try:
            status, data = connection.select(target_wire, readonly=True)
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"target folder {target} unavailable: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(
                f"target folder {target} unavailable: {_text(data)}"
            )

        source_wire = imap_client.encode_mailbox(source)
        try:
            status, data = connection.select(source_wire)
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"SELECT {source} failed: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(f"SELECT {source} failed: {_text(data)}")

        supports_move = False
        try:
            cap_status, cap_data = connection.capability()
            if cap_status == "OK":
                supports_move = "MOVE" in _text(cap_data).upper()
        except _IMAP_FAILURES:
            supports_move = False

        if supports_move:
            try:
                status, data = connection.uid("MOVE", uid_set, target_wire)
            except _IMAP_FAILURES:
                status, data = "NO", b""
            if status == "OK":
                return

        try:
            status, data = connection.uid("COPY", uid_set, target_wire)
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"COPY to {target} failed: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(
                f"COPY to {target} failed: {_text(data)}"
            )

        try:
            status, data = connection.uid(
                "STORE", uid_set, "+FLAGS", r"(\Deleted)"
            )
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"STORE \\Deleted failed: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(
                f"STORE \\Deleted failed: {_text(data)}"
            )

        try:
            status, data = connection.uid("EXPUNGE", uid_set)
        except _IMAP_FAILURES as exc:
            raise imap_client.ImapError(
                f"UID EXPUNGE failed: {_redact(exc, password)}"
            ) from None
        if status != "OK":
            raise imap_client.ImapError(f"UID EXPUNGE failed: {_text(data)}")
    finally:
        if connection is not None:
            try:
                connection.logout()
            except Exception:
                pass


def hydrate_inline_images(
    store: Store,
    account: dict,
    password: str,
    message: dict,
    *,
    db_lock: Any = None,
    graph_http_opener: Any = None,
    token_refresher: Any = None,
) -> dict:
    """Resolve ``cid:`` inline images for an already-cached IMAP or Graph message.

    Fetches the raw RFC822 message (or Graph inline attachments), converts
    embedded raster images into ``data:`` URIs, persists the updated
    ``body_html`` back into SQLite, and returns ``{"html": ..., "resolved": N}``.
    POP3 or already-hydrated mail is a fast no-op.
    """
    html = str(message.get("html") or "")
    if not html or not mime_parse.has_unresolved_inline_images(html):
        return {"html": html, "resolved": 0}
    receive_protocol = account.get("protocol") or "imap"
    if receive_protocol == "graph":
        from . import graph_client

        return graph_client.hydrate_inline_images(
            store,
            account,
            password,
            message,
            db_lock=db_lock,
            http_opener=graph_http_opener,
            token_refresher=token_refresher,
        )
    if receive_protocol != "imap":
        return {"html": html, "resolved": 0}

    import email as _email

    folder = str(message.get("folder") or DEFAULT_FOLDER)
    uid = int(message.get("uid") or 0)
    if uid <= 0:
        return {"html": html, "resolved": 0}
    wire_folder = imap_client.encode_mailbox(folder)
    connection = None
    try:
        connection = _open_imap_session(account, password)
        status, data = connection.select(wire_folder, readonly=True)
        if status != "OK":
            raise imap_client.ImapError(f"SELECT {folder} failed: {_text(data)}")
        expected_uv = int(message.get("uidvalidity") or 0)
        server_uv = _read_uidvalidity(connection, wire_folder)
        if expected_uv and server_uv is not None and int(server_uv) != expected_uv:
            return {"html": html, "resolved": 0}
        raw, _size, _seen = _fetch_one(connection, uid)
    except MailCoreError:
        raise
    except _IMAP_FAILURES as exc:
        raise imap_client.ImapError(
            f"hydrate inline images failed: {_redact(exc, password)}"
        ) from None
    finally:
        if connection is not None:
            try:
                connection.logout()
            except Exception:
                pass

    parsed_msg = _email.message_from_bytes(raw)
    updated_html, resolved = mime_parse.inline_cid_images(parsed_msg, html)
    if resolved == 0 or mime_parse.has_unresolved_inline_images(updated_html):
        _, fresh_raw_html = mime_parse._extract_raw_bodies(parsed_msg)
        if fresh_raw_html:
            fresh_raw_html, _ = mime_parse._truncate_utf8(fresh_raw_html)
            fresh_updated, fresh_resolved = mime_parse.inline_cid_images(parsed_msg, fresh_raw_html)
            if fresh_resolved > resolved:
                updated_html, resolved = fresh_updated, fresh_resolved
    if resolved > 0 and updated_html != html:
        with _lock_ctx(db_lock):
            store.update_message_html(str(message["id"]), updated_html)
    return {"html": updated_html, "resolved": resolved}


def hydrate_message_invites(
    store: Store,
    account: dict,
    password: str,
    message: dict,
    *,
    db_lock: Any = None,
) -> list[dict]:
    """Fetch raw RFC822 bytes of an IMAP message to extract iMIP invites on demand."""
    msg_id = str(message.get("id") or "")
    if not msg_id:
        return []
    with _lock_ctx(db_lock):
        existing = store.list_message_invites(msg_id)
    if existing:
        return existing
    if (account.get("protocol") or "imap") != "imap":
        return []

    import email as _email

    folder = str(message.get("folder") or DEFAULT_FOLDER)
    uid = int(message.get("uid") or 0)
    if uid <= 0:
        return []
    wire_folder = imap_client.encode_mailbox(folder)
    connection = None
    try:
        connection = _open_imap_session(account, password)
        status, data = connection.select(wire_folder, readonly=True)
        if status != "OK":
            raise imap_client.ImapError(f"SELECT {folder} failed: {_text(data)}")
        expected_uv = int(message.get("uidvalidity") or 0)
        server_uv = _read_uidvalidity(connection, wire_folder)
        if expected_uv and server_uv is not None and int(server_uv) != expected_uv:
            return []
        raw, _size, _seen = _fetch_one(connection, uid)
    except MailCoreError:
        raise
    except _IMAP_FAILURES as exc:
        raise imap_client.ImapError(
            f"hydrate message invites failed: {_redact(exc, password)}"
        ) from None
    finally:
        if connection is not None:
            try:
                connection.logout()
            except Exception:
                pass

    parsed_msg = _email.message_from_bytes(raw)
    invites = mime_parse.extract_calendar_parts(parsed_msg)
    if not invites:
        return []
    with _lock_ctx(db_lock):
        return process_message_invites(
            store, str(account["id"]), msg_id, invites
        )
