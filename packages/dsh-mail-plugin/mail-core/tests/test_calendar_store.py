"""Unit tests for Schema v19 calendar persistence, reminders, invites, and draft hashing."""

from __future__ import annotations

import sqlite3
import unittest
from pathlib import Path

from mail_core import drafts, protocol
from mail_core.service import MailCoreError, Service
from mail_core.store import (
    DEFAULT_CALENDAR_SOURCE_ID,
    MIGRATIONS,
    SCHEMA_VERSION,
    Store,
    normalize_hex_color,
)
from tests.support import workspace_temporary_directory


class CalendarStoreTests(unittest.TestCase):
    def setUp(self):
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.db_path = Path(self._tmp.name) / "mail.db"
        self.store = Store(self.db_path)
        self.addCleanup(self.store.close)

    def test_protocol_registers_calendar_error_codes(self):
        self.assertIn(protocol.CALDAV_ERROR, protocol.ERROR_CODES)
        self.assertIn(protocol.CALENDAR_CONFLICT, protocol.ERROR_CODES)

    def test_v18_upgrades_to_v19_idempotently_and_seeds_local_calendar(self):
        v18_path = Path(self._tmp.name) / "v18.db"
        conn = sqlite3.connect(str(v18_path))
        try:
            for ver in range(1, 19):
                mig = MIGRATIONS[ver]
                if callable(mig):
                    mig(conn)
                else:
                    conn.executescript(mig)
                conn.execute(f"PRAGMA user_version={ver}")
            conn.execute(
                """
                INSERT INTO accounts (
                    id, address, display_name, imap_host, imap_port, imap_security,
                    smtp_host, smtp_port, smtp_security, username, password_blob,
                    enabled, created_at, updated_at, protocol
                ) VALUES (
                    'acc_v18', 'u@example.com', 'User', 'imap.example.com', 993, 'ssl',
                    'smtp.example.com', 465, 'ssl', 'u@example.com', NULL,
                    1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'imap'
                )
                """
            )
            conn.commit()
        finally:
            conn.close()

        upgraded = Store(v18_path)
        self.addCleanup(upgraded.close)
        self.assertGreaterEqual(SCHEMA_VERSION, 19)
        self.assertEqual(upgraded.schema_version, SCHEMA_VERSION)
        # Repeatable migration
        self.assertEqual(upgraded.migrate(), SCHEMA_VERSION)
        MIGRATIONS[19](upgraded._conn)

        sources = upgraded.list_calendar_sources()
        self.assertEqual(len(sources), 1)
        self.assertEqual(sources[0]["id"], DEFAULT_CALENDAR_SOURCE_ID)
        self.assertEqual(sources[0]["kind"], "local")
        # Existing account survived
        self.assertIsNotNone(upgraded.get_account("acc_v18"))

    def test_calendar_source_crud_and_secret_isolation(self):
        src = self.store.save_calendar_source(
            name="阿里企业日历",
            kind="caldav",
            account_id="acc_1",
            caldav_url="https://caldav.mxhichina.com/",
            calendar_url="https://caldav.mxhichina.com/calendars/me/work/",
            username="me@company.com",
            password_blob="DPAPI_CIPHERTEXT_SECRET",
            color="#10b981",
        )
        self.assertNotIn("passwordBlob", src)
        self.assertNotIn("password_blob", src)
        self.assertNotIn("password", src)
        self.assertTrue(src["hasCredential"])
        self.assertEqual(
            self.store.get_calendar_source_password_blob(src["id"]),
            "DPAPI_CIPHERTEXT_SECRET",
        )

        # Updating metadata with keep_existing_password=True preserves ciphertext
        updated = self.store.save_calendar_source(
            source_id=src["id"],
            name="阿里工作主日历",
            kind="caldav",
            account_id="acc_1",
            caldav_url="https://caldav.mxhichina.com/",
            calendar_url="https://caldav.mxhichina.com/calendars/me/work/",
            username="me@company.com",
            password_blob=None,
            keep_existing_password=True,
            color="#f59e0b",
        )
        self.assertEqual(updated["name"], "阿里工作主日历")
        self.assertTrue(updated["hasCredential"])
        self.assertEqual(
            self.store.get_calendar_source_password_blob(src["id"]),
            "DPAPI_CIPHERTEXT_SECRET",
        )

        # Cannot delete default local source
        with self.assertRaises(ValueError):
            self.store.delete_calendar_source(DEFAULT_CALENDAR_SOURCE_ID)

        self.assertTrue(self.store.delete_calendar_source(src["id"]))
        self.assertIsNone(self.store.get_calendar_source(src["id"]))

    def test_events_crud_rrule_exdate_and_caldav_sync_states(self):
        caldav_src = self.store.save_calendar_source(
            name="Cloud Cal",
            kind="caldav",
            caldav_url="https://dav.example.com/",
            calendar_url="https://dav.example.com/u/default/",
            username="u@example.com",
        )
        ev = self.store.save_calendar_event(
            source_id=caldav_src["id"],
            title="周例会",
            start_at="2026-12-07T02:00:00Z",
            end_at="2026-12-07T03:00:00Z",
            rrule="FREQ=WEEKLY;COUNT=3",
            attendees=[{"email": "a@example.com", "name": "Alice"}],
            reminder_minutes=15,
        )
        self.assertEqual(ev["syncState"], "dirty")
        self.assertEqual(ev["icalSequence"], 0)

        # Mark synced from push
        synced = self.store.mark_calendar_event_synced(
            ev["id"],
            etag='"etag-1"',
            href="/u/default/evt1.ics",
            raw_ical="BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
        )
        self.assertEqual(synced["syncState"], "synced")
        self.assertEqual(synced["etag"], '"etag-1"')

        # Local edit bumps sequence & marks dirty again
        edited = self.store.save_calendar_event(
            event_id=ev["id"],
            source_id=caldav_src["id"],
            title="周例会（改期）",
            start_at="2026-12-07T03:00:00Z",
            end_at="2026-12-07T04:00:00Z",
            rrule="FREQ=WEEKLY;COUNT=3",
            reminder_minutes=15,
        )
        self.assertEqual(edited["syncState"], "dirty")
        self.assertEqual(edited["icalSequence"], 1)

        # Range query expands 3 recurring occurrences
        expanded = self.store.list_calendar_events_in_range(
            "2026-12-01T00:00:00Z", "2026-12-31T00:00:00Z", query="改期"
        )
        self.assertEqual(len(expanded), 3)

        # Exclude single occurrence via EXDATE
        del_occ = self.store.delete_calendar_event(
            ev["id"], scope="occurrence", occurrence_start_at="2026-12-14T03:00:00Z"
        )
        self.assertEqual(del_occ["mode"], "excluded_occurrence")
        after_ex = self.store.list_calendar_events_in_range(
            "2026-12-01T00:00:00Z", "2026-12-31T00:00:00Z"
        )
        self.assertEqual(len(after_ex), 2)

        # Deleting a synced CalDAV event soft-marks syncState='deleted' until pushed
        del_res = self.store.delete_calendar_event(ev["id"])
        self.assertEqual(del_res["mode"], "pending_remote_delete")
        self.assertEqual(
            self.store.list_calendar_events_in_range(
                "2026-12-01T00:00:00Z", "2026-12-31T00:00:00Z"
            ),
            [],
        )
        pending = self.store.list_pending_sync_events(caldav_src["id"])
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["syncState"], "deleted")

        # Mark conflict snapshot
        self.store.mark_calendar_event_conflict(
            ev["id"], remote_ical="BEGIN:VCALENDAR\r\nEND:VCALENDAR", remote_etag='"etag-2"'
        )
        conflicted = self.store.get_calendar_event(ev["id"])
        self.assertTrue(conflicted["hasConflict"])
        self.assertEqual(conflicted["syncState"], "conflict")

    def test_reminder_fire_and_snooze_lifecycle(self):
        ev = self.store.save_calendar_event(
            title="产品评审",
            start_at="2026-12-10T10:00:00Z",
            end_at="2026-12-10T11:00:00Z",
            reminder_minutes=15,
        )
        # Before trigger window (09:40Z)
        self.assertEqual(
            self.store.list_due_reminders(now_iso="2026-12-10T09:40:00Z"), []
        )
        # Inside trigger window (09:46Z) -> fires once
        due = self.store.list_due_reminders(
            now_iso="2026-12-10T09:46:00Z", mark_fired=True
        )
        self.assertEqual(len(due), 1)
        self.assertEqual(due[0]["eventId"], ev["id"])
        # Not fired a second time at 09:47Z
        self.assertEqual(
            self.store.list_due_reminders(now_iso="2026-12-10T09:47:00Z"), []
        )
        # Snooze for 5 minutes from 09:47Z -> due again at 09:52Z
        self.store.snooze_reminder(ev["id"], minutes=5, now_iso="2026-12-10T09:47:00Z")
        self.assertEqual(
            self.store.list_due_reminders(now_iso="2026-12-10T09:51:00Z"), []
        )
        re_due = self.store.list_due_reminders(
            now_iso="2026-12-10T09:52:00Z", mark_fired=True
        )
        self.assertEqual(len(re_due), 1)
        self.assertEqual(re_due[0]["eventId"], ev["id"])

    def test_message_invites_upsert_and_cascade_delete(self):
        self.store.add_account(
            account_id="acc_inv",
            address="me@example.com",
            display_name="Me",
            imap_host="imap.example.com",
            imap_port=993,
            imap_security="ssl",
            smtp_host="smtp.example.com",
            smtp_port=465,
            smtp_security="ssl",
            username="me@example.com",
        )
        self.store.insert_message(
            account_id="acc_inv",
            folder="INBOX",
            uidvalidity=1,
            uid=10,
            subject="邀请：周会",
        )
        _total, msgs = self.store.list_messages(account_id="acc_inv", folder="INBOX")
        msg_id = msgs[0]["id"]

        inv1 = self.store.save_message_invite(
            message_id=msg_id,
            account_id="acc_inv",
            uid="invite-uid-1",
            sequence=0,
            method="REQUEST",
            title="周会",
            start_at="2026-12-15T02:00:00Z",
            end_at="2026-12-15T03:00:00Z",
        )
        self.assertEqual(self.store.count_pending_invites(), 1)

        # Upsert same (message_id, uid) updates in place without duplicating
        inv2 = self.store.save_message_invite(
            message_id=msg_id,
            account_id="acc_inv",
            uid="invite-uid-1",
            sequence=1,
            method="REQUEST",
            title="周会（更新）",
            start_at="2026-12-15T03:00:00Z",
            end_at="2026-12-15T04:00:00Z",
        )
        self.assertEqual(inv1["id"], inv2["id"])
        self.assertEqual(len(self.store.list_message_invites(msg_id)), 1)

        self.store.update_message_invite(inv1["id"], rsvp_status="accepted", linked_event_id="evt_x")
        self.assertEqual(self.store.count_pending_invites(), 0)

        # Deleting parent message cascades invite deletion
        self.store.delete_message(msg_id)
        self.assertEqual(self.store.list_message_invites(msg_id), [])

    def test_draft_calendar_ics_persistence_and_hash_binding(self):
        # Backward-compatible hash when calendar fields are empty
        legacy_hash = drafts.content_hash("a@b.com", "", "Sub", "Body", "<p>Body</p>", "bcc@b.com")
        same_hash = drafts.content_hash(
            "a@b.com", "", "Sub", "Body", "<p>Body</p>", "bcc@b.com", "", ""
        )
        self.assertEqual(legacy_hash, same_hash)

        # Calendar ICS alters hash and any ICS tamper invalidates it
        ics_v1 = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nEND:VCALENDAR\r\n"
        ics_v2 = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nSUMMARY:Tampered\r\nEND:VCALENDAR\r\n"
        h1 = drafts.content_hash("a@b.com", "", "Invite", "Body", calendar_ics=ics_v1, calendar_method="REQUEST")
        h2 = drafts.content_hash("a@b.com", "", "Invite", "Body", calendar_ics=ics_v2, calendar_method="REQUEST")
        self.assertNotEqual(h1, legacy_hash)
        self.assertNotEqual(h1, h2)

        self.store.add_account(
            account_id="acc_d",
            address="me@example.com",
            display_name="Me",
            imap_host="imap.example.com",
            imap_port=993,
            imap_security="ssl",
            smtp_host="smtp.example.com",
            smtp_port=465,
            smtp_security="ssl",
            username="me@example.com",
        )
        created = self.store.create_draft(
            account_id="acc_d",
            to_addr="a@b.com",
            subject="Invite",
            body="Body",
            calendar_ics=ics_v1,
            calendar_method="REQUEST",
            content_hash=h1,
        )
        self.assertEqual(created["calendarIcs"], ics_v1)
        self.assertEqual(created["calendarMethod"], "REQUEST")

    def test_calendar_source_color_update_and_validation(self):
        self.assertEqual(normalize_hex_color("#ABC"), "#aabbcc")
        self.assertEqual(normalize_hex_color("#10B981"), "#10b981")
        with self.assertRaises(ValueError):
            normalize_hex_color("not-a-color")

        self.store.ensure_default_calendar_source()
        updated_local = self.store.update_calendar_source_color(DEFAULT_CALENDAR_SOURCE_ID, "#ec4899")
        self.assertIsNotNone(updated_local)
        self.assertEqual(updated_local["color"], "#ec4899")
        self.assertEqual(updated_local["name"], "本地日历")

        dav = self.store.save_calendar_source(
            name="企业日历",
            kind="caldav",
            caldav_url="https://dav.example.com/",
            calendar_url="https://dav.example.com/u/work/",
            username="me@example.com",
            password_blob="ENCRYPTED_SECRET",
            color="#3b82f6",
        )
        self.store.update_calendar_source_sync(dav["id"], ctag="ctag-1", sync_token="tok-1")

        # Partial color-only RPC preserves credentials, sync metadata, and name
        svc = Service(Path(self._tmp.name))
        self.addCleanup(svc.close)
        res = svc.dispatch("calendar.sourceSave", {"id": dav["id"], "color": "#F90"})
        self.assertEqual(res["source"]["color"], "#ff9900")
        self.assertEqual(res["source"]["name"], "企业日历")
        self.assertEqual(res["source"]["ctag"], "ctag-1")
        self.assertTrue(res["source"]["hasCredential"])
        self.assertEqual(self.store.get_calendar_source_password_blob(dav["id"]), "ENCRYPTED_SECRET")

        # Invalid hex and missing source ID raise MailCoreError
        with self.assertRaises(MailCoreError) as bad_ctx:
            svc.dispatch("calendar.sourceSave", {"id": dav["id"], "color": "rgb(1,2,3)"})
        self.assertEqual(bad_ctx.exception.code, protocol.BAD_REQUEST)

        with self.assertRaises(MailCoreError) as missing_ctx:
            svc.dispatch("calendar.sourceSave", {"id": "csrc_missing", "color": "#10b981"})
        self.assertEqual(missing_ctx.exception.code, protocol.NOT_FOUND)


if __name__ == "__main__":
    unittest.main()
