"""Method dispatch for the Mail Core stdio service.

Every method documented in ``docs/IPC_PROTOCOL.md`` v1 lives here.  Handlers
raise :class:`mail_core.protocol.MailCoreError` for expected failures; any
other exception is converted into ``INTERNAL`` (type name only, so neither a
stack trace nor request data can reach stdout).
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
import sqlite3
import sys
import threading
import uuid
from pathlib import Path
from typing import Any, Callable, Optional

from . import (
    attachment_text,
    attachments,
    backup,
    caldav_client,
    calendar_sync,
    crypto,
    delete,
    drafts,
    google_calendar,
    graph_calendar,
    graph_client,
    ical,
    ics_subscription,
    idle,
    imap_client,
    oauth,
    pop3_client,
    sender,
    signature,
    smtp_client,
    summaries,
)
from . import protocol
from . import sync
from .protocol import (
    ALREADY_EXECUTED,
    APPROVAL_EXPIRED,
    APPROVAL_NOT_APPROVED,
    APPROVAL_NOT_FOUND,
    AUTH_EXPIRED,
    BAD_REQUEST,
    CALDAV_ERROR,
    CALENDAR_CONFLICT,
    CREDENTIAL_MISSING,
    GRAPH_ERROR,
    HASH_MISMATCH,
    IMAP_ERROR,
    INTERNAL,
    NOT_FOUND,
    SMTP_ERROR,
    UNKNOWN_METHOD,
    MailCoreError,
    bad_request,
)
from .store import (
    CONTACT_FIELDS,
    DECIDED_BY_VALUES,
    DECIDED_VIA_VALUES,
    DEFAULT_CALENDAR_SOURCE_ID,
    REMOTE_SYNC_CALENDAR_KINDS,
    SUMMARY_CATEGORIES,
    TODO_STATES,
    Store,
    utc_days_ago,
    utc_now,
)

SECURITY_MODES = imap_client.SECURITY_MODES
PROTOCOLS = ("imap", "pop3", "graph")
PROVIDERS = ("custom", "gmail", "microsoft")
AUTH_TYPES = ("password", "oauth2")

GMAIL_IMAP_HOST = "imap.gmail.com"
GMAIL_SMTP_HOST = "smtp.gmail.com"

# Default ports per protocol and security mode: ssl / starttls / none.
PORT_DEFAULTS = {
    "imap": {"ssl": 993, "starttls": 143, "none": 143},
    "pop3": {"ssl": 995, "starttls": 110, "none": 110},
    "graph": {"ssl": 443, "starttls": 443, "none": 443},
    "smtp": {"ssl": 465, "starttls": 587, "none": 25},
}


def _log(message: str) -> None:
    """Diagnostics go to stderr only; stdout is reserved for protocol lines."""
    print(f"[mail-core] {message}", file=sys.stderr, flush=True)


def _require_str(params: dict, key: str) -> str:
    value = params.get(key)
    if value is None:
        raise bad_request(f"missing field: {key}")
    if not isinstance(value, str) or not value.strip():
        raise bad_request(f"field {key} must be a non-empty string")
    return value.strip()


def _optional_str(params: dict, key: str, default: str = "") -> str:
    value = params.get(key, default)
    if value is None:
        return default
    if not isinstance(value, str):
        raise bad_request(f"field {key} must be a string")
    return value


def _optional_bool(params: dict, key: str, default: bool) -> bool:
    value = params.get(key, default)
    if value is None:
        return default
    if not isinstance(value, bool):
        raise bad_request(f"field {key} must be a boolean")
    return value


def _optional_int(
    params: dict,
    key: str,
    default: int,
    *,
    minimum: int = 0,
    maximum: Optional[int] = None,
) -> int:
    """Read a non-negative integer, accepting numeric strings like the ports.

    ``maximum`` clamps instead of failing: the protocol makes ``limit`` a cap.
    """
    value = params.get(key, default)
    if value is None:
        return default
    if isinstance(value, bool):
        raise bad_request(f"field {key} must be an integer")
    if isinstance(value, str) and value.strip().isdigit():
        value = int(value.strip())
    if not isinstance(value, int):
        raise bad_request(f"field {key} must be an integer")
    if value < minimum:
        raise bad_request(f"field {key} must be at least {minimum}")
    if maximum is not None and value > maximum:
        return maximum
    return value


def _optional_port(params: dict, key: str, default: Optional[int]) -> int:
    value = params.get(key, default)
    if value is None:
        if default is None:
            raise bad_request(f"missing field: {key}")
        return default
    if isinstance(value, bool):
        raise bad_request(f"field {key} must be an integer")
    if isinstance(value, str) and value.strip().isdigit():
        value = int(value.strip())
    if not isinstance(value, int):
        raise bad_request(f"field {key} must be an integer")
    if not 1 <= value <= 65535:
        raise bad_request(f"field {key} must be between 1 and 65535")
    return value


def _optional_security(params: dict, key: str, default: str) -> str:
    value = params.get(key, default)
    if value is None:
        return default
    if not isinstance(value, str) or value not in SECURITY_MODES:
        raise bad_request(f"field {key} must be one of: {', '.join(SECURITY_MODES)}")
    return value


def _optional_protocol(params: dict, key: str = "protocol", default: str = "imap") -> str:
    """Receive protocol: ``imap`` or ``pop3``; anything else is ``BAD_REQUEST``."""
    value = params.get(key, default)
    if value is None:
        return default
    if not isinstance(value, str) or value not in PROTOCOLS:
        raise bad_request(f"field {key} must be one of: {', '.join(PROTOCOLS)}")
    return value


def _optional_provider(params: dict, key: str = "provider", default: str = "custom") -> str:
    value = params.get(key, default)
    if value is None or value == "":
        return default
    if not isinstance(value, str):
        raise bad_request(f"field {key} must be a string")
    cleaned = value.strip().lower()
    if cleaned not in PROVIDERS:
        raise bad_request(f"field {key} must be one of: {', '.join(PROVIDERS)}")
    return cleaned


def _optional_auth_type(params: dict, key: str = "authType", default: str = "password") -> str:
    value = params.get(key, default)
    if value is None or value == "":
        return default
    if not isinstance(value, str):
        raise bad_request(f"field {key} must be a string")
    cleaned = value.strip().lower()
    if cleaned not in AUTH_TYPES:
        raise bad_request(f"field {key} must be one of: {', '.join(AUTH_TYPES)}")
    return cleaned


def _optional_id(params: dict, key: str) -> Optional[str]:
    """An id parameter that may be absent but must be a non-empty string."""
    value = params.get(key)
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise bad_request(f"field {key} must be a non-empty string when given")
    return value.strip()


def _optional_choice(
    params: dict, key: str, allowed: tuple[str, ...], default: str = ""
) -> str:
    """Optional enum parameter; the empty string always means "not recorded"."""
    value = params.get(key, default)
    if value is None:
        return default
    choices = "', '".join(("",) + allowed)
    if not isinstance(value, str) or value not in ("",) + allowed:
        raise bad_request(f"field {key} must be one of: '{choices}'")
    return value


def _normalize_email(value: Any) -> str:
    """Lowercase/strip a mailbox address for the contact-session mapping."""
    if not isinstance(value, str) or not value.strip():
        raise bad_request("field email must be a non-empty string")
    return value.strip().lower()


def _require_id_array(params: dict, key: str, *, maximum: int) -> list[str]:
    """A non-empty array of non-empty id strings, capped at ``maximum``."""
    value = params.get(key)
    if not isinstance(value, list) or not value:
        raise bad_request(f"field {key} must be a non-empty array of strings")
    if len(value) > maximum:
        raise bad_request(f"field {key} must contain at most {maximum} ids")
    ids: list[str] = []
    for item in value:
        if not isinstance(item, str) or not item.strip():
            raise bad_request(
                f"field {key} must be an array of non-empty strings"
            )
        ids.append(item.strip())
    return ids


class Service:
    """Owns the data directory, the SQLite store and the method table."""

    def __init__(self, data_dir: str | Path) -> None:
        self.data_dir = Path(data_dir).expanduser().resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / "mail.db"
        # One RLock serialises SQLite access (never held across network I/O for
        # methods in CONCURRENT_METHODS so UI reads stay sub-millisecond).
        self._lock = threading.RLock()
        self._sync_locks_guard = threading.Lock()
        self._account_sync_locks: dict[str, threading.Lock] = {}
        self._calendar_sync_locks: dict[str, threading.Lock] = {}
        self._oauth_refresh_locks: dict[str, threading.Lock] = {}
        self._oauth_http_opener = None
        self._graph_http_opener = None
        self._google_cal_http_opener = None
        self._ics_http_opener = None
        self._oauth_flows = oauth.OAuthFlowManager(http_opener=self._oauth_opener)
        # stdout is shared by responses and IDLE events; every line goes
        # through this lock so concurrent writes never interleave.
        self._write_lock = threading.Lock()
        self._stdout = None
        self.store = Store(self.db_path)
        self.shutdown_requested = False
        self._idle_workers: dict[str, idle.IdleWorker] = {}
        self._methods: dict[str, Callable[[dict], Any]] = {
            "core.handshake": self._handshake,
            "account.list": self._account_list,
            "account.add": self._account_add,
            "account.remove": self._account_remove,
            "account.test": self._account_test,
            "account.updateCredential": self._account_update_credential,
            "account.setSignature": self._account_set_signature,
            "account.addSignatureImage": self._account_add_signature_image,
            "account.listSignatureImages": self._account_list_signature_images,
            "account.getSignatureImage": self._account_get_signature_image,
            "account.deleteSignatureImage": self._account_delete_signature_image,
            "oauth.start": self._oauth_start,
            "oauth.status": self._oauth_status,
            "oauth.cancel": self._oauth_cancel,
            "folder.list": self._folder_list,
            "folder.listAll": self._folder_list_all,
            "folder.refresh": self._folder_refresh,
            "sync.status": self._sync_status,
            "sync.run": self._sync_run,
            "sync.runAccount": self._sync_run_account,
            "sync.reset": self._sync_reset,
            "message.list": self._message_list,
            "message.get": self._message_get,
            "message.hydrateInline": self._message_hydrate_inline,
            "message.search": self._message_search,
            "message.markRead": self._message_mark_read,
            "message.markSeen": self._message_mark_seen,
            "message.markAllRead": self._message_mark_all_read,
            "message.move": self._message_move,
            "message.delete": self._message_delete,
            "message.restore": self._message_restore,
            "todo.list": self._todo_list,
            "todo.set": self._todo_set,
            "summary.save": self._summary_save,
            "summary.list": self._summary_list,
            "summary.delete": self._summary_delete,
            "summary.context": self._summary_context,
            "kbFolder.list": self._kb_folder_list,
            "kbFolder.create": self._kb_folder_create,
            "kbFolder.rename": self._kb_folder_rename,
            "kbFolder.move": self._kb_folder_move,
            "kbFolder.delete": self._kb_folder_delete,
            "kbFolder.assign": self._kb_folder_assign,
            "kbFolder.unassign": self._kb_folder_unassign,
            "kbFolder.clearItems": self._kb_folder_clear_items,
            "thread.list": self._thread_list,
            "thread.get": self._thread_get,
            "history.backfill": self._history_backfill,
            "attachment.list": self._attachment_list,
            "attachment.get": self._attachment_get,
            "attachment.fetch": self._attachment_fetch,
            "attachment.backfill": self._attachment_backfill,
            "attachment.dismiss": self._attachment_dismiss,
            "attachment.text": self._attachment_text,
            "attachment.deleteLocal": self._attachment_delete_local,
            "contact.list": self._contact_list,
            "contact.suggest": self._contact_suggest,
            "contact.add": self._contact_add,
            "contact.update": self._contact_update,
            "contact.remove": self._contact_remove,
            "contactGroup.list": self._contact_group_list,
            "contactGroup.create": self._contact_group_create,
            "contactGroup.delete": self._contact_group_delete,
            "blocklist.list": self._blocklist_list,
            "blocklist.add": self._blocklist_add,
            "blocklist.remove": self._blocklist_remove,
            "contactSession.get": self._contact_session_get,
            "contactSession.set": self._contact_session_set,
            "contactSession.remove": self._contact_session_remove,
            "contactSession.list": self._contact_session_list,
            "template.list": self._template_list,
            "template.get": self._template_get,
            "template.add": self._template_add,
            "template.update": self._template_update,
            "template.remove": self._template_remove,
            "draft.save": self._draft_save,
            "draft.get": self._draft_get,
            "draft.list": self._draft_list,
            "draft.remove": self._draft_remove,
            "draft.sendDirect": self._draft_send_direct,
            "approval.request": self._approval_request,
            "approval.list": self._approval_list,
            "approval.approve": self._approval_approve,
            "approval.reject": self._approval_reject,
            "action.execute": self._action_execute,
            "calendar.sources": self._calendar_sources,
            "calendar.sourceSave": self._calendar_source_save,
            "calendar.sourceDelete": self._calendar_source_delete,
            "calendar.discover": self._calendar_discover,
            "calendar.sync": self._calendar_sync,
            "calendar.resolveConflict": self._calendar_resolve_conflict,
            "calendar.list": self._calendar_list,
            "calendar.get": self._calendar_get,
            "calendar.save": self._calendar_save,
            "calendar.delete": self._calendar_delete,
            "calendar.conflicts": self._calendar_conflicts,
            "calendar.freeBusy": self._calendar_free_busy,
            "calendar.importIcs": self._calendar_import_ics,
            "calendar.exportIcs": self._calendar_export_ics,
            "calendar.invitesForMessage": self._calendar_invites_for_message,
            "calendar.importInvite": self._calendar_import_invite,
            "calendar.rsvpDirect": self._calendar_rsvp_direct,
            "calendar.sendInviteDirect": self._calendar_send_invite_direct,
            "calendar.prepareInviteDraft": self._calendar_prepare_invite_draft,
            "calendar.dueReminders": self._calendar_due_reminders,
            "calendar.snoozeReminder": self._calendar_snooze_reminder,
            "admin.backup": self._admin_backup,
            "admin.backups": self._admin_backups,
            "admin.rebasePaths": self._admin_rebase_paths,
            "admin.cleanup": self._admin_cleanup,
            "idle.start": self._idle_start,
            "idle.stop": self._idle_stop,
            "idle.status": self._idle_status,
            "shutdown": self._shutdown,
        }

    # Network-bound methods that manage ``self._lock`` internally around short
    # SQLite steps only, so ``__main__.serve`` can run them concurrently without
    # stalling local SQLite reads (message.list, message.get, sync.status, ...).
    CONCURRENT_METHODS = frozenset(
        {
            "sync.run",
            "sync.runAccount",
            "folder.refresh",
            "history.backfill",
            "message.hydrateInline",
            "message.markRead",
            "message.markSeen",
            "message.markAllRead",
            "calendar.discover",
            "calendar.sync",
            "calendar.resolveConflict",
            "calendar.invitesForMessage",
            "calendar.rsvpDirect",
            "calendar.sendInviteDirect",
        }
    )

    def _account_sync_lock(self, account_id: str) -> threading.Lock:
        with self._sync_locks_guard:
            lock = self._account_sync_locks.get(account_id)
            if lock is None:
                lock = threading.Lock()
                self._account_sync_locks[account_id] = lock
            return lock

    def _calendar_sync_lock(self, source_id: str) -> threading.Lock:
        with self._sync_locks_guard:
            lock = self._calendar_sync_locks.get(source_id)
            if lock is None:
                lock = threading.Lock()
                self._calendar_sync_locks[source_id] = lock
            return lock

    def _oauth_refresh_lock(self, account_id: str) -> threading.Lock:
        with self._sync_locks_guard:
            lock = self._oauth_refresh_locks.get(account_id)
            if lock is None:
                lock = threading.Lock()
                self._oauth_refresh_locks[account_id] = lock
            return lock

    def _oauth_opener(
        self,
        url: str,
        data: Optional[bytes],
        headers: dict[str, str],
        timeout: float = oauth.DEFAULT_HTTP_TIMEOUT,
    ) -> tuple[int, bytes]:
        opener = self._oauth_http_opener or oauth.default_http_opener
        return opener(url, data, headers, timeout)

    def _graph_token_refresher(self, account_id: str) -> Callable[[], str]:
        def _refresh() -> str:
            with self._lock:
                account = self.store.get_account(account_id)
            if account is None:
                raise MailCoreError(NOT_FOUND, "account not found")
            return oauth.ensure_fresh_access_token(
                self.store,
                account,
                refresh_lock=self._oauth_refresh_lock(account_id),
                db_lock=self._lock,
                force_refresh=True,
                http_opener=self._oauth_http_opener,
            )

        return _refresh

    def _send_draft_for_account(
        self,
        account: dict,
        password: str,
        draft: dict,
        *,
        signature_images: Optional[list[dict]] = None,
    ) -> str:
        if (account.get("protocol") or "imap") == "graph":
            return graph_client.send_draft(
                account,
                password,
                draft,
                signature_images=signature_images,
                http_opener=self._graph_http_opener,
                token_refresher=self._graph_token_refresher(str(account["id"])),
            )
        return sender.send_draft(
            account,
            password,
            draft,
            signature_images=signature_images,
        )

    def close(self) -> None:
        self._oauth_flows.shutdown()
        self._stop_idle_workers(join=True)
        self.store.close()

    # -- output (responses and IDLE events share one lock) -----------------

    def attach_stdout(self, stream) -> None:
        """Bind the protocol stream; ``None`` (tests) drops all output."""
        self._stdout = stream

    def _write_line(self, line: str) -> bool:
        stream = self._stdout
        if stream is None:
            return True
        with self._write_lock:
            try:
                stream.write(line)
                stream.write("\n")
                stream.flush()
                return True
            except (BrokenPipeError, ValueError, OSError):
                return False

    def emit_response(self, response: dict) -> bool:
        """Write one response line; ``False`` means the pipe is gone."""
        return self._write_line(protocol.dumps(response))

    def emit_event(self, payload: dict) -> None:
        """Write one unsolicited event line (never a response envelope)."""
        self._write_line(protocol.dumps(payload))

    def dispatch(self, method: str, params: dict) -> Any:
        """Run one method; returns its ``result`` payload or raises.

        Local DB methods run under ``self._lock``; methods in
        ``CONCURRENT_METHODS`` acquire ``self._lock`` only around short SQLite
        steps so network I/O never blocks UI reads.
        """
        handler = self._methods.get(method)
        if handler is None:
            raise MailCoreError(UNKNOWN_METHOD, f"unknown method: {method}")
        if not isinstance(params, dict):
            raise bad_request("field params must be an object")
        try:
            if method in self.CONCURRENT_METHODS:
                return handler(params)
            with self._lock:
                return handler(params)
        except MailCoreError:
            raise
        except Exception as exc:
            _log(f"method {method} failed: {type(exc).__name__}")
            raise MailCoreError(INTERNAL, type(exc).__name__) from None

    # -- core --------------------------------------------------------------

    def _handshake(self, _params: dict) -> dict:
        return {
            "protocol": protocol.PROTOCOL_VERSION,
            "version": protocol.VERSION,
            "dbPath": str(self.db_path),
            "dataDir": str(self.data_dir),
            "schemaVersion": self.store.schema_version,
        }

    # -- accounts ----------------------------------------------------------

    def _account_list(self, _params: dict) -> dict:
        return {"accounts": self.store.list_accounts()}

    def _account_add(self, params: dict) -> dict:
        address = _require_str(params, "address")
        provider = _optional_provider(params)
        auth_type = _optional_auth_type(params)
        oauth_config = params.get("oauthConfig")
        if oauth_config is not None and not isinstance(oauth_config, dict):
            raise bad_request("field oauthConfig must be an object")

        protocol = _optional_protocol(params)
        if protocol == "graph":
            imap_host = _optional_str(params, "imapHost", "").strip()
            imap_security = _optional_security(params, "imapSecurity", "ssl")
            imap_port = 0
            username = _optional_str(params, "username", "").strip() or address
            display_name = _optional_str(params, "displayName", "")
            smtp_host = ""
            smtp_security = _optional_security(params, "smtpSecurity", "ssl")
            smtp_port = 0
        else:
            if provider == "gmail":
                imap_host = _optional_str(params, "imapHost", "").strip() or GMAIL_IMAP_HOST
            else:
                imap_host = _require_str(params, "imapHost")
            imap_security = _optional_security(params, "imapSecurity", "ssl")
            imap_port = _optional_port(
                params, "imapPort", PORT_DEFAULTS[protocol][imap_security]
            )
            if provider == "gmail":
                username = _optional_str(params, "username", "").strip() or address
            else:
                username = _require_str(params, "username")
            display_name = _optional_str(params, "displayName", "")
            if provider == "gmail":
                smtp_host = _optional_str(params, "smtpHost", "").strip() or GMAIL_SMTP_HOST
            else:
                smtp_host = _optional_str(params, "smtpHost", "")
            smtp_security = _optional_security(params, "smtpSecurity", "ssl")
            smtp_port = _optional_port(
                params, "smtpPort", PORT_DEFAULTS["smtp"][smtp_security]
            )
        enabled = _optional_bool(params, "enabled", True)

        password = params.get("password")
        if password is not None and not isinstance(password, str):
            raise bad_request("field password must be a string")
        if password is not None and provider == "gmail" and auth_type == "password":
            # Google displays 16-character App Passwords in four space-separated groups.
            password = re.sub(r"\s+", "", password)
        if password == "":
            password = None

        password_blob: Optional[str] = None
        if password is not None:
            # Encrypt before anything touches disk; the plaintext is dropped here.
            password_blob = crypto.encrypt_password(password)

        account_id = f"acc_{uuid.uuid4().hex}"
        self.store.add_account(
            account_id=account_id,
            address=address,
            display_name=display_name,
            imap_host=imap_host,
            imap_port=imap_port,
            imap_security=imap_security,
            protocol=protocol,
            provider=provider,
            auth_type=auth_type,
            oauth_config=oauth_config,
            smtp_host=smtp_host,
            smtp_port=smtp_port,
            smtp_security=smtp_security,
            username=username,
            password_blob=password_blob,
            enabled=enabled,
        )
        return {"id": account_id}

    def _account_remove(self, params: dict) -> dict:
        account_id = _require_str(params, "id")
        if not self.store.remove_account(account_id):
            raise MailCoreError(NOT_FOUND, "account not found")
        return {"removed": True}

    def _account_test(self, params: dict) -> dict:
        account_id = _require_str(params, "id")
        account, password = self._account_credentials(account_id)

        receive_protocol = account.get("protocol") or "imap"
        if receive_protocol == "pop3":
            messages = pop3_client.test_connection(
                account["imapHost"],
                account["imapPort"],
                account["imapSecurity"],
                account["username"],
                password,
            )
            result = {"ok": True, "protocol": "pop3", "messages": messages}
        elif receive_protocol == "imap":
            folders = imap_client.test_connection(
                account["imapHost"],
                account["imapPort"],
                account["imapSecurity"],
                account["username"],
                password,
                auth_type=str(account.get("authType") or "password"),
            )
            self.store.replace_folders(account_id, folders)
            result = {"ok": True, "protocol": "imap", "folders": folders}
        elif receive_protocol == "graph":
            folders = graph_client.test_connection(
                password,
                http_opener=self._graph_http_opener,
                token_refresher=self._graph_token_refresher(account_id),
            )
            self.store.replace_folders(account_id, folders)
            result = {"ok": True, "protocol": "graph", "folders": folders}
        else:  # only reachable if a database row was edited by hand
            raise MailCoreError(
                IMAP_ERROR, f"unsupported receive protocol: {receive_protocol!r}"
            )

        # SMTP is optional and never fails the overall test: a working
        # incoming-server probe is what ``ok: true`` means.
        if receive_protocol != "graph" and account.get("smtpHost"):
            result["smtp"] = smtp_client.check_connection(
                account["smtpHost"],
                account["smtpPort"],
                account["smtpSecurity"],
            )
        return result

    def _account_update_credential(self, params: dict) -> dict:
        """Replace one account's password, re-encrypted with DPAPI.

        The plaintext is used only to build the blob; it is never logged,
        returned or written in the clear.  An auth-failed IDLE worker can be
        restarted with ``idle.start`` after this call.
        """
        account_id = _require_str(params, "id")
        password = params.get("password")
        if not isinstance(password, str) or not password.strip():
            raise bad_request("field password must be a non-empty string")
        existing = self.store.get_account(account_id)
        if existing is None:
            raise MailCoreError(NOT_FOUND, "account not found")
        if existing.get("provider") == "gmail" and (existing.get("authType") or "password") == "password":
            password = re.sub(r"\s+", "", password)
            if not password:
                raise bad_request("field password must be a non-empty string")

        password_blob = crypto.encrypt_password(password)
        updated_at = self.store.set_credential(account_id, password_blob)
        if updated_at is None:
            raise MailCoreError(NOT_FOUND, "account not found")
        return {"id": account_id, "updatedAt": updated_at}

    # -- OAuth 2.0 loopback PKCE flows -------------------------------------

    def _oauth_start(self, params: dict) -> dict:
        account_id = _optional_id(params, "accountId")
        raw_provider = _optional_str(params, "provider", "").strip()
        client_id = _optional_str(params, "clientId", "").strip()
        client_secret = _optional_str(params, "clientSecret", "").strip()
        tenant_id = _optional_str(params, "tenantId", "").strip()
        login_hint = _optional_str(params, "loginHint", "").strip()
        display_name = _optional_str(params, "displayName", "").strip()
        timeout_seconds = _optional_int(
            params,
            "timeoutSeconds",
            int(oauth.DEFAULT_FLOW_TIMEOUT),
            minimum=10,
            maximum=900,
        )

        if account_id is not None:
            existing = self.store.get_account(account_id)
            if existing is None:
                raise MailCoreError(NOT_FOUND, "account not found")
            existing_cfg = dict(existing.get("oauthConfig") or {})
            if not raw_provider:
                raw_provider = str(
                    existing_cfg.get("provider") or existing.get("provider") or ""
                ).strip()
            if not client_id:
                client_id = str(existing_cfg.get("clientId") or "").strip()
            if not tenant_id:
                tenant_id = str(existing_cfg.get("tenantId") or "common").strip() or "common"
            if not login_hint:
                login_hint = str(existing.get("address") or "").strip()
            if not client_secret and (existing.get("authType") or "password") == "oauth2":
                old_blob = self.store.get_credential(account_id)
                if old_blob:
                    try:
                        old_bundle = oauth.decrypt_token_bundle(old_blob)
                        client_secret = str(old_bundle.get("clientSecret") or "").strip()
                    except Exception:
                        pass

        if not raw_provider:
            raise bad_request("missing field: provider")
        if not client_id:
            raise bad_request("missing field: clientId")

        canonical_provider = oauth.normalize_provider(raw_provider)
        eff_tenant_id = tenant_id or "common"

        def _on_complete(completed: dict) -> dict:
            tokens = dict(completed.get("tokens") or {})
            oauth_cfg = dict(completed.get("oauthConfig") or {})
            email = str(completed.get("email") or "").strip()
            profile_name = str(completed.get("displayName") or "").strip()
            target_account_id = completed.get("accountId")

            if target_account_id:
                with self._lock:
                    existing_acc = self.store.get_account(target_account_id)
                    if existing_acc is None:
                        raise MailCoreError(NOT_FOUND, "account not found")
                    if not tokens.get("refreshToken"):
                        old_blob = self.store.get_credential(target_account_id)
                        if old_blob:
                            try:
                                old_bundle = oauth.decrypt_token_bundle(old_blob)
                                if old_bundle.get("refreshToken"):
                                    tokens["refreshToken"] = old_bundle["refreshToken"]
                            except Exception:
                                pass
                    password_blob = oauth.encrypt_token_bundle(tokens)
                    updated_at = self.store.update_account_auth(
                        target_account_id,
                        auth_type="oauth2",
                        oauth_config=oauth_cfg,
                        password_blob=password_blob,
                    )
                    if updated_at is None:
                        raise MailCoreError(NOT_FOUND, "account not found")
                    if (existing_acc.get("protocol") or "imap") == "imap":
                        worker = self._idle_workers.pop(target_account_id, None)
                        if worker is not None:
                            worker.stop(join=False)
                            try:
                                self._idle_start({"accountId": target_account_id})
                            except Exception as exc:
                                _log(
                                    f"oauth reauth idle restart failed for {target_account_id}: "
                                    f"{type(exc).__name__}"
                                )
                    return {
                        "accountId": target_account_id,
                        "address": existing_acc["address"],
                        "displayName": existing_acc.get("displayName") or profile_name,
                        "provider": existing_acc.get("provider")
                        or ("gmail" if canonical_provider == "google" else "microsoft"),
                        "protocol": existing_acc.get("protocol") or "imap",
                        "authType": "oauth2",
                        "reauthorized": True,
                    }

            if not email:
                raise oauth.OAuthError("OAuth profile did not return an email address")

            final_display_name = display_name or profile_name
            new_account_id = f"acc_{uuid.uuid4().hex}"
            password_blob = oauth.encrypt_token_bundle(tokens)

            if canonical_provider == "google":
                acc_protocol = "imap"
                acc_provider = "gmail"
                imap_host = GMAIL_IMAP_HOST
                imap_port = 993
                imap_security = "ssl"
                smtp_host = GMAIL_SMTP_HOST
                smtp_port = 465
                smtp_security = "ssl"
            else:
                acc_protocol = "graph"
                acc_provider = "microsoft"
                imap_host = ""
                imap_port = 0
                imap_security = "ssl"
                smtp_host = ""
                smtp_port = 0
                smtp_security = "ssl"

            with self._lock:
                self.store.add_account(
                    account_id=new_account_id,
                    address=email,
                    display_name=final_display_name,
                    protocol=acc_protocol,
                    provider=acc_provider,
                    auth_type="oauth2",
                    oauth_config=oauth_cfg,
                    imap_host=imap_host,
                    imap_port=imap_port,
                    imap_security=imap_security,
                    smtp_host=smtp_host,
                    smtp_port=smtp_port,
                    smtp_security=smtp_security,
                    username=email,
                    password_blob=password_blob,
                    enabled=True,
                )
            return {
                "accountId": new_account_id,
                "address": email,
                "displayName": final_display_name,
                "provider": acc_provider,
                "protocol": acc_protocol,
                "authType": "oauth2",
                "reauthorized": False,
            }

        return self._oauth_flows.start_flow(
            canonical_provider,
            client_id=client_id,
            client_secret=client_secret,
            tenant_id=eff_tenant_id,
            account_id=account_id,
            login_hint=login_hint,
            timeout_seconds=float(timeout_seconds),
            on_complete=_on_complete,
        )

    def _oauth_status(self, params: dict) -> dict:
        flow_id = _require_str(params, "flowId")
        status = self._oauth_flows.get_status(flow_id)
        if status is None:
            raise MailCoreError(NOT_FOUND, "oauth flow not found")
        return status

    def _oauth_cancel(self, params: dict) -> dict:
        flow_id = _require_str(params, "flowId")
        if not self._oauth_flows.cancel_flow(flow_id):
            raise MailCoreError(NOT_FOUND, "oauth flow not found")
        return {"flowId": flow_id, "cancelled": True}

    def _account_set_signature(self, params: dict) -> dict:
        """Store a sanitised HTML signature (empty string clears it)."""
        account_id = _require_str(params, "accountId")
        html = params.get("html")
        if not isinstance(html, str):
            raise bad_request("field html must be a string")
        if len(html) > signature.MAX_SIGNATURE_CHARS:
            raise bad_request(
                "field html must be at most "
                f"{signature.MAX_SIGNATURE_CHARS} characters"
            )
        if self.store.get_account(account_id) is None:
            raise MailCoreError(NOT_FOUND, "account not found")

        cleaned = signature.sanitize_html(html)
        if not self.store.set_account_signature(account_id, cleaned):
            raise MailCoreError(NOT_FOUND, "account not found")
        return {"accountId": account_id, "signatureHtml": cleaned}

    # -- signature images --------------------------------------------------

    @staticmethod
    def _signature_image_item(image: dict) -> dict:
        return {
            "id": image["id"],
            "cid": f"sig_{image['id']}",
            "filename": image["filename"],
            "mime": image["mime"],
            "size": int(image["size"]),
        }

    def _signature_images_dir(self) -> Path:
        return self.data_dir / "signature-images"

    def _account_add_signature_image(self, params: dict) -> dict:
        """Store one signature image; same account + sha reuses the record."""
        account_id = _require_str(params, "accountId")
        filename = _require_str(params, "filename")
        encoded = params.get("contentBase64")
        if not isinstance(encoded, str) or not encoded.strip():
            raise bad_request("field contentBase64 must be a non-empty string")
        if self.store.get_account(account_id) is None:
            raise MailCoreError(NOT_FOUND, "account not found")

        try:
            data = base64.b64decode(encoded, validate=True)
        except (binascii.Error, ValueError):
            raise bad_request("field contentBase64 must be valid base64") from None
        if len(data) > signature.MAX_IMAGE_BYTES:
            raise bad_request(
                f"image must be at most {signature.MAX_IMAGE_BYTES // 1024} KB"
            )
        detected = signature.detect_image_mime(data)
        if detected is None:
            raise bad_request(
                "unsupported image type (only png/jpeg/gif/webp are accepted)"
            )
        mime, extension = detected
        digest = hashlib.sha256(data).hexdigest()

        existing = self.store.get_signature_image_by_sha(account_id, digest)
        if existing is not None:
            path = Path(existing["path"])
            if not path.is_file():
                try:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(data)
                except OSError:
                    pass
            return self._signature_image_item(existing)

        image_id = uuid.uuid4().hex
        directory = self._signature_images_dir()
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / f"{image_id}.{extension}"
        try:
            path.write_bytes(data)
        except OSError as exc:
            raise bad_request(
                f"could not store the signature image: {type(exc).__name__}"
            ) from None
        image = self.store.add_signature_image(
            account_id=account_id,
            filename=filename,
            mime=mime,
            size=len(data),
            sha256=digest,
            path=str(path),
            image_id=image_id,
        )
        return self._signature_image_item(image)

    def _account_list_signature_images(self, params: dict) -> dict:
        account_id = _require_str(params, "accountId")
        if self.store.get_account(account_id) is None:
            raise MailCoreError(NOT_FOUND, "account not found")
        return {
            "images": [
                self._signature_image_item(image)
                for image in self.store.list_signature_images(account_id)
            ]
        }

    def _account_get_signature_image(self, params: dict) -> dict:
        image_id = _require_str(params, "id")
        image = self.store.get_signature_image(image_id)
        if image is None:
            raise MailCoreError(NOT_FOUND, "signature image not found")
        try:
            data = Path(image["path"]).read_bytes()
        except OSError:
            raise MailCoreError(
                NOT_FOUND, "signature image file is missing"
            ) from None
        return {
            "id": image["id"],
            "filename": image["filename"],
            "mime": image["mime"],
            "contentBase64": base64.b64encode(data).decode("ascii"),
        }

    def _account_delete_signature_image(self, params: dict) -> dict:
        image_id = _require_str(params, "id")
        image = self.store.delete_signature_image(image_id)
        if image is None:
            raise MailCoreError(NOT_FOUND, "signature image not found")
        root = self._signature_images_dir().resolve()
        try:
            target = Path(image["path"]).resolve()
            target.relative_to(root)
        except (OSError, ValueError):
            target = None
        if target is not None and target.is_file():
            try:
                target.unlink()
            except OSError:
                pass
        return {"deleted": True, "id": image_id}

    def _signature_images_for_send(self, account_id: str) -> list[dict]:
        """Load the bytes of every stored image for the sender (missing skipped)."""
        images: list[dict] = []
        for image in self.store.list_signature_images(account_id):
            path = Path(image["path"])
            if not path.is_file():
                continue
            try:
                data = path.read_bytes()
            except OSError:
                continue
            images.append(
                {
                    "cid": f"sig_{image['id']}",
                    "mime": image["mime"],
                    "filename": image["filename"],
                    "data": data,
                }
            )
        return images

    # -- folders -----------------------------------------------------------

    def _folder_list(self, params: dict) -> dict:
        """Read the cached folder list of one account (no network access).

        The list is filled by ``account.test``, ``sync.runAccount``, or
        ``folder.refresh``; an account that has never been synced simply has
        no rows yet, which is an empty list rather than an error.  Names are
        stored decoded, so callers can match ``已发送`` directly.
        """
        account_id = _require_str(params, "accountId")
        if self.store.get_account(account_id) is None:
            raise MailCoreError(NOT_FOUND, "account not found")
        return {"folders": self.store.list_folders(account_id)}

    def _folder_list_all(self, _params: dict) -> dict:
        """Read cached folder lists for all accounts (no network access)."""
        return {"foldersByAccount": self.store.list_all_folders()}

    def _folder_refresh(self, params: dict) -> dict:
        """Fetch the latest folder list from IMAP (or default INBOX for POP3) and cache it."""
        account_id = _require_str(params, "accountId")
        with self._lock:
            account = self.store.get_account(account_id)
            if account is None:
                raise MailCoreError(NOT_FOUND, "account not found")
            protocol = (account.get("protocol") or "imap").lower()
            if protocol == "pop3":
                folders = [{"name": "INBOX", "delimiter": "", "flags": []}]
                self.store.replace_folders(account_id, folders)
                return {"accountId": account_id, "folders": self.store.list_folders(account_id)}
            account, password = self._account_credentials(account_id)
        if protocol == "graph":
            folders = graph_client.list_folders(
                password,
                http_opener=self._graph_http_opener,
                token_refresher=self._graph_token_refresher(account_id),
            )
        else:
            folders = imap_client.test_connection(
                account["imapHost"],
                int(account["imapPort"]),
                account["imapSecurity"],
                account["username"],
                password,
                auth_type=str(account.get("authType") or "password"),
            )
        with self._lock:
            self.store.replace_folders(account_id, folders)
            cached = self.store.list_folders(account_id)
        return {"accountId": account_id, "folders": cached}

    # -- sync --------------------------------------------------------------

    def _sync_status(self, _params: dict) -> dict:
        counters = {
            "accounts": self.store.count_accounts(),
            "messages": self.store.count_messages(),
            "unread": self.store.count_unread_messages(),
            "unreadByAccount": self.store.count_unread_by_account(),
            "unreadByFolder": self.store.count_unread_by_folder(),
            # Drafts that have not been sent yet, and undecided approvals.
            "drafts": self.store.count_drafts(),
            "pendingApprovals": self.store.count_pending_approvals(),
            # AI tasks arrive with a later phase; there is no table for them.
            "pendingAi": 0,
        }
        return {
            "counters": counters,
            "foldersByAccount": self.store.list_all_folders(),
            "lastSyncAt": self.store.latest_sync_at(),
        }

    def _account_credentials(
        self, account_id: str, *, force_refresh: bool = False
    ) -> tuple[dict, str]:
        """Resolve an account and its decrypted password or fresh OAuth2 access token."""
        account = self.store.get_account(account_id)
        if account is None:
            raise MailCoreError(NOT_FOUND, "account not found")

        if (account.get("authType") or "password") == "oauth2":
            token = oauth.ensure_fresh_access_token(
                self.store,
                account,
                refresh_lock=self._oauth_refresh_lock(account_id),
                db_lock=self._lock,
                force_refresh=force_refresh,
                http_opener=self._oauth_http_opener,
            )
            return account, token

        blob = self.store.get_credential(account_id)
        if not blob:
            raise MailCoreError(
                CREDENTIAL_MISSING, "no credential stored for this account"
            )
        try:
            return account, crypto.decrypt_password(blob)
        except MailCoreError:
            raise MailCoreError(
                CREDENTIAL_MISSING, "stored credential could not be decrypted"
            ) from None

    def _sync_run(self, params: dict) -> dict:
        account_id = _require_str(params, "accountId")
        folder = _optional_str(params, "folder", sync.DEFAULT_FOLDER) or ""
        if not folder.strip():
            raise bad_request("field folder must be a non-empty string")
        limit = _optional_int(
            params, "limit", sync.DEFAULT_LIMIT, minimum=1, maximum=sync.MAX_LIMIT
        )

        # ``mode: "backfill"`` is the same operation as ``history.backfill``;
        # it lives here too so callers did not have to learn two entry points.
        mode = _optional_str(params, "mode", "")
        if mode:
            if mode != "backfill":
                raise bad_request("field mode must be 'backfill' when given")
            before = sync.normalize_before(_require_str(params, "before"))
            with self._account_sync_lock(account_id):
                with self._lock:
                    account, password = self._account_credentials(account_id)
                return sync.backfill_history(
                    self.store,
                    account,
                    password,
                    folder.strip(),
                    before,
                    limit,
                    db_lock=self._lock,
                    graph_http_opener=self._graph_http_opener,
                    token_refresher=self._graph_token_refresher(account_id),
                )

        with self._account_sync_lock(account_id):
            with self._lock:
                account, password = self._account_credentials(account_id)
            return sync.run_sync(
                self.store,
                account,
                password,
                folder.strip(),
                limit,
                db_lock=self._lock,
                graph_http_opener=self._graph_http_opener,
                token_refresher=self._graph_token_refresher(account_id),
            )

    def _sync_run_account(self, params: dict) -> dict:
        """Sync multiple folders of one account on a single warm IMAP session."""
        account_id = _require_str(params, "accountId")
        raw_folders = params.get("folders")
        if raw_folders is None:
            folders = [sync.DEFAULT_FOLDER]
        elif isinstance(raw_folders, list):
            folders = [
                item.strip()
                for item in raw_folders
                if isinstance(item, str) and item.strip()
            ]
            if not folders:
                raise bad_request("field folders must contain at least one folder")
        else:
            raise bad_request("field folders must be an array of strings")
        limit = _optional_int(
            params, "limit", sync.DEFAULT_LIMIT, minimum=1, maximum=sync.MAX_LIMIT
        )

        with self._account_sync_lock(account_id):
            with self._lock:
                account, password = self._account_credentials(account_id)
            return sync.run_account_sync(
                self.store,
                account,
                password,
                folders,
                limit,
                db_lock=self._lock,
                graph_http_opener=self._graph_http_opener,
                token_refresher=self._graph_token_refresher(account_id),
            )

    def _sync_reset(self, params: dict) -> dict:
        """Drop the local copy of one folder and restart its cursor.

        Used when the local index is out of sync with the server (for example
        after changing the sync window): the next ``sync.run`` refetches from
        scratch instead of resuming from a cursor that skipped messages.
        """
        account_id = _require_str(params, "accountId")
        folder = _optional_str(params, "folder", sync.DEFAULT_FOLDER) or ""
        if not folder.strip():
            raise bad_request("field folder must be a non-empty string")

        account = self.store.get_account(account_id)
        if account is None:
            raise MailCoreError(NOT_FOUND, "account not found")

        folder = folder.strip()
        removed = self.store.delete_messages(account_id, folder)
        self.store.set_sync_state(
            account_id,
            folder,
            uidvalidity=0,
            last_uid=0,
            delta_token="",
            status="idle",
            error="",
        )
        return {"accountId": account_id, "folder": folder, "removed": removed}

    def _history_backfill(self, params: dict) -> dict:
        """Fetch mail older than ``before`` that is not indexed yet.

        Idempotent by UID: a second call with the same arguments stores
        nothing.  The forward sync cursor is left untouched.
        """
        account_id = _require_str(params, "accountId")
        folder = _optional_str(params, "folder", sync.DEFAULT_FOLDER) or ""
        if not folder.strip():
            raise bad_request("field folder must be a non-empty string")
        before = sync.normalize_before(_require_str(params, "before"))
        limit = _optional_int(
            params, "limit", sync.DEFAULT_LIMIT, minimum=1, maximum=sync.MAX_LIMIT
        )

        with self._account_sync_lock(account_id):
            with self._lock:
                account, password = self._account_credentials(account_id)
            return sync.backfill_history(
                self.store,
                account,
                password,
                folder.strip(),
                before,
                limit,
                db_lock=self._lock,
                graph_http_opener=self._graph_http_opener,
                token_refresher=self._graph_token_refresher(account_id),
            )

    # -- messages ----------------------------------------------------------

    def _message_list(self, params: dict) -> dict:
        account_id = params.get("accountId")
        if account_id is not None:
            if not isinstance(account_id, str) or not account_id.strip():
                raise bad_request(
                    "field accountId must be a non-empty string when given"
                )
            account_id = account_id.strip()

        folder = params.get("folder")
        if folder is not None:
            if not isinstance(folder, str) or not folder.strip():
                raise bad_request("field folder must be a non-empty string when given")
            folder = folder.strip()

        unread_only = _optional_bool(params, "unreadOnly", False)
        limit = _optional_int(params, "limit", 50, minimum=1, maximum=500)
        offset = _optional_int(params, "offset", 0, minimum=0)

        total, messages = self.store.list_messages(
            account_id=account_id,
            folder=folder,
            unread_only=unread_only,
            limit=limit,
            offset=offset,
        )
        unread = (
            total
            if unread_only
            else self.store.count_unread_messages(folder=folder, account_id=account_id)
        )
        return {"total": total, "unread": unread, "messages": messages}

    def _message_get(self, params: dict) -> dict:
        message_id = _require_str(params, "id")
        message = self.store.get_message(message_id)
        if message is None:
            raise MailCoreError(NOT_FOUND, "message not found")
        return message

    def _message_hydrate_inline(self, params: dict) -> dict:
        """Resolve unresolved ``cid:`` inline images for one cached message."""
        message_id = _require_str(params, "id")
        with self._lock:
            message = self.store.get_message(message_id)
            if message is None:
                raise MailCoreError(NOT_FOUND, "message not found")
            html = str(message.get("html") or "")
            if not html or "cid:" not in html.lower():
                return {"html": html, "resolved": 0}
            account, password = self._account_credentials(message["accountId"])

        return sync.hydrate_inline_images(
            self.store,
            account,
            password,
            message,
            db_lock=self._lock,
            graph_http_opener=self._graph_http_opener,
            token_refresher=self._graph_token_refresher(message["accountId"]),
        )

    def _message_search(self, params: dict) -> dict:
        """Full-text search over the local index (see ``message.search``).

        ``query`` is free text: the store quotes every whitespace-separated
        term so FTS5 operators in the input are literal text, never syntax.
        """
        query = params.get("query")
        if not isinstance(query, str) or not query.strip():
            raise bad_request("field query must be a non-empty string")
        limit = _optional_int(params, "limit", 50, minimum=1, maximum=200)
        offset = _optional_int(params, "offset", 0, minimum=0)

        total, messages = self.store.search_messages(
            query.strip(), limit=limit, offset=offset
        )
        return {"total": total, "messages": messages}

    def _message_mark_read(self, params: dict) -> dict:
        """Mark one message read locally, then best-effort on the IMAP server.

        The local flag is written first; a missing credential, network error or
        rejected STORE is only logged and reported as ``remote: false``, never
        as a failed call.  POP3 has no flag to update.
        """
        message_id = _require_str(params, "id")
        creds = None
        with self._lock:
            message = self.store.get_message(message_id)
            if message is None:
                raise MailCoreError(NOT_FOUND, "message not found")

            self.store.mark_message_seen(message_id)
            account = self.store.get_account(message["accountId"])
            if account is not None and (account.get("protocol") or "imap") in ("imap", "graph"):
                try:
                    creds = self._account_credentials(message["accountId"])
                except Exception as exc:
                    _log(
                        "message.markRead remote failed for "
                        f"{message['accountId']}: {type(exc).__name__}"
                    )

        remote = False
        if creds is not None:
            account, password = creds
            try:
                if (account.get("protocol") or "imap") == "graph":
                    remote_id = str(message.get("remoteId") or "").strip()
                    if remote_id:
                        graph_client.mark_seen_remote(
                            password,
                            [remote_id],
                            True,
                            http_opener=self._graph_http_opener,
                            token_refresher=self._graph_token_refresher(message["accountId"]),
                        )
                        remote = True
                else:
                    sync.mark_read_remote(
                        account,
                        password,
                        str(message.get("folder") or sync.DEFAULT_FOLDER),
                        int(message["uid"]),
                    )
                    remote = True
            except Exception as exc:
                _log(
                    "message.markRead remote failed for "
                    f"{message['accountId']}: {type(exc).__name__}"
                )
        return {"seen": True, "remote": remote}

    def _message_mark_seen(self, params: dict) -> dict:
        """Batch-set the local read flag, then notify each IMAP/Graph server group.

        Unknown ids are counted as ``skipped``.  Local writes happen first and
        the remote update is best-effort: a group that fails only logs and
        turns ``remote`` off, the call itself still succeeds.
        """
        ids = _require_id_array(params, "ids", maximum=500)
        seen = params.get("seen")
        if not isinstance(seen, bool):
            raise bad_request("field seen must be a boolean")

        updated = 0
        skipped = 0
        imap_groups: dict[tuple[str, str], list[int]] = {}
        graph_groups: dict[str, list[str]] = {}
        account_creds: dict[str, tuple[dict, str]] = {}
        with self._lock:
            for message_id in dict.fromkeys(ids):
                message = self.store.get_message(message_id)
                if message is None:
                    skipped += 1
                    continue
                updated += 1
                self.store.set_message_seen_by_id(message_id, seen)

                account_id = message["accountId"]
                account = self.store.get_account(account_id)
                if account is None:
                    continue
                acc_proto = account.get("protocol") or "imap"
                if acc_proto == "imap":
                    key = (account_id, str(message.get("folder") or sync.DEFAULT_FOLDER))
                    imap_groups.setdefault(key, []).append(int(message["uid"]))
                elif acc_proto == "graph":
                    rid = str(message.get("remoteId") or "").strip()
                    if rid:
                        graph_groups.setdefault(account_id, []).append(rid)
            all_aids = {aid for aid, _ in imap_groups} | set(graph_groups)
            for account_id in all_aids:
                try:
                    account_creds[account_id] = self._account_credentials(account_id)
                except Exception as exc:
                    _log(
                        "message.markSeen remote failed for "
                        f"{account_id}: {type(exc).__name__}"
                    )

        remote = False
        for (account_id, folder), uids in imap_groups.items():
            creds = account_creds.get(account_id)
            if creds is None:
                continue
            account, password = creds
            try:
                sync.mark_seen_remote(account, password, folder, uids, seen)
                remote = True
            except Exception as exc:
                _log(
                    "message.markSeen remote failed for "
                    f"{account_id}/{folder}: {type(exc).__name__}"
                )
        for account_id, remote_ids in graph_groups.items():
            creds = account_creds.get(account_id)
            if creds is None:
                continue
            _account, password = creds
            try:
                graph_client.mark_seen_remote(
                    password,
                    remote_ids,
                    seen,
                    http_opener=self._graph_http_opener,
                    token_refresher=self._graph_token_refresher(account_id),
                )
                remote = True
            except Exception as exc:
                _log(
                    "message.markSeen remote failed for "
                    f"{account_id}: {type(exc).__name__}"
                )
        return {"updated": updated, "skipped": skipped, "remote": remote}

    def _message_mark_all_read(self, params: dict) -> dict:
        """Mark every unread message in ``folder`` (default ``INBOX``) as read."""
        folder = params.get("folder")
        if folder is None:
            folder = sync.DEFAULT_FOLDER
        else:
            if not isinstance(folder, str) or not folder.strip():
                raise bad_request("field folder must be a non-empty string when given")
            folder = folder.strip()

        account_id = params.get("accountId")
        if account_id is not None:
            if not isinstance(account_id, str) or not account_id.strip():
                raise bad_request(
                    "field accountId must be a non-empty string when given"
                )
            account_id = account_id.strip()

        imap_groups: dict[tuple[str, str], list[int]] = {}
        graph_msg_ids: dict[str, list[str]] = {}
        graph_groups: dict[str, list[str]] = {}
        account_creds: dict[str, tuple[dict, str]] = {}
        with self._lock:
            unread_rows = self.store.list_unread_messages(
                folder=folder, account_id=account_id
            )
            updated = self.store.mark_all_seen(folder=folder, account_id=account_id)
            for row in unread_rows:
                aid = row["accountId"]
                account = self.store.get_account(aid)
                if account is None:
                    continue
                acc_proto = account.get("protocol") or "imap"
                if acc_proto == "imap":
                    key = (aid, str(row.get("folder") or sync.DEFAULT_FOLDER))
                    imap_groups.setdefault(key, []).append(int(row["uid"]))
                elif acc_proto == "graph":
                    graph_msg_ids.setdefault(aid, []).append(str(row["id"]))
            for aid, mids in graph_msg_ids.items():
                rid_map = self.store.get_message_remote_ids(mids)
                rids = [rid for rid in rid_map.values() if rid]
                if rids:
                    graph_groups[aid] = rids
            all_aids = {aid for aid, _ in imap_groups} | set(graph_groups)
            for aid in all_aids:
                try:
                    account_creds[aid] = self._account_credentials(aid)
                except Exception as exc:
                    _log(
                        "message.markAllRead remote failed for "
                        f"{aid}: {type(exc).__name__}"
                    )

        remote = False
        for (aid, fldr), uids in imap_groups.items():
            creds = account_creds.get(aid)
            if creds is None:
                continue
            account, password = creds
            try:
                for start in range(0, len(uids), 200):
                    sync.mark_seen_remote(
                        account, password, fldr, uids[start : start + 200], True
                    )
                remote = True
            except Exception as exc:
                _log(
                    "message.markAllRead remote failed for "
                    f"{aid}/{fldr}: {type(exc).__name__}"
                )
        for aid, rids in graph_groups.items():
            creds = account_creds.get(aid)
            if creds is None:
                continue
            _account, password = creds
            try:
                graph_client.mark_seen_remote(
                    password,
                    rids,
                    True,
                    http_opener=self._graph_http_opener,
                    token_refresher=self._graph_token_refresher(aid),
                )
                remote = True
            except Exception as exc:
                _log(
                    "message.markAllRead remote failed for "
                    f"{aid}: {type(exc).__name__}"
                )
        return {"updated": updated, "remote": remote}

    def _message_move(self, params: dict) -> dict:
        """Move messages to another folder (IMAP / Graph, per-account groups).

        The local row is deleted only after the server-side move succeeded;
        the target folder will re-index the mail on its next sync.  POP3 mail
        cannot be moved server-side and is reported as ``skipped``.
        """
        ids = _require_id_array(params, "ids", maximum=500)
        target = _require_str(params, "folder")

        skipped = 0
        groups: dict[tuple[str, str], list[dict]] = {}
        for message_id in dict.fromkeys(ids):
            message = self.store.get_message(message_id)
            if message is None:
                skipped += 1
                continue
            account_id = message["accountId"]
            account = self.store.get_account(account_id)
            if account is None or (account.get("protocol") or "imap") not in ("imap", "graph"):
                skipped += 1
                continue
            key = (account_id, str(message.get("folder") or sync.DEFAULT_FOLDER))
            groups.setdefault(key, []).append(message)

        moved = 0
        failed = 0
        errors: list[dict] = []
        for (account_id, source), items in groups.items():
            try:
                account, password = self._account_credentials(account_id)
                if (account.get("protocol") or "imap") == "graph":
                    dest_id = graph_client.resolve_folder_remote_id(
                        self.store,
                        account_id,
                        target,
                        password,
                        db_lock=self._lock,
                        http_opener=self._graph_http_opener,
                        token_refresher=self._graph_token_refresher(account_id),
                    )
                    remote_ids = [
                        str(item.get("remoteId") or "").strip()
                        for item in items
                        if str(item.get("remoteId") or "").strip()
                    ]
                    if len(remote_ids) != len(items):
                        raise graph_client.GraphError("message missing Graph remoteId")
                    graph_client.move_messages_remote(
                        password,
                        remote_ids,
                        dest_id,
                        http_opener=self._graph_http_opener,
                        token_refresher=self._graph_token_refresher(account_id),
                    )
                else:
                    sync.move_messages_remote(
                        account,
                        password,
                        source,
                        target,
                        [int(item["uid"]) for item in items],
                    )
            except Exception as exc:
                failed += len(items)
                errors.append(
                    {
                        "folder": source,
                        "target": target,
                        "error": type(exc).__name__,
                    }
                )
                continue
            self.store.delete_messages_by_ids(
                [str(item["id"]) for item in items]
            )
            moved += len(items)
        return {
            "moved": moved,
            "skipped": skipped,
            "failed": failed,
            "errors": errors,
        }

    def _message_delete(self, params: dict) -> dict:
        """Delete one synced message (see ``message.delete``).

        ``permanent`` is an explicit parameter, never inferred from the
        folder: ``false`` (default) moves the message to the account's Trash
        folder (or permanently deletes it when there is none), ``true``
        expunges it outright.  POP3 cannot delete a single server-side
        message, so those accounts only lose the local row and the result
        carries ``localOnly: true`` for the UI to explain.
        """
        message_id = _require_str(params, "id")
        permanent = _optional_bool(params, "permanent", False)
        message = self.store.get_message(message_id)
        if message is None:
            raise MailCoreError(NOT_FOUND, "message not found")

        account = self.store.get_account(message["accountId"])
        if account is None:  # unreachable: messages cascade with the account
            raise MailCoreError(NOT_FOUND, "account not found")
        acc_proto = account.get("protocol") or "imap"
        if acc_proto == "pop3":
            delete.delete_local(self.store, message)
            return {"deleted": True, "trashed": False, "localOnly": True}

        account, password = self._account_credentials(message["accountId"])
        if acc_proto == "graph":
            return delete.delete_graph(
                self.store,
                account,
                password,
                message,
                permanent=permanent,
                http_opener=self._graph_http_opener,
                token_refresher=self._graph_token_refresher(message["accountId"]),
            )
        return delete.delete_imap(
            self.store, account, password, message, permanent=permanent
        )

    def _message_restore(self, params: dict) -> dict:
        """Copy/move a Trash message back to a real folder (see ``message.restore``).

        Only local preconditions are checked here (IMAP/Graph account, source
        is a Trash folder, explicit target exists in cached ``folder.list``);
        verification lives in :func:`delete.restore_imap` / ``delete.restore_graph``.
        """
        message_id = _require_str(params, "id")
        message = self.store.get_message(message_id)
        if message is None:
            raise MailCoreError(NOT_FOUND, "message not found")

        account_id = message["accountId"]
        account = self.store.get_account(account_id)
        if account is None:  # unreachable: messages cascade with the account
            raise MailCoreError(NOT_FOUND, "account not found")
        acc_proto = account.get("protocol") or "imap"
        if acc_proto == "pop3":
            raise bad_request("message.restore only supports IMAP and Graph accounts")

        source = str(message.get("folder") or "")
        cached_trash = delete.find_trash_folder(self.store.list_folders(account_id))
        if not delete.is_trash_folder(source) and not (cached_trash and cached_trash == source):
            raise bad_request(
                f"message is not in a trash folder (folder: {source!r})"
            )

        target = "INBOX"
        raw_folder = params.get("folder")
        if raw_folder is not None:
            if not isinstance(raw_folder, str) or not raw_folder.strip():
                raise bad_request(
                    "field folder must be a non-empty string when given"
                )
            target = raw_folder.strip()
            folders = {folder["name"] for folder in self.store.list_folders(account_id)}
            if target not in folders:
                raise bad_request(f"folder not found: {target}")

        account, password = self._account_credentials(account_id)
        if acc_proto == "graph":
            return delete.restore_graph(
                self.store,
                account,
                password,
                message,
                target,
                http_opener=self._graph_http_opener,
                token_refresher=self._graph_token_refresher(account_id),
            )
        return delete.restore_imap(self.store, account, password, message, target)

    # -- follow-ups (todo) -------------------------------------------------

    def _todo_list(self, params: dict) -> dict:
        """Messages flagged for follow-up (default: the pending queue)."""
        account_id = _optional_id(params, "accountId")
        state = _optional_str(params, "state", "pending")
        if state not in TODO_STATES:
            raise bad_request("field state must be one of: '', 'pending', 'done'")
        limit = _optional_int(params, "limit", 50, minimum=1, maximum=200)
        return {
            "todos": self.store.list_todos(
                account_id=account_id, state=state, limit=limit
            )
        }

    def _todo_set(self, params: dict) -> dict:
        """Set (or clear, with ``''``) one message's follow-up state."""
        message_id = _require_str(params, "messageId")
        state = params.get("state")
        if not isinstance(state, str) or state not in TODO_STATES:
            raise bad_request("field state must be one of: '', 'pending', 'done'")
        if self.store.get_message(message_id) is None:
            raise MailCoreError(NOT_FOUND, "message not found")
        if not self.store.set_todo_state(message_id, state):
            raise MailCoreError(NOT_FOUND, "message not found")
        return {"messageId": message_id, "state": state}

    # -- Agent summaries ---------------------------------------------------

    def _summary_save(self, params: dict) -> dict:
        """Append one Agent summary; the category must be one of the fixed 8."""
        message_id = _require_str(params, "messageId")
        category = _require_str(params, "category")
        if category not in SUMMARY_CATEGORIES:
            raise bad_request(
                "field category must be one of: "
                + " / ".join(SUMMARY_CATEGORIES)
            )
        text = params.get("summary")
        if not isinstance(text, str) or not text.strip():
            raise bad_request("field summary must be a non-empty string")

        key_points = params.get("keyPoints")
        if key_points is None:
            key_points = []
        if not isinstance(key_points, list) or not all(
            isinstance(item, str) for item in key_points
        ):
            raise bad_request("field keyPoints must be an array of strings")

        entities = params.get("entities")
        if entities is None:
            entities = {}
        if not isinstance(entities, dict):
            raise bad_request("field entities must be an object")
        try:
            json.dumps(entities, ensure_ascii=False)
        except (TypeError, ValueError):
            raise bad_request("field entities must be JSON-serializable") from None

        model = _optional_str(params, "model", "")
        session_id = _optional_str(params, "sessionId", "")

        message = self.store.get_message(message_id)
        if message is None:
            raise MailCoreError(NOT_FOUND, "message not found")
        stored = self.store.add_summary(
            message_id=message_id,
            thread_id=str(message.get("threadId") or ""),
            category=category,
            summary=text,
            key_points=key_points,
            entities=entities,
            model=model,
            session_id=session_id,
        )
        return {"id": stored["id"], "createdAt": stored["createdAt"]}

    def _summary_list(self, params: dict) -> dict:
        message_id = _optional_id(params, "messageId")
        thread_id = _optional_id(params, "threadId")
        category = params.get("category")
        if category is not None:
            if not isinstance(category, str) or category not in SUMMARY_CATEGORIES:
                raise bad_request(
                    "field category must be one of: "
                    + " / ".join(SUMMARY_CATEGORIES)
                )
        limit = _optional_int(params, "limit", 50, minimum=1, maximum=200)
        return {
            "summaries": self.store.list_summaries(
                message_id=message_id,
                thread_id=thread_id,
                category=category,
                limit=limit,
            )
        }

    def _summary_delete(self, params: dict) -> dict:
        """Delete one stored summary; the mail, todo state and attachments stay."""
        summary_id = _require_str(params, "id")
        if not self.store.remove_summary(summary_id):
            raise MailCoreError(NOT_FOUND, "summary not found")
        return {"deleted": True, "id": summary_id}

    def _summary_context(self, params: dict) -> dict:
        """Everything an Agent needs before summarising one message."""
        message_id = _require_str(params, "messageId")
        return summaries.build_context(self.store, message_id)

    # -- knowledge base folders --------------------------------------------

    def _kb_folder_list(self, params: dict) -> dict:
        """List custom KB folders (with counts) and all item memberships."""
        return self.store.list_kb_folders()

    def _kb_folder_create(self, params: dict) -> dict:
        name = _require_str(params, "name")
        parent_id = _optional_str(params, "parentId", "").strip()
        try:
            folder = self.store.create_kb_folder(name=name, parent_id=parent_id)
        except LookupError as exc:
            raise MailCoreError(NOT_FOUND, str(exc)) from exc
        except ValueError as exc:
            raise MailCoreError(BAD_REQUEST, str(exc)) from exc
        return {"folder": folder}

    def _kb_folder_rename(self, params: dict) -> dict:
        folder_id = _require_str(params, "id")
        name = _require_str(params, "name")
        try:
            folder = self.store.rename_kb_folder(folder_id=folder_id, name=name)
        except ValueError as exc:
            raise MailCoreError(BAD_REQUEST, str(exc)) from exc
        if folder is None:
            raise MailCoreError(NOT_FOUND, "folder not found")
        return {"folder": folder}

    def _kb_folder_move(self, params: dict) -> dict:
        folder_id = _require_str(params, "id")
        parent_id = _optional_str(params, "parentId", "").strip()
        try:
            folder = self.store.move_kb_folder(folder_id=folder_id, parent_id=parent_id)
        except LookupError as exc:
            raise MailCoreError(NOT_FOUND, str(exc)) from exc
        except ValueError as exc:
            raise MailCoreError(BAD_REQUEST, str(exc)) from exc
        if folder is None:
            raise MailCoreError(NOT_FOUND, "folder not found")
        return {"folder": folder}

    def _kb_folder_delete(self, params: dict) -> dict:
        folder_id = _require_str(params, "id")
        if not self.store.delete_kb_folder(folder_id):
            raise MailCoreError(NOT_FOUND, "folder not found")
        return {"deleted": True, "id": folder_id}

    def _kb_folder_assign(self, params: dict) -> dict:
        folder_id = _require_str(params, "folderId")
        replace = bool(params.get("replace", False))
        raw_items = params.get("items")
        pairs: list[tuple[str, str]] = []
        if isinstance(raw_items, list):
            if len(raw_items) > 200:
                raise MailCoreError(BAD_REQUEST, "too many items (max 200)")
            for entry in raw_items:
                if not isinstance(entry, dict):
                    raise MailCoreError(BAD_REQUEST, "items entries must be objects")
                kind = str(entry.get("itemKind") or "").strip()
                item_id = str(entry.get("itemId") or "").strip()
                pairs.append((kind, item_id))
        else:
            kind = _require_str(params, "itemKind")
            item_id = _require_str(params, "itemId")
            pairs.append((kind, item_id))
        if not pairs:
            raise MailCoreError(BAD_REQUEST, "at least one item is required")
        try:
            assigned = self.store.assign_kb_folder_items(
                folder_id=folder_id, items=pairs, replace=replace
            )
        except LookupError as exc:
            raise MailCoreError(NOT_FOUND, str(exc)) from exc
        except ValueError as exc:
            raise MailCoreError(BAD_REQUEST, str(exc)) from exc
        return {"folderId": folder_id, "assigned": assigned}

    def _kb_folder_unassign(self, params: dict) -> dict:
        folder_id = _require_str(params, "folderId")
        item_kind = _require_str(params, "itemKind")
        item_id = _require_str(params, "itemId")
        try:
            removed = self.store.unassign_kb_folder_item(
                folder_id=folder_id, item_kind=item_kind, item_id=item_id
            )
        except ValueError as exc:
            raise MailCoreError(BAD_REQUEST, str(exc)) from exc
        return {
            "removed": removed,
            "folderId": folder_id,
            "itemKind": item_kind,
            "itemId": item_id,
        }

    def _kb_folder_clear_items(self, params: dict) -> dict:
        raw_items = params.get("items")
        pairs: list[tuple[str, str]] = []
        if isinstance(raw_items, list):
            if len(raw_items) > 200:
                raise MailCoreError(BAD_REQUEST, "too many items (max 200)")
            for entry in raw_items:
                if not isinstance(entry, dict):
                    raise MailCoreError(BAD_REQUEST, "items entries must be objects")
                kind = str(entry.get("itemKind") or "").strip()
                item_id = str(entry.get("itemId") or "").strip()
                pairs.append((kind, item_id))
        else:
            kind = _require_str(params, "itemKind")
            item_id = _require_str(params, "itemId")
            pairs.append((kind, item_id))
        if not pairs:
            raise MailCoreError(BAD_REQUEST, "at least one item is required")
        try:
            cleared = self.store.clear_kb_folder_items(pairs)
        except ValueError as exc:
            raise MailCoreError(BAD_REQUEST, str(exc)) from exc
        return {"cleared": cleared}

    # -- threads -----------------------------------------------------------

    def _thread_list(self, params: dict) -> dict:
        """Thread summaries, newest activity first (local index only)."""
        account_id = _optional_id(params, "accountId")
        folder = _optional_id(params, "folder")
        limit = _optional_int(params, "limit", 50, minimum=1, maximum=200)
        return {
            "threads": self.store.list_threads(
                account_id=account_id, folder=folder, limit=limit
            )
        }

    def _thread_get(self, params: dict) -> dict:
        thread_id = _require_str(params, "threadId")
        thread = self.store.get_thread(thread_id)
        if thread is None:
            raise MailCoreError(NOT_FOUND, "thread not found")
        return thread

    # -- attachments -------------------------------------------------------

    def _attachment_list(self, params: dict) -> dict:
        """List stored attachment metadata (local index only, no download)."""
        return {
            "attachments": self.store.list_attachments(
                message_id=_optional_id(params, "messageId"),
                account_id=_optional_id(params, "accountId"),
                pending_only=_optional_bool(params, "pendingOnly", False),
            )
        }

    def _attachment_get(self, params: dict) -> dict:
        attachment_id = _require_str(params, "id")
        attachment = self.store.get_attachment(attachment_id)
        if attachment is None:
            raise MailCoreError(NOT_FOUND, "attachment not found")
        return attachment

    def _attachment_fetch(self, params: dict) -> dict:
        """Download one attachment part into ``<dataDir>/attachments``."""
        attachment_id = _require_str(params, "id")
        max_bytes = _optional_int(
            params,
            "maxBytes",
            attachments.DEFAULT_MAX_BYTES,
            minimum=1,
            maximum=attachments.MAX_MAX_BYTES,
        )
        attachment = self.store.get_attachment(attachment_id)
        if attachment is None:
            raise MailCoreError(NOT_FOUND, "attachment not found")

        account, password = self._account_credentials(attachment["accountId"])
        return attachments.download(
            self.store,
            self.data_dir,
            attachment,
            account,
            password,
            max_bytes=max_bytes,
            graph_http_opener=self._graph_http_opener,
            token_refresher=self._graph_token_refresher(attachment["accountId"]),
        )

    def _attachment_backfill(self, params: dict) -> dict:
        """Extract attachment metadata for mail synced before schema v8."""
        account_id = _require_str(params, "accountId")
        folder = _optional_id(params, "folder")
        limit = _optional_int(params, "limit", 50, minimum=1, maximum=200)
        account, password = self._account_credentials(account_id)
        return sync.backfill_attachment_metadata(
            self.store, account, password, folder, limit
        )

    def _attachment_dismiss(self, params: dict) -> dict:
        """Mark one attachment as already handled (idempotent)."""
        attachment_id = _require_str(params, "id")
        dismissed_at = self.store.dismiss_attachment(attachment_id)
        if dismissed_at is None:
            raise MailCoreError(NOT_FOUND, "attachment not found")
        return {"dismissed": True, "dismissedAt": dismissed_at}

    def _attachment_text(self, params: dict) -> dict:
        """Extract the text an Agent can read from a downloaded attachment."""
        attachment_id = _require_str(params, "id")
        max_chars = _optional_int(
            params, "maxChars", 20000, minimum=1, maximum=100000
        )
        attachment = self.store.get_attachment(attachment_id)
        if attachment is None:
            raise MailCoreError(NOT_FOUND, "attachment not found")
        if not attachment.get("downloaded"):
            raise bad_request(
                "attachment is not downloaded yet; call attachment.fetch first"
            )
        path = Path(str(attachment.get("path") or ""))
        if not path.is_file():
            raise bad_request(
                "attachment file is missing from the local cache; fetch it again"
            )
        try:
            kind, text = attachment_text.extract(
                path, attachment["filename"], attachment["contentType"]
            )
        except attachment_text.ExtractError as exc:
            raise bad_request(str(exc)) from None

        truncated = len(text) > max_chars
        if truncated:
            text = text[:max_chars]
        return {
            "id": attachment["id"],
            "filename": attachment["filename"],
            "contentType": attachment["contentType"],
            "kind": kind,
            "text": text,
            "chars": len(text),
            "truncated": truncated,
        }

    def _attachment_delete_local(self, params: dict) -> dict:
        """Delete the downloaded file, keeping the attachment metadata row.

        Only files inside ``<data-dir>/attachments`` may be removed; a path
        that resolves outside that directory is rejected (a corrupted or
        tampered ``local_path`` must never let the service unlink elsewhere).
        """
        attachment_id = _require_str(params, "id")
        attachment = self.store.get_attachment(attachment_id)
        if attachment is None:
            raise MailCoreError(NOT_FOUND, "attachment not found")

        freed_bytes = 0
        local_path = str(attachment.get("path") or "").strip()
        if local_path:
            attachments_root = (self.data_dir / "attachments").resolve()
            try:
                target = Path(local_path).resolve()
            except (OSError, RuntimeError):
                raise bad_request("attachment path cannot be resolved") from None
            try:
                target.relative_to(attachments_root)
            except ValueError:
                raise bad_request(
                    "attachment path is outside the attachments directory"
                ) from None
            if target.is_file():
                try:
                    freed_bytes = target.stat().st_size
                    target.unlink()
                except FileNotFoundError:
                    freed_bytes = 0
                except OSError:
                    raise bad_request(
                        "could not delete the attachment file"
                    ) from None

        if not self.store.clear_attachment_download(attachment_id):
            raise MailCoreError(NOT_FOUND, "attachment not found")
        return {
            "deleted": True,
            "id": attachment_id,
            "freedBytes": int(freed_bytes),
        }

    # -- contacts ----------------------------------------------------------

    def _contact_list(self, _params: dict) -> dict:
        return {"contacts": self.store.list_contacts()}

    def _contact_suggest(self, params: dict) -> dict:
        query = _optional_str(params, "query", "")
        account_id = _optional_id(params, "accountId")
        limit = _optional_int(params, "limit", 12, minimum=1, maximum=50)
        return {
            "items": self.store.suggest_recipients(
                query, account_id=account_id, limit=limit
            )
        }

    def _contact_add(self, params: dict) -> dict:
        name = _require_str(params, "name")
        existing_id = _optional_id(params, "id")
        group_id = _optional_str(params, "groupId", "")
        email = _optional_str(params, "email", "")
        phone = _optional_str(params, "phone", "")
        company = _optional_str(params, "company", "")
        title = _optional_str(params, "title", "")
        notes = _optional_str(params, "notes", "")
        if existing_id:
            try:
                updated = self.store.update_contact(
                    existing_id,
                    {
                        "name": name,
                        "email": email,
                        "phone": phone,
                        "company": company,
                        "title": title,
                        "notes": notes,
                        "groupId": group_id,
                    },
                )
            except LookupError as exc:
                raise MailCoreError(NOT_FOUND, str(exc)) from exc
            if not updated:
                raise MailCoreError(NOT_FOUND, "contact not found")
            return {"id": existing_id, "updated": True}
        contact_id = f"con_{uuid.uuid4().hex}"
        try:
            self.store.add_contact(
                contact_id=contact_id,
                name=name,
                email=email,
                phone=phone,
                company=company,
                title=title,
                notes=notes,
                group_id=group_id,
            )
        except LookupError as exc:
            raise MailCoreError(NOT_FOUND, str(exc)) from exc
        return {"id": contact_id}

    def _contact_update(self, params: dict) -> dict:
        contact_id = _require_str(params, "id")
        changes: dict[str, str] = {}
        for field in CONTACT_FIELDS:
            if field not in params or params[field] is None:
                continue
            value = params[field]
            if not isinstance(value, str):
                raise bad_request(f"field {field} must be a string")
            if field == "name" and not value.strip():
                raise bad_request("field name must be a non-empty string")
            changes[field] = value
        if "groupId" in params and params["groupId"] is not None:
            if not isinstance(params["groupId"], str):
                raise bad_request("field groupId must be a string")
            changes["groupId"] = params["groupId"]
        try:
            updated = self.store.update_contact(contact_id, changes)
        except LookupError as exc:
            raise MailCoreError(NOT_FOUND, str(exc)) from exc
        if not updated:
            raise MailCoreError(NOT_FOUND, "contact not found")
        return {"updated": True}

    def _contact_remove(self, params: dict) -> dict:
        contact_id = _require_str(params, "id")
        if not self.store.remove_contact(contact_id):
            raise MailCoreError(NOT_FOUND, "contact not found")
        return {"removed": True}

    # -- contact groups & blocklist ---------------------------------------

    def _contact_group_list(self, _params: dict) -> dict:
        return self.store.list_contact_groups()

    def _contact_group_create(self, params: dict) -> dict:
        name = _require_str(params, "name")
        try:
            group = self.store.create_contact_group(name)
        except ValueError as exc:
            raise MailCoreError(BAD_REQUEST, str(exc)) from exc
        return {"group": group}

    def _contact_group_delete(self, params: dict) -> dict:
        group_id = _require_str(params, "id")
        try:
            deleted = self.store.delete_contact_group(group_id)
        except ValueError as exc:
            raise MailCoreError(BAD_REQUEST, str(exc)) from exc
        if not deleted:
            raise MailCoreError(NOT_FOUND, "contact group not found")
        return {"deleted": True, "id": group_id}

    def _blocklist_list(self, _params: dict) -> dict:
        return {"blocked": self.store.list_blocked_senders()}

    def _blocklist_add(self, params: dict) -> dict:
        email_addr = _require_str(params, "email")
        name = _optional_str(params, "name", "")
        reason = _optional_str(params, "reason", "")
        account_id = _optional_id(params, "accountId")
        move_existing = _optional_bool(params, "moveExisting", True)
        try:
            result = self.store.block_sender(email_addr, name=name, reason=reason)
        except ValueError as exc:
            raise MailCoreError(BAD_REQUEST, str(exc)) from exc

        moved_count = 0
        if move_existing:
            existing_msgs = self.store.find_messages_from_sender(
                result["email"], account_id=account_id, folder="INBOX"
            )
            by_account: dict[str, list[dict]] = {}
            for msg in existing_msgs:
                by_account.setdefault(str(msg["accountId"]), []).append(msg)
            for aid, items in by_account.items():
                junk_folder = sync.resolve_junk_folder(self.store, aid)
                # Best-effort IMAP/Graph move when account credentials exist.
                account = self.store.get_account(aid)
                acc_proto = (account.get("protocol") or "imap") if account else ""
                if account and acc_proto in ("imap", "graph"):
                    try:
                        acc, pwd = self._account_credentials(aid)
                        if acc_proto == "graph":
                            dest_id = graph_client.resolve_folder_remote_id(
                                self.store,
                                aid,
                                junk_folder,
                                pwd,
                                db_lock=self._lock,
                                http_opener=self._graph_http_opener,
                                token_refresher=self._graph_token_refresher(aid),
                            )
                            rid_map = self.store.get_message_remote_ids(
                                [str(item["id"]) for item in items]
                            )
                            rids = [rid for rid in rid_map.values() if rid]
                            if rids:
                                graph_client.move_messages_remote(
                                    pwd,
                                    rids,
                                    dest_id,
                                    http_opener=self._graph_http_opener,
                                    token_refresher=self._graph_token_refresher(aid),
                                )
                        else:
                            sync.move_messages_remote(
                                acc,
                                pwd,
                                "INBOX",
                                junk_folder,
                                [int(item["uid"]) for item in items],
                            )
                    except Exception as exc:
                        _log(
                            f"blocklist.add remote move to {junk_folder} skipped for {aid}: {type(exc).__name__}"
                        )
                moved_count += self.store.move_messages_local_folder(
                    [str(item["id"]) for item in items], junk_folder
                )
        result["movedMessages"] = moved_count
        return result

    def _blocklist_remove(self, params: dict) -> dict:
        email_addr = _require_str(params, "email")
        try:
            return self.store.unblock_sender(email_addr)
        except ValueError as exc:
            raise MailCoreError(BAD_REQUEST, str(exc)) from exc

    # -- contact sessions (mailbox address -> DSH session) -----------------

    def _contact_session_get(self, params: dict) -> dict:
        """Read one persisted mapping; an absent address is not an error."""
        account_id = _optional_id(params, "accountId")
        email = _normalize_email(params.get("email"))
        mapping = self.store.get_contact_session(
            account_id=account_id, email=email
        )
        if mapping is None:
            return {"sessionId": ""}
        return {
            "sessionId": mapping["sessionId"],
            "workspaceId": mapping["workspaceId"],
            "title": mapping["title"],
            "updatedAt": mapping["updatedAt"],
        }

    def _contact_session_set(self, params: dict) -> dict:
        """Upsert the mapping for one sender (one row per account + email)."""
        account_id = _require_str(params, "accountId")
        email = _normalize_email(params.get("email"))
        session_id = _require_str(params, "sessionId")
        workspace_id = params.get("workspaceId")
        if workspace_id is not None and not isinstance(workspace_id, str):
            raise bad_request("field workspaceId must be a string")
        title = params.get("title")
        if title is not None and not isinstance(title, str):
            raise bad_request("field title must be a string")
        if self.store.get_account(account_id) is None:
            raise MailCoreError(NOT_FOUND, "account not found")

        mapping = self.store.set_contact_session(
            account_id=account_id,
            email=email,
            session_id=session_id,
            workspace_id=workspace_id,
            title=title,
        )
        return {
            "sessionId": mapping["sessionId"],
            "workspaceId": mapping["workspaceId"],
            "title": mapping["title"],
            "updatedAt": mapping["updatedAt"],
        }

    def _contact_session_remove(self, params: dict) -> dict:
        """Drop the mapping; removing an absent one is a no-op success."""
        account_id = _require_str(params, "accountId")
        email = _normalize_email(params.get("email"))
        self.store.remove_contact_session(account_id=account_id, email=email)
        return {"removed": True}

    def _contact_session_list(self, params: dict) -> dict:
        account_id = _optional_id(params, "accountId")
        sessions = [
            {
                "email": item["email"],
                "sessionId": item["sessionId"],
                "workspaceId": item["workspaceId"],
                "title": item["title"],
                "updatedAt": item["updatedAt"],
            }
            for item in self.store.list_contact_sessions(account_id)
        ]
        return {"sessions": sessions}

    # -- templates ---------------------------------------------------------

    def _template_list(self, _params: dict) -> dict:
        return {"templates": self.store.list_templates()}

    def _template_get(self, params: dict) -> dict:
        template_id = _require_str(params, "id")
        template = self.store.get_template(template_id)
        if template is None:
            raise MailCoreError(NOT_FOUND, "template not found")
        return {"template": template}

    def _template_add(self, params: dict) -> dict:
        name = _require_str(params, "name")
        subject = _optional_str(params, "subject", "")
        body = _optional_str(params, "body", "")
        existing_id = _optional_id(params, "id")
        if existing_id:
            if not self.store.update_template(
                existing_id, name=name, subject=subject, body=body
            ):
                raise MailCoreError(NOT_FOUND, "template not found")
            return {"id": existing_id, "updated": True}
        template_id = f"tpl_{uuid.uuid4().hex}"
        self.store.add_template(
            template_id=template_id,
            name=name,
            subject=subject,
            body=body,
        )
        return {"id": template_id}

    def _template_update(self, params: dict) -> dict:
        template_id = _require_str(params, "id")
        name = _require_str(params, "name")
        subject = _optional_str(params, "subject", "")
        body = _optional_str(params, "body", "")
        if not self.store.update_template(
            template_id, name=name, subject=subject, body=body
        ):
            raise MailCoreError(NOT_FOUND, "template not found")
        return {"id": template_id, "updated": True}

    def _template_remove(self, params: dict) -> dict:
        template_id = _require_str(params, "id")
        if not self.store.remove_template(template_id):
            raise MailCoreError(NOT_FOUND, "template not found")
        return {"removed": True}

    # -- drafts ------------------------------------------------------------

    def _draft_save(self, params: dict) -> dict:
        """Create (no ``draftId``) or replace one draft's editable fields.

        Every save recomputes ``contentHash`` and ``updatedAt``.  A draft that
        had already been approved/rejected goes back to ``draft``: the old
        decision belongs to the previous content and can never execute again,
        because its approval still holds the old hash.
        """
        account_id = _require_str(params, "accountId")
        draft_id = _optional_id(params, "draftId")
        to_addr = _optional_str(params, "to", "").strip()
        cc_addr = _optional_str(params, "cc", "").strip()
        bcc_addr = _optional_str(params, "bcc", "").strip()
        subject = _optional_str(params, "subject", "")
        body = _optional_str(params, "body", "")
        body_html = _optional_str(params, "bodyHtml", "")
        calendar_ics = _optional_str(params, "calendarIcs", "")
        calendar_method = _optional_str(params, "calendarMethod", "").strip().upper()

        if not to_addr and not bcc_addr:
            raise MailCoreError(BAD_REQUEST, "to or bcc is required")

        if self.store.get_account(account_id) is None:
            raise MailCoreError(NOT_FOUND, "account not found")

        digest = drafts.content_hash(
            to_addr,
            cc_addr,
            subject,
            body,
            body_html,
            bcc_addr,
            calendar_ics=calendar_ics,
            calendar_method=calendar_method,
        )
        if draft_id is None:
            saved = self.store.create_draft(
                account_id=account_id,
                to_addr=to_addr,
                cc_addr=cc_addr,
                bcc_addr=bcc_addr,
                subject=subject,
                body=body,
                body_html=body_html,
                calendar_ics=calendar_ics,
                calendar_method=calendar_method,
                content_hash=digest,
            )
        else:
            saved = self.store.update_draft(
                draft_id,
                account_id=account_id,
                to_addr=to_addr,
                cc_addr=cc_addr,
                bcc_addr=bcc_addr,
                subject=subject,
                body=body,
                body_html=body_html,
                calendar_ics=calendar_ics,
                calendar_method=calendar_method,
                content_hash=digest,
                status="draft",
            )
            if saved is None:
                raise MailCoreError(NOT_FOUND, "draft not found")

        return {
            "id": saved["id"],
            "contentHash": saved["contentHash"],
            "status": saved["status"],
        }

    def _draft_get(self, params: dict) -> dict:
        draft_id = _require_str(params, "id")
        draft = self.store.get_draft(draft_id)
        if draft is None:
            raise MailCoreError(NOT_FOUND, "draft not found")
        return draft

    def _draft_list(self, params: dict) -> dict:
        account_id = _optional_id(params, "accountId")
        return {"drafts": self.store.list_drafts(account_id)}

    def _draft_remove(self, params: dict) -> dict:
        draft_id = _require_str(params, "id")
        if not self.store.remove_draft(draft_id):
            raise MailCoreError(NOT_FOUND, "draft not found")
        return {"removed": True}

    def _draft_send_direct(self, params: dict) -> dict:
        """Send a draft directly from the human compose UI (never exposed to Agents).

        Validates the draft and account, sends via SMTP, marks the draft as
        ``sent``, and records an audit row in ``mail_actions`` under
        ``approval_id = 'direct-user-send'``.
        """
        draft_id = _require_str(params, "draftId")
        draft = self.store.get_draft(draft_id)
        if draft is None:
            raise MailCoreError(NOT_FOUND, "draft not found")
        idempotency_key = (
            _optional_id(params, "idempotencyKey")
            or f"direct:{draft_id}:{uuid.uuid4().hex[:12]}"
        )
        if self.store.get_mail_action_by_key(idempotency_key) is not None:
            raise MailCoreError(
                ALREADY_EXECUTED,
                "this direct send request was already executed",
            )

        password = ""
        try:
            account = self.store.get_account(draft["accountId"])
            if account is None:
                raise sender.SendError("account not found for this draft")
            password = self._send_password(account)
            message_id = self._send_draft_for_account(
                account,
                password,
                draft,
                signature_images=self._signature_images_for_send(account["id"]),
            )
        except Exception as exc:
            error = sender.describe_error(exc, secrets=(password,))
            self._record_action(
                {"id": "direct-user-send"},
                draft,
                "failed",
                error,
                idempotency_key,
                utc_now(),
            )
            err_code = (
                exc.code
                if isinstance(exc, MailCoreError) and exc.code in (GRAPH_ERROR, AUTH_EXPIRED)
                else SMTP_ERROR
            )
            raise MailCoreError(err_code, error) from None

        executed_at = utc_now()
        self.store.set_draft_status(draft["id"], "sent")
        self._record_action(
            {"id": "direct-user-send"},
            draft,
            "sent",
            "",
            idempotency_key,
            executed_at,
        )
        return {"sent": True, "messageId": message_id, "executedAt": executed_at}

    # -- approvals ---------------------------------------------------------

    def _approval_request(self, params: dict) -> dict:
        """Bind a pending approval to the draft's *current* content hash."""
        draft_id = _require_str(params, "draftId")
        ttl_minutes = _optional_int(
            params, "ttlMinutes", 1440, minimum=0, maximum=525600
        )
        draft = self.store.get_draft(draft_id)
        if draft is None:
            raise MailCoreError(NOT_FOUND, "draft not found")
        approval = self.store.add_approval(
            draft_id=draft_id,
            content_hash=draft["contentHash"],
            ttl_minutes=ttl_minutes,
        )
        return {
            "id": approval["id"],
            "draftId": approval["draftId"],
            "contentHash": approval["contentHash"],
            "expiresAt": approval["expiresAt"],
        }

    def _approval_list(self, _params: dict) -> dict:
        return {
            "pending": self.store.list_pending_approvals(),
            "history": self.store.list_approval_history(50),
        }

    def _decide_approval(self, params: dict, status: str, result_key: str) -> dict:
        """Shared ``approve`` / ``reject`` path (only a pending approval decides).

        ``decidedVia`` / ``decidedBy`` are the optional v6 audit values: how
        the decision was reached (host user prompt, policy auto-approval, or
        the API) and who made it.  They default to the empty string, and are
        validated before the approval lookup so a typo is always a
        ``BAD_REQUEST`` rather than a decision.

        Expiry is ``now >= expiresAt``: the timestamp is the last instant the
        approval is valid, which also makes ``ttlMinutes: 0`` immediately
        expired instead of depending on the wall clock ticking over.
        """
        approval_id = _require_str(params, "id")
        decided_via = _optional_choice(params, "decidedVia", DECIDED_VIA_VALUES)
        decided_by = _optional_choice(params, "decidedBy", DECIDED_BY_VALUES)
        approval = self.store.get_approval(approval_id)
        if approval is None:
            raise MailCoreError(APPROVAL_NOT_FOUND, "approval not found")
        if approval["status"] != "pending":
            raise bad_request(f"approval is already {approval['status']}")
        if utc_now() >= approval["expiresAt"]:
            raise MailCoreError(APPROVAL_EXPIRED, "approval has expired")
        if not self.store.decide_approval(
            approval_id,
            status,
            decided_via=decided_via,
            decided_by=decided_by,
        ):
            raise bad_request("approval is no longer pending")

        self.store.set_draft_status(
            approval["draftId"], "approved" if status == "approved" else "rejected"
        )
        return {result_key: True}

    def _approval_approve(self, params: dict) -> dict:
        return self._decide_approval(params, "approved", "approved")

    def _approval_reject(self, params: dict) -> dict:
        return self._decide_approval(params, "rejected", "rejected")

    # -- actions -----------------------------------------------------------

    def _send_password(self, account: dict) -> str:
        """Decrypt the stored credential (or refresh OAuth2 token) for sending.

        Every failure here is a send failure (``SMTP_ERROR``), never a
        ``CREDENTIAL_MISSING``: ``action.execute`` has a single failure code
        and always leaves a ``mail_actions`` row behind.
        """
        if (account.get("protocol") or "imap") != "graph" and not account.get("smtpHost"):
            raise sender.SendError("SMTP host is not configured for this account")
        if (account.get("authType") or "password") == "oauth2":
            try:
                return oauth.ensure_fresh_access_token(
                    self.store,
                    account,
                    refresh_lock=self._oauth_refresh_lock(account["id"]),
                    db_lock=self._lock,
                    http_opener=self._oauth_http_opener,
                )
            except MailCoreError as exc:
                raise sender.SendError(exc.message) from None
        blob = self.store.get_credential(account["id"])
        if not blob:
            raise sender.SendError("no credential stored for this account")
        try:
            return crypto.decrypt_password(blob)
        except MailCoreError:
            raise sender.SendError(
                "stored credential could not be decrypted"
            ) from None

    def _action_execute(self, params: dict) -> dict:
        """Send an approved draft exactly once, recording the attempt.

        Validation order (each step has its own error code): approval exists,
        approval is approved, approval has not expired, the draft still hashes
        to the approved content, the idempotency key was never executed.  Only
        then is a message built and sent.
        """
        approval_id = _require_str(params, "approvalId")
        idempotency_key = _optional_id(params, "idempotencyKey") or approval_id

        approval = self.store.get_approval(approval_id)
        if approval is None:
            raise MailCoreError(APPROVAL_NOT_FOUND, "approval not found")
        if approval["status"] != "approved":
            raise MailCoreError(
                APPROVAL_NOT_APPROVED,
                f"approval is {approval['status']}, not approved",
            )
        if utc_now() >= approval["expiresAt"]:
            raise MailCoreError(APPROVAL_EXPIRED, "approval has expired")

        draft = self.store.get_draft(approval["draftId"])
        if draft is None:
            raise MailCoreError(NOT_FOUND, "draft not found")
        if draft["contentHash"] != approval["contentHash"]:
            raise MailCoreError(
                HASH_MISMATCH, "draft content changed after the approval"
            )
        if self.store.get_mail_action_by_key(idempotency_key) is not None:
            raise MailCoreError(
                ALREADY_EXECUTED,
                "this approval (or idempotency key) was already executed",
            )

        password = ""
        try:
            account = self.store.get_account(draft["accountId"])
            if account is None:
                raise sender.SendError("account not found for this draft")
            password = self._send_password(account)
            message_id = self._send_draft_for_account(
                account,
                password,
                draft,
                signature_images=self._signature_images_for_send(account["id"]),
            )
        except Exception as exc:
            error = sender.describe_error(exc, secrets=(password,))
            self._record_action(
                approval, draft, "failed", error, idempotency_key, utc_now()
            )
            err_code = (
                exc.code
                if isinstance(exc, MailCoreError) and exc.code in (GRAPH_ERROR, AUTH_EXPIRED)
                else SMTP_ERROR
            )
            raise MailCoreError(err_code, error) from None

        executed_at = utc_now()
        self.store.set_draft_status(draft["id"], "sent")
        self._record_action(
            approval, draft, "sent", "", idempotency_key, executed_at
        )
        return {"sent": True, "messageId": message_id, "executedAt": executed_at}

    def _record_action(
        self,
        approval: dict,
        draft: dict,
        result: str,
        error: str,
        idempotency_key: str,
        executed_at: str,
    ) -> dict:
        """Write the ``mail_actions`` row; a duplicate key means "already done"."""
        try:
            return self.store.add_mail_action(
                approval_id=approval["id"],
                draft_id=draft["id"],
                result=result,
                error=error,
                idempotency_key=idempotency_key,
                executed_at=executed_at,
            )
        except sqlite3.IntegrityError:
            raise MailCoreError(
                ALREADY_EXECUTED,
                "this approval (or idempotency key) was already executed",
            ) from None

    # -- admin -------------------------------------------------------------

    def _admin_backup(self, _params: dict) -> dict:
        """Snapshot mail.db into ``<dataDir>/backups/`` and cap the history."""
        backup_dir = self.data_dir / backup.BACKUP_DIRNAME
        result = backup.create_backup(self.db_path, backup_dir)
        backup.prune_backups(backup_dir, keep=backup.DEFAULT_KEEP)
        return result

    def _admin_backups(self, _params: dict) -> dict:
        return {
            "backups": backup.list_backups(self.data_dir / backup.BACKUP_DIRNAME)
        }

    def _admin_rebase_paths(self, params: dict) -> dict:
        """Rewrite attachment paths after the data directory was moved."""
        old_prefix = _require_str(params, "from")
        new_prefix = _require_str(params, "to")
        return {
            "updated": self.store.rebase_attachment_paths(old_prefix, new_prefix)
        }

    def _admin_cleanup(self, params: dict) -> dict:
        """Purge local bodies of old, already-summarised, not-pending mail."""
        older_than_days = _optional_int(
            params, "olderThanDays", 30, minimum=0
        )
        dry_run = _optional_bool(params, "dryRun", False)
        limit = _optional_int(params, "limit", 200, minimum=1, maximum=1000)
        return self.store.cleanup_bodies(
            cutoff=utc_days_ago(older_than_days),
            limit=limit,
            dry_run=dry_run,
        )

    # -- IMAP IDLE ---------------------------------------------------------

    def _idle_credential(self, account_id: str) -> tuple[str, str]:
        with self._lock:
            account, secret = self._account_credentials(account_id)
        return str(account.get("authType") or "password"), secret

    def _idle_start(self, params: dict) -> dict:
        """Start one IDLE thread per enabled IMAP account (already-run skipped)."""
        account_id = _optional_id(params, "accountId")
        accounts = self.store.list_accounts()
        if account_id is not None:
            accounts = [item for item in accounts if item["id"] == account_id]
            if not accounts:
                raise MailCoreError(NOT_FOUND, "account not found")

        started: list[str] = []
        skipped: list[str] = []
        for account in accounts:
            current_id = account["id"]
            if (account.get("protocol") or "imap") != "imap":
                skipped.append(current_id)  # POP3 / Graph have no IMAP IDLE
                continue
            if not account.get("enabled"):
                skipped.append(current_id)
                continue
            worker = self._idle_workers.get(current_id)
            if worker is not None and worker.is_alive():
                skipped.append(current_id)
                continue
            try:
                _account, password = self._account_credentials(current_id)
            except MailCoreError:
                # No usable credential: starting would only produce an
                # error/reconnect loop, so report it as skipped.
                skipped.append(current_id)
                continue
            worker = idle.IdleWorker(
                account=account,
                password=password,
                on_new_mail=self._idle_sync_inbox,
                on_reconnect=self._idle_reconnect_sync_inbox,
                credential_provider=lambda cid=current_id: self._idle_credential(cid),
            )
            self._idle_workers[current_id] = worker
            worker.start()
            started.append(current_id)
        return {"started": started, "skipped": skipped}

    def _idle_stop(self, params: dict) -> dict:
        account_id = _optional_id(params, "accountId")
        if account_id is None:
            targets = list(self._idle_workers)
        elif account_id in self._idle_workers:
            targets = [account_id]
        else:
            targets = []
        stopped: list[str] = []
        for current_id in targets:
            worker = self._idle_workers.pop(current_id)
            # No join: the worker may be waiting for this very RPC lock inside
            # its sync callback, and joining here would deadlock.
            worker.stop(join=False)
            stopped.append(current_id)
        return {"stopped": stopped}

    def _idle_status(self, _params: dict) -> dict:
        return {
            "workers": [
                self._idle_workers[account_id].status()
                for account_id in sorted(self._idle_workers)
            ]
        }

    def _idle_sync_inbox(
        self, account_id: str, *, only_emit_if_stored: bool = False
    ) -> None:
        """IDLE callback: run INBOX sync without blocking SQLite reads during IMAP I/O."""
        with self._account_sync_lock(account_id):
            with self._lock:
                account, password = self._account_credentials(account_id)
            result = sync.run_sync(
                self.store,
                account,
                password,
                sync.DEFAULT_FOLDER,
                sync.DEFAULT_LIMIT,
                db_lock=self._lock,
            )
            stored = int(result.get("stored") or 0)
            if only_emit_if_stored and stored <= 0:
                return
            self.emit_event(
                {
                    "event": "mail.new",
                    "accountId": account_id,
                    "stored": stored,
                }
            )

    def _idle_reconnect_sync_inbox(self, account_id: str) -> None:
        """Catch up INBOX after IDLE reconnects; emit mail.new only if new mail arrived."""
        self._idle_sync_inbox(account_id, only_emit_if_stored=True)

    def _stop_idle_workers(self, *, join: bool) -> None:
        workers = list(self._idle_workers.values())
        self._idle_workers.clear()
        for worker in workers:
            worker.stop(join=join)

    # -- calendar ----------------------------------------------------------

    def _resolve_calendar_password(self, source: dict) -> str:
        """Decrypt CalDAV password (either source-specific or reused from email account)."""
        if source.get("reuseAccountCredential") and source.get("accountId"):
            _acc, password = self._account_credentials(source["accountId"])
            return password
        blob = self.store.get_calendar_source_password_blob(source["id"])
        if not blob:
            raise MailCoreError(
                CREDENTIAL_MISSING, "calendar source has no stored credential"
            )
        try:
            return crypto.decrypt_password(blob)
        except crypto.CryptoError as exc:
            raise MailCoreError(protocol.DPAPI_ERROR, str(exc)) from None

    def _resolve_oauth_calendar_token(
        self, account_id: str, expected_kind: str
    ) -> tuple[dict, str]:
        """Resolve a fresh OAuth 2.0 Bearer access token for a Google or Graph calendar."""
        aid = str(account_id or "").strip()
        if not aid:
            raise bad_request(f"accountId is required for {expected_kind} calendar")
        with self._lock:
            acc = self.store.get_account(aid)
        if acc is None:
            raise MailCoreError(NOT_FOUND, "linked email account not found")
        auth_type = str(acc.get("authType") or "password").strip().lower()
        provider = str(acc.get("provider") or "").strip().lower()
        proto = str(acc.get("protocol") or "imap").strip().lower()
        if expected_kind == "google":
            if auth_type != "oauth2":
                raise bad_request(
                    "Google 日历双向同步需要 OAuth 2.0 授权的 Gmail 账号（应用专用密码账号请使用 .ics 订阅链接）"
                )
            if provider and provider not in ("gmail", "google"):
                raise bad_request("selected account is not a Google/Gmail OAuth account")
        elif expected_kind == "graph":
            if auth_type != "oauth2" or (
                proto != "graph" and provider not in ("microsoft", "exchange", "m365", "outlook")
            ):
                raise bad_request("selected account is not a Microsoft 365 / Exchange Graph account")
        token = oauth.ensure_fresh_access_token(
            self.store,
            acc,
            refresh_lock=self._oauth_refresh_lock(aid),
            db_lock=self._lock,
            http_opener=self._oauth_http_opener,
        )
        return acc, token

    def _calendar_sources(self, _params: dict) -> dict:
        self.store.ensure_default_calendar_source()
        return {
            "sources": self.store.list_calendar_sources(),
            "presets": caldav_client.CALDAV_PRESETS,
            "pendingInvites": self.store.count_pending_invites(),
        }

    def _calendar_source_save(self, params: dict) -> dict:
        source_id = _optional_id(params, "id")
        raw_name = _optional_str(params, "name", "").strip()
        raw_color = _optional_str(params, "color", "").strip()
        if source_id and not raw_name and raw_color:
            try:
                updated = self.store.update_calendar_source_color(source_id, raw_color)
            except ValueError as exc:
                raise bad_request(str(exc)) from None
            if updated is None:
                raise MailCoreError(NOT_FOUND, "calendar source not found")
            return {"source": updated}

        name = _require_str(params, "name")
        kind = _optional_str(params, "kind", "local").strip().lower() or "local"
        account_id = _optional_str(params, "accountId", "").strip()
        caldav_url = _optional_str(params, "caldavUrl", "").strip()
        calendar_home_url = _optional_str(params, "calendarHomeUrl", "").strip()
        calendar_url = _optional_str(params, "calendarUrl", "").strip()
        username = _optional_str(params, "username", "").strip()
        reuse_cred = _optional_bool(params, "reuseAccountCredential", False)
        color = raw_color or "#3b82f6"
        read_only = _optional_bool(params, "readOnly", False)
        enabled = _optional_bool(params, "enabled", True)

        if kind == "caldav" and not caldav_url and not calendar_url:
            raise bad_request("caldavUrl or calendarUrl is required for CalDAV source")
        if kind in ("google", "graph"):
            if not account_id:
                raise bad_request(f"accountId is required for {kind} calendar source")
            if not calendar_url:
                raise bad_request(f"calendarUrl (remote calendar ID) is required for {kind} calendar source")
            acc = self.store.get_account(account_id)
            if acc is None:
                raise MailCoreError(NOT_FOUND, "linked email account not found")
            if str(acc.get("authType") or "password").strip().lower() != "oauth2":
                raise bad_request(f"linked account for {kind} calendar must use OAuth 2.0")
            if not username:
                username = str(acc.get("address") or acc.get("username") or "")
            reuse_cred = True
        elif kind == "ics_url":
            raw_sub = calendar_url or caldav_url
            try:
                norm_sub = ics_subscription.normalize_subscription_url(raw_sub)
            except ValueError as exc:
                raise bad_request(str(exc)) from None
            calendar_url = norm_sub
            caldav_url = norm_sub
            read_only = True
            reuse_cred = False
        if reuse_cred and kind not in ("google", "graph"):
            if not account_id:
                raise bad_request("accountId is required when reuseAccountCredential is true")
            acc = self.store.get_account(account_id)
            if acc is None:
                raise MailCoreError(NOT_FOUND, "linked email account not found")
            if not username:
                username = str(acc.get("username") or acc.get("address") or "")

        password_blob: Optional[str] = None
        keep_existing = True
        if "password" in params and params["password"] is not None:
            raw_pwd = _optional_str(params, "password", "")
            if raw_pwd:
                try:
                    password_blob = crypto.encrypt_password(raw_pwd)
                except crypto.CryptoError as exc:
                    raise MailCoreError(protocol.DPAPI_ERROR, str(exc)) from None
                keep_existing = False
            elif params.get("clearPassword") is True:
                password_blob = None
                keep_existing = False

        try:
            saved = self.store.save_calendar_source(
                source_id=source_id,
                account_id=account_id,
                name=name,
                kind=kind,
                caldav_url=caldav_url,
                calendar_home_url=calendar_home_url,
                calendar_url=calendar_url,
                username=username,
                password_blob=password_blob,
                keep_existing_password=keep_existing,
                reuse_account_credential=reuse_cred,
                color=color,
                read_only=read_only,
                enabled=enabled,
            )
        except ValueError as exc:
            raise bad_request(str(exc)) from None
        return {"source": saved}

    def _calendar_source_delete(self, params: dict) -> dict:
        source_id = _require_str(params, "id")
        try:
            removed = self.store.delete_calendar_source(source_id)
        except ValueError as exc:
            raise bad_request(str(exc)) from None
        if not removed:
            raise MailCoreError(NOT_FOUND, "calendar source not found")
        return {"removed": True}

    def _calendar_discover(self, params: dict) -> dict:
        """Discover remote calendars for CalDAV, Google Calendar, Microsoft Graph, or ICS URL."""
        kind = _optional_str(params, "kind", "caldav").strip().lower() or "caldav"
        source_id = _optional_id(params, "sourceId")
        caldav_url = _optional_str(params, "caldavUrl", "").strip()
        calendar_url = _optional_str(params, "calendarUrl", "").strip()
        username = _optional_str(params, "username", "").strip()
        password = _optional_str(params, "password", "")
        account_id = _optional_str(params, "accountId", "").strip()
        reuse_cred = _optional_bool(params, "reuseAccountCredential", False)

        if kind == "google":
            acc, token = self._resolve_oauth_calendar_token(account_id, "google")
            calendars = google_calendar.discover_calendars(
                token,
                http_opener=self._google_cal_http_opener,
                token_refresher=self._graph_token_refresher(str(acc["id"])),
            )
            return {"ok": True, "calendars": calendars}

        if kind == "graph":
            acc, token = self._resolve_oauth_calendar_token(account_id, "graph")
            calendars = graph_calendar.discover_calendars(
                token,
                http_opener=self._graph_http_opener,
                token_refresher=self._graph_token_refresher(str(acc["id"])),
            )
            return {"ok": True, "calendars": calendars}

        if kind == "ics_url":
            target_url = calendar_url or caldav_url
            try:
                probed = ics_subscription.probe_ics_url(
                    target_url, http_opener=self._ics_http_opener
                )
            except ValueError as exc:
                raise bad_request(str(exc)) from None
            return {"ok": True, "calendars": [probed]}

        if kind != "caldav":
            raise bad_request(f"unsupported discovery kind: {kind!r}")

        if source_id:
            with self._lock:
                src = self.store.get_calendar_source(source_id)
                if src is None:
                    raise MailCoreError(NOT_FOUND, "calendar source not found")
                caldav_url = caldav_url or src["caldavUrl"] or src["calendarUrl"]
                username = username or src["username"]
                if not password:
                    password = self._resolve_calendar_password(src)
        elif reuse_cred and account_id:
            with self._lock:
                acc, acc_pwd = self._account_credentials(account_id)
                username = username or str(acc.get("username") or acc.get("address") or "")
                password = password or acc_pwd

        if not caldav_url:
            raise bad_request("caldavUrl is required")

        client = caldav_client.CalDavClient(username=username, password=password)
        try:
            calendars = client.discover_calendars(caldav_url)
        except caldav_client.CalDavError as exc:
            raise MailCoreError(
                CALDAV_ERROR,
                caldav_client.describe_error(exc, secrets=(password,)),
            ) from None
        return {"ok": True, "calendars": calendars}

    def _calendar_sync(self, params: dict) -> dict:
        """Sync one calendar source or all enabled remote sources (CalDAV/Google/Graph/ICS)."""
        source_id = _optional_id(params, "sourceId")
        force = _optional_bool(params, "force", False)

        with self._lock:
            if source_id:
                src = self.store.get_calendar_source(source_id)
                if src is None:
                    raise MailCoreError(NOT_FOUND, "calendar source not found")
                targets = [src]
            else:
                targets = [
                    s
                    for s in self.store.list_calendar_sources(enabled_only=True)
                    if s["kind"] in REMOTE_SYNC_CALENDAR_KINDS
                ]

        results: list[dict] = []
        for src in targets:
            sid = src["id"]
            skind = src["kind"]
            if skind not in REMOTE_SYNC_CALENDAR_KINDS:
                results.append(
                    {
                        "sourceId": sid,
                        "skipped": True,
                        "pushed": 0,
                        "pulled": 0,
                        "deleted": 0,
                        "conflicts": 0,
                    }
                )
                continue
            with self._calendar_sync_lock(sid):
                try:
                    with self._lock:
                        fresh = self.store.get_calendar_source(sid)
                        if fresh is None:
                            continue
                    if skind == "caldav":
                        with self._lock:
                            password = self._resolve_calendar_password(fresh)
                        res = calendar_sync.sync_source(
                            self.store,
                            fresh,
                            password,
                            db_lock=self._lock,
                            force=force,
                        )
                    elif skind == "google":
                        acc, token = self._resolve_oauth_calendar_token(
                            str(fresh.get("accountId") or ""), "google"
                        )
                        res = google_calendar.sync_source(
                            self.store,
                            fresh,
                            token,
                            db_lock=self._lock,
                            force=force,
                            http_opener=self._google_cal_http_opener,
                            token_refresher=self._graph_token_refresher(str(acc["id"])),
                        )
                    elif skind == "graph":
                        acc, token = self._resolve_oauth_calendar_token(
                            str(fresh.get("accountId") or ""), "graph"
                        )
                        res = graph_calendar.sync_source(
                            self.store,
                            fresh,
                            token,
                            db_lock=self._lock,
                            force=force,
                            http_opener=self._graph_http_opener,
                            token_refresher=self._graph_token_refresher(str(acc["id"])),
                        )
                    else:  # ics_url
                        res = ics_subscription.sync_source(
                            self.store,
                            fresh,
                            db_lock=self._lock,
                            force=force,
                            http_opener=self._ics_http_opener,
                        )
                    results.append(res)
                except MailCoreError as exc:
                    if source_id:
                        raise
                    results.append(
                        {
                            "sourceId": sid,
                            "error": exc.message,
                            "pushed": 0,
                            "pulled": 0,
                            "deleted": 0,
                            "conflicts": 0,
                        }
                    )
        return {"results": results}

    def _calendar_resolve_conflict(self, params: dict) -> dict:
        event_id = _require_str(params, "eventId")
        strategy = _require_str(params, "strategy")
        with self._lock:
            event = self.store.get_calendar_event(event_id)
            if event is None:
                raise MailCoreError(NOT_FOUND, "calendar event not found")
            source = self.store.get_calendar_source(event["sourceId"])
            if source is None:
                raise MailCoreError(NOT_FOUND, "calendar source not found")
            password = (
                self._resolve_calendar_password(source)
                if source["kind"] == "caldav"
                else ""
            )
        with self._calendar_sync_lock(source["id"]):
            return calendar_sync.resolve_conflict(
                self.store,
                source,
                password,
                event,
                strategy,
                db_lock=self._lock,
            )

    def _calendar_list(self, params: dict) -> dict:
        start = _optional_str(params, "start", "").strip()
        end = _optional_str(params, "end", "").strip()
        if not start or not end:
            now_dt = ical.utc_now_dt()
            if not start:
                start = ical.format_utc_iso(now_dt.replace(day=1, hour=0, minute=0, second=0, microsecond=0))
            if not end:
                from datetime import timedelta as _td
                end = ical.format_utc_iso(now_dt + _td(days=45))
        raw_sids = params.get("sourceIds")
        source_ids = None
        if isinstance(raw_sids, list):
            source_ids = [str(s).strip() for s in raw_sids if str(s).strip()]
        account_id = _optional_id(params, "accountId")
        query = _optional_str(params, "query", "").strip()
        expand = _optional_bool(params, "expandRecurring", True)
        include_cancelled = _optional_bool(params, "includeCancelled", True)
        events = self.store.list_calendar_events_in_range(
            start,
            end,
            source_ids=source_ids,
            account_id=account_id,
            query=query,
            expand_recurring=expand,
            include_cancelled=include_cancelled,
        )
        return {"events": events, "start": start, "end": end}

    def _calendar_get(self, params: dict) -> dict:
        event_id = _require_str(params, "id")
        event = self.store.get_calendar_event(event_id)
        if event is None:
            raise MailCoreError(NOT_FOUND, "calendar event not found")
        source_message = None
        if event.get("sourceMessageId"):
            msg = self.store.get_message(event["sourceMessageId"])
            if msg is not None:
                source_message = {
                    "id": msg["id"],
                    "accountId": msg["accountId"],
                    "folder": msg["folder"],
                    "subject": msg["subject"],
                    "fromAddr": msg["fromAddr"],
                    "date": msg["date"],
                }
        return {"event": event, "sourceMessage": source_message}

    def _calendar_save(self, params: dict) -> dict:
        event_id = _optional_id(params, "id")
        source_id = _optional_id(params, "sourceId") or DEFAULT_CALENDAR_SOURCE_ID
        account_id = _optional_str(params, "accountId", "").strip()
        uid = _optional_id(params, "uid")
        title = _require_str(params, "title")
        start_at = _require_str(params, "startAt")
        end_at = _optional_str(params, "endAt", "").strip()
        description = _optional_str(params, "description", "")
        location = _optional_str(params, "location", "")
        meeting_url = _optional_str(params, "meetingUrl", "")
        tz_name = _optional_str(params, "timezone", "Asia/Shanghai")
        all_day = _optional_bool(params, "allDay", False)
        rrule = _optional_str(params, "rrule", "")
        exdates = params.get("exdates") if isinstance(params.get("exdates"), list) else None
        recurrence_id = _optional_str(params, "recurrenceId", "")
        status = _optional_str(params, "status", "confirmed")
        busy_status = _optional_str(params, "busyStatus", "busy")
        color = _optional_str(params, "color", "")
        organizer_email = _optional_str(params, "organizerEmail", "")
        organizer_name = _optional_str(params, "organizerName", "")
        attendees = params.get("attendees") if isinstance(params.get("attendees"), list) else []
        raw_rem = params.get("reminderMinutes")
        reminder_minutes: Optional[int] = None
        if raw_rem is not None and raw_rem != "":
            reminder_minutes = _optional_int(params, "reminderMinutes", 15, minimum=0, maximum=40320)
        source_message_id = _optional_str(params, "sourceMessageId", "")

        try:
            saved = self.store.save_calendar_event(
                event_id=event_id,
                source_id=source_id,
                account_id=account_id,
                uid=uid,
                title=title,
                description=description,
                location=location,
                meeting_url=meeting_url,
                start_at=start_at,
                end_at=end_at,
                timezone_name=tz_name,
                all_day=all_day,
                rrule=rrule,
                exdates=exdates,
                recurrence_id=recurrence_id,
                status=status,
                busy_status=busy_status,
                color=color,
                organizer_email=organizer_email,
                organizer_name=organizer_name,
                attendees=attendees,
                reminder_minutes=reminder_minutes,
                source_message_id=source_message_id,
            )
        except LookupError as exc:
            raise MailCoreError(NOT_FOUND, str(exc)) from None
        except ValueError as exc:
            raise bad_request(str(exc)) from None

        # Detect overlapping conflicts around the saved event window
        nearby = self.store.list_calendar_events_in_range(
            saved["startAt"],
            saved["endAt"],
            expand_recurring=True,
            include_cancelled=False,
        )
        conflicts = ical.detect_conflicts(
            nearby,
            saved["startAt"],
            saved["endAt"],
            exclude_event_id=saved["id"],
            exclude_uid=saved["uid"],
        )
        return {"event": saved, "conflicts": conflicts}

    def _calendar_delete(self, params: dict) -> dict:
        event_id = _require_str(params, "id")
        scope = _optional_str(params, "scope", "series").strip().lower() or "series"
        occurrence_start_at = _optional_str(params, "occurrenceStartAt", "").strip()
        try:
            result = self.store.delete_calendar_event(
                event_id, scope=scope, occurrence_start_at=occurrence_start_at
            )
        except ValueError as exc:
            raise bad_request(str(exc)) from None
        if not result.get("deleted"):
            raise MailCoreError(NOT_FOUND, "calendar event not found")
        return result

    def _calendar_conflicts(self, params: dict) -> dict:
        start_at = _require_str(params, "startAt")
        end_at = _require_str(params, "endAt")
        exclude_event_id = _optional_id(params, "excludeEventId")
        exclude_uid = _optional_id(params, "excludeUid")
        nearby = self.store.list_calendar_events_in_range(
            start_at, end_at, expand_recurring=True, include_cancelled=False
        )
        conflicts = ical.detect_conflicts(
            nearby,
            start_at,
            end_at,
            exclude_event_id=exclude_event_id,
            exclude_uid=exclude_uid,
        )
        return {"conflicts": conflicts}

    def _calendar_free_busy(self, params: dict) -> dict:
        start = _require_str(params, "start")
        end = _require_str(params, "end")
        duration_minutes = _optional_int(params, "durationMinutes", 30, minimum=5, maximum=480)
        work_start = _optional_int(params, "workStartHour", 9, minimum=0, maximum=23)
        work_end = _optional_int(params, "workEndHour", 18, minimum=1, maximum=24)
        tz_name = _optional_str(params, "timezone", "Asia/Shanghai")
        include_weekends = _optional_bool(params, "includeWeekends", False)
        account_id = _optional_id(params, "accountId")
        events = self.store.list_calendar_events_in_range(
            start,
            end,
            account_id=account_id,
            expand_recurring=True,
            include_cancelled=False,
        )
        return ical.find_free_slots(
            events,
            start,
            end,
            duration_minutes=duration_minutes,
            work_start_hour=work_start,
            work_end_hour=work_end,
            tz_name=tz_name,
            include_weekends=include_weekends,
        )

    def _calendar_import_ics(self, params: dict) -> dict:
        raw_ics = _require_str(params, "ics")
        source_id = _optional_id(params, "sourceId") or DEFAULT_CALENDAR_SOURCE_ID
        account_id = _optional_str(params, "accountId", "").strip()
        parsed = ical.parse_ics(raw_ics)
        parsed_events = parsed.get("events") or []
        if not parsed_events:
            raise bad_request("no valid VEVENT found in ICS payload")
        saved_events: list[dict] = []
        for pe in parsed_events:
            saved = self.store.save_calendar_event(
                source_id=source_id,
                account_id=account_id,
                uid=pe["uid"],
                title=pe["title"] or "(无主题日程)",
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
                raw_ical=raw_ics,
            )
            saved_events.append(saved)
        return {"imported": len(saved_events), "events": saved_events}

    def _calendar_export_ics(self, params: dict) -> dict:
        event_id = _optional_id(params, "eventId")
        if event_id:
            event = self.store.get_calendar_event(event_id)
            if event is None:
                raise MailCoreError(NOT_FOUND, "calendar event not found")
            ics_text = ical.serialize_event(event)
            safe_name = re.sub(r"[^A-Za-z0-9._-]+", "_", event.get("title") or "event")[:60] or "event"
            return {"filename": f"{safe_name}.ics", "ics": ics_text, "count": 1}

        source_id = _optional_id(params, "sourceId")
        start = _optional_str(params, "start", "").strip()
        end = _optional_str(params, "end", "").strip()
        if start and end:
            events = self.store.list_calendar_events_in_range(
                start,
                end,
                source_ids=[source_id] if source_id else None,
                expand_recurring=False,
            )
        elif source_id:
            events = self.store.list_calendar_events_by_source(source_id)
        else:
            events = []
            for src in self.store.list_calendar_sources():
                events.extend(self.store.list_calendar_events_by_source(src["id"]))
        ics_text = ical.export_events_ics(events)
        return {"filename": "dsh-calendar.ics", "ics": ics_text, "count": len(events)}

    def _calendar_invites_for_message(self, params: dict) -> dict:
        """Return parsed invites for a message, optionally hydrating from IMAP (concurrent)."""
        message_id = _require_str(params, "messageId")
        hydrate = _optional_bool(params, "hydrate", False)
        with self._lock:
            message = self.store.get_message(message_id)
            if message is None:
                raise MailCoreError(NOT_FOUND, "message not found")
            invites = self.store.list_message_invites(message_id)
            account = None
            password = ""
            if not invites and hydrate:
                try:
                    account, password = self._account_credentials(message["accountId"])
                except MailCoreError:
                    account = None

        if not invites and hydrate and account is not None:
            try:
                invites = sync.hydrate_message_invites(
                    self.store, account, password, message, db_lock=self._lock
                )
            except imap_client.ImapError:
                invites = []

        enriched: list[dict] = []
        with self._lock:
            for inv in invites:
                item = dict(inv)
                linked = None
                if inv.get("linkedEventId"):
                    linked = self.store.get_calendar_event(inv["linkedEventId"])
                elif inv.get("uid"):
                    linked = self.store.get_calendar_event_by_uid(inv["uid"])
                if linked is not None:
                    item["linkedEventId"] = linked["id"]
                    item["linkedEvent"] = {
                        "id": linked["id"],
                        "title": linked["title"],
                        "startAt": linked["startAt"],
                        "endAt": linked["endAt"],
                        "status": linked["status"],
                        "icalSequence": linked["icalSequence"],
                    }
                enriched.append(item)
        return {"invites": enriched}

    def _calendar_import_invite(self, params: dict) -> dict:
        invite_id = _require_str(params, "inviteId")
        source_id = _optional_id(params, "sourceId") or DEFAULT_CALENDAR_SOURCE_ID
        invite = self.store.get_message_invite(invite_id)
        if invite is None:
            raise MailCoreError(NOT_FOUND, "message invite not found")
        existing = self.store.get_calendar_event_by_uid(
            invite["uid"], source_id=source_id
        ) if invite.get("uid") else None
        event = self.store.save_calendar_event(
            event_id=existing["id"] if existing else None,
            source_id=source_id,
            account_id=invite["accountId"],
            uid=invite["uid"] or None,
            title=invite["title"] or "(会议邀请)",
            description=invite["description"],
            location=invite["location"],
            meeting_url=invite["meetingUrl"],
            start_at=invite["startAt"],
            end_at=invite["endAt"],
            timezone_name=invite["timezone"] or "Asia/Shanghai",
            all_day=invite["allDay"],
            rrule=invite["rrule"],
            status="cancelled" if invite["method"] == "CANCEL" else "confirmed",
            organizer_email=invite["organizerEmail"],
            organizer_name=invite["organizerName"],
            attendees=invite["attendees"],
            source_message_id=invite["messageId"],
            ical_sequence=invite["sequence"],
            raw_ical=invite["rawIcal"],
        )
        updated_invite = self.store.update_message_invite(
            invite_id, linked_event_id=event["id"]
        )
        return {"event": event, "invite": updated_invite}

    def _build_rsvp_payload(
        self, invite: dict, account: dict, status: str, comment: str = ""
    ) -> tuple[str, str, str, str]:
        """Return ``(to_addr, subject, body, rsvp_ics)`` for an iMIP RSVP reply."""
        to_addr = str(invite.get("organizerEmail") or "").strip()
        if not to_addr:
            msg = self.store.get_message(invite["messageId"])
            to_addr = str(msg.get("fromAddr") or "").strip() if msg else ""
        if not to_addr:
            raise bad_request("invite has no organizer email to reply to")

        label_map = {
            "accepted": "已接受",
            "tentative": "暂定",
            "declined": "已拒绝",
        }
        prefix = label_map.get(status, status)
        title = invite.get("title") or "会议邀请"
        subject = f"{prefix}：{title}"
        lines = [f"{account.get('displayName') or account['address']} {prefix}了会议邀请「{title}」。"]
        if invite.get("startAt"):
            lines.append(f"时间：{invite['startAt']} - {invite.get('endAt') or ''}")
        if invite.get("location"):
            lines.append(f"地点：{invite['location']}")
        if comment.strip():
            lines.extend(["", f"备注：{comment.strip()}"])
        body = "\n".join(lines)
        rsvp_ics = ical.build_rsvp_ics(
            invite,
            attendee_email=account["address"],
            attendee_name=account.get("displayName") or "",
            partstat=status,
        )
        return to_addr, subject, body, rsvp_ics

    def _build_event_invite_payload(
        self, event: dict, account: dict, method: str = "REQUEST"
    ) -> tuple[str, str, str, str]:
        """Return ``(to_addr, subject, body, invite_ics)`` for an event invitation/cancel."""
        self_addr = str(account.get("address") or "").strip().lower()
        recipients = [
            str(a.get("email") or "").strip()
            for a in (event.get("attendees") or [])
            if isinstance(a, dict)
            and str(a.get("email") or "").strip()
            and str(a.get("email") or "").strip().lower() != self_addr
        ]
        if not recipients:
            raise bad_request("event has no external attendees to invite")
        to_addr = ", ".join(dict.fromkeys(recipients))
        title = event.get("title") or "会议邀请"
        clean_method = method.strip().upper()
        if clean_method == "CANCEL":
            subject = f"已取消：{title}"
            ics_text = ical.build_cancel_ics(
                event,
                organizer_email=account["address"],
                organizer_name=account.get("displayName") or "",
                sequence=int(event.get("icalSequence") or 0) + 1,
            )
            header_line = f"以下会议已取消：{title}"
        else:
            clean_method = "REQUEST"
            subject = f"邀请：{title}" if int(event.get("icalSequence") or 0) == 0 else f"更新：{title}"
            ics_text = ical.build_invite_ics(
                event,
                organizer_email=account["address"],
                organizer_name=account.get("displayName") or "",
                sequence=int(event.get("icalSequence") or 0),
            )
            header_line = f"诚邀您参加会议：{title}"

        lines = [header_line, f"时间：{event['startAt']} - {event['endAt']}"]
        if event.get("location"):
            lines.append(f"地点：{event['location']}")
        if event.get("meetingUrl"):
            lines.append(f"会议链接：{event['meetingUrl']}")
        if event.get("description"):
            lines.extend(["", event["description"]])
        return to_addr, subject, "\n".join(lines), ics_text

    def _calendar_rsvp_direct(self, params: dict) -> dict:
        """Human-UI direct RSVP: import/update local event, send METHOD:REPLY, and audit."""
        invite_id = _require_str(params, "inviteId")
        status = _require_str(params, "status").lower()
        if status not in ("accepted", "tentative", "declined"):
            raise bad_request("status must be one of: accepted, tentative, declined")
        source_id = _optional_id(params, "sourceId") or DEFAULT_CALENDAR_SOURCE_ID
        send_reply = _optional_bool(params, "sendReply", True)
        comment = _optional_str(params, "comment", "")

        with self._lock:
            invite = self.store.get_message_invite(invite_id)
            if invite is None:
                raise MailCoreError(NOT_FOUND, "message invite not found")
            account, password = self._account_credentials(invite["accountId"])
            to_addr, subject, body, rsvp_ics = self._build_rsvp_payload(
                invite, account, status, comment
            )
            sig_images = self._signature_images_for_send(account["id"])

        sent_msg_id = ""
        if send_reply:
            idempotency_key = f"rsvp:{invite_id}:{status}:{uuid.uuid4().hex[:10]}"
            draft_obj = {
                "id": f"rsvp_{invite_id}",
                "accountId": account["id"],
                "to": to_addr,
                "cc": "",
                "bcc": "",
                "subject": subject,
                "body": body,
                "bodyHtml": "",
                "calendarIcs": rsvp_ics,
                "calendarMethod": "REPLY",
            }
            try:
                sent_msg_id = self._send_draft_for_account(
                    account, password, draft_obj, signature_images=sig_images
                )
            except Exception as exc:
                err = sender.describe_error(exc, secrets=(password,))
                with self._lock:
                    self._record_action(
                        {"id": "direct-user-send"},
                        draft_obj,
                        "failed",
                        err,
                        idempotency_key,
                        utc_now(),
                    )
                err_code = (
                    exc.code
                    if isinstance(exc, MailCoreError) and exc.code in (GRAPH_ERROR, AUTH_EXPIRED)
                    else SMTP_ERROR
                )
                raise MailCoreError(err_code, err) from None
            with self._lock:
                self._record_action(
                    {"id": "direct-user-send"},
                    draft_obj,
                    "sent",
                    "",
                    idempotency_key,
                    utc_now(),
                )

        with self._lock:
            event = None
            existing = self.store.get_calendar_event_by_uid(
                invite["uid"], source_id=source_id
            ) if invite.get("uid") else None
            if status in ("accepted", "tentative"):
                ev_status = "tentative" if status == "tentative" else "confirmed"
                event = self.store.save_calendar_event(
                    event_id=existing["id"] if existing else None,
                    source_id=source_id,
                    account_id=invite["accountId"],
                    uid=invite["uid"] or None,
                    title=invite["title"] or "(会议邀请)",
                    description=invite["description"],
                    location=invite["location"],
                    meeting_url=invite["meetingUrl"],
                    start_at=invite["startAt"],
                    end_at=invite["endAt"],
                    timezone_name=invite["timezone"] or "Asia/Shanghai",
                    all_day=invite["allDay"],
                    rrule=invite["rrule"],
                    status=ev_status,
                    busy_status="tentative" if status == "tentative" else "busy",
                    organizer_email=invite["organizerEmail"],
                    organizer_name=invite["organizerName"],
                    attendees=invite["attendees"],
                    source_message_id=invite["messageId"],
                    ical_sequence=invite["sequence"],
                    raw_ical=invite["rawIcal"],
                )
                self.store.update_event_attendee_status(
                    event["id"], account["address"], status
                )
                event = self.store.get_calendar_event(event["id"])
            elif existing is not None:
                self.store.update_event_attendee_status(
                    existing["id"], account["address"], "declined"
                )
                event = self.store.get_calendar_event(existing["id"])

            updated_invite = self.store.update_message_invite(
                invite_id,
                rsvp_status=status,
                linked_event_id=event["id"] if event else None,
            )
        return {
            "sent": bool(sent_msg_id),
            "messageId": sent_msg_id,
            "invite": updated_invite,
            "event": event,
        }

    def _calendar_send_invite_direct(self, params: dict) -> dict:
        """Human-UI direct send of a METHOD:REQUEST or CANCEL invitation for an event."""
        event_id = _require_str(params, "eventId")
        account_id = _optional_id(params, "accountId")
        method = _optional_str(params, "method", "REQUEST").strip().upper() or "REQUEST"
        if method not in ("REQUEST", "CANCEL"):
            raise bad_request("method must be REQUEST or CANCEL")

        with self._lock:
            event = self.store.get_calendar_event(event_id)
            if event is None:
                raise MailCoreError(NOT_FOUND, "calendar event not found")
            eff_account_id = account_id or event.get("accountId")
            if not eff_account_id:
                accounts = self.store.list_accounts()
                if not accounts:
                    raise MailCoreError(NOT_FOUND, "no email account configured")
                eff_account_id = accounts[0]["id"]
            account, password = self._account_credentials(eff_account_id)
            to_addr, subject, body, invite_ics = self._build_event_invite_payload(
                event, account, method=method
            )
            sig_images = self._signature_images_for_send(account["id"])

        idempotency_key = f"invite:{event_id}:{method}:{uuid.uuid4().hex[:10]}"
        draft_obj = {
            "id": f"inv_{event_id}",
            "accountId": account["id"],
            "to": to_addr,
            "cc": "",
            "bcc": "",
            "subject": subject,
            "body": body,
            "bodyHtml": "",
            "calendarIcs": invite_ics,
            "calendarMethod": method,
        }
        try:
            sent_msg_id = self._send_draft_for_account(
                account, password, draft_obj, signature_images=sig_images
            )
        except Exception as exc:
            err = sender.describe_error(exc, secrets=(password,))
            with self._lock:
                self._record_action(
                    {"id": "direct-user-send"},
                    draft_obj,
                    "failed",
                    err,
                    idempotency_key,
                    utc_now(),
                )
            err_code = (
                exc.code
                if isinstance(exc, MailCoreError) and exc.code in (GRAPH_ERROR, AUTH_EXPIRED)
                else SMTP_ERROR
            )
            raise MailCoreError(err_code, err) from None

        executed_at = utc_now()
        with self._lock:
            self._record_action(
                {"id": "direct-user-send"},
                draft_obj,
                "sent",
                "",
                idempotency_key,
                executed_at,
            )
        return {
            "sent": True,
            "messageId": sent_msg_id,
            "to": to_addr,
            "method": method,
            "executedAt": executed_at,
        }

    def _calendar_prepare_invite_draft(self, params: dict) -> dict:
        """Create an approval-bound draft with calendarIcs for Agent ``mail_send_draft``."""
        event_id = _optional_id(params, "eventId")
        invite_id = _optional_id(params, "inviteId")
        account_id = _optional_id(params, "accountId")

        if invite_id:
            status = _require_str(params, "status").lower()
            if status not in ("accepted", "tentative", "declined"):
                raise bad_request("status must be accepted, tentative, or declined")
            comment = _optional_str(params, "comment", "")
            invite = self.store.get_message_invite(invite_id)
            if invite is None:
                raise MailCoreError(NOT_FOUND, "message invite not found")
            eff_account_id = account_id or invite["accountId"]
            account = self.store.get_account(eff_account_id)
            if account is None:
                raise MailCoreError(NOT_FOUND, "account not found")
            to_addr, subject, body, ics_text = self._build_rsvp_payload(
                invite, account, status, comment
            )
            method = "REPLY"
        elif event_id:
            method = _optional_str(params, "method", "REQUEST").strip().upper() or "REQUEST"
            if method not in ("REQUEST", "CANCEL"):
                raise bad_request("method must be REQUEST or CANCEL")
            event = self.store.get_calendar_event(event_id)
            if event is None:
                raise MailCoreError(NOT_FOUND, "calendar event not found")
            eff_account_id = account_id or event.get("accountId")
            if not eff_account_id:
                accounts = self.store.list_accounts()
                if not accounts:
                    raise MailCoreError(NOT_FOUND, "no email account configured")
                eff_account_id = accounts[0]["id"]
            account = self.store.get_account(eff_account_id)
            if account is None:
                raise MailCoreError(NOT_FOUND, "account not found")
            to_addr, subject, body, ics_text = self._build_event_invite_payload(
                event, account, method=method
            )
        else:
            raise bad_request("eventId or inviteId is required")

        digest = drafts.content_hash(
            to_addr,
            "",
            subject,
            body,
            "",
            "",
            calendar_ics=ics_text,
            calendar_method=method,
        )
        saved = self.store.create_draft(
            account_id=account["id"],
            to_addr=to_addr,
            subject=subject,
            body=body,
            calendar_ics=ics_text,
            calendar_method=method,
            content_hash=digest,
        )
        return {
            "draftId": saved["id"],
            "accountId": saved["accountId"],
            "to": saved["to"],
            "subject": saved["subject"],
            "calendarMethod": method,
            "contentHash": saved["contentHash"],
            "status": saved["status"],
        }

    def _calendar_due_reminders(self, params: dict) -> dict:
        now_iso = _optional_str(params, "now", "").strip() or None
        lookahead = _optional_int(params, "lookaheadMinutes", 1440, minimum=15, maximum=43200)
        mark_fired = _optional_bool(params, "markFired", True)
        reminders = self.store.list_due_reminders(
            now_iso=now_iso,
            lookahead_minutes=lookahead,
            mark_fired=mark_fired,
        )
        return {"reminders": reminders}

    def _calendar_snooze_reminder(self, params: dict) -> dict:
        event_id = _require_str(params, "eventId")
        minutes = _optional_int(params, "minutes", 5, minimum=1, maximum=1440)
        now_iso = _optional_str(params, "now", "").strip() or None
        res = self.store.snooze_reminder(event_id, minutes=minutes, now_iso=now_iso)
        if res is None:
            raise MailCoreError(NOT_FOUND, "calendar event not found")
        return res

    # -- lifecycle ---------------------------------------------------------

    def _shutdown(self, _params: dict) -> dict:
        self.shutdown_requested = True
        # Do not join here: this runs under the RPC lock.  ``close()`` joins.
        self._oauth_flows.shutdown()
        self._stop_idle_workers(join=False)
        return {"ok": True}
