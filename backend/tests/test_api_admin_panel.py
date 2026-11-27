"""The admin panel's routes when what they read is missing or broken
(app/api/admin_panel.py): Prometheus, the scheduler's status file, the
control service and the database each failing on their own."""

from __future__ import annotations

import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from tests import _env
from tests.test_admin_panel import client

from app import observability as obs
from app import ratelimit
from app.api import admin_panel
from app.db import db


def vector(*rows):
    return {"status": "success", "data": {"result": [{"metric": m, "value": [0, str(v)]} for m, v in rows]}}


class ServicesTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        db.execute("DELETE FROM app_state WHERE key = 'control'")
        self.admin = client()
        self.assertEqual(self.admin.post("/api/auth/login", json={"username": "alice", "password": "wonderland"}).status_code, 200)
        self.status = Path(tempfile.mkdtemp(dir=_env.TMP)) / "status.json"
        patcher = mock.patch.object(obs, "OPS_STATUS_FILE", str(self.status))
        patcher.start()
        self.addCleanup(patcher.stop)

    def services(self, answer):
        with mock.patch.object(admin_panel.prom, "query", **answer):
            body = self.admin.get("/api/admin/services").json()
        return {s["name"]: (s["state"], s["detail"]) for s in body["services"]}

    def test_without_prometheus_what_it_scrapes_is_unknown(self):
        for answer in ({"return_value": {"status": "error", "error": "down"}},
                       {"side_effect": OSError("connection refused")}):
            with self.subTest(answer=answer):
                by = self.services(answer)
                self.assertEqual(by["prometheus"], ("down", "not answering"))
                self.assertEqual(by["alertmanager"][0], "unknown")
                self.assertIn("Prometheus is not answering", by["alertmanager"][1])

    def test_a_scraped_job_is_up_or_down_by_its_series_and_an_unscraped_one_is_unknown(self):
        by = self.services({"return_value": vector(({"job": "alertmanager"}, 1), ({"job": "snmp_exporter"}, 0))})
        self.assertEqual(by["prometheus"], ("up", "answering queries"))
        self.assertEqual(by["alertmanager"], ("up", "scraped"))
        self.assertEqual(by["snmp-exporter"], ("down", "Prometheus cannot scrape it"))
        self.assertEqual(by["events"], ("unknown", "not scraped"))

    def test_the_scheduler_is_judged_by_its_heartbeat(self):
        by = self.services({"return_value": vector()})
        self.assertEqual(by["scheduler"], ("unknown", "no status file"))
        for age, state in ((10, "up"), (admin_panel.HEARTBEAT_STALE_SECONDS + 50, "down")):
            self.status.write_text(json.dumps({"version": 1, "jobs": {}, "heartbeat": time.time() - age}),
                                   encoding="utf-8")
            with self.subTest(age=age):
                got_state, detail = self.services({"return_value": vector()})["scheduler"]
                self.assertEqual(got_state, state)
                self.assertTrue(detail.startswith("heartbeat "))

    def test_a_control_service_that_never_reported_is_unknown(self):
        self.assertEqual(self.services({"return_value": vector()})["control"], ("unknown", "has never reported"))

    def test_an_unreadable_database_lists_no_requests_and_no_control_service(self):
        with mock.patch.object(admin_panel.db, "query", side_effect=RuntimeError("database down")):
            by = self.services({"return_value": vector()})
            body = self.admin.get("/api/admin/storage").json()
        self.assertEqual(by["control"], ("unknown", "has never reported"))
        self.assertEqual(body["requests"], [])

    def test_nothing_can_be_asked_while_the_database_is_unreachable(self):
        with mock.patch.object(admin_panel.db, "available", return_value=False):
            r = self.admin.post("/api/admin/backups")
        self.assertEqual(r.status_code, 503)
        self.assertIn("database is unreachable", r.json()["detail"])


class ReadingTests(unittest.TestCase):
    def test_a_sum_is_none_when_prometheus_has_no_answer(self):
        with mock.patch.object(admin_panel.prom, "query", return_value=vector(({}, 2), ({}, 3.5))):
            self.assertEqual(admin_panel._scalar("x"), 5.5)
        for answer in ({"return_value": vector()}, {"return_value": {"status": "error"}},
                       {"side_effect": OSError("refused")}):
            with self.subTest(answer=answer), mock.patch.object(admin_panel.prom, "query", **answer):
                self.assertIsNone(admin_panel._scalar("x"))


if __name__ == "__main__":
    unittest.main()
