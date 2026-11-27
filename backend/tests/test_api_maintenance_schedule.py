"""The time helpers under the maintenance windows (app/maintenance_schedule.py):
which zone a window is read in, and which stored times are times at all."""

from __future__ import annotations

import os
import unittest
from datetime import datetime, timezone
from unittest import mock
from zoneinfo import ZoneInfo

from tests import _env  # noqa: F401

from app import maintenance_schedule as ms


class ZoneTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(ms, "_WARNED_ZONES", set())
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_tz_is_the_ops_zone_and_an_unknown_one_is_utc_said_once(self):
        with mock.patch.dict(os.environ, {"TZ": ":Asia/Kolkata"}):
            self.assertEqual(ms.ops_zone(), ZoneInfo("Asia/Kolkata"))
        with mock.patch.dict(os.environ, {"TZ": "Venus/Maxwell_Montes"}):
            with self.assertLogs(ms.log, "WARNING") as logged:
                self.assertEqual(ms.ops_zone(), ZoneInfo("UTC"))
                self.assertEqual(ms.ops_zone(), ZoneInfo("UTC"))
        self.assertEqual(len(logged.output), 1)

    def test_a_window_s_own_zone_wins_and_a_bad_one_falls_back(self):
        with mock.patch.dict(os.environ, {"TZ": "Europe/London"}):
            self.assertEqual(ms._zone("Asia/Tokyo"), ZoneInfo("Asia/Tokyo"))
            self.assertEqual(ms._zone(None), ZoneInfo("Europe/London"))
            self.assertEqual(ms._zone("Nowhere/At_All"), ZoneInfo("Europe/London"))


class ParseTests(unittest.TestCase):
    def test_a_stored_time_is_read_and_anything_else_is_none(self):
        at = datetime(2026, 10, 1, 9, 30, tzinfo=timezone.utc)
        self.assertIs(ms._parse(at), at)
        self.assertEqual(ms._parse("2026-10-01T09:30:00Z"), at)
        self.assertIsNone(ms._parse(""))
        self.assertIsNone(ms._parse("next tuesday"))

    def test_times_are_written_in_utc_and_nothing_stays_nothing(self):
        at = datetime(2026, 10, 1, 15, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
        self.assertEqual(ms._iso(at), "2026-10-01T09:30:00+00:00")
        self.assertIsNone(ms._iso(None))
