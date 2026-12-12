"""Unit tests for read-only HTTP(S)/webcal .ics subscription sync."""

from __future__ import annotations

import unittest
from pathlib import Path

from mail_core import ics_subscription
from mail_core.protocol import BAD_REQUEST, MailCoreError
from mail_core.service import Service
from tests.support import workspace_temporary_directory

SAMPLE_ICS_V1 = """BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Example//Calendar//EN
X-WR-CALNAME:My Gmail Holidays
BEGIN:VEVENT
UID:hol-1@example.com
DTSTART;VALUE=DATE:20261225
DTEND;VALUE=DATE:20261226
SUMMARY:Christmas Day
END:VEVENT
BEGIN:VEVENT
UID:hol-2@example.com
DTSTART:20261231T150000Z
DTEND:20261231T160000Z
SUMMARY:Year End Party
END:VEVENT
END:VCALENDAR
"""

SAMPLE_ICS_V2 = """BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Example//Calendar//EN
X-WR-CALNAME:My Gmail Holidays
BEGIN:VEVENT
UID:hol-1@example.com
DTSTART;VALUE=DATE:20261225
DTEND;VALUE=DATE:20261226
SUMMARY:Christmas Day (Updated)
END:VEVENT
END:VCALENDAR
"""


class IcsSubscriptionTests(unittest.TestCase):
    def setUp(self):
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.svc = Service(Path(self._tmp.name))
        self.addCleanup(self.svc.close)

    def test_url_normalization_and_validation(self):
        self.assertEqual(
            ics_subscription.normalize_subscription_url("webcal://calendar.google.com/basic.ics"),
            "https://calendar.google.com/basic.ics",
        )
        with self.assertRaises(ValueError):
            ics_subscription.normalize_subscription_url("file:///etc/passwd")
        with self.assertRaises(ValueError):
            ics_subscription.normalize_subscription_url("javascript:alert(1)")

    def test_probe_sync_304_prune_and_readonly_guard(self):
        feed_state = {"version": 1}
        seen_headers: list[dict] = []

        def fake_ics_opener(url, headers, timeout):
            seen_headers.append(dict(headers))
            if feed_state["version"] == 1:
                if headers.get("If-None-Match") == '"etag-v1"':
                    return (304, {}, b"")
                return (
                    200,
                    {"etag": '"etag-v1"', "last-modified": "Fri, 12 Dec 2026 00:00:00 GMT"},
                    SAMPLE_ICS_V1.encode("utf-8"),
                )
            return (
                200,
                {"etag": '"etag-v2"'},
                SAMPLE_ICS_V2.encode("utf-8"),
            )

        self.svc._ics_http_opener = fake_ics_opener

        # 1) Probe webcal:// URL -> detects X-WR-CALNAME & eventCount
        disc = self.svc.dispatch(
            "calendar.discover",
            {"kind": "ics_url", "calendarUrl": "webcal://calendar.google.com/calendar/ical/me/basic.ics"},
        )
        self.assertTrue(disc["ok"])
        cal = disc["calendars"][0]
        self.assertEqual(cal["name"], "My Gmail Holidays")
        self.assertEqual(cal["eventCount"], 2)
        self.assertTrue(cal["readOnly"])
        self.assertTrue(cal["calendarUrl"].startswith("https://"))

        # 2) Save subscription (forced readOnly=True even if caller sends False)
        src = self.svc.dispatch(
            "calendar.sourceSave",
            {
                "name": cal["name"],
                "kind": "ics_url",
                "calendarUrl": "webcal://calendar.google.com/calendar/ical/me/basic.ics",
                "readOnly": False,
                "color": "#ec4899",
            },
        )["source"]
        self.assertTrue(src["readOnly"])
        sid = src["id"]

        # 3) First sync pulls 2 events and stores ETag/Last-Modified
        r1 = self.svc.dispatch("calendar.sync", {"sourceId": sid})["results"][0]
        self.assertEqual(r1["pulled"], 2)
        self.assertFalse(r1["skipped"])
        refreshed_src = self.svc.store.get_calendar_source(sid)
        self.assertEqual(refreshed_src["ctag"], '"etag-v1"')
        self.assertEqual(refreshed_src["syncToken"], "Fri, 12 Dec 2026 00:00:00 GMT")

        # 4) Local write/delete on read-only subscription must fail cleanly
        ev = self.svc.store.get_calendar_event_by_uid("hol-1@example.com", source_id=sid)
        with self.assertRaises(MailCoreError) as wctx:
            self.svc.dispatch(
                "calendar.save",
                {
                    "sourceId": sid,
                    "title": "Blocked Edit",
                    "startAt": "2026-12-26T00:00:00Z",
                    "endAt": "2026-12-26T01:00:00Z",
                },
            )
        self.assertEqual(wctx.exception.code, BAD_REQUEST)
        with self.assertRaises(MailCoreError) as dctx:
            self.svc.dispatch("calendar.delete", {"id": ev["id"]})
        self.assertEqual(dctx.exception.code, BAD_REQUEST)

        # 5) Second sync hits 304 Not Modified -> skipped
        r2 = self.svc.dispatch("calendar.sync", {"sourceId": sid})["results"][0]
        self.assertTrue(r2["skipped"])
        self.assertEqual(r2["pulled"], 0)
        self.assertEqual(seen_headers[-1].get("If-None-Match"), '"etag-v1"')

        # 6) Third sync with updated feed prunes removed hol-2 and updates hol-1
        feed_state["version"] = 2
        r3 = self.svc.dispatch("calendar.sync", {"sourceId": sid})["results"][0]
        self.assertEqual(r3["pulled"], 1)
        self.assertEqual(r3["deleted"], 1)
        self.assertIsNone(self.svc.store.get_calendar_event_by_uid("hol-2@example.com", source_id=sid))
        ev1_after = self.svc.store.get_calendar_event_by_uid("hol-1@example.com", source_id=sid)
        self.assertEqual(ev1_after["title"], "Christmas Day (Updated)")


if __name__ == "__main__":
    unittest.main()
