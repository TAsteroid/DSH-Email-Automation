"""Tests for Phase 2: MIME text/calendar extraction, sync iMIP reconciliation, and RFC 6047 sending."""

from __future__ import annotations

import email
from email.message import EmailMessage
import unittest
from pathlib import Path

from mail_core import ical, mime_parse, protocol, sender, sync
from mail_core.service import Service
from mail_core.store import Store
from tests.fake_servers import FakeImapServer, FakeSmtpServer
from tests.support import install_test_crypto, workspace_temporary_directory


def _inline_invite_raw(
    *,
    uid: str = "imip-uid-001@example.com",
    method: str = "REQUEST",
    sequence: int = 0,
    summary: str = "产品评审会",
    partstat: str = "NEEDS-ACTION",
    attendee_email: str = "me@example.com",
    include_attachment_copy: bool = False,
) -> bytes:
    ics_text = "\r\n".join(
        [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//Test//Calendar//EN",
            f"METHOD:{method}",
            "BEGIN:VEVENT",
            f"UID:{uid}",
            f"SEQUENCE:{sequence}",
            "DTSTART:20261220T060000Z",
            "DTEND:20261220T070000Z",
            f"SUMMARY:{summary}",
            "LOCATION:https://meeting.tencent.com/dm/test123",
            "ORGANIZER;CN=Alice:mailto:alice@example.com",
            f"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT={partstat};CN=Me:mailto:{attendee_email}",
            "END:VEVENT",
            "END:VCALENDAR",
            "",
        ]
    )
    alt = EmailMessage()
    alt.set_content("请参加产品评审会。")
    cal_part = EmailMessage()
    cal_part.set_content(
        ics_text.encode("utf-8"),
        maintype="text",
        subtype="calendar",
        cte="base64",
        params={"charset": "utf-8", "method": method},
    )
    alt.make_alternative()
    alt.attach(cal_part)

    if include_attachment_copy:
        msg = EmailMessage()
        msg["From"] = "Alice <alice@example.com>"
        msg["To"] = "me@example.com"
        msg["Subject"] = summary
        msg["Message-ID"] = f"<{uid}-{method}-{sequence}@example.com>"
        msg.set_type("multipart/mixed")
        msg.attach(alt)
        att = EmailMessage()
        att.set_content(
            ics_text.encode("utf-8"),
            maintype="application",
            subtype="ics",
            disposition="attachment",
            filename="invite.ics",
        )
        msg.attach(att)
        return msg.as_bytes()

    alt["From"] = "Alice <alice@example.com>"
    alt["To"] = "me@example.com"
    alt["Subject"] = summary
    alt["Message-ID"] = f"<{uid}-{method}-{sequence}@example.com>"
    return alt.as_bytes()


class CalendarInviteMimeAndSyncTests(unittest.TestCase):
    def setUp(self):
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name)

    def test_parse_message_extracts_inline_text_calendar_without_filename_and_deduplicates(self):
        # Inline text/calendar only (no filename, no Content-Disposition: attachment)
        raw_inline = _inline_invite_raw(include_attachment_copy=False)
        parsed = mime_parse.parse_message(raw_inline)
        self.assertEqual(len(parsed["invites"]), 1)
        inv = parsed["invites"][0]
        self.assertEqual(inv["uid"], "imip-uid-001@example.com")
        self.assertEqual(inv["method"], "REQUEST")
        self.assertEqual(inv["title"], "产品评审会")
        self.assertEqual(inv["meetingUrl"], "https://meeting.tencent.com/dm/test123")

        # Both inline text/calendar + invite.ics attachment -> deduplicated to 1 invite
        raw_both = _inline_invite_raw(include_attachment_copy=True)
        parsed_both = mime_parse.parse_message(raw_both)
        self.assertEqual(len(parsed_both["invites"]), 1)
        self.assertEqual(parsed_both["invites"][0]["uid"], "imip-uid-001@example.com")

    def test_imap_sync_persists_invites_and_reconciles_reply_and_cancel(self):
        imap_server = FakeImapServer(
            messages=[
                _inline_invite_raw(
                    uid="meeting-sync-1@example.com",
                    method="REQUEST",
                    sequence=0,
                    summary="项目启动会",
                )
            ],
            uidvalidity=1,
        )
        imap_server.start()
        self.addCleanup(imap_server.stop)

        store = Store(self.data_dir / "mail.db")
        self.addCleanup(store.close)
        store.add_account(
            account_id="acc_imip",
            address="me@example.com",
            display_name="Me",
            imap_host=imap_server.host,
            imap_port=imap_server.port,
            imap_security="none",
            smtp_host="127.0.0.1",
            smtp_port=25,
            smtp_security="none",
            username="me@example.com",
        )
        account = store.get_account("acc_imip")

        # 1) Sync REQUEST -> stored in message_invites
        result = sync.run_sync(store, account, "secret", "INBOX")
        self.assertEqual(result["stored"], 1)
        _total, msgs = store.list_messages(account_id="acc_imip", folder="INBOX")
        invites = store.list_message_invites(msgs[0]["id"])
        self.assertEqual(len(invites), 1)
        self.assertEqual(invites[0]["uid"], "meeting-sync-1@example.com")
        self.assertEqual(invites[0]["method"], "REQUEST")
        self.assertEqual(store.count_pending_invites(), 1)

        # 2) Suppose user has a local event with this UID (organizer scenario)
        ev = store.save_calendar_event(
            uid="meeting-sync-1@example.com",
            title="项目启动会",
            start_at="2026-12-20T06:00:00Z",
            end_at="2026-12-20T07:00:00Z",
            attendees=[{"email": "bob@example.com", "name": "Bob", "status": "needs-action"}],
        )

        # 3) Sync REPLY from Bob -> updates Bob's attendee status to accepted
        imap_server.messages.append(
            _inline_invite_raw(
                uid="meeting-sync-1@example.com",
                method="REPLY",
                sequence=0,
                summary="已接受：项目启动会",
                partstat="ACCEPTED",
                attendee_email="bob@example.com",
            )
        )
        sync.run_sync(store, account, "secret", "INBOX")
        refreshed = store.get_calendar_event(ev["id"])
        self.assertEqual(refreshed["attendees"][0]["status"], "accepted")

        # 4) Sync CANCEL -> marks event cancelled
        imap_server.messages.append(
            _inline_invite_raw(
                uid="meeting-sync-1@example.com",
                method="CANCEL",
                sequence=1,
                summary="已取消：项目启动会",
            )
        )
        sync.run_sync(store, account, "secret", "INBOX")
        cancelled = store.get_calendar_event(ev["id"])
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertEqual(cancelled["icalSequence"], 1)

    def test_hydrate_message_invites_backfills_historical_imap_message(self):
        imap_server = FakeImapServer(
            messages=[
                _inline_invite_raw(uid="hist-uid-1@example.com", summary="历史邀请")
            ],
            uidvalidity=1,
        )
        imap_server.start()
        self.addCleanup(imap_server.stop)

        store = Store(self.data_dir / "mail.db")
        self.addCleanup(store.close)
        store.add_account(
            account_id="acc_hist",
            address="me@example.com",
            display_name="Me",
            imap_host=imap_server.host,
            imap_port=imap_server.port,
            imap_security="none",
            smtp_host="127.0.0.1",
            smtp_port=25,
            smtp_security="none",
            username="me@example.com",
        )
        account = store.get_account("acc_hist")
        # Insert message row simulating pre-v19 sync (no message_invites row yet)
        store.insert_message(
            account_id="acc_hist",
            folder="INBOX",
            uidvalidity=1,
            uid=1,
            subject="历史邀请",
        )
        _t, msgs = store.list_messages(account_id="acc_hist", folder="INBOX")
        msg = store.get_message(msgs[0]["id"])
        self.assertEqual(store.list_message_invites(msg["id"]), [])

        hydrated = sync.hydrate_message_invites(store, account, "secret", msg)
        self.assertEqual(len(hydrated), 1)
        self.assertEqual(hydrated[0]["uid"], "hist-uid-1@example.com")


class CalendarImipSendingTests(unittest.TestCase):
    def setUp(self):
        install_test_crypto(self)
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name)

    def test_sender_builds_rfc6047_mime_and_roundtrips_through_mime_parse(self):
        event = {
            "uid": "send-imip-001@example.com",
            "title": "季度复盘会议",
            "description": "复盘 Q4 指标",
            "location": "A 栋 501",
            "startAt": "2026-12-22T02:00:00Z",
            "endAt": "2026-12-22T03:00:00Z",
            "organizerEmail": "me@example.com",
            "organizerName": "我",
            "attendees": [{"email": "guest@example.com", "name": "Guest"}],
        }
        ics_text = ical.build_invite_ics(event, sequence=0)
        msg, _msgid = sender.build_message(
            from_addr="me@example.com",
            to_addr="guest@example.com",
            subject="邀请：季度复盘会议",
            body="诚邀参加季度复盘会议。",
            body_html="<p>诚邀参加<strong>季度复盘会议</strong>。</p>",
            calendar_ics=ics_text,
            calendar_method="REQUEST",
        )
        raw = msg.as_bytes()
        parsed_mime = email.message_from_bytes(raw)
        self.assertEqual(parsed_mime.get_content_type(), "multipart/mixed")

        content_types = [p.get_content_type() for p in parsed_mime.walk()]
        self.assertIn("text/plain", content_types)
        self.assertIn("text/html", content_types)
        self.assertIn("text/calendar", content_types)
        self.assertIn("application/ics", content_types)

        # Verify method parameter on text/calendar part
        cal_parts = [p for p in parsed_mime.walk() if p.get_content_type() == "text/calendar"]
        self.assertEqual(cal_parts[0].get_param("method"), "REQUEST")

        # Round-trip through mime_parse -> deduplicates inline + attachment into 1 invite
        reparsed = mime_parse.parse_message(raw)
        self.assertEqual(len(reparsed["invites"]), 1)
        self.assertEqual(reparsed["invites"][0]["uid"], "send-imip-001@example.com")
        self.assertEqual(reparsed["invites"][0]["title"], "季度复盘会议")
        self.assertEqual(reparsed["invites"][0]["method"], "REQUEST")

    def test_approval_bound_calendar_draft_sends_over_smtp_and_detects_ics_tampering(self):
        smtp_server = FakeSmtpServer(auth=True)
        smtp_server.start()
        self.addCleanup(smtp_server.stop)

        svc = Service(self.data_dir)
        self.addCleanup(svc.close)

        acc = svc.dispatch(
            "account.add",
            {
                "address": "me@example.com",
                "displayName": "Me",
                "imapHost": "127.0.0.1",
                "imapPort": 993,
                "imapSecurity": "ssl",
                "smtpHost": smtp_server.host,
                "smtpPort": smtp_server.port,
                "smtpSecurity": "none",
                "username": "me@example.com",
                "password": "secret",
            },
        )
        ics_v1 = ical.build_invite_ics(
            {
                "uid": "approval-imip-1@example.com",
                "title": "客户沟通会",
                "startAt": "2026-12-23T02:00:00Z",
                "endAt": "2026-12-23T03:00:00Z",
                "organizerEmail": "me@example.com",
                "attendees": [{"email": "client@example.com"}],
            }
        )
        saved = svc.dispatch(
            "draft.save",
            {
                "accountId": acc["id"],
                "to": "client@example.com",
                "subject": "邀请：客户沟通会",
                "body": "请查收会议邀请。",
                "calendarIcs": ics_v1,
                "calendarMethod": "REQUEST",
            },
        )
        approval = svc.dispatch("approval.request", {"draftId": saved["id"]})
        svc.dispatch(
            "approval.approve",
            {"id": approval["id"], "decidedVia": "prompt", "decidedBy": "user"},
        )

        # Tampering only with calendarIcs must invalidate the approval hash!
        ics_tampered = ics_v1.replace("客户沟通会", "篡改会议")
        svc.dispatch(
            "draft.save",
            {
                "draftId": saved["id"],
                "accountId": acc["id"],
                "to": "client@example.com",
                "subject": "邀请：客户沟通会",
                "body": "请查收会议邀请。",
                "calendarIcs": ics_tampered,
                "calendarMethod": "REQUEST",
            },
        )
        with self.assertRaises(protocol.MailCoreError) as ctx:
            svc.dispatch("action.execute", {"approvalId": approval["id"]})
        self.assertEqual(ctx.exception.code, protocol.HASH_MISMATCH)

        # Re-request & approve the updated draft -> sends via SMTP with text/calendar
        approval2 = svc.dispatch("approval.request", {"draftId": saved["id"]})
        svc.dispatch(
            "approval.approve",
            {"id": approval2["id"], "decidedVia": "prompt", "decidedBy": "user"},
        )
        exec_res = svc.dispatch("action.execute", {"approvalId": approval2["id"]})
        self.assertTrue(exec_res["sent"])
        self.assertEqual(len(smtp_server.messages), 1)
        sent_raw = smtp_server.messages[0]
        reparsed = mime_parse.parse_message(sent_raw)
        self.assertEqual(len(reparsed["invites"]), 1)
        self.assertEqual(reparsed["invites"][0]["title"], "篡改会议")


if __name__ == "__main__":
    unittest.main()
