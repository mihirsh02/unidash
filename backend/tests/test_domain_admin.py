"""The domain moderator: may change its own domains' servers, and nothing else.

Written from the attacker's side, like test_security.py. Each test is an
attempt by an account that holds one domain to reach past it, and the assertion
is that the attempt fails.

These matter more than most. Before this role existed, no server write route
looked at its target at all - correct for exactly as long as every write was
global-admin-only. The moment a second writing role appeared, every one of
those routes became a hole unless it was fixed, and a check that is correct but
simply not applied to one route passes every unit test of the check. So there
is a test here per route, not per helper.
"""

from __future__ import annotations

import unittest
import uuid

from fastapi.testclient import TestClient

from tests import _env  # noqa: F401
from tests._helpers import make_request  # noqa: F401

from app import auth, ratelimit
from app.main import app
from app.users import ROLE_DOMAIN_ADMIN


ADMIN_PASSWORD = "Domain-Admin7!"


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


class DomainAdminTests(unittest.TestCase):
    """One account, one domain. Two domains exist, and two servers."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()

        # Unique per test. The suite shares one database, and these fixtures
        # are created through the API, which refuses a duplicate domain name -
        # so fixed names make every test after the first fail in setUp.
        self.tag = uuid.uuid4().hex[:8]
        # The addresses have to be unique too: the store refuses an address
        # already monitored by another row, so a fixed 10.61.0.1 collides with
        # whatever the previous test left behind.
        # Six hex characters of the tag, not two: two gave 256 possible
        # networks and twenty-five tests, which collided about as often as the
        # birthday problem says it should.
        self.net = "10.{}.{}".format(int(self.tag[0:2], 16), int(self.tag[2:4], 16))
        self.admin = client()
        signed_in = self.admin.post(
            "/api/auth/login", json={"username": "alice", "password": "wonderland"}
        )
        self.assertEqual(signed_in.status_code, 200, signed_in.text)

        self.mine = self._domain(f"da-mine-{self.tag}")
        self.theirs = self._domain(f"da-theirs-{self.tag}")

        self.server_mine = self._server(f"da-in-mine-{self.tag}", f"{self.net}.1", self.mine)
        self.server_theirs = self._server(f"da-in-theirs-{self.tag}", f"{self.net}.2", self.theirs)
        self.server_unfiled = self._server(f"da-unfiled-{self.tag}", f"{self.net}.3", None)

        created = self.admin.post(
            "/api/users",
            json={
                "username": f"dom-{self.tag}",
                "password": ADMIN_PASSWORD,
                "role": ROLE_DOMAIN_ADMIN,
                "domains": [self.mine],
            },
        )
        self.assertEqual(created.status_code, 201, created.text)
        self.addCleanup(self.admin.delete, f"/api/users/dom-{self.tag}")

        self.dom = client()
        signed_in = self.dom.post(
            "/api/auth/login", json={"username": f"dom-{self.tag}", "password": ADMIN_PASSWORD}
        )
        self.assertEqual(signed_in.status_code, 200, signed_in.text)

    # -- fixtures -------------------------------------------------------------

    def _domain(self, name: str) -> str:
        made = self.admin.post("/api/domains", json={"name": name})
        self.assertIn(made.status_code, (200, 201), made.text)
        domain_id = made.json()["id"]
        # addCleanup, not tearDown: unittest does NOT run tearDown when setUp
        # raises, so one broken fixture used to leave its rows behind and every
        # later test failed on a name or address collision rather than on its
        # own assertion. A cleanup registered the moment the row exists runs
        # whatever happens next.
        self.addCleanup(self.admin.delete, f"/api/domains/{domain_id}")
        return domain_id

    def _server(self, name: str, address: str, domain: str | None) -> str:
        body = {"name": name, "addresses": [address], "os": "linux"}
        if domain:
            body["domain"] = domain
        made = self.admin.post("/api/servers", json=body)
        self.assertEqual(made.status_code, 201, made.text)
        server_id = made.json()["id"]
        # Servers are removed before domains because cleanups run in reverse
        # order of registration, and the domains were registered first.
        self.addCleanup(self.admin.delete, f"/api/servers/{server_id}")
        return server_id

    def _names_it_can_see(self) -> set[str]:
        return {s["name"] for s in self.dom.get("/api/servers").json()}

    # -- isolation holes closed after the review --------------------------------

    def test_a_same_named_server_in_another_domain_is_not_absorbed(self):
        """Adding a server named like one in someone else's domain used to
        attach the caller's address to THAT row and hand the row back."""
        made = self.dom.post("/api/servers", json={
            "name": f"da-in-theirs-{self.tag}", "os": "linux",
            "domain": self.mine, "addresses": [f"{self.net}.9"],
        })
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/servers/{made.json()['id']}")
        self.assertNotEqual(made.json()["id"], self.server_theirs)
        theirs = next(s for s in self.admin.get("/api/servers").json() if s["id"] == self.server_theirs)
        self.assertEqual(theirs["addresses"], [f"{self.net}.2"])

    def test_a_clash_does_not_name_a_server_in_another_domain(self):
        refused = self.dom.post("/api/servers", json={
            "name": f"probe-{self.tag}", "os": "linux", "domain": self.mine, "addresses": [f"{self.net}.2"],
        })
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertNotIn("da-in-theirs", refused.text)
        self.assertNotIn(":9100", refused.text, "no ports for anyone but an admin")

    def test_ports_are_not_sent_to_anyone_but_an_admin(self):
        mine = [s for s in self.dom.get("/api/servers").json()]
        self.assertTrue(mine)
        self.assertTrue(all(s["port"] is None for s in mine), mine)
        admin = {s["id"]: s for s in self.admin.get("/api/servers").json()}
        self.assertEqual(admin[self.server_mine]["port"], 9100)

    def test_a_domain_admin_may_only_scrape_exporters_on_real_machines(self):
        base = {"os": "linux", "domain": self.mine}
        cases = [
            ({"name": f"p1-{self.tag}", "addresses": [f"{self.net}.20"], "port": 9090}, 403),
            ({"name": f"p2-{self.tag}", "addresses": ["prometheus"]}, 400),
            ({"name": f"p3-{self.tag}", "addresses": ["127.0.0.1"]}, 400),
        ]
        for body, code in cases:
            with self.subTest(body=body):
                got = self.dom.post("/api/servers", json={**base, **body})
                self.assertEqual(got.status_code, code, got.text)
        ok = self.dom.post("/api/servers", json={**base, "name": f"p4-{self.tag}", "addresses": [f"db-{self.tag}.example.com"]})
        self.assertEqual(ok.status_code, 201, ok.text)
        self.addCleanup(self.admin.delete, f"/api/servers/{ok.json()['id']}")

    def test_a_serial_cannot_be_set_from_the_browser(self):
        """Pre-claiming a known serial would file that machine's
        announcements into the caller's domain."""
        from app.api.deps import store

        made = self.dom.post("/api/servers", json={
            "name": f"sn-{self.tag}", "os": "linux", "domain": self.mine,
            "addresses": [f"{self.net}.30"], "serial": "SN-SOMEONE-ELSES",
        })
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/servers/{made.json()['id']}")
        self.assertIsNone(store.get(made.json()["id"]).serial)

    # -- what it MAY do -------------------------------------------------------

    def test_it_can_change_a_server_in_its_own_domain(self):
        changed = self.dom.patch(
            f"/api/servers/{self.server_mine}", json={"name": f"da-renamed-{self.tag}"}
        )
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertEqual(changed.json()["name"], f"da-renamed-{self.tag}")

    def test_it_can_create_a_server_in_its_own_domain(self):
        made = self.dom.post(
            "/api/servers",
            json={
                "name": f"da-new-{self.tag}",
                "addresses": [f"{self.net}.9"],
                "os": "linux",
                "domain": self.mine,
            },
        )
        self.assertEqual(made.status_code, 201, made.text)
        self.admin.delete(f"/api/servers/{made.json()['id']}")

    def test_it_can_delete_a_server_in_its_own_domain(self):
        gone = self.dom.delete(f"/api/servers/{self.server_mine}")
        self.assertEqual(gone.status_code, 204, gone.text)

    def test_it_can_change_its_own_password(self):
        changed = self.dom.post(
            "/api/auth/password",
            json={"current_password": ADMIN_PASSWORD, "new_password": "Second-Choice4!"},
        )
        self.assertEqual(changed.status_code, 200, changed.text)

    # -- what it may NOT see --------------------------------------------------

    def test_it_sees_only_its_own_domain(self):
        seen = self._names_it_can_see()
        self.assertIn(f"da-in-mine-{self.tag}", seen)
        self.assertNotIn(f"da-in-theirs-{self.tag}", seen)

    def test_it_does_not_see_unfiled_machines(self):
        """A machine nobody has filed belongs to the fleet, not to a domain."""
        self.assertNotIn(f"da-unfiled-{self.tag}", self._names_it_can_see())

    def test_it_sees_only_the_domains_it_holds(self):
        ids = {d["id"] for d in self.dom.get("/api/domains").json()}
        self.assertIn(self.mine, ids)
        self.assertNotIn(self.theirs, ids)

    # -- what it may NOT change -----------------------------------------------

    def test_it_cannot_change_a_server_in_another_domain(self):
        refused = self.dom.patch(
            f"/api/servers/{self.server_theirs}", json={"name": "stolen"}
        )
        self.assertIn(refused.status_code, (403, 404), refused.text)
        still = self.admin.get("/api/servers").json()
        self.assertIn(f"da-in-theirs-{self.tag}", {s["name"] for s in still})

    def test_it_cannot_delete_a_server_in_another_domain(self):
        refused = self.dom.delete(f"/api/servers/{self.server_theirs}")
        self.assertIn(refused.status_code, (403, 404), refused.text)
        still = self.admin.get("/api/servers").json()
        self.assertIn(f"da-in-theirs-{self.tag}", {s["name"] for s in still})

    def test_it_cannot_change_an_unfiled_server(self):
        refused = self.dom.patch(
            f"/api/servers/{self.server_unfiled}", json={"name": "claimed"}
        )
        self.assertIn(refused.status_code, (403, 404), refused.text)

    def test_it_cannot_delete_an_unfiled_server(self):
        refused = self.dom.delete(f"/api/servers/{self.server_unfiled}")
        self.assertIn(refused.status_code, (403, 404), refused.text)

    def test_it_cannot_create_a_server_in_another_domain(self):
        refused = self.dom.post(
            "/api/servers",
            json={
                "name": f"da-planted-{self.tag}",
                "addresses": [f"{self.net}.8"],
                "os": "linux",
                "domain": self.theirs,
            },
        )
        self.assertIn(refused.status_code, (403, 404), refused.text)

    def test_it_cannot_create_an_unfiled_server(self):
        """Filing nothing would be a way to make a machine it cannot then see."""
        refused = self.dom.post(
            "/api/servers",
            json={"name": f"da-orphan-{self.tag}", "addresses": [f"{self.net}.7"], "os": "linux"},
        )
        self.assertIn(refused.status_code, (403, 404), refused.text)

    def test_it_cannot_move_its_own_server_into_another_domain(self):
        """The dangerous PATCH: legal target, illegal destination."""
        refused = self.dom.patch(
            f"/api/servers/{self.server_mine}", json={"domain": self.theirs}
        )
        self.assertIn(refused.status_code, (403, 404), refused.text)
        after = self.admin.get("/api/servers").json()
        moved = next(s for s in after if s["id"] == self.server_mine)
        self.assertEqual(moved["domain"], self.mine, "the server was moved anyway")

    def test_it_cannot_merge_away_a_server_from_another_domain(self):
        """A merge DELETES the source, so the source needs checking too."""
        refused = self.dom.post(
            f"/api/servers/{self.server_mine}/merge",
            json={"source": self.server_theirs},
        )
        self.assertIn(refused.status_code, (403, 404), refused.text)
        still = self.admin.get("/api/servers").json()
        self.assertIn(f"da-in-theirs-{self.tag}", {s["name"] for s in still})

    # -- what it may NOT administer -------------------------------------------

    def test_it_lists_only_the_viewers_in_its_own_domains(self):
        """It manages accounts now - but only the ones inside its scope."""
        made = self.admin.post(
            "/api/users",
            json={
                "username": f"vw-mine-{self.tag}",
                "password": "Looker-Pass8!",
                "role": "viewer",
                "domains": [self.mine],
            },
        )
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/users/vw-mine-{self.tag}")

        made = self.admin.post(
            "/api/users",
            json={
                "username": f"vw-theirs-{self.tag}",
                "password": "Looker-Pass8!",
                "role": "viewer",
                "domains": [self.theirs],
            },
        )
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/users/vw-theirs-{self.tag}")

        listed = self.dom.get("/api/users")
        self.assertEqual(listed.status_code, 200, listed.text)
        names = {u["username"] for u in listed.json()}
        self.assertIn(f"vw-mine-{self.tag}", names)
        self.assertNotIn(f"vw-theirs-{self.tag}", names)
        self.assertNotIn("alice", names, "a super admin is not a domain moderator's to see")

    def test_it_can_add_a_viewer_in_its_own_domain(self):
        made = self.dom.post(
            "/api/users",
            json={
                "username": f"vw-added-{self.tag}",
                "password": "Looker-Pass8!",
                "role": "viewer",
                "domains": [self.mine],
            },
        )
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/users/vw-added-{self.tag}")
        self.assertEqual(auth.config.store.record(f"vw-added-{self.tag}").role, "viewer")

    def test_it_cannot_add_a_viewer_with_no_domain(self):
        """Nobody can - see the super-admin test below - but the message a
        domain moderator gets must not suggest that somebody else could."""
        refused = self.dom.post(
            "/api/users",
            json={
                "username": f"vw-loose-{self.tag}",
                "password": "Looker-Pass8!",
                "role": "viewer",
                "domains": [],
            },
        )
        self.assertIn(refused.status_code, (403, 422), refused.text)
        self.assertIsNone(auth.config.store.record(f"vw-loose-{self.tag}"))

    def test_not_even_a_super_admin_can_add_a_viewer_with_no_domain(self):
        """This used to be allowed, as a deliberate act that made an account
        seeing nothing until it was filed somewhere. In practice it was only
        ever reached by forgetting the boxes, so it is refused for everyone
        now; "every domain" is how an all-seeing account is made."""
        refused = self.admin.post(
            "/api/users",
            json={
                "username": f"vw-loose2-{self.tag}",
                "password": "Looker-Pass8!",
                "role": "viewer",
                "domains": [],
            },
        )
        self.assertEqual(refused.status_code, 422, refused.text)
        self.assertIsNone(auth.config.store.record(f"vw-loose2-{self.tag}"))

    def test_it_cannot_add_a_viewer_in_another_domain(self):
        refused = self.dom.post(
            "/api/users",
            json={
                "username": f"vw-elsewhere-{self.tag}",
                "password": "Looker-Pass8!",
                "role": "viewer",
                "domains": [self.theirs],
            },
        )
        self.assertEqual(refused.status_code, 403, refused.text)

    def test_it_cannot_add_another_admin_of_any_kind(self):
        for role in ("admin", "domain_admin"):
            with self.subTest(role=role):
                refused = self.dom.post(
                    "/api/users",
                    json={
                        "username": f"esc-{role}-{self.tag}",
                        "password": "Escalate-Pass4!",
                        "role": role,
                        "domains": [self.mine],
                    },
                )
                self.assertEqual(refused.status_code, 403, refused.text)
                self.assertIsNone(auth.config.store.record(f"esc-{role}-{self.tag}"))

    def test_it_can_rename_a_viewer_in_its_own_domain(self):
        self.admin.post(
            "/api/users",
            json={
                "username": f"vw-ren-{self.tag}",
                "password": "Looker-Pass8!",
                "role": "viewer",
                "domains": [self.mine],
            },
        )
        self.addCleanup(self.admin.delete, f"/api/users/vw-ren2-{self.tag}")
        self.addCleanup(self.admin.delete, f"/api/users/vw-ren-{self.tag}")
        changed = self.dom.patch(
            f"/api/users/vw-ren-{self.tag}", json={"username": f"vw-ren2-{self.tag}"}
        )
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertIsNone(auth.config.store.record(f"vw-ren-{self.tag}"))
        moved = auth.config.store.record(f"vw-ren2-{self.tag}")
        self.assertIsNotNone(moved)
        self.assertEqual(list(moved.domains), [self.mine], "the grants did not follow")

    def test_it_cannot_rename_a_viewer_in_another_domain(self):
        self.admin.post(
            "/api/users",
            json={
                "username": f"vw-other-{self.tag}",
                "password": "Looker-Pass8!",
                "role": "viewer",
                "domains": [self.theirs],
            },
        )
        self.addCleanup(self.admin.delete, f"/api/users/vw-other-{self.tag}")
        refused = self.dom.patch(
            f"/api/users/vw-other-{self.tag}", json={"username": f"stolen-{self.tag}"}
        )
        self.assertIn(refused.status_code, (403, 404), refused.text)
        self.assertIsNotNone(auth.config.store.record(f"vw-other-{self.tag}"))

    def test_it_cannot_move_its_viewer_into_another_domain(self):
        self.admin.post(
            "/api/users",
            json={
                "username": f"vw-move-{self.tag}",
                "password": "Looker-Pass8!",
                "role": "viewer",
                "domains": [self.mine],
            },
        )
        self.addCleanup(self.admin.delete, f"/api/users/vw-move-{self.tag}")
        refused = self.dom.patch(
            f"/api/users/vw-move-{self.tag}", json={"domains": [self.theirs]}
        )
        self.assertIn(refused.status_code, (403, 404), refused.text)
        self.assertEqual(
            list(auth.config.store.record(f"vw-move-{self.tag}").domains), [self.mine]
        )

    def test_it_cannot_promote_its_own_viewer(self):
        self.admin.post(
            "/api/users",
            json={
                "username": f"vw-promo-{self.tag}",
                "password": "Looker-Pass8!",
                "role": "viewer",
                "domains": [self.mine],
            },
        )
        self.addCleanup(self.admin.delete, f"/api/users/vw-promo-{self.tag}")
        refused = self.dom.patch(
            f"/api/users/vw-promo-{self.tag}", json={"role": "domain_admin"}
        )
        self.assertEqual(refused.status_code, 403, refused.text)
        self.assertEqual(auth.config.store.record(f"vw-promo-{self.tag}").role, "viewer")

    def test_it_cannot_create_an_account(self):
        refused = self.dom.post(
            "/api/users",
            json={"username": f"sneak-{self.tag}", "password": "Sneaky-Pass5!", "role": "admin"},
        )
        self.assertEqual(refused.status_code, 403, refused.text)

    def test_it_cannot_promote_itself(self):
        """404 rather than 403: its own account is outside what it manages, and
        saying "forbidden" would confirm which accounts exist."""
        refused = self.dom.patch(f"/api/users/dom-{self.tag}", json={"role": "admin"})
        self.assertIn(refused.status_code, (403, 404), refused.text)
        record = auth.config.store.record(f"dom-{self.tag}")
        self.assertEqual(record.role, ROLE_DOMAIN_ADMIN)

    def test_it_cannot_grant_itself_another_domain(self):
        refused = self.dom.patch(
            f"/api/users/dom-{self.tag}", json={"domains": [self.mine, self.theirs]}
        )
        self.assertIn(refused.status_code, (403, 404), refused.text)
        self.assertEqual(
            set(auth.config.store.record(f"dom-{self.tag}").domains), {self.mine}
        )

    def test_it_cannot_create_a_domain(self):
        refused = self.dom.post("/api/domains", json={"name": f"da-invented-{self.tag}"})
        self.assertEqual(refused.status_code, 403, refused.text)

    def test_it_cannot_delete_a_domain_it_holds(self):
        """Holding a domain is not owning the domain list."""
        refused = self.dom.delete(f"/api/domains/{self.mine}")
        self.assertEqual(refused.status_code, 403, refused.text)

    def test_it_cannot_scan_the_network(self):
        """A scan reaches addresses that are in no domain, so it cannot be scoped."""
        refused = self.dom.post("/api/scan", json={"range": f"{self.net}.0/30"})
        self.assertEqual(refused.status_code, 403, refused.text)

    def test_it_cannot_read_the_admin_surfaces(self):
        for path in ("/api/config", "/api/audit", "/api/database", "/api/performance"):
            with self.subTest(path=path):
                self.assertEqual(self.dom.get(path).status_code, 403)


class GrantRequirementTests(unittest.TestCase):
    """A domain moderator with no domain can reach nothing, so it is refused."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.tag = uuid.uuid4().hex[:8]
        self.c = client()
        signed_in = self.c.post(
            "/api/auth/login", json={"username": "alice", "password": "wonderland"}
        )
        self.assertEqual(signed_in.status_code, 200, signed_in.text)

    def test_creating_one_without_a_domain_is_refused(self):
        refused = self.c.post(
            "/api/users",
            json={
                "username": f"hollow-{self.tag}",
                "password": "Hollow-Pass3!",
                "role": ROLE_DOMAIN_ADMIN,
                "domains": [],
            },
        )
        self.assertEqual(refused.status_code, 422, refused.text)
        self.assertIsNone(auth.config.store.record(f"hollow-{self.tag}"))

    def test_promoting_one_and_taking_its_domains_away_is_refused(self):
        """A viewer cannot be made with no domain any more, so the way to
        arrive at a hollow domain moderator is a PATCH that changes the role and
        empties the list in one go. Also refused."""
        dom = self.c.post("/api/domains", json={"name": f"hollow-dom-{self.tag}"}).json()["id"]
        self.addCleanup(self.c.delete, f"/api/domains/{dom}")
        made = self.c.post(
            "/api/users",
            json={
                "username": f"hollow2-{self.tag}",
                "password": "Hollow-Pass3!",
                "role": "viewer",
                "domains": [dom],
            },
        )
        self.assertEqual(made.status_code, 201, made.text)
        try:
            refused = self.c.patch(
                f"/api/users/hollow2-{self.tag}", json={"role": ROLE_DOMAIN_ADMIN, "domains": []}
            )
            self.assertEqual(refused.status_code, 422, refused.text)
            self.assertEqual(auth.config.store.record(f"hollow2-{self.tag}").role, "viewer")
        finally:
            self.c.delete(f"/api/users/hollow2-{self.tag}")


class RenameTests(unittest.TestCase):
    """Changing a username moves this table's primary key."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.tag = uuid.uuid4().hex[:8]
        self.c = client()
        self.assertEqual(
            self.c.post(
                "/api/auth/login", json={"username": "alice", "password": "wonderland"}
            ).status_code,
            200,
        )

    def _make(self, name: str, role: str = "viewer", domains=None) -> None:
        # A scoped account needs a domain now; "every domain" is the one that
        # needs no fixture and cannot collide with another test's.
        body = {"username": name, "password": "Looker-Pass8!", "role": role, "all_domains": True}
        if domains is not None:
            body["domains"] = domains
            body["all_domains"] = False
        made = self.c.post("/api/users", json=body)
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.c.delete, f"/api/users/{name}")

    def test_a_super_admin_can_rename_anyone(self):
        self._make(f"ren-a-{self.tag}")
        self.addCleanup(self.c.delete, f"/api/users/ren-b-{self.tag}")
        changed = self.c.patch(
            f"/api/users/ren-a-{self.tag}", json={"username": f"ren-b-{self.tag}"}
        )
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertTrue(changed.json()["renamed"])
        self.assertIsNone(auth.config.store.record(f"ren-a-{self.tag}"))
        self.assertIsNotNone(auth.config.store.record(f"ren-b-{self.tag}"))

    def test_a_rename_says_the_sessions_are_over(self):
        """The token carries the username, so it stops resolving. Say so."""
        self._make(f"ren-c-{self.tag}")
        self.addCleanup(self.c.delete, f"/api/users/ren-d-{self.tag}")
        changed = self.c.patch(
            f"/api/users/ren-c-{self.tag}", json={"username": f"ren-d-{self.tag}"}
        )
        self.assertTrue(changed.json()["sessions_ended"])

    def test_a_renamed_account_signs_in_under_the_new_name(self):
        self._make(f"ren-e-{self.tag}")
        self.addCleanup(self.c.delete, f"/api/users/ren-f-{self.tag}")
        self.c.patch(f"/api/users/ren-e-{self.tag}", json={"username": f"ren-f-{self.tag}"})
        fresh = client()
        old = fresh.post(
            "/api/auth/login",
            json={"username": f"ren-e-{self.tag}", "password": "Looker-Pass8!"},
        )
        self.assertEqual(old.status_code, 401, "the old name still works")
        new = fresh.post(
            "/api/auth/login",
            json={"username": f"ren-f-{self.tag}", "password": "Looker-Pass8!"},
        )
        self.assertEqual(new.status_code, 200, new.text)

    def test_a_renamed_account_keeps_its_grants(self):
        made = self.c.post("/api/domains", json={"name": f"ren-dom-{self.tag}"})
        self.assertIn(made.status_code, (200, 201), made.text)
        domain_id = made.json()["id"]
        self.addCleanup(self.c.delete, f"/api/domains/{domain_id}")
        self._make(f"ren-g-{self.tag}", domains=[domain_id])
        self.addCleanup(self.c.delete, f"/api/users/ren-h-{self.tag}")
        self.c.patch(f"/api/users/ren-g-{self.tag}", json={"username": f"ren-h-{self.tag}"})
        moved = auth.config.store.record(f"ren-h-{self.tag}")
        self.assertIsNotNone(moved)
        self.assertEqual(list(moved.domains), [domain_id], "ON UPDATE CASCADE did not fire")

    def test_renaming_onto_an_existing_name_is_refused(self):
        """A collision must not silently merge two accounts."""
        self._make(f"ren-i-{self.tag}")
        self._make(f"ren-j-{self.tag}")
        refused = self.c.patch(
            f"/api/users/ren-i-{self.tag}", json={"username": f"ren-j-{self.tag}"}
        )
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertIsNotNone(auth.config.store.record(f"ren-i-{self.tag}"))
        self.assertIsNotNone(auth.config.store.record(f"ren-j-{self.tag}"))

    def test_a_refused_rename_saves_nothing_else_either(self):
        """The rename used to be tried last, after the role and password had
        been written - a 409 about a change that had half happened."""
        self._make(f"ren-m-{self.tag}")
        self._make(f"ren-n-{self.tag}")
        before = auth.config.store.record(f"ren-m-{self.tag}")
        refused = self.c.patch(
            f"/api/users/ren-m-{self.tag}",
            json={"username": f"ren-n-{self.tag}", "password": "Brand-New-Pass9!"},
        )
        self.assertEqual(refused.status_code, 409, refused.text)
        after = auth.config.store.record(f"ren-m-{self.tag}")
        self.assertEqual(after.password, before.password, "the password changed despite the 409")

    def test_two_admins_demoting_each_other_at_once_leave_one_admin(self):
        """Check-then-write was two steps: each request saw the other admin
        still there, and both demotions went through."""
        import threading

        from fastapi import HTTPException

        from app.api import accounts
        from app.api.deps import domain_store

        names = [f"adm-x-{self.tag}", f"adm-y-{self.tag}"]
        for n in names:
            made = self.c.post("/api/users", json={"username": n, "password": "Admin-Pass-77!", "role": "admin"})
            self.assertEqual(made.status_code, 201, made.text)
            self.addCleanup(self.c.delete, f"/api/users/{n}")
        # Only these two are admins for the duration of the race.
        others = [u for u in auth.config.store.admins() if u not in names]
        for u in others:
            auth.config.store.upsert(u, role="viewer", actor="tests")
            self.addCleanup(auth.config.store.upsert, u, role="admin", actor="tests")

        gate = threading.Barrier(2)
        refused = []

        def demote(name):
            gate.wait()
            try:
                accounts.update_user(name, accounts.UserUpdate(role="viewer", all_domains=True), ds=domain_store, actor=None)
            except HTTPException as err:
                refused.append(err.status_code)

        threads = [threading.Thread(target=demote, args=(n,)) for n in names]
        for t in threads:
            t.start()
        for t in threads:
            t.join(20)
        self.assertEqual(refused, [409], "exactly one demotion must be refused")
        self.assertEqual(len([u for u in auth.config.store.admins() if u in names]), 1)

    def test_renaming_to_the_same_name_is_not_a_rename(self):
        self._make(f"ren-k-{self.tag}")
        same = self.c.patch(
            f"/api/users/ren-k-{self.tag}", json={"username": f"ren-k-{self.tag}"}
        )
        self.assertEqual(same.status_code, 200, same.text)
        self.assertFalse(same.json()["renamed"])


if __name__ == "__main__":
    unittest.main()
