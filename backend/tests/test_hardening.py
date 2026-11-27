"""Recovery paths, sessions and the throttle - the review's backend findings.

Each class here pins one item from improvement-scope.md, written from the
failure it describes: the API that could not start with Postgres down, the
empty cluster the sweep read as "every domain deleted", the logout that ended
nothing on the server, the lockout anyone on the LAN could hold, the create
that two admins could both win. The assertion is always the behaviour, never
the implementation, so each of these fails on the code as it was.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from fastapi import HTTPException, Response
from fastapi.testclient import TestClient

from tests import _env
from tests._helpers import clear_held_signouts, fresh_store, make_request

from app import auth, main, ratelimit, reconcile
from app.api import accounts
from app.db import DOMAINS_MIRROR, Database, db
from app.main import app
from app.models import OSKind, Server
from app.store import TooManyAddresses
from app.users import ROLE_ADMIN, ROLE_DOMAIN_ADMIN, ROLE_VIEWER, AccountExists, UserStore

BACKEND = Path(__file__).resolve().parents[1]
DEAD_URL = f"postgresql://unidash:unidash@{_env.DEAD_HOST}:1/unidash_dead_test"


def signed_in(user: str = "alice", password: str = "wonderland") -> TestClient:
    c = TestClient(app, base_url="http://testserver")
    r = c.post("/api/auth/login", json={"username": user, "password": password})
    assert r.status_code == 200, r.text
    return c


# ---------------------------------------------------------------------------
# 1. Starting with the database down, and coming back empty
# ---------------------------------------------------------------------------


class BootWithTheDatabaseDownTests(unittest.TestCase):
    """The API used to crash on import when Postgres was unreachable: the
    grants restore ran `SELECT id FROM domains` unguarded, and Docker
    restart-looped the container - so degraded mode never got its chance."""

    def test_the_app_imports_and_answers_degraded_with_a_dead_database_url(self):
        data = Path(tempfile.mkdtemp(prefix="unidash-deadboot-", dir=_env.TMP))
        # A mirror with an account in it, so there is something to read in
        # degraded mode - and a grant, which is what the crashing restore
        # was trying to re-apply.
        (data / "users.mirror.json").write_text(json.dumps({"users": {
            "ops": {"password": "$argon2id$x", "role": "viewer", "domains": ["prod"]},
        }}), encoding="utf-8")
        env = dict(os.environ)
        env.update({
            "UNIDASH_DATABASE_URL": DEAD_URL,
            "UNIDASH_DATA_DIR": str(data),
            "UNIDASH_TARGETS_FILE": str(data / "targets" / "servers.json"),
        })
        script = (
            "import json\n"
            "from fastapi.testclient import TestClient\n"
            "from app.main import app\n"
            "from app import auth\n"
            "c = TestClient(app, base_url='http://testserver')\n"
            "health = c.get('/api/health')\n"
            "session = c.get('/api/auth/session').json()\n"
            "servers = c.get('/api/servers')\n"
            "print(json.dumps({'degraded': auth.config.degraded, 'session_degraded': session['degraded'],\n"
            "                  'health': health.status_code, 'servers': servers.status_code}))\n"
        )
        done = subprocess.run(  # noqa: S603 - our own interpreter, our own script
            [sys.executable, "-c", script], cwd=BACKEND, env=env,
            capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        result = json.loads(done.stdout.strip().splitlines()[-1])
        self.assertTrue(result["degraded"])
        self.assertTrue(result["session_degraded"])
        self.assertIn(result["health"], (200, 503))
        self.assertEqual(result["servers"], 200, "reads must keep working in degraded mode")

    def test_the_grants_restore_is_zero_rather_than_a_crash_when_the_database_is_down(self):
        store = UserStore()
        store._restored_from = {"ops": {"password": "x", "role": "viewer", "domains": ["prod"]}}
        with mock.patch.object(type(db), "query", side_effect=Exception("connection refused")):
            with self.assertLogs("unidash.users", level="WARNING"):
                self.assertEqual(store.restore_grants_from_mirror(), 0)


class ReconnectionTests(unittest.TestCase):
    """A reconnection re-checks the schema and queues the mirror restores."""

    def test_a_connection_after_a_failure_queues_the_restores(self):
        late = Database(DEAD_URL)
        self.assertFalse(late.available())
        self.assertFalse(late.restore_pending)
        late.url = db.url
        late._down_until = 0.0
        self.assertTrue(late.available())
        self.assertTrue(late.restore_pending, "coming back must queue the restores")
        calls = []
        late.add_restore_hook(lambda: calls.append(1))
        self.assertTrue(late.run_pending_restores())
        self.assertEqual(calls, [1])
        self.assertFalse(late.restore_pending)
        self.assertFalse(late.run_pending_restores(), "the hooks run once per reconnection")
        self.assertEqual(calls, [1])
        late._conn.close()

    def test_a_first_healthy_connection_queues_nothing(self):
        fresh = Database(db.url)
        self.assertTrue(fresh.available())
        self.assertFalse(fresh.restore_pending)
        fresh._conn.close()

    def test_a_dropped_connection_is_a_reconnection_too(self):
        """A container recreated over an empty volume answers on the same
        address; the old connection just closes."""
        working = Database(db.url)
        working.connection().close()
        working.connection()
        self.assertTrue(working.restore_pending)
        working._conn.close()

    def test_a_failing_hook_is_logged_and_the_rest_still_run(self):
        late = Database(db.url)
        late.restore_pending = True
        calls = []
        late.add_restore_hook(lambda: (_ for _ in ()).throw(RuntimeError("boom")))
        late.add_restore_hook(lambda: calls.append(1))
        with self.assertLogs("unidash.db", level="ERROR"):
            late.run_pending_restores()
        self.assertEqual(calls, [1])
        late._conn.close()

    def test_the_app_registers_its_restores_for_a_reconnection(self):
        self.assertIn(main.restore_from_mirrors, db._restore_hooks)

    def test_the_recovery_check_runs_the_restores_once_the_database_is_back(self):
        """Seconds after the reconnection, not on the sweep's minute - and the
        check is what notices the database coming back, with no request."""
        late = Database(DEAD_URL)
        calls = []
        late.add_restore_hook(lambda: calls.append(1))
        self.assertFalse(late.available())
        self.assertFalse(main.recover_once(late), "nothing to restore while it is down")
        late.url = db.url
        late._down_until = 0.0
        self.assertTrue(main.recover_once(late))
        self.assertEqual(calls, [1])
        self.assertFalse(main.recover_once(late), "once per reconnection")
        self.assertEqual(calls, [1])
        late._conn.close()

    def test_the_recovery_check_asks_nothing_of_a_healthy_database(self):
        healthy = Database(db.url)
        with mock.patch.object(healthy, "available") as asked:
            self.assertFalse(main.recover_once(healthy))
        asked.assert_not_called()

    def test_the_recovery_check_writes_held_sign_outs(self):
        healthy = Database(db.url)
        with mock.patch.object(main.auth, "pending_revocations", return_value=["someone"]), \
             mock.patch.object(main.auth, "flush_revocations", return_value=1) as flush:
            main.recover_once(healthy)
        flush.assert_called_once()
        healthy._conn.close()

    def test_the_recovery_timer_survives_a_failing_pass_and_stops_with_the_app(self):
        stop = threading.Event()
        passes = []

        def boom(*_args):
            passes.append(1)
            stop.set()
            raise RuntimeError("boom")

        with mock.patch.object(main, "recover_once", side_effect=boom), \
             self.assertLogs("unidash", level="WARNING"):
            main._recover_forever(stop)
        self.assertEqual(passes, [1])

    def test_startup_does_the_schema_the_restores_and_the_checks_in_order(self):
        order = []
        with mock.patch.object(main, "build_stores", side_effect=lambda: order.append("stores")), \
             mock.patch.object(main.auth, "load_held_signouts", side_effect=lambda: order.append("signouts")), \
             mock.patch.object(main.db, "ensure_schema", side_effect=lambda: order.append("schema")), \
             mock.patch.object(main, "restore_from_mirrors", side_effect=lambda: order.append("restore")), \
             mock.patch.object(main.auth, "describe", side_effect=lambda _c: order.append("describe")), \
             mock.patch.object(main, "_startup_checks", side_effect=lambda: order.append("checks")):
            main.startup()
        # The schema before the stores: the inventory is a table, and building
        # its store imports the old servers.json into it.
        self.assertEqual(order, ["signouts", "schema", "stores", "restore", "describe", "checks"])

    def test_an_unreadable_inventory_does_not_stop_the_start(self):
        with mock.patch.object(main, "build_stores", side_effect=RuntimeError("corrupt")), \
             mock.patch.object(main.auth, "load_held_signouts") as held, \
             mock.patch.object(main.db, "ensure_schema"), \
             mock.patch.object(main, "restore_from_mirrors"), \
             mock.patch.object(main.auth, "describe"), \
             mock.patch.object(main, "_startup_checks"), \
             self.assertLogs("unidash", level="ERROR"):
            main.startup()
        held.assert_called_once()

    def test_an_empty_domains_table_is_refilled_from_the_mirror(self):
        self.addCleanup(_env.reset_database)
        tag = uuid.uuid4().hex[:8]
        db.execute("TRUNCATE domains CASCADE")
        DOMAINS_MIRROR.write({"domains": [{"id": f"dr-{tag}", "name": f"DR {tag}"}]})
        main.domain_store._cache.clear()
        main.restore_from_mirrors()
        self.assertIsNotNone(main.domain_store.get(f"dr-{tag}"))
        db.execute("TRUNCATE domains CASCADE")
        DOMAINS_MIRROR.write({"domains": []})
        main.domain_store._cache.clear()


class SweepGuardTests(unittest.TestCase):
    """An empty domains table beside a mirror that still lists domains is a
    cluster that lost its data - not a deletion - and the sweep must not
    unassign the fleet on the strength of it."""

    def _sweep(self, *, table, mirrored):
        with mock.patch.object(main.db, "available", return_value=True), \
             mock.patch.object(main.db, "run_pending_restores") as restores, \
             mock.patch.object(main.domain_store, "list", return_value=table), \
             mock.patch.object(main, "_mirrored_domain_ids", return_value=mirrored), \
             mock.patch.object(main.store, "unassign_unknown_domains", return_value=[]) as heal:
            main.sweep_domains_once()
        restores.assert_called_once()
        return heal

    def test_an_empty_table_with_a_populated_mirror_unassigns_nothing(self):
        with self.assertLogs("unidash", level="ERROR") as caught:
            heal = self._sweep(table=[], mirrored={"prod"})
        heal.assert_not_called()
        self.assertIn("lost its data", caught.output[0])

    def test_an_empty_table_with_an_empty_mirror_is_a_real_deletion(self):
        heal = self._sweep(table=[], mirrored=set())
        heal.assert_called_once_with(set())

    def test_a_populated_table_sweeps_as_before(self):
        from app.domains import Domain

        heal = self._sweep(table=[Domain(id="prod", name="Prod")], mirrored={"prod", "gone"})
        heal.assert_called_once_with({"prod"})

    def test_the_mirror_reader_takes_ids_from_the_mirror_shape(self):
        DOMAINS_MIRROR.write({"domains": [{"id": "a", "name": "A"}, {"name": "no id"}, "junk"]})
        try:
            self.assertEqual(main._mirrored_domain_ids(), {"a"})
        finally:
            DOMAINS_MIRROR.write({"domains": []})


# ---------------------------------------------------------------------------
# 3. Background polls do not renew the session
# ---------------------------------------------------------------------------


class BackgroundPollTests(unittest.TestCase):
    def _call(self, headers):
        response = Response()
        token = auth.issue_token("alice")
        user = auth.current_user(make_request(headers=headers), response, token)
        return user, response

    def test_a_background_poll_is_authenticated_but_does_not_renew(self):
        user, response = self._call({"X-UniDash-Background": "1"})
        self.assertEqual(user, "alice")
        self.assertNotIn("set-cookie", response.headers)

    def test_any_other_request_still_renews(self):
        user, response = self._call({})
        self.assertEqual(user, "alice")
        self.assertIn("unidash_session=", response.headers["set-cookie"])

    def test_only_the_exact_marker_counts(self):
        _user, response = self._call({"X-UniDash-Background": "0"})
        self.assertIn("set-cookie", response.headers)

    def test_through_the_app(self):
        c = signed_in()
        quiet = c.get("/api/servers", headers={"X-UniDash-Background": "1"})
        self.assertEqual(quiet.status_code, 200)
        self.assertNotIn("set-cookie", quiet.headers)
        busy = c.get("/api/servers")
        self.assertIn("set-cookie", busy.headers)


# ---------------------------------------------------------------------------
# 10. Query timeouts on the connection
# ---------------------------------------------------------------------------


class ConnectionOptionTests(unittest.TestCase):
    def test_the_timeouts_and_keepalives_are_added_to_a_plain_url(self):
        params = Database("postgresql://u:p@h:5432/d").connect_params()
        self.assertIn("statement_timeout=5000", params["options"])
        self.assertIn("lock_timeout=2000", params["options"])
        self.assertEqual(params["keepalives"], "1")
        self.assertIn("tcp_user_timeout", params)
        self.assertEqual((params["host"], params["port"], params["dbname"]), ("h", "5432", "d"))

    def test_what_the_url_says_is_kept(self):
        url = "postgresql://u:p@h/d?keepalives_idle=5&options=-c%20search_path%3Dops&connect_timeout=9"
        params = Database(url).connect_params()
        self.assertEqual(params["keepalives_idle"], "5")
        self.assertEqual(params["connect_timeout"], "9")
        self.assertIn("search_path=ops", params["options"])
        self.assertIn("statement_timeout=5000", params["options"])

    def test_a_url_that_sets_its_own_timeout_is_taken_to_mean_it(self):
        url = "postgresql://u:p@h/d?options=-c%20statement_timeout%3D100"
        options = Database(url).connect_params()["options"]
        self.assertIn("statement_timeout=100", options)
        self.assertNotIn("statement_timeout=5000", options)

    def test_a_live_connection_runs_with_them(self):
        live = Database(db.url)
        self.assertEqual(live.query("SHOW statement_timeout")[0][0], "5s")
        self.assertEqual(live.query("SHOW lock_timeout")[0][0], "2s")
        live._conn.close()


# ---------------------------------------------------------------------------
# 11. No unaudited inventory writes while degraded
# ---------------------------------------------------------------------------


class DegradedWriteTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.client = signed_in()

    def test_a_write_is_refused_while_the_database_is_down(self):
        body = {"name": f"deg-{uuid.uuid4().hex[:6]}", "addresses": ["10.201.0.1"], "os": "linux"}
        with mock.patch.object(db, "available", return_value=False):
            refused = self.client.post("/api/servers", json=body)
            self.assertEqual(refused.status_code, 503)
            self.assertIn("audit log", refused.json()["detail"])
            self.assertEqual(self.client.delete("/api/servers/nope").status_code, 503)
            self.assertEqual(self.client.patch("/api/servers/nope", json={"name": "x"}).status_code, 503)
            self.assertEqual(
                self.client.post("/api/servers/nope/merge", json={"source": "other"}).status_code, 503
            )
            # Reads are what degraded mode is for.
            self.assertEqual(self.client.get("/api/servers").status_code, 200)
        self.assertFalse(any(s.name == body["name"] for s in main.store.list()))

    def test_a_signed_out_write_is_still_a_401_first(self):
        with mock.patch.object(db, "available", return_value=False):
            r = TestClient(app, base_url="http://testserver").delete("/api/servers/nope")
        self.assertEqual(r.status_code, 401)


# ---------------------------------------------------------------------------
# 16. Merging or absorbing past the address limit
# ---------------------------------------------------------------------------


def _addresses(prefix: str, n: int) -> list[str]:
    return [f"{prefix}.{i}" for i in range(1, n + 1)]


class AddressLimitTests(unittest.TestCase):
    def test_absorbing_into_a_full_row_drops_the_address_seen_longest_ago(self):
        st = fresh_store()
        now = datetime.now(timezone.utc)
        st.add(Server(
            name="box", addresses=_addresses("10.50.0", 2), os=OSKind.linux,
            address_seen={"10.50.0.1": now, "10.50.0.2": now - timedelta(days=3)},
        ))
        row, absorbed = st.add_or_absorb(Server(name="BOX", addresses=["10.50.1.1"], os=OSKind.linux))
        self.assertTrue(absorbed)
        self.assertEqual(row.addresses, ["10.50.0.1", "10.50.1.1"])
        self.assertEqual(set(row.address_seen), {"10.50.0.1"})

    def test_absorbing_into_a_full_hand_added_row_drops_its_last_address(self):
        st = fresh_store()
        st.add(Server(name="box", addresses=_addresses("10.56.0", 2), os=OSKind.linux))
        row, _ = st.add_or_absorb(Server(name="box", addresses=["10.56.1.1"], os=OSKind.linux))
        self.assertEqual(row.addresses, ["10.56.0.1", "10.56.1.1"])

    def test_merging_past_the_limit_is_refused_and_writes_nothing(self):
        st = fresh_store()
        a = st.add(Server(name="a", addresses=_addresses("10.51.0", 2), os=OSKind.linux))
        b = st.add(Server(name="b", addresses=_addresses("10.51.1", 2), os=OSKind.linux))
        with self.assertRaises(TooManyAddresses):
            st.merge(a.id, b.id)
        self.assertEqual(len(st.list()), 2)

    def test_a_merge_may_leave_out_only_as_many_droppable_addresses_as_it_must(self):
        st = fresh_store()
        a = st.add(Server(name="a", addresses=_addresses("10.54.0", 2), os=OSKind.linux))
        b = st.add(Server(name="b", addresses=["10.54.1.1"], os=OSKind.linux))
        merged = st.merge(a.id, b.id, drop_if_full=["10.54.0.1", "10.54.0.2"])
        self.assertEqual(sorted(merged.addresses), ["10.54.0.2", "10.54.1.1"])

    def test_a_merge_still_refuses_when_what_it_may_drop_is_not_enough(self):
        st = fresh_store()
        a = st.add(Server(name="a", addresses=_addresses("10.55.0", 2), os=OSKind.linux))
        b = st.add(Server(name="b", addresses=_addresses("10.55.1", 2), os=OSKind.linux))
        with self.assertRaises(TooManyAddresses):
            st.merge(a.id, b.id, drop_if_full=["10.55.0.1"])
        self.assertEqual(len(st.list()), 2)

    def test_a_merge_within_the_limit_still_works(self):
        st = fresh_store()
        a = st.add(Server(name="a", addresses=_addresses("10.52.0", 1), os=OSKind.linux))
        b = st.add(Server(name="b", addresses=_addresses("10.52.1", 1), os=OSKind.linux))
        self.assertEqual(len(st.merge(a.id, b.id).addresses), 2)

    def test_the_route_absorbs_into_a_full_row_and_answers_200(self):
        c = signed_in()
        name = f"full-{uuid.uuid4().hex[:6]}"
        net = f"10.{int(uuid.uuid4().hex[:2], 16)}.{int(uuid.uuid4().hex[:2], 16)}"
        first = c.post("/api/servers", json={"name": name, "addresses": _addresses(net, 2), "os": "linux"})
        self.assertEqual(first.status_code, 201, first.text)
        self.addCleanup(lambda: c.delete(f"/api/servers/{first.json()['id']}"))
        over = c.post("/api/servers", json={"name": name, "addresses": ["10.250.250.250"], "os": "linux"})
        self.assertEqual(over.status_code, 200, over.text)
        self.assertEqual(over.json()["addresses"], [f"{net}.1", "10.250.250.250"])

    def test_reconcile_says_it_once_rather_than_every_pass(self):
        reconcile._refused.clear()
        store = mock.MagicMock()
        rows = [
            Server(name="old", addresses=["10.53.0.1"], os=OSKind.linux, hostname="h"),
            Server(name="new", addresses=["10.53.0.2"], os=OSKind.linux, hostname="h"),
        ]
        store.list.return_value = rows
        store.merge.side_effect = TooManyAddresses("old", 9)
        query = mock.MagicMock(return_value={"status": "success", "data": {"result": [
            {"metric": {"server_id": rows[0].id, "nodename": "h"}},
        ]}})
        with self.assertLogs("unidash.reconcile", level="INFO") as caught:
            reconcile.run_once(store, query)
            reconcile.run_once(store, query)
            reconcile.log.info("sentinel")
        refusals = [line for line in caught.output if "did not merge" in line]
        self.assertEqual(len(refusals), 1, caught.output)
        self.assertTrue(refusals[0].startswith("WARNING"))


# ---------------------------------------------------------------------------
# 18. Logout ends the session on the server
# ---------------------------------------------------------------------------


class ServerSideLogoutTests(unittest.TestCase):
    PASSWORD = "Heron-Ledger-41"

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.name = f"carol{uuid.uuid4().hex[:6]}"
        auth.config.store.upsert(self.name, hashed=auth.hash_password(self.PASSWORD),
                                 role=ROLE_ADMIN, actor="tests")
        self.addCleanup(auth.config.store.delete, self.name, actor="tests")

    def test_ending_sessions_revokes_every_token_and_new_ones_work(self):
        token = auth.issue_token(self.name)
        self.assertEqual(auth.read_token(token), self.name)
        self.assertTrue(auth.config.store.end_sessions(self.name))
        self.assertIsNone(auth.read_token(token))
        self.assertEqual(auth.read_token(auth.issue_token(self.name)), self.name)

    def test_logout_signs_out_every_copy_of_the_cookie(self):
        c = signed_in(self.name, self.PASSWORD)
        copied = c.cookies.get(auth.COOKIE_NAME)
        other = TestClient(app, base_url="http://testserver", cookies={auth.COOKIE_NAME: copied})
        self.assertTrue(other.get("/api/auth/session").json()["authenticated"])
        out = c.post("/api/auth/logout")
        self.assertEqual(out.status_code, 200)
        self.assertTrue(out.json()["sessions_ended"])
        self.assertFalse(other.get("/api/auth/session").json()["authenticated"],
                         "a copy of the cookie outlived the sign-out")

    def test_logout_while_the_database_is_down_still_clears_the_cookie(self):
        self.addCleanup(clear_held_signouts)
        c = signed_in(self.name, self.PASSWORD)
        with mock.patch.object(auth.config.store, "end_sessions", side_effect=Exception("db down")):
            out = c.post("/api/auth/logout")
        self.assertEqual(out.status_code, 200)
        self.assertIn('unidash_session=""', out.headers["set-cookie"])
        # Not "false and nothing done" any more: the sign-out is held, and the
        # answer says it is held rather than written.
        self.assertTrue(out.json()["sessions_ended"])
        self.assertTrue(out.json()["deferred"])
        self.assertIn(self.name, auth.pending_revocations())

    def test_logout_while_the_database_is_down_signs_out_every_copy(self):
        """The copy of the cookie that outlived a sign-out during an outage."""
        self.addCleanup(clear_held_signouts)
        c = signed_in(self.name, self.PASSWORD)
        copied = c.cookies.get(auth.COOKIE_NAME)
        other = TestClient(app, base_url="http://testserver", cookies={auth.COOKIE_NAME: copied})
        self.assertTrue(other.get("/api/auth/session").json()["authenticated"])
        with mock.patch.object(auth.config.store, "end_sessions", side_effect=Exception("db down")):
            out = c.post("/api/auth/logout").json()
        self.assertTrue(out["sessions_ended"])
        self.assertFalse(other.get("/api/auth/session").json()["authenticated"],
                         "a copy of the cookie outlived a sign-out the database could not record")
        self.assertIsNone(auth.read_token(copied))

    def test_a_sign_in_after_a_held_sign_out_works_even_in_the_same_second(self):
        self.addCleanup(clear_held_signouts)
        old = auth.issue_token(self.name)
        auth.revoke_locally(self.name)
        self.assertIsNone(auth.read_token(old))
        fresh = signed_in(self.name, self.PASSWORD)
        self.assertTrue(fresh.get("/api/auth/session").json()["authenticated"])

    def test_a_held_sign_out_is_written_into_the_database_when_it_returns(self):
        self.addCleanup(clear_held_signouts)
        token = auth.issue_token(self.name)
        auth.revoke_locally(self.name)
        before = auth.config.store.record(self.name).session_generation
        self.assertEqual(auth.flush_revocations(), 1)
        self.assertEqual(auth.pending_revocations(), [])
        self.assertEqual(auth.config.store.record(self.name).session_generation, before + 1)
        # The database holds it now, so the token stays dead without the entry.
        self.assertIsNone(auth.read_token(token))
        self.assertEqual(auth.read_token(auth.issue_token(self.name)), self.name)

    def test_a_flush_while_the_database_is_still_down_keeps_the_sign_out(self):
        self.addCleanup(clear_held_signouts)
        auth.revoke_locally(self.name)
        with mock.patch.object(auth.config.store, "end_sessions", side_effect=Exception("still down")):
            self.assertEqual(auth.flush_revocations(), 0)
        self.assertIn(self.name, auth.pending_revocations())

    def test_a_held_sign_out_is_forgotten_once_every_token_it_covers_has_expired(self):
        self.addCleanup(clear_held_signouts)
        auth.revoke_locally(self.name)
        cutoff, _until = auth._revoked[self.name]
        self.assertTrue(auth.locally_revoked(self.name, cutoff))
        self.assertFalse(auth.locally_revoked(self.name, cutoff + 1), "a later session is not covered")
        auth._revoked[self.name] = (cutoff, time.time() - 1)
        self.assertFalse(auth.locally_revoked(self.name, cutoff))
        self.assertNotIn(self.name, auth._revoked)

    def test_the_held_sign_outs_are_bounded(self):
        self.addCleanup(clear_held_signouts)
        with mock.patch.object(auth.sessions, "MAX_REVOKED", 3):
            for n in range(5):
                auth.revoke_locally(f"someone{n}")
        self.assertEqual(len(auth._revoked), 3)
        self.assertIn("someone4", auth._revoked, "the newest is kept")

    def test_a_role_change_ends_sessions_and_a_grant_change_does_not(self):
        from app.domains import DomainCreate

        tag = uuid.uuid4().hex[:6]
        main.domain_store.add(DomainCreate(name=f"Logout {tag}"))
        self.addCleanup(main.domain_store.delete, f"logout-{tag}")
        auth.config.store.upsert(self.name, role=ROLE_DOMAIN_ADMIN, domains=[f"logout-{tag}"])
        token = auth.issue_token(self.name)
        auth.config.store.upsert(self.name, role=ROLE_DOMAIN_ADMIN, all_domains=True)
        self.assertEqual(auth.read_token(token), self.name, "a grant change is not a sign-out")
        auth.config.store.upsert(self.name, role=ROLE_VIEWER, all_domains=True)
        self.assertIsNone(auth.read_token(token), "a demoted role kept its session")

    def test_the_route_says_a_role_change_ended_the_sessions(self):
        body = signed_in().patch(f"/api/users/{self.name}", json={"role": "viewer", "all_domains": True}).json()
        self.assertTrue(body["sessions_ended"])

    def test_a_generation_zero_token_is_fingerprinted_as_before(self):
        """The upgrade that added the column must sign nobody out."""
        import hashlib

        stored = auth.config.store.record(self.name).password
        self.assertEqual(auth._password_epoch(self.name),
                         hashlib.sha256(stored.encode("utf-8")).hexdigest()[:12])

    def test_the_generation_rides_in_the_mirror(self):
        from app.users import _coerce

        auth.config.store.end_sessions(self.name)
        self.assertEqual(auth.config.store.record(self.name).session_generation, 1)
        raw = json.loads((Path(os.environ["UNIDASH_DATA_DIR"]) / "users.mirror.json").read_text("utf-8"))
        self.assertEqual(raw["users"][self.name]["session_generation"], 1)
        self.assertEqual(_coerce(self.name, raw["users"][self.name]).session_generation, 1)
        self.assertEqual(_coerce("x", {"session_generation": "7"}).session_generation, 0)

    def test_an_old_schema_gains_the_column(self):
        old = Database(db.url)
        with old.connection().cursor() as cur:
            cur.execute("ALTER TABLE users DROP COLUMN IF EXISTS session_generation")
            cur.execute("DELETE FROM schema_version")
            cur.execute("INSERT INTO schema_version (version) VALUES (5)")
        self.assertTrue(Database(db.url).ensure_schema())
        with old.connection().cursor() as cur:
            cur.execute("SELECT column_name FROM information_schema.columns WHERE table_name = 'users'")
            self.assertIn("session_generation", {r[0] for r in cur.fetchall()})
        old._conn.close()


# ---------------------------------------------------------------------------
# 19. A growing delay, not a lock
# ---------------------------------------------------------------------------


class GrowingDelayTests(unittest.TestCase):
    CLIENT = "172.28.0.1"

    def setUp(self):
        auth._failures.clear()
        self.addCleanup(auth._failures.clear)

    def _fail(self, n, username="alice"):
        for _ in range(n):
            auth.record_failure(make_request(client=self.CLIENT), username)

    def _age(self, key, seconds):
        auth._failures[key] = [t - seconds for t in auth._failures[key]]

    def _retry_after(self, username="alice"):
        with self.assertRaises(HTTPException) as caught:
            auth.check_not_throttled(make_request(client=self.CLIENT), username)
        self.assertEqual(caught.exception.status_code, 429)
        return int(caught.exception.headers["Retry-After"])

    def test_the_limit_starts_a_short_delay_that_then_lets_the_owner_in(self):
        self._fail(auth.MAX_FAILURES)
        self.assertLessEqual(self._retry_after(), int(auth.THROTTLE_BASE_DELAY))
        self._age("user:alice", auth.THROTTLE_BASE_DELAY + 0.5)
        auth.check_not_throttled(make_request(client=self.CLIENT), "alice")

    def test_the_delay_doubles_with_each_failure_past_the_limit(self):
        self._fail(auth.MAX_FAILURES + 3)
        self.assertEqual(self._retry_after(), int(auth.THROTTLE_BASE_DELAY * 8))

    def test_the_delay_never_exceeds_the_cap_so_nobody_is_locked_out(self):
        self._fail(auth.MAX_FAILURES + 40)
        self.assertLessEqual(self._retry_after(), int(auth.THROTTLE_MAX_DELAY))
        self._age("user:alice", auth.THROTTLE_MAX_DELAY + 0.5)
        auth.check_not_throttled(make_request(client=self.CLIENT), "alice")

    def test_each_bearer_route_has_its_own_counter(self):
        """Ten bad webhook tokens from the gateway used to 429 every agent."""
        for _ in range(auth.MAX_FAILURES + 5):
            with self.assertRaises(HTTPException):
                auth.require_bearer(make_request(client=self.CLIENT), "Bearer wrong", "tok-0123456789",
                                    setting="X", what="webhook")
        with self.assertRaises(HTTPException) as caught:
            auth.require_bearer(make_request(client=self.CLIENT), "Bearer tok-0123456789", "tok-0123456789",
                                setting="X", what="webhook")
        self.assertEqual(caught.exception.status_code, 429)
        # The announce route, same address: unaffected.
        auth.require_bearer(make_request(client=self.CLIENT), "Bearer tok-0123456789", "tok-0123456789",
                            setting="X", what="enrollment")
        # ...and so is sign-in.
        auth.check_not_throttled(make_request(client=self.CLIENT), "alice")

    def test_the_table_stays_under_its_cap_by_evicting_the_oldest(self):
        with mock.patch.object(auth.throttle, "MAX_TRACKED", 5):
            now = time.time()
            for n in range(5):
                auth._failures[f"user:fresh{n}"] = [now - 10 + n]
            auth.record_failure(make_request(client="192.0.2.77"))
            self.assertLessEqual(len(auth._failures), 5)
            self.assertNotIn("user:fresh0", auth._failures, "the oldest goes first")
            self.assertIn("192.0.2.77", auth._failures)

    def test_concurrent_failures_are_all_counted(self):
        def burst():
            for _ in range(50):
                auth.record_failure(make_request(client="192.0.2.88"), "racer")

        threads = [threading.Thread(target=burst) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(len(auth._failures["user:racer"]), 400)


# ---------------------------------------------------------------------------
# 24b. Create is insert-only
# ---------------------------------------------------------------------------


class CreateOnlyTests(unittest.TestCase):
    def setUp(self):
        self.name = f"dup{uuid.uuid4().hex[:6]}"
        self.addCleanup(auth.config.store.delete, self.name, actor="tests")

    def test_a_second_create_is_refused_and_changes_nothing(self):
        store = auth.config.store
        store.upsert(self.name, hashed="$argon2id$first", role=ROLE_ADMIN, create_only=True)
        with self.assertRaises(AccountExists):
            store.upsert(self.name, hashed="$argon2id$second", role=ROLE_VIEWER,
                         all_domains=True, create_only=True)
        record = store.record(self.name)
        self.assertEqual(record.password, "$argon2id$first")
        self.assertEqual(record.role, ROLE_ADMIN)

    def test_two_simultaneous_creates_of_one_name_are_one_201_and_one_409(self):
        results, start = [], threading.Barrier(2)
        payloads = [
            accounts.UserCreate(username=self.name, password="Tiger-Lantern-58", role="admin"),
            accounts.UserCreate(username=self.name, password="Otter-Compass-93", role="admin"),
        ]

        def create(payload):
            start.wait()
            try:
                results.append(("ok", accounts.create_user(payload, main.domain_store, None)))
            except HTTPException as err:
                results.append((err.status_code, None))

        # Both pass the early "already exists?" check - the window the race
        # lived in - so only the insert itself can tell them apart.
        with mock.patch.object(auth.config.store, "record", return_value=None):
            threads = [threading.Thread(target=create, args=(p,)) for p in payloads]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        self.assertEqual(sorted(str(r[0]) for r in results), ["409", "ok"], results)
        winner = auth.config.store.records()[self.name]
        self.assertTrue(auth.verify_password("Tiger-Lantern-58", winner.password)
                        or auth.verify_password("Otter-Compass-93", winner.password))


# ---------------------------------------------------------------------------
# 30. Store guards under the lock, and the write counter
# ---------------------------------------------------------------------------


class StoreGuardTests(unittest.TestCase):
    def test_a_delete_guard_that_refuses_leaves_the_row(self):
        st = fresh_store()
        row = st.add(Server(name="keep", addresses=["10.60.0.1"], os=OSKind.linux))

        def refuse(_row):
            raise PermissionError("not yours")

        with self.assertRaises(PermissionError):
            st.delete(row.id, guard=refuse)
        self.assertEqual([s.id for s in st.list()], [row.id])

    def test_the_delete_guard_sees_the_row_as_it_is_under_the_lock(self):
        st = fresh_store()
        row = st.add(Server(name="moving", addresses=["10.60.0.2"], os=OSKind.linux))
        st.update(row.id, lambda s: s.model_copy(update={"domain": "elsewhere"}))
        seen = []
        self.assertTrue(st.delete(row.id, guard=lambda r: seen.append(r.domain)))
        self.assertEqual(seen, ["elsewhere"])

    def test_a_merge_guard_that_refuses_leaves_both_rows(self):
        st = fresh_store()
        a = st.add(Server(name="a", addresses=["10.60.1.1"], os=OSKind.linux))
        b = st.add(Server(name="b", addresses=["10.60.1.2"], os=OSKind.linux))

        def refuse(_into, _source):
            raise PermissionError("not yours")

        with self.assertRaises(PermissionError):
            st.merge(a.id, b.id, guard=refuse)
        self.assertEqual(len(st.list()), 2)

    def test_the_write_counter_moves_after_the_write_as_well_as_before(self):
        st = fresh_store()
        before = st._writes
        st.add(Server(name="c", addresses=["10.60.2.1"], os=OSKind.linux))
        self.assertEqual(st._writes, before + 2)


if __name__ == "__main__":
    unittest.main()
