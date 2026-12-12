"""Unit tests for Microsoft Graph Calendar discovery, recurrence mapping & bidirectional sync."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from mail_core import crypto, graph_calendar, oauth
from mail_core.protocol import GRAPH_ERROR, MailCoreError
from mail_core.service import Service
from tests.support import install_test_crypto, workspace_temporary_directory


def _seed_graph_account(svc: Service, account_id: str = "acc_ms") -> dict:
    secret_blob = oauth.encrypt_token_bundle(
        {
            "accessToken": "eyJ.ms-initial",
            "refreshToken": "0.ms-refresh",
            "expiresAt": 9_999_999_999.0,
        }
    )
    return svc.store.add_account(
        account_id=account_id,
        address="bob@contoso.com",
        display_name="Bob",
        imap_host="graph.microsoft.com",
        imap_port=443,
        imap_security="ssl",
        smtp_host="graph.microsoft.com",
        smtp_port=443,
        smtp_security="ssl",
        username="bob@contoso.com",
        password_blob=secret_blob,
        protocol="graph",
        provider="microsoft",
        auth_type="oauth2",
        oauth_config={"clientId": "ms-client-id", "tenantId": "common"},
    )


class GraphCalendarTests(unittest.TestCase):
    def setUp(self):
        install_test_crypto(self)
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.svc = Service(Path(self._tmp.name))
        self.addCleanup(self.svc.close)

    def test_graph_recurrence_roundtrip(self):
        rec = {
            "pattern": {"type": "weekly", "interval": 2, "daysOfWeek": ["monday", "wednesday"]},
            "range": {"type": "numbered", "startDate": "2026-12-14", "numberOfOccurrences": 6},
        }
        rrule = graph_calendar._graph_recurrence_to_rrule(rec)
        self.assertEqual(rrule, "FREQ=WEEKLY;BYDAY=MO,WE;INTERVAL=2;COUNT=6")
        back = graph_calendar._rrule_to_graph_recurrence(rrule, "2026-12-14T09:00:00Z")
        self.assertEqual(back["pattern"]["type"], "weekly")
        self.assertEqual(back["pattern"]["interval"], 2)
        self.assertEqual(back["pattern"]["daysOfWeek"], ["monday", "wednesday"])
        self.assertEqual(back["range"]["type"], "numbered")
        self.assertEqual(back["range"]["numberOfOccurrences"], 6)

        rel = {
            "pattern": {"type": "relativeMonthly", "interval": 1, "index": "second", "daysOfWeek": ["tuesday"]},
            "range": {"type": "endDate", "startDate": "2026-12-08", "endDate": "2027-06-30"},
        }
        rel_rrule = graph_calendar._graph_recurrence_to_rrule(rel)
        self.assertEqual(rel_rrule, "FREQ=MONTHLY;BYDAY=2TU;UNTIL=20270630T235959Z")

    def test_discover_and_bidirectional_sync(self):
        _seed_graph_account(self.svc)
        state = {"phase": 1}
        methods_seen: list[tuple[str, str]] = []

        def fake_graph_opener(method, url, body, headers, timeout):
            methods_seen.append((method, url))
            if "/me/calendars?" in url:
                return (
                    200,
                    {},
                    json.dumps(
                        {
                            "value": [
                                {
                                    "id": "cal_shared",
                                    "name": "Team Holidays",
                                    "hexColor": "",
                                    "color": "lightGreen",
                                    "canEdit": False,
                                    "isDefaultCalendar": False,
                                },
                                {
                                    "id": "cal_primary",
                                    "name": "Calendar",
                                    "hexColor": "#0078D4",
                                    "color": "auto",
                                    "canEdit": True,
                                    "isDefaultCalendar": True,
                                },
                            ]
                        }
                    ).encode("utf-8"),
                )

            if method == "POST" and "/me/calendars/cal_primary/events" in url:
                return (
                    201,
                    {},
                    json.dumps(
                        {
                            "id": "ms_evt_new",
                            "changeKey": "ck-new-1",
                            "iCalUId": "ms-new@contoso.com",
                        }
                    ).encode("utf-8"),
                )

            if method == "PATCH" and "/me/calendars/cal_primary/events/ms_evt_new" in url:
                return (
                    200,
                    {},
                    json.dumps(
                        {
                            "id": "ms_evt_new",
                            "changeKey": "ck-new-2",
                            "iCalUId": "ms-new@contoso.com",
                        }
                    ).encode("utf-8"),
                )

            if method == "DELETE" and "/me/calendars/cal_primary/events/ms_evt_new" in url:
                return (204, {}, b"")

            if method == "GET" and "/me/calendars/cal_primary/events" in url:
                self.assertIn("outlook.timezone", headers.get("Prefer", ""))
                if state["phase"] == 1:
                    return (
                        200,
                        {},
                        json.dumps(
                            {
                                "value": [
                                    {
                                        "id": "ms_evt_1",
                                        "iCalUId": "ms-1@contoso.com",
                                        "changeKey": "ck-1",
                                        "subject": "Quarterly Review",
                                        "body": {"contentType": "text", "content": "Bring metrics"},
                                        "start": {"dateTime": "2026-12-18T02:00:00.0000000", "timeZone": "UTC"},
                                        "end": {"dateTime": "2026-12-18T03:00:00.0000000", "timeZone": "UTC"},
                                        "originalStartTimeZone": "China Standard Time",
                                        "isAllDay": False,
                                        "isCancelled": False,
                                        "location": {"displayName": "Teams"},
                                        "onlineMeeting": {"joinUrl": "https://teams.microsoft.com/l/meetup/123"},
                                        "showAs": "busy",
                                        "organizer": {"emailAddress": {"address": "boss@contoso.com", "name": "Boss"}},
                                        "attendees": [
                                            {
                                                "emailAddress": {"address": "bob@contoso.com", "name": "Bob"},
                                                "type": "required",
                                                "status": {"response": "tentativelyAccepted"},
                                            }
                                        ],
                                        "isReminderOn": True,
                                        "reminderMinutesBeforeStart": 15,
                                    }
                                ]
                            }
                        ).encode("utf-8"),
                    )
                # Phase 2: ms_evt_1 vanished remotely -> local synced event pruned
                return (200, {}, json.dumps({"value": []}).encode("utf-8"))

            raise AssertionError(f"unexpected Graph request: {method} {url}")

        self.svc._graph_http_opener = fake_graph_opener

        # 1) Discover calendars
        disc = self.svc.dispatch("calendar.discover", {"kind": "graph", "accountId": "acc_ms"})
        self.assertTrue(disc["ok"])
        self.assertEqual(len(disc["calendars"]), 2)
        self.assertEqual(disc["calendars"][0]["calendarUrl"], "cal_primary")
        self.assertEqual(disc["calendars"][0]["color"], "#0078d4")
        self.assertFalse(disc["calendars"][0]["readOnly"])
        self.assertEqual(disc["calendars"][1]["color"], "#10b981")
        self.assertTrue(disc["calendars"][1]["readOnly"])

        # 2) Save source and initial sync
        src = self.svc.dispatch(
            "calendar.sourceSave",
            {
                "name": "Calendar",
                "kind": "graph",
                "accountId": "acc_ms",
                "calendarUrl": "cal_primary",
                "color": "#0078d4",
            },
        )["source"]
        sid = src["id"]
        res1 = self.svc.dispatch("calendar.sync", {"sourceId": sid})["results"][0]
        self.assertEqual(res1["pulled"], 1)
        ev = self.svc.store.get_calendar_event_by_href(sid, "ms_evt_1")
        self.assertEqual(ev["timezone"], "Asia/Shanghai")
        self.assertEqual(ev["meetingUrl"], "https://teams.microsoft.com/l/meetup/123")
        self.assertEqual(ev["attendees"][0]["status"], "tentative")

        # 3) Local create -> push POST, local edit -> push PATCH, local delete -> push DELETE
        created = self.svc.dispatch(
            "calendar.save",
            {
                "sourceId": sid,
                "title": "1:1 Chat",
                "startAt": "2026-12-19T06:00:00Z",
                "endAt": "2026-12-19T06:30:00Z",
                "rrule": "FREQ=WEEKLY;BYDAY=SA;COUNT=3",
            },
        )["event"]
        self.assertEqual(created["syncState"], "dirty")

        # Second sync: pushes created event & skips unchanged ms_evt_1 (same changeKey)
        res2 = self.svc.dispatch("calendar.sync", {"sourceId": sid})["results"][0]
        self.assertEqual(res2["pushed"], 1)
        self.assertEqual(res2["pulled"], 0)
        self.assertEqual(self.svc.store.get_calendar_event(created["id"])["href"], "ms_evt_new")

        # Edit + delete + remote prune
        self.svc.dispatch(
            "calendar.save",
            {
                "id": created["id"],
                "sourceId": sid,
                "title": "1:1 Chat Updated",
                "startAt": "2026-12-19T06:00:00Z",
                "endAt": "2026-12-19T06:30:00Z",
            },
        )
        self.svc.dispatch("calendar.sync", {"sourceId": sid})
        self.svc.dispatch("calendar.delete", {"id": created["id"]})
        state["phase"] = 2
        res3 = self.svc.dispatch("calendar.sync", {"sourceId": sid})["results"][0]
        self.assertEqual(res3["deleted"], 2)  # ms_evt_new pushed delete + ms_evt_1 pruned locally
        self.assertIsNone(self.svc.store.get_calendar_event_by_href(sid, "ms_evt_1"))

    def test_403_missing_calendar_scope_error_message(self):
        _seed_graph_account(self.svc)

        def denied_opener(method, url, body, headers, timeout):
            return (
                403,
                {},
                json.dumps({"error": {"code": "ErrorAccessDenied", "message": "Access is denied."}}).encode("utf-8"),
            )

        self.svc._graph_http_opener = denied_opener
        with self.assertRaises(MailCoreError) as ctx:
            self.svc.dispatch("calendar.discover", {"kind": "graph", "accountId": "acc_ms"})
        self.assertEqual(ctx.exception.code, GRAPH_ERROR)
        self.assertIn("Calendars.ReadWrite", ctx.exception.message)
        self.assertIn("重新授权", ctx.exception.message)


if __name__ == "__main__":
    unittest.main()
