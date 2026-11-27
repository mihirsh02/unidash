"""Budgets for the paths a person waits on.

Not a benchmark. A benchmark answers "how fast is this?", which on a laptop
that is also running Prometheus, PostgreSQL and a browser is a question with
no stable answer. These answer "has something become *orders of magnitude*
slower?", which is the failure worth catching automatically: an N+1 query
added to the list route, a hash cost set by a typo, a cache that stopped
caching.

So the budgets are deliberately loose - several times the observed figure -
and the assertions are on the median of a handful of runs rather than on any
single one. A test that fails because the machine was busy teaches people to
ignore failures, which costs more than the test saves.

The real measurement tool is tools/loadtest.py, which drives a running
instance with concurrency and reports percentiles. This file is the tripwire.
"""

from __future__ import annotations

import statistics
import time
import unittest

from fastapi.testclient import TestClient

from tests import _env  # noqa: F401

from app import ratelimit
from app.main import app


def _median_ms(call, runs: int = 5) -> float:
    timings = []
    for _ in range(runs):
        started = time.perf_counter()
        call()
        timings.append((time.perf_counter() - started) * 1000)
    return statistics.median(timings)


class EndpointBudgetTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(app, base_url="http://testserver")
        cls.client.post(
            "/api/auth/login", json={"username": "alice", "password": "wonderland"}
        )

    def setUp(self):
        ratelimit.reset()

    def test_health_is_fast(self):
        """A probe hits this every few seconds; it must not touch real work."""
        ms = _median_ms(lambda: self.client.get("/api/health"))
        self.assertLess(ms, 250, f"/api/health median {ms:.0f}ms")

    def test_listing_the_inventory_is_fast(self):
        ms = _median_ms(lambda: self.client.get("/api/servers"))
        self.assertLess(ms, 250, f"/api/servers median {ms:.0f}ms")

    def test_the_session_check_is_fast(self):
        """Called on every interaction, so it must not verify a password."""
        ms = _median_ms(lambda: self.client.get("/api/auth/session"))
        self.assertLess(ms, 150, f"/api/auth/session median {ms:.0f}ms")

    def test_listing_does_not_get_slower_with_more_servers(self):
        """A crude N+1 detector: ten times the rows must not cost ten times
        the wall clock. It would if the route queried per server."""
        created = []
        try:
            baseline = _median_ms(lambda: self.client.get("/api/servers"))
            for i in range(30):
                r = self.client.post(
                    "/api/servers",
                    json={
                        "name": f"perf-{i}",
                        "addresses": [f"10.50.{i // 250}.{i % 250 + 1}"],
                        "os": "linux",
                    },
                )
                if r.status_code == 201:
                    created.append(r.json()["id"])
            loaded = _median_ms(lambda: self.client.get("/api/servers"))
            # Generous: the point is a change of shape, not of constant.
            self.assertLess(
                loaded,
                max(baseline * 8, 400),
                f"listing went from {baseline:.0f}ms to {loaded:.0f}ms with "
                f"{len(created)} more servers",
            )
        finally:
            for server_id in created:
                self.client.delete(f"/api/servers/{server_id}?purge=true")


class HashingCostTests(unittest.TestCase):
    """argon2id is meant to be slow. Both directions are a bug.

    Measured with the PRODUCTION cost - the settings' own defaults - not with
    the reduced cost this suite runs under (tests/_env.py), which exists to
    keep the suite fast and would make the first test meaningless.
    """

    def _production_hash_ms(self) -> float:
        import argon2

        from app import settings

        default = {s.name: int(s.default) for s in settings.REGISTRY
                   if s.name in ("UNIDASH_ARGON2_MEMORY_KIB", "UNIDASH_ARGON2_TIME_COST", "UNIDASH_ARGON2_PARALLELISM")}
        hasher = argon2.PasswordHasher(
            time_cost=default["UNIDASH_ARGON2_TIME_COST"],
            memory_cost=default["UNIDASH_ARGON2_MEMORY_KIB"],
            parallelism=default["UNIDASH_ARGON2_PARALLELISM"],
        )
        started = time.perf_counter()
        hasher.hash("a password to hash")
        return (time.perf_counter() - started) * 1000

    def test_a_hash_is_slow_enough_to_be_worth_something(self):
        ms = self._production_hash_ms()
        self.assertGreater(ms, 5, f"hashing took {ms:.0f}ms - the cost parameters look wrong")

    def test_a_hash_is_fast_enough_to_sign_in_with(self):
        ms = self._production_hash_ms()
        self.assertLess(ms, 2000, f"hashing took {ms:.0f}ms - sign-in would feel broken")


if __name__ == "__main__":
    unittest.main()
