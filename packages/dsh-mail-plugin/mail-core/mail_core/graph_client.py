"""Microsoft Graph REST API v1.0 mail client (pure Python standard library).

Supports cloud Microsoft 365 / Exchange Online and personal Outlook.com
mailboxes over OAuth 2.0 Bearer tokens:

* Recursive folder discovery with well-known special-use flag normalization;
* Incremental folder synchronization via ``/messages/delta`` with ``410 Gone``
  automatic recovery, read-flag reconciliation, and ``@removed`` tombstones;
* Historical backfill ordered by ``receivedDateTime desc``;
* Batch read/unread updates via ``POST /$batch`` (chunks of 20);
* Move, soft-delete (to ``deleteditems``), permanent delete, and restore;
* On-demand attachment download (``/$value``) and inline ``cid:`` hydration;
* Outgoing mail via ``POST /me/sendMail`` (JSON with BCC + inline signature
  images, or base64 MIME when RFC 6047 ``calendarIcs`` is attached).

All HTTP calls run outside SQLite locks (``db_lock`` is acquired only around
short local DB reads/writes) and strictly redact Bearer tokens from errors.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import nullcontext
from datetime import datetime, timezone
from email.utils import getaddresses
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

from . import attachments as attachments_mod
from . import delete as delete_mod
from . import mime_parse, sender, signature
from .protocol import GRAPH_ERROR, INTERNAL, MailCoreError, bad_request
from .store import Store, utc_now

GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0"
DEFAULT_TIMEOUT = 25.0
MAX_RETRIES_429 = 3
MAX_RETRY_DELAY = 30.0
BATCH_LIMIT = 20
DEFAULT_LIMIT = 50
MAX_LIMIT = 200
MAX_BODY_BYTES = 512 * 1024

WELL_KNOWN_FOLDERS: tuple[tuple[str, str, tuple[str, ...]], ...] = (
    ("inbox", "INBOX", ()),
    ("sentitems", "", ("\\Sent",)),
    ("drafts", "", ("\\Drafts",)),
    ("deleteditems", "", ("\\Trash",)),
    ("junkemail", "", ("\\Junk",)),
    ("archive", "", ("\\Archive",)),
)

MESSAGE_SELECT = (
    "id,internetMessageId,subject,from,toRecipients,ccRecipients,"
    "receivedDateTime,bodyPreview,body,isRead,hasAttachments,"
    "parentFolderId,conversationId"
)

ATTACHMENT_META_SELECT = "id,name,contentType,size,isInline,contentId"

_CID_ATTR_RE = re.compile(
    r"""(src\s*=\s*)(["'])\s*cid:([^"']+?)\s*\2""",
    re.IGNORECASE,
)

# Signature: (method, url, body_bytes_or_none, headers, timeout) -> (status, resp_headers, resp_bytes)
GraphHttpOpener = Callable[
    [str, str, Optional[bytes], dict[str, str], float],
    tuple[int, dict[str, str], bytes],
]


class GraphError(MailCoreError):
    """Microsoft Graph API call failed."""

    def __init__(self, message: str, *, status: int = 0) -> None:
        super().__init__(GRAPH_ERROR, message)
        self.status = status


class GraphGoneError(GraphError):
    """HTTP 410 Gone — Graph delta token expired and must be reset."""

    def __init__(self, message: str) -> None:
        super().__init__(message, status=410)


def _log(message: str) -> None:
    print(f"[mail-core] {message}", file=sys.stderr, flush=True)


def _lock_ctx(db_lock: Any):
    return db_lock if db_lock is not None else nullcontext()


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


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
        raise GraphError(f"Graph network error: {type(exc).__name__}: {exc}") from None


def _parse_error_detail(status: int, body: bytes, secrets_to_hide: Iterable[str]) -> str:
    code = ""
    message = ""
    try:
        parsed = json.loads(body.decode("utf-8", "replace"))
        if isinstance(parsed, dict):
            err = parsed.get("error")
            if isinstance(err, dict):
                code = str(err.get("code") or "").strip()
                message = str(err.get("message") or "").strip()
            elif isinstance(err, str):
                code = err.strip()
                message = str(parsed.get("error_description") or "").strip()
    except ValueError:
        message = body.decode("utf-8", "replace").strip()[:300]
    detail = f"{code}: {message}" if code and message else (message or code or f"HTTP {status}")
    return _redact(detail, secrets_to_hide)


def _retry_after_seconds(headers: dict[str, str], attempt: int) -> float:
    raw = str(headers.get("retry-after") or "").strip()
    if raw:
        try:
            val = float(raw)
            if val >= 0:
                return min(val, MAX_RETRY_DELAY)
        except ValueError:
            pass
    return min(float(attempt + 1), MAX_RETRY_DELAY)


def graph_request(
    method: str,
    url_or_path: str,
    access_token: str,
    *,
    json_body: Optional[dict] = None,
    raw_body: Optional[bytes] = None,
    content_type: Optional[str] = None,
    extra_headers: Optional[dict[str, str]] = None,
    expect_json: bool = True,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    timeout: float = DEFAULT_TIMEOUT,
) -> Any:
    """Execute one Microsoft Graph request with 429 retry and 401 token refresh."""
    opener = http_opener or default_http_opener
    url = (
        url_or_path
        if url_or_path.startswith(("http://", "https://"))
        else f"{GRAPH_BASE_URL}/{url_or_path.lstrip('/')}"
    )

    body_bytes: Optional[bytes] = raw_body
    eff_content_type = content_type
    if json_body is not None:
        body_bytes = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
        eff_content_type = eff_content_type or "application/json"

    current_token = str(access_token or "")
    seen_tokens: list[str] = [current_token] if current_token else []
    refreshed_once = False
    throttle_attempts = 0

    while True:
        headers: dict[str, str] = {
            "Authorization": f"Bearer {current_token}",
            "Accept": "application/json" if expect_json else "*/*",
        }
        if eff_content_type:
            headers["Content-Type"] = eff_content_type
        if extra_headers:
            headers.update(extra_headers)

        try:
            raw_resp = opener(method.upper(), url, body_bytes, headers, timeout)
        except MailCoreError:
            raise
        except Exception as exc:
            raise GraphError(
                f"Graph request failed: {_redact(exc, seen_tokens)}"
            ) from None

        if len(raw_resp) == 2:
            status, resp_body = raw_resp  # type: ignore[misc]
            resp_headers: dict[str, str] = {}
        else:
            status, resp_headers_raw, resp_body = raw_resp
            resp_headers = {str(k).lower(): str(v) for k, v in (resp_headers_raw or {}).items()}

        if status == 401 and token_refresher is not None and not refreshed_once:
            refreshed_once = True
            new_token = str(token_refresher() or "")
            if new_token:
                current_token = new_token
                seen_tokens.append(new_token)
                continue

        if status in (429, 503) and throttle_attempts < MAX_RETRIES_429:
            delay = _retry_after_seconds(resp_headers, throttle_attempts)
            throttle_attempts += 1
            if delay > 0:
                sleep_fn(delay)
            continue

        if status == 410:
            raise GraphGoneError(_parse_error_detail(status, resp_body, seen_tokens))

        if status < 200 or status >= 300:
            detail = _parse_error_detail(status, resp_body, seen_tokens)
            raise GraphError(f"Graph API {status}: {detail}", status=status)

        if not expect_json:
            return resp_body
        if not resp_body or status == 204 or status == 202:
            if not resp_body.strip():
                return {}
        try:
            return json.loads(resp_body.decode("utf-8", "replace"))
        except ValueError:
            raise GraphError("Graph API returned invalid JSON", status=status) from None


# -- Data normalization helpers -------------------------------------------


def graph_message_uid(remote_id: str) -> int:
    """Derive a deterministic positive 60-bit integer UID from a Graph message id."""
    digest = hashlib.sha256(str(remote_id).encode("utf-8")).hexdigest()[:15]
    return int(digest, 16) | 1


def _fallback_message_id(account_id: str, folder: str, remote_id: str) -> str:
    seed = f"{account_id}\0{folder}\0graph\0{remote_id}"
    return f"<{hashlib.sha1(seed.encode('utf-8')).hexdigest()}@mail-core>"


def _format_recipient(entry: Any) -> str:
    if not isinstance(entry, dict):
        return ""
    ea = entry.get("emailAddress")
    if not isinstance(ea, dict):
        return ""
    addr = str(ea.get("address") or "").strip()
    name = str(ea.get("name") or "").strip()
    if name and addr and name.lower() != addr.lower():
        clean_name = name.replace('"', "")
        return f'"{clean_name}" <{addr}>' if any(c in clean_name for c in (",", ";", "<", ">")) else f"{clean_name} <{addr}>"
    return addr or name


def _format_recipients(entries: Any) -> str:
    if not isinstance(entries, list):
        return ""
    parts = [_format_recipient(item) for item in entries]
    return ", ".join(part for part in parts if part)


def _normalize_iso_date(raw: Any) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return text


def _truncate_utf8(text: str, limit: int = MAX_BODY_BYTES) -> str:
    encoded = text.encode("utf-8", "replace")
    if len(encoded) <= limit:
        return text
    return encoded[:limit].decode("utf-8", "ignore")


def _parse_graph_message(
    account_id: str,
    folder: str,
    item: dict,
    att_rows: list[dict],
) -> dict:
    remote_id = str(item.get("id") or "")
    internet_msg_id = str(item.get("internetMessageId") or "").strip()
    message_id = internet_msg_id or _fallback_message_id(account_id, folder, remote_id)

    body_obj = item.get("body") if isinstance(item.get("body"), dict) else {}
    content_type = str(body_obj.get("contentType") or "text").strip().lower()
    raw_content = str(body_obj.get("content") or "")

    if content_type == "html":
        html_body = _truncate_utf8(raw_content)
        text_body = _truncate_utf8(signature.plain_text(html_body))
    else:
        text_body = _truncate_utf8(raw_content)
        html_body = ""

    preview = str(item.get("bodyPreview") or "").strip()
    snippet = " ".join((preview or text_body).split())[:200]
    size = len(raw_content.encode("utf-8", "replace"))

    return {
        "messageId": message_id,
        "inReplyTo": "",
        "references": "",
        "subject": str(item.get("subject") or ""),
        "fromAddr": _format_recipient(item.get("from")),
        "toAddr": _format_recipients(item.get("toRecipients")),
        "ccAddr": _format_recipients(item.get("ccRecipients")),
        "date": _normalize_iso_date(item.get("receivedDateTime")),
        "snippet": snippet,
        "text": text_body,
        "html": html_body,
        "size": size,
        "attachments": att_rows,
    }


def _fetch_message_attachments_meta(
    access_token: str,
    remote_msg_id: str,
    *,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> list[dict]:
    encoded_id = urllib.parse.quote(remote_msg_id, safe="")
    url = f"/me/messages/{encoded_id}/attachments?$select={ATTACHMENT_META_SELECT}"
    try:
        payload = graph_request(
            "GET",
            url,
            access_token,
            http_opener=http_opener,
            token_refresher=token_refresher,
            sleep_fn=sleep_fn,
        )
    except GraphError as exc:
        _log(f"graph attachment metadata skipped for {remote_msg_id[:16]}: {exc.message}")
        return []
    rows: list[dict] = []
    for att in payload.get("value") or []:
        if not isinstance(att, dict):
            continue
        if att.get("isInline"):
            continue
        att_id = str(att.get("id") or "").strip()
        if not att_id:
            continue
        rows.append(
            {
                "partId": att_id,
                "filename": str(att.get("name") or "attachment"),
                "contentType": str(att.get("contentType") or "application/octet-stream"),
                "size": int(att.get("size") or 0),
            }
        )
    return rows


# -- Folder discovery -----------------------------------------------------


def list_folders(
    access_token: str,
    *,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> list[dict]:
    """Recursively list all Microsoft Graph mail folders with special-use flags."""
    well_known_by_id: dict[str, tuple[str, tuple[str, ...]]] = {}
    for wk_name, canonical_name, flags in WELL_KNOWN_FOLDERS:
        try:
            wk = graph_request(
                "GET",
                f"/me/mailFolders/{wk_name}?$select=id,displayName",
                access_token,
                http_opener=http_opener,
                token_refresher=token_refresher,
                sleep_fn=sleep_fn,
            )
            wk_id = str(wk.get("id") or "").strip()
            if wk_id:
                well_known_by_id[wk_id] = (canonical_name, flags)
        except GraphError as exc:
            if exc.status == 404:
                continue
            # Well-known lookup for optional folders should not break discovery
            # unless the root listing itself fails.
            if wk_name == "inbox":
                raise
            _log(f"graph well-known folder {wk_name} skipped: {exc.message}")

    collected: list[dict] = []
    seen_ids: set[str] = set()

    def _walk(initial_url: str, prefix: str = "") -> None:
        next_url: Optional[str] = initial_url
        while next_url:
            page = graph_request(
                "GET",
                next_url,
                access_token,
                http_opener=http_opener,
                token_refresher=token_refresher,
                sleep_fn=sleep_fn,
            )
            for item in page.get("value") or []:
                if not isinstance(item, dict):
                    continue
                folder_id = str(item.get("id") or "").strip()
                if not folder_id or folder_id in seen_ids:
                    continue
                seen_ids.add(folder_id)

                display = str(item.get("displayName") or "").strip() or folder_id
                wk_info = well_known_by_id.get(folder_id)
                if wk_info is not None:
                    canonical_name, flags = wk_info
                    full_name = canonical_name if canonical_name else (f"{prefix}/{display}" if prefix else display)
                    flag_list = list(flags)
                else:
                    full_name = f"{prefix}/{display}" if prefix else display
                    flag_list = []

                collected.append(
                    {
                        "name": full_name,
                        "delimiter": "/",
                        "flags": flag_list,
                        "remoteId": folder_id,
                    }
                )
                child_count = int(item.get("childFolderCount") or 0)
                if child_count > 0:
                    encoded_fid = urllib.parse.quote(folder_id, safe="")
                    _walk(
                        f"/me/mailFolders/{encoded_fid}/childFolders?$top=100",
                        prefix=full_name,
                    )
            next_url = str(page.get("@odata.nextLink") or "").strip() or None

    _walk("/me/mailFolders?$top=100")

    # Sort INBOX first, then preserve server order.
    collected.sort(key=lambda f: (0 if str(f["name"]).upper() == "INBOX" else 1))
    return collected


def test_connection(
    access_token: str,
    *,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> list[dict]:
    """Verify Microsoft Graph connectivity and return discovered mail folders."""
    return list_folders(
        access_token,
        http_opener=http_opener,
        token_refresher=token_refresher,
        sleep_fn=sleep_fn,
    )


def resolve_folder_remote_id(
    store: Store,
    account_id: str,
    folder_name: str,
    access_token: str,
    *,
    db_lock: Any = None,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> str:
    """Resolve a local folder name to its Graph folder ID (or well-known name)."""
    target = str(folder_name or "INBOX").strip() or "INBOX"
    with _lock_ctx(db_lock):
        cached = store.list_folders(account_id)

    def _match(folders: list[dict]) -> Optional[str]:
        for f in folders:
            if str(f.get("name") or "") == target and f.get("remoteId"):
                return str(f["remoteId"])
        lower = target.lower()
        for f in folders:
            if str(f.get("name") or "").lower() == lower and f.get("remoteId"):
                return str(f["remoteId"])
        return None

    found = _match(cached)
    if found:
        return found

    if target.upper() == "INBOX":
        return "inbox"

    # Refresh folder list once in case the folder was created remotely.
    fresh = list_folders(
        access_token,
        http_opener=http_opener,
        token_refresher=token_refresher,
        sleep_fn=sleep_fn,
    )
    with _lock_ctx(db_lock):
        store.replace_folders(account_id, fresh)
    found = _match(fresh)
    if found:
        return found
    raise GraphError(f"Graph folder not found: {target}")


# -- Delta incremental sync -----------------------------------------------


def _sync_result(
    account_id: str,
    folder: str,
    fetched: int,
    stored: int,
    skipped: int,
    started_at: str,
) -> dict:
    return {
        "accountId": account_id,
        "folder": folder,
        "uidValidity": 0,
        "fetched": fetched,
        "stored": stored,
        "skipped": skipped,
        "lastUid": 0,
        "startedAt": started_at,
        "finishedAt": _now(),
    }


def _record_sync_error(
    store: Store,
    account_id: str,
    folder: str,
    error: str,
    *,
    db_lock: Any = None,
) -> None:
    try:
        with _lock_ctx(db_lock):
            store.set_sync_state(
                account_id,
                folder,
                uidvalidity=0,
                last_uid=0,
                last_sync_at=_now(),
                status="error",
                error=str(error)[:500],
            )
    except Exception:
        pass


def _todo_registration(store: Store, account_id: str, folder: str) -> tuple[bool, str]:
    if folder.strip().upper() != "INBOX":
        return False, ""
    if not store.get_todo_baseline_done(account_id):
        return True, ""
    return True, "pending"


def _resolve_junk_folder_name(store: Store, account_id: str) -> str:
    folders = store.list_folders(account_id)
    for f in folders:
        flags = [str(flag).lower() for flag in f.get("flags", [])]
        if "\\junk" in flags:
            name = str(f.get("name") or "").strip()
            if name:
                return name
    return "Junk Email"


def sync_folder(
    store: Store,
    account: dict,
    access_token: str,
    folder: str = "INBOX",
    limit: int = DEFAULT_LIMIT,
    *,
    db_lock: Any = None,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict:
    """Incrementally sync one Microsoft Graph folder using ``/messages/delta``."""
    account_id = str(account["id"])
    started_at = _now()
    page_size = max(1, min(int(limit or DEFAULT_LIMIT), MAX_LIMIT))

    with _lock_ctx(db_lock):
        register_todos, todo_state = _todo_registration(store, account_id, folder)
        state = store.get_sync_state(account_id, folder) or {}
    saved_delta = str(state.get("deltaToken") or "").strip()

    try:
        folder_remote_id = resolve_folder_remote_id(
            store,
            account_id,
            folder,
            access_token,
            db_lock=db_lock,
            http_opener=http_opener,
            token_refresher=token_refresher,
            sleep_fn=sleep_fn,
        )
        encoded_fid = urllib.parse.quote(folder_remote_id, safe="")
        fresh_delta_url = (
            f"{GRAPH_BASE_URL}/me/mailFolders/{encoded_fid}/messages/delta"
            f"?$select={MESSAGE_SELECT}&$top={page_size}"
        )

        fetched = stored = skipped = 0
        next_delta_token = saved_delta

        for attempt in range(2):
            next_url: Optional[str] = saved_delta if (saved_delta and attempt == 0) else fresh_delta_url
            try:
                while next_url:
                    page = graph_request(
                        "GET",
                        next_url,
                        access_token,
                        http_opener=http_opener,
                        token_refresher=token_refresher,
                        sleep_fn=sleep_fn,
                    )
                    items = page.get("value") or []
                    for item in items:
                        if not isinstance(item, dict):
                            continue
                        remote_id = str(item.get("id") or "").strip()
                        if not remote_id:
                            continue

                        if "@removed" in item:
                            with _lock_ctx(db_lock):
                                store.delete_message_by_remote_id(account_id, remote_id)
                            continue

                        with _lock_ctx(db_lock):
                            existing = store.get_message_by_remote_id(account_id, remote_id)
                        if existing is not None:
                            if "isRead" in item:
                                new_seen = bool(item["isRead"])
                                if bool(existing.get("seen")) != new_seen:
                                    with _lock_ctx(db_lock):
                                        store.set_message_seen_by_id(str(existing["id"]), new_seen)
                            skipped += 1
                            continue

                        att_rows: list[dict] = []
                        if item.get("hasAttachments"):
                            att_rows = _fetch_message_attachments_meta(
                                access_token,
                                remote_id,
                                http_opener=http_opener,
                                token_refresher=token_refresher,
                                sleep_fn=sleep_fn,
                            )

                        parsed = _parse_graph_message(account_id, folder, item, att_rows)
                        uid = graph_message_uid(remote_id)
                        seen = bool(item.get("isRead"))

                        with _lock_ctx(db_lock):
                            target_folder = folder
                            effective_todo = todo_state
                            if folder.upper() == "INBOX" and store.is_sender_blocked(
                                parsed.get("fromAddr", "")
                            ):
                                target_folder = _resolve_junk_folder_name(store, account_id)
                                effective_todo = ""
                            inserted = store.insert_message(
                                account_id=account_id,
                                folder=target_folder,
                                uidvalidity=0,
                                uid=uid,
                                remote_id=remote_id,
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
                        fetched += 1
                        if inserted:
                            stored += 1
                        else:
                            skipped += 1

                    odata_delta = str(page.get("@odata.deltaLink") or "").strip()
                    odata_next = str(page.get("@odata.nextLink") or "").strip()
                    if odata_delta:
                        next_delta_token = odata_delta
                        next_url = None
                    elif odata_next:
                        next_delta_token = odata_next
                        if fetched >= page_size:
                            next_url = None
                        else:
                            next_url = odata_next
                    else:
                        next_url = None
                break
            except GraphGoneError:
                if attempt == 0 and saved_delta:
                    # 410 Gone: delta link expired; clear token and re-sync from scratch.
                    saved_delta = ""
                    next_delta_token = ""
                    with _lock_ctx(db_lock):
                        store.set_sync_state(account_id, folder, delta_token="")
                    continue
                raise
    except MailCoreError as exc:
        _record_sync_error(store, account_id, folder, exc.message, db_lock=db_lock)
        raise

    with _lock_ctx(db_lock):
        if register_todos and todo_state == "":
            store.set_todo_baseline_done(account_id, True)
        store.set_sync_state(
            account_id,
            folder,
            uidvalidity=0,
            last_uid=0,
            delta_token=next_delta_token,
            last_sync_at=_now(),
            status="ok",
            error="",
        )
    return _sync_result(account_id, folder, fetched, stored, skipped, started_at)


def sync_account(
    store: Store,
    account: dict,
    access_token: str,
    folders: Iterable[str],
    limit: int = DEFAULT_LIMIT,
    *,
    db_lock: Any = None,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict:
    """Refresh folder list and sync multiple Graph folders with per-folder error isolation."""
    account_id = str(account["id"])
    target_folders = list(dict.fromkeys(str(f).strip() for f in folders if str(f).strip()))
    if not target_folders:
        target_folders = ["INBOX"]

    folders_changed = False
    try:
        fresh_folders = list_folders(
            access_token,
            http_opener=http_opener,
            token_refresher=token_refresher,
            sleep_fn=sleep_fn,
        )
        with _lock_ctx(db_lock):
            old_names = [str(f.get("name") or "") for f in store.list_folders(account_id)]
            store.replace_folders(account_id, fresh_folders)
            new_names = [str(f.get("name") or "") for f in fresh_folders]
            folders_changed = old_names != new_names
    except MailCoreError as exc:
        _log(f"graph folder refresh skipped for {account_id}: {exc.message}")

    results: list[dict] = []
    for folder in target_folders:
        try:
            res = sync_folder(
                store,
                account,
                access_token,
                folder,
                limit,
                db_lock=db_lock,
                http_opener=http_opener,
                token_refresher=token_refresher,
                sleep_fn=sleep_fn,
            )
            results.append(res)
        except MailCoreError as exc:
            results.append(
                {"accountId": account_id, "folder": folder, "error": exc.message}
            )
    return {
        "accountId": account_id,
        "results": results,
        "foldersChanged": folders_changed,
    }


# -- Historical backfill --------------------------------------------------


def backfill_history(
    store: Store,
    account: dict,
    access_token: str,
    folder: str,
    before: str,
    limit: int = DEFAULT_LIMIT,
    *,
    db_lock: Any = None,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict:
    """Fetch Graph messages older than ``before`` without altering ``delta_token``."""
    account_id = str(account["id"])
    cap = max(1, min(int(limit or DEFAULT_LIMIT), MAX_LIMIT))
    folder_remote_id = resolve_folder_remote_id(
        store,
        account_id,
        folder,
        access_token,
        db_lock=db_lock,
        http_opener=http_opener,
        token_refresher=token_refresher,
        sleep_fn=sleep_fn,
    )
    encoded_fid = urllib.parse.quote(folder_remote_id, safe="")
    filter_expr = urllib.parse.quote(f"receivedDateTime lt {before}", safe="")
    orderby_expr = urllib.parse.quote("receivedDateTime desc", safe="")
    url = (
        f"/me/mailFolders/{encoded_fid}/messages"
        f"?$filter={filter_expr}&$orderby={orderby_expr}&$top={cap}&$select={MESSAGE_SELECT}"
    )

    payload = graph_request(
        "GET",
        url,
        access_token,
        http_opener=http_opener,
        token_refresher=token_refresher,
        sleep_fn=sleep_fn,
    )

    fetched = stored = 0
    for item in payload.get("value") or []:
        if not isinstance(item, dict):
            continue
        remote_id = str(item.get("id") or "").strip()
        if not remote_id:
            continue
        with _lock_ctx(db_lock):
            if store.get_message_by_remote_id(account_id, remote_id) is not None:
                continue
        att_rows: list[dict] = []
        if item.get("hasAttachments"):
            att_rows = _fetch_message_attachments_meta(
                access_token,
                remote_id,
                http_opener=http_opener,
                token_refresher=token_refresher,
                sleep_fn=sleep_fn,
            )
        parsed = _parse_graph_message(account_id, folder, item, att_rows)
        uid = graph_message_uid(remote_id)
        seen = bool(item.get("isRead"))
        with _lock_ctx(db_lock):
            inserted = store.insert_message(
                account_id=account_id,
                folder=folder,
                uidvalidity=0,
                uid=uid,
                remote_id=remote_id,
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
                todo_state="",
            )
        fetched += 1
        if inserted:
            stored += 1

    with _lock_ctx(db_lock):
        oldest = store.oldest_message_date(account_id, folder)
    return {
        "accountId": account_id,
        "folder": folder,
        "before": before,
        "fetched": fetched,
        "stored": stored,
        "oldestDate": oldest,
    }


# -- Remote write operations ----------------------------------------------


def mark_seen_remote(
    access_token: str,
    remote_ids: list[str],
    seen: bool,
    *,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> None:
    """Batch-update ``isRead`` using Microsoft Graph JSON ``/$batch`` (max 20/req)."""
    clean_ids = [str(rid).strip() for rid in remote_ids if str(rid).strip()]
    if not clean_ids:
        return
    for start in range(0, len(clean_ids), BATCH_LIMIT):
        chunk = clean_ids[start : start + BATCH_LIMIT]
        requests_payload = [
            {
                "id": str(idx + 1),
                "method": "PATCH",
                "url": f"/me/messages/{urllib.parse.quote(rid, safe='')}",
                "headers": {"Content-Type": "application/json"},
                "body": {"isRead": bool(seen)},
            }
            for idx, rid in enumerate(chunk)
        ]
        graph_request(
            "POST",
            "/$batch",
            access_token,
            json_body={"requests": requests_payload},
            http_opener=http_opener,
            token_refresher=token_refresher,
            sleep_fn=sleep_fn,
        )


def move_messages_remote(
    access_token: str,
    remote_ids: list[str],
    destination_folder_id: str,
    *,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> None:
    """Move each Graph message to ``destination_folder_id``."""
    dest = str(destination_folder_id or "").strip()
    if not dest:
        raise GraphError("destination folder id is required for Graph move")
    for rid in remote_ids:
        clean_id = str(rid or "").strip()
        if not clean_id:
            continue
        encoded_id = urllib.parse.quote(clean_id, safe="")
        graph_request(
            "POST",
            f"/me/messages/{encoded_id}/move",
            access_token,
            json_body={"destinationId": dest},
            http_opener=http_opener,
            token_refresher=token_refresher,
            sleep_fn=sleep_fn,
        )


def delete_graph(
    store: Store,
    account: dict,
    access_token: str,
    message: dict,
    *,
    permanent: bool = False,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict:
    """Soft-delete (move to ``deleteditems``) or permanently delete one Graph message."""
    remote_id = str(message.get("remoteId") or "").strip()
    if not remote_id:
        raise MailCoreError(INTERNAL, "message row has no Graph remoteId to delete")

    account_id = str(account["id"])
    folder = str(message.get("folder") or "")
    trash_folder = delete_mod.find_trash_folder(store.list_folders(account_id))
    in_trash = bool(
        delete_mod.is_trash_folder(folder)
        or (trash_folder is not None and trash_folder == folder)
    )

    encoded_id = urllib.parse.quote(remote_id, safe="")
    if permanent or in_trash:
        graph_request(
            "DELETE",
            f"/me/messages/{encoded_id}",
            access_token,
            expect_json=False,
            http_opener=http_opener,
            token_refresher=token_refresher,
            sleep_fn=sleep_fn,
        )
        trashed = False
    else:
        graph_request(
            "POST",
            f"/me/messages/{encoded_id}/move",
            access_token,
            json_body={"destinationId": "deleteditems"},
            http_opener=http_opener,
            token_refresher=token_refresher,
            sleep_fn=sleep_fn,
        )
        trashed = True

    delete_mod.delete_local(store, message)
    return {"deleted": True, "trashed": trashed, "localOnly": False}


def restore_graph(
    store: Store,
    account: dict,
    access_token: str,
    message: dict,
    folder: str = "INBOX",
    *,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict:
    """Move a Trash message back to ``folder`` (default ``inbox``) via Graph API."""
    remote_id = str(message.get("remoteId") or "").strip()
    if not remote_id:
        raise MailCoreError(INTERNAL, "message row has no Graph remoteId to restore")
    account_id = str(account["id"])
    dest_id = resolve_folder_remote_id(
        store,
        account_id,
        folder,
        access_token,
        http_opener=http_opener,
        token_refresher=token_refresher,
        sleep_fn=sleep_fn,
    )
    encoded_id = urllib.parse.quote(remote_id, safe="")
    graph_request(
        "POST",
        f"/me/messages/{encoded_id}/move",
        access_token,
        json_body={"destinationId": dest_id},
        http_opener=http_opener,
        token_refresher=token_refresher,
        sleep_fn=sleep_fn,
    )
    delete_mod.delete_local(store, message)
    return {"restored": True, "folder": folder}


# -- Attachments & inline CID hydration -----------------------------------


def download_attachment(
    store: Store,
    data_dir: str | Path,
    attachment: dict,
    account: dict,
    access_token: str,
    *,
    max_bytes: int = attachments_mod.DEFAULT_MAX_BYTES,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict:
    """Download one Microsoft Graph attachment via ``/$value`` and store locally."""
    existing = attachments_mod._already_downloaded(attachment)
    if existing is not None:
        return existing

    declared_size = int(attachment.get("size") or 0)
    if declared_size > max_bytes:
        raise bad_request(
            f"attachment is {declared_size} bytes, larger than maxBytes {max_bytes}"
        )

    msg = store.get_message(str(attachment["messageId"]))
    remote_msg_id = str((msg or {}).get("remoteId") or "").strip()
    att_id = str(attachment.get("partId") or "").strip()
    if not remote_msg_id or not att_id:
        raise GraphError("missing Graph message remoteId or attachment id")

    encoded_mid = urllib.parse.quote(remote_msg_id, safe="")
    encoded_aid = urllib.parse.quote(att_id, safe="")
    data_bytes = graph_request(
        "GET",
        f"/me/messages/{encoded_mid}/attachments/{encoded_aid}/$value",
        access_token,
        expect_json=False,
        http_opener=http_opener,
        token_refresher=token_refresher,
        sleep_fn=sleep_fn,
    )
    if not isinstance(data_bytes, (bytes, bytearray)):
        raise GraphError("Graph attachment download returned unexpected payload")
    data_bytes = bytes(data_bytes)

    if len(data_bytes) > max_bytes:
        raise bad_request(
            f"attachment is {len(data_bytes)} bytes, larger than maxBytes {max_bytes}"
        )

    path = attachments_mod.store_file(
        data_dir,
        str(attachment["messageId"]),
        attachment.get("filename", ""),
        data_bytes,
    )
    digest = hashlib.sha256(data_bytes).hexdigest()
    fetched_at = utc_now()
    store.set_attachment_download(
        str(attachment["id"]),
        local_path=str(path),
        sha256=digest,
        fetched_at=fetched_at,
    )
    return {
        "id": attachment["id"],
        "path": str(path),
        "size": len(data_bytes),
        "sha256": digest,
        "fetchedAt": fetched_at,
    }


def hydrate_inline_images(
    store: Store,
    account: dict,
    access_token: str,
    message: dict,
    *,
    db_lock: Any = None,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict:
    """Resolve ``cid:`` inline images in a Graph message via its attachments."""
    html = str(message.get("html") or "")
    if not html or not mime_parse.has_unresolved_inline_images(html):
        return {"html": html, "resolved": 0}

    remote_msg_id = str(message.get("remoteId") or "").strip()
    if not remote_msg_id:
        return {"html": html, "resolved": 0}

    encoded_mid = urllib.parse.quote(remote_msg_id, safe="")
    payload = graph_request(
        "GET",
        f"/me/messages/{encoded_mid}/attachments",
        access_token,
        http_opener=http_opener,
        token_refresher=token_refresher,
        sleep_fn=sleep_fn,
    )

    cid_to_data_uri: dict[str, str] = {}
    for att in payload.get("value") or []:
        if not isinstance(att, dict):
            continue
        cid_raw = str(att.get("contentId") or "").strip().strip("<>")
        if not cid_raw:
            continue
        if not att.get("isInline") and cid_raw.lower() not in html.lower():
            continue
        content_type = str(att.get("contentType") or "application/octet-stream").split(";", 1)[0].strip()
        if not content_type.lower().startswith("image/"):
            continue
        content_b64 = str(att.get("contentBytes") or "").strip()
        if not content_b64:
            att_id = str(att.get("id") or "").strip()
            if att_id:
                raw = graph_request(
                    "GET",
                    f"/me/messages/{encoded_mid}/attachments/{urllib.parse.quote(att_id, safe='')}/$value",
                    access_token,
                    expect_json=False,
                    http_opener=http_opener,
                    token_refresher=token_refresher,
                    sleep_fn=sleep_fn,
                )
                if raw:
                    content_b64 = base64.b64encode(bytes(raw)).decode("ascii")
        if content_b64:
            cid_to_data_uri[cid_raw.lower()] = f"data:{content_type};base64,{content_b64}"

    if not cid_to_data_uri:
        return {"html": html, "resolved": 0}

    resolved = 0

    def _replace(match: re.Match) -> str:
        nonlocal resolved
        prefix, quote_char, cid = match.group(1), match.group(2), match.group(3)
        key = cid.strip().strip("<>").lower()
        uri = cid_to_data_uri.get(key)
        if not uri:
            return match.group(0)
        resolved += 1
        return f"{prefix}{quote_char}{uri}{quote_char}"

    updated_html = _CID_ATTR_RE.sub(_replace, html)
    if resolved > 0 and updated_html != html:
        with _lock_ctx(db_lock):
            store.update_message_html(str(message["id"]), updated_html)
    return {"html": updated_html, "resolved": resolved}


# -- Outgoing mail (POST /me/sendMail) ------------------------------------


def _graph_recipients(header_value: str) -> list[dict]:
    recipients: list[dict] = []
    for display_name, address in getaddresses([str(header_value or "")]):
        clean_addr = address.strip()
        if not clean_addr:
            continue
        entry: dict[str, Any] = {"address": clean_addr}
        if display_name.strip():
            entry["name"] = display_name.strip()
        recipients.append({"emailAddress": entry})
    return recipients


def send_draft(
    account: dict,
    access_token: str,
    draft: dict,
    *,
    signature_images: Optional[Iterable[dict]] = None,
    http_opener: Optional[GraphHttpOpener] = None,
    token_refresher: Optional[Callable[[], str]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> str:
    """Send a draft via Microsoft Graph ``POST /me/sendMail``; returns ``Message-ID``."""
    from_addr = str(account.get("address") or "").strip()
    if not from_addr:
        raise GraphError("account has no email address")

    to_addr = str(draft.get("to") or "").strip()
    cc_addr = str(draft.get("cc") or "").strip()
    bcc_addr = str(draft.get("bcc") or "").strip()
    if not (_graph_recipients(to_addr) or _graph_recipients(cc_addr) or _graph_recipients(bcc_addr)):
        raise GraphError("draft has no recipients")

    message_id = sender.new_message_id(from_addr)
    calendar_ics = str(draft.get("calendarIcs") or "").strip()
    calendar_method = str(draft.get("calendarMethod") or "").strip()

    # Calendar iMIP invitations/RSVPs require multipart/alternative text/calendar;
    # send via Microsoft Graph's MIME sendMail format so RFC 6047 stays intact.
    if calendar_ics:
        mime_msg, message_id = sender.build_message(
            from_addr=from_addr,
            to_addr=to_addr,
            cc_addr=cc_addr,
            subject=str(draft.get("subject") or ""),
            body=str(draft.get("body") or ""),
            body_html=str(draft.get("bodyHtml") or ""),
            signature_html=str(account.get("signatureHtml") or ""),
            signature_images=signature_images,
            calendar_ics=calendar_ics,
            calendar_method=calendar_method,
            message_id=message_id,
        )
        if bcc_addr:
            mime_msg["Bcc"] = bcc_addr
        encoded_mime = base64.b64encode(mime_msg.as_bytes())
        graph_request(
            "POST",
            "/me/sendMail",
            access_token,
            raw_body=encoded_mime,
            content_type="text/plain",
            expect_json=False,
            http_opener=http_opener,
            token_refresher=token_refresher,
            sleep_fn=sleep_fn,
        )
        return message_id

    body_html = str(draft.get("bodyHtml") or "")
    body_text = str(draft.get("body") or "")
    sig_html = str(account.get("signatureHtml") or "")

    if body_html.strip():
        final_html = body_html
        body_payload = {"contentType": "HTML", "content": final_html}
    else:
        plain_body, composed_html, _ = sender._compose_bodies(body_text, sig_html)
        if composed_html:
            final_html = composed_html
            body_payload = {"contentType": "HTML", "content": final_html}
        else:
            final_html = ""
            body_payload = {"contentType": "Text", "content": plain_body}

    message_payload: dict[str, Any] = {
        "subject": str(draft.get("subject") or ""),
        "body": body_payload,
        "internetMessageId": message_id,
    }
    to_recs = _graph_recipients(to_addr)
    cc_recs = _graph_recipients(cc_addr)
    bcc_recs = _graph_recipients(bcc_addr)
    if to_recs:
        message_payload["toRecipients"] = to_recs
    if cc_recs:
        message_payload["ccRecipients"] = cc_recs
    if bcc_recs:
        message_payload["bccRecipients"] = bcc_recs

    if final_html:
        related = sender._related_images(final_html, signature_images or ())
        if related:
            inline_attachments = []
            for cid, image in related:
                raw_data = image.get("data")
                if not raw_data:
                    continue
                inline_attachments.append(
                    {
                        "@odata.type": "#microsoft.graph.fileAttachment",
                        "name": str(image.get("filename") or f"{cid}.png"),
                        "contentType": str(image.get("mime") or "image/png"),
                        "contentBytes": base64.b64encode(bytes(raw_data)).decode("ascii"),
                        "isInline": True,
                        "contentId": cid,
                    }
                )
            if inline_attachments:
                message_payload["attachments"] = inline_attachments

    graph_request(
        "POST",
        "/me/sendMail",
        access_token,
        json_body={"message": message_payload, "saveToSentItems": True},
        expect_json=False,
        http_opener=http_opener,
        token_refresher=token_refresher,
        sleep_fn=sleep_fn,
    )
    return message_id
