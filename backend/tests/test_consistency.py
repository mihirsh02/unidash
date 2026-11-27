"""The two failures a single-threaded, happy-path test can never see.

Both were found by review rather than by the suite, which is the point of
writing them down here: they are not "does this work", they are "what happens
when two of these arrive at once" and "what happens when the second of two
stores refuses". Neither question is asked by any other test.
"""

from __future__ import annotations

import threading
import unittest
from unittest import mock

from fastapi.testclient import TestClient

from tests import _env
from tests._helpers import make_request

from app import auth, ratelimit
from app.db import db
from app.api import session as session_api
from app.main import app
from app.users import ROLE_ADMIN, UserStore


def client(host: str = "127.0.0.1") -> TestClient:
    """A client that declares where it is calling from.

    TestClient's default is `("testclient", 50000)`, so `request.client.host`
    is the string "testclient" - neither loopback nor a LAN address. Setup is
    gated on that value, so a test that does not set it is not testing the
    gate, it is testing a third case that cannot happen in production.
    """
    return TestClient(app, base_url="http://testserver", client=(host, 50000))


def _empty_the_users_table() -> None:
    db.execute("TRUNCATE users, user_domains RESTART IDENTITY CASCADE")
    auth.config.store._cache.clear()


def _reseed() -> None:
    """Put back the accounts the rest of the suite signs in with."""
    db.execute("TRUNCATE users, user_domains RESTART IDENTITY CASCADE")
    store = UserStore()
    for name, password in _env.USERS.items():
        store.upsert(name, hashed=auth.hash_password(password), role=ROLE_ADMIN, actor="tests")
    auth.config.store._cache.clear()


class FirstAdminClaimTests(unittest.TestCase):
    """Claiming the first account is a one-time, one-winner operation."""

    def setUp(self):
        ratelimit.reset()
        _empty_the_users_table()

    def tearDown(self):
        _reseed()

    def test_the_first_claim_wins_and_the_second_is_refused(self):
        self.assertTrue(
            auth.config.store.claim_first_admin("first", hashed="plain:one", actor="t")
        )
        self.assertFalse(
            auth.config.store.claim_first_admin("second", hashed="plain:two", actor="t")
        )
        records = auth.config.store.records()
        self.assertEqual(sorted(records), ["first"])
        # And the loser did not overwrite the winner's password, which is what
        # the old upsert-based path did while reporting success to both.
        self.assertEqual(records["first"].password, "plain:one")

    def test_simultaneous_setup_requests_produce_exactly_one_admin(self):
        """Twelve concurrent POSTs to /api/auth/setup, one account.

        Driven through the ROUTE, not the store, because that is where the
        race was. The store has always had a lock around its writes, so
        calling `claim_first_admin` twelve times from twelve threads is
        serialised and proves nothing. The old route did its own
        `store.is_empty()` check OUTSIDE that lock and then called `upsert`,
        so every thread could pass the check before any of them wrote - and
        `upsert` ends in ON CONFLICT DO UPDATE, so they did not collide. With
        twelve different usernames the result was twelve administrators on a
        server that is supposed to have exactly one.

        A test written against the store instead of the route would have
        passed against the broken code, which is how this one started.
        """
        started = threading.Barrier(12)
        statuses: list[int] = []
        lock = threading.Lock()

        def claim(n: int) -> None:
            c = client()
            started.wait()
            try:
                r = c.post(
                    "/api/auth/setup",
                    json={"username": f"racer{n}", "password": "A-Good-Password7!"},
                )
                code = r.status_code
            except Exception:
                code = 0
            with lock:
                statuses.append(code)

        threads = [threading.Thread(target=claim, args=(n,)) for n in range(12)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=60)

        created = [s for s in statuses if s == 201]
        self.assertEqual(
            len(created), 1, f"{len(created)} of {len(statuses)} were told they succeeded: {statuses}"
        )
        self.assertEqual(
            len(auth.config.store.records()),
            1,
            f"accounts created: {sorted(auth.config.store.records())}",
        )

    def test_setup_over_http_is_refused_from_another_machine(self):
        """The endpoint cannot require a session - there is nobody to be - so
        the caller has to be on this host instead.

        End to end, through the route, from two addresses: the same request
        that a LAN client is refused is accepted from loopback, so this cannot
        pass because of some unrelated failure.
        """
        remote = client("192.168.1.50").post(
            "/api/auth/setup",
            json={"username": "remote-claimer", "password": "A-Good-Password7!"},
        )
        self.assertEqual(remote.status_code, 409, remote.text)
        self.assertEqual(auth.config.store.records(), {})

        local = client("127.0.0.1").post(
            "/api/auth/setup",
            json={"username": "local-admin", "password": "A-Good-Password7!"},
        )
        self.assertEqual(local.status_code, 201, local.text)
        self.assertEqual(sorted(auth.config.store.records()), ["local-admin"])

    def test_a_refusal_looks_the_same_as_an_already_claimed_server(self):
        """A stranger must not be able to tell a fresh install from a used one."""
        from app.api.session import _setup_caller_allowed

        self.assertFalse(_setup_caller_allowed(make_request(client="192.168.1.50")))
        # Both paths raise 409 with the same sentence; asserting on the
        # endpoint's two refusal messages being identical is the actual
        # requirement, and they are literals in api/session.py.
        import inspect

        source = inspect.getsource(session_api.create_first_admin)
        self.assertEqual(
            source.count("This server already has accounts."),
            2,
            "the two refusals must be indistinguishable",
        )


class DomainDeleteRecoveryTests(unittest.TestCase):
    """Two stores, no shared transaction, so the first half must be reversible."""

    def setUp(self):
        ratelimit.reset()
        self.c = client()
        self.c.post("/api/auth/login", json={"username": "alice", "password": "wonderland"})
        created = self.c.post("/api/domains", json={"name": "recovery-test"})
        self.assertIn(created.status_code, (200, 201), created.text)
        self.domain_id = created.json()["id"]
        self.server_ids = []
        for i in range(3):
            r = self.c.post(
                "/api/servers",
                json={
                    "name": f"recov-{i}",
                    "addresses": [f"10.60.0.{i + 1}"],
                    "os": "linux",
                    "domain": self.domain_id,
                },
            )
            self.assertEqual(r.status_code, 201, r.text)
            self.server_ids.append(r.json()["id"])

    def _domains_of_my_servers(self) -> list[str | None]:
        by_id = {s["id"]: s for s in self.c.get("/api/servers").json()}
        return [by_id[i]["domain"] for i in self.server_ids if i in by_id]

    def test_a_crash_between_the_two_writes_heals_itself(self):
        """The failure a try/except cannot reach.

        Deleting a domain is two writes to two stores that cannot share a
        transaction. If the process dies between them, no handler runs. The
        ordering is what makes that survivable - the database goes first, so
        the wreckage is servers pointing at a domain that is gone, which is
        recoverable. The other order clears the servers and leaves the domain,
        and nothing anywhere remembers which servers were in it.

        Simulated by doing the first write and then not doing the second, which
        is exactly what a kill -9 leaves behind.
        """
        from app.main import domain_store, store

        self.assertEqual(self._domains_of_my_servers(), [self.domain_id] * 3)

        # First write only: the domain is gone from PostgreSQL. Now stop.
        domain_store.delete(self.domain_id, actor="crash-test")
        self.assertEqual(
            self._domains_of_my_servers(),
            [self.domain_id] * 3,
            "setup is wrong: the servers should still carry the dead domain id",
        )

        # What the sweep does on the next tick, or at the next startup.
        known = {d.id for d in domain_store.list()}
        healed = store.unassign_unknown_domains(known)

        self.assertEqual(len(healed), 3, healed)
        self.assertEqual(self._domains_of_my_servers(), [None, None, None])
        self.domain_id = None  # already deleted; do not let tearDown retry

    def test_the_sweep_leaves_live_assignments_alone(self):
        """It must only touch servers whose domain is actually gone."""
        from app.main import domain_store, store

        known = {d.id for d in domain_store.list()}
        self.assertEqual(store.unassign_unknown_domains(known), [])
        self.assertEqual(self._domains_of_my_servers(), [self.domain_id] * 3)

    def test_servers_are_put_back_when_the_database_delete_fails(self):
        self.assertEqual(self._domains_of_my_servers(), [self.domain_id] * 3)

        from app.domains import DomainStore

        # raise_server_exceptions=False so the 500 comes back as a response
        # rather than being re-raised into the test: what a real client sees
        # is the thing under test.
        failing = TestClient(app, base_url="http://testserver", raise_server_exceptions=False)
        failing.cookies.update(self.c.cookies)
        boom = mock.patch.object(
            DomainStore, "delete", side_effect=RuntimeError("database went away")
        )
        with boom:
            response = failing.delete(f"/api/domains/{self.domain_id}")
        self.assertGreaterEqual(response.status_code, 500)

        # Nothing was touched. The database write goes first now, so a
        # failure there means the inventory was never reached - stronger than
        # the restore-afterwards this used to test, because there is no window
        # in which the two disagree at all.
        self.assertEqual(
            self._domains_of_my_servers(),
            [self.domain_id] * 3,
            "servers were left unassigned by a delete that did not happen",
        )
        self.assertIsNotNone(self.c.get("/api/domains").json())
        self.assertIn(
            self.domain_id, [d["id"] for d in self.c.get("/api/domains").json()]
        )

    def test_a_successful_delete_still_unassigns(self):
        """The recovery path must not have broken the normal one."""
        response = self.c.delete(f"/api/domains/{self.domain_id}")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["unassigned"], 3)
        self.assertEqual(self._domains_of_my_servers(), [None, None, None])
        # setUp's domain is gone; stop tearDown from trying again.
        self.domain_id = None

    def tearDown(self):
        for server_id in self.server_ids:
            self.c.delete(f"/api/servers/{server_id}?purge=true")
        if self.domain_id:
            self.c.delete(f"/api/domains/{self.domain_id}")


if __name__ == "__main__":
    unittest.main()
