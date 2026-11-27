"""UniDash watching itself: the metrics Prometheus scrapes from the API.

Prometheus runs in its own container, so it reaches /api/metrics with a
bearer token rather than over loopback; the backup scheduler's status file
becomes metrics so an alert fires when backups stop; and a Cliq delivery that
fails is counted, where it used to be only a log line.
"""

from __future__ import annotations

import json
import tempfile
import time
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

from tests import _env

from app import observability as obs
from app.main import app


class MetricsTokenTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.file = self.dir / "metrics_token"
        self.file.write_text("scrape-token-123\n", encoding="utf-8")

    def test_the_right_token_is_accepted_and_nothing_else_is(self):
        with mock.patch.object(obs, "METRICS_TOKEN_FILE", str(self.file)):
            self.assertTrue(obs.metrics_token_ok("Bearer scrape-token-123"))
            for wrong in (None, "", "Bearer wrong", "Basic scrape-token-123", "Bearer "):
                self.assertFalse(obs.metrics_token_ok(wrong), wrong)

    def test_no_file_means_no_token_accepted(self):
        with mock.patch.object(obs, "METRICS_TOKEN_FILE", ""):
            self.assertFalse(obs.metrics_token_ok("Bearer anything"))
        with mock.patch.object(obs, "METRICS_TOKEN_FILE", str(self.dir / "absent")):
            self.assertFalse(obs.metrics_token_ok("Bearer anything"))

    def test_an_empty_file_does_not_accept_an_empty_token(self):
        self.file.write_text("\n", encoding="utf-8")
        with mock.patch.object(obs, "METRICS_TOKEN_FILE", str(self.file)):
            self.assertFalse(obs.metrics_token_ok("Bearer "))

    def test_the_route_answers_prometheus_with_its_token(self):
        client = TestClient(app, base_url="http://testserver", client=("172.28.0.9", 40000))
        with mock.patch.object(obs, "METRICS_TOKEN_FILE", str(self.file)):
            refused = client.get("/api/metrics")
            allowed = client.get("/api/metrics", headers={"Authorization": "Bearer scrape-token-123"})
        self.assertEqual(refused.status_code, 403)
        self.assertEqual(allowed.status_code, 200, allowed.text)
        self.assertIn("unidash_api_requests_total", allowed.text)


class OpsStatusTests(unittest.TestCase):
    def _collect(self, status):
        path = Path(tempfile.mkdtemp()) / "status.json"
        if status is not None:
            path.write_text(json.dumps(status), encoding="utf-8")
        families = list(obs.OpsStatusCollector(str(path)).collect())
        return {f.name: {tuple(s.labels.items()): s.value for s in f.samples} for f in families}

    def test_the_status_file_becomes_metrics(self):
        now = int(time.time())
        got = self._collect({
            "version": 1, "heartbeat": now, "started": now - 60,
            "jobs": {
                "backup": {"last_run": now - 10, "last_success": now - 10, "last_failure": None,
                           "last_exit_code": 0, "last_duration_seconds": 3.5, "next_run": now + 86000},
                "drill": {"last_run": now - 20, "last_success": None, "last_failure": now - 20,
                          "last_exit_code": 1, "last_duration_seconds": 9, "next_run": now + 600000},
            },
        })
        success = got["unidash_backup_last_success_timestamp_seconds"]
        self.assertEqual(success[(("task", "backup"),)], now - 10)
        self.assertEqual(success[(("task", "drill"),)], 0, "never succeeded reads as 0")
        self.assertEqual(got["unidash_backup_last_exit_code"][(("task", "drill"),)], 1)
        self.assertEqual(got["unidash_backup_scheduler_heartbeat_timestamp_seconds"][()], now)
        # The scheduler's own start, which UniDashServiceRestarting counts
        # restarts from: nothing scrapes the scheduler itself.
        self.assertEqual(got["unidash_backup_scheduler_started_timestamp_seconds"][()], now - 60)

    def test_backup_sizes_are_published_only_when_known(self):
        now = int(time.time())
        got = self._collect({
            "version": 1, "heartbeat": now,
            "jobs": {
                "backup": {"last_run": now, "last_success": now, "last_exit_code": 0,
                           "last_size_bytes": 9000, "last_database_bytes": 4000,
                           "previous_database_bytes": 8000},
                "drill": {"last_run": now, "last_success": now, "last_exit_code": 0},
            },
        })
        self.assertEqual(got["unidash_backup_last_size_bytes"], {(("task", "backup"),): 9000})
        self.assertEqual(got["unidash_backup_last_database_bytes"], {(("task", "backup"),): 4000},
                         "the drill has no size, and no 0 stands in for one")
        self.assertEqual(got["unidash_backup_previous_database_bytes"], {(("task", "backup"),): 8000})
        # A status file from before sizes were recorded: no size series at all,
        # so BackupShrank has nothing to compare rather than a dump of 0 bytes.
        got = self._collect({"version": 1, "jobs": {"backup": {"last_exit_code": 0}}})
        self.assertFalse([n for n in got if n.endswith("_bytes")], got)

    def test_the_history_is_published_where_the_scheduler_recorded_it(self):
        now = int(time.time())
        got = self._collect({"version": 1, "jobs": {
            "backup": {"last_success": now, "last_exit_code": 0, "last_tsdb_ok": False,
                       "last_tsdb_bytes": None, "last_tsdb_error": "did not answer",
                       "last_alertmanager_ok": True},
            "rehearsal": {"last_success": now - 86400, "last_exit_code": 1, "last_reason": "the accounts differ"},
        }})
        self.assertEqual(got["unidash_backup_last_tsdb_ok"], {(("task", "backup"),): 0})
        self.assertEqual(got["unidash_backup_last_alertmanager_ok"], {(("task", "backup"),): 1})
        self.assertNotIn("unidash_backup_last_tsdb_bytes", got, "no archive, no size - not a size of 0")
        # The rehearsal is a task like the drill: its freshness and exit code
        # are what RestoreRehearsalStale and RestoreRehearsalFailed read.
        self.assertEqual(got["unidash_backup_last_exit_code"][(("task", "rehearsal"),)], 1)
        self.assertEqual(got["unidash_backup_last_success_timestamp_seconds"][(("task", "rehearsal"),)],
                         now - 86400)

        got = self._collect({"version": 1, "jobs": {
            "backup": {"last_exit_code": 0, "last_tsdb_ok": True, "last_tsdb_bytes": 734003200}}})
        self.assertEqual(got["unidash_backup_last_tsdb_bytes"], {(("task", "backup"),): 734003200})
        # A stack not asked for the history records neither flag, and so
        # publishes neither: BackupHistoryMissing has nothing to fire on.
        got = self._collect({"version": 1, "jobs": {"backup": {"last_exit_code": 0}}})
        self.assertNotIn("unidash_backup_last_tsdb_ok", got)
        self.assertNotIn("unidash_backup_last_alertmanager_ok", got)

    def test_no_file_publishes_only_that_a_file_is_expected(self):
        """Not a failed scrape, and not silence either: the 'configured' gauge
        alone is what BackupStale's absent() arm keys on."""
        self.assertEqual(self._collect(None), {"unidash_backup_status_configured": {(): 1.0}})

    def test_the_last_downtime_becomes_metrics_and_an_info_series(self):
        now = int(time.time())
        got = self._collect({
            "version": 1, "heartbeat": now, "jobs": {},
            "downtime": {"count": 4, "last": {
                "start": now - 7200, "end": now - 60, "duration_seconds": 7140,
                "start_local": "2026-09-24 01:00 IST", "end_local": "2026-09-24 03:00 IST"}},
        })
        self.assertEqual(got["unidash_downtime_last_start_timestamp_seconds"][()], now - 7200)
        self.assertEqual(got["unidash_downtime_last_end_timestamp_seconds"][()], now - 60)
        self.assertEqual(got["unidash_downtime_last_duration_seconds"][()], 7140)
        self.assertEqual(got["unidash_downtime_recorded"][()], 4)
        info = got["unidash_downtime_last_info"]
        self.assertEqual(info, {(("start", "2026-09-24 01:00 IST"), ("end", "2026-09-24 03:00 IST")): 1.0})

    def test_no_or_malformed_downtime_publishes_no_downtime_series(self):
        for downtime in (None, {}, {"last": "yesterday"}, {"last": {"start": "x", "end": 1, "duration_seconds": 1}}):
            got = self._collect({"version": 1, "jobs": {}, "downtime": downtime})
            self.assertFalse([n for n in got if n.startswith("unidash_downtime")], downtime)

    def test_the_scheduler_status_round_trips_through_the_collector(self):
        """What deploy/scheduler.py writes is what this reads - one test over both."""
        import importlib.util

        spec = importlib.util.spec_from_file_location(
            "scheduler_under_test", Path(__file__).resolve().parents[2] / "deploy" / "scheduler.py")
        scheduler = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(scheduler)
        path = Path(tempfile.mkdtemp()) / "status.json"
        scheduler.STATUS_FILE = path
        path.write_text(json.dumps({"jobs": {}, "heartbeat": time.time() - 4000}), encoding="utf-8")
        with mock.patch.object(scheduler, "emit"):
            scheduler.beat(None)
        families = {f.name: f for f in obs.OpsStatusCollector(str(path)).collect()}
        self.assertIn("unidash_downtime_last_info", families)
        self.assertGreaterEqual(families["unidash_downtime_last_duration_seconds"].samples[0].value, 3999)


class DatabaseMetricTests(unittest.TestCase):
    def _collect(self, configured, available, figures=None):
        from app import db as dbmod

        with mock.patch.object(type(dbmod.db), "configured", new_callable=mock.PropertyMock,
                               return_value=configured), \
                mock.patch.object(dbmod.db, "available", return_value=available), \
                mock.patch.object(dbmod.db, "metrics", return_value=figures or {}) as metrics:
            got = {s.name: s.value for f in obs.DatabaseCollector().collect() for s in f.samples}
        if not available:
            metrics.assert_not_called()
        return got

    def test_what_the_database_is_doing_is_published_while_it_is_up(self):
        got = self._collect(True, True, {"size_bytes": 9_000_000, "connections": 3,
                                         "max_connections": 100, "deadlocks": 2,
                                         "oldest_transaction_seconds": 12.5})
        self.assertEqual(got["unidash_database_size_bytes"], 9_000_000)
        self.assertEqual(got["unidash_database_connections"], 3)
        self.assertEqual(got["unidash_database_max_connections"], 100)
        self.assertEqual(got["unidash_database_oldest_transaction_seconds"], 12.5)
        self.assertEqual(got["unidash_database_deadlocks_total"], 2, "a counter, for increase()")
        down = self._collect(True, False)
        self.assertFalse([n for n in down if n not in ("unidash_database_configured", "unidash_database_up")],
                         "down: no zeros for a rule to misread, and no query tried")

    def test_the_figures_come_from_the_database(self):
        from app import db as dbmod

        if not dbmod.db.available():
            self.skipTest("no test database")
        figures = dbmod.db.metrics()
        self.assertGreater(figures["size_bytes"], 0)
        self.assertGreaterEqual(figures["connections"], 1, "this session, at least")
        self.assertGreater(figures["max_connections"], 0)
        self.assertGreaterEqual(figures["oldest_transaction_seconds"], 0)
        self.assertGreaterEqual(figures["deadlocks"], 0)

    def test_up_and_down(self):
        self.assertEqual(self._collect(True, True),
                         {"unidash_database_configured": 1.0, "unidash_database_up": 1.0})
        self.assertEqual(self._collect(True, False)["unidash_database_up"], 0.0)
        self.assertEqual(self._collect(False, True),
                         {"unidash_database_configured": 0.0, "unidash_database_up": 0.0},
                         "no database is not an outage; the rule is gated on configured")

    def test_it_is_in_the_scrape(self):
        payload, _ = obs.render_metrics()
        self.assertIn(b"unidash_database_up", payload)
        self.assertIn(b"unidash_api_host_disk_percent", payload)

    def test_the_api_publishes_when_it_started_under_the_standard_name(self):
        """process_start_time_seconds, as Prometheus and Alertmanager publish
        theirs, so one restart rule covers the stack. From the wall clock at
        start, so it is one value for the life of the process."""
        payload, _ = obs.render_metrics()
        line = next(ln for ln in payload.decode().splitlines()
                    if ln.startswith("process_start_time_seconds "))
        started = float(line.split()[1])
        self.assertLessEqual(started, time.time())
        self.assertEqual(started, obs._started_at)
        again, _ = obs.render_metrics()
        self.assertIn(line.encode(), again, "it does not move between scrapes")


class NotifyFailureCounterTests(unittest.TestCase):
    def test_a_failed_delivery_is_counted_by_reason(self):
        from app import notify

        before = obs.NOTIFY_FAILURES.labels(reason="unreachable")._value.get()
        client = TestClient(app, base_url="http://testserver")
        body = {"status": "firing", "groupLabels": {}, "commonLabels": {}, "commonAnnotations": {},
                "alerts": [{"status": "firing", "labels": {"alertname": "X"}, "annotations": {}}]}
        with mock.patch.object(notify, "CLIQ_URL", "https://cliq.invalid/hook"), \
                mock.patch.object(notify, "DRY_RUN", False), \
                mock.patch.object(notify, "_post", side_effect=urllib.error.URLError("no route")):
            got = client.post("/api/notify/cliq", json=body,
                              headers={"Authorization": f"Bearer {_env.WEBHOOK_TOKEN}"})
        self.assertEqual(got.status_code, 502, got.text)
        self.assertEqual(obs.NOTIFY_FAILURES.labels(reason="unreachable")._value.get(), before + 1)


if __name__ == "__main__":
    unittest.main()


class BackupsRouteTests(unittest.TestCase):
    """The status file as words, for the admin panel's Monitoring stack tab: /api/backups."""

    def setUp(self):
        self.c = TestClient(app, base_url="http://testserver")
        self.dir = Path(tempfile.mkdtemp())

    def _admin(self):
        r = self.c.post("/api/auth/login", json={"username": "alice", "password": "wonderland"})
        self.assertEqual(r.status_code, 200, r.text)

    def test_the_status_file_is_handed_over_whole(self):
        path = self.dir / "status.json"
        now = int(time.time())
        path.write_text(json.dumps({
            "started": now - 100, "heartbeat": now,
            "jobs": {"backup": {"last_success": now - 3600, "last_exit_code": 0, "last_database_bytes": 41696,
                                "next_run": now + 80000, "last_tsdb_ok": True, "last_tsdb_bytes": 7000},
                     "rehearsal": {"last_failure": now - 60, "last_exit_code": 1,
                                   "last_reason": "the accounts differ"}},
            "downtime": {"count": 3, "last": {"start": now - 9000, "end": now - 8160, "duration_seconds": 840}},
        }), encoding="utf-8")
        self._admin()
        with mock.patch.object(obs, "OPS_STATUS_FILE", str(path)):
            r = self.c.get("/api/backups")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertTrue(body["configured"] and body["present"])
        self.assertEqual(body["jobs"]["backup"]["last_database_bytes"], 41696)
        self.assertEqual(body["jobs"]["backup"]["last_tsdb_bytes"], 7000)
        self.assertEqual(body["jobs"]["rehearsal"]["last_reason"], "the accounts differ")
        self.assertEqual(body["downtime"]["count"], 3)

    def test_no_file_says_so_and_no_scheduler_says_that(self):
        self._admin()
        with mock.patch.object(obs, "OPS_STATUS_FILE", str(self.dir / "missing.json")):
            r = self.c.get("/api/backups").json()
        self.assertEqual((r["configured"], r["present"], r["jobs"]), (True, False, {}))
        with mock.patch.object(obs, "OPS_STATUS_FILE", ""):
            r = self.c.get("/api/backups").json()
        self.assertEqual((r["configured"], r["present"]), (False, False))

    def test_it_is_for_admins_only(self):
        self.assertIn(self.c.get("/api/backups").status_code, (401, 403))
