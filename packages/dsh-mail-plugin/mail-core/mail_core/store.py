"""SQLite persistence for Mail Core.

Schema versioning uses ``PRAGMA user_version``; :meth:`Store.migrate` is
idempotent and runs on every connection.  ``password_blob`` is the only
secret column and it never appears in the account dictionaries returned to
the service layer (``hasCredential`` stands in for it).

Schema v2 added ``accounts.protocol`` (``imap`` | ``pop3``, default
``imap``) so an existing v1 database upgrades without losing its accounts.
Schema v3 adds the ``messages`` table (synced mail, one row per
account/folder/UIDVALIDITY/UID) with indexes for the list view.
Schema v4 adds the local address book (``contacts``), message templates
(``templates``, deliberately never synced to a mail server) and
``messages_fts``, an FTS5 external-content index over ``messages`` kept in
sync by triggers; the migration rebuilds it from the rows already on disk,
so a v3 mailbox becomes searchable without resyncing mail.
Schema v5 adds the approval-bound send pipeline: ``drafts`` (one row per
editable draft, with the content hash the approval is bound to),
``approvals`` (a send request with a TTL) and ``mail_actions`` (the immutable
execute log, keyed by an idempotency key).  Schema v6 adds the approval audit
columns ``approvals.decided_via`` / ``approvals.decided_by`` so a decision can
be attributed to the host prompt, a policy auto-approval or the API, and to a
user or an agent.  Every migration is additive and repeatable, so a v5
mailbox upgrades in place.  Schema v7 adds conversation threading to
``messages``: ``thread_id`` (account-scoped ``<accountId>:<rootMessageId>``)
plus the ``in_reply_to`` / ``references`` headers it is derived from; the v7
upgrade backfills ``thread_id`` for mail synced before threading existed.
Schema v8 adds attachment metadata (``attachments``, one row per MIME part,
cascade-deleted with its message) and ``messages.attachments_synced`` so
pre-v8 mail can be re-parsed for attachments without refetching it twice.
Schema v9 adds the follow-up state (``messages.todo_state`` /
``messages.todo_updated_at``, ``accounts.todo_baseline_done``) and the
append-only Agent ``summaries`` table, cascade-deleted with its message.
Schema v10 adds ``contact_sessions``, the persisted mailbox-address -> DSH
session mapping used to reuse one conversation per sender across restarts.
Schema v11 adds ``attachments.dismissed_at`` so an attachment can be marked
as already handled and drops out of the pending list.
Schema v12 adds ``messages.body_purged_at``: ``admin.cleanup`` clears the local
body of old, already-summarised mail and records when it did so.
Schema v13 adds ``accounts.signature_html``, the per-account HTML signature
that outgoing mail appends (empty keeps plain-text-only sending).
Schema v14 adds ``signature_images``, the local files referenced by ``cid:``
from a signature (files live under ``<data-dir>/signature-images``).
Schema v15 adds ``drafts.body_html``: rich-text drafts keep their HTML next to
the plain-text fallback, and the approval content hash covers both.
Schema v16 adds ``kb_folders`` and ``kb_folder_items`` so users can organise
knowledge-base summaries and downloaded attachments into custom folders in
parallel with the built-in file-type classification; deleting a folder only
drops its membership rows and never deletes underlying summaries or files.
Schema v17 adds ``contact_groups``, ``contacts.group_id``, and
``blocked_senders`` to support collapsible contact categories (with built-in
uncategorized and blacklist buckets) and bidirectional sender blocking.
Schema v18 adds ``drafts.bcc_addr`` so compose drafts persist BCC recipients
for RFC 5322 envelope delivery without exposing a Bcc header on the wire.
Schema v19 adds the calendar subsystem: ``calendar_sources`` (local and CalDAV
calendars with DPAPI-encrypted ``password_blob``), ``calendar_events`` (events
with RRULE, reminders, source-mail linkage, and CalDAV sync/conflict metadata),
``message_invites`` (parsed RFC 6047 iMIP / ``.ics`` invitations linked to
messages), plus ``drafts.calendar_ics`` and ``drafts.calendar_method`` so
approval-gated Agent invite/RSVP drafts are hash-bound.
Schema v20 adds provider/OAuth2 account metadata (``accounts.provider``,
``accounts.auth_type``, ``accounts.oauth_config``) and remote sync anchors
(``folders.remote_id``, ``messages.remote_id``, ``sync_state.delta_token``)
for Gmail XOAUTH2 and Microsoft Graph API accounts.
"""

from __future__ import annotations

import email.utils
import json
import re
import sqlite3
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Optional, Union

from . import ical, threads

SCHEMA_VERSION = 20

_MIGRATION_1 = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
    id             TEXT PRIMARY KEY,
    address        TEXT NOT NULL,
    display_name   TEXT NOT NULL DEFAULT '',
    imap_host      TEXT NOT NULL,
    imap_port      INTEGER NOT NULL DEFAULT 993,
    imap_security  TEXT NOT NULL DEFAULT 'ssl',
    smtp_host      TEXT NOT NULL DEFAULT '',
    smtp_port      INTEGER NOT NULL DEFAULT 465,
    smtp_security  TEXT NOT NULL DEFAULT 'ssl',
    username       TEXT NOT NULL,
    password_blob  TEXT,
    enabled        INTEGER NOT NULL DEFAULT 1,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_accounts_address ON accounts (address);

CREATE TABLE IF NOT EXISTS folders (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id  TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    delimiter   TEXT NOT NULL DEFAULT '',
    flags       TEXT NOT NULL DEFAULT '[]',
    UNIQUE (account_id, name)
);

CREATE TABLE IF NOT EXISTS sync_state (
    account_id   TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    folder_name  TEXT NOT NULL DEFAULT '',
    uidvalidity  INTEGER,
    last_uid     INTEGER NOT NULL DEFAULT 0,
    last_sync_at TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'idle',
    error        TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (account_id, folder_name)
);
"""


def _migrate_to_v2(conn: sqlite3.Connection) -> None:
    """Add ``accounts.protocol`` (default ``imap``) in a repeatable way.

    ``ALTER TABLE ... ADD COLUMN`` has no ``IF NOT EXISTS`` in SQLite, so the
    column list is inspected first: running this migration twice (or on a
    database that somehow already has the column) is a no-op.
    """
    columns = {row[1] for row in conn.execute("PRAGMA table_info(accounts)")}
    if "protocol" in columns:
        return
    conn.execute(
        "ALTER TABLE accounts ADD COLUMN protocol TEXT NOT NULL DEFAULT 'imap'"
    )


_MIGRATION_3 = """
CREATE TABLE IF NOT EXISTS messages (
    id          TEXT PRIMARY KEY,
    account_id  TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    folder      TEXT NOT NULL,
    uidvalidity INTEGER NOT NULL DEFAULT 0,
    uid         INTEGER NOT NULL,
    message_id  TEXT NOT NULL DEFAULT '',
    subject     TEXT NOT NULL DEFAULT '',
    from_addr   TEXT NOT NULL DEFAULT '',
    to_addr     TEXT NOT NULL DEFAULT '',
    cc_addr     TEXT NOT NULL DEFAULT '',
    date        TEXT NOT NULL DEFAULT '',
    snippet     TEXT NOT NULL DEFAULT '',
    body_text   TEXT NOT NULL DEFAULT '',
    body_html   TEXT NOT NULL DEFAULT '',
    size        INTEGER NOT NULL DEFAULT 0,
    seen        INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    UNIQUE (account_id, folder, uidvalidity, uid)
);

CREATE INDEX IF NOT EXISTS idx_messages_date ON messages (account_id, date);
CREATE INDEX IF NOT EXISTS idx_messages_msgid ON messages (account_id, message_id);
"""


# Schema v4: local address book, templates and full-text search.
#
# ``messages_fts`` is an FTS5 *external content* table: the indexed columns
# are read straight from ``messages`` (``content='messages'``,
# ``content_rowid='rowid'``) instead of being copied, so there is one source
# of truth and no duplicated body text on disk.  The three triggers keep the
# index in step for rows written, updated or deleted by the sync layer; the
# final ``rebuild`` re-indexes everything already present (an upgrade from v3
# has messages on disk but no index yet).  The default ``unicode61``
# tokenizer treats a run of CJK characters as one token, which is why the
# service layer quotes every term of a search instead of passing the raw
# string to the FTS parser.
#
# Because the index is joined to ``messages`` by ``rowid``, those rowids must
# never be renumbered: ``VACUUM`` may reassign the rowid of a table whose
# primary key is not an ``INTEGER PRIMARY KEY`` (``messages.id`` is TEXT).
# If a VACUUM ever runs, follow it with
# ``INSERT INTO messages_fts(messages_fts) VALUES('rebuild')``.
_MIGRATION_4 = """
CREATE TABLE IF NOT EXISTS contacts (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL DEFAULT '',
    email      TEXT NOT NULL DEFAULT '',
    phone      TEXT NOT NULL DEFAULT '',
    company    TEXT NOT NULL DEFAULT '',
    title      TEXT NOT NULL DEFAULT '',
    notes      TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_contacts_name ON contacts (name);

CREATE TABLE IF NOT EXISTS templates (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL DEFAULT '',
    subject    TEXT NOT NULL DEFAULT '',
    body       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    subject,
    body_text,
    from_addr,
    to_addr,
    content='messages',
    content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, subject, body_text, from_addr, to_addr)
    VALUES (new.rowid, new.subject, new.body_text, new.from_addr, new.to_addr);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, subject, body_text, from_addr, to_addr)
    VALUES ('delete', old.rowid, old.subject, old.body_text, old.from_addr, old.to_addr);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, subject, body_text, from_addr, to_addr)
    VALUES ('delete', old.rowid, old.subject, old.body_text, old.from_addr, old.to_addr);
    INSERT INTO messages_fts (rowid, subject, body_text, from_addr, to_addr)
    VALUES (new.rowid, new.subject, new.body_text, new.from_addr, new.to_addr);
END;

INSERT INTO messages_fts (messages_fts) VALUES ('rebuild');
"""


# Schema v5: drafts, approvals and the execute log.
#
# ``drafts.content_hash`` is recomputed by ``draft.save`` on every edit; an
# approval stores the hash it was granted for, so editing the draft after
# approval makes the approval unusable (``HASH_MISMATCH``) without touching
# the approval row.  Deleting a draft cascades its approvals; the
# ``mail_actions`` log deliberately has no foreign keys so the record that a
# message was actually sent survives draft cleanup.  ``idempotency_key`` is
# UNIQUE, which is what guarantees one approval can be executed only once.
_MIGRATION_5 = """
CREATE TABLE IF NOT EXISTS drafts (
    id           TEXT PRIMARY KEY,
    account_id   TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    to_addr      TEXT NOT NULL DEFAULT '',
    cc_addr      TEXT NOT NULL DEFAULT '',
    subject      TEXT NOT NULL DEFAULT '',
    body         TEXT NOT NULL DEFAULT '',
    content_hash TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'draft',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drafts_account ON drafts (account_id);

CREATE TABLE IF NOT EXISTS approvals (
    id           TEXT PRIMARY KEY,
    draft_id     TEXT NOT NULL REFERENCES drafts (id) ON DELETE CASCADE,
    action       TEXT NOT NULL DEFAULT 'send',
    content_hash TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'pending',
    created_at   TEXT NOT NULL,
    expires_at   TEXT NOT NULL,
    decided_at   TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals (status);

CREATE TABLE IF NOT EXISTS mail_actions (
    id              TEXT PRIMARY KEY,
    approval_id     TEXT NOT NULL,
    draft_id        TEXT NOT NULL,
    action          TEXT NOT NULL DEFAULT 'send',
    result          TEXT NOT NULL,
    error           TEXT NOT NULL DEFAULT '',
    idempotency_key TEXT NOT NULL UNIQUE,
    executed_at     TEXT NOT NULL
);
"""


def _migrate_to_v6(conn: sqlite3.Connection) -> None:
    """Add the approval audit columns (``decided_via`` / ``decided_by``).

    ``ALTER TABLE ... ADD COLUMN`` has no ``IF NOT EXISTS``, so the column
    list is inspected first; running the migration twice (or on a database
    that already has the columns) is a no-op.  Existing decisions keep the
    empty default: a v5 approval has no recorded provenance, and inventing
    one would be worse than admitting the gap.
    """
    columns = {row[1] for row in conn.execute("PRAGMA table_info(approvals)")}
    if "decided_via" not in columns:
        conn.execute(
            "ALTER TABLE approvals ADD COLUMN decided_via TEXT NOT NULL DEFAULT ''"
        )
    if "decided_by" not in columns:
        conn.execute(
            "ALTER TABLE approvals ADD COLUMN decided_by TEXT NOT NULL DEFAULT ''"
        )


# Schema v7: conversation threading.  ``thread_id`` is ``<accountId>:<root>``
# so two accounts holding the same Message-ID never share a thread; the two
# raw header columns keep enough information to recompute (and therefore
# backfill) that id without refetching mail.  The add-column statements are
# guarded by a PRAGMA inspection because ``ADD COLUMN`` has no
# ``IF NOT EXISTS``; the indexes and the backfill in ``Store.migrate`` are
# repeatable.
def _migrate_to_v7(conn: sqlite3.Connection) -> None:
    columns = {row[1] for row in conn.execute("PRAGMA table_info(messages)")}
    additions = (
        ("thread_id", "TEXT NOT NULL DEFAULT ''"),
        ("in_reply_to", "TEXT NOT NULL DEFAULT ''"),
        # ``references`` is a SQL keyword (ADD COLUMN REFERENCES is parsed as
        # a foreign-key clause), hence the shortened column name.
        ("refs", "TEXT NOT NULL DEFAULT ''"),
    )
    for name, definition in additions:
        if name not in columns:
            conn.execute(f"ALTER TABLE messages ADD COLUMN {name} {definition}")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_messages_thread "
        "ON messages (account_id, thread_id)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_messages_thread_date "
        "ON messages (thread_id, date)"
    )


# Schema v8: attachment metadata only -- file bytes are downloaded on demand
# into ``<data-dir>/attachments`` and never stored in SQLite.  ``part_id`` is
# the IMAP body section (``2`` / ``1.3``) used by ``attachment.fetch`` when
# the user asks for the file.  ``attachments_synced`` marks a message whose
# attachment list has been extracted; rows from an older schema start at 0
# so ``attachment.backfill`` knows what still needs a refetch.
def _migrate_to_v8(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS attachments (
            id           TEXT PRIMARY KEY,
            message_id   TEXT NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
            filename     TEXT NOT NULL DEFAULT '',
            content_type TEXT NOT NULL DEFAULT '',
            size         INTEGER NOT NULL DEFAULT 0,
            part_id      TEXT NOT NULL DEFAULT '',
            inline       INTEGER NOT NULL DEFAULT 0,
            sha256       TEXT NOT NULL DEFAULT '',
            local_path   TEXT NOT NULL DEFAULT '',
            fetched_at   TEXT NOT NULL DEFAULT '',
            created_at   TEXT NOT NULL
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_attachments_message "
        "ON attachments (message_id)"
    )
    columns = {row[1] for row in conn.execute("PRAGMA table_info(messages)")}
    if "attachments_synced" not in columns:
        conn.execute(
            "ALTER TABLE messages ADD COLUMN attachments_synced "
            "INTEGER NOT NULL DEFAULT 0"
        )


# Schema v9: follow-up state and Agent summaries.  ``messages.todo_state`` is
# the per-message follow-up flag (``''`` = never registered, ``pending`` =
# needs attention, ``done`` = handled); ``todo_updated_at`` records the last
# change.  ``accounts.todo_baseline_done`` marks the first normal INBOX sync:
# its messages are a baseline (not "new mail") and only later arrivals are
# auto-registered as pending.  ``summaries`` is append-only Agent output bound
# to a message; key points and entities are JSON text so the schema never has
# to change when the Agent enriches them.
def _migrate_to_v9(conn: sqlite3.Connection) -> None:
    message_columns = {row[1] for row in conn.execute("PRAGMA table_info(messages)")}
    for name, definition in (
        ("todo_state", "TEXT NOT NULL DEFAULT ''"),
        ("todo_updated_at", "TEXT NOT NULL DEFAULT ''"),
    ):
        if name not in message_columns:
            conn.execute(f"ALTER TABLE messages ADD COLUMN {name} {definition}")

    account_columns = {row[1] for row in conn.execute("PRAGMA table_info(accounts)")}
    if "todo_baseline_done" not in account_columns:
        conn.execute(
            "ALTER TABLE accounts ADD COLUMN todo_baseline_done "
            "INTEGER NOT NULL DEFAULT 0"
        )

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS summaries (
            id         TEXT PRIMARY KEY,
            message_id TEXT NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
            thread_id  TEXT NOT NULL DEFAULT '',
            category   TEXT NOT NULL DEFAULT '',
            summary    TEXT NOT NULL,
            key_points TEXT NOT NULL DEFAULT '[]',
            entities   TEXT NOT NULL DEFAULT '{}',
            model      TEXT NOT NULL DEFAULT '',
            session_id TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_summaries_message "
        "ON summaries (message_id)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_summaries_thread "
        "ON summaries (thread_id)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_summaries_category "
        "ON summaries (category)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_messages_todo "
        "ON messages (todo_state, date)"
    )


# Schema v10: mailbox-address -> DSH session mapping.  One row per
# (account, email) so the same sender keeps reusing their session even after
# DSH restarts; ``email`` is always stored lowercased by the service layer.
# The account foreign key cascades so deleting an account drops its mappings.
def _migrate_to_v10(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS contact_sessions (
            id           TEXT PRIMARY KEY,
            account_id   TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
            email        TEXT NOT NULL,
            session_id   TEXT NOT NULL,
            workspace_id TEXT NOT NULL DEFAULT '',
            title        TEXT NOT NULL DEFAULT '',
            created_at   TEXT NOT NULL,
            updated_at   TEXT NOT NULL,
            UNIQUE (account_id, email)
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_contact_sessions_email "
        "ON contact_sessions (email)"
    )


# Schema v11: attachment "already handled" flag.  ``dismissed_at`` is empty
# until the user marks an attachment as dealt with; ``attachment.list
# pendingOnly=true`` then stops offering it, while the normal list still
# shows it with the timestamp.
def _migrate_to_v11(conn: sqlite3.Connection) -> None:
    columns = {row[1] for row in conn.execute("PRAGMA table_info(attachments)")}
    if "dismissed_at" not in columns:
        conn.execute(
            "ALTER TABLE attachments ADD COLUMN dismissed_at TEXT NOT NULL DEFAULT ''"
        )


# Schema v12: ``messages.body_purged_at`` records when the local body copy was
# deleted by ``admin.cleanup``.  Only messages that already have a summary may
# be purged; the row (subject/from/date/thread ids) and attachments stay, so
# the message can still be listed, found and re-fetched.
def _migrate_to_v12(conn: sqlite3.Connection) -> None:
    columns = {row[1] for row in conn.execute("PRAGMA table_info(messages)")}
    if "body_purged_at" not in columns:
        conn.execute(
            "ALTER TABLE messages ADD COLUMN body_purged_at TEXT NOT NULL DEFAULT ''"
        )


# Schema v13: per-account HTML signature, appended to outgoing mail by
# ``sender``.  Empty means "no signature" (plain-text sending, unchanged).
def _migrate_to_v13(conn: sqlite3.Connection) -> None:
    columns = {row[1] for row in conn.execute("PRAGMA table_info(accounts)")}
    if "signature_html" not in columns:
        conn.execute(
            "ALTER TABLE accounts ADD COLUMN signature_html TEXT NOT NULL DEFAULT ''"
        )


# Schema v14: signature images embedded in outgoing mail as ``cid:`` parts.
# One row per stored file; ``path`` is absolute under
# ``<data-dir>/signature-images``.  ``(account_id, sha256)`` is unique so the
# same upload is reused instead of written twice.
def _migrate_to_v14(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS signature_images (
            id         TEXT PRIMARY KEY,
            account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
            filename   TEXT NOT NULL DEFAULT '',
            mime       TEXT NOT NULL DEFAULT '',
            size       INTEGER NOT NULL DEFAULT 0,
            sha256     TEXT NOT NULL DEFAULT '',
            path       TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            UNIQUE (account_id, sha256)
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_signature_images_account "
        "ON signature_images (account_id)"
    )


# Schema v15: drafts may carry rich-text HTML (``body_html``).  The plain
# ``body`` stays the fallback and the approval hash covers both.
def _migrate_to_v15(conn: sqlite3.Connection) -> None:
    columns = {row[1] for row in conn.execute("PRAGMA table_info(drafts)")}
    if "body_html" not in columns:
        conn.execute(
            "ALTER TABLE drafts ADD COLUMN body_html TEXT NOT NULL DEFAULT ''"
        )


# Schema v16: custom user folders for the Knowledge Base (parallel to file-type
# grouping).  Deleting a folder cascades only its membership rows; underlying
# summaries and attachments are never deleted.
def _migrate_to_v16(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS kb_folders (
            id          TEXT PRIMARY KEY,
            name        TEXT NOT NULL,
            parent_id   TEXT NOT NULL DEFAULT '',
            created_at  TEXT NOT NULL,
            updated_at  TEXT NOT NULL
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_kb_folders_parent "
        "ON kb_folders (parent_id, name)"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS kb_folder_items (
            folder_id   TEXT NOT NULL,
            item_kind   TEXT NOT NULL,
            item_id     TEXT NOT NULL,
            added_at    TEXT NOT NULL,
            PRIMARY KEY (folder_id, item_kind, item_id),
            FOREIGN KEY (folder_id) REFERENCES kb_folders (id) ON DELETE CASCADE
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_kb_folder_items_item "
        "ON kb_folder_items (item_kind, item_id)"
    )


# Schema v17: collapsible contact groups, per-contact group_id, and blocked_senders.
def _migrate_to_v17(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS contact_groups (
            id          TEXT PRIMARY KEY,
            name        TEXT NOT NULL,
            created_at  TEXT NOT NULL,
            updated_at  TEXT NOT NULL
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_contact_groups_name "
        "ON contact_groups (name COLLATE NOCASE)"
    )
    cols = {
        row[1]
        for row in conn.execute("PRAGMA table_info(contacts)").fetchall()
    }
    if "group_id" not in cols:
        conn.execute(
            "ALTER TABLE contacts ADD COLUMN group_id TEXT NOT NULL DEFAULT ''"
        )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_contacts_group "
        "ON contacts (group_id, name)"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS blocked_senders (
            email       TEXT PRIMARY KEY COLLATE NOCASE,
            reason      TEXT NOT NULL DEFAULT '',
            created_at  TEXT NOT NULL
        )
        """
    )


def _migrate_to_v18(conn: sqlite3.Connection) -> None:
    """Add ``bcc_addr`` to ``drafts`` so drafts persist BCC recipients."""
    cols = {
        row[1]
        for row in conn.execute("PRAGMA table_info(drafts)").fetchall()
    }
    if "bcc_addr" not in cols:
        conn.execute(
            "ALTER TABLE drafts ADD COLUMN bcc_addr TEXT NOT NULL DEFAULT ''"
        )


def _migrate_to_v19(conn: sqlite3.Connection) -> None:
    """Add calendar tables and draft iMIP columns (idempotent)."""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS calendar_sources (
            id                       TEXT PRIMARY KEY,
            account_id               TEXT NOT NULL DEFAULT '',
            name                     TEXT NOT NULL,
            kind                     TEXT NOT NULL DEFAULT 'local',
            caldav_url               TEXT NOT NULL DEFAULT '',
            calendar_home_url        TEXT NOT NULL DEFAULT '',
            calendar_url             TEXT NOT NULL DEFAULT '',
            username                 TEXT NOT NULL DEFAULT '',
            password_blob            TEXT,
            reuse_account_credential INTEGER NOT NULL DEFAULT 0,
            color                    TEXT NOT NULL DEFAULT '#3b82f6',
            ctag                     TEXT NOT NULL DEFAULT '',
            sync_token               TEXT NOT NULL DEFAULT '',
            read_only                INTEGER NOT NULL DEFAULT 0,
            enabled                  INTEGER NOT NULL DEFAULT 1,
            last_sync_at             TEXT NOT NULL DEFAULT '',
            last_error               TEXT NOT NULL DEFAULT '',
            created_at               TEXT NOT NULL,
            updated_at               TEXT NOT NULL
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_cal_sources_account "
        "ON calendar_sources (account_id, kind)"
    )

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS calendar_events (
            id                     TEXT PRIMARY KEY,
            source_id              TEXT NOT NULL REFERENCES calendar_sources (id) ON DELETE CASCADE,
            account_id             TEXT NOT NULL DEFAULT '',
            uid                    TEXT NOT NULL,
            etag                   TEXT NOT NULL DEFAULT '',
            href                   TEXT NOT NULL DEFAULT '',
            title                  TEXT NOT NULL DEFAULT '',
            description            TEXT NOT NULL DEFAULT '',
            location               TEXT NOT NULL DEFAULT '',
            meeting_url            TEXT NOT NULL DEFAULT '',
            start_at               TEXT NOT NULL,
            end_at                 TEXT NOT NULL,
            timezone               TEXT NOT NULL DEFAULT 'Asia/Shanghai',
            all_day                INTEGER NOT NULL DEFAULT 0,
            rrule                  TEXT NOT NULL DEFAULT '',
            exdates_json           TEXT NOT NULL DEFAULT '[]',
            recurrence_id          TEXT NOT NULL DEFAULT '',
            status                 TEXT NOT NULL DEFAULT 'confirmed',
            busy_status            TEXT NOT NULL DEFAULT 'busy',
            color                  TEXT NOT NULL DEFAULT '',
            organizer_email        TEXT NOT NULL DEFAULT '',
            organizer_name         TEXT NOT NULL DEFAULT '',
            attendees_json         TEXT NOT NULL DEFAULT '[]',
            reminder_minutes       INTEGER,
            reminder_snoozed_until TEXT NOT NULL DEFAULT '',
            reminder_fired_for     TEXT NOT NULL DEFAULT '',
            source_message_id      TEXT NOT NULL DEFAULT '',
            ical_sequence          INTEGER NOT NULL DEFAULT 0,
            raw_ical               TEXT NOT NULL DEFAULT '',
            conflict_remote_ical   TEXT NOT NULL DEFAULT '',
            sync_state             TEXT NOT NULL DEFAULT 'synced',
            created_at             TEXT NOT NULL,
            updated_at             TEXT NOT NULL,
            UNIQUE (source_id, uid, recurrence_id)
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_cal_events_range "
        "ON calendar_events (start_at, end_at)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_cal_events_uid "
        "ON calendar_events (uid)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_cal_events_source_sync "
        "ON calendar_events (source_id, sync_state)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_cal_events_message "
        "ON calendar_events (source_message_id)"
    )

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS message_invites (
            id              TEXT PRIMARY KEY,
            message_id      TEXT NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
            account_id      TEXT NOT NULL DEFAULT '',
            uid             TEXT NOT NULL DEFAULT '',
            sequence        INTEGER NOT NULL DEFAULT 0,
            method          TEXT NOT NULL DEFAULT 'REQUEST',
            title           TEXT NOT NULL DEFAULT '',
            description     TEXT NOT NULL DEFAULT '',
            location        TEXT NOT NULL DEFAULT '',
            meeting_url     TEXT NOT NULL DEFAULT '',
            start_at        TEXT NOT NULL DEFAULT '',
            end_at          TEXT NOT NULL DEFAULT '',
            timezone        TEXT NOT NULL DEFAULT '',
            all_day         INTEGER NOT NULL DEFAULT 0,
            rrule           TEXT NOT NULL DEFAULT '',
            organizer_email TEXT NOT NULL DEFAULT '',
            organizer_name  TEXT NOT NULL DEFAULT '',
            attendees_json  TEXT NOT NULL DEFAULT '[]',
            raw_ical        TEXT NOT NULL DEFAULT '',
            rsvp_status     TEXT NOT NULL DEFAULT 'none',
            linked_event_id TEXT NOT NULL DEFAULT '',
            created_at      TEXT NOT NULL,
            updated_at      TEXT NOT NULL
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_msg_invites_message "
        "ON message_invites (message_id)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_msg_invites_uid "
        "ON message_invites (uid)"
    )

    draft_cols = {
        row[1]
        for row in conn.execute("PRAGMA table_info(drafts)").fetchall()
    }
    if "calendar_ics" not in draft_cols:
        conn.execute(
            "ALTER TABLE drafts ADD COLUMN calendar_ics TEXT NOT NULL DEFAULT ''"
        )
    if "calendar_method" not in draft_cols:
        conn.execute(
            "ALTER TABLE drafts ADD COLUMN calendar_method TEXT NOT NULL DEFAULT ''"
        )


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {row[1] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}


def _migrate_to_v20(conn: sqlite3.Connection) -> None:
    """Add provider/OAuth2 account metadata and remote sync anchors."""
    account_cols = _table_columns(conn, "accounts")
    if "provider" not in account_cols:
        conn.execute(
            "ALTER TABLE accounts ADD COLUMN provider TEXT NOT NULL DEFAULT 'custom'"
        )
    if "auth_type" not in account_cols:
        conn.execute(
            "ALTER TABLE accounts ADD COLUMN auth_type TEXT NOT NULL DEFAULT 'password'"
        )
    if "oauth_config" not in account_cols:
        conn.execute(
            "ALTER TABLE accounts ADD COLUMN oauth_config TEXT NOT NULL DEFAULT ''"
        )

    folder_cols = _table_columns(conn, "folders")
    if "remote_id" not in folder_cols:
        conn.execute(
            "ALTER TABLE folders ADD COLUMN remote_id TEXT NOT NULL DEFAULT ''"
        )

    message_cols = _table_columns(conn, "messages")
    if "remote_id" not in message_cols:
        conn.execute(
            "ALTER TABLE messages ADD COLUMN remote_id TEXT NOT NULL DEFAULT ''"
        )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_messages_remote "
        "ON messages (account_id, remote_id)"
    )

    sync_cols = _table_columns(conn, "sync_state")
    if "delta_token" not in sync_cols:
        conn.execute(
            "ALTER TABLE sync_state ADD COLUMN delta_token TEXT NOT NULL DEFAULT ''"
        )


MIGRATIONS: dict[int, Union[str, Callable[[sqlite3.Connection], None]]] = {
    1: _MIGRATION_1,
    2: _migrate_to_v2,
    3: _MIGRATION_3,
    4: _MIGRATION_4,
    5: _MIGRATION_5,
    6: _migrate_to_v6,
    7: _migrate_to_v7,
    8: _migrate_to_v8,
    9: _migrate_to_v9,
    10: _migrate_to_v10,
    11: _migrate_to_v11,
    12: _migrate_to_v12,
    13: _migrate_to_v13,
    14: _migrate_to_v14,
    15: _migrate_to_v15,
    16: _migrate_to_v16,
    17: _migrate_to_v17,
    18: _migrate_to_v18,
    19: _migrate_to_v19,
    20: _migrate_to_v20,
}

DEFAULT_CALENDAR_SOURCE_ID = "local_default"
CALENDAR_SOURCE_KINDS = ("local", "caldav", "google", "graph", "ics_url")
REMOTE_SYNC_CALENDAR_KINDS = ("caldav", "google", "graph", "ics_url")
REMOTE_WRITABLE_CALENDAR_KINDS = ("caldav", "google", "graph")
CALENDAR_EVENT_STATUSES = ("confirmed", "tentative", "cancelled")
CALENDAR_BUSY_STATUSES = ("busy", "free", "tentative")
CALENDAR_SYNC_STATES = ("synced", "dirty", "deleted", "conflict")
INVITE_METHODS = ("REQUEST", "CANCEL", "REPLY", "PUBLISH")
INVITE_RSVP_STATUSES = ("none", "accepted", "tentative", "declined")

_HEX_COLOR_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")


def normalize_hex_color(value: Any, *, default: str = "") -> str:
    """Validate and normalize a CSS hex color (#rgb or #rrggbb) to lowercase #rrggbb."""
    raw = str(value or "").strip()
    if not raw:
        return default
    if not _HEX_COLOR_RE.match(raw):
        raise ValueError(f"invalid hex color: {value!r} (expected #rrggbb)")
    if len(raw) == 4:
        r, g, b = raw[1], raw[2], raw[3]
        return f"#{r}{r}{g}{g}{b}{b}".lower()
    return raw.lower()

KB_ITEM_KINDS = ("attachment", "summary")

UNCATEGORIZED_GROUP_ID = ""
BLACKLIST_GROUP_ID = "__blacklist__"
BUILTIN_CONTACT_GROUP_IDS = ("", "__uncategorized__", "__blacklist__")
RESERVED_CONTACT_GROUP_NAMES = {"未分类", "黑名单", "uncategorized", "blacklist"}


def _extract_email_address(raw: str) -> str:
    """Return the normalized lowercase email address from a raw address string."""
    text = str(raw or "").strip()
    if not text:
        return ""
    _, addr = email.utils.parseaddr(text)
    clean = (addr or "").strip().lower()
    if clean and "@" in clean:
        return clean
    if "@" in text and " " not in text:
        return text.lower()
    return ""


# Columns of ``contacts`` a caller may change through ``contact.update``;
# iterating this tuple (instead of trusting request keys) keeps the SQL free
# of caller-controlled identifiers.
CONTACT_FIELDS = ("name", "email", "phone", "company", "title", "notes")

# Draft/approval state machines.  The store never validates a caller's value,
# but these tuples document the only statuses the service layer produces.
DRAFT_STATUSES = ("draft", "approved", "sent", "rejected")
APPROVAL_STATUSES = ("pending", "approved", "rejected", "expired")

# Approval audit values (schema v6).  The empty string means "not recorded"
# and is always accepted; it is what a v5 row or a bare ``approval.approve``
# call carries.
DECIDED_VIA_VALUES = ("prompt", "policy-never", "api")
DECIDED_BY_VALUES = ("user", "agent")

# Follow-up states (schema v9).  The empty string means "not registered"
# (baseline sync or mail imported by a backfill); the today list defaults to
# ``pending``.
TODO_STATES = ("", "pending", "done")

# Fixed Agent summary categories (schema v9); validated by the service layer.
SUMMARY_CATEGORIES = (
    "报价询价",
    "合同协议",
    "会议安排",
    "项目进展",
    "发票付款",
    "人事招聘",
    "通知公告",
    "其他",
)

# Protocol timestamps are fixed-width UTC, so plain string comparison is also
# chronological (``now >= expires_at`` is the approval expiry test).
TIMESTAMP_FORMAT = "%Y-%m-%dT%H:%M:%SZ"

# ``snippet()`` arguments shared by every search: highlight the matched term,
# elide with ``…`` and keep the excerpt short (12 tokens) so a hit never
# returns a whole body.
_FTS_SNIPPET = "snippet(messages_fts, -1, '«', '»', '…', 12)"


def _fts_query(query: str) -> str:
    """Turn free user input into a safe FTS5 ``AND`` query.

    FTS5 has its own query grammar (``*``, ``-``, ``OR``, ``NEAR(...)``,
    quotes, parentheses) and raises ``OperationalError`` on input that does
    not parse.  Splitting on whitespace and wrapping every term in a quoted
    string, with embedded quotes doubled, makes any input a literal phrase:
    ``合同 报表`` becomes ``"合同" "报表"`` (implicit AND).  Terms with no
    letter or digit carry no token for the tokenizer and are dropped; an
    input made only of punctuation therefore yields an empty query, which
    callers treat as "no hits" rather than sending ``MATCH ''``.
    """
    terms: list[str] = []
    for raw in _search_terms(query):
        terms.append('"' + raw.replace('"', '""') + '"')
    return " ".join(terms)


# FTS5's unicode61 tokenizer treats a run of CJK characters as ONE token, so
# searching 合同 never matches 合同确认书 — useless for Chinese mail.  Queries
# containing CJK therefore take a substring (LIKE) path; ASCII queries keep the
# faster FTS index.
_CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]")


def _search_terms(query: str) -> list[str]:
    """Whitespace terms that carry a character to match on.

    Surrounding quotes/parentheses are FTS syntax for users, not content, so
    they are stripped before either search path sees the term.
    """
    terms: list[str] = []
    for raw in str(query).split():
        cleaned = raw.strip('"\'()（）「」『』')
        if any(character.isalnum() for character in cleaned):
            terms.append(cleaned)
    return terms


def _like_pattern(term: str) -> str:
    """LIKE pattern with user wildcards escaped (paired with ``ESCAPE '\\'``)."""
    escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def _highlight(text: str, term: str, width: int = 40) -> str:
    """Substring excerpt with the hit wrapped in ``«»`` (matches the FTS path)."""
    source = text or ""
    index = source.lower().find(term.lower())
    if index < 0:
        return source[: width * 2]
    start = max(0, index - width)
    end = min(len(source), index + len(term) + width)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(source) else ""
    return (
        f"{prefix}{source[start:index]}"
        f"«{source[index:index + len(term)]}»"
        f"{source[index + len(term):end]}{suffix}"
    )


def _snippet_for(row, term: str) -> str:
    """Highlight the term in whichever field actually contains it."""
    for field in ("subject", "body_text", "from_addr", "to_addr"):
        try:
            text = row[field] or ""
        except (IndexError, KeyError):
            continue
        if term.lower() in text.lower():
            return _highlight(text, term)
    try:
        return (row["body_text"] or row["subject"] or "")[:80]
    except (IndexError, KeyError):
        return ""


def utc_now() -> str:
    """Protocol timestamp: ISO-8601 UTC with a ``Z`` suffix, second precision."""
    return datetime.now(timezone.utc).strftime(TIMESTAMP_FORMAT)


def add_minutes(timestamp: str, minutes: int) -> str:
    """Shift one protocol timestamp by ``minutes`` (used for approval TTLs)."""
    moment = datetime.strptime(timestamp, TIMESTAMP_FORMAT).replace(
        tzinfo=timezone.utc
    )
    return (moment + timedelta(minutes=int(minutes))).strftime(TIMESTAMP_FORMAT)


def utc_days_ago(days: int) -> str:
    """Protocol timestamp ``days`` ago (cutoff for ``admin.cleanup``)."""
    moment = datetime.now(timezone.utc) - timedelta(days=int(days))
    return moment.strftime(TIMESTAMP_FORMAT)


class Store:
    """Thin wrapper over one SQLite connection (shared by the service threads)."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        # The IDLE worker thread runs the IDLE-triggered sync, so the
        # connection is created in one thread and used from another.  Safety
        # comes from Service._lock (RLock), which serialises every RPC handler
        # and the IDLE callback, never from sqlite3's per-thread check.
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=NORMAL")
        self._conn.execute("PRAGMA busy_timeout=10000")
        self._conn.execute("PRAGMA cache_size=-16000")
        self._conn.execute("PRAGMA temp_store=MEMORY")
        self._conn.execute("PRAGMA foreign_keys=ON")
        self.migrate()

    # -- lifecycle ---------------------------------------------------------

    @property
    def schema_version(self) -> int:
        row = self._conn.execute("PRAGMA user_version").fetchone()
        return int(row[0]) if row is not None else 0

    def migrate(self) -> int:
        """Bring the database up to :data:`SCHEMA_VERSION`; safe to repeat.

        A brand-new database runs every migration in one go, so the per-step
        fsync cost is skipped (``synchronous=OFF`` while building the initial
        schema).  Existing databases keep the durable per-step commits.
        """
        version = self.schema_version
        fresh = version == 0
        if fresh:
            self._conn.execute("PRAGMA synchronous=OFF")
        try:
            while version < SCHEMA_VERSION:
                target = version + 1
                migration = MIGRATIONS.get(target)
                if migration is None:
                    raise RuntimeError(f"missing migration {target}")
                with self._conn:
                    if callable(migration):
                        migration(self._conn)
                    else:
                        self._conn.executescript(migration)
                    self._conn.execute(f"PRAGMA user_version={target}")
                version = target
        finally:
            if fresh:
                self._conn.execute("PRAGMA synchronous=NORMAL")
        if version >= 7:
            # A v6 mailbox has messages but no thread ids.  Recompute them once
            # (repeatable: with nothing left to fill this is a cheap no-op).
            self.backfill_threads()
        if version >= 19:
            self.ensure_default_calendar_source()
        return version

    def close(self) -> None:
        try:
            self._conn.close()
        except sqlite3.Error:
            pass

    def __enter__(self) -> "Store":
        return self

    def __exit__(self, *_exc_info) -> None:
        self.close()

    # -- accounts ----------------------------------------------------------

    @staticmethod
    def _parse_oauth_config(raw: Optional[str]) -> dict:
        if not raw:
            return {}
        try:
            parsed = json.loads(raw)
        except (TypeError, ValueError):
            return {}
        return parsed if isinstance(parsed, dict) else {}

    @staticmethod
    def _encode_oauth_config(config: Optional[dict]) -> str:
        if not config:
            return ""
        # Never accidentally persist secret keys in the plaintext oauth_config column.
        safe = {
            k: v
            for k, v in dict(config).items()
            if k not in ("accessToken", "refreshToken", "clientSecret", "password")
        }
        return json.dumps(safe, ensure_ascii=False, separators=(",", ":")) if safe else ""

    @classmethod
    def _account_to_dict(cls, row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "address": row["address"],
            "displayName": row["display_name"],
            "protocol": row["protocol"] or "imap",
            "provider": row["provider"] or "custom",
            "authType": row["auth_type"] or "password",
            "oauthConfig": cls._parse_oauth_config(row["oauth_config"]),
            "imapHost": row["imap_host"],
            "imapPort": int(row["imap_port"]),
            "imapSecurity": row["imap_security"],
            "smtpHost": row["smtp_host"],
            "smtpPort": int(row["smtp_port"]),
            "smtpSecurity": row["smtp_security"],
            "username": row["username"],
            "enabled": bool(row["enabled"]),
            "hasCredential": bool(row["password_blob"]),
            "signatureHtml": row["signature_html"],
            "createdAt": row["created_at"],
        }

    def list_accounts(self) -> list[dict]:
        rows = self._conn.execute(
            "SELECT * FROM accounts ORDER BY created_at ASC, id ASC"
        ).fetchall()
        return [self._account_to_dict(row) for row in rows]

    def get_account(self, account_id: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM accounts WHERE id = ?", (account_id,)
        ).fetchone()
        return self._account_to_dict(row) if row is not None else None

    def add_account(
        self,
        *,
        account_id: str,
        address: str,
        imap_host: str,
        imap_port: int,
        imap_security: str,
        username: str,
        display_name: str = "",
        protocol: str = "imap",
        provider: str = "custom",
        auth_type: str = "password",
        oauth_config: Optional[dict] = None,
        smtp_host: str = "",
        smtp_port: int = 465,
        smtp_security: str = "ssl",
        password_blob: Optional[str] = None,
        enabled: bool = True,
        created_at: Optional[str] = None,
    ) -> str:
        timestamp = created_at or utc_now()
        oauth_json = self._encode_oauth_config(oauth_config)
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO accounts (
                    id, address, display_name, protocol, provider, auth_type,
                    oauth_config, imap_host, imap_port, imap_security,
                    smtp_host, smtp_port, smtp_security, username,
                    password_blob, enabled, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    account_id,
                    address,
                    display_name,
                    protocol,
                    provider or "custom",
                    auth_type or "password",
                    oauth_json,
                    imap_host,
                    int(imap_port),
                    imap_security,
                    smtp_host,
                    int(smtp_port),
                    smtp_security,
                    username,
                    password_blob,
                    1 if enabled else 0,
                    timestamp,
                    timestamp,
                ),
            )
        return account_id

    def update_account_oauth_config(
        self, account_id: str, oauth_config: Optional[dict]
    ) -> bool:
        """Update non-secret OAuth metadata (e.g. expiresAt, clientId, tenantId)."""
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE accounts SET oauth_config = ?, updated_at = ? WHERE id = ?",
                (self._encode_oauth_config(oauth_config), utc_now(), account_id),
            )
        return cursor.rowcount > 0

    def update_account_auth(
        self,
        account_id: str,
        *,
        auth_type: str,
        oauth_config: Optional[dict],
        password_blob: str,
        provider: Optional[str] = None,
        address: Optional[str] = None,
        display_name: Optional[str] = None,
    ) -> Optional[str]:
        """Atomically update an account's OAuth metadata and encrypted token blob."""
        timestamp = utc_now()
        existing = self.get_account(account_id)
        if existing is None:
            return None
        with self._conn:
            cursor = self._conn.execute(
                """
                UPDATE accounts
                SET auth_type = ?,
                    oauth_config = ?,
                    password_blob = ?,
                    provider = ?,
                    address = ?,
                    display_name = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (
                    auth_type,
                    self._encode_oauth_config(oauth_config),
                    password_blob,
                    provider if provider is not None else existing["provider"],
                    address if address is not None else existing["address"],
                    display_name if display_name is not None else existing["displayName"],
                    timestamp,
                    account_id,
                ),
            )
        return timestamp if cursor.rowcount > 0 else None

    def remove_account(self, account_id: str) -> bool:
        with self._conn:
            cursor = self._conn.execute("DELETE FROM accounts WHERE id = ?", (account_id,))
        return cursor.rowcount > 0

    def set_credential(
        self, account_id: str, password_blob: Optional[str]
    ) -> Optional[str]:
        """Replace the stored DPAPI blob; returns the new ``updated_at``.

        ``None`` means the account id is unknown.  The plaintext never enters
        this layer: the service encrypts it first.
        """
        timestamp = utc_now()
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE accounts SET password_blob = ?, updated_at = ? WHERE id = ?",
                (password_blob, timestamp, account_id),
            )
        return timestamp if cursor.rowcount > 0 else None

    def set_account_signature(self, account_id: str, signature_html: str) -> bool:
        """Store the account's (already sanitised) HTML signature."""
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE accounts SET signature_html = ?, updated_at = ? WHERE id = ?",
                (signature_html, utc_now(), account_id),
            )
        return cursor.rowcount > 0

    def get_credential(self, account_id: str) -> Optional[str]:
        """Return the stored DPAPI blob (base64) or ``None``; never plaintext."""
        row = self._conn.execute(
            "SELECT password_blob FROM accounts WHERE id = ?", (account_id,)
        ).fetchone()
        if row is None or not row["password_blob"]:
            return None
        return str(row["password_blob"])

    def has_credential(self, account_id: str) -> bool:
        return self.get_credential(account_id) is not None

    def count_accounts(self) -> int:
        row = self._conn.execute("SELECT COUNT(*) AS n FROM accounts").fetchone()
        return int(row["n"])

    def get_todo_baseline_done(self, account_id: str) -> bool:
        """Whether the account's first normal INBOX sync has been recorded."""
        row = self._conn.execute(
            "SELECT todo_baseline_done FROM accounts WHERE id = ?", (account_id,)
        ).fetchone()
        return bool(row["todo_baseline_done"]) if row is not None else False

    def set_todo_baseline_done(self, account_id: str, done: bool = True) -> bool:
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE accounts SET todo_baseline_done = ? WHERE id = ?",
                (1 if done else 0, account_id),
            )
        return cursor.rowcount > 0

    # -- signature images (cid: parts) -------------------------------------

    @staticmethod
    def _signature_image_to_dict(row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "accountId": row["account_id"],
            "filename": row["filename"],
            "mime": row["mime"],
            "size": int(row["size"]),
            "sha256": row["sha256"],
            "path": row["path"],
            "createdAt": row["created_at"],
        }

    def get_signature_image(self, image_id: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM signature_images WHERE id = ?", (image_id,)
        ).fetchone()
        return self._signature_image_to_dict(row) if row is not None else None

    def get_signature_image_by_sha(
        self, account_id: str, sha256: str
    ) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM signature_images WHERE account_id = ? AND sha256 = ?",
            (account_id, sha256),
        ).fetchone()
        return self._signature_image_to_dict(row) if row is not None else None

    def list_signature_images(self, account_id: str) -> list[dict]:
        rows = self._conn.execute(
            "SELECT * FROM signature_images WHERE account_id = ? "
            "ORDER BY created_at ASC, id ASC",
            (account_id,),
        ).fetchall()
        return [self._signature_image_to_dict(row) for row in rows]

    def add_signature_image(
        self,
        *,
        account_id: str,
        filename: str,
        mime: str,
        size: int,
        sha256: str,
        path: str,
        image_id: Optional[str] = None,
        created_at: Optional[str] = None,
    ) -> dict:
        image_id = image_id or uuid.uuid4().hex
        timestamp = created_at or utc_now()
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO signature_images (
                    id, account_id, filename, mime, size, sha256, path, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    image_id,
                    account_id,
                    filename,
                    mime,
                    int(size),
                    sha256,
                    path,
                    timestamp,
                ),
            )
        return self.get_signature_image(image_id) or {}

    def delete_signature_image(self, image_id: str) -> Optional[dict]:
        """Delete one image row; returns the removed row (for its file path)."""
        image = self.get_signature_image(image_id)
        if image is None:
            return None
        with self._conn:
            self._conn.execute(
                "DELETE FROM signature_images WHERE id = ?", (image_id,)
            )
        return image

    # -- contact sessions (mailbox address -> DSH session) ----------------

    @staticmethod
    def _contact_session_to_dict(row: sqlite3.Row) -> dict:
        return {
            "accountId": row["account_id"],
            "email": row["email"],
            "sessionId": row["session_id"],
            "workspaceId": row["workspace_id"],
            "title": row["title"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }

    def get_contact_session(
        self,
        *,
        account_id: Optional[str] = None,
        email: str,
    ) -> Optional[dict]:
        """Look one mapping up by (account, email), or by email across accounts.

        The email is the caller-normalised (lowercased) value; without an
        account the most recently updated mapping for that address wins.
        """
        if account_id is None:
            row = self._conn.execute(
                "SELECT * FROM contact_sessions WHERE email = ? "
                "ORDER BY updated_at DESC, rowid DESC LIMIT 1",
                (email,),
            ).fetchone()
        else:
            row = self._conn.execute(
                "SELECT * FROM contact_sessions WHERE account_id = ? AND email = ?",
                (account_id, email),
            ).fetchone()
        return self._contact_session_to_dict(row) if row is not None else None

    def set_contact_session(
        self,
        *,
        account_id: str,
        email: str,
        session_id: str,
        workspace_id: Optional[str] = None,
        title: Optional[str] = None,
        now: Optional[str] = None,
    ) -> dict:
        """Upsert one mapping; omitted metadata keeps the stored value.

        The UNIQUE (account_id, email) constraint is what keeps exactly one
        row per sender per account, and ``updated_at`` moves on every write.
        """
        existing = self.get_contact_session(account_id=account_id, email=email) or {}
        workspace = (
            workspace_id
            if workspace_id is not None
            else str(existing.get("workspaceId") or "")
        )
        display_title = (
            title if title is not None else str(existing.get("title") or "")
        )
        timestamp = now or utc_now()
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO contact_sessions (
                    id, account_id, email, session_id, workspace_id,
                    title, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (account_id, email) DO UPDATE SET
                    session_id = excluded.session_id,
                    workspace_id = excluded.workspace_id,
                    title = excluded.title,
                    updated_at = excluded.updated_at
                """,
                (
                    f"csn_{uuid.uuid4().hex}",
                    account_id,
                    email,
                    session_id,
                    workspace,
                    display_title,
                    timestamp,
                    timestamp,
                ),
            )
        return self.get_contact_session(account_id=account_id, email=email) or {}

    def remove_contact_session(self, *, account_id: str, email: str) -> bool:
        with self._conn:
            cursor = self._conn.execute(
                "DELETE FROM contact_sessions WHERE account_id = ? AND email = ?",
                (account_id, email),
            )
        return cursor.rowcount > 0

    def list_contact_sessions(
        self, account_id: Optional[str] = None
    ) -> list[dict]:
        """Mappings ordered by most recent update, then email."""
        if account_id is None:
            rows = self._conn.execute(
                "SELECT * FROM contact_sessions "
                "ORDER BY updated_at DESC, email ASC"
            ).fetchall()
        else:
            rows = self._conn.execute(
                "SELECT * FROM contact_sessions WHERE account_id = ? "
                "ORDER BY updated_at DESC, email ASC",
                (account_id,),
            ).fetchall()
        return [self._contact_session_to_dict(row) for row in rows]

    def count_contact_sessions(self) -> int:
        row = self._conn.execute(
            "SELECT COUNT(*) AS n FROM contact_sessions"
        ).fetchone()
        return int(row["n"])

    # -- folders -----------------------------------------------------------

    def replace_folders(self, account_id: str, folders: Iterable[dict]) -> int:
        """Replace the cached folder list of one account with ``folders``."""
        rows = []
        for folder in folders:
            name = str(folder.get("name", ""))
            delimiter = folder.get("delimiter")
            flags = folder.get("flags") or []
            remote_id = str(folder.get("remoteId") or "")
            rows.append(
                (
                    account_id,
                    name,
                    "" if delimiter is None else str(delimiter),
                    json.dumps(list(flags), ensure_ascii=False),
                    remote_id,
                )
            )
        with self._conn:
            self._conn.execute("DELETE FROM folders WHERE account_id = ?", (account_id,))
            self._conn.executemany(
                "INSERT OR REPLACE INTO folders (account_id, name, delimiter, flags, remote_id) "
                "VALUES (?, ?, ?, ?, ?)",
                rows,
            )
        return len(rows)

    def list_folders(self, account_id: str) -> list[dict]:
        rows = self._conn.execute(
            "SELECT * FROM folders WHERE account_id = ? ORDER BY id ASC", (account_id,)
        ).fetchall()
        folders = []
        for row in rows:
            try:
                flags = json.loads(row["flags"]) if row["flags"] else []
            except json.JSONDecodeError:
                flags = []
            entry = {
                "name": row["name"],
                "delimiter": row["delimiter"],
                "flags": list(flags),
            }
            if row["remote_id"]:
                entry["remoteId"] = row["remote_id"]
            folders.append(entry)
        return folders

    def list_all_folders(self) -> dict[str, list[dict]]:
        """Return cached folders grouped by ``account_id``."""
        rows = self._conn.execute(
            "SELECT account_id, name, delimiter, flags, remote_id "
            "FROM folders ORDER BY account_id ASC, id ASC"
        ).fetchall()
        grouped: dict[str, list[dict]] = {}
        for row in rows:
            try:
                flags = json.loads(row["flags"]) if row["flags"] else []
            except json.JSONDecodeError:
                flags = []
            acc_id = str(row["account_id"])
            entry = {
                "name": row["name"],
                "delimiter": row["delimiter"],
                "flags": list(flags),
            }
            if row["remote_id"]:
                entry["remoteId"] = row["remote_id"]
            grouped.setdefault(acc_id, []).append(entry)
        return grouped

    def count_folders(self) -> int:
        row = self._conn.execute("SELECT COUNT(*) AS n FROM folders").fetchone()
        return int(row["n"])

    # -- sync state --------------------------------------------------------

    def get_sync_state(self, account_id: str, folder_name: str = "") -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM sync_state WHERE account_id = ? AND folder_name = ?",
            (account_id, folder_name),
        ).fetchone()
        if row is None:
            return None
        return {
            "accountId": row["account_id"],
            "folderName": row["folder_name"],
            "uidvalidity": row["uidvalidity"],
            "lastUid": int(row["last_uid"]),
            "lastSyncAt": row["last_sync_at"],
            "status": row["status"],
            "error": row["error"],
            "deltaToken": row["delta_token"] or "",
        }

    def set_sync_state(
        self,
        account_id: str,
        folder_name: str = "",
        *,
        uidvalidity: Optional[int] = None,
        last_uid: int = 0,
        last_sync_at: Optional[str] = None,
        status: str = "idle",
        error: str = "",
        delta_token: Optional[str] = None,
    ) -> None:
        if delta_token is None:
            existing = self.get_sync_state(account_id, folder_name)
            effective_delta = (existing or {}).get("deltaToken") or ""
        else:
            effective_delta = str(delta_token)
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO sync_state (
                    account_id, folder_name, uidvalidity, last_uid,
                    last_sync_at, status, error, delta_token
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (account_id, folder_name) DO UPDATE SET
                    uidvalidity = excluded.uidvalidity,
                    last_uid = excluded.last_uid,
                    last_sync_at = excluded.last_sync_at,
                    status = excluded.status,
                    error = excluded.error,
                    delta_token = excluded.delta_token
                """,
                (
                    account_id,
                    folder_name,
                    uidvalidity,
                    int(last_uid),
                    last_sync_at or "",
                    status,
                    error,
                    effective_delta,
                ),
            )

    def latest_sync_at(self) -> str:
        row = self._conn.execute("SELECT MAX(last_sync_at) AS latest FROM sync_state").fetchone()
        if row is None or not row["latest"]:
            return ""
        return str(row["latest"])

    # -- messages ----------------------------------------------------------

    @staticmethod
    def _message_summary(row: sqlite3.Row) -> dict:
        """Protocol shape for ``message.list`` (never the body)."""
        return {
            "id": row["id"],
            "accountId": row["account_id"],
            "folder": row["folder"],
            "uid": int(row["uid"]),
            "subject": row["subject"],
            "fromAddr": row["from_addr"],
            "toAddr": row["to_addr"],
            "date": row["date"],
            "snippet": row["snippet"],
            "seen": bool(row["seen"]),
            "threadId": row["thread_id"],
        }

    @classmethod
    def _message_detail(cls, row: sqlite3.Row) -> dict:
        """Protocol shape for ``message.get``: summary plus bodies and size."""
        detail = cls._message_summary(row)
        detail.update(
            {
                "ccAddr": row["cc_addr"],
                "text": row["body_text"],
                "html": row["body_html"],
                "size": int(row["size"]),
            }
        )
        if row["remote_id"]:
            detail["remoteId"] = row["remote_id"]
        return detail

    def _thread_lookup(self, account_id: str, reference: str) -> Optional[str]:
        """Thread of the oldest local message carrying ``reference`` as msg-id."""
        row = self._conn.execute(
            "SELECT thread_id FROM messages "
            "WHERE account_id = ? AND message_id = ? AND thread_id <> '' "
            "ORDER BY date ASC, rowid ASC LIMIT 1",
            (account_id, reference),
        ).fetchone()
        return str(row["thread_id"]) if row is not None else None

    def resolve_thread_id(
        self,
        account_id: str,
        message_id: str,
        references: str = "",
        in_reply_to: str = "",
    ) -> str:
        """Apply the thread merge rules against the rows already stored."""
        return threads.resolve_thread_id(
            account_id,
            message_id,
            references,
            in_reply_to,
            lambda reference: self._thread_lookup(account_id, reference),
        )

    def backfill_threads(self) -> int:
        """Fill ``thread_id`` (and missing ``message_id``) for existing rows.

        Rows are walked from oldest to newest so a reply usually finds its
        root already assigned.  A single dictionary of
        ``(account, message_id) -> thread_id`` is loaded up front, which keeps
        the whole backfill linear instead of one query per reference.  Safe to
        repeat: the second run finds no empty ``thread_id`` and returns 0.
        """
        try:
            pending = self._conn.execute(
                "SELECT id, account_id, message_id, in_reply_to, refs "
                "FROM messages WHERE thread_id = '' ORDER BY date ASC, rowid ASC"
            ).fetchall()
        except sqlite3.OperationalError:  # no messages table (never in practice)
            return 0
        if not pending:
            return 0

        known: dict[tuple[str, str], str] = {}
        for row in self._conn.execute(
            "SELECT account_id, message_id, thread_id FROM messages "
            "WHERE thread_id <> ''"
        ):
            if not row["message_id"]:
                continue
            known.setdefault(
                (row["account_id"], row["message_id"]), str(row["thread_id"])
            )

        updates: list[tuple[str, str, str]] = []
        for row in pending:
            account_id = str(row["account_id"])
            message_id = str(row["message_id"] or "") or f"<{row['id']}@mail-core>"
            chain = threads.reference_chain(
                row["refs"] or "", row["in_reply_to"] or ""
            )
            thread_id = ""
            for reference in chain:
                existing = known.get((account_id, reference))
                if existing:
                    thread_id = existing
                    break
            if not thread_id:
                root = chain[0] if chain else message_id
                thread_id = threads.thread_key(account_id, root)
            known.setdefault((account_id, message_id), thread_id)
            updates.append((thread_id, message_id, str(row["id"])))

        with self._conn:
            self._conn.executemany(
                "UPDATE messages SET thread_id = ?, message_id = ? WHERE id = ?",
                updates,
            )
        return len(updates)

    def insert_message(
        self,
        *,
        account_id: str,
        folder: str,
        uidvalidity: int,
        uid: int,
        message_id: str = "",
        in_reply_to: str = "",
        references: str = "",
        thread_id: str = "",
        subject: str = "",
        from_addr: str = "",
        to_addr: str = "",
        cc_addr: str = "",
        date: str = "",
        snippet: str = "",
        body_text: str = "",
        body_html: str = "",
        size: int = 0,
        seen: bool = False,
        attachments: Optional[Iterable[dict]] = None,
        todo_state: str = "",
        remote_id: str = "",
        created_at: Optional[str] = None,
    ) -> bool:
        """Store one synced message; returns ``True`` only when it is new.

        ``INSERT OR IGNORE`` plus the ``UNIQUE (account_id, folder,
        uidvalidity, uid)`` constraint makes re-syncing the same message a
        no-op, so the boolean is exactly "rowcount == 1".  ``thread_id`` is
        computed from the references against the rows already stored when the
        caller does not pass one.  ``attachments`` (the MIME metadata from
        :func:`mail_core.mime_parse.parse_message`) is written in the same
        transaction and marks the message as attachment-synced.
        ``todo_state`` is ``pending`` only for mail that arrived after the
        account's baseline sync (see ``sync``); everything else, including
        backfill imports, leaves it empty.
        """
        row_id = f"msg_{uuid.uuid4().hex}"
        if not message_id:
            # A mail without Message-ID still needs a stable identity for
            # threading; tie it to the row id, which lives as long as the row.
            message_id = f"<{row_id}@mail-core>"
        if not thread_id:
            thread_id = self.resolve_thread_id(
                account_id, message_id, references, in_reply_to
            )
        timestamp = created_at or utc_now()
        todo_updated_at = timestamp if todo_state else ""
        attachment_rows = self._attachment_rows(
            row_id, attachments or (), timestamp
        )
        with self._conn:
            cursor = self._conn.execute(
                """
                INSERT OR IGNORE INTO messages (
                    id, account_id, folder, uidvalidity, uid, message_id,
                    thread_id, in_reply_to, refs,
                    subject, from_addr, to_addr, cc_addr, date, snippet,
                    body_text, body_html, size, seen, attachments_synced,
                    todo_state, todo_updated_at, remote_id, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    row_id,
                    account_id,
                    folder,
                    int(uidvalidity),
                    int(uid),
                    message_id,
                    thread_id,
                    in_reply_to,
                    references,
                    subject,
                    from_addr,
                    to_addr,
                    cc_addr,
                    date,
                    snippet,
                    body_text,
                    body_html,
                    int(size),
                    1 if seen else 0,
                    1,
                    todo_state,
                    todo_updated_at,
                    str(remote_id or ""),
                    timestamp,
                ),
            )
            if cursor.rowcount > 0 and attachment_rows:
                self._conn.executemany(
                    """
                    INSERT INTO attachments (
                        id, message_id, filename, content_type, size,
                        part_id, inline, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    attachment_rows,
                )
        return cursor.rowcount > 0

    def get_message_by_remote_id(
        self, account_id: str, remote_id: str
    ) -> Optional[dict]:
        """Look up one synced message by ``(account_id, remote_id)``."""
        if not remote_id:
            return None
        row = self._conn.execute(
            "SELECT * FROM messages WHERE account_id = ? AND remote_id = ? LIMIT 1",
            (account_id, remote_id),
        ).fetchone()
        return self._message_detail(row) if row is not None else None

    def delete_message_by_remote_id(self, account_id: str, remote_id: str) -> bool:
        """Delete one synced message by ``(account_id, remote_id)``."""
        if not remote_id:
            return False
        with self._conn:
            cursor = self._conn.execute(
                "DELETE FROM messages WHERE account_id = ? AND remote_id = ?",
                (account_id, remote_id),
            )
        return cursor.rowcount > 0

    def get_message_remote_ids(self, message_ids: Iterable[str]) -> dict[str, str]:
        """Return ``{local_id: remote_id}`` for messages that have a remote_id."""
        ids = [str(mid) for mid in dict.fromkeys(message_ids) if mid]
        if not ids:
            return {}
        placeholders = ",".join("?" for _ in ids)
        rows = self._conn.execute(
            f"SELECT id, remote_id FROM messages WHERE id IN ({placeholders}) AND remote_id <> ''",
            ids,
        ).fetchall()
        return {str(row["id"]): str(row["remote_id"]) for row in rows}

    @staticmethod
    def _attachment_rows(
        message_id: str,
        attachments: Iterable[dict],
        created_at: str,
    ) -> list[tuple]:
        rows: list[tuple] = []
        for attachment in attachments:
            rows.append(
                (
                    f"att_{uuid.uuid4().hex}",
                    message_id,
                    str(attachment.get("filename", "") or ""),
                    str(attachment.get("contentType", "") or ""),
                    int(attachment.get("size", 0) or 0),
                    str(attachment.get("partId", "") or ""),
                    1 if attachment.get("inline") else 0,
                    created_at,
                )
            )
        return rows

    def insert_attachments(
        self,
        message_id: str,
        attachments: Iterable[dict],
        *,
        created_at: Optional[str] = None,
    ) -> int:
        """Insert attachment metadata for an existing message (idempotent-ish)."""
        rows = self._attachment_rows(
            message_id, attachments, created_at or utc_now()
        )
        with self._conn:
            if rows:
                self._conn.executemany(
                    """
                    INSERT INTO attachments (
                        id, message_id, filename, content_type, size,
                        part_id, inline, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    rows,
                )
            self._conn.execute(
                "UPDATE messages SET attachments_synced = 1 WHERE id = ?",
                (message_id,),
            )
        return len(rows)

    def replace_attachments(
        self,
        message_id: str,
        attachments: Iterable[dict],
        *,
        created_at: Optional[str] = None,
    ) -> int:
        """Replace the attachment list of a message (used by backfill)."""
        rows = self._attachment_rows(
            message_id, attachments, created_at or utc_now()
        )
        with self._conn:
            self._conn.execute(
                "DELETE FROM attachments WHERE message_id = ?", (message_id,)
            )
            if rows:
                self._conn.executemany(
                    """
                    INSERT INTO attachments (
                        id, message_id, filename, content_type, size,
                        part_id, inline, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    rows,
                )
            self._conn.execute(
                "UPDATE messages SET attachments_synced = 1 WHERE id = ?",
                (message_id,),
            )
        return len(rows)

    def mark_attachments_synced(self, message_id: str) -> bool:
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE messages SET attachments_synced = 1 WHERE id = ?",
                (message_id,),
            )
        return cursor.rowcount > 0

    def pending_attachment_messages(
        self,
        account_id: str,
        folder: Optional[str] = None,
        limit: int = 50,
    ) -> list[dict]:
        """Messages whose attachment metadata has not been extracted yet."""
        clauses = ["account_id = ?", "attachments_synced = 0"]
        args: list = [account_id]
        if folder is not None:
            clauses.append("folder = ?")
            args.append(folder)
        rows = self._conn.execute(
            f"""
            SELECT id, account_id, folder, uidvalidity, uid
            FROM messages WHERE {' AND '.join(clauses)}
            ORDER BY date DESC, rowid DESC LIMIT ?
            """,
            [*args, int(limit)],
        ).fetchall()
        return [
            {
                "id": row["id"],
                "accountId": row["account_id"],
                "folder": row["folder"],
                "uidvalidity": int(row["uidvalidity"]),
                "uid": int(row["uid"]),
            }
            for row in rows
        ]

    # -- attachment metadata -----------------------------------------------

    @staticmethod
    def _attachment_list_item(row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "messageId": row["message_id"],
            "subject": row["subject"],
            "fromAddr": row["from_addr"],
            "filename": row["filename"],
            "contentType": row["content_type"],
            "size": int(row["size"]),
            "fetchedAt": row["fetched_at"],
            "dismissedAt": row["dismissed_at"],
        }

    def list_attachments(
        self,
        *,
        message_id: Optional[str] = None,
        account_id: Optional[str] = None,
        pending_only: bool = False,
        include_inline: bool = False,
        limit: int = 200,
    ) -> list[dict]:
        """Attachment metadata joined with its message, newest mail first.

        Inline resources (HTML images, calendar parts) are not shown by
        default: they are not "attachments to analyse", even though their
        metadata is stored so ``attachment.get`` can still inspect it.
        ``pending_only`` means "still waiting for the user": the attachment
        was not dismissed and its mail is in the INBOX.  Downloading does not
        remove it — a handled attachment stays pending until the user marks it
        as done (``dismissed_at``).
        """
        clauses: list[str] = []
        args: list = []
        if message_id is not None:
            clauses.append("a.message_id = ?")
            args.append(message_id)
        if account_id is not None:
            clauses.append("m.account_id = ?")
            args.append(account_id)
        if pending_only:
            # Pending work only comes from the inbox: attachments of sent mail
            # (or any other folder) are not follow-up items.  The download
            # state is deliberately not part of the filter: downloading is
            # part of doing the work, dismissing is what closes it.
            clauses.append("a.dismissed_at = ''")
            clauses.append("m.folder = 'INBOX'")
        if not include_inline:
            clauses.append("a.inline = 0")
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        rows = self._conn.execute(
            f"""
            SELECT a.*, m.subject, m.from_addr
            FROM attachments a
            JOIN messages m ON m.id = a.message_id
            {where}
            ORDER BY m.date DESC, m.rowid DESC, a.id ASC
            LIMIT ?
            """,
            [*args, int(limit)],
        ).fetchall()
        return [self._attachment_list_item(row) for row in rows]

    def get_attachment(self, attachment_id: str) -> Optional[dict]:
        """Full attachment metadata plus the message fields a fetch needs."""
        row = self._conn.execute(
            """
            SELECT a.*, m.account_id, m.folder, m.uidvalidity, m.uid,
                   m.subject, m.from_addr
            FROM attachments a
            JOIN messages m ON m.id = a.message_id
            WHERE a.id = ?
            """,
            (attachment_id,),
        ).fetchone()
        if row is None:
            return None
        item = self._attachment_list_item(row)
        item.update(
            {
                "accountId": row["account_id"],
                "folder": row["folder"],
                "uidvalidity": int(row["uidvalidity"]),
                "uid": int(row["uid"]),
                "partId": row["part_id"],
                "inline": bool(row["inline"]),
                "sha256": row["sha256"],
                "path": row["local_path"],
                "downloaded": bool(row["fetched_at"] and row["local_path"]),
            }
        )
        return item

    def set_attachment_download(
        self,
        attachment_id: str,
        *,
        local_path: str,
        sha256: str,
        fetched_at: Optional[str] = None,
    ) -> bool:
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE attachments SET local_path = ?, sha256 = ?, fetched_at = ? "
                "WHERE id = ?",
                (local_path, sha256, fetched_at or utc_now(), attachment_id),
            )
        return cursor.rowcount > 0

    def clear_attachment_download(self, attachment_id: str) -> bool:
        """Forget the downloaded file of one attachment (metadata row stays).

        ``local_path`` / ``sha256`` / ``fetched_at`` are reset so the row shows
        up as not-downloaded again and ``attachment.fetch`` can refetch it.
        """
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE attachments "
                "SET local_path = '', sha256 = '', fetched_at = '' "
                "WHERE id = ?",
                (attachment_id,),
            )
        return cursor.rowcount > 0

    def dismiss_attachment(self, attachment_id: str) -> Optional[str]:
        """Mark one attachment as handled; returns its ``dismissed_at``.

        Repeated dismissal is a success and keeps the first timestamp; an
        unknown id returns ``None`` (the service maps that to ``NOT_FOUND``).
        """
        row = self._conn.execute(
            "SELECT dismissed_at FROM attachments WHERE id = ?", (attachment_id,)
        ).fetchone()
        if row is None:
            return None
        existing = str(row["dismissed_at"] or "")
        if existing:
            return existing
        timestamp = utc_now()
        with self._conn:
            self._conn.execute(
                "UPDATE attachments SET dismissed_at = ? WHERE id = ?",
                (timestamp, attachment_id),
            )
        return timestamp

    @staticmethod
    def _strip_trailing_separator(path: str) -> str:
        """Drop one trailing ``/`` or ``\\`` (keeping a bare root separator)."""
        if len(path) > 1 and path[-1] in "\\/":
            return path[:-1]
        return path

    def rebase_attachment_paths(self, old_prefix: str, new_prefix: str) -> int:
        """Rewrite stored attachment paths that live under ``old_prefix``.

        A row matches when its path equals the prefix or continues with a path
        separator, so ``C:\\old`` never rewrites ``C:\\older\\x``.  Trailing
        separators in either argument are tolerated.  Returns the number of
        rows changed (0 means nothing matched; repeated calls are no-ops).
        """
        old = self._strip_trailing_separator(str(old_prefix))
        new = self._strip_trailing_separator(str(new_prefix))
        if not old:
            return 0
        rows = self._conn.execute(
            "SELECT id, local_path FROM attachments WHERE local_path <> ''"
        ).fetchall()
        updates: list[tuple[str, str]] = []
        for row in rows:
            path = str(row["local_path"] or "")
            if not path.startswith(old):
                continue
            rest = path[len(old) :]
            if rest and rest[0] not in "\\/":
                continue
            updates.append((new + rest, str(row["id"])))
        if updates:
            with self._conn:
                self._conn.executemany(
                    "UPDATE attachments SET local_path = ? WHERE id = ?", updates
                )
        return len(updates)

    def cleanup_bodies(
        self,
        *,
        cutoff: str,
        limit: int = 200,
        dry_run: bool = False,
    ) -> dict:
        """Purge local bodies of old mail that already has an Agent summary.

        Never touches a message without a summary (the summary is the only
        surviving content, so there must be one first), never touches a
        message still in the follow-up queue (``todo_state='pending'``), and
        keeps every other column plus the attachment rows/metadata.  The
        ``body_purged_at`` marker makes repeated runs return ``cleaned: 0``.
        ``dry_run`` computes the same counts without writing.
        """
        rows = self._conn.execute(
            """
            SELECT m.id, m.todo_state,
                   EXISTS(
                       SELECT 1 FROM summaries s WHERE s.message_id = m.id
                   ) AS has_summary
            FROM messages m
            WHERE m.date <> '' AND m.date < ? AND m.body_purged_at = ''
            ORDER BY m.date ASC, m.rowid ASC
            LIMIT ?
            """,
            (cutoff, int(limit)),
        ).fetchall()

        skipped_no_summary = skipped_todo = 0
        cleanable: list[str] = []
        for row in rows:
            if not row["has_summary"]:
                skipped_no_summary += 1
            elif str(row["todo_state"] or "") == "pending":
                skipped_todo += 1
            else:
                cleanable.append(str(row["id"]))

        if not dry_run and cleanable:
            timestamp = utc_now()
            with self._conn:
                self._conn.executemany(
                    """
                    UPDATE messages
                    SET body_text = '', body_html = '', body_purged_at = ?
                    WHERE id = ?
                    """,
                    [(timestamp, message_id) for message_id in cleanable],
                )
        return {
            "candidates": len(rows),
            "cleaned": len(cleanable),
            "skippedNoSummary": skipped_no_summary,
            "skippedTodo": skipped_todo,
        }

    def count_attachments(self, message_id: Optional[str] = None) -> int:
        if message_id is None:
            row = self._conn.execute(
                "SELECT COUNT(*) AS n FROM attachments"
            ).fetchone()
        else:
            row = self._conn.execute(
                "SELECT COUNT(*) AS n FROM attachments WHERE message_id = ?",
                (message_id,),
            ).fetchone()
        return int(row["n"])

    @staticmethod
    def _folder_where(folder: str) -> tuple[str, str]:
        if folder.upper() == "INBOX":
            return "UPPER(folder) = UPPER(?)", folder
        return "folder = ?", folder

    def list_messages(
        self,
        *,
        account_id: Optional[str] = None,
        folder: Optional[str] = None,
        unread_only: bool = False,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[int, list[dict]]:
        """Return ``(total, page)`` ordered by ``date`` descending."""
        clauses: list[str] = []
        args: list = []
        if account_id is not None:
            clauses.append("account_id = ?")
            args.append(account_id)
        if folder is not None:
            clause, value = self._folder_where(folder)
            clauses.append(clause)
            args.append(value)
        if unread_only:
            clauses.append("seen = 0")
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""

        total_row = self._conn.execute(
            f"SELECT COUNT(*) AS n FROM messages{where}", args
        ).fetchone()
        total = int(total_row["n"])

        rows = self._conn.execute(
            f"""
            SELECT * FROM messages{where}
            ORDER BY date DESC, uid DESC, rowid DESC
            LIMIT ? OFFSET ?
            """,
            [*args, int(limit), int(offset)],
        ).fetchall()
        return total, [self._message_summary(row) for row in rows]

    def get_message(self, message_id: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM messages WHERE id = ?", (message_id,)
        ).fetchone()
        return self._message_detail(row) if row is not None else None

    def mark_message_seen(self, message_id: str) -> bool:
        """Set ``seen = 1`` locally; ``False`` if absent or already seen."""
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE messages SET seen = 1 WHERE id = ? AND seen = 0",
                (message_id,),
            )
        return cursor.rowcount > 0

    def set_message_seen_flag(
        self, account_id: str, folder: str, uid: int, seen: bool
    ) -> bool:
        """Sync one folder row's ``seen`` flag; ``False`` when unchanged/absent.

        Scoped to (account, folder, uid) so a FLAGS refresh can never touch a
        different folder or account, and the ``seen <> ?`` guard means an
        unchanged flag performs no write.
        """
        value = 1 if seen else 0
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE messages SET seen = ? "
                "WHERE account_id = ? AND folder = ? AND uid = ? AND seen <> ?",
                (value, account_id, folder, int(uid), value),
            )
        return cursor.rowcount > 0

    def batch_set_message_seen_flags(
        self, account_id: str, folder: str, flag_map: dict[int, bool]
    ) -> int:
        """Sync many folder rows' ``seen`` flags in one SQLite transaction."""
        if not flag_map:
            return 0
        updated = 0
        with self._conn:
            for uid, seen in flag_map.items():
                value = 1 if seen else 0
                cursor = self._conn.execute(
                    "UPDATE messages SET seen = ? "
                    "WHERE account_id = ? AND folder = ? AND uid = ? AND seen <> ?",
                    (value, account_id, folder, int(uid), value),
                )
                if cursor.rowcount > 0:
                    updated += 1
        return updated

    def update_message_html(self, message_id: str, body_html: str) -> bool:
        """Replace cached ``body_html`` for one message (used after hydrating cid: images)."""
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE messages SET body_html = ? WHERE id = ?",
                (str(body_html or ""), message_id),
            )
        return cursor.rowcount > 0

    def set_message_seen_by_id(self, message_id: str, seen: bool) -> bool:
        """Set one row's ``seen`` by id; unchanged/absent rows are not written."""
        value = 1 if seen else 0
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE messages SET seen = ? WHERE id = ? AND seen <> ?",
                (value, message_id, value),
            )
        return cursor.rowcount > 0

    def delete_messages_by_ids(self, message_ids: Iterable[str]) -> int:
        """Delete several rows (attachments cascade); returns rows removed."""
        ids = list(dict.fromkeys(str(item) for item in message_ids))
        if not ids:
            return 0
        placeholders = ", ".join("?" for _ in ids)
        with self._conn:
            cursor = self._conn.execute(
                f"DELETE FROM messages WHERE id IN ({placeholders})", ids
            )
        return cursor.rowcount

    def delete_messages(self, account_id: str, folder: str) -> int:
        """Drop the cached rows of one folder (used when UIDVALIDITY changed)."""
        with self._conn:
            cursor = self._conn.execute(
                "DELETE FROM messages WHERE account_id = ? AND folder = ?",
                (account_id, folder),
            )
        return cursor.rowcount

    def delete_message(self, message_id: str) -> bool:
        """Delete one cached message row; ``False`` when it was already gone.

        The FTS triggers keep the search index in step; the caller only gets
        here after the server operation succeeded, so a failed delete leaves
        the row (and its body) in place.
        """
        with self._conn:
            cursor = self._conn.execute(
                "DELETE FROM messages WHERE id = ?", (message_id,)
            )
        return cursor.rowcount > 0

    def count_messages(self) -> int:
        row = self._conn.execute("SELECT COUNT(*) AS n FROM messages").fetchone()
        return int(row["n"])

    def count_unread_messages(
        self,
        folder: Optional[str] = "INBOX",
        *,
        account_id: Optional[str] = None,
    ) -> int:
        clauses = ["seen = 0"]
        args: list = []
        if folder:
            clause, value = self._folder_where(folder)
            clauses.append(clause)
            args.append(value)
        if account_id is not None:
            clauses.append("account_id = ?")
            args.append(account_id)
        where = " AND ".join(clauses)
        row = self._conn.execute(
            f"SELECT COUNT(*) AS n FROM messages WHERE {where}",
            args,
        ).fetchone()
        return int(row["n"])

    def count_unread_by_account(
        self, folder: Optional[str] = "INBOX"
    ) -> dict[str, int]:
        clauses = ["seen = 0"]
        args: list = []
        if folder:
            clause, value = self._folder_where(folder)
            clauses.append(clause)
            args.append(value)
        where = " AND ".join(clauses)
        rows = self._conn.execute(
            f"SELECT account_id, COUNT(*) AS n FROM messages WHERE {where} GROUP BY account_id",
            args,
        ).fetchall()
        return {
            str(row["account_id"]): int(row["n"])
            for row in rows
            if int(row["n"]) > 0
        }

    def count_unread_by_folder(self) -> dict[str, dict[str, int]]:
        """Return unread counts grouped as ``{account_id: {folder: count}}``."""
        rows = self._conn.execute(
            "SELECT account_id, folder, COUNT(*) AS n FROM messages "
            "WHERE seen = 0 GROUP BY account_id, folder"
        ).fetchall()
        grouped: dict[str, dict[str, int]] = {}
        for row in rows:
            count = int(row["n"])
            if count <= 0:
                continue
            acc_id = str(row["account_id"])
            folder = str(row["folder"])
            grouped.setdefault(acc_id, {})[folder] = count
        return grouped

    def list_unread_messages(
        self,
        *,
        folder: Optional[str] = "INBOX",
        account_id: Optional[str] = None,
    ) -> list[dict]:
        clauses = ["seen = 0"]
        args: list = []
        if folder:
            clause, value = self._folder_where(folder)
            clauses.append(clause)
            args.append(value)
        if account_id is not None:
            clauses.append("account_id = ?")
            args.append(account_id)
        where = " AND ".join(clauses)
        rows = self._conn.execute(
            f"SELECT id, account_id, folder, uid FROM messages WHERE {where}",
            args,
        ).fetchall()
        return [
            {
                "id": str(row["id"]),
                "accountId": str(row["account_id"]),
                "folder": str(row["folder"]),
                "uid": int(row["uid"]),
            }
            for row in rows
        ]

    def mark_all_seen(
        self,
        *,
        folder: Optional[str] = "INBOX",
        account_id: Optional[str] = None,
    ) -> int:
        clauses = ["seen = 0"]
        args: list = []
        if folder:
            clause, value = self._folder_where(folder)
            clauses.append(clause)
            args.append(value)
        if account_id is not None:
            clauses.append("account_id = ?")
            args.append(account_id)
        where = " AND ".join(clauses)
        with self._conn:
            cursor = self._conn.execute(
                f"UPDATE messages SET seen = 1 WHERE {where}",
                args,
            )
        return cursor.rowcount

    def list_message_uids(
        self,
        account_id: str,
        folder: str,
        uidvalidity: Optional[int] = None,
    ) -> set[int]:
        """UIDs already stored for one folder (optionally for one UIDVALIDITY).

        ``history.backfill`` uses this to skip messages it already has, so a
        repeated backfill does not refetch the whole older window.
        """
        if uidvalidity is None:
            rows = self._conn.execute(
                "SELECT uid FROM messages WHERE account_id = ? AND folder = ?",
                (account_id, folder),
            ).fetchall()
        else:
            rows = self._conn.execute(
                "SELECT uid FROM messages "
                "WHERE account_id = ? AND folder = ? AND uidvalidity = ?",
                (account_id, folder, int(uidvalidity)),
            ).fetchall()
        return {int(row["uid"]) for row in rows}

    def oldest_message_date(self, account_id: str, folder: str) -> str:
        """Oldest non-empty ``date`` locally stored for one folder ("" if none)."""
        row = self._conn.execute(
            "SELECT MIN(date) AS oldest FROM messages "
            "WHERE account_id = ? AND folder = ? AND date <> ''",
            (account_id, folder),
        ).fetchone()
        return str(row["oldest"] or "") if row is not None else ""

    # -- threads -----------------------------------------------------------

    @staticmethod
    def _participants(rows: Iterable[sqlite3.Row]) -> list[str]:
        """Distinct addresses in a thread, in order of first appearance."""
        seen: set[str] = set()
        participants: list[str] = []
        for row in rows:
            for field in ("from_addr", "to_addr", "cc_addr"):
                value = row[field] or ""
                for _name, address in email.utils.getaddresses([value]):
                    address = address.strip()
                    if not address:
                        continue
                    key = address.lower()
                    if key in seen:
                        continue
                    seen.add(key)
                    participants.append(address)
        return participants

    def list_threads(
        self,
        *,
        account_id: Optional[str] = None,
        folder: Optional[str] = None,
        limit: int = 50,
    ) -> list[dict]:
        """Thread summaries, newest activity first.

        ``messageCount`` / ``unreadCount`` / ``lastDate`` aggregate only the
        messages matching ``account_id`` / ``folder``; the subject and the
        participant list come from the thread's oldest message.
        """
        clauses = ["thread_id <> ''"]
        args: list = []
        if account_id is not None:
            clauses.append("account_id = ?")
            args.append(account_id)
        if folder is not None:
            clauses.append("folder = ?")
            args.append(folder)
        where = " AND ".join(clauses)

        summaries = self._conn.execute(
            f"""
            SELECT thread_id,
                   COUNT(*) AS message_count,
                   COALESCE(MAX(date), '') AS last_date,
                   SUM(CASE WHEN seen = 0 THEN 1 ELSE 0 END) AS unread_count
            FROM messages
            WHERE {where}
            GROUP BY thread_id
            ORDER BY last_date DESC, thread_id ASC
            LIMIT ?
            """,
            [*args, int(limit)],
        ).fetchall()
        if not summaries:
            return []

        thread_ids = [str(row["thread_id"]) for row in summaries]
        placeholders = ", ".join("?" for _ in thread_ids)
        members = self._conn.execute(
            f"""
            SELECT * FROM messages
            WHERE thread_id IN ({placeholders}) AND {where}
            ORDER BY date ASC, rowid ASC
            """,
            [*thread_ids, *args],
        ).fetchall()
        grouped: dict[str, list[sqlite3.Row]] = {}
        for row in members:
            grouped.setdefault(str(row["thread_id"]), []).append(row)

        result: list[dict] = []
        for summary in summaries:
            thread_id = str(summary["thread_id"])
            rows = grouped.get(thread_id, [])
            result.append(
                {
                    "threadId": thread_id,
                    "subject": rows[0]["subject"] if rows else "",
                    "messageCount": int(summary["message_count"]),
                    "lastDate": str(summary["last_date"] or ""),
                    "unreadCount": int(summary["unread_count"] or 0),
                    "participants": self._participants(rows),
                }
            )
        return result

    def get_thread(self, thread_id: str) -> Optional[dict]:
        """One thread with its messages in chronological order."""
        rows = self._conn.execute(
            "SELECT * FROM messages WHERE thread_id = ? "
            "ORDER BY date ASC, rowid ASC",
            (thread_id,),
        ).fetchall()
        if not rows:
            return None
        return {
            "threadId": thread_id,
            "subject": rows[0]["subject"],
            "messages": [self._message_summary(row) for row in rows],
        }

    # -- follow-ups (todo) -------------------------------------------------

    @staticmethod
    def _todo_item(row: sqlite3.Row) -> dict:
        """Protocol shape for ``todo.list`` (no full body, a short excerpt)."""
        return {
            "messageId": row["id"],
            "subject": row["subject"],
            "fromAddr": row["from_addr"],
            "date": row["date"],
            "folder": row["folder"],
            "todoState": row["todo_state"],
            "hasSummary": bool(row["has_summary"]),
            "attachmentCount": int(row["attachment_count"] or 0),
            "snippet": row["snippet"] or "",
            "bodyExcerpt": row["body_excerpt"] or "",
        }

    def list_todos(
        self,
        *,
        account_id: Optional[str] = None,
        state: str = "pending",
        limit: int = 50,
    ) -> list[dict]:
        """Messages in one follow-up state, newest mail first.

        ``hasSummary`` and ``attachmentCount`` are computed in the same query
        so the follow-up list can render badges without extra round trips;
        inline MIME resources are not counted as attachments.  The card also
        gets the stored ``snippet`` and the first 1500 characters of the plain
        body (never the whole message).
        """
        clauses = ["m.todo_state = ?"]
        args: list[object] = [state]
        if account_id is not None:
            clauses.append("m.account_id = ?")
            args.append(account_id)
        where = " AND ".join(clauses)
        rows = self._conn.execute(
            f"""
            SELECT m.id, m.subject, m.from_addr, m.date, m.folder, m.todo_state,
                   m.snippet AS snippet,
                   substr(coalesce(m.body_text, ''), 1, 1500) AS body_excerpt,
                   EXISTS(
                       SELECT 1 FROM summaries s WHERE s.message_id = m.id
                   ) AS has_summary,
                   (
                       SELECT COUNT(*) FROM attachments a
                       WHERE a.message_id = m.id AND a.inline = 0
                   ) AS attachment_count
            FROM messages m
            WHERE {where}
            ORDER BY m.date DESC, m.rowid DESC
            LIMIT ?
            """,
            [*args, int(limit)],
        ).fetchall()
        return [self._todo_item(row) for row in rows]

    def set_todo_state(self, message_id: str, state: str) -> bool:
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE messages SET todo_state = ?, todo_updated_at = ? "
                "WHERE id = ?",
                (state, utc_now(), message_id),
            )
        return cursor.rowcount > 0

    def messages_matching_subject(
        self, core: str, *, exclude_id: str = "", limit: int = 20
    ) -> list[dict]:
        """Messages whose subject contains the normalised core (LIKE)."""
        if not core:
            return []
        clauses = ["subject LIKE ? ESCAPE '\\'"]
        args: list[object] = [_like_pattern(core)]
        if exclude_id:
            clauses.append("id <> ?")
            args.append(exclude_id)
        rows = self._conn.execute(
            f"""
            SELECT * FROM messages
            WHERE {' AND '.join(clauses)}
            ORDER BY date DESC, rowid DESC
            LIMIT ?
            """,
            [*args, int(limit)],
        ).fetchall()
        return [self._message_summary(row) for row in rows]

    def messages_from_addresses(
        self,
        addresses: Iterable[str],
        *,
        exclude_id: str = "",
        limit: int = 20,
    ) -> list[dict]:
        """Messages sent by any of ``addresses`` (substring on ``from_addr``)."""
        patterns: list[str] = []
        for address in addresses:
            text = str(address or "").strip()
            if text:
                pattern = _like_pattern(text)
                if pattern not in patterns:
                    patterns.append(pattern)
        if not patterns:
            return []
        clauses = ["(" + " OR ".join("from_addr LIKE ? ESCAPE '\\'" for _ in patterns) + ")"]
        args: list[object] = list(patterns)
        if exclude_id:
            clauses.append("id <> ?")
            args.append(exclude_id)
        rows = self._conn.execute(
            f"""
            SELECT * FROM messages
            WHERE {' AND '.join(clauses)}
            ORDER BY date DESC, rowid DESC
            LIMIT ?
            """,
            [*args, int(limit)],
        ).fetchall()
        return [self._message_summary(row) for row in rows]

    # -- summaries ---------------------------------------------------------

    @staticmethod
    def _summary_to_dict(row: sqlite3.Row) -> dict:
        try:
            key_points = json.loads(row["key_points"]) if row["key_points"] else []
        except (TypeError, json.JSONDecodeError):
            key_points = []
        try:
            entities = json.loads(row["entities"]) if row["entities"] else {}
        except (TypeError, json.JSONDecodeError):
            entities = {}
        item = {
            "id": row["id"],
            "messageId": row["message_id"],
            "threadId": row["thread_id"],
            "category": row["category"],
            "summary": row["summary"],
            "keyPoints": key_points if isinstance(key_points, list) else [],
            "entities": entities if isinstance(entities, dict) else {},
            "model": row["model"],
            "sessionId": row["session_id"],
            "createdAt": row["created_at"],
        }
        try:
            item["subject"] = row["subject"]
        except (IndexError, KeyError):
            pass
        return item

    def add_summary(
        self,
        *,
        message_id: str,
        thread_id: str = "",
        category: str = "",
        summary: str,
        key_points: Optional[Iterable[str]] = None,
        entities: Optional[dict] = None,
        model: str = "",
        session_id: str = "",
        created_at: Optional[str] = None,
    ) -> dict:
        """Append one Agent summary; returns the stored row."""
        summary_id = f"sum_{uuid.uuid4().hex}"
        timestamp = created_at or utc_now()
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO summaries (
                    id, message_id, thread_id, category, summary,
                    key_points, entities, model, session_id, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    summary_id,
                    message_id,
                    thread_id,
                    category,
                    summary,
                    json.dumps(list(key_points or []), ensure_ascii=False),
                    json.dumps(dict(entities or {}), ensure_ascii=False),
                    model,
                    session_id,
                    timestamp,
                ),
            )
        return self.get_summary(summary_id) or {
            "id": summary_id,
            "createdAt": timestamp,
        }

    def get_summary(self, summary_id: str) -> Optional[dict]:
        row = self._conn.execute(
            """
            SELECT s.*, m.subject FROM summaries s
            JOIN messages m ON m.id = s.message_id
            WHERE s.id = ?
            """,
            (summary_id,),
        ).fetchone()
        return self._summary_to_dict(row) if row is not None else None

    def list_summaries(
        self,
        *,
        message_id: Optional[str] = None,
        thread_id: Optional[str] = None,
        category: Optional[str] = None,
        message_ids: Optional[Iterable[str]] = None,
        limit: int = 50,
        ascending: bool = False,
    ) -> list[dict]:
        """Summaries newest first (or chronologically for context building)."""
        clauses: list[str] = []
        args: list[object] = []
        if message_id is not None:
            clauses.append("s.message_id = ?")
            args.append(message_id)
        if thread_id is not None:
            clauses.append("s.thread_id = ?")
            args.append(thread_id)
        if category is not None:
            clauses.append("s.category = ?")
            args.append(category)
        if message_ids is not None:
            ids = [str(item) for item in message_ids]
            if not ids:
                return []
            placeholders = ", ".join("?" for _ in ids)
            clauses.append(f"s.message_id IN ({placeholders})")
            args.extend(ids)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        order = "ASC" if ascending else "DESC"
        rows = self._conn.execute(
            f"""
            SELECT s.*, m.subject FROM summaries s
            JOIN messages m ON m.id = s.message_id
            {where}
            ORDER BY s.created_at {order}, s.id {order}
            LIMIT ?
            """,
            [*args, int(limit)],
        ).fetchall()
        return [self._summary_to_dict(row) for row in rows]

    def count_summaries(self) -> int:
        row = self._conn.execute("SELECT COUNT(*) AS n FROM summaries").fetchone()
        return int(row["n"])

    def remove_summary(self, summary_id: str) -> bool:
        """Delete one summary row; the message/todo/attachments stay untouched."""
        with self._conn:
            cursor = self._conn.execute(
                "DELETE FROM summaries WHERE id = ?", (summary_id,)
            )
            if cursor.rowcount > 0:
                self._conn.execute(
                    "DELETE FROM kb_folder_items WHERE item_kind = 'summary' AND item_id = ?",
                    (summary_id,),
                )
        return cursor.rowcount > 0

    # -- contacts ----------------------------------------------------------

    @staticmethod
    def _contact_to_dict(row: sqlite3.Row) -> dict:
        keys = row.keys()
        return {
            "id": row["id"],
            "name": row["name"],
            "email": row["email"],
            "phone": row["phone"],
            "company": row["company"],
            "title": row["title"],
            "notes": row["notes"],
            "groupId": row["group_id"] if "group_id" in keys else "",
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }

    def _normalize_contact_group_id(self, group_id: Optional[str]) -> str:
        raw = str(group_id or "").strip()
        if not raw or raw == "__uncategorized__":
            return UNCATEGORIZED_GROUP_ID
        if raw == BLACKLIST_GROUP_ID:
            return BLACKLIST_GROUP_ID
        exists = self._conn.execute(
            "SELECT 1 FROM contact_groups WHERE id = ?", (raw,)
        ).fetchone()
        if exists is None:
            raise LookupError("contact group not found")
        return raw

    def _has_other_blacklisted_contact(self, email_addr: str, exclude_id: str = "") -> bool:
        clean = _extract_email_address(email_addr)
        if not clean:
            return False
        rows = self._conn.execute(
            "SELECT id, email FROM contacts WHERE group_id = ?",
            (BLACKLIST_GROUP_ID,),
        ).fetchall()
        for row in rows:
            if exclude_id and row["id"] == exclude_id:
                continue
            if _extract_email_address(row["email"]) == clean:
                return True
        return False

    def list_contacts(self) -> list[dict]:
        """Address book entries ordered by ``name`` (then id, for stability)."""
        rows = self._conn.execute(
            "SELECT * FROM contacts ORDER BY name ASC, id ASC"
        ).fetchall()
        return [self._contact_to_dict(row) for row in rows]

    def get_contact(self, contact_id: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM contacts WHERE id = ?", (contact_id,)
        ).fetchone()
        return self._contact_to_dict(row) if row is not None else None

    def find_contact_by_email(self, email_addr: str) -> Optional[dict]:
        clean = _extract_email_address(email_addr)
        if not clean:
            return None
        rows = self._conn.execute(
            "SELECT * FROM contacts ORDER BY created_at ASC, id ASC"
        ).fetchall()
        for row in rows:
            if _extract_email_address(row["email"]) == clean:
                return self._contact_to_dict(row)
        return None

    def suggest_recipients(
        self,
        query: str = "",
        *,
        account_id: Optional[str] = None,
        limit: int = 12,
    ) -> list[dict]:
        """Suggest recipient candidates from contacts and synced email history.

        Merges local ``contacts`` (excluding blacklist) with unique addresses
        extracted from recent ``messages`` (``from_addr``, ``to_addr``,
        ``cc_addr``), deduplicating by lowercase email and ranking prefix
        matches and saved contacts ahead of history-only entries.
        """
        needle = str(query or "").strip().lower()
        capped = max(1, min(int(limit or 12), 50))

        group_names = {
            row["id"]: row["name"]
            for row in self._conn.execute(
                "SELECT id, name FROM contact_groups"
            ).fetchall()
        }
        blocked: set[str] = set()
        for row in self._conn.execute("SELECT email FROM blocked_senders").fetchall():
            addr = _extract_email_address(row["email"])
            if addr:
                blocked.add(addr)

        candidates: dict[str, dict] = {}

        # 1. Local address book contacts (excluding blacklist bucket)
        for row in self._conn.execute(
            "SELECT * FROM contacts ORDER BY name ASC, id ASC"
        ).fetchall():
            group_id = row["group_id"] if "group_id" in row.keys() else ""
            addr = _extract_email_address(row["email"])
            if group_id == BLACKLIST_GROUP_ID:
                if addr:
                    blocked.add(addr)
                continue
            if not addr or "@" not in addr or addr in blocked:
                continue
            name = str(row["name"] or "").strip()
            company = str(row["company"] or "").strip()
            if needle and (
                needle not in addr
                and needle not in name.lower()
                and needle not in company.lower()
            ):
                continue
            candidates[addr] = {
                "email": str(row["email"] or "").strip() or addr,
                "name": name,
                "company": company,
                "groupName": group_names.get(group_id, ""),
                "source": "contact",
                "lastDate": "",
                "count": 0,
            }

        # 2. Recent synced email history (from / to / cc)
        clauses: list[str] = []
        args: list = []
        if account_id:
            clauses.append("account_id = ?")
            args.append(account_id)
        if needle:
            like = f"%{needle}%"
            clauses.append(
                "(LOWER(from_addr) LIKE ? OR LOWER(to_addr) LIKE ? OR LOWER(cc_addr) LIKE ?)"
            )
            args.extend([like, like, like])
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        row_limit = 400 if needle else 200
        args.append(row_limit)
        msg_rows = self._conn.execute(
            f"""
            SELECT from_addr, to_addr, cc_addr, date
            FROM messages
            {where}
            ORDER BY date DESC, id DESC
            LIMIT ?
            """,
            args,
        ).fetchall()

        for row in msg_rows:
            msg_date = str(row["date"] or "")
            for field in ("from_addr", "to_addr", "cc_addr"):
                raw_field = row[field] or ""
                if not raw_field:
                    continue
                for raw_name, raw_addr in email.utils.getaddresses([raw_field]):
                    clean_addr = raw_addr.strip()
                    key = clean_addr.lower()
                    if not key or "@" not in key or key in blocked:
                        continue
                    disp_name = raw_name.strip().strip('"').strip("'").strip()
                    if needle and needle not in key and needle not in disp_name.lower():
                        continue
                    existing = candidates.get(key)
                    if existing is not None:
                        existing["count"] += 1
                        if msg_date and msg_date > existing["lastDate"]:
                            existing["lastDate"] = msg_date
                        if not existing["name"] and disp_name:
                            existing["name"] = disp_name
                    else:
                        candidates[key] = {
                            "email": clean_addr,
                            "name": disp_name,
                            "company": "",
                            "groupName": "",
                            "source": "history",
                            "lastDate": msg_date,
                            "count": 1,
                        }

        # Sort cleanly: prefix match -> contact before history -> recency/count desc -> name asc
        items = list(candidates.values())
        items.sort(key=lambda it: (it["name"].lower() or it["email"].lower(), it["email"].lower()))
        items.sort(key=lambda it: (it["lastDate"], it["count"]), reverse=True)
        items.sort(
            key=lambda it: (
                0
                if (
                    not needle
                    or it["name"].lower().startswith(needle)
                    or it["email"].lower().startswith(needle)
                )
                else 1,
                0 if it["source"] == "contact" else 1,
            )
        )
        return [
            {
                "email": it["email"],
                "name": it["name"],
                "company": it["company"],
                "groupName": it["groupName"],
                "source": it["source"],
                "lastDate": it["lastDate"],
            }
            for it in items[:capped]
        ]

    def add_contact(
        self,
        *,
        name: str,
        contact_id: Optional[str] = None,
        email: str = "",
        phone: str = "",
        company: str = "",
        title: str = "",
        notes: str = "",
        group_id: str = "",
        created_at: Optional[str] = None,
    ) -> str:
        timestamp = created_at or utc_now()
        contact_id = contact_id or f"con_{uuid.uuid4().hex}"
        clean_group = self._normalize_contact_group_id(group_id)
        clean_email = _extract_email_address(email)
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO contacts (
                    id, name, email, phone, company, title, notes, group_id,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    contact_id,
                    name,
                    email,
                    phone,
                    company,
                    title,
                    notes,
                    clean_group,
                    timestamp,
                    timestamp,
                ),
            )
            if clean_group == BLACKLIST_GROUP_ID and clean_email:
                self._conn.execute(
                    """
                    INSERT OR IGNORE INTO blocked_senders (email, reason, created_at)
                    VALUES (?, '', ?)
                    """,
                    (clean_email, timestamp),
                )
        return contact_id

    def update_contact(self, contact_id: str, changes: dict) -> bool:
        """Apply the given ``CONTACT_FIELDS`` / ``groupId``; ``False`` when unknown."""
        existing = self.get_contact(contact_id)
        if existing is None:
            return False
        assignments: list[str] = []
        args: list = []
        for field in CONTACT_FIELDS:
            if field not in changes:
                continue
            assignments.append(f"{field} = ?")
            args.append(str(changes[field]))

        new_group = existing.get("groupId", "")
        if "group_id" in changes or "groupId" in changes:
            raw_group = changes["group_id"] if "group_id" in changes else changes["groupId"]
            new_group = self._normalize_contact_group_id(raw_group)
            assignments.append("group_id = ?")
            args.append(new_group)

        now = utc_now()
        assignments.append("updated_at = ?")
        args.extend([now, contact_id])

        old_group = existing.get("groupId", "")
        old_email = _extract_email_address(existing.get("email", ""))
        new_email = _extract_email_address(
            str(changes["email"]) if "email" in changes else existing.get("email", "")
        )

        with self._conn:
            cursor = self._conn.execute(
                f"UPDATE contacts SET {', '.join(assignments)} WHERE id = ?", args
            )
            if new_group == BLACKLIST_GROUP_ID and new_email:
                self._conn.execute(
                    """
                    INSERT OR IGNORE INTO blocked_senders (email, reason, created_at)
                    VALUES (?, '', ?)
                    """,
                    (new_email, now),
                )
            if old_group == BLACKLIST_GROUP_ID and old_email and (
                new_group != BLACKLIST_GROUP_ID or new_email != old_email
            ):
                if not self._has_other_blacklisted_contact(old_email, exclude_id=contact_id):
                    self._conn.execute(
                        "DELETE FROM blocked_senders WHERE email = ?",
                        (old_email,),
                    )
        return cursor.rowcount > 0

    def remove_contact(self, contact_id: str) -> bool:
        existing = self.get_contact(contact_id)
        if existing is None:
            return False
        old_group = existing.get("groupId", "")
        old_email = _extract_email_address(existing.get("email", ""))
        with self._conn:
            cursor = self._conn.execute(
                "DELETE FROM contacts WHERE id = ?", (contact_id,)
            )
            if old_group == BLACKLIST_GROUP_ID and old_email:
                if not self._has_other_blacklisted_contact(old_email, exclude_id=contact_id):
                    self._conn.execute(
                        "DELETE FROM blocked_senders WHERE email = ?",
                        (old_email,),
                    )
        return cursor.rowcount > 0

    def count_contacts(self) -> int:
        row = self._conn.execute("SELECT COUNT(*) AS n FROM contacts").fetchone()
        return int(row["n"])

    # -- contact groups & blocked senders ---------------------------------

    def list_contact_groups(self) -> dict:
        """Return custom contact groups plus counts for built-in buckets."""
        rows = self._conn.execute(
            "SELECT * FROM contact_groups ORDER BY name COLLATE NOCASE ASC, created_at ASC"
        ).fetchall()
        count_rows = self._conn.execute(
            "SELECT group_id, COUNT(*) AS n FROM contacts GROUP BY group_id"
        ).fetchall()
        counts = {row["group_id"]: int(row["n"]) for row in count_rows}
        groups = [
            {
                "id": row["id"],
                "name": row["name"],
                "contactCount": counts.get(row["id"], 0),
                "builtin": False,
                "createdAt": row["created_at"],
                "updatedAt": row["updated_at"],
            }
            for row in rows
        ]
        return {
            "groups": groups,
            "uncategorizedCount": counts.get(UNCATEGORIZED_GROUP_ID, 0),
            "blacklistCount": counts.get(BLACKLIST_GROUP_ID, 0),
        }

    def create_contact_group(self, name: str, group_id: Optional[str] = None) -> dict:
        clean_name = str(name or "").strip()
        if not clean_name:
            raise ValueError("contact group name is required")
        if clean_name.lower() in RESERVED_CONTACT_GROUP_NAMES:
            raise ValueError("reserved contact group name")
        dup = self._conn.execute(
            "SELECT 1 FROM contact_groups WHERE LOWER(name) = LOWER(?)",
            (clean_name,),
        ).fetchone()
        if dup is not None:
            raise ValueError("contact group already exists")
        gid = group_id or f"grp_{uuid.uuid4().hex[:16]}"
        now = utc_now()
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO contact_groups (id, name, created_at, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                (gid, clean_name, now, now),
            )
        return {
            "id": gid,
            "name": clean_name,
            "contactCount": 0,
            "builtin": False,
            "createdAt": now,
            "updatedAt": now,
        }

    def delete_contact_group(self, group_id: str) -> bool:
        clean_id = str(group_id or "").strip()
        if clean_id in BUILTIN_CONTACT_GROUP_IDS:
            raise ValueError("built-in contact group cannot be deleted")
        now = utc_now()
        with self._conn:
            self._conn.execute(
                "UPDATE contacts SET group_id = '', updated_at = ? WHERE group_id = ?",
                (now, clean_id),
            )
            cursor = self._conn.execute(
                "DELETE FROM contact_groups WHERE id = ?",
                (clean_id,),
            )
        return cursor.rowcount > 0

    def list_blocked_senders(self) -> list[dict]:
        rows = self._conn.execute(
            "SELECT email, reason, created_at FROM blocked_senders ORDER BY created_at DESC, email ASC"
        ).fetchall()
        return [
            {
                "email": row["email"],
                "reason": row["reason"],
                "createdAt": row["created_at"],
            }
            for row in rows
        ]

    def is_sender_blocked(self, from_addr: str) -> bool:
        clean = _extract_email_address(from_addr)
        if not clean:
            return False
        row = self._conn.execute(
            "SELECT 1 FROM blocked_senders WHERE email = ?", (clean,)
        ).fetchone()
        return row is not None

    def block_sender(
        self, email_addr: str, *, name: str = "", reason: str = ""
    ) -> dict:
        clean = _extract_email_address(email_addr)
        if not clean:
            raise ValueError("valid email address is required")
        now = utc_now()
        contact_id = ""
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO blocked_senders (email, reason, created_at)
                VALUES (?, ?, ?)
                ON CONFLICT(email) DO UPDATE SET reason = excluded.reason
                """,
                (clean, str(reason or "").strip(), now),
            )
            existing_rows = self._conn.execute(
                "SELECT id, email FROM contacts ORDER BY created_at ASC, id ASC"
            ).fetchall()
            matched_ids = [
                row["id"]
                for row in existing_rows
                if _extract_email_address(row["email"]) == clean
            ]
            if matched_ids:
                contact_id = matched_ids[0]
                for cid in matched_ids:
                    self._conn.execute(
                        "UPDATE contacts SET group_id = ?, updated_at = ? WHERE id = ?",
                        (BLACKLIST_GROUP_ID, now, cid),
                    )
            else:
                contact_id = f"con_{uuid.uuid4().hex}"
                fallback_name = str(name or "").strip() or clean.split("@", 1)[0]
                self._conn.execute(
                    """
                    INSERT INTO contacts (
                        id, name, email, phone, company, title, notes, group_id,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, '', '', '', '', ?, ?, ?)
                    """,
                    (
                        contact_id,
                        fallback_name,
                        clean,
                        BLACKLIST_GROUP_ID,
                        now,
                        now,
                    ),
                )
        return {"email": clean, "blocked": True, "contactId": contact_id}

    def unblock_sender(self, email_addr: str) -> dict:
        clean = _extract_email_address(email_addr)
        if not clean:
            raise ValueError("valid email address is required")
        now = utc_now()
        with self._conn:
            cursor = self._conn.execute(
                "DELETE FROM blocked_senders WHERE email = ?", (clean,)
            )
            rows = self._conn.execute(
                "SELECT id, email FROM contacts WHERE group_id = ?",
                (BLACKLIST_GROUP_ID,),
            ).fetchall()
            for row in rows:
                if _extract_email_address(row["email"]) == clean:
                    self._conn.execute(
                        "UPDATE contacts SET group_id = '', updated_at = ? WHERE id = ?",
                        (now, row["id"]),
                    )
        return {"email": clean, "blocked": False, "removed": cursor.rowcount > 0}

    def find_messages_from_sender(
        self,
        email_addr: str,
        *,
        account_id: Optional[str] = None,
        folder: str = "INBOX",
    ) -> list[dict]:
        clean = _extract_email_address(email_addr)
        if not clean:
            return []
        clauses = ["LOWER(from_addr) LIKE ?"]
        args: list = [f"%{clean}%"]
        if account_id:
            clauses.append("account_id = ?")
            args.append(account_id)
        if folder:
            clauses.append("UPPER(folder) = UPPER(?)")
            args.append(folder)
        rows = self._conn.execute(
            f"SELECT * FROM messages WHERE {' AND '.join(clauses)} ORDER BY date DESC, id DESC",
            args,
        ).fetchall()
        matched: list[dict] = []
        for row in rows:
            if _extract_email_address(row["from_addr"]) == clean:
                matched.append(self._message_summary(row))
        return matched

    def move_messages_local_folder(
        self, message_ids: Iterable[str], target_folder: str
    ) -> int:
        ids = [str(mid).strip() for mid in message_ids if str(mid).strip()]
        if not ids:
            return 0
        moved = 0
        with self._conn:
            for mid in ids:
                row = self._conn.execute(
                    "SELECT account_id, folder, uidvalidity, uid FROM messages WHERE id = ?",
                    (mid,),
                ).fetchone()
                if row is None:
                    continue
                if row["folder"] == target_folder:
                    continue
                clash = self._conn.execute(
                    """
                    SELECT 1 FROM messages
                    WHERE account_id = ? AND folder = ? AND uidvalidity = ? AND uid = ? AND id <> ?
                    """,
                    (
                        row["account_id"],
                        target_folder,
                        row["uidvalidity"],
                        row["uid"],
                        mid,
                    ),
                ).fetchone()
                if clash is not None:
                    self._conn.execute("DELETE FROM messages WHERE id = ?", (mid,))
                    moved += 1
                    continue
                cursor = self._conn.execute(
                    "UPDATE messages SET folder = ?, todo_state = '' WHERE id = ?",
                    (target_folder, mid),
                )
                moved += cursor.rowcount
        return moved

    # -- templates ---------------------------------------------------------

    @staticmethod
    def _template_to_dict(row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "name": row["name"],
            "subject": row["subject"],
            "body": row["body"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }

    def list_templates(self) -> list[dict]:
        """Local templates, oldest first like ``account.list``."""
        rows = self._conn.execute(
            "SELECT * FROM templates ORDER BY created_at ASC, id ASC"
        ).fetchall()
        return [self._template_to_dict(row) for row in rows]

    def get_template(self, template_id: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM templates WHERE id = ?", (template_id,)
        ).fetchone()
        return self._template_to_dict(row) if row is not None else None

    def add_template(
        self,
        *,
        name: str,
        subject: str = "",
        body: str = "",
        template_id: Optional[str] = None,
        created_at: Optional[str] = None,
    ) -> str:
        timestamp = created_at or utc_now()
        template_id = template_id or f"tpl_{uuid.uuid4().hex}"
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO templates (id, name, subject, body, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (template_id, name, subject, body, timestamp, timestamp),
            )
        return template_id

    def update_template(
        self,
        template_id: str,
        *,
        name: str,
        subject: str = "",
        body: str = "",
    ) -> bool:
        now = utc_now()
        with self._conn:
            cursor = self._conn.execute(
                """
                UPDATE templates
                SET name = ?, subject = ?, body = ?, updated_at = ?
                WHERE id = ?
                """,
                (name, subject, body, now, template_id),
            )
        return cursor.rowcount > 0

    def remove_template(self, template_id: str) -> bool:
        with self._conn:
            cursor = self._conn.execute(
                "DELETE FROM templates WHERE id = ?", (template_id,)
            )
        return cursor.rowcount > 0

    def count_templates(self) -> int:
        row = self._conn.execute("SELECT COUNT(*) AS n FROM templates").fetchone()
        return int(row["n"])

    # -- search ------------------------------------------------------------

    def search_messages(
        self,
        query: str,
        *,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[int, list[dict]]:
        """Full-text search over subject / body / from / to.

        Returns ``(total, page)`` exactly like :meth:`list_messages`, with
        the row's own ``snippet`` replaced by an FTS5 excerpt that marks the
        matched term with ``«`` ``»``.  Rows are ordered newest-first by
        ``date DESC`` (with ``uid DESC, rowid DESC`` breaking ties).
        """
        match = _fts_query(query)
        if not match:
            return 0, []

        terms = _search_terms(query)
        if any(_CJK_RE.search(term) for term in terms):
            return self._search_substring(terms, limit=limit, offset=offset)

        total_row = self._conn.execute(
            "SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH ?",
            (match,),
        ).fetchone()
        total = int(total_row["n"])

        # Order newest-first just like ``list_messages`` so recent hits sit on top.
        rows = self._conn.execute(
            f"""
            SELECT messages.*, {_FTS_SNIPPET} AS hit_snippet
            FROM messages_fts
            JOIN messages ON messages.rowid = messages_fts.rowid
            WHERE messages_fts MATCH ?
            ORDER BY messages.date DESC, messages.uid DESC, messages.rowid DESC
            LIMIT ? OFFSET ?
            """,
            (match, int(limit), int(offset)),
        ).fetchall()

        messages = []
        for row in rows:
            summary = self._message_summary(row)
            summary["snippet"] = row["hit_snippet"]
            messages.append(summary)
        return total, messages

    def _search_substring(self, terms: list[str], *, limit: int, offset: int) -> tuple[int, list[dict]]:
        """CJK queries: AND over ``LIKE '%term%'`` on the same four columns."""
        clauses = []
        params: list[object] = []
        for term in terms:
            pattern = _like_pattern(term)
            clauses.append(
                "(subject LIKE ? ESCAPE '\\' OR body_text LIKE ? ESCAPE '\\' "
                "OR from_addr LIKE ? ESCAPE '\\' OR to_addr LIKE ? ESCAPE '\\')"
            )
            params.extend([pattern, pattern, pattern, pattern])
        where = " AND ".join(clauses)

        total_row = self._conn.execute(f"SELECT COUNT(*) AS n FROM messages WHERE {where}", params).fetchone()
        total = int(total_row["n"])

        rows = self._conn.execute(
            f"""
            SELECT * FROM messages
            WHERE {where}
            ORDER BY date DESC, uid DESC, rowid DESC
            LIMIT ? OFFSET ?
            """,
            [*params, int(limit), int(offset)],
        ).fetchall()

        messages = []
        for row in rows:
            summary = self._message_summary(row)
            summary["snippet"] = _snippet_for(row, terms[0])
            messages.append(summary)
        return total, messages

    # -- drafts ------------------------------------------------------------

    @staticmethod
    def _draft_to_dict(row: sqlite3.Row) -> dict:
        """Full draft shape returned by ``draft.save`` / ``draft.get``."""
        keys = row.keys()
        return {
            "id": row["id"],
            "accountId": row["account_id"],
            "to": row["to_addr"],
            "cc": row["cc_addr"],
            "bcc": row["bcc_addr"] if "bcc_addr" in keys else "",
            "subject": row["subject"],
            "body": row["body"],
            "bodyHtml": row["body_html"],
            "calendarIcs": row["calendar_ics"] if "calendar_ics" in keys else "",
            "calendarMethod": row["calendar_method"] if "calendar_method" in keys else "",
            "contentHash": row["content_hash"],
            "status": row["status"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }

    @staticmethod
    def _draft_summary(row: sqlite3.Row) -> dict:
        """List shape for ``draft.list`` (no body, newest edit first)."""
        return {
            "id": row["id"],
            "accountId": row["account_id"],
            "to": row["to_addr"],
            "subject": row["subject"],
            "bodyHtml": row["body_html"],
            "contentHash": row["content_hash"],
            "status": row["status"],
            "updatedAt": row["updated_at"],
        }

    def create_draft(
        self,
        *,
        account_id: str,
        to_addr: str,
        cc_addr: str = "",
        bcc_addr: str = "",
        subject: str = "",
        body: str = "",
        body_html: str = "",
        calendar_ics: str = "",
        calendar_method: str = "",
        content_hash: str = "",
        draft_id: Optional[str] = None,
        created_at: Optional[str] = None,
    ) -> dict:
        timestamp = created_at or utc_now()
        draft_id = draft_id or f"dft_{uuid.uuid4().hex}"
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO drafts (
                    id, account_id, to_addr, cc_addr, bcc_addr, subject, body, body_html,
                    calendar_ics, calendar_method, content_hash, status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)
                """,
                (
                    draft_id,
                    account_id,
                    to_addr,
                    cc_addr,
                    bcc_addr,
                    subject,
                    body,
                    body_html,
                    calendar_ics,
                    calendar_method,
                    content_hash,
                    timestamp,
                    timestamp,
                ),
            )
        return self.get_draft(draft_id) or {}

    def update_draft(
        self,
        draft_id: str,
        *,
        account_id: str,
        to_addr: str,
        cc_addr: str = "",
        bcc_addr: str = "",
        subject: str = "",
        body: str = "",
        body_html: str = "",
        calendar_ics: str = "",
        calendar_method: str = "",
        content_hash: str = "",
        status: str = "draft",
        updated_at: Optional[str] = None,
    ) -> Optional[dict]:
        """Replace the editable fields; ``None`` when the id is unknown."""
        with self._conn:
            cursor = self._conn.execute(
                """
                UPDATE drafts SET
                    account_id = ?, to_addr = ?, cc_addr = ?, bcc_addr = ?, subject = ?,
                    body = ?, body_html = ?, calendar_ics = ?, calendar_method = ?,
                    content_hash = ?, status = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    account_id,
                    to_addr,
                    cc_addr,
                    bcc_addr,
                    subject,
                    body,
                    body_html,
                    calendar_ics,
                    calendar_method,
                    content_hash,
                    status,
                    updated_at or utc_now(),
                    draft_id,
                ),
            )
        if cursor.rowcount <= 0:
            return None
        return self.get_draft(draft_id)

    def get_draft(self, draft_id: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM drafts WHERE id = ?", (draft_id,)
        ).fetchone()
        return self._draft_to_dict(row) if row is not None else None

    def list_drafts(self, account_id: Optional[str] = None) -> list[dict]:
        """Draft summaries ordered by most recent edit, then id."""
        if account_id is None:
            rows = self._conn.execute(
                "SELECT * FROM drafts ORDER BY updated_at DESC, id ASC"
            ).fetchall()
        else:
            rows = self._conn.execute(
                "SELECT * FROM drafts WHERE account_id = ? "
                "ORDER BY updated_at DESC, id ASC",
                (account_id,),
            ).fetchall()
        return [self._draft_summary(row) for row in rows]

    def remove_draft(self, draft_id: str) -> bool:
        """Delete a draft; its approvals cascade, its action log remains."""
        with self._conn:
            cursor = self._conn.execute(
                "DELETE FROM drafts WHERE id = ?", (draft_id,)
            )
        return cursor.rowcount > 0

    def set_draft_status(self, draft_id: str, status: str) -> bool:
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE drafts SET status = ?, updated_at = ? WHERE id = ?",
                (status, utc_now(), draft_id),
            )
        return cursor.rowcount > 0

    def count_drafts(self) -> int:
        """Drafts still in the draft box (``sent`` has left it)."""
        row = self._conn.execute(
            "SELECT COUNT(*) AS n FROM drafts WHERE status <> 'sent'"
        ).fetchone()
        return int(row["n"])

    # -- approvals ---------------------------------------------------------

    @staticmethod
    def _approval_to_dict(row: sqlite3.Row) -> dict:
        """Approval shape shared by ``approval.*`` and ``action.execute``."""
        return {
            "id": row["id"],
            "draftId": row["draft_id"],
            "action": row["action"],
            "contentHash": row["content_hash"],
            "status": row["status"],
            "createdAt": row["created_at"],
            "expiresAt": row["expires_at"],
            "decidedAt": row["decided_at"],
            "decidedVia": row["decided_via"],
            "decidedBy": row["decided_by"],
        }

    def add_approval(
        self,
        *,
        draft_id: str,
        content_hash: str,
        action: str = "send",
        status: str = "pending",
        ttl_minutes: int = 1440,
        approval_id: Optional[str] = None,
        created_at: Optional[str] = None,
    ) -> dict:
        """Insert a pending approval expiring ``ttl_minutes`` after creation."""
        created = created_at or utc_now()
        expires = add_minutes(created, int(ttl_minutes))
        approval_id = approval_id or f"apr_{uuid.uuid4().hex}"
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO approvals (
                    id, draft_id, action, content_hash, status,
                    created_at, expires_at, decided_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, '')
                """,
                (
                    approval_id,
                    draft_id,
                    action,
                    content_hash,
                    status,
                    created,
                    expires,
                ),
            )
        return self.get_approval(approval_id) or {}

    def get_approval(self, approval_id: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM approvals WHERE id = ?", (approval_id,)
        ).fetchone()
        return self._approval_to_dict(row) if row is not None else None

    def list_pending_approvals(self) -> list[dict]:
        """Undecided approvals, oldest first (a queue, not a log)."""
        rows = self._conn.execute(
            "SELECT * FROM approvals WHERE status = 'pending' "
            "ORDER BY created_at ASC, id ASC"
        ).fetchall()
        return [self._approval_to_dict(row) for row in rows]

    def list_approval_history(self, limit: int = 50) -> list[dict]:
        """Decided approvals, newest first (``limit`` caps the returned page)."""
        rows = self._conn.execute(
            "SELECT * FROM approvals WHERE status <> 'pending' "
            "ORDER BY created_at DESC, id DESC LIMIT ?",
            (int(limit),),
        ).fetchall()
        return [self._approval_to_dict(row) for row in rows]

    def decide_approval(
        self,
        approval_id: str,
        status: str,
        decided_at: Optional[str] = None,
        *,
        decided_via: str = "",
        decided_by: str = "",
    ) -> bool:
        """Set the decision on a still-pending approval; ``False`` if lost.

        ``decided_via`` / ``decided_by`` are the v6 audit values; they stay
        empty when the caller did not say how the decision was reached.
        """
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE approvals SET status = ?, decided_at = ?, "
                "decided_via = ?, decided_by = ? "
                "WHERE id = ? AND status = 'pending'",
                (
                    status,
                    decided_at or utc_now(),
                    decided_via,
                    decided_by,
                    approval_id,
                ),
            )
        return cursor.rowcount > 0

    def count_pending_approvals(self) -> int:
        row = self._conn.execute(
            "SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'"
        ).fetchone()
        return int(row["n"])

    # -- mail actions ------------------------------------------------------

    @staticmethod
    def _action_to_dict(row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "approvalId": row["approval_id"],
            "draftId": row["draft_id"],
            "action": row["action"],
            "result": row["result"],
            "error": row["error"],
            "idempotencyKey": row["idempotency_key"],
            "executedAt": row["executed_at"],
        }

    def add_mail_action(
        self,
        *,
        approval_id: str,
        draft_id: str,
        result: str,
        action: str = "send",
        error: str = "",
        idempotency_key: str,
        action_id: Optional[str] = None,
        executed_at: Optional[str] = None,
    ) -> dict:
        """Record one execute attempt; ``idempotency_key`` is UNIQUE.

        A duplicate key raises ``sqlite3.IntegrityError``; the service turns
        that into ``ALREADY_EXECUTED`` instead of sending a second message.
        """
        action_id = action_id or f"act_{uuid.uuid4().hex}"
        timestamp = executed_at or utc_now()
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO mail_actions (
                    id, approval_id, draft_id, action, result, error,
                    idempotency_key, executed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    action_id,
                    approval_id,
                    draft_id,
                    action,
                    result,
                    error,
                    idempotency_key,
                    timestamp,
                ),
            )
        return {
            "id": action_id,
            "approvalId": approval_id,
            "draftId": draft_id,
            "action": action,
            "result": result,
            "error": error,
            "idempotencyKey": idempotency_key,
            "executedAt": timestamp,
        }

    def get_mail_action_by_key(self, idempotency_key: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM mail_actions WHERE idempotency_key = ?",
            (idempotency_key,),
        ).fetchone()
        return self._action_to_dict(row) if row is not None else None

    def list_mail_actions(self, approval_id: Optional[str] = None) -> list[dict]:
        if approval_id is None:
            rows = self._conn.execute(
                "SELECT * FROM mail_actions ORDER BY executed_at ASC, id ASC"
            ).fetchall()
        else:
            rows = self._conn.execute(
                "SELECT * FROM mail_actions WHERE approval_id = ? "
                "ORDER BY executed_at ASC, id ASC",
                (approval_id,),
            ).fetchall()
        return [self._action_to_dict(row) for row in rows]

    def count_mail_actions(self) -> int:
        row = self._conn.execute("SELECT COUNT(*) AS n FROM mail_actions").fetchone()
        return int(row["n"])

    # -- meta --------------------------------------------------------------

    def get_meta(self, key: str, default: Optional[str] = None) -> Optional[str]:
        row = self._conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return str(row["value"]) if row is not None else default

    def set_meta(self, key: str, value: str) -> None:
        with self._conn:
            self._conn.execute(
                "INSERT INTO meta (key, value) VALUES (?, ?) "
                "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                (key, str(value)),
            )

    # -- knowledge base folders (schema v16) -------------------------------

    @staticmethod
    def _kb_folder_to_dict(row: sqlite3.Row, item_count: int = 0) -> dict:
        return {
            "id": row["id"],
            "name": row["name"],
            "parentId": row["parent_id"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
            "itemCount": int(item_count),
        }

    def get_kb_folder(self, folder_id: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM kb_folders WHERE id = ?", (folder_id,)
        ).fetchone()
        if row is None:
            return None
        count_row = self._conn.execute(
            "SELECT COUNT(*) AS n FROM kb_folder_items WHERE folder_id = ?",
            (folder_id,),
        ).fetchone()
        return self._kb_folder_to_dict(row, int(count_row["n"]) if count_row else 0)

    def list_kb_folders(self) -> dict:
        """Return all custom KB folders (with item counts) and membership mappings."""
        folder_rows = self._conn.execute(
            "SELECT * FROM kb_folders ORDER BY name COLLATE NOCASE ASC, created_at ASC"
        ).fetchall()
        count_rows = self._conn.execute(
            "SELECT folder_id, COUNT(*) AS n FROM kb_folder_items GROUP BY folder_id"
        ).fetchall()
        counts = {row["folder_id"]: int(row["n"]) for row in count_rows}
        item_rows = self._conn.execute(
            "SELECT folder_id, item_kind, item_id, added_at FROM kb_folder_items "
            "ORDER BY added_at DESC, item_id ASC"
        ).fetchall()
        return {
            "folders": [
                self._kb_folder_to_dict(row, counts.get(row["id"], 0))
                for row in folder_rows
            ],
            "items": [
                {
                    "folderId": row["folder_id"],
                    "itemKind": row["item_kind"],
                    "itemId": row["item_id"],
                    "addedAt": row["added_at"],
                }
                for row in item_rows
            ],
        }

    def create_kb_folder(
        self,
        name: str,
        parent_id: str = "",
        folder_id: Optional[str] = None,
    ) -> dict:
        clean_name = str(name or "").strip()
        if not clean_name:
            raise ValueError("folder name is required")
        clean_parent = str(parent_id or "").strip()
        if clean_parent:
            parent_exists = self._conn.execute(
                "SELECT 1 FROM kb_folders WHERE id = ?", (clean_parent,)
            ).fetchone()
            if parent_exists is None:
                raise LookupError("parent folder not found")
        fid = folder_id or f"kbf_{uuid.uuid4().hex[:16]}"
        now = utc_now()
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO kb_folders (id, name, parent_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (fid, clean_name, clean_parent, now, now),
            )
        return {
            "id": fid,
            "name": clean_name,
            "parentId": clean_parent,
            "createdAt": now,
            "updatedAt": now,
            "itemCount": 0,
        }

    def rename_kb_folder(self, folder_id: str, name: str) -> Optional[dict]:
        clean_name = str(name or "").strip()
        if not clean_name:
            raise ValueError("folder name is required")
        now = utc_now()
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE kb_folders SET name = ?, updated_at = ? WHERE id = ?",
                (clean_name, now, folder_id),
            )
        if cursor.rowcount == 0:
            return None
        return self.get_kb_folder(folder_id)

    def delete_kb_folder(self, folder_id: str) -> bool:
        """Delete a custom folder and its membership links only; never deletes files or summaries."""
        row = self._conn.execute(
            "SELECT parent_id FROM kb_folders WHERE id = ?", (folder_id,)
        ).fetchone()
        if row is None:
            return False
        parent_id = row["parent_id"]
        with self._conn:
            # Reparent any child folders so nothing is orphaned.
            self._conn.execute(
                "UPDATE kb_folders SET parent_id = ? WHERE parent_id = ?",
                (parent_id, folder_id),
            )
            self._conn.execute(
                "DELETE FROM kb_folder_items WHERE folder_id = ?", (folder_id,)
            )
            cursor = self._conn.execute(
                "DELETE FROM kb_folders WHERE id = ?", (folder_id,)
            )
        return cursor.rowcount > 0

    def assign_kb_folder_items(
        self,
        folder_id: str,
        items: Iterable[tuple[str, str]],
        replace: bool = False,
    ) -> int:
        """Assign (item_kind, item_id) pairs to a folder; optionally replacing prior folder links."""
        exists = self._conn.execute(
            "SELECT 1 FROM kb_folders WHERE id = ?", (folder_id,)
        ).fetchone()
        if exists is None:
            raise LookupError("folder not found")
        normalized: list[tuple[str, str]] = []
        for raw_kind, raw_id in items:
            kind = str(raw_kind or "").strip()
            item_id = str(raw_id or "").strip()
            if kind not in KB_ITEM_KINDS:
                raise ValueError(f"unsupported itemKind: {kind!r}")
            if not item_id:
                raise ValueError("itemId is required")
            normalized.append((kind, item_id))
        now = utc_now()
        assigned = 0
        with self._conn:
            for kind, item_id in normalized:
                if replace:
                    self._conn.execute(
                        "DELETE FROM kb_folder_items WHERE item_kind = ? AND item_id = ?",
                        (kind, item_id),
                    )
                self._conn.execute(
                    """
                    INSERT OR IGNORE INTO kb_folder_items (folder_id, item_kind, item_id, added_at)
                    VALUES (?, ?, ?, ?)
                    """,
                    (folder_id, kind, item_id, now),
                )
                assigned += 1
            self._conn.execute(
                "UPDATE kb_folders SET updated_at = ? WHERE id = ?",
                (now, folder_id),
            )
        return assigned

    def unassign_kb_folder_item(
        self, folder_id: str, item_kind: str, item_id: str
    ) -> bool:
        if item_kind not in KB_ITEM_KINDS:
            raise ValueError(f"unsupported itemKind: {item_kind!r}")
        with self._conn:
            cursor = self._conn.execute(
                "DELETE FROM kb_folder_items WHERE folder_id = ? AND item_kind = ? AND item_id = ?",
                (folder_id, item_kind, item_id),
            )
        return cursor.rowcount > 0

    def move_kb_folder(self, folder_id: str, parent_id: str = "") -> Optional[dict]:
        """Move a KB folder to a new parent (or root when ``parent_id`` is empty)."""
        clean_id = str(folder_id or "").strip()
        row = self._conn.execute(
            "SELECT id, parent_id FROM kb_folders WHERE id = ?", (clean_id,)
        ).fetchone()
        if row is None:
            return None
        clean_parent = str(parent_id or "").strip()
        if clean_parent == clean_id:
            raise ValueError("cannot move folder into itself")
        if clean_parent:
            # Verify parent exists and walk ancestors to prevent cycles.
            seen: set[str] = {clean_id}
            cursor_id = clean_parent
            while cursor_id:
                if cursor_id in seen:
                    raise ValueError("cannot move folder into its own descendant")
                seen.add(cursor_id)
                parent_row = self._conn.execute(
                    "SELECT parent_id FROM kb_folders WHERE id = ?", (cursor_id,)
                ).fetchone()
                if parent_row is None:
                    if cursor_id == clean_parent:
                        raise LookupError("parent folder not found")
                    break
                cursor_id = str(parent_row["parent_id"] or "").strip()
        now = utc_now()
        with self._conn:
            self._conn.execute(
                "UPDATE kb_folders SET parent_id = ?, updated_at = ? WHERE id = ?",
                (clean_parent, now, clean_id),
            )
        return self.get_kb_folder(clean_id)

    def clear_kb_folder_items(self, items: Iterable[tuple[str, str]]) -> int:
        """Remove (item_kind, item_id) pairs from all custom folders (move to unfiled)."""
        normalized: list[tuple[str, str]] = []
        for raw_kind, raw_id in items:
            kind = str(raw_kind or "").strip()
            item_id = str(raw_id or "").strip()
            if kind not in KB_ITEM_KINDS:
                raise ValueError(f"unsupported itemKind: {kind!r}")
            if not item_id:
                raise ValueError("itemId is required")
            normalized.append((kind, item_id))
        cleared = 0
        with self._conn:
            for kind, item_id in normalized:
                cursor = self._conn.execute(
                    "DELETE FROM kb_folder_items WHERE item_kind = ? AND item_id = ?",
                    (kind, item_id),
                )
                cleared += cursor.rowcount
        return cleared

    # -- calendar (schema v19) ---------------------------------------------

    @staticmethod
    def _safe_json_list(raw: Any) -> list:
        if isinstance(raw, list):
            return raw
        if not raw:
            return []
        try:
            parsed = json.loads(str(raw))
            return parsed if isinstance(parsed, list) else []
        except (ValueError, TypeError):
            return []

    @staticmethod
    def _calendar_source_to_dict(row: sqlite3.Row) -> dict:
        """Public shape of a calendar source (never includes ``password_blob``)."""
        has_blob = bool(row["password_blob"])
        reuse = bool(row["reuse_account_credential"])
        return {
            "id": row["id"],
            "accountId": row["account_id"],
            "name": row["name"],
            "kind": row["kind"],
            "caldavUrl": row["caldav_url"],
            "calendarHomeUrl": row["calendar_home_url"],
            "calendarUrl": row["calendar_url"],
            "username": row["username"],
            "hasCredential": has_blob or reuse,
            "reuseAccountCredential": reuse,
            "color": row["color"],
            "ctag": row["ctag"],
            "syncToken": row["sync_token"],
            "readOnly": bool(row["read_only"]),
            "enabled": bool(row["enabled"]),
            "lastSyncAt": row["last_sync_at"],
            "lastError": row["last_error"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }

    def ensure_default_calendar_source(self) -> dict:
        """Ensure the built-in local calendar source exists (idempotent)."""
        existing = self.get_calendar_source(DEFAULT_CALENDAR_SOURCE_ID)
        if existing is not None:
            return existing
        now = utc_now()
        with self._conn:
            self._conn.execute(
                """
                INSERT OR IGNORE INTO calendar_sources (
                    id, account_id, name, kind, color, enabled, created_at, updated_at
                ) VALUES (?, '', '本地日历', 'local', '#3b82f6', 1, ?, ?)
                """,
                (DEFAULT_CALENDAR_SOURCE_ID, now, now),
            )
        return self.get_calendar_source(DEFAULT_CALENDAR_SOURCE_ID) or {}

    def list_calendar_sources(self, *, enabled_only: bool = False) -> list[dict]:
        sql = "SELECT * FROM calendar_sources"
        if enabled_only:
            sql += " WHERE enabled = 1"
        sql += " ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, created_at ASC, id ASC"
        rows = self._conn.execute(sql, (DEFAULT_CALENDAR_SOURCE_ID,)).fetchall()
        return [self._calendar_source_to_dict(row) for row in rows]

    def get_calendar_source(self, source_id: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM calendar_sources WHERE id = ?", (source_id,)
        ).fetchone()
        return self._calendar_source_to_dict(row) if row is not None else None

    def get_calendar_source_password_blob(self, source_id: str) -> Optional[str]:
        row = self._conn.execute(
            "SELECT password_blob FROM calendar_sources WHERE id = ?", (source_id,)
        ).fetchone()
        if row is None:
            return None
        return row["password_blob"]

    def save_calendar_source(
        self,
        *,
        source_id: Optional[str] = None,
        account_id: str = "",
        name: str,
        kind: str = "local",
        caldav_url: str = "",
        calendar_home_url: str = "",
        calendar_url: str = "",
        username: str = "",
        password_blob: Optional[str] = None,
        keep_existing_password: bool = True,
        reuse_account_credential: bool = False,
        color: str = "#3b82f6",
        read_only: bool = False,
        enabled: bool = True,
    ) -> dict:
        clean_name = str(name or "").strip()
        if not clean_name:
            raise ValueError("calendar source name is required")
        clean_kind = str(kind or "local").strip().lower()
        if clean_kind not in CALENDAR_SOURCE_KINDS:
            raise ValueError(f"unsupported calendar source kind: {kind!r}")
        clean_color = normalize_hex_color(color, default="#3b82f6")
        now = utc_now()
        sid = str(source_id or "").strip() or f"csrc_{uuid.uuid4().hex[:16]}"
        existing = self._conn.execute(
            "SELECT * FROM calendar_sources WHERE id = ?", (sid,)
        ).fetchone()
        if existing is None:
            with self._conn:
                self._conn.execute(
                    """
                    INSERT INTO calendar_sources (
                        id, account_id, name, kind, caldav_url, calendar_home_url,
                        calendar_url, username, password_blob, reuse_account_credential,
                        color, read_only, enabled, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        sid,
                        str(account_id or "").strip(),
                        clean_name,
                        clean_kind,
                        str(caldav_url or "").strip(),
                        str(calendar_home_url or "").strip(),
                        str(calendar_url or "").strip(),
                        str(username or "").strip(),
                        password_blob,
                        1 if reuse_account_credential else 0,
                        clean_color,
                        1 if read_only else 0,
                        1 if enabled else 0,
                        now,
                        now,
                    ),
                )
        else:
            effective_blob = (
                existing["password_blob"]
                if (password_blob is None and keep_existing_password)
                else password_blob
            )
            with self._conn:
                self._conn.execute(
                    """
                    UPDATE calendar_sources SET
                        account_id = ?, name = ?, kind = ?, caldav_url = ?,
                        calendar_home_url = ?, calendar_url = ?, username = ?,
                        password_blob = ?, reuse_account_credential = ?,
                        color = ?, read_only = ?, enabled = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        str(account_id or "").strip(),
                        clean_name,
                        clean_kind,
                        str(caldav_url or "").strip(),
                        str(calendar_home_url or "").strip(),
                        str(calendar_url or "").strip(),
                        str(username or "").strip(),
                        effective_blob,
                        1 if reuse_account_credential else 0,
                        clean_color,
                        1 if read_only else 0,
                        1 if enabled else 0,
                        now,
                        sid,
                    ),
                )
        return self.get_calendar_source(sid) or {}

    def update_calendar_source_color(self, source_id: str, color: str) -> Optional[dict]:
        """Update only the custom base color of an existing calendar source."""
        sid = str(source_id or "").strip()
        if not sid:
            raise ValueError("calendar source id is required")
        clean_color = normalize_hex_color(color, default="")
        if not clean_color:
            raise ValueError("calendar source color is required")
        existing = self._conn.execute(
            "SELECT id FROM calendar_sources WHERE id = ?", (sid,)
        ).fetchone()
        if existing is None:
            return None
        with self._conn:
            self._conn.execute(
                "UPDATE calendar_sources SET color = ?, updated_at = ? WHERE id = ?",
                (clean_color, utc_now(), sid),
            )
        return self.get_calendar_source(sid)

    def update_calendar_source_sync(
        self,
        source_id: str,
        *,
        ctag: Optional[str] = None,
        sync_token: Optional[str] = None,
        last_sync_at: Optional[str] = None,
        last_error: Optional[str] = None,
    ) -> Optional[dict]:
        existing = self._conn.execute(
            "SELECT * FROM calendar_sources WHERE id = ?", (source_id,)
        ).fetchone()
        if existing is None:
            return None
        with self._conn:
            self._conn.execute(
                """
                UPDATE calendar_sources SET
                    ctag = ?, sync_token = ?, last_sync_at = ?, last_error = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    existing["ctag"] if ctag is None else str(ctag),
                    existing["sync_token"] if sync_token is None else str(sync_token),
                    existing["last_sync_at"] if last_sync_at is None else str(last_sync_at),
                    existing["last_error"] if last_error is None else str(last_error),
                    utc_now(),
                    source_id,
                ),
            )
        return self.get_calendar_source(source_id)

    def delete_calendar_source(self, source_id: str) -> bool:
        if source_id == DEFAULT_CALENDAR_SOURCE_ID:
            raise ValueError("cannot delete default local calendar source")
        with self._conn:
            cursor = self._conn.execute(
                "DELETE FROM calendar_sources WHERE id = ?", (source_id,)
            )
        return cursor.rowcount > 0

    @classmethod
    def _calendar_event_to_dict(cls, row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "sourceId": row["source_id"],
            "accountId": row["account_id"],
            "uid": row["uid"],
            "etag": row["etag"],
            "href": row["href"],
            "title": row["title"],
            "description": row["description"],
            "location": row["location"],
            "meetingUrl": row["meeting_url"],
            "startAt": row["start_at"],
            "endAt": row["end_at"],
            "timezone": row["timezone"],
            "allDay": bool(row["all_day"]),
            "rrule": row["rrule"],
            "exdates": cls._safe_json_list(row["exdates_json"]),
            "recurrenceId": row["recurrence_id"],
            "status": row["status"],
            "busyStatus": row["busy_status"],
            "color": row["color"],
            "organizerEmail": row["organizer_email"],
            "organizerName": row["organizer_name"],
            "attendees": cls._safe_json_list(row["attendees_json"]),
            "reminderMinutes": row["reminder_minutes"],
            "reminderSnoozedUntil": row["reminder_snoozed_until"],
            "reminderFiredFor": row["reminder_fired_for"],
            "sourceMessageId": row["source_message_id"],
            "icalSequence": int(row["ical_sequence"] or 0),
            "rawIcal": row["raw_ical"],
            "conflictRemoteIcal": row["conflict_remote_ical"],
            "hasConflict": bool(row["conflict_remote_ical"]) or row["sync_state"] == "conflict",
            "syncState": row["sync_state"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }

    def get_calendar_event(self, event_id: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM calendar_events WHERE id = ?", (event_id,)
        ).fetchone()
        return self._calendar_event_to_dict(row) if row is not None else None

    def get_calendar_event_by_uid(
        self,
        uid: str,
        *,
        source_id: Optional[str] = None,
        recurrence_id: str = "",
    ) -> Optional[dict]:
        if source_id:
            row = self._conn.execute(
                "SELECT * FROM calendar_events WHERE source_id = ? AND uid = ? AND recurrence_id = ?",
                (source_id, uid, recurrence_id),
            ).fetchone()
        else:
            row = self._conn.execute(
                "SELECT * FROM calendar_events WHERE uid = ? AND recurrence_id = ? "
                "ORDER BY updated_at DESC LIMIT 1",
                (uid, recurrence_id),
            ).fetchone()
        return self._calendar_event_to_dict(row) if row is not None else None

    def get_calendar_event_by_href(self, source_id: str, href: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM calendar_events WHERE source_id = ? AND href = ? LIMIT 1",
            (source_id, href),
        ).fetchone()
        return self._calendar_event_to_dict(row) if row is not None else None

    def save_calendar_event(
        self,
        *,
        event_id: Optional[str] = None,
        source_id: Optional[str] = None,
        account_id: str = "",
        uid: Optional[str] = None,
        etag: Optional[str] = None,
        href: Optional[str] = None,
        title: str = "",
        description: str = "",
        location: str = "",
        meeting_url: str = "",
        start_at: str,
        end_at: str,
        timezone_name: str = "Asia/Shanghai",
        all_day: bool = False,
        rrule: str = "",
        exdates: Optional[list[str]] = None,
        recurrence_id: str = "",
        status: str = "confirmed",
        busy_status: str = "busy",
        color: str = "",
        organizer_email: str = "",
        organizer_name: str = "",
        attendees: Optional[list[dict]] = None,
        reminder_minutes: Optional[int] = None,
        source_message_id: str = "",
        ical_sequence: Optional[int] = None,
        raw_ical: Optional[str] = None,
        from_sync: bool = False,
    ) -> dict:
        """Create or update a calendar event (upsert by ``event_id`` or ``(source_id, uid, recurrence_id)``)."""
        start_dt = ical.parse_iso_datetime(start_at)
        end_dt = ical.parse_iso_datetime(end_at)
        if start_dt is None:
            raise ValueError("valid startAt is required")
        if end_dt is None or end_dt <= start_dt:
            end_dt = start_dt + (timedelta(days=1) if all_day else timedelta(hours=1))
        norm_start = ical.format_utc_iso(start_dt)
        norm_end = ical.format_utc_iso(end_dt)

        clean_status = str(status or "confirmed").strip().lower()
        if clean_status not in CALENDAR_EVENT_STATUSES:
            raise ValueError(f"unsupported event status: {status!r}")
        clean_busy = str(busy_status or "busy").strip().lower()
        if clean_busy not in CALENDAR_BUSY_STATUSES:
            raise ValueError(f"unsupported busyStatus: {busy_status!r}")

        self.ensure_default_calendar_source()
        effective_source_id = str(source_id or "").strip() or DEFAULT_CALENDAR_SOURCE_ID
        source = self.get_calendar_source(effective_source_id)
        if source is None:
            raise LookupError(f"calendar source not found: {effective_source_id}")
        if not from_sync and source["readOnly"]:
            raise ValueError("cannot modify events in a read-only calendar source")

        clean_rec_id = str(recurrence_id or "").strip()
        existing = None
        if event_id:
            existing = self._conn.execute(
                "SELECT * FROM calendar_events WHERE id = ?", (event_id,)
            ).fetchone()
        if existing is None and uid:
            existing = self._conn.execute(
                "SELECT * FROM calendar_events WHERE source_id = ? AND uid = ? AND recurrence_id = ?",
                (effective_source_id, uid.strip(), clean_rec_id),
            ).fetchone()

        now = utc_now()
        is_remote_writable = (
            source["kind"] in REMOTE_WRITABLE_CALENDAR_KINDS and not source["readOnly"]
        )
        clean_meeting_url = str(meeting_url or "").strip() or ical.extract_meeting_url(location, description)
        norm_attendees = [
            {
                "email": str(a.get("email") or "").strip(),
                "name": str(a.get("name") or "").strip(),
                "status": str(a.get("status") or "needs-action").strip().lower(),
                "role": str(a.get("role") or "REQ-PARTICIPANT").strip().upper(),
            }
            for a in (attendees or [])
            if isinstance(a, dict) and str(a.get("email") or "").strip()
        ]
        norm_exdates = sorted({str(x).strip() for x in (exdates or []) if str(x).strip()})

        if reminder_minutes is not None:
            reminder_minutes = max(0, int(reminder_minutes))

        if existing is None:
            eid = str(event_id or "").strip() or f"evt_{uuid.uuid4().hex[:16]}"
            clean_uid = str(uid or "").strip() or f"{uuid.uuid4().hex}@dsh-mail.local"
            sync_state = "synced" if (from_sync or not is_remote_writable) else "dirty"
            seq = int(ical_sequence) if ical_sequence is not None else 0
            eff_account = str(account_id or "").strip() or source["accountId"]
            with self._conn:
                self._conn.execute(
                    """
                    INSERT INTO calendar_events (
                        id, source_id, account_id, uid, etag, href, title, description,
                        location, meeting_url, start_at, end_at, timezone, all_day,
                        rrule, exdates_json, recurrence_id, status, busy_status, color,
                        organizer_email, organizer_name, attendees_json,
                        reminder_minutes, reminder_snoozed_until, reminder_fired_for,
                        source_message_id, ical_sequence, raw_ical, conflict_remote_ical,
                        sync_state, created_at, updated_at
                    ) VALUES (
                        ?, ?, ?, ?, ?, ?, ?, ?,
                        ?, ?, ?, ?, ?, ?,
                        ?, ?, ?, ?, ?, ?,
                        ?, ?, ?,
                        ?, '', '',
                        ?, ?, ?, '',
                        ?, ?, ?
                    )
                    """,
                    (
                        eid,
                        effective_source_id,
                        eff_account,
                        clean_uid,
                        str(etag or ""),
                        str(href or ""),
                        str(title or "").strip(),
                        str(description or ""),
                        str(location or "").strip(),
                        clean_meeting_url,
                        norm_start,
                        norm_end,
                        ical.normalize_tz_name(timezone_name),
                        1 if all_day else 0,
                        str(rrule or "").strip(),
                        json.dumps(norm_exdates, ensure_ascii=False),
                        clean_rec_id,
                        clean_status,
                        clean_busy,
                        str(color or "").strip(),
                        str(organizer_email or "").strip(),
                        str(organizer_name or "").strip(),
                        json.dumps(norm_attendees, ensure_ascii=False),
                        reminder_minutes,
                        str(source_message_id or "").strip(),
                        seq,
                        str(raw_ical or ""),
                        sync_state,
                        now,
                        now,
                    ),
                )
            return self.get_calendar_event(eid) or {}

        eid = existing["id"]
        eff_uid = str(uid or existing["uid"]).strip()
        eff_etag = existing["etag"] if etag is None else str(etag)
        eff_href = existing["href"] if href is None else str(href)
        eff_raw_ical = existing["raw_ical"] if raw_ical is None else str(raw_ical)
        eff_account = str(account_id or "").strip() or existing["account_id"] or source["accountId"]

        schedule_changed = (
            existing["start_at"] != norm_start
            or existing["end_at"] != norm_end
            or existing["rrule"] != str(rrule or "").strip()
            or existing["location"] != str(location or "").strip()
        )
        if ical_sequence is not None:
            seq = int(ical_sequence)
        else:
            seq = int(existing["ical_sequence"] or 0) + (1 if (not from_sync and schedule_changed) else 0)

        reminder_changed = (
            existing["start_at"] != norm_start
            or existing["reminder_minutes"] != reminder_minutes
        )
        fired_for = "" if reminder_changed else existing["reminder_fired_for"]
        snoozed_until = "" if reminder_changed else existing["reminder_snoozed_until"]

        if from_sync:
            sync_state = "synced"
            conflict_remote = ""
        else:
            sync_state = "dirty" if is_remote_writable else "synced"
            conflict_remote = existing["conflict_remote_ical"]
        eff_color = str(color or "").strip() or (existing["color"] if from_sync else "")

        with self._conn:
            self._conn.execute(
                """
                UPDATE calendar_events SET
                    source_id = ?, account_id = ?, uid = ?, etag = ?, href = ?,
                    title = ?, description = ?, location = ?, meeting_url = ?,
                    start_at = ?, end_at = ?, timezone = ?, all_day = ?,
                    rrule = ?, exdates_json = ?, recurrence_id = ?,
                    status = ?, busy_status = ?, color = ?,
                    organizer_email = ?, organizer_name = ?, attendees_json = ?,
                    reminder_minutes = ?, reminder_snoozed_until = ?, reminder_fired_for = ?,
                    source_message_id = ?, ical_sequence = ?, raw_ical = ?,
                    conflict_remote_ical = ?, sync_state = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    effective_source_id,
                    eff_account,
                    eff_uid,
                    eff_etag,
                    eff_href,
                    str(title or "").strip(),
                    str(description or ""),
                    str(location or "").strip(),
                    clean_meeting_url,
                    norm_start,
                    norm_end,
                    ical.normalize_tz_name(timezone_name),
                    1 if all_day else 0,
                    str(rrule or "").strip(),
                    json.dumps(norm_exdates, ensure_ascii=False),
                    clean_rec_id,
                    clean_status,
                    clean_busy,
                    eff_color,
                    str(organizer_email or "").strip(),
                    str(organizer_name or "").strip(),
                    json.dumps(norm_attendees, ensure_ascii=False),
                    reminder_minutes,
                    snoozed_until,
                    fired_for,
                    str(source_message_id or "").strip() or existing["source_message_id"],
                    seq,
                    eff_raw_ical,
                    conflict_remote,
                    sync_state,
                    now,
                    eid,
                ),
            )
        return self.get_calendar_event(eid) or {}

    def delete_calendar_event(
        self,
        event_id: str,
        *,
        scope: str = "series",
        occurrence_start_at: str = "",
        hard_delete: bool = False,
    ) -> dict:
        """Delete an event or exclude one recurring occurrence.

        For synced CalDAV events (with a remote ``href``), non-hard deletes mark
        ``sync_state='deleted'`` so the next sync issues an HTTP DELETE remotely.
        """
        row = self._conn.execute(
            "SELECT * FROM calendar_events WHERE id = ?", (event_id,)
        ).fetchone()
        if row is None:
            return {"deleted": False, "mode": "not_found"}

        source = self.get_calendar_source(row["source_id"])
        if not hard_delete and source and source["readOnly"]:
            raise ValueError("cannot delete events in a read-only calendar source")
        is_remote_writable = bool(
            source and source["kind"] in REMOTE_WRITABLE_CALENDAR_KINDS and not source["readOnly"]
        )

        if scope == "occurrence" and occurrence_start_at and row["rrule"]:
            occ_dt = ical.parse_iso_datetime(occurrence_start_at)
            if occ_dt is None:
                raise ValueError("invalid occurrenceStartAt")
            occ_iso = ical.format_utc_iso(occ_dt)
            exdates = self._safe_json_list(row["exdates_json"])
            if occ_iso not in exdates:
                exdates.append(occ_iso)
            with self._conn:
                self._conn.execute(
                    """
                    UPDATE calendar_events SET
                        exdates_json = ?, sync_state = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        json.dumps(sorted(exdates), ensure_ascii=False),
                        "dirty" if is_remote_writable else "synced",
                        utc_now(),
                        event_id,
                    ),
                )
            return {"deleted": True, "mode": "excluded_occurrence", "occurrenceStartAt": occ_iso}

        if is_remote_writable and row["href"] and not hard_delete:
            with self._conn:
                self._conn.execute(
                    "UPDATE calendar_events SET sync_state = 'deleted', updated_at = ? WHERE id = ?",
                    (utc_now(), event_id),
                )
            return {"deleted": True, "mode": "pending_remote_delete"}

        with self._conn:
            cursor = self._conn.execute(
                "DELETE FROM calendar_events WHERE id = ?", (event_id,)
            )
        return {"deleted": cursor.rowcount > 0, "mode": "hard_delete"}

    def list_calendar_events_in_range(
        self,
        start_at: str,
        end_at: str,
        *,
        source_ids: Optional[Iterable[str]] = None,
        account_id: Optional[str] = None,
        query: str = "",
        expand_recurring: bool = True,
        include_cancelled: bool = True,
    ) -> list[dict]:
        """Return events intersecting ``[start_at, end_at)``, optionally expanding RRULEs."""
        win_start_dt = ical.parse_iso_datetime(start_at)
        win_end_dt = ical.parse_iso_datetime(end_at)
        if win_start_dt is None or win_end_dt is None or win_end_dt <= win_start_dt:
            return []
        win_start = ical.format_utc_iso(win_start_dt)
        win_end = ical.format_utc_iso(win_end_dt)

        clauses = ["sync_state <> 'deleted'"]
        params: list[Any] = []
        if source_ids is not None:
            sids = [str(s).strip() for s in source_ids if str(s).strip()]
            if not sids:
                return []
            placeholders = ",".join("?" for _ in sids)
            clauses.append(f"source_id IN ({placeholders})")
            params.extend(sids)
        if account_id:
            clauses.append("account_id = ?")
            params.append(account_id.strip())
        if not include_cancelled:
            clauses.append("status <> 'cancelled'")

        # Select normal events overlapping window OR recurring master events starting before window end
        # OR exception override rows (recurrence_id <> '') for those series.
        clauses.append(
            "((rrule = '' AND recurrence_id = '' AND end_at > ? AND start_at < ?) "
            "OR (rrule <> '' AND start_at < ?) "
            "OR (recurrence_id <> ''))"
        )
        params.extend([win_start, win_end, win_end])

        sql = f"SELECT * FROM calendar_events WHERE {' AND '.join(clauses)} ORDER BY start_at ASC, id ASC"
        rows = self._conn.execute(sql, params).fetchall()
        raw_events = [self._calendar_event_to_dict(row) for row in rows]

        exceptions_by_key: dict[tuple[str, str], dict[str, dict]] = {}
        for ev in raw_events:
            if ev["recurrenceId"]:
                key = (ev["sourceId"], ev["uid"])
                exceptions_by_key.setdefault(key, {})[ev["recurrenceId"]] = ev

        out: list[dict] = []
        for ev in raw_events:
            if ev["recurrenceId"]:
                # Standalone exception whose master wasn't selected still shows if inside window
                master_exists = any(
                    m["sourceId"] == ev["sourceId"] and m["uid"] == ev["uid"] and not m["recurrenceId"]
                    for m in raw_events
                )
                if not master_exists:
                    ev_s = ical.parse_iso_datetime(ev["startAt"])
                    ev_e = ical.parse_iso_datetime(ev["endAt"])
                    if ev_s and ev_e and ev_e > win_start_dt and ev_s < win_end_dt:
                        out.append(ev)
                continue

            if ev["rrule"] and expand_recurring:
                exc_map = exceptions_by_key.get((ev["sourceId"], ev["uid"]))
                out.extend(
                    ical.expand_event_occurrences(
                        ev, win_start_dt, win_end_dt, exceptions=exc_map
                    )
                )
            else:
                out.append(ev)

        needle = str(query or "").strip().lower()
        if needle:
            def _matches(item: dict) -> bool:
                haystack = " ".join(
                    [
                        item.get("title", ""),
                        item.get("description", ""),
                        item.get("location", ""),
                        item.get("organizerEmail", ""),
                        item.get("organizerName", ""),
                        " ".join(
                            f"{a.get('name', '')} {a.get('email', '')}"
                            for a in (item.get("attendees") or [])
                        ),
                    ]
                ).lower()
                return needle in haystack

            out = [item for item in out if _matches(item)]

        out.sort(key=lambda item: (str(item.get("startAt") or ""), str(item.get("id") or "")))
        return out

    def list_pending_sync_events(self, source_id: str) -> list[dict]:
        rows = self._conn.execute(
            "SELECT * FROM calendar_events WHERE source_id = ? AND sync_state IN ('dirty', 'deleted') "
            "ORDER BY updated_at ASC",
            (source_id,),
        ).fetchall()
        return [self._calendar_event_to_dict(row) for row in rows]

    def list_calendar_events_by_source(
        self, source_id: str, *, include_deleted: bool = False
    ) -> list[dict]:
        if include_deleted:
            rows = self._conn.execute(
                "SELECT * FROM calendar_events WHERE source_id = ? ORDER BY start_at ASC",
                (source_id,),
            ).fetchall()
        else:
            rows = self._conn.execute(
                "SELECT * FROM calendar_events WHERE source_id = ? AND sync_state <> 'deleted' "
                "ORDER BY start_at ASC",
                (source_id,),
            ).fetchall()
        return [self._calendar_event_to_dict(row) for row in rows]

    def mark_calendar_event_synced(
        self,
        event_id: str,
        *,
        etag: str,
        href: str,
        raw_ical: str = "",
        uid: str = "",
    ) -> Optional[dict]:
        with self._conn:
            cursor = self._conn.execute(
                """
                UPDATE calendar_events SET
                    etag = ?,
                    href = ?,
                    uid = CASE WHEN ? <> '' THEN ? ELSE uid END,
                    raw_ical = CASE WHEN ? <> '' THEN ? ELSE raw_ical END,
                    conflict_remote_ical = '',
                    sync_state = 'synced',
                    updated_at = ?
                WHERE id = ?
                """,
                (etag, href, uid, uid, raw_ical, raw_ical, utc_now(), event_id),
            )
        if cursor.rowcount <= 0:
            return None
        return self.get_calendar_event(event_id)

    def mark_calendar_event_conflict(
        self, event_id: str, *, remote_ical: str, remote_etag: str = ""
    ) -> Optional[dict]:
        with self._conn:
            cursor = self._conn.execute(
                """
                UPDATE calendar_events SET
                    conflict_remote_ical = ?,
                    etag = CASE WHEN ? <> '' THEN ? ELSE etag END,
                    sync_state = 'conflict',
                    updated_at = ?
                WHERE id = ?
                """,
                (remote_ical, remote_etag, remote_etag, utc_now(), event_id),
            )
        if cursor.rowcount <= 0:
            return None
        return self.get_calendar_event(event_id)

    def count_calendar_events_in_range(self, start_at: str, end_at: str) -> int:
        return len(
            self.list_calendar_events_in_range(
                start_at, end_at, expand_recurring=True, include_cancelled=False
            )
        )

    # -- calendar reminders (schema v19) -----------------------------------

    def list_due_reminders(
        self,
        *,
        now_iso: Optional[str] = None,
        lookahead_minutes: int = 1440,
        mark_fired: bool = False,
    ) -> list[dict]:
        """Find upcoming events whose reminder window is active now."""
        now_dt = ical.parse_iso_datetime(now_iso) if now_iso else ical.utc_now_dt()
        if now_dt is None:
            now_dt = ical.utc_now_dt()
        win_start = ical.format_utc_iso(now_dt - timedelta(minutes=15))
        win_end = ical.format_utc_iso(now_dt + timedelta(minutes=max(15, int(lookahead_minutes))))

        events = self.list_calendar_events_in_range(
            win_start, win_end, expand_recurring=True, include_cancelled=False
        )
        due: list[dict] = []
        for ev in events:
            rem_mins = ev.get("reminderMinutes")
            if rem_mins is None:
                continue
            occ_start_iso = str(ev.get("startAt") or "")
            occ_start = ical.parse_iso_datetime(occ_start_iso)
            if occ_start is None:
                continue

            snoozed_str = str(ev.get("reminderSnoozedUntil") or "")
            snoozed_dt = ical.parse_iso_datetime(snoozed_str) if snoozed_str else None
            fired_for = str(ev.get("reminderFiredFor") or "")

            if snoozed_dt is not None:
                # Snoozed reminder fires once snooze time arrives (even if originally fired)
                if now_dt < snoozed_dt:
                    continue
                if now_dt > occ_start + timedelta(minutes=15):
                    continue
            else:
                if fired_for == occ_start_iso:
                    continue
                trigger_at = occ_start - timedelta(minutes=int(rem_mins))
                if now_dt < trigger_at or now_dt > occ_start + timedelta(minutes=15):
                    continue

            mins_until = int((occ_start - now_dt).total_seconds() // 60)
            due.append(
                {
                    "eventId": ev["id"],
                    "uid": ev["uid"],
                    "title": ev["title"],
                    "startAt": occ_start_iso,
                    "endAt": ev["endAt"],
                    "location": ev["location"],
                    "meetingUrl": ev["meetingUrl"],
                    "reminderMinutes": int(rem_mins),
                    "minutesUntilStart": mins_until,
                }
            )
            if mark_fired:
                self.mark_reminder_fired(ev["id"], occ_start_iso)

        due.sort(key=lambda item: item["startAt"])
        return due

    def mark_reminder_fired(self, event_id: str, occurrence_start_at: str) -> bool:
        with self._conn:
            cursor = self._conn.execute(
                """
                UPDATE calendar_events SET
                    reminder_fired_for = ?, reminder_snoozed_until = ''
                WHERE id = ?
                """,
                (str(occurrence_start_at or ""), event_id),
            )
        return cursor.rowcount > 0

    def snooze_reminder(
        self,
        event_id: str,
        *,
        minutes: int = 5,
        now_iso: Optional[str] = None,
    ) -> Optional[dict]:
        now_dt = ical.parse_iso_datetime(now_iso) if now_iso else ical.utc_now_dt()
        if now_dt is None:
            now_dt = ical.utc_now_dt()
        until_iso = ical.format_utc_iso(now_dt + timedelta(minutes=max(1, int(minutes))))
        with self._conn:
            cursor = self._conn.execute(
                "UPDATE calendar_events SET reminder_snoozed_until = ? WHERE id = ?",
                (until_iso, event_id),
            )
        if cursor.rowcount <= 0:
            return None
        return {"eventId": event_id, "snoozedUntil": until_iso}

    # -- message invites (schema v19) --------------------------------------

    @classmethod
    def _message_invite_to_dict(cls, row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "messageId": row["message_id"],
            "accountId": row["account_id"],
            "uid": row["uid"],
            "sequence": int(row["sequence"] or 0),
            "method": row["method"],
            "title": row["title"],
            "description": row["description"],
            "location": row["location"],
            "meetingUrl": row["meeting_url"],
            "startAt": row["start_at"],
            "endAt": row["end_at"],
            "timezone": row["timezone"],
            "allDay": bool(row["all_day"]),
            "rrule": row["rrule"],
            "organizerEmail": row["organizer_email"],
            "organizerName": row["organizer_name"],
            "attendees": cls._safe_json_list(row["attendees_json"]),
            "rawIcal": row["raw_ical"],
            "rsvpStatus": row["rsvp_status"],
            "linkedEventId": row["linked_event_id"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }

    def save_message_invite(
        self,
        *,
        message_id: str,
        account_id: str,
        uid: str,
        sequence: int = 0,
        method: str = "REQUEST",
        title: str = "",
        description: str = "",
        location: str = "",
        meeting_url: str = "",
        start_at: str = "",
        end_at: str = "",
        timezone_name: str = "Asia/Shanghai",
        all_day: bool = False,
        rrule: str = "",
        organizer_email: str = "",
        organizer_name: str = "",
        attendees: Optional[list[dict]] = None,
        raw_ical: str = "",
        rsvp_status: str = "none",
        linked_event_id: str = "",
    ) -> dict:
        """Upsert one parsed iMIP invite for ``(message_id, uid)``."""
        clean_method = str(method or "REQUEST").strip().upper()
        if clean_method not in INVITE_METHODS:
            clean_method = "REQUEST"
        clean_rsvp = str(rsvp_status or "none").strip().lower()
        if clean_rsvp not in INVITE_RSVP_STATUSES:
            clean_rsvp = "none"
        clean_uid = str(uid or "").strip()
        existing = self._conn.execute(
            "SELECT * FROM message_invites WHERE message_id = ? AND uid = ? LIMIT 1",
            (message_id, clean_uid),
        ).fetchone()
        now = utc_now()
        att_json = json.dumps(attendees or [], ensure_ascii=False)
        if existing is None:
            inv_id = f"inv_{uuid.uuid4().hex[:16]}"
            with self._conn:
                self._conn.execute(
                    """
                    INSERT INTO message_invites (
                        id, message_id, account_id, uid, sequence, method,
                        title, description, location, meeting_url,
                        start_at, end_at, timezone, all_day, rrule,
                        organizer_email, organizer_name, attendees_json,
                        raw_ical, rsvp_status, linked_event_id,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        inv_id,
                        message_id,
                        account_id,
                        clean_uid,
                        int(sequence or 0),
                        clean_method,
                        str(title or ""),
                        str(description or ""),
                        str(location or ""),
                        str(meeting_url or ""),
                        str(start_at or ""),
                        str(end_at or ""),
                        str(timezone_name or ""),
                        1 if all_day else 0,
                        str(rrule or ""),
                        str(organizer_email or ""),
                        str(organizer_name or ""),
                        att_json,
                        str(raw_ical or ""),
                        clean_rsvp,
                        str(linked_event_id or ""),
                        now,
                        now,
                    ),
                )
            return self.get_message_invite(inv_id) or {}

        inv_id = existing["id"]
        with self._conn:
            self._conn.execute(
                """
                UPDATE message_invites SET
                    sequence = ?, method = ?, title = ?, description = ?,
                    location = ?, meeting_url = ?, start_at = ?, end_at = ?,
                    timezone = ?, all_day = ?, rrule = ?,
                    organizer_email = ?, organizer_name = ?, attendees_json = ?,
                    raw_ical = ?,
                    rsvp_status = CASE WHEN ? <> 'none' THEN ? ELSE rsvp_status END,
                    linked_event_id = CASE WHEN ? <> '' THEN ? ELSE linked_event_id END,
                    updated_at = ?
                WHERE id = ?
                """,
                (
                    int(sequence or 0),
                    clean_method,
                    str(title or ""),
                    str(description or ""),
                    str(location or ""),
                    str(meeting_url or ""),
                    str(start_at or ""),
                    str(end_at or ""),
                    str(timezone_name or ""),
                    1 if all_day else 0,
                    str(rrule or ""),
                    str(organizer_email or ""),
                    str(organizer_name or ""),
                    att_json,
                    str(raw_ical or ""),
                    clean_rsvp,
                    clean_rsvp,
                    str(linked_event_id or ""),
                    str(linked_event_id or ""),
                    now,
                    inv_id,
                ),
            )
        return self.get_message_invite(inv_id) or {}

    def get_message_invite(self, invite_id: str) -> Optional[dict]:
        row = self._conn.execute(
            "SELECT * FROM message_invites WHERE id = ?", (invite_id,)
        ).fetchone()
        return self._message_invite_to_dict(row) if row is not None else None

    def list_message_invites(self, message_id: str) -> list[dict]:
        rows = self._conn.execute(
            "SELECT * FROM message_invites WHERE message_id = ? ORDER BY created_at ASC, id ASC",
            (message_id,),
        ).fetchall()
        return [self._message_invite_to_dict(row) for row in rows]

    def update_message_invite(
        self,
        invite_id: str,
        *,
        rsvp_status: Optional[str] = None,
        linked_event_id: Optional[str] = None,
    ) -> Optional[dict]:
        existing = self._conn.execute(
            "SELECT * FROM message_invites WHERE id = ?", (invite_id,)
        ).fetchone()
        if existing is None:
            return None
        next_rsvp = existing["rsvp_status"]
        if rsvp_status is not None:
            clean = str(rsvp_status).strip().lower()
            if clean not in INVITE_RSVP_STATUSES:
                raise ValueError(f"unsupported rsvpStatus: {rsvp_status!r}")
            next_rsvp = clean
        next_linked = existing["linked_event_id"] if linked_event_id is None else str(linked_event_id).strip()
        with self._conn:
            self._conn.execute(
                """
                UPDATE message_invites SET
                    rsvp_status = ?, linked_event_id = ?, updated_at = ?
                WHERE id = ?
                """,
                (next_rsvp, next_linked, utc_now(), invite_id),
            )
        return self.get_message_invite(invite_id)

    def count_pending_invites(self) -> int:
        row = self._conn.execute(
            "SELECT COUNT(*) AS n FROM message_invites "
            "WHERE method = 'REQUEST' AND rsvp_status = 'none' AND linked_event_id = ''"
        ).fetchone()
        return int(row["n"])

    def get_message_row_id_by_locator(
        self, account_id: str, folder: str, uidvalidity: int, uid: int
    ) -> Optional[str]:
        row = self._conn.execute(
            "SELECT id FROM messages WHERE account_id = ? AND folder = ? AND uidvalidity = ? AND uid = ? LIMIT 1",
            (account_id, folder, int(uidvalidity), int(uid)),
        ).fetchone()
        return str(row["id"]) if row is not None else None

    def update_event_attendee_status(
        self, event_id: str, attendee_email: str, partstat: str
    ) -> Optional[dict]:
        """Update one attendee's RSVP status on a local calendar event (from iMIP REPLY)."""
        clean_email = str(attendee_email or "").strip().lower()
        clean_status = str(partstat or "").strip().lower()
        if not clean_email or clean_status not in ("accepted", "tentative", "declined", "needs-action", "delegated"):
            return None
        row = self._conn.execute(
            "SELECT * FROM calendar_events WHERE id = ?", (event_id,)
        ).fetchone()
        if row is None:
            return None
        attendees = self._safe_json_list(row["attendees_json"])
        changed = False
        for item in attendees:
            if not isinstance(item, dict):
                continue
            if str(item.get("email") or "").strip().lower() == clean_email:
                if item.get("status") != clean_status:
                    item["status"] = clean_status
                    changed = True
                break
        else:
            attendees.append(
                {
                    "email": attendee_email.strip(),
                    "name": "",
                    "status": clean_status,
                    "role": "REQ-PARTICIPANT",
                }
            )
            changed = True
        if not changed:
            return self._calendar_event_to_dict(row)
        source = self.get_calendar_source(row["source_id"])
        next_sync = "dirty" if (source and source["kind"] == "caldav") else row["sync_state"]
        with self._conn:
            self._conn.execute(
                """
                UPDATE calendar_events SET
                    attendees_json = ?, sync_state = ?, updated_at = ?
                WHERE id = ?
                """,
                (json.dumps(attendees, ensure_ascii=False), next_sync, utc_now(), event_id),
            )
        return self.get_calendar_event(event_id)

    def mark_event_cancelled_from_invite(
        self, event_id: str, sequence: int = 0
    ) -> Optional[dict]:
        """Mark a linked calendar event cancelled when an iMIP CANCEL arrives."""
        row = self._conn.execute(
            "SELECT * FROM calendar_events WHERE id = ?", (event_id,)
        ).fetchone()
        if row is None:
            return None
        current_seq = int(row["ical_sequence"] or 0)
        if int(sequence or 0) < current_seq:
            return self._calendar_event_to_dict(row)
        source = self.get_calendar_source(row["source_id"])
        next_sync = "dirty" if (source and source["kind"] == "caldav") else row["sync_state"]
        with self._conn:
            self._conn.execute(
                """
                UPDATE calendar_events SET
                    status = 'cancelled', ical_sequence = ?, sync_state = ?, updated_at = ?
                WHERE id = ?
                """,
                (max(current_seq, int(sequence or 0)), next_sync, utc_now(), event_id),
            )
        return self.get_calendar_event(event_id)

