"""Unit tests for Google Calendar REST API v3 discovery & bidirectional sync."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from mail_core import crypto, oauth
from mail_core.protocol import BAD_REQUEST, CALDAV_ERROR, MailCoreError
from mail_core.service import Service
from tests.support import install_test_crypto, workspace_temporary_directory


def _seed_google_oauth_account(svc: Service, account_id: str = "acc_gmail") -> dict:
    secret_blob = oauth.encrypt_token_bundle(
        {
            "accessToken": "ya29.initial-token",
            "refreshToken": "1//refresh-token",
            "expiresAt": 9_999_999_999.0,
            "clientSecret": "gsec-test",
        }
    )
    return svc.store.add_account(
        account_id=account_id,
        address="alice@gmail.com",
        display_name="Alice",
        imap_host="imap.gmail.com",
        imap_port=993,
        imap_security="ssl",
        smtp_host="smtp.gmail.com",
        smtp_port=465,
        smtp_security="ssl",
        username="alice@gmail.com",
        password_blob=secret_blob,
        protocol="imap",
        provider="gmail",
        auth_type="oauth2",
        oauth_config={"clientId": "gid.apps.googleusercontent.com"},
    )


class GoogleCalendarTests(unittest.TestCase):
    def setUp(self):
        install_test_crypto(self)
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.svc = Service(Path(self._tmp.name))
        self.addCleanup(self.svc.close)

    def test_discover_and_bidirectional_sync_with_synctoken_and_410_recovery(self):
        _seed_google_oauth_account(self.svc)
        calls: list[tuple[str, str, dict | None]] = []
        sync_phase = {"mode": "initial"}

        def fake_google_opener(method, url, body, headers, timeout):
            parsed_body = json.loads(body.decode("utf-8")) if body else None
            calls.append((method, url, parsed_body))
            if "/users/me/calendarList" in url:
                return (
                    200,
                    {},
                    json.dumps(
                        {
                            "items": [
                                {
                                    "id": "holidays@group.v.calendar.google.com",
                                    "summary": "Holidays",
                                    "backgroundColor": "#10b981",
                                    "accessRole": "reader",
                                },
                                {
                                    "id": "primary",
                                    "summary": "Alice Gmail",
                                    "backgroundColor": "#4285f4",
                                    "accessRole": "owner",
                                    "primary": True,
                                },
                            ]
                        }
                    ).encode("utf-8"),
                )

            if method == "POST" and "/calendars/primary/events" in url:
                return (
                    200,
                    {},
                    json.dumps(
                        {
                            "id": "g_evt_created",
                            "etag": '"etag-created-1"',
                            "iCalUID": "g-created@google.com",
                        }
                    ).encode("utf-8"),
                )

            if method == "PATCH" and "/calendars/primary/events/g_evt_created" in url:
                return (
                    200,
                    {},
                    json.dumps(
                        {
                            "id": "g_evt_created",
                            "etag": '"etag-created-2"',
                            "iCalUID": "g-created@google.com",
                        }
                    ).encode("utf-8"),
                )

            if method == "DELETE" and "/calendars/primary/events/g_evt_created" in url:
                return (204, {}, b"")

            if method == "GET" and "/calendars/primary/events" in url:
                if "syncToken=tok_expired" in url:
                    return (
                        410,
                        {},
                        json.dumps({"error": {"code": 410, "message": "Sync token is no longer valid"}}).encode(
                            "utf-8"
                        ),
                    )
                if "syncToken=tok_2" in url:
                    return (
                        200,
                        {},
                        json.dumps({"nextSyncToken": "tok_2", "items": []}).encode("utf-8"),
                    )
                if "syncToken=tok_1" in url:
                    return (
                        200,
                        {},
                        json.dumps(
                            {
                                "nextSyncToken": "tok_2",
                                "items": [
                                    {
                                        "id": "g_evt_1",
                                        "status": "cancelled",
                                    }
                                ],
                            }
                        ).encode("utf-8"),
                    )
                if sync_phase["mode"] == "initial":
                    return (
                        200,
                        {},
                        json.dumps(
                            {
                                "nextSyncToken": "tok_1",
                                "items": [
                                    {
                                        "id": "g_evt_1",
                                        "etag": '"etag-1"',
                                        "iCalUID": "g1@google.com",
                                        "summary": "Weekly Sync",
                                        "description": "Agenda notes",
                                        "location": "Room A",
                                        "hangoutLink": "https://meet.google.com/abc-defg-hij",
                                        "start": {
                                            "dateTime": "2026-12-15T09:00:00Z",
                                            "timeZone": "Asia/Shanghai",
                                        },
                                        "end": {
                                            "dateTime": "2026-12-15T10:00:00Z",
                                            "timeZone": "Asia/Shanghai",
                                        },
                                        "recurrence": ["RRULE:FREQ=WEEKLY;COUNT=4"],
                                        "attendees": [
                                            {
                                                "email": "bob@example.com",
                                                "displayName": "Bob",
                                                "responseStatus": "accepted",
                                            }
                                        ],
                                        "reminders": {
                                            "useDefault": False,
                                            "overrides": [{"method": "popup", "minutes": 10}],
                                        },
                                    },
                                    {
                                        "id": "g_evt_allday",
                                        "etag": '"etag-ad"',
                                        "iCalUID": "ad@google.com",
                                        "summary": "Company Offsite",
                                        "start": {"date": "2026-12-20"},
                                        "end": {"date": "2026-12-21"},
                                        "transparency": "transparent",
                                    },
                                ],
                            }
                        ).encode("utf-8"),
                    )
                # Full recovery after 410
                return (
                    200,
                    {},
                    json.dumps(
                        {
                            "nextSyncToken": "tok_recovered",
                            "items": [
                                {
                                    "id": "g_evt_allday",
                                    "etag": '"etag-ad-2"',
                                    "iCalUID": "ad@google.com",
                                    "summary": "Company Offsite Updated",
                                    "start": {"date": "2026-12-20"},
                                    "end": {"date": "2026-12-21"},
                                }
                            ],
                        }
                    ).encode("utf-8"),
                )

            raise AssertionError(f"unexpected Google request: {method} {url}")

        self.svc._google_cal_http_opener = fake_google_opener

        # 1) Discover calendars (primary sorted first; reader marked readOnly)
        disc = self.svc.dispatch("calendar.discover", {"kind": "google", "accountId": "acc_gmail"})
        self.assertTrue(disc["ok"])
        self.assertEqual(len(disc["calendars"]), 2)
        self.assertEqual(disc["calendars"][0]["calendarUrl"], "primary")
        self.assertFalse(disc["calendars"][0]["readOnly"])
        self.assertTrue(disc["calendars"][1]["readOnly"])

        # 2) Save primary calendar source and perform initial pull
        saved_src = self.svc.dispatch(
            "calendar.sourceSave",
            {
                "name": "Alice Gmail",
                "kind": "google",
                "accountId": "acc_gmail",
                "calendarUrl": "primary",
                "color": "#4285f4",
            },
        )["source"]
        sid = saved_src["id"]
        sync1 = self.svc.dispatch("calendar.sync", {"sourceId": sid})["results"][0]
        self.assertEqual(sync1["pulled"], 2)
        self.assertEqual(self.svc.store.get_calendar_source(sid)["syncToken"], "tok_1")

        ev1 = self.svc.store.get_calendar_event_by_href(sid, "g_evt_1")
        self.assertIsNotNone(ev1)
        self.assertEqual(ev1["meetingUrl"], "https://meet.google.com/abc-defg-hij")
        self.assertEqual(ev1["rrule"], "FREQ=WEEKLY;COUNT=4")
        self.assertEqual(ev1["reminderMinutes"], 10)
        self.assertEqual(ev1["attendees"][0]["status"], "accepted")

        # User sets a custom accent bar color on g_evt_allday; future sync must preserve it
        ad = self.svc.store.get_calendar_event_by_href(sid, "g_evt_allday")
        self.assertTrue(ad["allDay"])
        self.assertEqual(ad["busyStatus"], "free")
        with self.svc.store._conn:
            self.svc.store._conn.execute(
                "UPDATE calendar_events SET color = '#ec4899' WHERE id = ?", (ad["id"],)
            )

        # 3) Local create -> push POST -> update -> push PATCH -> delete -> push DELETE
        created = self.svc.dispatch(
            "calendar.save",
            {
                "sourceId": sid,
                "title": "Design Review",
                "startAt": "2026-12-16T03:00:00Z",
                "endAt": "2026-12-16T04:00:00Z",
                "rrule": "FREQ=DAILY;COUNT=3",
            },
        )["event"]
        self.assertEqual(created["syncState"], "dirty")

        # Incremental pull also deletes g_evt_1 (status=cancelled)
        sync2 = self.svc.dispatch("calendar.sync", {"sourceId": sid})["results"][0]
        self.assertEqual(sync2["pushed"], 1)
        self.assertEqual(sync2["deleted"], 1)
        self.assertIsNone(self.svc.store.get_calendar_event_by_href(sid, "g_evt_1"))
        after_create = self.svc.store.get_calendar_event(created["id"])
        self.assertEqual(after_create["href"], "g_evt_created")
        self.assertEqual(after_create["syncState"], "synced")

        # Local edit & push PATCH, then delete & push DELETE
        self.svc.dispatch(
            "calendar.save",
            {
                "id": created["id"],
                "sourceId": sid,
                "title": "Design Review v2",
                "startAt": "2026-12-16T03:00:00Z",
                "endAt": "2026-12-16T04:00:00Z",
            },
        )
        self.svc.dispatch("calendar.sync", {"sourceId": sid})
        self.svc.dispatch("calendar.delete", {"id": created["id"]})
        self.assertEqual(self.svc.store.get_calendar_event(created["id"])["syncState"], "deleted")
        sync3 = self.svc.dispatch("calendar.sync", {"sourceId": sid})["results"][0]
        self.assertEqual(sync3["deleted"], 1)
        self.assertIsNone(self.svc.store.get_calendar_event(created["id"]))

        # 4) 410 Gone syncToken reset + preserve custom accent bar color
        sync_phase["mode"] = "recovered"
        self.svc.store.update_calendar_source_sync(sid, sync_token="tok_expired")
        sync4 = self.svc.dispatch("calendar.sync", {"sourceId": sid})["results"][0]
        self.assertEqual(sync4["pulled"], 1)
        self.assertEqual(self.svc.store.get_calendar_source(sid)["syncToken"], "tok_recovered")
        ad_after = self.svc.store.get_calendar_event_by_href(sid, "g_evt_allday")
        self.assertEqual(ad_after["title"], "Company Offsite Updated")
        self.assertEqual(ad_after["color"], "#ec4899")

    def test_403_missing_scope_and_app_password_rejection(self):
        _seed_google_oauth_account(self.svc)
        self.svc.store.add_account(
            account_id="acc_app_pwd",
            address="pwd@gmail.com",
            display_name="Pwd",
            imap_host="imap.gmail.com",
            imap_port=993,
            imap_security="ssl",
            smtp_host="smtp.gmail.com",
            smtp_port=465,
            smtp_security="ssl",
            username="pwd@gmail.com",
            password_blob=crypto.encrypt_password("abcdefghijklmnop"),
            provider="gmail",
            auth_type="password",
        )
        with self.assertRaises(MailCoreError) as app_pwd_ctx:
            self.svc.dispatch("calendar.discover", {"kind": "google", "accountId": "acc_app_pwd"})
        self.assertEqual(app_pwd_ctx.exception.code, BAD_REQUEST)
        self.assertIn(".ics", app_pwd_ctx.exception.message)

        def scope_403_opener(method, url, body, headers, timeout):
            return (
                403,
                {},
                json.dumps(
                    {
                        "error": {
                            "code": 403,
                            "message": "Request had insufficient authentication scopes.",
                            "errors": [{"reason": "insufficientPermissions"}],
                        }
                    }
                ).encode("utf-8"),
            )

        self.svc._google_cal_http_opener = scope_403_opener
        with self.assertRaises(MailCoreError) as scope_ctx:
            self.svc.dispatch("calendar.discover", {"kind": "google", "accountId": "acc_gmail"})
        self.assertEqual(scope_ctx.exception.code, CALDAV_ERROR)
        self.assertIn("重新授权", scope_ctx.exception.message)


if __name__ == "__main__":
    unittest.main()
