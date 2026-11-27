"""A grant of every domain, present and future.

Before this, "every domain" could only be expressed as a list of every domain
that existed at the time - and Principal's own docstring says why that is
wrong: the list silently stops being "every" the day a domain is added. So it
is a flag on the account instead, and the first test here is the one that
matters: a domain created AFTER the grant is inside it.

Alongside it, the rule this flag replaced: a viewer may no longer be created
with no domain at all. That used to be allowed for a super admin, as a way of
making an account that saw nothing until it was filed somewhere. It was only
ever reached by forgetting the boxes.
"""

from __future__ import annotations

import json
import unittest
import uuid
from unittest import mock

from fastapi.testclient import TestClient

from tests import _env
from tests._helpers import make_request  # noqa: F401

from app import auth, ratelimit
from app.db import USERS_MIRROR, db
from app.domains import DomainCreate, DomainStore
from app.main import app
from app.users import ROLE_ADMIN, ROLE_DOMAIN_ADMIN, ROLE_VIEWER, UserStore, _coerce

PASSWORD = "Every-Domain-9!"


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


def clean():
    db.execute("TRUNCATE users, domains, user_domains, audit_log RESTART IDENTITY CASCADE")
    users, domains = UserStore(), DomainStore()
    users._cache.clear()
    domains._cache.clear()
    return users, domains


class StoreTests(unittest.TestCase):
    """The flag on the record, in the table, and in the mirror."""

    def setUp(self):
        self.users, self.domains = clean()
        self.domains.add(DomainCreate(name="Prod"))
        self.domains.add(DomainCreate(name="Lab"))

    def tearDown(self):
        # clean() emptied the users table, and every API test that runs after
        # this module signs in as the accounts _env seeds. Put them back, as
        # test_users does - this module sorts first, so forgetting it took
        # twenty-three unrelated tests down with it.
        _env.reset_database()

    def test_the_flag_round_trips_and_keeps_no_list(self):
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, domains=["prod"], all_domains=True)
        record = self.users.record("alice")
        self.assertTrue(record.all_domains)
        # The list is dropped under the flag, like an admin's: a stored list
        # would come back the day the flag was cleared.
        self.assertEqual(record.domains, [])
        self.assertEqual(db.query("SELECT count(*) FROM user_domains WHERE username='alice'")[0][0], 0)

    def test_public_carries_it_and_never_for_an_admin(self):
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, all_domains=True)
        self.assertTrue(self.users.record("alice").public()["all_domains"])
        self.users.upsert("alice", role=ROLE_ADMIN)
        record = self.users.record("alice")
        self.assertFalse(record.all_domains)
        self.assertFalse(record.public()["all_domains"])

    def test_an_edit_that_does_not_mention_it_leaves_it_alone(self):
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, all_domains=True)
        self.users.upsert("alice", hashed="h2")
        self.assertTrue(self.users.record("alice").all_domains)

    def test_the_mirror_carries_it(self):
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, all_domains=True)
        raw = json.loads(USERS_MIRROR.path.read_text(encoding="utf-8"))
        self.assertIs(raw["users"]["alice"]["all_domains"], True)

    def test_a_mirror_read_back_keeps_it(self):
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, all_domains=True)
        store = UserStore()
        with mock.patch.object(type(db), "query", side_effect=Exception("down")):
            record = store.records()["alice"]
        self.assertTrue(record.all_domains)

    def test_coerce_takes_only_a_real_true(self):
        """A mirror is JSON somebody can edit. The string "true" grants nothing."""
        self.assertTrue(_coerce("a", {"password": "h", "role": ROLE_VIEWER, "all_domains": True}).all_domains)
        self.assertFalse(_coerce("a", {"password": "h", "role": ROLE_VIEWER, "all_domains": "true"}).all_domains)
        self.assertFalse(_coerce("a", {"password": "h", "role": ROLE_VIEWER, "all_domains": 1}).all_domains)
        self.assertFalse(_coerce("a", {"password": "h", "role": ROLE_VIEWER}).all_domains)
        # Meaningless for an admin, whatever the file says.
        self.assertFalse(_coerce("a", {"password": "h", "role": ROLE_ADMIN, "all_domains": True}).all_domains)

    def test_restore_from_mirror_brings_it_back(self):
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, all_domains=True)
        db.execute("TRUNCATE users, user_domains CASCADE")
        store = UserStore()
        self.assertEqual(store.restore_from_mirror(), 1)
        self.assertTrue(store.record("alice").all_domains)


class ApiTests(unittest.TestCase):
    """Through the routes, as the accounts that use them."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.tag = uuid.uuid4().hex[:8]
        self.net = "10.{}.{}".format(int(self.tag[0:2], 16), int(self.tag[2:4], 16))
        self.admin = client()
        signed_in = self.admin.post(
            "/api/auth/login", json={"username": "alice", "password": "wonderland"}
        )
        self.assertEqual(signed_in.status_code, 200, signed_in.text)

        self.one = self._domain(f"ad-one-{self.tag}")
        self.two = self._domain(f"ad-two-{self.tag}")
        self.in_one = self._server(f"ad-in-one-{self.tag}", f"{self.net}.1", self.one)
        self.in_two = self._server(f"ad-in-two-{self.tag}", f"{self.net}.2", self.two)
        self.unfiled = self._server(f"ad-unfiled-{self.tag}", f"{self.net}.3", None)

    # -- fixtures ---------------------------------------------------------------

    def _domain(self, name: str) -> str:
        made = self.admin.post("/api/domains", json={"name": name})
        self.assertIn(made.status_code, (200, 201), made.text)
        did = made.json()["id"]
        self.addCleanup(self.admin.delete, f"/api/domains/{did}")
        return did

    def _server(self, name: str, address: str, domain: str | None) -> str:
        body = {"name": name, "address": address, "os": "linux"}
        if domain:
            body["domain"] = domain
        made = self.admin.post("/api/servers", json=body)
        self.assertEqual(made.status_code, 201, made.text)
        sid = made.json()["id"]
        self.addCleanup(self.admin.delete, f"/api/servers/{sid}?purge=1")
        return sid

    def _user(self, name: str, role: str, *, domains=None, all_domains=False, via=None) -> object:
        body = {"username": name, "password": PASSWORD, "role": role, "all_domains": all_domains}
        if domains is not None:
            body["domains"] = domains
        made = (via or self.admin).post("/api/users", json=body)
        if made.status_code == 201:
            self.addCleanup(self.admin.delete, f"/api/users/{name}")
        return made

    def _as(self, name: str) -> TestClient:
        c = client()
        signed_in = c.post("/api/auth/login", json={"username": name, "password": PASSWORD})
        self.assertEqual(signed_in.status_code, 200, signed_in.text)
        return c

    def _visible(self, c: TestClient) -> set[str]:
        """This test's servers the caller can see. Only this test's: the
        inventory is one table for the whole suite, and a viewer of every
        domain rightly sees what other tests left in it."""
        listed = c.get("/api/servers")
        self.assertEqual(listed.status_code, 200, listed.text)
        return {s["id"] for s in listed.json() if self.tag in s["name"]}

    # -- the point of the flag -----------------------------------------------------

    def test_a_domain_created_later_is_inside_the_grant(self):
        name = f"vw-all-{self.tag}"
        self.assertEqual(self._user(name, ROLE_VIEWER, all_domains=True).status_code, 201)
        viewer = self._as(name)
        self.assertEqual(self._visible(viewer), {self.in_one, self.in_two, self.unfiled})

        three = self._domain(f"ad-three-{self.tag}")
        in_three = self._server(f"ad-in-three-{self.tag}", f"{self.net}.4", three)
        # No PATCH to the viewer in between. That is the whole point.
        self.assertIn(in_three, self._visible(viewer))
        self.assertIn(three, {d["id"] for d in viewer.get("/api/domains").json()})

    def test_every_server_includes_the_unfiled_ones(self):
        """The grant is the whole fleet, not the union of the domains: a
        machine nobody has filed yet is inside it too. That is the account
        this exists for - one that watches everything and manages nothing."""
        name = f"vw-all2-{self.tag}"
        self._user(name, ROLE_VIEWER, all_domains=True)
        self.assertIn(self.unfiled, self._visible(self._as(name)))
        # And a list-scoped viewer still does not see it, as before.
        narrow = f"vw-narrow-{self.tag}"
        self._user(narrow, ROLE_VIEWER, domains=[self.one])
        self.assertEqual(self._visible(self._as(narrow)), {self.in_one})

    def test_the_session_says_so(self):
        name = f"vw-all3-{self.tag}"
        self._user(name, ROLE_VIEWER, all_domains=True)
        session = self._as(name).get("/api/auth/session").json()
        self.assertTrue(session["all_domains"])
        self.assertEqual(session["domains"], [])
        # And an admin's session never claims it, whatever the row says.
        self.assertFalse(self.admin.get("/api/auth/session").json()["all_domains"])

    def test_a_domain_admin_with_every_server_changes_every_server(self):
        name = f"da-all-{self.tag}"
        self._user(name, ROLE_DOMAIN_ADMIN, all_domains=True)
        da = self._as(name)
        for sid in (self.in_one, self.in_two, self.unfiled):
            changed = da.patch(f"/api/servers/{sid}", json={"name": f"renamed-{sid[:6]}-{self.tag}"})
            self.assertEqual(changed.status_code, 200, changed.text)
        # Still not an admin: the accounts and the domain list stay shut.
        self.assertEqual(da.post("/api/domains", json={"name": f"no-{self.tag}"}).status_code, 403)

    # -- the rule it replaced -----------------------------------------------------------

    def test_a_scoped_account_with_no_domain_is_refused_for_every_role(self):
        for role in (ROLE_VIEWER, ROLE_DOMAIN_ADMIN):
            refused = self._user(f"hollow-{role}-{self.tag}", role, domains=[])
            self.assertEqual(refused.status_code, 422, (role, refused.text))
            self.assertIn("domain", refused.json()["detail"].lower())

    def test_a_list_sent_with_the_flag_is_dropped_not_kept(self):
        name = f"vw-both-{self.tag}"
        made = self._user(name, ROLE_VIEWER, domains=[self.one], all_domains=True)
        self.assertEqual(made.status_code, 201, made.text)
        self.assertEqual(made.json()["domains"], [])
        self.assertTrue(made.json()["all_domains"])

    def test_an_admin_never_carries_the_flag(self):
        name = f"adm-all-{self.tag}"
        made = self._user(name, ROLE_ADMIN, all_domains=True)
        self.assertEqual(made.status_code, 201, made.text)
        self.assertFalse(made.json()["all_domains"])
        self.assertFalse(auth.config.store.record(name).all_domains)

    # -- switching it on and off ------------------------------------------------------

    def test_turning_it_off_needs_a_list(self):
        name = f"vw-off-{self.tag}"
        self._user(name, ROLE_VIEWER, all_domains=True)
        refused = self.admin.patch(f"/api/users/{name}", json={"all_domains": False})
        self.assertEqual(refused.status_code, 422, refused.text)
        self.assertTrue(auth.config.store.record(name).all_domains)

        changed = self.admin.patch(
            f"/api/users/{name}", json={"all_domains": False, "domains": [self.one]}
        )
        self.assertEqual(changed.status_code, 200, changed.text)
        record = auth.config.store.record(name)
        self.assertFalse(record.all_domains)
        self.assertEqual(record.domains, [self.one])
        self.assertEqual(self._visible(self._as(name)), {self.in_one})

    def test_turning_it_on_drops_the_list(self):
        name = f"vw-on-{self.tag}"
        self._user(name, ROLE_VIEWER, domains=[self.one])
        changed = self.admin.patch(f"/api/users/{name}", json={"all_domains": True})
        self.assertEqual(changed.status_code, 200, changed.text)
        record = auth.config.store.record(name)
        self.assertTrue(record.all_domains)
        self.assertEqual(record.domains, [])

    def test_promoting_to_admin_clears_it(self):
        name = f"vw-promote-{self.tag}"
        self._user(name, ROLE_VIEWER, all_domains=True)
        changed = self.admin.patch(f"/api/users/{name}", json={"role": ROLE_ADMIN})
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertFalse(changed.json()["all_domains"])
        # Demoted again, it holds nothing - not the "everything" it had before.
        refused = self.admin.patch(f"/api/users/{name}", json={"role": ROLE_VIEWER})
        self.assertEqual(refused.status_code, 422, refused.text)

    # -- who may hand it on ---------------------------------------------------------------

    def test_a_narrow_domain_admin_cannot_grant_every_domain(self):
        da_name = f"da-one-{self.tag}"
        self._user(da_name, ROLE_DOMAIN_ADMIN, domains=[self.one])
        refused = self._user(f"vw-wide-{self.tag}", ROLE_VIEWER, all_domains=True, via=self._as(da_name))
        self.assertEqual(refused.status_code, 403, refused.text)
        self.assertIsNone(auth.config.store.record(f"vw-wide-{self.tag}"))

    def test_a_wide_domain_admin_can_and_then_manages_it(self):
        da_name = f"da-wide-{self.tag}"
        self._user(da_name, ROLE_DOMAIN_ADMIN, all_domains=True)
        da = self._as(da_name)
        vw = f"vw-wide2-{self.tag}"
        self.assertEqual(self._user(vw, ROLE_VIEWER, all_domains=True, via=da).status_code, 201)
        # It sees it in its list, and may change it.
        self.assertIn(vw, {u["username"] for u in da.get("/api/users").json()})
        changed = da.patch(f"/api/users/{vw}", json={"all_domains": False, "domains": [self.two]})
        self.assertEqual(changed.status_code, 200, changed.text)

    def test_a_wide_domain_admin_may_also_hand_on_any_list(self):
        da_name = f"da-wide3-{self.tag}"
        self._user(da_name, ROLE_DOMAIN_ADMIN, all_domains=True)
        made = self._user(
            f"vw-listed-{self.tag}", ROLE_VIEWER, domains=[self.one, self.two], via=self._as(da_name)
        )
        self.assertEqual(made.status_code, 201, made.text)

    def test_a_narrow_domain_admin_does_not_see_a_wide_viewer(self):
        """404, not 403: a domain moderator must not learn the names of accounts
        outside its reach, and a viewer that sees everything is outside it."""
        da_name = f"da-narrow-{self.tag}"
        self._user(da_name, ROLE_DOMAIN_ADMIN, domains=[self.one])
        vw = f"vw-hidden-{self.tag}"
        self._user(vw, ROLE_VIEWER, all_domains=True)
        da = self._as(da_name)
        self.assertNotIn(vw, {u["username"] for u in da.get("/api/users").json()})
        self.assertEqual(da.patch(f"/api/users/{vw}", json={"domains": [self.one]}).status_code, 404)
        self.assertEqual(da.delete(f"/api/users/{vw}").status_code, 404)


if __name__ == "__main__":
    unittest.main()
