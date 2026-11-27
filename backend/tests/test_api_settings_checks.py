"""What each per-setting check in app/settings.py accepts and refuses."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests import _env  # noqa: F401

from app import settings


class CheckTests(unittest.TestCase):
    def test_a_positive_number_must_be_a_number_above_zero(self):
        self.assertIsNone(settings._positive("0.5"))
        self.assertEqual(settings._positive("0"), "must be greater than zero")
        self.assertEqual(settings._positive("soon"), "must be a number")

    def test_audit_and_event_days_are_whole_and_held_to_thirty(self):
        for check in (settings._audit_days, settings._event_days):
            with self.subTest(check=check.__name__):
                self.assertIsNone(check("30"))
                self.assertEqual(check("1.5"), "must be a whole number of days")
                self.assertIn("is held to 30", check("31"))
                self.assertIn("is held to 30", check("0"))

    def test_a_count_cannot_be_negative_or_fractional(self):
        self.assertIsNone(settings._not_negative("0"))
        self.assertEqual(settings._not_negative("-1"), "cannot be negative")
        self.assertEqual(settings._not_negative("two"), "must be a whole number")

    def test_a_choice_is_matched_without_regard_to_case(self):
        check = settings._one_of("debug", "info")
        self.assertIsNone(check("INFO"))
        self.assertEqual(check("chatty"), "must be one of debug, info")

    def test_a_switch_takes_the_usual_spellings_and_nothing_else(self):
        self.assertIsNone(settings._boolish(" Yes "))
        self.assertIsNone(settings._boolish("off"))
        self.assertIn("must be 1/true/yes/on", settings._boolish("maybe"))

    def test_a_url_must_be_http_or_https(self):
        self.assertIsNone(settings._http_url("https://cliq.example"))
        self.assertEqual(settings._http_url("ftp://cliq.example"), "must start with http:// or https://")

    def test_a_file_path_needs_a_parent_that_exists_and_can_be_written(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIsNone(settings._writable_parent(os.path.join(tmp, "servers.json")))
            self.assertIn("does not exist", settings._writable_parent(os.path.join(tmp, "missing", "servers.json")))
            with mock.patch.object(settings.os, "access", return_value=False):
                self.assertIn("is not writable", settings._writable_parent(os.path.join(tmp, "servers.json")))

    def test_a_directory_must_exist_and_be_writable(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIsNone(settings._existing_dir(tmp))
            self.assertEqual(settings._existing_dir(os.path.join(tmp, "missing")), "is not a directory that exists")
            with mock.patch.object(settings.os, "access", return_value=False):
                self.assertEqual(settings._existing_dir(tmp), "is not writable")

    def test_a_time_of_day_is_hours_and_minutes_in_range(self):
        self.assertIsNone(settings._hhmm(" 09:30 "))
        self.assertEqual(settings._hhmm("24:00"), "must be a time of day as HH:MM")
        self.assertEqual(settings._hhmm("9am"), "must be a time of day as HH:MM")

    def test_a_report_day_is_one_every_month_has(self):
        self.assertIsNone(settings._day_of_month("28"))
        self.assertIn("every month has those", settings._day_of_month("29"))
        self.assertEqual(settings._day_of_month("first"), "must be a day of the month, 1 to 28")

    def test_a_file_must_exist(self):
        self.assertIsNone(settings._readable_file(__file__))
        self.assertEqual(settings._readable_file(str(Path(__file__).with_suffix(".missing"))),
                         "is not a file that exists")
