"""The request ceiling, and the two things it must never do.

It must not throttle a probe (an orchestrator restarting the service because
/api/health returned 429 is a self-inflicted outage), and it must not let one
client's budget affect another's.
"""

from __future__ import annotations

import unittest
from unittest import mock

from tests import _env  # noqa: F401
from tests._helpers import make_request

from app import ratelimit


def _request(path="/api/servers", method="GET", client="10.0.0.1"):
    r = make_request(client=client)
    r.scope["path"] = path
    r.scope["method"] = method
    return r


class LimitTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()

    def tearDown(self):
        ratelimit.reset()

    def test_reads_are_allowed_up_to_the_limit_then_refused(self):
        with mock.patch.object(ratelimit, "READ_LIMIT", 3):
            for _ in range(3):
                allowed, _, _ = ratelimit.check(_request())
                self.assertTrue(allowed)
            allowed, remaining, retry_after = ratelimit.check(_request())
            self.assertFalse(allowed)
            self.assertEqual(remaining, 0)
            self.assertGreater(retry_after, 0)

    def test_writes_have_their_own_smaller_budget(self):
        """Spending the read budget must leave a write possible."""
        with mock.patch.object(ratelimit, "READ_LIMIT", 2), \
             mock.patch.object(ratelimit, "WRITE_LIMIT", 1):
            for _ in range(2):
                ratelimit.check(_request())
            self.assertFalse(ratelimit.check(_request())[0])
            self.assertTrue(ratelimit.check(_request(method="POST"))[0])

    def test_the_prometheus_batch_is_a_read_although_it_is_a_post(self):
        """A dashboard refreshing its panels must not spend the write budget
        an operator needs to fix something."""
        with mock.patch.object(ratelimit, "READ_LIMIT", 100),              mock.patch.object(ratelimit, "WRITE_LIMIT", 1):
            for _ in range(5):
                self.assertTrue(ratelimit.check(_request("/api/prom/batch", method="POST"))[0])
            self.assertTrue(ratelimit.check(_request(method="POST"))[0])
            self.assertFalse(ratelimit.check(_request(method="POST"))[0])

    def test_a_batch_costs_one_read_per_query(self):
        """Counted once, a 32-query batch let a client run 32x the read limit."""
        with mock.patch.object(ratelimit, "READ_LIMIT", 10):
            req = _request("/api/prom/batch", method="POST")
            self.assertTrue(ratelimit.check(req)[0])  # the request itself
            self.assertTrue(ratelimit.charge_reads(req, 9))  # the other nine queries
            self.assertFalse(ratelimit.charge_reads(req, 1), "an eleventh read went through")

    def test_one_client_cannot_exhaust_another(self):
        with mock.patch.object(ratelimit, "READ_LIMIT", 2):
            for _ in range(3):
                ratelimit.check(_request(client="10.0.0.1"))
            self.assertTrue(ratelimit.check(_request(client="10.0.0.2"))[0])

    def test_health_and_metrics_are_never_throttled(self):
        """A probe that gets a 429 turns a busy minute into a restart loop."""
        with mock.patch.object(ratelimit, "READ_LIMIT", 1):
            for path in ("/api/health", "/api/metrics"):
                for _ in range(10):
                    allowed, _, _ = ratelimit.check(_request(path=path))
                    self.assertTrue(allowed, path)

    def test_agents_behind_one_address_are_not_throttled_per_ip(self):
        with mock.patch.object(ratelimit, "WRITE_LIMIT", 1), mock.patch.object(ratelimit, "READ_LIMIT", 1):
            for path, method in (("/api/agent/announce", "POST"), ("/api/agent/servers/s1/activity", "POST"),
                                 ("/api/agent/updates/stable/manifest.txt", "GET")):
                for _ in range(5):
                    self.assertTrue(ratelimit.check(_request(path=path, method=method))[0], path)
            self.assertTrue(ratelimit.check(_request(path="/api/agent/enrolment-codes", method="POST"))[0])
            self.assertFalse(ratelimit.check(_request(path="/api/agent/enrolment-codes", method="POST"))[0],
                             "the admin's enrolment codes are still counted")

    def test_a_refused_request_is_not_counted_again(self):
        """Hammering after a 429 must not extend the penalty indefinitely."""
        with mock.patch.object(ratelimit, "READ_LIMIT", 1):
            ratelimit.check(_request())
            first = ratelimit.check(_request())[2]
            for _ in range(20):
                ratelimit.check(_request())
            self.assertLessEqual(ratelimit.check(_request())[2], first)

    def test_the_window_expires(self):
        with mock.patch.object(ratelimit, "READ_LIMIT", 1), \
             mock.patch.object(ratelimit, "WINDOW_SECONDS", 60):
            self.assertTrue(ratelimit.check(_request())[0])
            self.assertFalse(ratelimit.check(_request())[0])
            # Move the bucket's start back past the window.
            for bucket in ratelimit._clients.values():
                bucket.started -= 61
            self.assertTrue(ratelimit.check(_request())[0])

    def test_disabled_allows_everything(self):
        with mock.patch.object(ratelimit, "ENABLED", False), \
             mock.patch.object(ratelimit, "READ_LIMIT", 1):
            for _ in range(50):
                self.assertTrue(ratelimit.check(_request())[0])

    def test_a_zero_limit_disables_that_bucket_rather_than_blocking(self):
        """0 must mean "no ceiling", never "refuse everything"."""
        with mock.patch.object(ratelimit, "READ_LIMIT", 0):
            for _ in range(20):
                self.assertTrue(ratelimit.check(_request())[0])

    def test_the_client_table_is_bounded(self):
        with mock.patch.object(ratelimit, "MAX_CLIENTS", 5):
            for i in range(50):
                ratelimit.check(_request(client=f"10.1.0.{i}"))
            self.assertLessEqual(len(ratelimit._clients), 5)


if __name__ == "__main__":
    unittest.main()
