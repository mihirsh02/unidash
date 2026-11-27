"""The admin panel's routes (app/api/admin_panel.py), the scheduler's half of
backups from the panel (deploy/scheduler.py, "Requests from the admin panel"),
and the control service that restarts services and cleans images
(deploy/control.py), against a Docker that is only pretended.

The routes: Super Admin only, what each reports, and the requests they write.
The scheduler: the run list it publishes, what it deletes and what it will
not, and a request served end to end through the test database - the API
writes the row, the scheduler claims it, does it and answers in it.
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

from tests import _env
from tests.test_backup_settings import load

from app import observability as obs
from app import ratelimit
from app.db import db
from app.main import app

PASSWORD = "Admin-Panel-Lantern-42"


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


def make_run(root: Path, name: str, *, verified: bool = True, history: bool = False, size: int = 10) -> Path:
    run = root / name
    run.mkdir(parents=True)
    (run / "manifest.json").write_text(json.dumps({"verified": verified}), encoding="utf-8")
    (run / "database.dump").write_bytes(b"x" * size)
    if history:
        (run / "prometheus.tar.gz").write_bytes(b"h")
    return run


class RouteTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        db.execute("TRUNCATE ops_requests RESTART IDENTITY")
        self.admin = client()
        self.assertEqual(self.admin.post("/api/auth/login", json={"username": "alice", "password": "wonderland"}).status_code, 200)
        self.status = Path(tempfile.mkdtemp(dir=_env.TMP)) / "status.json"
        self.status.write_text(json.dumps({"version": 1, "jobs": {}, "heartbeat": 0, "backups": {"at": 1, "runs": [
            {"name": "2026-09-27T023033Z", "kind": "run", "verified": True, "history": True, "bytes": 300, "newest": True},
            {"name": "2026-09-26T023033Z", "kind": "run", "verified": True, "history": True, "bytes": 200, "newest": False},
            {"name": "pre-restore-2026-09-20T101010Z", "kind": "snapshot", "verified": False, "history": False, "bytes": 5, "newest": False},
        ]}}), encoding="utf-8")
        patcher = mock.patch.object(obs, "OPS_STATUS_FILE", str(self.status))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_super_admin_only(self):
        made = self.admin.post("/api/users", json={"username": "panel-viewer", "password": PASSWORD, "role": "viewer", "all_domains": True})
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, "/api/users/panel-viewer")
        viewer = client()
        viewer.post("/api/auth/login", json={"username": "panel-viewer", "password": PASSWORD})
        for method, path in (("GET", "/api/admin/services"), ("GET", "/api/admin/storage"),
                             ("POST", "/api/admin/backups"), ("DELETE", "/api/admin/backups/2026-09-26T023033Z")):
            self.assertEqual(viewer.request(method, path).status_code, 403, path)
            self.assertIn(client().request(method, path).status_code, (401, 403), path)

    def test_services_lists_the_nine_with_a_state_each(self):
        body = self.admin.get("/api/admin/services").json()
        names = [s["name"] for s in body["services"]]
        self.assertEqual(names, ["web", "api", "postgres", "prometheus", "alertmanager", "snmp-exporter", "events",
                                 "scheduler", "control"])
        self.assertEqual([s["name"] for s in body["services"] if not s["restartable"]], ["control"])
        by = {s["name"]: s for s in body["services"]}
        self.assertEqual(by["api"]["state"], "up")
        self.assertEqual(by["postgres"]["state"], "up")
        self.assertEqual(by["prometheus"]["state"], "down", "the suite has no Prometheus")
        self.assertEqual(by["web"]["state"], "unknown", "and so cannot say about the rest")
        self.assertEqual(by["scheduler"]["state"], "down", "a heartbeat from 1970 is not a running scheduler")

    def test_storage_lists_the_runs_and_their_total(self):
        body = self.admin.get("/api/admin/storage").json()
        self.assertEqual([r["name"] for r in body["backups"]["runs"]][0], "2026-09-27T023033Z")
        self.assertEqual(body["backups"]["bytes"], 505)
        self.assertIsInstance(body["database_bytes"], int)

    def test_backup_now_is_a_request_and_not_twice(self):
        made = self.admin.post("/api/admin/backups")
        self.assertEqual(made.status_code, 202, made.text)
        self.assertEqual(self.admin.post("/api/admin/backups").status_code, 409, "already on its way")
        rows = db.query("SELECT kind, target, requested_by, started_at FROM ops_requests")
        self.assertEqual(rows, [("backup", None, "alice", None)])
        audit = db.query("SELECT action FROM audit_log WHERE action = 'admin.backup_requested'")
        self.assertTrue(audit)
        listed = self.admin.get("/api/admin/storage").json()["requests"]
        self.assertEqual(listed[0]["kind"], "backup")

    def test_deleting_a_run_the_newest_verified_one_is_refused(self):
        self.assertEqual(self.admin.delete("/api/admin/backups/2026-09-27T023033Z").status_code, 409)
        self.assertIn(self.admin.delete("/api/admin/backups/..%2Fsettings").status_code, (404, 422))
        self.assertIn(self.admin.delete("/api/admin/backups/not-a-run").status_code, (404, 422))
        self.assertEqual(self.admin.delete("/api/admin/backups/2026-09-26T023033Z").status_code, 202)
        self.assertEqual(self.admin.delete("/api/admin/backups/pre-restore-2026-09-20T101010Z").status_code, 202)
        self.assertEqual(self.admin.post("/api/admin/backups/failed/delete").status_code, 202)
        kinds = [r[0] for r in db.query("SELECT kind FROM ops_requests ORDER BY id")]
        self.assertEqual(kinds, ["delete_backup", "delete_backup", "delete_failed"])

    def test_the_database_holds_one_open_request_per_thing(self):
        """Two quick clicks both passed a check-then-insert; the index (schema
        v16) is what refuses the second, and the route answers it 409."""
        import psycopg

        db.execute("INSERT INTO ops_requests (kind, requested_by) VALUES ('backup', 'alice')")
        with self.assertRaises(psycopg.errors.UniqueViolation):
            db.execute("INSERT INTO ops_requests (kind, requested_by) VALUES ('backup', 'bob')")
        db.execute("INSERT INTO ops_requests (kind, target, requested_by) VALUES ('restart', 'api', 'alice')")
        db.execute("INSERT INTO ops_requests (kind, target, requested_by) VALUES ('restart', 'web', 'alice')")
        self.assertEqual(self.admin.post("/api/admin/backups").status_code, 409)
        db.execute("UPDATE ops_requests SET finished_at = now(), ok = true WHERE kind = 'backup'")
        self.assertEqual(self.admin.post("/api/admin/backups").status_code, 202, "a finished one blocks nothing")

    def test_a_request_its_worker_abandoned_does_not_block_the_next(self):
        db.execute("INSERT INTO ops_requests (kind, requested_by, started_at) "
                   "VALUES ('backup', 'alice', now() - interval '3 hours')")
        self.assertEqual(self.admin.post("/api/admin/backups").status_code, 202, self.admin.get("/api/admin/storage").text)
        rows = db.query("SELECT finished_at IS NOT NULL, ok, result FROM ops_requests ORDER BY id")
        self.assertEqual(rows[0][:2], (True, False))
        self.assertIn("abandoned", rows[0][2])
        self.assertEqual(rows[1], (False, None, None))
        # One started a minute ago is on its way, and still blocks.
        db.execute("UPDATE ops_requests SET started_at = now() - interval '1 minute' WHERE id = 2")
        self.assertEqual(self.admin.post("/api/admin/backups").status_code, 409)

    def test_anonymous_writes_mode_can_ask_for_nothing(self):
        """require_admin is None there; a Docker-socket action or a deletion
        must not be."""
        from fastapi import HTTPException

        from app.api import admin_panel

        for kind, target in (("backup", None), ("delete_backup", "2026-09-26T023033Z"), ("restart", "api"),
                             ("prune_images", None), ("prune_build_cache", None)):
            with self.subTest(kind=kind), self.assertRaises(HTTPException) as refused:
                admin_panel._ask(kind, target, None)
            self.assertEqual(refused.exception.status_code, 401)
        self.assertEqual(db.query("SELECT count(*) FROM ops_requests"), [(0,)])

    def test_a_burst_of_restarts_does_not_push_a_backup_out_of_storage(self):
        db.execute("INSERT INTO ops_requests (kind, requested_by) VALUES ('backup', 'alice')")
        for _ in range(25):
            db.execute("INSERT INTO ops_requests (kind, target, requested_by, finished_at, ok) "
                       "VALUES ('restart', 'api', 'alice', now(), true)")
        storage = self.admin.get("/api/admin/storage").json()["requests"]
        self.assertEqual([r["kind"] for r in storage], ["backup"])
        services = self.admin.get("/api/admin/services").json()["requests"]
        self.assertEqual(len(services), 20)
        self.assertEqual({r["kind"] for r in services}, {"restart"})


    def control_reports(self, seconds_ago: float, **extra) -> None:
        db.execute("INSERT INTO app_state (key, value) VALUES ('control', %s::jsonb) "
                   "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
                   (json.dumps({"at": time.time() - seconds_ago, "images": {"count": 4}, **extra}),))
        self.addCleanup(db.execute, "DELETE FROM app_state WHERE key = 'control'")

    def test_a_restart_needs_a_running_control_service_and_a_real_service_name(self):
        db.execute("DELETE FROM app_state WHERE key = 'control'")
        self.assertEqual(self.admin.post("/api/admin/services/api/restart").status_code, 503, "no control service")
        self.control_reports(600)
        self.assertEqual(self.admin.post("/api/admin/services/api/restart").status_code, 503, "a stale one")
        self.control_reports(5, error="cannot reach Docker: [Errno 2]")
        self.assertEqual(self.admin.post("/api/admin/services/api/restart").status_code, 503, "one without Docker")
        by = {s["name"]: s for s in self.admin.get("/api/admin/services").json()["services"]}
        self.assertEqual((by["control"]["state"], by["control"]["detail"]), ("down", "cannot reach Docker: [Errno 2]"))
        self.control_reports(5)
        body = self.admin.get("/api/admin/services").json()
        self.assertTrue(body["can_restart"])
        self.assertEqual({s["name"]: s["state"] for s in body["services"]}["control"], "up")
        self.assertEqual(self.admin.post("/api/admin/services/control/restart").status_code, 422, "never itself")
        self.assertEqual(self.admin.post("/api/admin/services/crimson-relay/restart").status_code, 422)
        self.assertEqual(self.admin.post("/api/admin/services/api/restart").status_code, 202)
        self.assertEqual(self.admin.post("/api/admin/services/api/restart").status_code, 409, "already on its way")
        self.assertEqual(self.admin.post("/api/admin/services/web/restart").status_code, 202)
        self.assertEqual([r["target"] for r in self.admin.get("/api/admin/services").json()["requests"]], ["web", "api"])
        self.assertEqual(self.admin.get("/api/admin/storage").json()["requests"], [], "restarts are listed with services")
        self.assertTrue(db.query("SELECT 1 FROM audit_log WHERE action = 'admin.restart_requested' AND subject = 'web'"))

    def test_image_and_build_cache_clean_ups_are_requests(self):
        self.control_reports(5)
        self.assertEqual(self.admin.get("/api/admin/storage").json()["docker"]["images"], {"count": 4})
        self.assertEqual(self.admin.post("/api/admin/images/prune").status_code, 202)
        self.assertEqual(self.admin.post("/api/admin/build-cache/prune").status_code, 202)
        kinds = [r[0] for r in db.query("SELECT kind FROM ops_requests ORDER BY id")]
        self.assertEqual(kinds, ["prune_images", "prune_build_cache"])


class AgentsTests(unittest.TestCase):
    """GET /api/admin/agents: only the machines that are behind, and on what."""

    def setUp(self):
        from app import agent
        from app.api import admin_panel
        from app.api.deps import get_store
        from app.models import OSKind, Server, ServerState

        ratelimit.reset()
        self.admin = client()
        self.admin.post("/api/auth/login", json={"username": "alice", "password": "wonderland"})

        def row(name, os_, version, state=ServerState.active, serial=None):
            return Server(name=name, addresses=["10.0.0.1"], os=os_, agent_version=version, state=state,
                          serial=serial)

        self.rows = [
            row("current-win", OSKind.windows, "2026.09.27"),
            row("old-agent", OSKind.windows, "2026.09.20"),
            row("current-linux", OSKind.linux, "2026.09.27"),
            row("both-old", OSKind.linux, "2026.09.01"),
            row("no-agent", OSKind.linux, None),
            row("old-unversioned", OSKind.windows, None, serial="SN-9"),
            row("hand-added", OSKind.linux, None),
            row("gone", OSKind.windows, "2026.01.01", ServerState.archived),
            row("switch", OSKind.network, None),
        ]

        class Store:
            def list(_self):
                return list(self.rows)

        app.dependency_overrides[get_store] = Store
        self.addCleanup(app.dependency_overrides.pop, get_store, None)
        shipped = {OSKind.windows: agent.BundledAgent("2026.09.27", "x"),
                   OSKind.linux: agent.BundledAgent("2026.09.27", "x")}
        self.published = published = {}
        self.real_published_agents = admin_panel._published_agents
        for target, name, value in ((agent, "bundled_agents", lambda: shipped),
                                    (admin_panel, "_published_agents", lambda: published)):
            patcher = mock.patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_only_the_machines_that_are_behind_with_what_they_are_behind_on(self):
        body = self.admin.get("/api/admin/agents").json()
        # An agent (a version, or an announcement's serial); not the silent
        # hand-added or no-agent rows, the archived or the switch.
        self.assertEqual(body["machines"], 5)
        behind = {m["name"]: [(b["part"], b["has"], b["latest"]) for b in m["behind"]] for m in body["behind"]}
        self.assertEqual(behind, {
            "both-old": [("agent", "2026.09.01", "2026.09.27")],
            "old-agent": [("agent", "2026.09.20", "2026.09.27")],
            "old-unversioned": [("agent", None, "2026.09.27")],
        })
        self.assertEqual(body["latest"]["windows"], {"agent": "2026.09.27"})

    def test_every_machine_gets_a_status_from_what_its_agent_last_said(self):
        from datetime import datetime, timedelta, timezone

        from app.models import AgentUpdateReport, OSKind, Server

        now = datetime.now(timezone.utc)

        def rep(status, version="2026.09.27", detail=None):
            return AgentUpdateReport(version=version, status=status, detail=detail)

        self.rows += [
            Server(name="installing", addresses=["10.0.1.1"], os=OSKind.linux, agent_version="2026.09.20",
                   agent_seen=now, agent_update_requested=True, agent_update=rep("installing")),
            Server(name="rolled-back", addresses=["10.0.1.2"], os=OSKind.linux, agent_version="2026.09.20",
                   agent_seen=now, agent_update_requested=True, agent_update=rep("failed", detail="did not stay up")),
            Server(name="asked", addresses=["10.0.1.3"], os=OSKind.linux, agent_version="2026.09.20",
                   agent_seen=now, agent_update_requested=True, agent_update_offered=now),
            Server(name="quiet", addresses=["10.0.1.4"], os=OSKind.linux, agent_version="2026.09.20",
                   agent_seen=now - timedelta(hours=2), agent_update_requested=True),
            Server(name="done", addresses=["10.0.1.5"], os=OSKind.linux, agent_version="2026.09.27",
                   agent_seen=now, agent_update=rep("ok")),
            Server(name="behind-one", addresses=["10.0.1.6"], os=OSKind.linux, agent_version="2026.09.20",
                   agent_seen=now),
            Server(name="never-announced", addresses=["10.0.1.7"], os=OSKind.linux, agent_version="2026.09.20",
                   agent_update_requested=True),
        ]
        body = self.admin.get("/api/admin/agents").json()
        status = {m["name"]: m["status"] for m in body["all"]}
        self.assertEqual(status["installing"], "installing")
        self.assertEqual(status["rolled-back"], "failed")
        self.assertEqual(status["asked"], "waiting")
        self.assertEqual(status["quiet"], "silent")
        self.assertEqual(status["done"], "ok")
        self.assertEqual(status["behind-one"], "behind")
        self.assertEqual(status["old-agent"], "unenrolled", "never announced: its version is the page's")
        self.assertEqual(status["never-announced"], "unenrolled", "asked, but nothing can reach it")
        self.assertEqual(status["current-win"], "ok")
        names = [m["name"] for m in body["all"]]
        self.assertLess(names.index("rolled-back"), names.index("installing"), "what needs a look comes first")
        self.assertLess(names.index("installing"), names.index("asked"))
        self.assertLess(names.index("asked"), names.index("behind-one"))
        self.assertLess(names.index("behind-one"), names.index("old-agent"))
        self.assertLess(names.index("old-agent"), names.index("quiet"))
        self.assertLess(names.index("quiet"), names.index("done"))
        back = next(m for m in body["all"] if m["name"] == "rolled-back")
        self.assertEqual(back["update"]["detail"], "did not stay up")
        self.assertEqual((back["version"], back["latest"], back["requested"]), ("2026.09.20", "2026.09.27", True))
        self.assertEqual(len(body["all"]), body["machines"])
        asked = next(m for m in body["all"] if m["name"] == "asked")
        self.assertIsNotNone(asked["offered"], "the offer was collected")
        self.assertIsNone(next(m for m in body["all"] if m["name"] == "old-agent")["offered"])
        self.assertEqual(body["spread"], 75, "five machines asked: 15 s each")

    def test_an_agent_that_never_announces_is_judged_by_its_metrics_page(self):
        """Vaishnavi, 2026-09-28: its agent is scraped but never announces,
        so the row has no serial and no agent_version; the page's own
        unidash_agent_info is what says whether it is behind."""
        from app.models import OSKind, Server

        silent_old = Server(name="silent-old", addresses=["10.0.0.3"], os=OSKind.linux)
        silent_current = Server(name="silent-current", addresses=["10.0.0.4"], os=OSKind.linux)
        silent_versioned_old = Server(name="silent-versioned-old", addresses=["10.0.0.5"], os=OSKind.linux)
        self.rows += [silent_old, silent_current, silent_versioned_old]
        self.published.update({silent_old.id: None, silent_current.id: "2026.09.27",
                               silent_versioned_old.id: "2026.09.26"})
        body = self.admin.get("/api/admin/agents").json()
        behind = {m["name"]: [(b["part"], b["has"], b["latest"]) for b in m["behind"]] for m in body["behind"]}
        self.assertEqual(behind["silent-old"], [("agent", None, "2026.09.27")])
        self.assertEqual(behind["silent-versioned-old"], [("agent", "2026.09.26", "2026.09.27")])
        self.assertNotIn("silent-current", behind)
        self.assertEqual(body["machines"], 8)

    def test_the_published_version_beats_the_last_announcement(self):
        old = next(r for r in self.rows if r.name == "old-agent")
        self.published[old.id] = "2026.09.27"
        names = [m["name"] for m in self.admin.get("/api/admin/agents").json()["behind"]]
        self.assertNotIn("old-agent", names, "updated by hand since it last announced")

    def test_published_agents_reads_both_series(self):
        from app.api import admin_panel

        def query(expr):
            rows = ([{"metric": {"server_id": "a"}}, {"metric": {"server_id": "b"}}]
                    if "last_run" in expr else [{"metric": {"server_id": "b", "version": "2026.09.28"}}])
            return {"status": "success", "data": {"result": rows}}

        with mock.patch.object(admin_panel.prom, "query", query):
            self.assertEqual(self.real_published_agents(), {"a": None, "b": "2026.09.28"})
        with mock.patch.object(admin_panel.prom, "query", lambda expr: {"status": "error"}):
            self.assertEqual(self.real_published_agents(), {}, "Prometheus down: nothing is claimed")

    def test_super_admin_only(self):
        self.assertIn(client().get("/api/admin/agents").status_code, (401, 403))


class SchedulerRequestTests(unittest.TestCase):
    def setUp(self):
        db.execute("TRUNCATE ops_requests RESTART IDENTITY")
        self.s = load("scheduler")
        self.addCleanup(lambda: self.s._QUEUE and self.s._QUEUE.drop())
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.addCleanup(shutil.rmtree, self.root, True)
        self.newest = make_run(self.root, "2026-09-27T023033Z", history=True, size=30)
        self.older = make_run(self.root, "2026-09-26T023033Z", size=20)
        self.failed = make_run(self.root, "2026-09-25T023033Z", verified=False)
        self.snapshot = make_run(self.root, "pre-restore-2026-09-20T101010Z", verified=False)
        (self.root / "restore-drills.log").write_text("", encoding="utf-8")
        status = self.root / "status.json"
        for target, value in (("BACKUP_DIR", str(self.root)), ("STATUS_FILE", status)):
            patcher = mock.patch.object(self.s, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_the_inventory_names_runs_and_snapshots_newest_first(self):
        runs = self.s.backup_inventory()
        self.assertEqual([r["name"] for r in runs][:3], ["pre-restore-2026-09-20T101010Z", "2026-09-27T023033Z", "2026-09-26T023033Z"])
        by = {r["name"]: r for r in runs}
        self.assertTrue(by["2026-09-27T023033Z"]["newest"] and by["2026-09-27T023033Z"]["history"])
        self.assertFalse(by["2026-09-25T023033Z"]["verified"])
        self.assertEqual(by["pre-restore-2026-09-20T101010Z"]["kind"], "snapshot")

    def test_the_newest_verified_run_is_never_deleted(self):
        with self.assertRaises(ValueError):
            self.s.delete_run("2026-09-27T023033Z")
        with self.assertRaises(ValueError):
            self.s.delete_run("../x")
        self.s.delete_run("2026-09-26T023033Z")
        self.assertFalse(self.older.exists())
        self.assertTrue(self.newest.exists())

    def test_failed_runs_go_and_verified_ones_stay(self):
        self.assertIn("1 failed", self.s.delete_failed_runs())
        self.assertFalse(self.failed.exists())
        self.assertTrue(self.older.exists() and self.snapshot.exists())

    def test_a_request_is_claimed_done_and_answered_in_its_row(self):
        db.execute("INSERT INTO ops_requests (kind, target, requested_by) VALUES ('delete_backup', %s, 'alice')",
                   ("2026-09-26T023033Z",))
        db.execute("INSERT INTO ops_requests (kind, target, requested_by) VALUES ('delete_backup', %s, 'alice')",
                   ("2026-09-27T023033Z",))
        with mock.patch.dict(os.environ, {"UNIDASH_DATABASE_URL": os.environ["UNIDASH_DATABASE_URL"]}):
            self.assertTrue(self.s.serve_request())
            self.assertTrue(self.s.serve_request())
            self.assertFalse(self.s.serve_request(), "nothing left")
        rows = db.query("SELECT target, ok, result FROM ops_requests ORDER BY id")
        self.assertEqual(rows[0][:2], ("2026-09-26T023033Z", True))
        self.assertEqual(rows[1][:2], ("2026-09-27T023033Z", False))
        self.assertIn("newest verified", rows[1][2])
        published = json.loads((self.root / "status.json").read_text(encoding="utf-8"))["backups"]["runs"]
        self.assertNotIn("2026-09-26T023033Z", [r["name"] for r in published])

    def test_the_control_services_requests_are_left_for_it(self):
        db.execute("INSERT INTO ops_requests (kind, target, requested_by) VALUES ('restart', 'api', 'alice')")
        with mock.patch.dict(os.environ, {"UNIDASH_DATABASE_URL": os.environ["UNIDASH_DATABASE_URL"]}):
            self.assertFalse(self.s.serve_request())
        self.assertEqual(db.query("SELECT started_at FROM ops_requests"), [(None,)])

    def test_a_backup_from_the_panel_keeps_the_heartbeat_going(self):
        """Without it the healthcheck and the panel called the scheduler down
        200 s into the backup, and the next beat after five minutes recorded
        the backup as downtime."""
        db.execute("INSERT INTO ops_requests (kind, requested_by) VALUES ('backup', 'alice')")
        ticks = []

        def a_long_backup(job, next_run=None, interactive=False, on_tick=None):
            self.assertIsNotNone(on_tick, "the request's backup is given the heartbeat")
            on_tick()
            ticks.append(json.loads((self.root / "status.json").read_text(encoding="utf-8"))["heartbeat"])
            return 0

        with mock.patch.dict(os.environ, {"UNIDASH_DATABASE_URL": os.environ["UNIDASH_DATABASE_URL"]}), \
             mock.patch.object(self.s, "run_job", side_effect=a_long_backup):
            self.assertTrue(self.s.serve_request())
        self.assertEqual(len(ticks), 1)
        self.assertLess(time.time() - ticks[0], 60)
        self.assertEqual(db.query("SELECT ok, result FROM ops_requests"), [(True, "backup exit code 0")])

    def test_a_request_a_previous_scheduler_left_half_done_is_closed(self):
        db.execute("INSERT INTO ops_requests (kind, requested_by, started_at) VALUES ('backup', 'alice', now())")
        db.execute("INSERT INTO ops_requests (kind, target, requested_by, started_at) "
                   "VALUES ('restart', 'api', 'alice', now())")
        with mock.patch.dict(os.environ, {"UNIDASH_DATABASE_URL": os.environ["UNIDASH_DATABASE_URL"]}):
            self.assertFalse(self.s.serve_request(), "nothing is waiting")
        rows = db.query("SELECT kind, finished_at IS NOT NULL, ok, result FROM ops_requests ORDER BY id")
        self.assertEqual(rows, [("backup", True, False, "interrupted: scheduler restarted"),
                                ("restart", False, None, None)])


class FakeDocker:
    """The Engine API calls control.py makes, over an invented host."""

    def __init__(self):
        self.restarted, self.untagged, self.pruned = [], [], []
        self.list = [
            {"Id": "c-api", "Labels": {"com.docker.compose.project": "unidash-prod", "com.docker.compose.service": "api"}},
            {"Id": "c-api-qa", "Labels": {"com.docker.compose.project": "unidash-qa", "com.docker.compose.service": "api"}},
            {"Id": "c-relay", "Labels": {"com.docker.compose.project": "crimson-relay", "com.docker.compose.service": "api"}},
        ]
        self.used = ["img-api-5"]

    def containers(self, labels=()):
        wanted = [lab.split("=", 1) for lab in labels]
        rows = [dict(c, ImageID=None) for c in self.list if all(c["Labels"].get(k) == v for k, v in wanted)]
        return rows if labels else rows + [{"Id": "x", "ImageID": i} for i in self.used]

    def container(self, ident):
        return {"State": {"Running": True, "Health": {"Status": "healthy"}}}

    def restart(self, ident, grace=30):
        self.restarted.append(ident)

    def images(self, labels=()):
        def image(n, tags, day):
            return {"Id": f"img-api-{n}", "RepoTags": tags, "Created": day, "Size": 100,
                    "Labels": {"com.docker.compose.project": "unidash-prod"}}
        return [
            image(1, ["unidash-api:2026.09.20-aaaaaaa"], 1),
            image(2, ["unidash-api:2026.09.21-bbbbbbb", "unidash-api:2026.09.21-bbbbbbb-dirty"], 2),
            image(3, ["unidash-api:2026.09.22-ccccccc", "unidash-api:qa"], 3),
            image(4, ["unidash-api:2026.09.23-ddddddd"], 4),
            image(5, ["unidash-api:2026.09.19-eeeeeee"], 0),  # old, but a container runs it
            image(6, ["unidash-api:2026.09.24-fffffff"], 6),
            image(7, ["unidash-api:2026.09.25-0000000"], 7),
        ]

    def untag(self, tag):
        self.untagged.append(tag)

    def build_cache(self):
        return [{"Size": 10, "InUse": False}, {"Size": 5, "InUse": True}]

    def prune_build_cache(self):
        self.pruned.append(True)
        return {"SpaceReclaimed": 2_000_000_000}


class ControlTests(unittest.TestCase):
    def setUp(self):
        self.c = load("control")
        self.addCleanup(lambda: self.c._QUEUE and self.c._QUEUE.drop())
        self.docker = FakeDocker()

    def test_a_restart_reaches_only_its_own_projects_service(self):
        answer = self.c.restart_service(self.docker, "unidash-prod", "api", sleep=lambda s: None)
        self.assertEqual(self.docker.restarted, ["c-api"], "not the QA stack's, not another project's")
        self.assertIn("healthy", answer)
        for name in ("control", "crimson-relay", "../api", ""):
            with self.assertRaises(ValueError):
                self.c.restart_service(self.docker, "unidash-prod", name)
        with self.assertRaises(ValueError):
            self.c.restart_service(self.docker, "unidash-prod", "events")  # none running here

    def test_the_clean_up_keeps_what_runs_the_newest_releases_and_hand_made_tags(self):
        plan = self.c.image_plan(self.docker, "unidash-prod")
        self.assertEqual(plan["delete"], ["unidash-api:2026.09.20-aaaaaaa", "unidash-api:2026.09.21-bbbbbbb",
                                          "unidash-api:2026.09.21-bbbbbbb-dirty", "unidash-api:2026.09.22-ccccccc"])
        self.assertIn("unidash-api:2026.09.19-eeeeeee", plan["keep"], "a container uses it")
        self.assertIn("unidash-api:qa", plan["keep"])
        self.assertIn("unidash-api:2026.09.23-ddddddd", plan["keep"], "one of the newest three")
        # 1 and 2 are freed; 3 keeps its qa tag, so nothing of it is.
        self.assertEqual(plan["reclaimable_bytes"], 200)
        self.assertIn("deleted 4 old image tags", self.c.prune_images(self.docker, "unidash-prod"))
        self.assertEqual(self.docker.untagged, plan["delete"])

    def test_the_build_cache_keeps_a_day(self):
        self.assertIn("2.0 GB", self.c.prune_build_cache(self.docker))
        self.assertEqual(self.docker.pruned, [True])
        self.assertEqual(self.c.build_cache_size(self.docker), {"bytes": 15, "unused_bytes": 10})

    def test_requests_are_claimed_by_kind_and_answered(self):
        db.execute("TRUNCATE ops_requests RESTART IDENTITY")
        db.execute("INSERT INTO ops_requests (kind, requested_by) VALUES ('backup', 'alice')")
        db.execute("INSERT INTO ops_requests (kind, target, requested_by) VALUES ('restart', 'api', 'alice')")
        db.execute("INSERT INTO ops_requests (kind, target, requested_by) VALUES ('restart', 'nope', 'alice')")
        with mock.patch.dict(os.environ, {"UNIDASH_DATABASE_URL": os.environ["UNIDASH_DATABASE_URL"]}):
            self.assertTrue(self.c.serve_request(self.docker, "unidash-prod"))
            self.assertTrue(self.c.serve_request(self.docker, "unidash-prod"))
            self.assertFalse(self.c.serve_request(self.docker, "unidash-prod"), "the backup is the scheduler's")
        rows = db.query("SELECT kind, ok, started_at IS NOT NULL FROM ops_requests ORDER BY id")
        self.assertEqual(rows, [("backup", None, False), ("restart", True, True), ("restart", False, True)])
        self.assertIn("not one of the stack", db.query("SELECT result FROM ops_requests WHERE id = 3")[0][0])

    def test_nothing_in_it_can_run_create_or_force(self):
        source = Path(self.c.__file__).read_text(encoding="utf-8").lower()
        for word in ("never forced", "never force"):
            source = source.replace(word, "")
        for call in ("/exec", "/containers/create", "/images/create", "/volumes", "/networks", "force"):
            self.assertNotIn(call, source, call)
