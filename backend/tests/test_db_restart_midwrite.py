"""Postgres going away in the middle of a write.

db.py promises degraded mode: a write that cannot reach the database fails
with a 503 that says so, nothing half-made is left behind, and the API picks
the database up again on its own. The circuit-breaker tests in test_db.py
check that promise for a database that is already gone when a call starts.
These check it for the case that is harder to get right: the connection dies
DURING a write - which is what a Postgres restart, a container recreate or an
operator's pg_terminate_backend does to whatever happens to be in flight.

Made deterministic by choosing the moment rather than racing for it. A second
session holds a SHARE lock on user_domains, so the account-create
transaction writes its users row and then waits at the grants; the test sees
that wait in pg_stat_activity (with the transaction's xid assigned, so the row
really is written and uncommitted) and only then terminates the backend. The
idle case - a connection killed between two requests - is the second test.

Needs the right to terminate the API's own backend, which a role has over its
own sessions; the class is skipped, not failed, on a database where it does
not.
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
import unittest
import uuid

from tests import _env  # noqa: F401 - configures the environment first
from tests._helpers import make_request

from app import auth, main
from app.api import accounts
from app.auth import Principal
from app.db import USERS_MIRROR, db
from app.domains import DomainCreate
from app.users import ROLE_ADMIN, ROLE_VIEWER

try:
    import psycopg
except ImportError:  # pragma: no cover - the API boots without it
    psycopg = None

#: The longest any wait here may take. Everything normally happens in
#: milliseconds; this only bounds a failure.
WAIT_SECONDS = 10.0

PASSWORD = "Tiger-Lantern-58"
ADMIN = Principal(username="alice", role=ROLE_ADMIN, domains=())
UNAVAILABLE = (
    "The account database is unavailable; changes cannot be saved right now. Try again shortly."
)


def _wait_until(predicate, what: str) -> None:
    deadline = time.monotonic() + WAIT_SECONDS
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError(f"timed out waiting for {what}")


class DatabaseRestartMidWriteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if psycopg is None or not db.configured or not db.available():
            raise unittest.SkipTest("needs the test database")
        # Can this role terminate a backend at all? Tried on a throwaway
        # session of its own, so a refusal is found before anything is set up.
        victim = psycopg.connect(db.url, autocommit=True)
        try:
            with psycopg.connect(db.url, autocommit=True) as probe:
                try:
                    allowed = probe.execute(
                        "SELECT pg_terminate_backend(%s)", (victim.info.backend_pid,)
                    ).fetchone()[0]
                except psycopg.errors.InsufficientPrivilege:
                    allowed = False
        finally:
            victim.close()
        if not allowed:
            raise unittest.SkipTest("this role may not terminate backends (pg_signal_backend)")

    def setUp(self):
        tag = uuid.uuid4().hex[:8]
        self.name = f"midwrite-{tag}"
        # A clean starting point: a live connection, and no reconnection from
        # an earlier test still waiting for its restores.
        self.assertTrue(db.available())
        db.run_pending_restores()
        self.killer = psycopg.connect(db.url, autocommit=True)
        self.addCleanup(self.killer.close)
        self.domain = main.domain_store.add(DomainCreate(name=f"Midwrite {tag}"), actor="tests").id
        self.addCleanup(main.domain_store.delete, self.domain, actor="tests")
        self.addCleanup(self._forget_account)

    def _forget_account(self):
        if auth.config.store.record(self.name):
            auth.config.store.delete(self.name, actor="tests")

    # -- reading the database from the side -----------------------------------

    def _one(self, sql: str, *params):
        return self.killer.execute(sql, params).fetchone()

    def _count(self, sql: str, *params) -> int:
        return int(self._one(sql, *params)[0])

    def _audited(self, action: str) -> int:
        return self._count(
            "SELECT count(*) FROM audit_log WHERE action = %s AND subject = %s", action, self.name
        )

    def _api_pid(self) -> int:
        """The backend behind the API's one connection."""
        return db.query("SELECT pg_backend_pid()")[0][0]

    def _terminate(self, pid: int) -> None:
        self.assertTrue(self._one("SELECT pg_terminate_backend(%s)", pid)[0])
        _wait_until(
            lambda: self._count("SELECT count(*) FROM pg_stat_activity WHERE pid = %s", pid) == 0,
            "the terminated backend to exit",
        )

    def _mirror_bytes(self) -> bytes:
        return USERS_MIRROR.path.read_bytes() if USERS_MIRROR.path.exists() else b""

    def _assert_recovers(self) -> None:
        """The reconnection queued the mirror restores, the recovery check ran
        them once, and - every one of them being guarded on an empty table -
        they changed nothing."""
        self.assertTrue(db.restore_pending, "a reconnection must queue the mirror restores")
        self.assertIsNone(db.last_error, "the breaker must not be left open for a database that is up")
        def restores() -> int:
            return self._count(
                "SELECT count(*) FROM audit_log WHERE action LIKE %s", "%restored_from_mirror"
            )

        accounts_before, restores_before = self._count("SELECT count(*) FROM users"), restores()
        self.assertTrue(main.recover_once(), "the recovery check runs the queued restores")
        self.assertFalse(db.restore_pending)
        self.assertFalse(main.recover_once(), "once per reconnection")
        self.assertEqual(self._count("SELECT count(*) FROM users"), accounts_before)
        self.assertEqual(self._count("SELECT count(*) FROM users WHERE username = %s", self.name), 1)
        self.assertEqual(restores(), restores_before,
                         "a restore wrote into a database that still had its data")

    # -- the tests -------------------------------------------------------------

    def test_a_create_killed_between_its_statements_leaves_nothing_and_the_next_one_lands(self):
        pid = self._api_pid()
        # The lock wait below must be ended by the kill, not by the API's own
        # 2s lock / 5s statement timeouts. Session settings: they die with the
        # connection, and the cleanup puts them back if it survives.
        db.execute("SET lock_timeout = '60s'")
        db.execute("SET statement_timeout = '60s'")
        self.addCleanup(lambda: db.execute("RESET lock_timeout; RESET statement_timeout"))
        mirror_before = self._mirror_bytes()

        # SHARE conflicts with INSERT and DELETE on user_domains and with
        # nothing a read takes, so the route's "already exists?" check passes
        # and its transaction stops at the grants, after the users row.
        locker = psycopg.connect(db.url)
        self.addCleanup(locker.close)
        locker.execute("SET lock_timeout = '10s'")
        locker.execute("LOCK TABLE user_domains IN SHARE MODE")

        payload = accounts.UserCreate(
            username=self.name, password=PASSWORD, role=ROLE_VIEWER, domains=[self.domain]
        )
        outcome: dict = {}

        def create():
            try:
                outcome["result"] = accounts.create_user(payload, main.domain_store, ADMIN)
            except BaseException as err:  # handed to the assertions below
                outcome["error"] = err

        worker = threading.Thread(target=create, daemon=True)
        worker.start()

        def activity():
            return self._one(
                "SELECT wait_event_type, query, backend_xid IS NOT NULL "
                "FROM pg_stat_activity WHERE pid = %s", pid,
            )

        _wait_until(
            lambda: (row := activity()) and row[0] == "Lock" and "user_domains" in row[1],
            "the create to wait at the grants",
        )
        # Mid-write: the transaction has written (it holds an xid), and what
        # it wrote is not committed, so nobody else can see the account yet.
        self.assertEqual(
            self._count("SELECT count(*) FROM users WHERE username = %s", self.name), 0,
            "the users row was committed before the rest of the write",
        )
        self.assertTrue(activity()[2], "the users row should be written by now")

        self._terminate(pid)
        locker.rollback()
        worker.join(WAIT_SECONDS)
        self.assertFalse(worker.is_alive(), "the request hung on the dead connection")

        # It failed, as a database outage...
        error = outcome.get("error")
        self.assertIsInstance(error, psycopg.OperationalError, outcome)
        with self.assertLogs("unidash", level="ERROR"):
            response = asyncio.run(main._unhandled(make_request(path="/api/users"), error))
        self.assertEqual(response.status_code, 503)
        self.assertEqual(json.loads(response.body)["detail"], UNAVAILABLE)

        # ...cleanly: no account, no grant, no audit row, no mirror rewrite.
        self.assertEqual(self._count("SELECT count(*) FROM users WHERE username = %s", self.name), 0)
        self.assertEqual(
            self._count("SELECT count(*) FROM user_domains WHERE username = %s", self.name), 0
        )
        self.assertEqual(self._audited("user.created"), 0)
        self.assertEqual(self._mirror_bytes(), mirror_before)
        self.assertNotIn(self.name, (USERS_MIRROR.read({}) or {}).get("users", {}))

        # Nothing has asked the database anything since, so the recovery
        # check has nothing to notice yet - and stays quiet rather than
        # dialling a database that is, as far as it knows, fine.
        self.assertFalse(main.recover_once())

        # The next attempt reconnects at once - Postgres is up, only the
        # connection died, so no breaker stands in the way - and lands whole.
        created = accounts.create_user(payload, main.domain_store, ADMIN)
        self.assertEqual(created["username"], self.name)
        self.assertEqual(created["domains"], [self.domain])
        self.assertEqual(
            self._count("SELECT count(*) FROM user_domains WHERE username = %s", self.name), 1
        )
        self.assertEqual(self._audited("user.created"), 1)
        mirrored = USERS_MIRROR.read({})["users"][self.name]
        self.assertEqual(mirrored["domains"], [self.domain])
        self._assert_recovers()

    def test_a_connection_killed_between_requests_fails_one_write_and_the_next_lands(self):
        store = auth.config.store
        store.upsert(self.name, hashed=auth.hash_password(PASSWORD), role=ROLE_VIEWER,
                     domains=[self.domain], actor="tests", create_only=True)
        old_hash = store.record(self.name).password
        mirror_before = self._mirror_bytes()

        # A restart between two requests: the API's connection is gone, and
        # nothing finds out until the next statement.
        self._terminate(self._api_pid())
        new_hash = auth.hash_password("Otter-Compass-93")
        with self.assertRaises(psycopg.OperationalError):
            store.set_password(self.name, new_hash)

        row = self._one(
            "SELECT password_hash, password_changed_at FROM users WHERE username = %s", self.name
        )
        self.assertEqual(row[0], old_hash, "the password changed although the write failed")
        self.assertIsNone(row[1])
        self.assertEqual(self._audited("user.password_changed"), 0)
        self.assertEqual(self._mirror_bytes(), mirror_before)

        store.set_password(self.name, new_hash)
        row = self._one(
            "SELECT password_hash, password_changed_at FROM users WHERE username = %s", self.name
        )
        self.assertEqual(row[0], new_hash)
        self.assertIsNotNone(row[1])
        self.assertEqual(self._audited("user.password_changed"), 1)
        self.assertEqual(USERS_MIRROR.read({})["users"][self.name]["password"], new_hash)
        self._assert_recovers()


if __name__ == "__main__":
    unittest.main()
