"""The side admin: "Server admin" and "Network admin" (users.py, auth/gates.py).

The owner's words: "super admin -> choose between server and network > server
and network admin respectively; server admin > domain moderator > viewer". One
stored role, `side_admin`, and the account's side says which of the two it is.

Written from both sides, like test_account_sides.py, and for every route
family - the write-route trap from the domain moderator's day is the one this
exists to keep shut: a new privileged role must not reach the other side
through a route that only asks "not a viewer". So each family is asked both
halves: the side admin can do on its side what the super admin can, and
cannot see (404, like any hidden row) or change anything on the other side,
nor reach what is the super admin's alone - the audit log, the stack pages,
the other side admins and the super admins.

The fleet is test_account_sides.SideFleet's: two domains, a Linux server in
each, an unfiled Linux server, and two network devices.
"""

from __future__ import annotations

import unittest
from unittest import mock

from fastapi import HTTPException

from tests import _env
from tests._helpers import fresh_agent_keys, fresh_enrolment_codes, fresh_store, make_request
from tests.test_account_sides import PASSWORD, SideFleet, expected_sight

from app import agent, auth, prom
from app import db as db_module
from app.auth import Principal, may_change_server, sees_server
from app.db import Database, db
from app.models import Announcement, OSKind
from app.users import (
    ROLE_ADMIN,
    ROLE_DOMAIN_ADMIN,
    ROLE_SIDE_ADMIN,
    ROLE_VIEWER,
    SIDE_NETWORK,
    SIDE_SERVERS,
    UserStore,
    _coerce,
    role_label,
)


class MigrationTests(unittest.TestCase):
    """An install at v10, whose network admin was a domain moderator on the
    network side, upgraded by a start of this version (schema v12)."""

    def tearDown(self):
        _env.reset_database()

    def test_a_network_domain_admin_becomes_the_network_admin(self):
        old = Database(db.url)
        with old.connection().cursor() as cur:
            cur.execute("ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_side_check")
            cur.execute("ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check")
            cur.execute("ALTER TABLE users ADD CONSTRAINT users_role_check "
                        "CHECK (role IN ('admin', 'domain_admin', 'viewer'))")
            cur.execute("DELETE FROM schema_version")
            cur.execute("INSERT INTO schema_version (version) VALUES (10)")
            cur.execute(
                "INSERT INTO users (username, password_hash, role, side, session_generation) VALUES "
                "('old-net-admin', 'h', 'domain_admin', 'network', 3), "
                "('old-srv-admin', 'h', 'domain_admin', 'servers', 0) ON CONFLICT DO NOTHING"
            )

        upgraded = Database(db.url)
        self.assertTrue(upgraded.ensure_schema())
        upgraded._conn.close()

        with old.connection().cursor() as cur:
            cur.execute("SELECT username, role, side, session_generation FROM users "
                        "WHERE username LIKE 'old-%' ORDER BY username")
            self.assertEqual(cur.fetchall(), [
                # Its sessions end: the open tab was drawn for the old role.
                ("old-net-admin", "side_admin", "network", 4),
                # A servers domain moderator is what it was.
                ("old-srv-admin", "domain_admin", "servers", 0),
            ])
            cur.execute("SELECT max(version) FROM schema_version")
            self.assertEqual(cur.fetchone()[0], db_module.SCHEMA_VERSION)
            # And the database refuses a network domain moderator from here on.
            with self.assertRaises(Exception):
                cur.execute("UPDATE users SET role = 'domain_admin' WHERE username = 'old-net-admin'")
        old._conn.close()

    def test_every_block_runs_again_over_a_table_that_holds_side_admins(self):
        """The whole MIGRATIONS block runs again on a database a failed start
        left half done. Its v2 statement used to re-add the three-role CHECK,
        which a table holding a side admin fails - so it names all four."""
        UserStore().upsert("sa", hashed="h", role=ROLE_SIDE_ADMIN, side=SIDE_NETWORK)
        with db.transaction() as cur:
            cur.execute(db_module.MIGRATIONS)
            cur.execute(db_module.MIGRATIONS)
        rows = db.query("SELECT count(*) FROM pg_constraint WHERE conname IN "
                        "('users_role_check', 'users_role_side_check')")
        self.assertEqual(rows[0][0], 2)
        self.assertEqual(db.query("SELECT role FROM users WHERE username = 'sa'")[0][0], ROLE_SIDE_ADMIN)


class StoreTests(unittest.TestCase):
    def setUp(self):
        db.execute("TRUNCATE users, domains, user_domains, audit_log RESTART IDENTITY CASCADE")
        self.users = UserStore()
        self.users._cache.clear()
        db.execute("INSERT INTO domains (id, name) VALUES ('prod', 'Prod')")

    def tearDown(self):
        _env.reset_database()

    def test_a_side_admin_keeps_no_grant(self):
        """Its reach is its side, by role - a stored grant would come back
        the day it was demoted, as an admin's would."""
        self.users.upsert("sam", hashed="h", role=ROLE_SIDE_ADMIN, domains=["prod"], all_domains=True)
        record = self.users.record("sam")
        self.assertEqual((record.role, record.side, record.domains, record.all_domains),
                         (ROLE_SIDE_ADMIN, SIDE_SERVERS, [], False))
        self.assertEqual(record.public()["side"], "servers")
        self.assertEqual(record.public()["domains"], [])
        self.assertTrue(record.can_write)
        self.assertFalse(record.is_admin)

    def test_the_database_refuses_a_network_domain_admin(self):
        with self.assertRaises(Exception):
            self.users.upsert("nd", hashed="h", role=ROLE_DOMAIN_ADMIN, side=SIDE_NETWORK)
        self.assertIsNone(self.users.record("nd"))

    def test_a_mirror_from_before_v12_reads_its_network_admin_as_one(self):
        net = _coerce("n", {"password": "h", "role": ROLE_DOMAIN_ADMIN, "side": "network"})
        self.assertEqual((net.role, net.side), (ROLE_SIDE_ADMIN, SIDE_NETWORK))
        srv = _coerce("s", {"password": "h", "role": ROLE_SIDE_ADMIN, "side": "servers",
                            "domains": ["prod"], "all_domains": True})
        # A grant somebody wrote into the mirror is not a grant: never shown,
        # never flagged, and the Principal it becomes holds every server by
        # role and no list at all.
        self.assertEqual((srv.role, srv.public()["domains"], srv.all_domains), (ROLE_SIDE_ADMIN, [], False))

    def test_the_labels(self):
        self.assertEqual(role_label(ROLE_SIDE_ADMIN, SIDE_SERVERS), "Server admin")
        self.assertEqual(role_label(ROLE_SIDE_ADMIN, SIDE_NETWORK), "Network admin")
        self.assertEqual(role_label(ROLE_ADMIN, SIDE_SERVERS), "Super admin")


class PrincipalTests(unittest.TestCase):
    ROWS = {"one": {"os": "linux", "domain": "one"}, "unfiled": {"os": "linux", "domain": None},
            "switch": {"os": "network", "domain": None}}

    def test_the_server_admin_holds_every_server_by_role(self):
        sa = Principal(username="s", role=ROLE_SIDE_ADMIN, domains=("one",), side=SIDE_SERVERS)
        self.assertTrue(sa.all_domains)
        self.assertEqual(sa.domains, ())
        self.assertTrue(sa.sees_every_domain)
        # Not the super admin's None: that opens both sides.
        self.assertIsNotNone(sa.scope())
        self.assertTrue(sa.admin_of(SIDE_SERVERS))
        self.assertFalse(sa.admin_of(SIDE_NETWORK))
        self.assertTrue(sa.manages_accounts)
        self.assertEqual({k: (sees_server(sa, r), may_change_server(sa, r)) for k, r in self.ROWS.items()},
                         {"one": (True, True), "unfiled": (True, True), "switch": (False, False)})

    def test_the_network_admin_holds_every_device_and_no_domain(self):
        na = Principal(username="n", role=ROLE_SIDE_ADMIN, domains=("one",), all_domains=True, side=SIDE_NETWORK)
        self.assertFalse(na.all_domains)
        self.assertFalse(na.sees_every_domain)
        self.assertTrue(na.admin_of(SIDE_NETWORK))
        self.assertFalse(na.admin_of(SIDE_SERVERS))
        self.assertEqual({k: (sees_server(na, r), may_change_server(na, r)) for k, r in self.ROWS.items()},
                         {"one": (False, False), "unfiled": (False, False), "switch": (True, True)})


class SideAdminFleet(SideFleet):
    """SideFleet, and its two side admins."""

    def account(self, kind: str):
        if kind not in ("srv-side-admin", "net-side-admin", "srv-side-admin-2"):
            return super().account(kind)
        name = f"sd-{kind}-{self.tag}"
        side = SIDE_NETWORK if kind.startswith("net") else SIDE_SERVERS
        made = self._user(name, ROLE_SIDE_ADMIN, side=side)
        self.assertEqual(made.status_code, 201, made.text)
        return self._sign_in(name, PASSWORD)


class InventoryTests(SideAdminFleet):
    def test_each_side_admin_sees_its_whole_side_and_nothing_else(self):
        self.assertEqual(self.visible(self.account("srv-side-admin")), self.servers_ids)
        self.assertEqual(self.visible(self.account("net-side-admin")), self.network_ids)

    def test_the_prom_scope_is_the_same_side(self):
        for kind, want in (("srv-side-admin", self.servers_ids), ("net-side-admin", self.network_ids)):
            with self.subTest(kind=kind):
                self.account(kind)
                ids = prom.allowed_ids(auth.principal_for(f"sd-{kind}-{self.tag}"))
                self.assertEqual(set(ids) & (self.servers_ids | self.network_ids), want)
        # The table the other kinds are held to is unchanged by the new role.
        self.assertEqual(expected_sight(self)["net-admin"], self.network_ids)

    def test_the_server_admin_changes_every_server_and_no_device(self):
        sa = self.account("srv-side-admin")
        for sid in self.servers_ids:
            changed = sa.patch(f"/api/servers/{sid}", json={
                "role": "database", "thresholds": {"cpu": {"warn": 70, "crit": 90}}})
            self.assertEqual(changed.status_code, 200, (sid, changed.text))
            # Archiving is the same PATCH, and so is filing an unfiled machine.
            self.assertEqual(sa.patch(f"/api/servers/{sid}", json={"state": "inactive"}).status_code, 200)
        filed = sa.patch(f"/api/servers/{self.unfiled}", json={"domain": self.two})
        self.assertEqual(filed.status_code, 200, filed.text)
        for sid in self.network_ids:
            with self.subTest(sid=sid):
                self.assertEqual(sa.patch(f"/api/servers/{sid}", json={"name": "x-" + sid[:6]}).status_code, 404)
                self.assertEqual(sa.delete(f"/api/servers/{sid}").status_code, 404)
                self.assertEqual(sa.post(f"/api/servers/{sid}/merge", json={"source": self.linux_one}).status_code, 404)
                self.assertEqual(sa.post(f"/api/servers/{self.linux_one}/merge", json={"source": sid}).status_code, 404)

    def test_the_server_admin_adds_merges_and_deletes_servers_anywhere_on_its_side(self):
        sa = self.account("srv-side-admin")
        # Unfiled: a domain moderator may not make one, the Server admin may.
        made = sa.post("/api/servers", json={"name": f"sd-sa-new-{self.tag}", "os": "linux",
                                             "addresses": [f"{self.net}.40"]})
        self.assertEqual(made.status_code, 201, made.text)
        new = made.json()["id"]
        self.addCleanup(self.admin.delete, f"/api/servers/{new}")
        twin = self._server(f"sd-sa-twin-{self.tag}", 41, "linux", self.two)
        merged = sa.post(f"/api/servers/{new}/merge", json={"source": twin})
        self.assertEqual(merged.status_code, 200, merged.text)
        self.assertEqual(sa.delete(f"/api/servers/{new}").status_code, 204)
        # And never a network device, nor a server turned into one.
        refused = sa.post("/api/servers", json={"name": f"sd-sa-sw-{self.tag}", "os": "network",
                                                "addresses": [f"{self.net}.42"]})
        self.assertEqual(refused.status_code, 403, refused.text)
        self.assertEqual(sa.patch(f"/api/servers/{self.linux_one}", json={"os": "network"}).status_code, 403)

    def test_the_server_admin_is_still_shown_no_ports_and_scrapes_only_the_defaults(self):
        """The ports and a target's port are the super admin's (servers._is_admin):
        a port reaches the services inside the stack, which are neither side's."""
        sa = self.account("srv-side-admin")
        listed = {s["id"]: s for s in sa.get("/api/servers").json()}
        self.assertIsNone(listed[self.linux_one]["port"])
        refused = sa.patch(f"/api/servers/{self.linux_one}", json={"port": 5432})
        self.assertEqual(refused.status_code, 403, refused.text)

    def test_the_network_admin_changes_every_device_and_no_server(self):
        na = self.account("net-side-admin")
        for sid in self.network_ids:
            typed = na.patch(f"/api/servers/{sid}", json={"device_type": "firewall"})
            self.assertEqual(typed.status_code, 200, typed.text)
            self.assertEqual(typed.json()["device_type"], "firewall")
        made = na.post("/api/servers", json={"name": f"sd-na-new-{self.tag}", "os": "network",
                                             "addresses": [f"{self.net}.50"], "device_type": "router"})
        self.assertEqual(made.status_code, 201, made.text)
        self.assertEqual(na.delete(f"/api/servers/{made.json()['id']}").status_code, 204)
        for sid in self.servers_ids:
            with self.subTest(sid=sid):
                self.assertEqual(na.patch(f"/api/servers/{sid}", json={"name": "x-" + sid[:6]}).status_code, 404)
                self.assertEqual(na.delete(f"/api/servers/{sid}").status_code, 404)
        refused = na.post("/api/servers", json={"name": f"sd-na-l-{self.tag}", "os": "linux",
                                                "addresses": [f"{self.net}.51"]})
        self.assertEqual(refused.status_code, 403, refused.text)


class DomainTests(SideAdminFleet):
    def test_the_server_admin_keeps_the_domain_list(self):
        sa = self.account("srv-side-admin")
        self.assertTrue({self.one, self.two} <= {d["id"] for d in sa.get("/api/domains").json()})
        made = sa.post("/api/domains", json={"name": f"sd-sa-dom-{self.tag}"})
        self.assertEqual(made.status_code, 201, made.text)
        did = made.json()["id"]
        self.assertEqual(sa.patch(f"/api/domains/{did}", json={"name": f"sd-sa-dom2-{self.tag}"}).status_code, 200)
        self.assertEqual(sa.delete(f"/api/domains/{did}").status_code, 200)

    def test_nobody_else_below_the_super_admin_does(self):
        signed_in = {kind: self.account(kind) for kind in ("net-side-admin", "srv-admin-all")}
        for kind, c in signed_in.items():
            with self.subTest(kind=kind):
                self.assertEqual(c.post("/api/domains", json={"name": f"sd-no-{kind}-{self.tag}"}).status_code, 403)
                self.assertEqual(c.patch(f"/api/domains/{self.one}", json={"name": "taken"}).status_code, 403)
                self.assertEqual(c.delete(f"/api/domains/{self.one}").status_code, 403)
        self.assertEqual(signed_in["net-side-admin"].get("/api/domains").json(), [])

    def test_the_scan_is_the_server_admins_and_not_the_network_admins(self):
        # A public range is refused (400) after the gate, so nothing is probed.
        body = {"range": "8.8.8.0/30"}
        self.assertEqual(self.account("srv-side-admin").post("/api/scan", json=body).status_code, 400)
        self.assertEqual(self.account("net-side-admin").post("/api/scan", json=body).status_code, 403)
        self.assertEqual(self.account("srv-admin-all").post("/api/scan", json=body).status_code, 403)


class AgentTests(SideAdminFleet):
    def setUp(self):
        super().setUp()
        self.codes = fresh_enrolment_codes()
        patcher = mock.patch.object(agent, "enrolment_codes", return_value=self.codes)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_the_server_admin_makes_lists_and_revokes_enrolment_codes(self):
        sa = self.account("srv-side-admin")
        made = sa.post("/api/agent/enrolment-codes", json={"note": "rack 5"})
        self.assertEqual(made.status_code, 201, made.text)
        self.assertEqual([c["id"] for c in sa.get("/api/agent/enrolment-codes").json()], [made.json()["id"]])
        self.assertEqual(sa.delete(f"/api/agent/enrolment-codes/{made.json()['id']}").status_code, 204)

    def test_nobody_else_below_the_super_admin_does(self):
        for kind in ("net-side-admin", "srv-admin-all"):
            with self.subTest(kind=kind):
                c = self.account(kind)
                self.assertEqual(c.post("/api/agent/enrolment-codes", json={}).status_code, 403)
                self.assertEqual(c.get("/api/agent/enrolment-codes").status_code, 403)
                self.assertEqual(c.delete("/api/agent/enrolment-codes/x").status_code, 403)

    def test_the_agent_key_reset_is_the_rows_side_admins(self):
        sa, na, da = self.account("srv-side-admin"), self.account("net-side-admin"), self.account("srv-admin")
        with mock.patch.object(agent, "agent_keys", return_value=fresh_agent_keys()):
            self.assertEqual(sa.post(f"/api/servers/{self.unfiled}/agent-key/reset").status_code, 204)
            self.assertEqual(sa.post(f"/api/servers/{self.switch}/agent-key/reset").status_code, 404)
            self.assertEqual(na.post(f"/api/servers/{self.linux_one}/agent-key/reset").status_code, 404)
            # A domain moderator sees its server, and is still not the side's admin.
            self.assertEqual(da.post(f"/api/servers/{self.linux_one}/agent-key/reset").status_code, 403)
            self.assertEqual(da.post(f"/api/servers/{self.linux_two}/agent-key/reset").status_code, 404)


class CodeEnrolsServersOnlyTests(unittest.TestCase):
    """A code is made by the super admin or the Server admin, and enrols a
    server. The route, called directly, as test_enrolment does."""

    def setUp(self):
        auth._failures.clear()
        self.st = fresh_store()
        self.codes = fresh_enrolment_codes()
        for patcher in (
            mock.patch.object(agent, "agent_keys", return_value=fresh_agent_keys()),
            mock.patch.object(agent, "enrolment_codes", return_value=self.codes),
            mock.patch.object(agent, "check_reachability", side_effect=lambda a, p: (list(a), [])),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(auth._failures.clear)

    def announce(self, ann, bearer):
        return agent.announce(ann, make_request(client="10.9.9.9"), f"Bearer {bearer}", self.st)

    def test_a_code_does_not_admit_a_network_device(self):
        code = self.codes.create()
        ann = Announcement(serial="SN-SW", hostname="sw", os=OSKind.network, addresses=["10.1.0.9"])
        with self.assertRaises(HTTPException) as ctx:
            self.announce(ann, code.code)
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertIn("enrolment code", ctx.exception.detail)
        self.assertEqual(self.st.list(), [])
        # Not spent: the same code still enrols a server.
        self.assertEqual(self.codes.list()[0].state, "active")
        server = Announcement(serial="SN-SRV", hostname="srv", os=OSKind.linux, addresses=["10.1.0.10"])
        self.assertTrue(self.announce(server, code.code).created)


class IncidentTests(SideAdminFleet):
    @staticmethod
    def silence(server_id=None, *, regex=False):
        matchers = [{"name": "alertname", "value": "Down"}]
        if server_id:
            matchers.append({"name": "server_id", "value": server_id, "isRegex": regex})
        return {"matchers": matchers, "duration_minutes": 60, "comment": "patching"}

    def test_a_side_admin_silences_by_server_on_its_side_only(self):
        sa, na = self.account("srv-side-admin"), self.account("net-side-admin")
        self.assertEqual(sa.post("/api/alerts/silence", json=self.silence(self.unfiled)).status_code, 201)
        self.assertEqual(sa.post("/api/alerts/silence", json=self.silence(self.switch)).status_code, 404)
        self.assertEqual(na.post("/api/alerts/silence", json=self.silence(self.router)).status_code, 201)
        self.assertEqual(na.post("/api/alerts/silence", json=self.silence(self.linux_two)).status_code, 404)

    def test_an_alertname_wide_or_regex_silence_stays_the_super_admins(self):
        for kind in ("srv-side-admin", "net-side-admin"):
            with self.subTest(kind=kind):
                c = self.account(kind)
                self.assertEqual(c.post("/api/alerts/silence", json=self.silence()).status_code, 403)
                regex = self.silence(self.unfiled if kind.startswith("srv") else self.switch, regex=True)
                self.assertEqual(c.post("/api/alerts/silence", json=regex).status_code, 403)
        self.assertEqual(self.admin.post("/api/alerts/silence", json=self.silence()).status_code, 201)

    def test_acknowledgements_follow_the_side(self):
        self.am.alert("fpsrv9", "Down", server_id=self.unfiled)
        self.am.alert("fpnet9", "Down", server_id=self.router)
        self.am.alert("fpstack", "PrometheusDown")
        sa, na = self.account("srv-side-admin"), self.account("net-side-admin")
        self.assertEqual(sa.post("/api/alerts/ack", json={"fingerprint": "fpsrv9"}).status_code, 201)
        self.assertEqual(sa.post("/api/alerts/ack", json={"fingerprint": "fpnet9"}).status_code, 404)
        self.assertEqual(na.post("/api/alerts/ack", json={"fingerprint": "fpnet9"}).status_code, 201)
        self.assertEqual(na.delete("/api/alerts/ack/fpsrv9").status_code, 404)
        # An alert about no server - the stack's own - is the super admin's.
        self.assertEqual(sa.post("/api/alerts/ack", json={"fingerprint": "fpstack"}).status_code, 403)
        self.assertEqual(sa.delete("/api/alerts/ack/fpsrv9").status_code, 204)

    def test_maintenance_windows(self):
        sa, na = self.account("srv-side-admin"), self.account("net-side-admin")
        on_server = sa.post("/api/maintenance", json={"reason": "patch", "duration_minutes": 60,
                                                      "server_id": self.unfiled})
        self.assertEqual(on_server.status_code, 201, on_server.text)
        self.addCleanup(self.admin.delete, f"/api/maintenance/{on_server.json()['id']}")
        # A whole domain: the super admin's and the Server admin's, who holds
        # every machine that could ever be filed there.
        on_domain = sa.post("/api/maintenance", json={"reason": "move", "duration_minutes": 60,
                                                      "domain_id": self.two})
        self.assertEqual(on_domain.status_code, 201, on_domain.text)
        self.addCleanup(self.admin.delete, f"/api/maintenance/{on_domain.json()['id']}")
        self.assertEqual(sa.post("/api/maintenance", json={"reason": "x", "duration_minutes": 60,
                                                           "server_id": self.switch}).status_code, 404)
        on_device = na.post("/api/maintenance", json={"reason": "firmware", "duration_minutes": 60,
                                                      "server_id": self.switch})
        self.assertEqual(on_device.status_code, 201, on_device.text)
        self.addCleanup(self.admin.delete, f"/api/maintenance/{on_device.json()['id']}")
        self.assertEqual(na.post("/api/maintenance", json={"reason": "x", "duration_minutes": 60,
                                                           "domain_id": self.one}).status_code, 404)
        self.assertEqual(na.delete(f"/api/maintenance/{on_domain.json()['id']}").status_code, 404)
        self.assertEqual(sa.delete(f"/api/maintenance/{on_device.json()['id']}").status_code, 404)
        # A domain moderator holding the domain still may not.
        da = self.account("srv-admin")
        self.assertEqual(da.post("/api/maintenance", json={"reason": "x", "duration_minutes": 60,
                                                           "domain_id": self.one}).status_code, 403)


class SuperAdminOnlyTests(SideAdminFleet):
    """What belongs to neither side stays the super admin's."""

    def test_the_audit_log_and_the_stack_pages(self):
        for kind in ("srv-side-admin", "net-side-admin"):
            c = self.account(kind)
            for path in ("/api/audit", "/api/config", "/api/database", "/api/backups", "/api/performance",
                         "/api/client-errors", "/api/auth/verify-admin"):
                with self.subTest(kind=kind, path=path):
                    self.assertEqual(c.get(path).status_code, 403)
            with self.subTest(kind=kind, path="/api/digest/send"):
                self.assertEqual(c.post("/api/digest/send").status_code, 403)
        self.assertEqual(self.admin.get("/api/audit").status_code, 200)

    def test_the_session_says_what_each_is(self):
        sa = self.account("srv-side-admin").get("/api/auth/session").json()
        self.assertEqual((sa["role"], sa["side"], sa["is_admin"], sa["is_side_admin"], sa["can_write"]),
                         (ROLE_SIDE_ADMIN, "servers", False, True, True))
        # Every server, by role: what the grant picker offers it to hand on.
        self.assertTrue(sa["all_domains"])
        self.assertEqual(sa["domains"], [])
        na = self.account("net-side-admin").get("/api/auth/session").json()
        self.assertEqual((na["role"], na["side"], na["is_admin"], na["is_side_admin"], na["all_domains"]),
                         (ROLE_SIDE_ADMIN, "network", False, True, False))


class AccountTests(SideAdminFleet):
    """Who a side admin may make, see, change and delete."""

    def names(self, c) -> set[str]:
        listed = c.get("/api/users")
        self.assertEqual(listed.status_code, 200, listed.text)
        return {u["username"] for u in listed.json()}

    def test_the_super_admin_makes_both_side_admins_and_no_network_domain_admin(self):
        for side in ("servers", "network"):
            with self.subTest(side=side):
                made = self._user(f"sd-mk-{side}-{self.tag}", ROLE_SIDE_ADMIN, side=side)
                self.assertEqual(made.status_code, 201, made.text)
                self.assertEqual((made.json()["role"], made.json()["side"]), (ROLE_SIDE_ADMIN, side))
        refused = self._user(f"sd-mk-nd-{self.tag}", ROLE_DOMAIN_ADMIN, side="network")
        self.assertEqual(refused.status_code, 422, refused.text)

    def test_the_server_admin_makes_domain_admins_and_viewers_on_its_side(self):
        sa = self.account("srv-side-admin")
        cases = [
            (f"sd-sa-da-{self.tag}", ROLE_DOMAIN_ADMIN, {"domains": [self.one, self.two]}),
            (f"sd-sa-daall-{self.tag}", ROLE_DOMAIN_ADMIN, {"all_domains": True}),
            (f"sd-sa-v-{self.tag}", ROLE_VIEWER, {"domains": [self.two]}),
        ]
        for name, role, grant in cases:
            with self.subTest(name=name):
                made = self._user(name, role, side="servers", via=sa, **grant)
                self.assertEqual(made.status_code, 201, made.text)
        # And a domain moderator still needs a domain, from the Server admin too.
        self.assertEqual(self._user(f"sd-sa-empty-{self.tag}", ROLE_DOMAIN_ADMIN, via=sa).status_code, 422)
        self.assertTrue({name for name, _, _ in cases} <= self.names(sa))

    def test_the_server_admin_makes_nothing_above_or_beside_it(self):
        sa = self.account("srv-side-admin")
        for name, role, side in (
            (f"sd-sa-x1-{self.tag}", ROLE_ADMIN, None),
            (f"sd-sa-x2-{self.tag}", ROLE_SIDE_ADMIN, "servers"),
            (f"sd-sa-x3-{self.tag}", ROLE_SIDE_ADMIN, "network"),
            (f"sd-sa-x4-{self.tag}", ROLE_VIEWER, "network"),
        ):
            with self.subTest(role=role, side=side):
                refused = self._user(name, role, side=side, via=sa)
                self.assertEqual(refused.status_code, 403, refused.text)
                self.assertIsNone(auth.config.store.record(name))

    def test_the_server_admin_sees_and_manages_only_its_side_below_it(self):
        self.account("net-viewer")
        self.account("net-side-admin")
        self.account("srv-side-admin-2")
        self.account("srv-admin")
        self.account("srv-viewer-all")
        sa = self.account("srv-side-admin")
        seen = self.names(sa)
        self.assertTrue({f"sd-srv-admin-{self.tag}", f"sd-srv-viewer-all-{self.tag}",
                         f"sd-srv-side-admin-{self.tag}"} <= seen)
        for hidden in ("alice", f"sd-net-viewer-{self.tag}", f"sd-net-side-admin-{self.tag}",
                       f"sd-srv-side-admin-2-{self.tag}"):
            with self.subTest(hidden=hidden):
                self.assertNotIn(hidden, seen)
                # 404, as for any account it cannot see: 403 would confirm the name.
                self.assertEqual(sa.patch(f"/api/users/{hidden}", json={"password": PASSWORD + "x"}).status_code, 404)
                self.assertEqual(sa.delete(f"/api/users/{hidden}").status_code, 404)

    def test_the_server_admin_moves_its_accounts_between_the_roles_below_it(self):
        sa = self.account("srv-side-admin")
        name = f"sd-sa-mv-{self.tag}"
        self.assertEqual(self._user(name, ROLE_VIEWER, domains=[self.one], via=sa).status_code, 201)
        promoted = sa.patch(f"/api/users/{name}", json={"role": ROLE_DOMAIN_ADMIN})
        self.assertEqual(promoted.status_code, 200, promoted.text)
        self.assertEqual(promoted.json()["role"], ROLE_DOMAIN_ADMIN)
        for role in (ROLE_SIDE_ADMIN, ROLE_ADMIN):
            with self.subTest(role=role):
                self.assertEqual(sa.patch(f"/api/users/{name}", json={"role": role}).status_code, 403)
        refused = sa.patch(f"/api/users/{name}", json={"side": "network", "role": ROLE_VIEWER, "domains": []})
        self.assertEqual(refused.status_code, 403, refused.text)
        self.assertEqual(auth.config.store.record(name).role, ROLE_DOMAIN_ADMIN)
        self.assertEqual(sa.delete(f"/api/users/{name}").status_code, 204)

    def test_the_network_admin_makes_and_manages_network_viewers_only(self):
        na = self.account("net-side-admin")
        self.account("srv-viewer")
        # Naming the side, and leaving it out: it has only the one.
        for name, side in ((f"sd-na-v1-{self.tag}", "network"), (f"sd-na-v2-{self.tag}", None)):
            with self.subTest(name=name):
                made = self._user(name, ROLE_VIEWER, side=side, via=na)
                self.assertEqual(made.status_code, 201, made.text)
                self.assertEqual(made.json()["side"], "network")
        for name, role, side, code in (
            (f"sd-na-x1-{self.tag}", ROLE_DOMAIN_ADMIN, "network", 422),
            (f"sd-na-x2-{self.tag}", ROLE_SIDE_ADMIN, "network", 403),
            (f"sd-na-x3-{self.tag}", ROLE_VIEWER, "servers", 403),
            (f"sd-na-x4-{self.tag}", ROLE_ADMIN, None, 403),
        ):
            with self.subTest(role=role, side=side):
                refused = self._user(name, role, side=side, via=na,
                                     domains=[self.one] if side == "servers" else None)
                self.assertEqual(refused.status_code, code, refused.text)
        seen = self.names(na)
        self.assertTrue({f"sd-na-v1-{self.tag}", f"sd-na-v2-{self.tag}"} <= seen)
        self.assertNotIn(f"sd-srv-viewer-{self.tag}", seen)
        self.assertNotIn("alice", seen)
        self.assertEqual(na.patch(f"/api/users/sd-srv-viewer-{self.tag}", json={"password": PASSWORD + "x"}).status_code, 404)
        reset = na.patch(f"/api/users/sd-na-v1-{self.tag}", json={"password": PASSWORD + "y"})
        self.assertEqual(reset.status_code, 200, reset.text)
        self.assertEqual(na.patch(f"/api/users/sd-na-v1-{self.tag}", json={"role": ROLE_SIDE_ADMIN}).status_code, 403)
        self.assertEqual(na.delete(f"/api/users/sd-na-v1-{self.tag}").status_code, 204)

    def test_a_domain_admin_still_makes_only_viewers_in_its_domains(self):
        da = self.account("srv-admin")
        self.assertEqual(self._user(f"sd-da-v-{self.tag}", ROLE_VIEWER, domains=[self.one], via=da).status_code, 201)
        self.assertEqual(self._user(f"sd-da-sa-{self.tag}", ROLE_SIDE_ADMIN, via=da).status_code, 403)
        self.assertEqual(self._user(f"sd-da-v2-{self.tag}", ROLE_VIEWER, domains=[self.two], via=da).status_code, 403)
        self.assertNotIn(f"sd-srv-side-admin-{self.tag}", self.names(da))


if __name__ == "__main__":
    unittest.main()
