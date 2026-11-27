"""The background threads, and the route branches nothing else reaches.

Two kinds of thing live here.

**The timers.** Three threads run for the life of the app: emptying the trash,
reconciling duplicates, and unassigning servers whose domain has gone. They
are the only code in the backend with no caller to report a failure to, so
each one swallows its own exceptions - and a swallowed exception is invisible
until something that should have happened quietly stopped happening. What is
asserted here is that a failing pass is logged and the timer survives it,
because a thread that died silently looks exactly like a thread with nothing
to do.

**The error branches of a few routes**, which need a specific failure to
reach and so are never hit by a journey test: a domain delete whose second
write fails, a merge of a row that vanished, an audit log that cannot be read.
Each of these turns a raw exception into a status an operator can act on, and
the raw version would be a 500 with a stack trace in the log and nothing on
the screen.
"""

from __future__ import annotations

import threading
import unittest
from datetime import timedelta
from unittest import mock

from fastapi.testclient import TestClient

from tests import _env

from app import main, ratelimit
from app.db import db
from app.domains import DomainCreate
from app.main import app


def signed_in() -> TestClient:
    client = TestClient(app, base_url="http://testserver")
    response = client.post("/api/auth/login",
                           json={"username": "alice", "password": "wonderland"})
    assert response.status_code == 200, response.text
    return client


class TrashTimerTests(unittest.TestCase):
    """`_empty_trash_forever`. A restart must never resurrect something that
    should have gone, so this runs at startup and not only on a schedule."""

    def test_it_purges_once_immediately_and_reports_what_went(self):
        stop = threading.Event()
        with mock.patch.object(main.store, "purge_trash", return_value=["mihir-old"]) as purge:
            with mock.patch.object(stop, "wait", side_effect=lambda _s: stop.set()):
                with self.assertLogs("unidash", level="INFO") as caught:
                    main._empty_trash_forever(stop)
        purge.assert_called_once()
        self.assertEqual(purge.call_args.args[0], timedelta(days=main.TRASH_TTL_DAYS))
        self.assertTrue(any("trash emptied" in line for line in caught.output))

    def test_an_empty_purge_says_nothing(self):
        stop = threading.Event()
        with mock.patch.object(main.store, "purge_trash", return_value=[]):
            with mock.patch.object(stop, "wait", side_effect=lambda _s: stop.set()):
                with mock.patch.object(main.log, "info") as info:
                    main._empty_trash_forever(stop)
        info.assert_not_called()

    def test_a_failed_purge_is_logged_and_the_timer_survives_it(self):
        stop = threading.Event()
        passes = []

        def failing(_ttl):
            passes.append(1)
            if len(passes) >= 3:
                stop.set()
            raise OSError("the inventory is locked")

        with mock.patch.object(main.store, "purge_trash", side_effect=failing):
            with mock.patch.object(stop, "wait", side_effect=lambda _s: stop.is_set()):
                with self.assertLogs("unidash", level="ERROR") as caught:
                    main._empty_trash_forever(stop)
        self.assertGreaterEqual(len(passes), 3, "the timer stopped at the first failure")
        self.assertTrue(any("trash purge failed" in line for line in caught.output))


class DomainSweepTests(unittest.TestCase):
    """`_sweep_domains_forever`. Heals the one disagreement the two stores can
    have: a server pointing at a domain that no longer exists."""

    def setUp(self):
        # The mirror in the shared test data directory holds whatever an
        # earlier test wrote, and the table is often empty - which is the
        # "cluster lost its data" case the sweep now refuses (see
        # test_hardening.SweepGuardTests). These are about the loop, so they
        # start from a mirror that agrees with a deletion.
        patcher = mock.patch.object(main, "_mirrored_domain_ids", return_value=set())
        patcher.start()
        self.addCleanup(patcher.stop)

    def stop_after_one(self, stop):
        return mock.patch.object(stop, "wait", side_effect=lambda _s: (stop.set(), True)[1])

    def test_it_unassigns_servers_whose_domain_has_gone_and_says_so(self):
        stop = threading.Event()
        with mock.patch.object(main.db, "available", return_value=True), \
             mock.patch.object(main.store, "unassign_unknown_domains",
                               return_value=["mihir", "anish"]) as heal, \
             self.stop_after_one(stop):
            with self.assertLogs("unidash", level="WARNING") as caught:
                main._sweep_domains_forever(stop)
        heal.assert_called_once()
        self.assertIn("unassigned 2 server(s)", caught.output[0])

    def test_nothing_to_heal_is_silent(self):
        stop = threading.Event()
        with mock.patch.object(main.db, "available", return_value=True), \
             mock.patch.object(main.store, "unassign_unknown_domains", return_value=[]), \
             mock.patch.object(main.log, "warning") as warn, \
             self.stop_after_one(stop):
            main._sweep_domains_forever(stop)
        warn.assert_not_called()

    def test_it_does_nothing_at_all_while_the_database_is_unreachable(self):
        """In degraded mode the domain list is whatever the mirror last held.
        Treating a domain as deleted because the database is down would
        unassign the whole fleet."""
        stop = threading.Event()
        with mock.patch.object(main.db, "available", return_value=False), \
             mock.patch.object(main.store, "unassign_unknown_domains") as heal, \
             self.stop_after_one(stop):
            main._sweep_domains_forever(stop)
        heal.assert_not_called()

    def test_a_failed_sweep_is_logged_and_the_timer_survives_it(self):
        stop = threading.Event()
        passes = []

        def failing(_known):
            passes.append(1)
            if len(passes) >= 3:
                stop.set()
            raise RuntimeError("the domain list is unreadable")

        with mock.patch.object(main.db, "available", return_value=True), \
             mock.patch.object(main.store, "unassign_unknown_domains", side_effect=failing), \
             mock.patch.object(stop, "wait", side_effect=lambda _s: stop.is_set()):
            with self.assertLogs("unidash", level="WARNING") as caught:
                main._sweep_domains_forever(stop)
        self.assertGreaterEqual(len(passes), 3)
        self.assertTrue(any("domain sweep failed" in line for line in caught.output))

    def test_a_set_stop_event_ends_the_loop_rather_than_waiting_out_the_clock(self):
        # The shutdown path: the thread is a daemon, but an app that takes a
        # minute to exit reads as a hung shutdown.
        stop = threading.Event()
        stop.set()
        with mock.patch.object(main.db, "available", return_value=True), \
             mock.patch.object(main.store, "unassign_unknown_domains", return_value=[]):
            main._sweep_domains_forever(stop)


class LifespanTests(unittest.TestCase):
    def test_the_timers_start_with_the_app_and_stop_with_it(self):
        """Started with the app and not at import: importing the module - for
        the tests, or the account CLI - must not start timers."""
        # Thread OBJECTS, not names. An earlier test's app can still have a
        # timer winding down when this one starts - daemon threads end when
        # their stop event is seen, not at the instant the client closes -
        # and under coverage, where everything is slower, it routinely did.
        # Its name was then already in `before`, and subtracting names removed
        # the NEW thread of the same name too: a failure that only appeared in
        # CI, which is the one place the suite runs under coverage.
        before = set(threading.enumerate())
        with TestClient(app, base_url="http://testserver"):
            running = {t.name for t in threading.enumerate() if t not in before}
            self.assertIn("unidash-trash", running)
            self.assertIn("unidash-reconcile", running)
            self.assertIn("unidash-domains", running)
            self.assertIn("unidash-audit", running)
            self.assertIn("unidash-recovery", running)
            self.assertIn("unidash-maintenance", running)
            self.assertIn("unidash-acks", running)


class DomainDeleteFailureTests(unittest.TestCase):
    """A domain delete is two writes. The second one is allowed to fail."""

    def setUp(self):
        ratelimit.reset()
        self.addCleanup(_env.reset_database)
        self.client = signed_in()
        main.domain_store._cache.clear()
        main.domain_store.add(DomainCreate(name="Prod"))

    def test_servers_that_cannot_be_cleared_are_left_to_the_sweep(self):
        """The domain row is already gone, so this is a stale label rather
        than a failed delete. Reporting it as a 500 would tell the operator
        the delete did not happen, when it did."""
        with mock.patch.object(main.store, "clear_domain",
                               side_effect=RuntimeError("the inventory is locked")):
            with self.assertLogs("unidash", level="WARNING") as caught:
                response = self.client.delete("/api/domains/prod")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["unassigned"], 0)
        self.assertTrue(any("the sweep will unassign them" in line for line in caught.output))
        self.assertIsNone(main.domain_store.get("prod"))

    def test_deleting_a_domain_that_is_not_there_is_a_404(self):
        self.assertEqual(self.client.delete("/api/domains/nope").status_code, 404)

    def test_renaming_a_domain_that_is_not_there_is_a_404(self):
        response = self.client.patch("/api/domains/nope", json={"name": "New"})
        self.assertEqual(response.status_code, 404)

    def test_a_rename_changes_the_name_and_not_the_id(self):
        """Servers point at the id, and Prometheus has been labelling series
        with it. Renaming changes what it is called, not what it is."""
        response = self.client.patch("/api/domains/prod", json={"name": "Production"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["id"], "prod")
        self.assertEqual(response.json()["name"], "Production")


class MergeFailureTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        self.client = signed_in()
        self.a = self.client.post("/api/servers",
                                  json={"name": "merge-a", "address": "10.77.0.1", "os": "windows"}).json()
        self.b = self.client.post("/api/servers",
                                  json={"name": "merge-b", "address": "10.77.0.2", "os": "windows"}).json()
        self.addCleanup(self.client.delete, f"/api/servers/{self.a['id']}?purge=true")
        self.addCleanup(self.client.delete, f"/api/servers/{self.b['id']}?purge=true")

    def merge(self, into, source):
        return self.client.post(f"/api/servers/{into}/merge", json={"source": source})

    def test_merging_into_a_row_that_is_not_there_is_a_404(self):
        self.assertEqual(self.merge("no-such-id", self.b["id"]).status_code, 404)

    def test_merging_a_source_that_is_not_there_is_a_404(self):
        self.assertEqual(self.merge(self.a["id"], "no-such-id").status_code, 404)

    def test_a_row_that_vanished_between_the_check_and_the_merge_is_a_404(self):
        with mock.patch.object(main.store, "merge", side_effect=KeyError("gone")):
            self.assertEqual(self.merge(self.a["id"], self.b["id"]).status_code, 404)

    def test_a_merge_the_store_refuses_is_a_409_and_says_why(self):
        # A conflict, not a missing row: the two rows exist and may not be
        # folded together, which is a thing a person has to resolve.
        with mock.patch.object(main.store, "merge",
                               side_effect=ValueError("both rows have serials")):
            response = self.merge(self.a["id"], self.b["id"])
        self.assertEqual(response.status_code, 409)
        self.assertIn("both rows have serials", response.json()["detail"])


class ServerPatchTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        self.client = signed_in()
        self.server = self.client.post(
            "/api/servers", json={"name": "patch-me", "address": "10.78.0.1", "os": "windows"}
        ).json()
        self.addCleanup(self.client.delete, f"/api/servers/{self.server['id']}?purge=true")

    def patch(self, **changes):
        return self.client.patch(f"/api/servers/{self.server['id']}", json=changes)

    def test_address_and_addresses_together_are_refused_rather_than_guessed(self):
        """Which list is the one meant? The singular replaces the primary and
        keeps the others, so alongside the plural it is ambiguous."""
        response = self.patch(address="10.78.0.9", addresses=["10.78.0.8"])
        self.assertEqual(response.status_code, 400)
        self.assertIn("not both", response.json()["detail"])

    def test_the_singular_address_replaces_the_primary_and_keeps_the_rest(self):
        self.patch(addresses=["10.78.0.1", "10.78.0.2"])
        body = self.patch(address="10.78.0.9").json()
        self.assertEqual(body["addresses"], ["10.78.0.9", "10.78.0.2"])

    def test_clearing_the_platform_is_allowed(self):
        self.patch(platform="wsl")
        self.assertIsNone(self.patch(platform="").json()["platform"])

    def test_an_admin_can_mark_a_machine_as_a_virtual_machine(self):
        """What the detail page's "Runs on" sends; any OS may be a VM."""
        self.assertEqual(self.patch(platform="vm").json()["platform"], "vm")
        self.assertIsNone(self.patch(platform="").json()["platform"])
        self.assertEqual(self.patch(platform="hyper-v").status_code, 422)

    def test_patching_a_row_that_is_not_there_is_a_404(self):
        response = self.client.patch("/api/servers/no-such-id", json={"name": "x"})
        self.assertEqual(response.status_code, 404)


class AuditReadFailureTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        self.client = signed_in()

    def test_an_unreadable_audit_log_is_a_503_that_says_so(self):
        # Not a 500: the log being unreadable is the database being down,
        # which the rest of the dashboard is already reporting as degraded.
        with mock.patch.object(type(db), "query", side_effect=Exception("connection reset")):
            response = self.client.get("/api/audit")
        self.assertEqual(response.status_code, 503)
        self.assertIn("unreadable", response.json()["detail"])

    def test_it_can_be_filtered_by_action_and_by_actor_together(self):
        db.audit("test.filtered", actor="alice", subject="thing")
        db.audit("test.filtered", actor="bob", subject="thing")
        db.audit("test.other", actor="alice", subject="thing")
        self.addCleanup(_env.reset_database)

        rows = self.client.get("/api/audit?action=test.filtered&actor=alice").json()
        self.assertEqual(rows["total"], 1)
        self.assertEqual(rows["entries"][0]["actor"], "alice")


if __name__ == "__main__":
    unittest.main()
