"""Unit tests for the pure-stdlib RFC 5545 / RFC 6047 iCalendar engine."""

from __future__ import annotations

import unittest
from datetime import datetime, timezone

from mail_core import ical


class IcalCodecTests(unittest.TestCase):
    def test_fold_and_unfold_preserves_multibyte_cjk(self):
        long_summary = "SUMMARY:" + ("项目评审会议讨论纪要与后续里程碑确认" * 6)
        folded = ical.fold_line(long_summary, limit=75)
        for segment in folded.split("\r\n"):
            self.assertLessEqual(len(segment.encode("utf-8")), 75)
        unfolded = ical.unfold_lines(folded)
        self.assertEqual(unfolded, [long_summary])

    def test_escape_and_unescape_text_roundtrip(self):
        raw = "议程：\n1. 报价, 合同; 确认\n2. 路径 C:\\docs\\plan"
        escaped = ical.escape_text(raw)
        self.assertNotIn("\n", escaped)
        self.assertEqual(ical.unescape_text(escaped), raw)

    def test_parse_ics_windows_tzid_valarm_attendees_and_meeting_url(self):
        sample = "\r\n".join(
            [
                "BEGIN:VCALENDAR",
                "VERSION:2.0",
                "PRODID:-//Test//Calendar//EN",
                "METHOD:REQUEST",
                "BEGIN:VEVENT",
                "UID:evt-win-001@example.com",
                "SEQUENCE:2",
                "DTSTART;TZID=\"China Standard Time\":20261215T140000",
                "DTEND;TZID=\"China Standard Time\":20261215T153000",
                "SUMMARY:Q4 客户方案评审\\, 第二轮",
                "LOCATION:线上会议 https://meeting.tencent.com/dm/abc123456",
                "DESCRIPTION:请提前查看附件\\n主讲人：张总",
                "ORGANIZER;CN=\"张总\":mailto:zhang@example.com",
                "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=李四:mailto:li@example.com",
                "ATTENDEE;ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:wang@example.com",
                "BEGIN:VALARM",
                "ACTION:DISPLAY",
                "TRIGGER:-PT15M",
                "DESCRIPTION:Reminder",
                "END:VALARM",
                "END:VEVENT",
                "END:VCALENDAR",
            ]
        )
        parsed = ical.parse_ics(sample)
        self.assertEqual(parsed["method"], "REQUEST")
        self.assertEqual(len(parsed["events"]), 1)
        ev = parsed["events"][0]
        self.assertEqual(ev["uid"], "evt-win-001@example.com")
        self.assertEqual(ev["sequence"], 2)
        self.assertEqual(ev["title"], "Q4 客户方案评审, 第二轮")
        self.assertEqual(ev["timezone"], "Asia/Shanghai")
        # 14:00+08:00 == 06:00Z, 15:30+08:00 == 07:30Z
        self.assertEqual(ev["startAt"], "2026-12-15T06:00:00Z")
        self.assertEqual(ev["endAt"], "2026-12-15T07:30:00Z")
        self.assertFalse(ev["allDay"])
        self.assertEqual(ev["meetingUrl"], "https://meeting.tencent.com/dm/abc123456")
        self.assertEqual(ev["organizerEmail"], "zhang@example.com")
        self.assertEqual(ev["organizerName"], "张总")
        self.assertEqual(len(ev["attendees"]), 2)
        self.assertEqual(ev["attendees"][0]["status"], "accepted")
        self.assertEqual(ev["attendees"][1]["status"], "needs-action")
        self.assertEqual(ev["reminderMinutes"], 15)

    def test_parse_ics_vtimezone_fallback_and_all_day_and_duration(self):
        sample = "\r\n".join(
            [
                "BEGIN:VCALENDAR",
                "VERSION:2.0",
                "BEGIN:VTIMEZONE",
                "TZID:Custom/Plus0530",
                "BEGIN:STANDARD",
                "TZOFFSETFROM:+0530",
                "TZOFFSETTO:+0530",
                "END:STANDARD",
                "END:VTIMEZONE",
                "BEGIN:VEVENT",
                "UID:tz-custom-1",
                "DTSTART;TZID=Custom/Plus0530:20261220T100000",
                "DURATION:PT45M",
                "SUMMARY:Custom TZ Event",
                "END:VEVENT",
                "BEGIN:VEVENT",
                "UID:allday-1",
                "DTSTART;VALUE=DATE:20261225",
                "DTEND;VALUE=DATE:20261226",
                "SUMMARY:Holiday",
                "TRANSP:TRANSPARENT",
                "END:VEVENT",
                "END:VCALENDAR",
            ]
        )
        parsed = ical.parse_ics(sample)
        self.assertEqual(len(parsed["events"]), 2)
        custom_ev, allday_ev = parsed["events"]
        # 10:00+05:30 == 04:30Z -> +45m == 05:15Z
        self.assertEqual(custom_ev["startAt"], "2026-12-20T04:30:00Z")
        self.assertEqual(custom_ev["endAt"], "2026-12-20T05:15:00Z")
        self.assertTrue(allday_ev["allDay"])
        self.assertEqual(allday_ev["startAt"], "2026-12-25T00:00:00Z")
        self.assertEqual(allday_ev["endAt"], "2026-12-26T00:00:00Z")
        self.assertEqual(allday_ev["busyStatus"], "free")

    def test_serialize_invite_cancel_and_rsvp_roundtrip(self):
        event = {
            "uid": "roundtrip-001@example.com",
            "title": "架构对齐会",
            "description": "讨论 CalDAV 同步细节",
            "location": "3F 会议室",
            "meetingUrl": "https://vc.feishu.cn/j/99887766",
            "startAt": "2026-12-18T02:00:00Z",
            "endAt": "2026-12-18T03:00:00Z",
            "allDay": False,
            "rrule": "FREQ=WEEKLY;COUNT=3",
            "reminderMinutes": 10,
            "organizerEmail": "org@example.com",
            "organizerName": "组织者",
            "attendees": [
                {"email": "dev@example.com", "name": "开发者", "status": "needs-action"}
            ],
        }
        invite_ics = ical.build_invite_ics(event, sequence=1)
        parsed_invite = ical.parse_ics(invite_ics)
        self.assertEqual(parsed_invite["method"], "REQUEST")
        self.assertEqual(parsed_invite["events"][0]["uid"], "roundtrip-001@example.com")
        self.assertEqual(parsed_invite["events"][0]["sequence"], 1)
        self.assertEqual(parsed_invite["events"][0]["rrule"], "FREQ=WEEKLY;COUNT=3")
        self.assertEqual(parsed_invite["events"][0]["reminderMinutes"], 10)

        rsvp_ics = ical.build_rsvp_ics(
            parsed_invite["events"][0],
            attendee_email="dev@example.com",
            attendee_name="开发者",
            partstat="accepted",
        )
        parsed_rsvp = ical.parse_ics(rsvp_ics)
        self.assertEqual(parsed_rsvp["method"], "REPLY")
        self.assertEqual(parsed_rsvp["events"][0]["attendees"][0]["status"], "accepted")

        cancel_ics = ical.build_cancel_ics(event, sequence=2)
        parsed_cancel = ical.parse_ics(cancel_ics)
        self.assertEqual(parsed_cancel["method"], "CANCEL")
        self.assertEqual(parsed_cancel["events"][0]["status"], "cancelled")


class RruleAndSchedulingTests(unittest.TestCase):
    def test_expand_daily_with_interval_and_count(self):
        ev = {
            "id": "e1",
            "uid": "u1",
            "title": "Standup",
            "startAt": "2026-12-01T01:00:00Z",
            "endAt": "2026-12-01T01:30:00Z",
            "timezone": "Asia/Shanghai",
            "rrule": "FREQ=DAILY;INTERVAL=2;COUNT=4",
        }
        occs = ical.expand_event_occurrences(ev, "2026-12-01T00:00:00Z", "2026-12-31T00:00:00Z")
        self.assertEqual(
            [o["startAt"] for o in occs],
            [
                "2026-12-01T01:00:00Z",
                "2026-12-03T01:00:00Z",
                "2026-12-05T01:00:00Z",
                "2026-12-07T01:00:00Z",
            ],
        )

    def test_expand_weekly_byday_with_exdate_and_exception(self):
        # 2026-12-07 is Monday
        ev = {
            "id": "e_wk",
            "uid": "u_wk",
            "title": "MWF Sync",
            "startAt": "2026-12-07T02:00:00Z",
            "endAt": "2026-12-07T03:00:00Z",
            "timezone": "UTC",
            "rrule": "FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20261214T235959Z",
            "exdates": ["2026-12-09T02:00:00Z"],  # skip Wednesday
        }
        override = {
            "id": "e_wk_override",
            "uid": "u_wk",
            "title": "Moved Friday Sync",
            "startAt": "2026-12-11T05:00:00Z",
            "endAt": "2026-12-11T06:00:00Z",
            "recurrenceId": "2026-12-11T02:00:00Z",
        }
        occs = ical.expand_event_occurrences(
            ev,
            "2026-12-07T00:00:00Z",
            "2026-12-20T00:00:00Z",
            exceptions={"2026-12-11T02:00:00Z": override},
        )
        self.assertEqual(
            [(o["startAt"], o["title"]) for o in occs],
            [
                ("2026-12-07T02:00:00Z", "MWF Sync"),
                ("2026-12-11T05:00:00Z", "Moved Friday Sync"),
                ("2026-12-14T02:00:00Z", "MWF Sync"),
            ],
        )

    def test_expand_monthly_ordinal_byday_and_yearly(self):
        # 2nd Monday of each month starting 2026-12-01
        ev_month = {
            "id": "e_mo",
            "uid": "u_mo",
            "title": "Monthly Board",
            "startAt": "2026-12-14T02:00:00Z",
            "endAt": "2026-12-14T03:00:00Z",
            "timezone": "UTC",
            "rrule": "FREQ=MONTHLY;BYDAY=2MO;COUNT=3",
        }
        occs = ical.expand_event_occurrences(ev_month, "2026-12-01T00:00:00Z", "2027-04-01T00:00:00Z")
        self.assertEqual(
            [o["startAt"] for o in occs],
            [
                "2026-12-14T02:00:00Z",
                "2027-01-11T02:00:00Z",
                "2027-02-08T02:00:00Z",
            ],
        )

        ev_year = {
            "id": "e_yr",
            "uid": "u_yr",
            "title": "Annual Review",
            "startAt": "2026-06-15T00:00:00Z",
            "endAt": "2026-06-16T00:00:00Z",
            "allDay": True,
            "rrule": "FREQ=YEARLY;COUNT=3",
        }
        yr_occs = ical.expand_event_occurrences(ev_year, "2026-01-01T00:00:00Z", "2029-01-01T00:00:00Z")
        self.assertEqual(
            [o["startAt"] for o in yr_occs],
            ["2026-06-15T00:00:00Z", "2027-06-15T00:00:00Z", "2028-06-15T00:00:00Z"],
        )

    def test_detect_conflicts_and_find_free_slots(self):
        # 2026-12-14 (Monday), Asia/Shanghai (UTC+8):
        # Working hours 09:00-18:00 CST == 01:00Z-10:00Z
        events = [
            {
                "id": "busy1",
                "uid": "u1",
                "title": "Morning Sync",
                "startAt": "2026-12-14T02:00:00Z",  # 10:00 CST
                "endAt": "2026-12-14T03:00:00Z",    # 11:00 CST
                "status": "confirmed",
                "busyStatus": "busy",
            },
            {
                "id": "free1",
                "uid": "u2",
                "title": "Optional FYI",
                "startAt": "2026-12-14T02:30:00Z",
                "endAt": "2026-12-14T04:00:00Z",
                "status": "confirmed",
                "busyStatus": "free",
            },
            {
                "id": "cancelled1",
                "uid": "u3",
                "title": "Cancelled",
                "startAt": "2026-12-14T02:30:00Z",
                "endAt": "2026-12-14T04:00:00Z",
                "status": "cancelled",
                "busyStatus": "busy",
            },
            {
                "id": "busy2",
                "uid": "u4",
                "title": "Afternoon Review",
                "startAt": "2026-12-14T06:00:00Z",  # 14:00 CST
                "endAt": "2026-12-14T08:00:00Z",    # 16:00 CST
                "status": "confirmed",
                "busyStatus": "busy",
            },
        ]

        conflicts = ical.detect_conflicts(
            events, "2026-12-14T02:30:00Z", "2026-12-14T03:30:00Z"
        )
        self.assertEqual([c["id"] for c in conflicts], ["busy1"])

        excluded = ical.detect_conflicts(
            events,
            "2026-12-14T02:30:00Z",
            "2026-12-14T03:30:00Z",
            exclude_event_id="busy1",
        )
        self.assertEqual(excluded, [])

        fb = ical.find_free_slots(
            events,
            "2026-12-14T00:00:00Z",
            "2026-12-14T16:00:00Z",
            duration_minutes=60,
            work_start_hour=9,
            work_end_hour=18,
            tz_name="Asia/Shanghai",
        )
        self.assertEqual(len(fb["busy"]), 2)
        self.assertEqual(
            [(s["startAt"], s["endAt"]) for s in fb["freeSlots"]],
            [
                ("2026-12-14T01:00:00Z", "2026-12-14T02:00:00Z"),
                ("2026-12-14T03:00:00Z", "2026-12-14T06:00:00Z"),
                ("2026-12-14T08:00:00Z", "2026-12-14T10:00:00Z"),
            ],
        )


if __name__ == "__main__":
    unittest.main()
