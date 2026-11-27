"""The account's side: servers or network (users.py, auth/gates.py).

Written from both sides, like test_domain_admin.py. A servers account must see
the servers exactly as it did - and no network device, not even with every
server granted, on any route that answers with a machine: the inventory,
every /api/prom route, the alert lists, silences, acknowledgements and
maintenance windows. A network account must see every network device and
nothing else, and change them only as a Network admin. And the account routes
must keep network accounts a super admin's: refused grants, refused side
moves, and a domain moderator that cannot see them at all.

The fleet in every test: two domains, a Linux server in each, an unfiled
Linux server, and two network devices (which are never filed in a domain).
"""

from __future__ import annotations

import json
import unittest
import uuid
from contextlib import ExitStack
from unittest import mock
from unittest.mock import patch

from fastapi.testclient import TestClient

from tests import _env
from tests.test_incidents import FakeAlertmanager, audit_rows
from tests.test_prom_scope import FakeResponse, series, vector

from app import acks, auth, incidents, notify, prom, ratelimit
from app import db as db_module
from app.auth import Principal, may_change_server, sees_server, side_of, visible_to
from app.db import USERS_MIRROR, Database, db
from app.main import app
from app.users import (
    ROLE_ADMIN,
    ROLE_DOMAIN_ADMIN,
    ROLE_SIDE_ADMIN,
    ROLE_VIEWER,
    SIDE_BOTH,
    SIDE_NETWORK,
    SIDE_SERVERS,
    UserStore,
    _coerce,
)

PASSWORD = "Side-By-Side-9!"


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


class MigrationTests(unittest.TestCase):
    """An install from v7, before sides, upgraded by a start of this version."""

    def tearDown(self):
        _env.reset_database()

    def _columns(self, cur) -> set[str]:
        cur.execute("SELECT column_name FROM information_schema.columns WHERE table_name = 'users'")
        return {r[0] for r in cur.fetchall()}

    def test_every_existing_account_becomes_a_servers_account(self):
        old = Database(db.url)
        with old.connection().cursor() as cur:
            cur.execute("ALTER TABLE users DROP COLUMN IF EXISTS side")
            cur.execute("DELETE FROM schema_version")
            cur.execute("INSERT INTO schema_version (version) VALUES (7)")
            cur.execute(
                "INSERT INTO users (username, password_hash, role) VALUES ('old-viewer', 'h', 'viewer') "
                "ON CONFLICT DO NOTHING"
            )
            self.assertNotIn("side", self._columns(cur))

        upgraded = Database(db.url)
        self.assertTrue(upgraded.ensure_schema())
        upgraded._conn.close()

        with old.connection().cursor() as cur:
            self.assertIn("side", self._columns(cur))
            cur.execute("SELECT DISTINCT side FROM users")
            self.assertEqual({r[0] for r in cur.fetchall()}, {"servers"})
            cur.execute("SELECT max(version) FROM schema_version")
            self.assertEqual(cur.fetchone()[0], db_module.SCHEMA_VERSION)
            # The CHECK came with it: a side that is neither is refused by the
            # database itself, not only by the API.
            with self.assertRaises(Exception):
                cur.execute("UPDATE users SET side = 'all' WHERE username = 'old-viewer'")
        old._conn.close()

    def test_running_the_migration_twice_is_harmless(self):
        with db.transaction() as cur:
            cur.execute(db_module.MIGRATIONS)
            cur.execute(db_module.MIGRATIONS)
        rows = db.query(
            "SELECT count(*) FROM pg_constraint WHERE conname = 'users_side_check'"
        )
        self.assertEqual(rows[0][0], 1)


class StoreTests(unittest.TestCase):
    """The side on the record, in the table, and in the mirror."""

    def setUp(self):
        db.execute("TRUNCATE users, domains, user_domains, audit_log RESTART IDENTITY CASCADE")
        self.users = UserStore()
        self.users._cache.clear()
        db.execute("INSERT INTO domains (id, name) VALUES ('prod', 'Prod')")

    def tearDown(self):
        _env.reset_database()

    def test_a_new_account_is_on_the_servers_side_unless_told(self):
        self.users.upsert("sam", hashed="h", role=ROLE_VIEWER, domains=["prod"])
        self.assertEqual(self.users.record("sam").side, SIDE_SERVERS)
        self.assertEqual(self.users.record("sam").public()["side"], "servers")

    def test_a_network_account_keeps_no_domains_and_no_flag(self):
        self.users.upsert("nina", hashed="h", role=ROLE_VIEWER, domains=["prod"], all_domains=True,
                          side=SIDE_NETWORK)
        record = self.users.record("nina")
        self.assertEqual(record.side, SIDE_NETWORK)
        self.assertEqual(record.domains, [])
        self.assertFalse(record.all_domains)
        self.assertEqual(db.query("SELECT count(*) FROM user_domains WHERE username='nina'")[0][0], 0)

    def test_an_admin_is_reported_on_both_sides_and_stores_servers(self):
        self.users.upsert("ada", hashed="h", role=ROLE_ADMIN, side=SIDE_NETWORK)
        record = self.users.record("ada")
        self.assertEqual(record.side, SIDE_SERVERS)
        self.assertEqual(record.public()["side"], "all")

    def test_an_edit_that_does_not_mention_it_leaves_it_alone(self):
        self.users.upsert("nina", hashed="h", role=ROLE_VIEWER, side=SIDE_NETWORK)
        self.users.upsert("nina", role=ROLE_SIDE_ADMIN)
        self.assertEqual(self.users.record("nina").side, SIDE_NETWORK)

    def test_a_change_of_side_ends_the_sessions(self):
        self.users.upsert("sam", hashed="h", role=ROLE_VIEWER, domains=["prod"])
        before = self.users.record("sam").session_generation
        self.users.upsert("sam", side=SIDE_NETWORK)
        self.assertEqual(self.users.record("sam").session_generation, before + 1)
        # And an edit that keeps the side ends nothing.
        self.users.upsert("sam", hashed="h2")
        self.assertEqual(self.users.record("sam").session_generation, before + 1)

    def test_the_audit_names_the_side_and_the_move(self):
        self.users.upsert("sam", hashed="h", role=ROLE_VIEWER, domains=["prod"], actor="ada")
        self.users.upsert("sam", side=SIDE_NETWORK, actor="ada")
        created, moved = [row[2] for row in db.query(
            "SELECT action, subject, detail FROM audit_log WHERE subject = 'sam' ORDER BY id"
        )]
        self.assertEqual(created["side"], "servers")
        self.assertNotIn("side_from", created)
        self.assertEqual(moved["side"], "network")
        self.assertEqual(moved["side_from"], "servers")

    def test_the_mirror_carries_it_and_degraded_mode_reads_it(self):
        self.users.upsert("nina", hashed="h", role=ROLE_SIDE_ADMIN, side=SIDE_NETWORK)
        raw = json.loads(USERS_MIRROR.path.read_text(encoding="utf-8"))
        self.assertEqual(raw["users"]["nina"]["side"], "network")
        store = UserStore()
        with mock.patch.object(type(db), "query", side_effect=Exception("down")):
            record = store.records()["nina"]
        self.assertEqual(record.side, SIDE_NETWORK)

    def test_restore_from_mirror_brings_it_back(self):
        self.users.upsert("nina", hashed="h", role=ROLE_VIEWER, side=SIDE_NETWORK)
        db.execute("TRUNCATE users, user_domains CASCADE")
        store = UserStore()
        self.assertEqual(store.restore_from_mirror(), 1)
        self.assertEqual(store.record("nina").side, SIDE_NETWORK)

    def test_coerce_reads_a_mirror_somebody_edited(self):
        net = _coerce("n", {"password": "h", "role": ROLE_VIEWER, "side": "network",
                            "domains": ["prod"], "all_domains": True})
        self.assertEqual(net.side, SIDE_NETWORK)
        self.assertEqual(net.domains, [])
        self.assertFalse(net.all_domains)
        # A mirror from before sides, and a side that is not one, are servers.
        self.assertEqual(_coerce("a", {"password": "h", "role": ROLE_VIEWER}).side, SIDE_SERVERS)
        self.assertEqual(_coerce("a", {"password": "h", "role": ROLE_VIEWER, "side": "all"}).side, SIDE_SERVERS)
        self.assertEqual(_coerce("a", {"password": "h", "role": ROLE_ADMIN, "side": "network"}).side, SIDE_SERVERS)
        # Only a viewer is on both sides; it keeps its domains there.
        both = _coerce("b", {"password": "h", "role": ROLE_VIEWER, "side": "both", "domains": ["prod"]})
        self.assertEqual((both.side, both.domains), (SIDE_BOTH, ["prod"]))
        self.assertEqual(_coerce("b", {"password": "h", "role": ROLE_DOMAIN_ADMIN, "side": "both"}).side, SIDE_SERVERS)

    def test_a_viewer_of_both_sides_keeps_its_domains_and_the_database_refuses_anyone_else(self):
        self.users.upsert("bea", hashed="h", role=ROLE_VIEWER, domains=["prod"], side=SIDE_BOTH)
        record = self.users.record("bea")
        self.assertEqual((record.side, record.domains), (SIDE_BOTH, ["prod"]))
        self.assertEqual(record.public()["side"], "both")
        with self.assertRaises(Exception):
            self.users.upsert("dee", hashed="h", role=ROLE_DOMAIN_ADMIN, domains=["prod"], side=SIDE_BOTH)


class RuleTests(unittest.TestCase):
    """The gate functions themselves, for every (side, role) and both kinds of row."""

    LINUX_ONE = {"os": "linux", "domain": "one"}
    LINUX_UNFILED = {"os": "linux", "domain": None}
    NETWORK = {"os": "network", "domain": None}

    def p(self, role, side, domains=(), every=False):
        return Principal(username="x", role=role, domains=tuple(domains), all_domains=every, side=side)

    def test_the_table(self):
        admin = Principal(username="a", role=ROLE_ADMIN, domains=(), side="all")
        cases = [
            # principal, row, sees, changes
            (admin, self.NETWORK, True, True),
            (admin, self.LINUX_UNFILED, True, True),
            (self.p(ROLE_VIEWER, "servers", ["one"]), self.LINUX_ONE, True, False),
            (self.p(ROLE_VIEWER, "servers", ["one"]), self.NETWORK, False, False),
            (self.p(ROLE_VIEWER, "servers", every=True), self.LINUX_UNFILED, True, False),
            (self.p(ROLE_VIEWER, "servers", every=True), self.NETWORK, False, False),
            (self.p(ROLE_DOMAIN_ADMIN, "servers", ["one"]), self.LINUX_ONE, True, True),
            (self.p(ROLE_DOMAIN_ADMIN, "servers", ["one"]), self.NETWORK, False, False),
            (self.p(ROLE_DOMAIN_ADMIN, "servers", every=True), self.LINUX_UNFILED, True, True),
            (self.p(ROLE_DOMAIN_ADMIN, "servers", every=True), self.NETWORK, False, False),
            (self.p(ROLE_VIEWER, "network"), self.NETWORK, True, False),
            (self.p(ROLE_VIEWER, "network"), self.LINUX_ONE, False, False),
            (self.p(ROLE_SIDE_ADMIN, "network"), self.NETWORK, True, True),
            (self.p(ROLE_SIDE_ADMIN, "network"), self.LINUX_ONE, False, False),
            (self.p(ROLE_SIDE_ADMIN, "network"), self.LINUX_UNFILED, False, False),
            # The Server admin: every server, filed or not, by role - even
            # built with no grant at all - and still no network device.
            (self.p(ROLE_SIDE_ADMIN, "servers"), self.LINUX_ONE, True, True),
            (self.p(ROLE_SIDE_ADMIN, "servers"), self.LINUX_UNFILED, True, True),
            (self.p(ROLE_SIDE_ADMIN, "servers"), self.NETWORK, False, False),
            # A viewer of both sides: scoped like a servers viewer on the
            # servers side, every network device, and changes nothing.
            (self.p(ROLE_VIEWER, "both", ["one"]), self.LINUX_ONE, True, False),
            (self.p(ROLE_VIEWER, "both", ["one"]), self.LINUX_UNFILED, False, False),
            (self.p(ROLE_VIEWER, "both", ["one"]), self.NETWORK, True, False),
            (self.p(ROLE_VIEWER, "both", every=True), self.LINUX_UNFILED, True, False),
        ]
        for principal, row, sees, changes in cases:
            with self.subTest(role=principal.role, side=principal.side, row=row):
                self.assertIs(sees_server(principal, row), sees)
                self.assertIs(may_change_server(principal, row), changes)

    def test_a_network_account_sees_into_no_domain(self):
        """Even one whose record somehow carried the flag: a hand-built
        Principal is the worst case of a mirror edited by hand."""
        net = self.p(ROLE_DOMAIN_ADMIN, "network", ["one"], every=True)
        self.assertFalse(visible_to(net, "one"))
        self.assertFalse(visible_to(net, None))
        self.assertFalse(net.sees_every_domain)

    def test_side_of_reads_an_enum_a_string_or_a_row(self):
        from app.models import OSKind

        self.assertEqual(side_of({"os": OSKind.network}), "network")
        self.assertEqual(side_of({"os": "windows"}), "servers")
        self.assertEqual(side_of(mock.Mock(os=OSKind.network)), "network")


class SideFleet(unittest.TestCase):
    """A fleet with both sides in it, and one account of every kind."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        db.execute("TRUNCATE alert_acks, maintenance_windows")
        acks.ack_store._cache.clear()
        incidents._forget_silences()
        self.am = FakeAlertmanager()
        stack = ExitStack()
        for p in self.am.patches():
            stack.enter_context(p)
        stack.enter_context(mock.patch.object(notify, "CLIQ_URL", ""))
        self.addCleanup(stack.close)

        self.tag = uuid.uuid4().hex[:8]
        self.net = "10.{}.{}".format(int(self.tag[0:2], 16), int(self.tag[2:4], 16))
        self.admin = self._sign_in("alice", "wonderland")
        self.one = self._domain(f"sd-one-{self.tag}")
        self.two = self._domain(f"sd-two-{self.tag}")
        self.linux_one = self._server(f"sd-l1-{self.tag}", 1, "linux", self.one)
        self.linux_two = self._server(f"sd-l2-{self.tag}", 2, "linux", self.two)
        self.unfiled = self._server(f"sd-l3-{self.tag}", 3, "linux", None)
        self.switch = self._server(f"sd-sw-{self.tag}", 4, "network", None)
        self.router = self._server(f"sd-rt-{self.tag}", 5, "network", None)
        self.servers_ids = {self.linux_one, self.linux_two, self.unfiled}
        self.network_ids = {self.switch, self.router}

    # -- fixtures ---------------------------------------------------------------

    def _sign_in(self, username, password) -> TestClient:
        c = client()
        answer = c.post("/api/auth/login", json={"username": username, "password": password})
        self.assertEqual(answer.status_code, 200, answer.text)
        return c

    def _domain(self, name) -> str:
        made = self.admin.post("/api/domains", json={"name": name})
        self.assertIn(made.status_code, (200, 201), made.text)
        self.addCleanup(self.admin.delete, f"/api/domains/{made.json()['id']}")
        return made.json()["id"]

    def _server(self, name, host, os_name, domain) -> str:
        body = {"name": name, "addresses": [f"{self.net}.{host}"], "os": os_name,
                **({"domain": domain} if domain else {})}
        made = self.admin.post("/api/servers", json=body)
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/servers/{made.json()['id']}")
        return made.json()["id"]

    def _user(self, name, role, *, side=None, domains=None, all_domains=False, via=None):
        body = {"username": name, "password": PASSWORD, "role": role, "all_domains": all_domains}
        if side is not None:
            body["side"] = side
        if domains is not None:
            body["domains"] = domains
        made = (via or self.admin).post("/api/users", json=body)
        if made.status_code == 201:
            self.addCleanup(self.admin.delete, f"/api/users/{name}")
        return made

    def account(self, kind: str) -> TestClient:
        """One of the six kinds below an admin, made and signed in."""
        name = f"sd-{kind}-{self.tag}"
        role, side, grant = {
            "srv-viewer": (ROLE_VIEWER, "servers", {"domains": [self.one]}),
            "srv-viewer-all": (ROLE_VIEWER, "servers", {"all_domains": True}),
            "srv-admin": (ROLE_DOMAIN_ADMIN, "servers", {"domains": [self.one]}),
            "srv-admin-all": (ROLE_DOMAIN_ADMIN, "servers", {"all_domains": True}),
            "net-viewer": (ROLE_VIEWER, "network", {}),
            "net-admin": (ROLE_SIDE_ADMIN, "network", {}),
            "both-viewer": (ROLE_VIEWER, "both", {"domains": [self.one]}),
        }[kind]
        made = self._user(name, role, side=side, **grant)
        self.assertEqual(made.status_code, 201, made.text)
        return self._sign_in(name, PASSWORD)

    def visible(self, c) -> set[str]:
        listed = c.get("/api/servers")
        self.assertEqual(listed.status_code, 200, listed.text)
        return {s["id"] for s in listed.json()} & (self.servers_ids | self.network_ids)

    def everything(self):
        ids = [*self.servers_ids, *self.network_ids]
        return vector(*(series(i) for i in ids), series(None))

    @staticmethod
    def ids_in(payload) -> set[str]:
        return {r["metric"]["server_id"] for r in payload["data"]["result"] if "server_id" in r["metric"]}


#: What each kind of account sees of the fleet. The table in the report.
def expected_sight(t: SideFleet) -> dict[str, set[str]]:
    return {
        "srv-viewer": {t.linux_one},
        "srv-viewer-all": set(t.servers_ids),
        "srv-admin": {t.linux_one},
        "srv-admin-all": set(t.servers_ids),
        "net-viewer": set(t.network_ids),
        "net-admin": set(t.network_ids),
        # Its domain's servers, as a servers viewer, and every network device.
        "both-viewer": {t.linux_one} | set(t.network_ids),
    }


class InventoryTests(SideFleet):
    def test_each_kind_sees_its_side_and_no_other(self):
        for kind, want in expected_sight(self).items():
            with self.subTest(kind=kind):
                self.assertEqual(self.visible(self.account(kind)), want)

    def test_an_admin_sees_both_sides(self):
        self.assertEqual(self.visible(self.admin), self.servers_ids | self.network_ids)

    def test_a_network_account_is_shown_no_domains(self):
        for kind in ("net-viewer", "net-admin"):
            with self.subTest(kind=kind):
                listed = self.account(kind).get("/api/domains").json()
                self.assertEqual(listed, [])

    def test_a_servers_account_granted_every_server_still_lists_every_domain(self):
        ids = {d["id"] for d in self.account("srv-viewer-all").get("/api/domains").json()}
        self.assertTrue({self.one, self.two} <= ids)


class ChangeTests(SideFleet):
    def rename(self, c, sid):
        return c.patch(f"/api/servers/{sid}", json={"name": f"renamed-{sid[:6]}-{self.tag}"})

    def test_a_network_admin_changes_network_devices_and_no_server(self):
        na = self.account("net-admin")
        for sid in self.network_ids:
            self.assertEqual(self.rename(na, sid).status_code, 200, sid)
        for sid in self.servers_ids:
            # 404: a server is not something it can see, so it is not told one is there.
            self.assertEqual(self.rename(na, sid).status_code, 404, sid)

    def test_a_network_viewer_changes_nothing(self):
        nv = self.account("net-viewer")
        for sid in self.network_ids | self.servers_ids:
            self.assertEqual(self.rename(nv, sid).status_code, 403, sid)

    def test_a_servers_admin_with_every_server_changes_no_network_device(self):
        da = self.account("srv-admin-all")
        for sid in self.servers_ids:
            self.assertEqual(self.rename(da, sid).status_code, 200, sid)
        for sid in self.network_ids:
            self.assertEqual(self.rename(da, sid).status_code, 404, sid)
            self.assertEqual(da.delete(f"/api/servers/{sid}").status_code, 404, sid)

    def test_each_side_adds_only_its_own_kind_of_row(self):
        na, da = self.account("net-admin"), self.account("srv-admin-all")
        made = na.post("/api/servers", json={"name": f"sd-new-sw-{self.tag}",
                                             "addresses": [f"{self.net}.20"], "os": "network"})
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/servers/{made.json()['id']}")

        refused = na.post("/api/servers", json={"name": f"sd-new-l-{self.tag}",
                                                "addresses": [f"{self.net}.21"], "os": "linux"})
        self.assertEqual(refused.status_code, 403, refused.text)
        self.assertIn("network", refused.json()["detail"])
        refused = da.post("/api/servers", json={"name": f"sd-new-sw2-{self.tag}",
                                                "addresses": [f"{self.net}.22"], "os": "network"})
        self.assertEqual(refused.status_code, 403, refused.text)

    def test_neither_side_can_move_a_row_across_by_its_os(self):
        """One PATCH of `os` would put the row out of the caller's own reach
        and into the other side's."""
        da, na = self.account("srv-admin-all"), self.account("net-admin")
        refused = da.patch(f"/api/servers/{self.linux_one}", json={"os": "network"})
        self.assertEqual(refused.status_code, 403, refused.text)
        refused = na.patch(f"/api/servers/{self.switch}", json={"os": "linux"})
        self.assertEqual(refused.status_code, 403, refused.text)
        self.assertEqual(self.admin.get("/api/servers").status_code, 200)
        rows = {s["id"]: s["os"] for s in self.admin.get("/api/servers").json()}
        self.assertEqual((rows[self.linux_one], rows[self.switch]), ("linux", "network"))

    def test_a_network_admin_deletes_a_network_device(self):
        na = self.account("net-admin")
        gone = self._server(f"sd-gone-{self.tag}", 30, "network", None)
        self.assertEqual(na.delete(f"/api/servers/{gone}").status_code, 204)


class PromTests(SideFleet):
    """Every /api/prom route, for both sides. A route that forgot the side
    would pass every test of the helper, so each one is asked."""

    def test_allowed_ids_per_kind(self):
        for kind, want in expected_sight(self).items():
            with self.subTest(kind=kind):
                name = f"sd-{kind}-{self.tag}"
                self.account(kind)
                ids = prom.allowed_ids(auth.principal_for(name))
                self.assertEqual(set(ids) & (self.servers_ids | self.network_ids), want)

    def test_instant_range_and_batch(self):
        for kind, want in expected_sight(self).items():
            c = self.account(kind)
            with self.subTest(kind=kind, route="query"):
                with patch("app.prom._one", return_value=self.everything()):
                    body = c.get("/api/prom/query", params={"query": "up"}).json()
                self.assertEqual(self.ids_in(body), want)
            with self.subTest(kind=kind, route="query_range"):
                with patch("app.prom._proxy", return_value=self.everything()):
                    body = c.get("/api/prom/query_range",
                                 params={"query": "up", "start": 1, "end": 2, "step": "15s"}).json()
                self.assertEqual(self.ids_in(body), want)
            with self.subTest(kind=kind, route="batch"):
                with patch("app.prom._one", return_value=self.everything()), \
                        patch("app.prom._range_one", return_value=self.everything()):
                    body = c.post("/api/prom/batch", json={
                        "queries": {"a": "up"},
                        "ranges": {"b": {"query": "up", "start": 1, "end": 2, "step": "15s"}},
                    }).json()
                self.assertEqual(self.ids_in(body["a"]), want)
                self.assertEqual(self.ids_in(body["b"]), want)

    def test_the_query_reaches_prometheus_confined_to_the_side(self):
        c = self.account("net-viewer")
        with patch("app.prom._one", return_value=vector()) as one:
            c.get("/api/prom/query", params={"query": "up"})
        sent = one.call_args.args[0]
        for sid in self.network_ids:
            self.assertIn(sid, sent)
        for sid in self.servers_ids:
            self.assertNotIn(sid, sent)

    def test_alerts_and_targets(self):
        prom_alerts = {"status": "success", "data": {"alerts": [
            {"labels": {"server_id": sid, "alertname": "Down"}} for sid in self.servers_ids | self.network_ids
        ]}}
        am_alerts = [{"labels": {"server_id": sid}} for sid in self.servers_ids | self.network_ids]
        targets = {"status": "success", "data": {"activeTargets": [
            {"labels": {"server_id": sid, "instance": f"{sid}:161"}, "scrapeUrl": "http://x", "health": "up"}
            for sid in self.servers_ids | self.network_ids
        ]}}
        for kind, want in expected_sight(self).items():
            c = self.account(kind)
            with self.subTest(kind=kind, route="prom/alerts"):
                with patch("app.prom._proxy", return_value=prom_alerts):
                    body = c.get("/api/prom/alerts").json()
                self.assertEqual({a["labels"]["server_id"] for a in body["data"]["alerts"]}, want)
            with self.subTest(kind=kind, route="alerts"):
                with patch("app.prom.urllib.request.urlopen", return_value=FakeResponse(am_alerts)):
                    body = c.get("/api/alerts").json()
                self.assertEqual({a["labels"]["server_id"] for a in body}, want)
            with self.subTest(kind=kind, route="targets"):
                with patch("app.prom.urllib.request.urlopen", return_value=FakeResponse(targets)):
                    body = c.get("/api/prom/targets").json()
                self.assertEqual({t["labels"]["server_id"] for t in body["data"]["activeTargets"]}, want)


class IncidentTests(SideFleet):
    """Silences, acknowledgements and maintenance windows, which all follow
    `may_change_server` for writes and the inventory's reach for reads."""

    @staticmethod
    def silence(server_id):
        return {"matchers": [{"name": "alertname", "value": "Down"},
                             {"name": "server_id", "value": server_id}],
                "duration_minutes": 60, "comment": "patching"}

    def test_silences_follow_the_side(self):
        na, da = self.account("net-admin"), self.account("srv-admin-all")
        self.assertEqual(na.post("/api/alerts/silence", json=self.silence(self.switch)).status_code, 201)
        self.assertEqual(na.post("/api/alerts/silence", json=self.silence(self.linux_one)).status_code, 404)
        self.assertEqual(da.post("/api/alerts/silence", json=self.silence(self.linux_one)).status_code, 201)
        self.assertEqual(da.post("/api/alerts/silence", json=self.silence(self.switch)).status_code, 404)
        self.assertEqual(
            self.account("net-viewer").post("/api/alerts/silence", json=self.silence(self.switch)).status_code,
            403,
        )
        # And each reads back only its own side's.
        on = {kind: {s["matchers"][1]["value"] for s in c.get("/api/alerts/silences").json()}
              for kind, c in (("net", na), ("srv", da))}
        self.assertEqual(on["net"], {self.switch})
        self.assertEqual(on["srv"], {self.linux_one})

    def test_acknowledgements_follow_the_side(self):
        self.am.alert("fpnet1", "Down", server_id=self.switch)
        self.am.alert("fpsrv1", "Down", server_id=self.linux_one)
        na, da = self.account("net-admin"), self.account("srv-admin-all")
        self.assertEqual(na.post("/api/alerts/ack", json={"fingerprint": "fpnet1"}).status_code, 201)
        self.assertEqual(na.post("/api/alerts/ack", json={"fingerprint": "fpsrv1"}).status_code, 404)
        self.assertEqual(da.post("/api/alerts/ack", json={"fingerprint": "fpnet1"}).status_code, 404)
        self.assertEqual(da.delete("/api/alerts/ack/fpnet1").status_code, 404)
        self.assertEqual(na.delete("/api/alerts/ack/fpnet1").status_code, 204)

    def test_maintenance_follows_the_side(self):
        def window(c, sid):
            return c.post("/api/maintenance", json={"reason": "firmware", "duration_minutes": 60,
                                                    "server_id": sid})

        na, da = self.account("net-admin"), self.account("srv-admin-all")
        net_window = window(na, self.switch)
        self.assertEqual(net_window.status_code, 201, net_window.text)
        self.assertEqual(window(na, self.linux_one).status_code, 404)
        srv_window = window(da, self.linux_one)
        self.assertEqual(srv_window.status_code, 201, srv_window.text)
        # Through the API, so the mirror forgets it too: a window left in the
        # mirror of a table the next setUp empties is one the restore after
        # a reconnection would put back.
        self.addCleanup(self.admin.delete, f"/api/maintenance/{srv_window.json()['id']}")
        self.assertEqual(window(da, self.router).status_code, 404)
        # A domain's window is a super admin's; a network account holds no domain to ask for.
        refused = na.post("/api/maintenance", json={"reason": "x", "duration_minutes": 60, "domain_id": self.one})
        self.assertEqual(refused.status_code, 404, refused.text)

        seen = {kind: {w["id"] for w in c.get("/api/maintenance").json()} for kind, c in
                (("net", na), ("srv", da), ("netv", self.account("net-viewer")))}
        self.assertEqual(seen["net"], {net_window.json()["id"]})
        self.assertEqual(seen["netv"], {net_window.json()["id"]})
        self.assertEqual(seen["srv"], {srv_window.json()["id"]})
        self.assertEqual(da.delete(f"/api/maintenance/{net_window.json()['id']}").status_code, 404)
        self.assertEqual(na.delete(f"/api/maintenance/{net_window.json()['id']}").status_code, 204)


class SessionTests(SideFleet):
    def test_the_session_names_the_side(self):
        want = {"srv-viewer": "servers", "srv-admin-all": "servers", "net-viewer": "network",
                "net-admin": "network"}
        for kind, side in want.items():
            with self.subTest(kind=kind):
                session = self.account(kind).get("/api/auth/session").json()
                self.assertEqual(session["side"], side)
        self.assertEqual(self.admin.get("/api/auth/session").json()["side"], "all")
        # Nobody signed in is not narrowed by side; what they see is redacted instead.
        self.assertEqual(client().get("/api/auth/session").json()["side"], "all")

    def test_a_network_account_session_claims_no_domains(self):
        session = self.account("net-admin").get("/api/auth/session").json()
        self.assertEqual(session["domains"], [])
        self.assertFalse(session["all_domains"])
        self.assertTrue(session["can_write"])


class AccountRouteTests(SideFleet):
    """Who may make, see and move a network account."""

    def test_the_list_carries_each_accounts_side(self):
        self.account("net-viewer")
        self.account("srv-viewer")
        listed = {u["username"]: u["side"] for u in self.admin.get("/api/users").json()}
        self.assertEqual(listed[f"sd-net-viewer-{self.tag}"], "network")
        self.assertEqual(listed[f"sd-srv-viewer-{self.tag}"], "servers")
        self.assertEqual(listed["alice"], "all")

    def test_a_network_account_takes_no_domains(self):
        for grant in ({"domains": [self.one]}, {"all_domains": True}):
            with self.subTest(grant=grant):
                refused = self._user(f"sd-nd-{self.tag}", ROLE_VIEWER, side="network", **grant)
                self.assertEqual(refused.status_code, 400, refused.text)
                self.assertIn("no domains", refused.json()["detail"])
                self.assertIsNone(auth.config.store.record(f"sd-nd-{self.tag}"))
        # An empty list is not a grant, and is what a form with no domain step sends.
        made = self._user(f"sd-nd-{self.tag}", ROLE_VIEWER, side="network", domains=[])
        self.assertEqual(made.status_code, 201, made.text)
        self.assertEqual(made.json()["side"], "network")

    def test_a_side_that_is_not_one_is_refused(self):
        self.assertEqual(self._user(f"sd-bad-{self.tag}", ROLE_VIEWER, side="nonsense",
                                    domains=[self.one]).status_code, 422)
        self.assertEqual(self._user(f"sd-bad-{self.tag}", ROLE_VIEWER, side="all",
                                    domains=[self.one]).status_code, 422)

    def test_both_sides_is_for_a_viewer_with_a_grant_made_by_a_super_admin(self):
        for role in (ROLE_DOMAIN_ADMIN, ROLE_SIDE_ADMIN):
            with self.subTest(role=role):
                refused = self._user(f"sd-both-{self.tag}", role, side="both", domains=[self.one])
                self.assertEqual(refused.status_code, 422, refused.text)
        # Its servers are scoped like a servers viewer's: no grant, no account.
        self.assertEqual(self._user(f"sd-both-{self.tag}", ROLE_VIEWER, side="both").status_code, 422)
        # A domain moderator cannot make one: it makes servers accounts only.
        dm = self.account("srv-admin")
        self.assertEqual(self._user(f"sd-both-{self.tag}", ROLE_VIEWER, side="both",
                                    domains=[self.one], via=dm).status_code, 403)
        made = self._user(f"sd-both-{self.tag}", ROLE_VIEWER, side="both", domains=[self.one])
        self.assertEqual(made.status_code, 201, made.text)
        self.assertEqual((made.json()["side"], made.json()["domains"]), ("both", [self.one]))
        session = self._sign_in(f"sd-both-{self.tag}", PASSWORD).get("/api/auth/session").json()
        self.assertEqual(session["side"], "both")

    def test_an_admin_is_never_given_a_side(self):
        made = self._user(f"sd-adm-{self.tag}", ROLE_ADMIN, side="network")
        self.assertEqual(made.status_code, 201, made.text)
        self.assertEqual(made.json()["side"], "all")

    def test_a_domain_admin_makes_no_network_account_and_sees_none(self):
        net_viewer = f"sd-net-viewer-{self.tag}"
        self.account("net-viewer")
        da = self.account("srv-admin-all")
        refused = self._user(f"sd-nv2-{self.tag}", ROLE_VIEWER, side="network", via=da)
        self.assertEqual(refused.status_code, 403, refused.text)
        self.assertNotIn(net_viewer, {u["username"] for u in da.get("/api/users").json()})
        self.assertEqual(da.patch(f"/api/users/{net_viewer}", json={"password": PASSWORD + "x"}).status_code, 404)
        self.assertEqual(da.delete(f"/api/users/{net_viewer}").status_code, 404)

    def test_a_domain_admin_cannot_move_its_viewer_to_the_network_side(self):
        da = self.account("srv-admin")
        name = f"sd-dav-{self.tag}"
        self.assertEqual(self._user(name, ROLE_VIEWER, domains=[self.one], via=da).status_code, 201)
        refused = da.patch(f"/api/users/{name}", json={"side": "network", "domains": []})
        self.assertEqual(refused.status_code, 403, refused.text)
        self.assertEqual(auth.config.store.record(name).side, SIDE_SERVERS)
        # Naming the side it already has is not a move.
        self.assertEqual(da.patch(f"/api/users/{name}", json={"side": "servers"}).status_code, 200)

    def test_a_network_admin_manages_network_viewers_and_nobody_else(self):
        """It used to manage nobody; since the Network admin became a role
        of its own (schema v12) it manages its side's viewers - and only
        those. The rest is test_side_admins.py."""
        na = self.account("net-admin")
        self.account("srv-viewer")
        made = self._user(f"sd-nv3-{self.tag}", ROLE_VIEWER, side="network", via=na)
        self.assertEqual(made.status_code, 201, made.text)
        listed = {u["username"] for u in na.get("/api/users").json()}
        self.assertIn(f"sd-nv3-{self.tag}", listed)
        self.assertNotIn(f"sd-srv-viewer-{self.tag}", listed)
        refused = self._user(f"sd-sv3-{self.tag}", ROLE_VIEWER, side="servers", domains=[self.one], via=na)
        self.assertEqual(refused.status_code, 403, refused.text)

    def test_a_super_admin_moves_an_account_to_the_network_side(self):
        name = f"sd-mover-{self.tag}"
        self.assertEqual(self._user(name, ROLE_DOMAIN_ADMIN, domains=[self.one, self.two]).status_code, 201)
        mover = self._sign_in(name, PASSWORD)
        refused = self.admin.patch(f"/api/users/{name}", json={"side": "network", "domains": [self.one],
                                                               "role": ROLE_SIDE_ADMIN})
        self.assertEqual(refused.status_code, 400, refused.text)
        # A domain moderator cannot BE on the network side: the move names the
        # role it becomes there, or it is refused.
        refused = self.admin.patch(f"/api/users/{name}", json={"side": "network", "domains": []})
        self.assertEqual(refused.status_code, 422, refused.text)
        self.assertIn("Network admin", refused.json()["detail"])

        moved = self.admin.patch(f"/api/users/{name}", json={"side": "network", "domains": [],
                                                             "all_domains": False, "role": ROLE_SIDE_ADMIN})
        self.assertEqual(moved.status_code, 200, moved.text)
        self.assertEqual(moved.json()["side"], "network")
        self.assertEqual(moved.json()["domains"], [])
        self.assertTrue(moved.json()["sessions_ended"])
        # The old session is over; a fresh one sees the other side.
        self.assertEqual(mover.get("/api/auth/session").json()["authenticated"], False)
        self.assertEqual(self.visible(self._sign_in(name, PASSWORD)), self.network_ids)
        (detail,) = [row[2] for row in audit_rows("user.updated") if row[1] == name][-1:]
        self.assertEqual((detail["side"], detail["side_from"]), ("network", "servers"))
        self.assertEqual(detail["domains"], [])

    def test_moving_back_to_servers_needs_a_grant(self):
        name = f"sd-back-{self.tag}"
        self.assertEqual(self._user(name, ROLE_VIEWER, side="network").status_code, 201)
        refused = self.admin.patch(f"/api/users/{name}", json={"side": "servers"})
        self.assertEqual(refused.status_code, 422, refused.text)
        self.assertEqual(auth.config.store.record(name).side, SIDE_NETWORK)
        moved = self.admin.patch(f"/api/users/{name}", json={"side": "servers", "domains": [self.two]})
        self.assertEqual(moved.status_code, 200, moved.text)
        self.assertEqual(self.visible(self._sign_in(name, PASSWORD)), {self.linux_two})

    def test_an_edit_that_leaves_the_side_out_keeps_it(self):
        name = f"sd-keep-{self.tag}"
        self.assertEqual(self._user(name, ROLE_VIEWER, side="network").status_code, 201)
        changed = self.admin.patch(f"/api/users/{name}", json={"role": ROLE_SIDE_ADMIN})
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertEqual(changed.json()["side"], "network")

    def test_the_create_is_audited_with_the_side(self):
        name = f"sd-aud-{self.tag}"
        self.assertEqual(self._user(name, ROLE_SIDE_ADMIN, side="network").status_code, 201)
        (detail,) = [row[2] for row in audit_rows("user.created") if row[1] == name]
        self.assertEqual(detail["side"], "network")
        self.assertEqual(detail["role"], ROLE_SIDE_ADMIN)


class MirrorBothSideTests(unittest.TestCase):
    def test_a_both_side_viewer_keeps_its_server_grants_from_the_mirror(self):
        from app.users import _coerce
        rec = _coerce("both", {"role": "viewer", "side": "both", "domains": ["a.example"], "all_domains": True})
        self.assertEqual((rec.side, rec.domains, rec.all_domains), ("both", ["a.example"], True))
        net = _coerce("net", {"role": "viewer", "side": "network", "domains": ["a.example"], "all_domains": True})
        self.assertEqual((net.domains, net.all_domains), ([], False), "a network account still holds none")


if __name__ == "__main__":
    unittest.main()
