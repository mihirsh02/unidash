"""The Alertmanager client (app/alertmanager.py): every way a call can fail
comes out as one of its two errors, never as whatever urllib raised.

Unavailable is what the routes turn into a 503 and what the background
passes (acks.prune_once) wait out; NotFound is only "no such silence". A
failure that escaped as anything else was a 500 on a silence route, or a
pass that crashed instead of waiting.
"""

from __future__ import annotations

import http.client
import io
import unittest
import urllib.error
from unittest import mock

from tests import _env  # noqa: F401

from app import alertmanager


class CallFailureTests(unittest.TestCase):
    def call_with(self, error):
        with mock.patch.object(alertmanager.urllib.request, "urlopen", side_effect=error):
            return alertmanager._call("GET", "/api/v2/silences")

    def test_a_connection_cut_mid_answer_is_unavailable(self):
        for error in (http.client.IncompleteRead(b"[{"), http.client.BadStatusLine("garbage"),
                      http.client.RemoteDisconnected("gone"), ConnectionResetError(104, "reset"),
                      urllib.error.URLError("refused"), TimeoutError()):
            with self.subTest(error=type(error).__name__), self.assertRaises(alertmanager.Unavailable):
                self.call_with(error)

    def test_a_missing_silence_is_not_found(self):
        missing = urllib.error.HTTPError("http://am/api/v2/silence/x", 404, "Not Found", {}, io.BytesIO(b""))
        with self.assertRaises(alertmanager.NotFound):
            self.call_with(missing)

    def test_a_missing_list_endpoint_is_unavailable_not_not_found(self):
        """acks.prune_once waits out Unavailable; a NotFound from the alert
        list would have crashed its pass instead."""
        for read in (alertmanager.alerts, alertmanager.silences, alertmanager.firing):
            missing = urllib.error.HTTPError("http://am/api/v2/x", 404, "Not Found", {}, io.BytesIO(b""))
            with self.subTest(read=read.__name__), \
                 mock.patch.object(alertmanager.urllib.request, "urlopen", side_effect=missing), \
                 self.assertRaises(alertmanager.Unavailable):
                read()

    def test_a_refusal_says_its_status_and_what_alertmanager_said(self):
        refused = urllib.error.HTTPError("http://am/api/v2/silences", 400, "Bad Request", {},
                                         io.BytesIO(b"bad matcher\n"))
        with self.assertRaises(alertmanager.Unavailable) as caught:
            self.call_with(refused)
        self.assertEqual(str(caught.exception), "Alertmanager refused the request (HTTP 400): bad matcher")
        unreadable = urllib.error.HTTPError("http://am/api/v2/silences", 500, "Error", {}, None)
        with mock.patch.object(unreadable, "read", side_effect=OSError("reset")), \
             self.assertRaises(alertmanager.Unavailable) as caught:
            self.call_with(unreadable)
        self.assertEqual(str(caught.exception), "Alertmanager refused the request (HTTP 500)")


class AnswerTests(unittest.TestCase):
    def answer(self, raw: bytes):
        response = mock.MagicMock()
        response.__enter__.return_value.read.return_value = raw
        with mock.patch.object(alertmanager.urllib.request, "urlopen", return_value=response):
            return alertmanager._call("GET", "/api/v2/silences")

    def test_an_empty_answer_is_none_and_one_that_is_not_json_is_unavailable(self):
        self.assertIsNone(self.answer(b""))
        self.assertEqual(self.answer(b'[{"id": "s1"}]'), [{"id": "s1"}])
        for raw in (b"<html>proxy error</html>", b"\xff\xfe"):
            with self.subTest(raw=raw), self.assertRaises(alertmanager.Unavailable):
                self.answer(raw)

    def test_a_time_that_cannot_be_read_is_none(self):
        self.assertIsNone(alertmanager.parse_time("yesterday"))
        self.assertEqual(alertmanager.parse_time("2026-10-01T00:00:00Z").isoformat(), "2026-10-01T00:00:00+00:00")

    def test_lists_of_an_unexpected_shape_are_unavailable_and_stray_entries_are_dropped(self):
        for read in (alertmanager.alerts, alertmanager.silences):
            with self.subTest(read=read.__name__):
                with mock.patch.object(alertmanager, "_call", return_value={"oops": 1}), \
                     self.assertRaises(alertmanager.Unavailable):
                    read()
                with mock.patch.object(alertmanager, "_call", return_value=[{"id": "a"}, "junk"]):
                    self.assertEqual(read(), [{"id": "a"}])

    def test_an_alert_whose_end_has_passed_is_not_firing(self):
        listed = [{"id": "ended", "endsAt": "2026-10-01T00:00:00Z"},
                  {"id": "going", "endsAt": "2026-10-01T02:00:00Z"},
                  {"id": "no-end", "endsAt": "0001-01-01T00:00:00Z"}]
        now = alertmanager.parse_time("2026-10-01T01:00:00Z")
        with mock.patch.object(alertmanager, "_call", return_value=listed):
            self.assertEqual([a["id"] for a in alertmanager.firing(now)], ["going", "no-end"])

    def test_a_silence_answer_without_its_id_or_shape_is_unavailable(self):
        with mock.patch.object(alertmanager, "_call", return_value=[]), self.assertRaises(alertmanager.Unavailable):
            alertmanager.get_silence("s1")
        ends = alertmanager.parse_time("2026-10-01T01:00:00Z")
        with mock.patch.object(alertmanager, "_call", return_value={}), self.assertRaises(alertmanager.Unavailable):
            alertmanager.create_silence([{"name": "alertname", "value": "X"}], ends_at=ends,
                                        created_by="alice", comment="maintenance")
        with mock.patch.object(alertmanager, "_call", return_value={"silenceID": 42}) as call:
            self.assertEqual(alertmanager.create_silence([{"name": "alertname", "value": "X"}], ends_at=ends,
                                                         created_by="alice", comment="maintenance"), "42")
        sent = call.call_args.args[2]
        self.assertEqual(sent["endsAt"], "2026-10-01T01:00:00Z")
        self.assertEqual(sent["matchers"], [{"name": "alertname", "value": "X", "isRegex": False, "isEqual": True}])


if __name__ == "__main__":
    unittest.main()
