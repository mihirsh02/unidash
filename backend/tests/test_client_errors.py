"""Errors reported from people's browsers (app/api/client_errors.py).

Over HTTP, because the gate, the body's limits and the 429 are all decided in
the layers a unit test of the function would skip - plus the token buckets on
their own, against a clock the test holds, which is the only way to say what
happens a minute later without waiting a minute.
"""

from __future__ import annotations

import dataclasses
import logging
import typing
import unittest
import uuid
from unittest import mock

from fastapi.testclient import TestClient

from tests import _env  # noqa: F401

from app import auth, ratelimit
from app import observability as obs
from app.api import client_errors
from app.api.client_errors import ClientErrorReport, TokenBuckets
from app.main import app

VIEWER_PASSWORD = "A-Good-Password7!"


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


def signed_in(user: str = "alice", password: str = "wonderland") -> TestClient:
    c = client()
    r = c.post("/api/auth/login", json={"username": user, "password": password})
    assert r.status_code == 200, r.text
    return c


def report(**overrides) -> dict:
    body = {
        "message": "Cannot read properties of undefined (reading 'value')",
        "stack": "TypeError: Cannot read properties of undefined\n    at UpdatesPanel (https://unidash/assets/Dashboard-x.js:1:2)",
        "source": "Updates",
        "page": "#/server/web-01",
        "version": "BPto9Yer",
        "kind": "render",
    }
    body.update(overrides)
    return {k: v for k, v in body.items() if v is not None}


def counted(kind: str) -> float:
    return obs.CLIENT_ERRORS.labels(kind=kind)._value.get()


class _Base(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        client_errors.reset()
        auth._failures.clear()
        self.admin = signed_in()


class ReportTests(_Base):
    def test_a_report_is_accepted_counted_logged_and_kept(self):
        before = counted("render")
        with self.assertLogs("unidash.client", level="DEBUG") as logs:
            r = self.admin.post("/api/client-errors", json=report())
        self.assertEqual(r.status_code, 204, r.text)
        self.assertEqual(counted("render"), before + 1)

        warnings = [rec for rec in logs.records if rec.levelno == logging.WARNING]
        self.assertEqual(len(warnings), 1, "one warning line per report")
        line = warnings[0].getMessage()
        self.assertIn("#/server/web-01", line)
        self.assertIn("Cannot read properties of undefined (reading 'value')", line)
        self.assertIn("alice", line)
        # The stack is for whoever turns debug on, not for every log reader.
        self.assertNotIn("UpdatesPanel", line)
        debug = [rec.getMessage() for rec in logs.records if rec.levelno == logging.DEBUG]
        self.assertTrue(any("UpdatesPanel" in m for m in debug), debug)

        entries = self.admin.get("/api/client-errors").json()["entries"]
        self.assertEqual(len(entries), 1)
        entry = entries[0]
        self.assertEqual(entry["kind"], "render")
        self.assertEqual(entry["page"], "#/server/web-01")
        self.assertEqual(entry["source"], "Updates")
        self.assertEqual(entry["version"], "BPto9Yer")
        self.assertEqual(entry["user"], "alice")
        self.assertIn("\n    at UpdatesPanel", entry["stack"])
        self.assertTrue(entry["at"].endswith("+00:00"))

    def test_each_kind_has_its_own_series(self):
        for kind in obs.CLIENT_ERROR_KINDS:
            before = counted(kind)
            self.assertEqual(self.admin.post("/api/client-errors", json=report(kind=kind)).status_code, 204)
            self.assertEqual(counted(kind), before + 1, kind)

    def test_the_kinds_the_route_takes_are_the_kinds_the_counter_starts_with(self):
        allowed = typing.get_args(ClientErrorReport.model_fields["kind"].annotation)
        self.assertEqual(tuple(allowed), obs.CLIENT_ERROR_KINDS)
        payload, _ = obs.render_metrics()
        for kind in obs.CLIENT_ERROR_KINDS:
            self.assertIn(f'unidash_client_errors_total{{kind="{kind}"}}', payload.decode())

    def test_stack_and_source_are_optional(self):
        r = self.admin.post("/api/client-errors", json=report(stack=None, source=None, kind="rejection"))
        self.assertEqual(r.status_code, 204, r.text)
        entry = self.admin.get("/api/client-errors").json()["entries"][0]
        self.assertIsNone(entry["stack"])
        self.assertIsNone(entry["source"])

    def test_the_ring_keeps_the_last_fifty_newest_first(self):
        with mock.patch.object(client_errors, "buckets", TokenBuckets(1000, 1000)):
            for i in range(client_errors.RING_SIZE + 5):
                r = self.admin.post("/api/client-errors", json=report(message=f"error {i}"))
                self.assertEqual(r.status_code, 204, r.text)
        body = self.admin.get("/api/client-errors").json()
        messages = [e["message"] for e in body["entries"]]
        self.assertEqual(len(messages), client_errors.RING_SIZE)
        self.assertEqual(body["kept"], client_errors.RING_SIZE)
        self.assertEqual(messages[0], f"error {client_errors.RING_SIZE + 4}")
        self.assertEqual(messages[-1], "error 5")


class LimitTests(_Base):
    def refused(self, **overrides):
        before = sum(counted(k) for k in obs.CLIENT_ERROR_KINDS)
        r = self.admin.post("/api/client-errors", json=report(**overrides))
        self.assertEqual(r.status_code, 422, f"{overrides} -> {r.status_code} {r.text[:200]}")
        self.assertEqual(sum(counted(k) for k in obs.CLIENT_ERROR_KINDS), before, "a refusal is not counted")
        self.assertEqual(self.admin.get("/api/client-errors").json()["entries"], [])

    def test_each_field_has_its_length(self):
        for field, limit in (("message", 500), ("stack", 4000), ("source", 200), ("page", 200), ("version", 64)):
            with self.subTest(field=field):
                self.refused(**{field: "x" * (limit + 1)})
                client_errors.reset()
                r = self.admin.post("/api/client-errors", json=report(**{field: "x" * limit}))
                self.assertEqual(r.status_code, 204, f"{field} at its limit: {r.text[:200]}")
                client_errors.reset()

    def test_control_characters_are_refused(self):
        for field in ("message", "source", "page", "version"):
            for bad in ("a\nb", "a\x00b", "a\x1b[31mb", "a\rb"):
                with self.subTest(field=field, value=bad):
                    self.refused(**{field: bad})

    def test_a_stack_keeps_its_newlines_and_nothing_else(self):
        for bad in ("at a\tat b", "at a\r\nat b", "at a\x00", "at a\x07"):
            with self.subTest(value=bad):
                self.refused(stack=bad)
        r = self.admin.post("/api/client-errors", json=report(stack="Error\n    at a\n    at b"))
        self.assertEqual(r.status_code, 204, r.text)

    def test_blank_and_unknown_are_refused(self):
        self.refused(message="   ")
        self.refused(page="")
        self.refused(kind="network")
        self.refused(kind=None)
        self.refused(version=None)
        self.refused(extra="field")


class GateTests(_Base):
    def viewer(self) -> TestClient:
        name = f"ce-viewer-{uuid.uuid4().hex[:8]}"
        made = self.admin.post("/api/users", json={
            "username": name, "password": VIEWER_PASSWORD, "role": "viewer", "all_domains": True,
        })
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/users/{name}")
        return signed_in(name, VIEWER_PASSWORD)

    def test_a_viewer_may_report_but_not_read_them_back(self):
        v = self.viewer()
        self.assertEqual(v.post("/api/client-errors", json=report()).status_code, 204)
        self.assertEqual(v.get("/api/client-errors").status_code, 403)
        entry = self.admin.get("/api/client-errors").json()["entries"][0]
        self.assertTrue(entry["user"].startswith("ce-viewer-"))

    def test_the_list_is_refused_to_a_stranger(self):
        self.assertIn(client().get("/api/client-errors").status_code, (401, 403))

    def test_a_stranger_may_report_only_where_reads_are_open(self):
        # The suite runs with UNIDASH_PROTECT_READS=0: reads are open, and so
        # is this.
        r = client().post("/api/client-errors", json=report())
        self.assertEqual(r.status_code, 204, r.text)
        self.assertIsNone(self.admin.get("/api/client-errors").json()["entries"][0]["user"])
        # With reads protected, as production runs, a signed-out page is
        # refused like any other read.
        with mock.patch.object(auth, "config", dataclasses.replace(auth.config, protect_reads=True)):
            r = client().post("/api/client-errors", json=report())
        self.assertEqual(r.status_code, 401, r.text)


class RateTests(_Base):
    def test_past_ten_a_minute_the_answer_is_429_and_nothing_is_counted(self):
        for _ in range(client_errors.RATE_PER_CLIENT):
            self.assertEqual(self.admin.post("/api/client-errors", json=report()).status_code, 204)
        before = counted("render")
        with self.assertNoLogs("unidash.client", level="WARNING"):
            r = self.admin.post("/api/client-errors", json=report())
        self.assertEqual(r.status_code, 429)
        self.assertGreaterEqual(int(r.headers["Retry-After"]), 1)
        self.assertEqual(counted("render"), before)
        self.assertEqual(len(self.admin.get("/api/client-errors").json()["entries"]),
                         client_errors.RATE_PER_CLIENT)

    def test_reports_do_not_spend_the_write_budget(self):
        self.assertIn("/api/client-errors", ratelimit.READ_POSTS)


class TokenBucketTests(unittest.TestCase):
    def setUp(self):
        self.now = 1000.0
        self.b = TokenBuckets(10, 100, clock=lambda: self.now)

    def test_ten_from_one_client_then_one_more_every_six_seconds(self):
        self.assertTrue(all(self.b.take("a")[0] for _ in range(10)))
        allowed, retry = self.b.take("a")
        self.assertFalse(allowed)
        self.assertEqual(retry, 6)
        self.now += 6
        self.assertTrue(self.b.take("a")[0])
        self.assertFalse(self.b.take("a")[0])

    def test_another_client_has_its_own_allowance(self):
        for _ in range(10):
            self.b.take("a")
        self.assertFalse(self.b.take("a")[0])
        self.assertTrue(self.b.take("b")[0])

    def test_a_hundred_a_minute_from_everyone(self):
        taken = sum(self.b.take(f"client-{i}")[0] for i in range(20) for _ in range(10))
        self.assertEqual(taken, 100)
        self.assertFalse(self.b.take("fresh")[0])
        self.now += 60
        self.assertTrue(self.b.take("fresh")[0])

    def test_a_refusal_by_the_overall_limit_costs_the_client_nothing(self):
        for i in range(100):
            self.b.take(f"c{i}")
        self.assertFalse(self.b.take("late")[0])
        self.assertEqual(self.b._clients["late"].tokens, 10)
        self.now += 0.7  # one overall token back
        self.assertTrue(self.b.take("late")[0])

    def test_the_table_of_clients_is_bounded(self):
        with mock.patch.object(client_errors, "MAX_CLIENTS", 3):
            b = TokenBuckets(2, 1000, clock=lambda: self.now)
            for key in ("a", "b", "c"):
                b.take(key)
                b.take(key)
            # Full of drained buckets: newcomers share one.
            self.assertTrue(b.take("d")[0])
            self.assertTrue(b.take("e")[0])
            self.assertFalse(b.take("f")[0])
            self.assertLessEqual(len(b._clients), 4)
            # Once they have refilled they are dropped to make room.
            self.now += 60
            self.assertTrue(b.take("g")[0])
            self.assertIn("g", b._clients)


if __name__ == "__main__":
    unittest.main()
