"""End-to-end tests for Phase 3: pure-stdlib CalDAV client, two-way sync, 412 conflict resolution, and calendar.* Service RPCs."""

from __future__ import annotations

import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading
import unittest
import xml.etree.ElementTree as ET

from mail_core import ical, mime_parse, protocol
from mail_core.service import Service
from tests.fake_servers import FakeSmtpServer
from tests.support import install_test_crypto, workspace_temporary_directory


class _FakeCalDavState:
    """In-memory CalDAV server backing store for tests."""

    def __init__(self, username: str = "me@example.com", password: str = "dav-secret"):
        self.username = username
        self.password = password
        self.ctag_seq = 1
        # href_path -> {"etag": str, "ical": str}
        self.items: dict[str, dict[str, str]] = {}
        self.calendar_path = "/calendars/me/work/"
        self.home_path = "/calendars/me/"
        self.principal_path = "/principals/me/"
        self.lock = threading.Lock()

    def bump_ctag(self) -> str:
        self.ctag_seq += 1
        return f"ctag-{self.ctag_seq}"

    @property
    def ctag(self) -> str:
        return f"ctag-{self.ctag_seq}"

    def put_remote(self, filename: str, ics_text: str) -> tuple[str, str]:
        with self.lock:
            href = f"{self.calendar_path}{filename}"
            etag = f'"etag-{self.ctag_seq + 1}"'
            self.bump_ctag()
            self.items[href] = {"etag": etag, "ical": ics_text}
            return href, etag


def _make_caldav_handler(state: _FakeCalDavState):
    expected_auth = "Basic " + base64.b64encode(
        f"{state.username}:{state.password}".encode("utf-8")
    ).decode("ascii")

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):  # noqa: A002
            return

        def _check_auth(self) -> bool:
            if self.headers.get("Authorization") != expected_auth:
                body = b"Unauthorized"
                self.send_response(401)
                self.send_header("WWW-Authenticate", 'Basic realm="FakeCalDAV"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return False
            return True

        def _read_body(self) -> bytes:
            length = int(self.headers.get("Content-Length") or 0)
            return self.rfile.read(length) if length > 0 else b""

        def _send_xml(self, status: int, xml_text: str) -> None:
            data = xml_text.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/xml; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_PROPFIND(self):  # noqa: N802
            if not self._check_auth():
                return
            _ = self._read_body()
            if self.path == "/.well-known/caldav":
                self.send_response(301)
                self.send_header("Location", "/dav/")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            if self.path in ("/dav/", "/"):
                self._send_xml(
                    207,
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<d:multistatus xmlns:d="DAV:">'
                    "<d:response><d:href>/dav/</d:href><d:propstat><d:prop>"
                    f"<d:current-user-principal><d:href>{state.principal_path}</d:href></d:current-user-principal>"
                    "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
                    "</d:multistatus>",
                )
                return

            if self.path == state.principal_path:
                self._send_xml(
                    207,
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
                    f"<d:response><d:href>{state.principal_path}</d:href><d:propstat><d:prop>"
                    f"<c:calendar-home-set><d:href>{state.home_path}</d:href></c:calendar-home-set>"
                    "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
                    "</d:multistatus>",
                )
                return

            if self.path == state.home_path:
                self._send_xml(
                    207,
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" '
                    'xmlns:cs="http://calendarserver.org/ns/" xmlns:ic="http://apple.com/ns/ical/">'
                    f"<d:response><d:href>{state.home_path}</d:href><d:propstat><d:prop>"
                    "<d:resourcetype><d:collection/></d:resourcetype>"
                    "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
                    f"<d:response><d:href>{state.calendar_path}</d:href><d:propstat><d:prop>"
                    "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>"
                    "<d:displayname>工作日历</d:displayname>"
                    f"<cs:getctag>{state.ctag}</cs:getctag>"
                    "<ic:calendar-color>#10b981FF</ic:calendar-color>"
                    '<c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>'
                    "<d:current-user-privilege-set><d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege></d:current-user-privilege-set>"
                    "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
                    "</d:multistatus>",
                )
                return

            if self.path == state.calendar_path:
                self._send_xml(
                    207,
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<d:multistatus xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/">'
                    f"<d:response><d:href>{state.calendar_path}</d:href><d:propstat><d:prop>"
                    f"<cs:getctag>{state.ctag}</cs:getctag>"
                    "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
                    "</d:multistatus>",
                )
                return

            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_REPORT(self):  # noqa: N802
            if not self._check_auth():
                return
            body = self._read_body()
            root = ET.fromstring(body)
            is_multiget = root.tag.endswith("calendar-multiget")
            with state.lock:
                if is_multiget:
                    wanted = [
                        (el.text or "").strip()
                        for el in root.findall("{DAV:}href")
                        if (el.text or "").strip()
                    ]
                    entries = []
                    for href in wanted:
                        item = state.items.get(href)
                        if not item:
                            continue
                        escaped = (
                            item["ical"]
                            .replace("&", "&amp;")
                            .replace("<", "&lt;")
                            .replace(">", "&gt;")
                        )
                        entries.append(
                            f"<d:response><d:href>{href}</d:href><d:propstat><d:prop>"
                            f"<d:getetag>{item['etag']}</d:getetag>"
                            f"<c:calendar-data>{escaped}</c:calendar-data>"
                            "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
                        )
                else:
                    entries = [
                        f"<d:response><d:href>{href}</d:href><d:propstat><d:prop>"
                        f"<d:getetag>{item['etag']}</d:getetag>"
                        "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
                        for href, item in state.items.items()
                    ]
            self._send_xml(
                207,
                '<?xml version="1.0" encoding="utf-8"?>'
                '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
                + "".join(entries)
                + "</d:multistatus>",
            )

        def do_GET(self):  # noqa: N802
            if not self._check_auth():
                return
            with state.lock:
                item = state.items.get(self.path)
            if item is None:
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            data = item["ical"].encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/calendar; charset=utf-8")
            self.send_header("ETag", item["etag"])
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_PUT(self):  # noqa: N802
            if not self._check_auth():
                return
            body = self._read_body().decode("utf-8")
            if_match = self.headers.get("If-Match")
            if_none_match = self.headers.get("If-None-Match")
            with state.lock:
                existing = state.items.get(self.path)
                if if_none_match == "*" and existing is not None:
                    self.send_response(412)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if if_match and existing is not None and existing["etag"] != if_match:
                    self.send_response(412)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                new_etag = f'"etag-{state.ctag_seq + 1}"'
                state.bump_ctag()
                state.items[self.path] = {"etag": new_etag, "ical": body}
                status = 201 if existing is None else 204
            self.send_response(status)
            self.send_header("ETag", new_etag)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_DELETE(self):  # noqa: N802
            if not self._check_auth():
                return
            if_match = self.headers.get("If-Match")
            with state.lock:
                existing = state.items.get(self.path)
                if existing is None:
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if if_match and existing["etag"] != if_match:
                    self.send_response(412)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                del state.items[self.path]
                state.bump_ctag()
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()

    return Handler


class CalDavAndCalendarRpcTests(unittest.TestCase):
    def setUp(self):
        install_test_crypto(self)
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name)
        self.service = Service(self.data_dir)
        self.addCleanup(self.service.close)

        self.dav_state = _FakeCalDavState()
        self.dav_server = ThreadingHTTPServer(
            ("127.0.0.1", 0), _make_caldav_handler(self.dav_state)
        )
        self.dav_thread = threading.Thread(
            target=self.dav_server.serve_forever, daemon=True
        )
        self.dav_thread.start()
        self.addCleanup(self.dav_server.server_close)
        self.addCleanup(self.dav_server.shutdown)
        self.dav_base = f"http://127.0.0.1:{self.dav_server.server_port}/"

    def test_caldav_discovery_bidirectional_sync_and_conflict_resolution(self):
        # Seed one remote event on the CalDAV server
        remote_ics = ical.serialize_event(
            {
                "uid": "remote-evt-1@dav",
                "title": "远端同步会议",
                "startAt": "2026-12-16T02:00:00Z",
                "endAt": "2026-12-16T03:00:00Z",
            }
        )
        remote_href, _ = self.dav_state.put_remote("remote-evt-1.ics", remote_ics)

        # 1) Wrong password -> CALDAV_ERROR with password scrubbed
        with self.assertRaises(protocol.MailCoreError) as bad_auth:
            self.service.dispatch(
                "calendar.discover",
                {
                    "caldavUrl": self.dav_base,
                    "username": "me@example.com",
                    "password": "WRONG-SECRET-PASSWORD",
                },
            )
        self.assertEqual(bad_auth.exception.code, protocol.CALDAV_ERROR)
        self.assertNotIn("WRONG-SECRET-PASSWORD", bad_auth.exception.message)

        # 2) Valid discovery via /.well-known/caldav -> finds 工作日历
        disc = self.service.dispatch(
            "calendar.discover",
            {
                "caldavUrl": self.dav_base,
                "username": "me@example.com",
                "password": "dav-secret",
            },
        )
        self.assertTrue(disc["ok"])
        self.assertEqual(len(disc["calendars"]), 1)
        cal_info = disc["calendars"][0]
        self.assertEqual(cal_info["name"], "工作日历")
        self.assertEqual(cal_info["color"], "#10b981")

        # 3) Save CalDAV source (password encrypted, never leaked back)
        src_res = self.service.dispatch(
            "calendar.sourceSave",
            {
                "name": cal_info["name"],
                "kind": "caldav",
                "caldavUrl": self.dav_base,
                "calendarHomeUrl": cal_info["calendarHomeUrl"],
                "calendarUrl": cal_info["calendarUrl"],
                "username": "me@example.com",
                "password": "dav-secret",
                "color": cal_info["color"],
            },
        )
        src = src_res["source"]
        self.assertTrue(src["hasCredential"])
        self.assertNotIn("password", src)

        # 4) First sync pulls remote event
        sync1 = self.service.dispatch("calendar.sync", {"sourceId": src["id"]})
        self.assertEqual(sync1["results"][0]["pulled"], 1)

        # 5) Immediate second sync skips pull via CTag match
        sync2 = self.service.dispatch("calendar.sync", {"sourceId": src["id"]})
        self.assertTrue(sync2["results"][0]["skipped"])

        # 6) Create a local event on the CalDAV source -> sync pushes it remotely
        local_created = self.service.dispatch(
            "calendar.save",
            {
                "sourceId": src["id"],
                "title": "本地新建同步日程",
                "startAt": "2026-12-17T02:00:00Z",
                "endAt": "2026-12-17T03:00:00Z",
            },
        )["event"]
        self.assertEqual(local_created["syncState"], "dirty")
        sync3 = self.service.dispatch("calendar.sync", {"sourceId": src["id"]})
        self.assertEqual(sync3["results"][0]["pushed"], 1)
        self.assertEqual(len(self.dav_state.items), 2)

        # 7) Concurrent edit -> 412 conflict captured, then resolved via keep_local
        pulled_ev = self.service.store.get_calendar_event_by_uid(
            "remote-evt-1@dav", source_id=src["id"]
        )
        # Server updates remote event behind our back (new ETag)
        remote_v2 = ical.serialize_event(
            {
                "uid": "remote-evt-1@dav",
                "title": "远端并发修改版",
                "startAt": "2026-12-16T04:00:00Z",
                "endAt": "2026-12-16T05:00:00Z",
            }
        )
        self.dav_state.put_remote("remote-evt-1.ics", remote_v2)
        # Local edits same event with stale ETag
        self.service.dispatch(
            "calendar.save",
            {
                "id": pulled_ev["id"],
                "sourceId": src["id"],
                "title": "本地并发修改版",
                "startAt": "2026-12-16T06:00:00Z",
                "endAt": "2026-12-16T07:00:00Z",
            },
        )
        sync4 = self.service.dispatch("calendar.sync", {"sourceId": src["id"]})
        self.assertEqual(sync4["results"][0]["conflicts"], 1)
        conflicted = self.service.dispatch("calendar.get", {"id": pulled_ev["id"]})["event"]
        self.assertTrue(conflicted["hasConflict"])
        self.assertIn("远端并发修改版", conflicted["conflictRemoteIcal"])

        # Resolve keeping local version -> overwrites remote cleanly
        resolved = self.service.dispatch(
            "calendar.resolveConflict",
            {"eventId": pulled_ev["id"], "strategy": "keep_local"},
        )
        self.assertTrue(resolved["resolved"])
        self.assertEqual(resolved["event"]["syncState"], "synced")
        self.assertIn("本地并发修改版", self.dav_state.items[remote_href]["ical"])

        # 8) Delete locally synced CalDAV event -> sync deletes remotely
        self.service.dispatch("calendar.delete", {"id": local_created["id"]})
        sync5 = self.service.dispatch("calendar.sync", {"sourceId": src["id"]})
        self.assertEqual(sync5["results"][0]["deleted"], 1)
        self.assertEqual(len(self.dav_state.items), 1)

    def test_calendar_rpcs_ics_io_freebusy_rsvp_direct_and_prepare_invite_draft(self):
        smtp_server = FakeSmtpServer(auth=True)
        smtp_server.start()
        self.addCleanup(smtp_server.stop)

        acc = self.service.dispatch(
            "account.add",
            {
                "address": "me@example.com",
                "displayName": "我",
                "imapHost": "127.0.0.1",
                "imapPort": 993,
                "imapSecurity": "ssl",
                "smtpHost": smtp_server.host,
                "smtpPort": smtp_server.port,
                "smtpSecurity": "none",
                "username": "me@example.com",
                "password": "mail-secret",
            },
        )

        # Save two overlapping events -> conflict detection returned
        ev1 = self.service.dispatch(
            "calendar.save",
            {
                "accountId": acc["id"],
                "title": "需求评审",
                "startAt": "2026-12-21T02:00:00Z",
                "endAt": "2026-12-21T03:00:00Z",
                "attendees": [{"email": "partner@example.com", "name": "Partner"}],
                "reminderMinutes": 15,
            },
        )
        self.assertEqual(ev1["conflicts"], [])

        ev2 = self.service.dispatch(
            "calendar.save",
            {
                "accountId": acc["id"],
                "title": "重叠会议",
                "startAt": "2026-12-21T02:30:00Z",
                "endAt": "2026-12-21T03:30:00Z",
            },
        )
        self.assertEqual(len(ev2["conflicts"]), 1)
        self.assertEqual(ev2["conflicts"][0]["id"], ev1["event"]["id"])

        # Free/busy calculation
        fb = self.service.dispatch(
            "calendar.freeBusy",
            {
                "start": "2026-12-21T00:00:00Z",
                "end": "2026-12-21T16:00:00Z",
                "durationMinutes": 60,
            },
        )
        self.assertEqual(len(fb["busy"]), 1)
        self.assertTrue(len(fb["freeSlots"]) >= 2)

        # Export & import ICS roundtrip
        exported = self.service.dispatch("calendar.exportIcs", {"eventId": ev1["event"]["id"]})
        self.assertEqual(exported["count"], 1)
        reimported = self.service.dispatch("calendar.importIcs", {"ics": exported["ics"]})
        self.assertEqual(reimported["imported"], 1)

        # Agent-safe prepareInviteDraft -> produces approval-bound draft with calendarIcs
        prep = self.service.dispatch(
            "calendar.prepareInviteDraft",
            {"eventId": ev1["event"]["id"], "method": "REQUEST"},
        )
        self.assertEqual(prep["calendarMethod"], "REQUEST")
        self.assertEqual(prep["to"], "partner@example.com")
        draft_full = self.service.dispatch("draft.get", {"id": prep["draftId"]})
        self.assertIn("METHOD:REQUEST", draft_full["calendarIcs"])

        # Direct UI send invite over SMTP
        sent = self.service.dispatch(
            "calendar.sendInviteDirect",
            {"eventId": ev1["event"]["id"], "method": "REQUEST"},
        )
        self.assertTrue(sent["sent"])
        self.assertEqual(len(smtp_server.messages), 1)
        reparsed_sent = mime_parse.parse_message(smtp_server.messages[0])
        self.assertEqual(reparsed_sent["invites"][0]["title"], "需求评审")

        # Incoming message invite -> direct RSVP sends METHOD:REPLY & creates local event
        self.service.store.insert_message(
            account_id=acc["id"],
            folder="INBOX",
            uidvalidity=1,
            uid=99,
            subject="邀请：供应商洽谈",
            from_addr="vendor@example.com",
        )
        _t, msgs = self.service.store.list_messages(account_id=acc["id"], folder="INBOX")
        inv = self.service.store.save_message_invite(
            message_id=msgs[0]["id"],
            account_id=acc["id"],
            uid="vendor-mtg-1@vendor.com",
            method="REQUEST",
            title="供应商洽谈",
            start_at="2026-12-22T06:00:00Z",
            end_at="2026-12-22T07:00:00Z",
            organizer_email="vendor@example.com",
            attendees=[{"email": "me@example.com", "status": "needs-action"}],
        )
        rsvp = self.service.dispatch(
            "calendar.rsvpDirect",
            {"inviteId": inv["id"], "status": "accepted"},
        )
        self.assertTrue(rsvp["sent"])
        self.assertEqual(rsvp["invite"]["rsvpStatus"], "accepted")
        self.assertIsNotNone(rsvp["event"])
        self.assertEqual(len(smtp_server.messages), 2)
        reparsed_rsvp = mime_parse.parse_message(smtp_server.messages[1])
        self.assertEqual(reparsed_rsvp["invites"][0]["method"], "REPLY")

        # Reminders RPC: due + snooze
        due = self.service.dispatch(
            "calendar.dueReminders",
            {"now": "2026-12-21T01:50:00Z", "markFired": True},
        )
        self.assertEqual(len(due["reminders"]), 1)
        snoozed = self.service.dispatch(
            "calendar.snoozeReminder",
            {"eventId": ev1["event"]["id"], "minutes": 5, "now": "2026-12-21T01:50:00Z"},
        )
        self.assertEqual(snoozed["snoozedUntil"], "2026-12-21T01:55:00Z")

    def test_caldav_reuse_account_credential_and_keep_remote_conflict(self):
        # Add an email account whose password matches the FakeCalDavServer
        acc = self.service.dispatch(
            "account.add",
            {
                "address": "me@example.com",
                "displayName": "Me",
                "imapHost": "127.0.0.1",
                "imapPort": 993,
                "imapSecurity": "ssl",
                "smtpHost": "127.0.0.1",
                "smtpPort": 465,
                "smtpSecurity": "ssl",
                "username": "me@example.com",
                "password": "dav-secret",
            },
        )
        # Discover using reuseAccountCredential=True (no password passed!)
        disc = self.service.dispatch(
            "calendar.discover",
            {
                "caldavUrl": self.dav_base,
                "accountId": acc["id"],
                "reuseAccountCredential": True,
            },
        )
        self.assertTrue(disc["ok"])
        cal = disc["calendars"][0]
        src = self.service.dispatch(
            "calendar.sourceSave",
            {
                "name": cal["name"],
                "kind": "caldav",
                "accountId": acc["id"],
                "caldavUrl": self.dav_base,
                "calendarUrl": cal["calendarUrl"],
                "reuseAccountCredential": True,
            },
        )["source"]
        self.assertTrue(src["hasCredential"])
        self.assertTrue(src["reuseAccountCredential"])

        # Seed remote event, sync, then force 412 conflict and resolve with keep_remote
        self.dav_state.put_remote(
            "keep-remote.ics",
            ical.serialize_event(
                {
                    "uid": "keep-remote@dav",
                    "title": "远端初始标题",
                    "startAt": "2026-12-25T02:00:00Z",
                    "endAt": "2026-12-25T03:00:00Z",
                }
            ),
        )
        self.service.dispatch("calendar.sync", {"sourceId": src["id"]})
        ev = self.service.store.get_calendar_event_by_uid("keep-remote@dav", source_id=src["id"])

        # Both remote and local mutate concurrently
        self.dav_state.put_remote(
            "keep-remote.ics",
            ical.serialize_event(
                {
                    "uid": "keep-remote@dav",
                    "title": "远端胜出标题",
                    "startAt": "2026-12-25T05:00:00Z",
                    "endAt": "2026-12-25T06:00:00Z",
                }
            ),
        )
        self.service.dispatch(
            "calendar.save",
            {
                "id": ev["id"],
                "sourceId": src["id"],
                "title": "本地放弃标题",
                "startAt": "2026-12-25T07:00:00Z",
                "endAt": "2026-12-25T08:00:00Z",
            },
        )
        sync_res = self.service.dispatch("calendar.sync", {"sourceId": src["id"]})
        self.assertEqual(sync_res["results"][0]["conflicts"], 1)

        resolved = self.service.dispatch(
            "calendar.resolveConflict",
            {"eventId": ev["id"], "strategy": "keep_remote"},
        )
        self.assertTrue(resolved["resolved"])
        self.assertEqual(resolved["event"]["title"], "远端胜出标题")
        self.assertFalse(resolved["event"]["hasConflict"])
        self.assertEqual(resolved["event"]["syncState"], "synced")


if __name__ == "__main__":
    unittest.main()
