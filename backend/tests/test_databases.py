"""Databases on a server row: the model, the second file_sd document, the route.

A database is watched from inside by its own exporter (postgres_exporter,
mysqld_exporter), the agent answering in their names; SQL Server's counters are on the Windows agent's own page.
The row lists them; the targets writer turns the postgres and mysql entries
into targets/databases.json for the `unidash_db` job, and leaves
targets/servers.json exactly as it was.
"""

from __future__ import annotations

import json
import unittest
import uuid

from fastapi.testclient import TestClient
from pydantic import ValidationError

from tests import _env  # noqa: F401
from tests._helpers import fresh_store

from app import auth, ratelimit, redact
from app.main import app
from app.models import (
    MAX_DATABASES,
    DatabaseEngine,
    DatabaseEntry,
    OSKind,
    Server,
    ServerCreate,
    ServerState,
    ServerUpdate,
)
from app.store import _migrate
from app.users import ROLE_DOMAIN_ADMIN


def pg(port=None, name=None):
    return {"engine": "postgres", **({"port": port} if port else {}), **({"name": name} if name else {})}


class ModelTests(unittest.TestCase):
    def test_a_machine_lists_no_databases_by_default(self):
        self.assertEqual(Server(name="box", addresses=["10.0.0.1"], os=OSKind.linux).databases, [])

    def test_each_engine_gets_its_exporters_port(self):
        self.assertEqual(DatabaseEntry(engine="postgres").port, 9187)
        self.assertEqual(DatabaseEntry(engine="mysql").port, 9104)
        # SQL Server rides on the Windows agent's own page.
        self.assertIsNone(DatabaseEntry(engine="mssql").port)

    def test_a_port_can_be_chosen_except_for_sql_server(self):
        self.assertEqual(DatabaseEntry(engine="postgres", port=19187).port, 19187)
        with self.assertRaises(ValidationError):
            DatabaseEntry(engine="mssql", port=1433)
        for bad in (0, 70000):
            with self.assertRaises(ValidationError):
                DatabaseEntry(engine="mysql", port=bad)

    def test_an_unknown_engine_is_refused(self):
        with self.assertRaises(ValidationError):
            DatabaseEntry(engine="oracle")

    def test_the_name_is_a_short_plain_label(self):
        self.assertEqual(DatabaseEntry(engine="postgres", name="  orders ").name, "orders")
        self.assertIsNone(DatabaseEntry(engine="postgres", name="   ").name)
        self.assertEqual(DatabaseEntry(engine="postgres", name="billing-v2.eu db").name, "billing-v2.eu db")
        # It ends up inside a PromQL selector; nothing that could close one.
        for bad in ('ord"ers', "a{b}", "x" * 33, "tab\there", "-lead"):
            with self.assertRaises(ValidationError, msg=bad):
                DatabaseEntry(engine="postgres", name=bad)

    def test_one_exporter_cannot_be_listed_twice(self):
        with self.assertRaises(ValidationError) as ctx:
            Server(name="db", addresses=["10.0.0.2"], os=OSKind.linux, databases=[pg(), pg(name="other")])
        self.assertIn("listed twice", str(ctx.exception))
        with self.assertRaises(ValidationError):
            Server(name="db", addresses=["10.0.0.2"], os=OSKind.windows,
                   databases=[{"engine": "mssql"}, {"engine": "mssql", "name": "second"}])
        # Two Postgres servers on two ports are two exporters - fine.
        two = Server(name="db", addresses=["10.0.0.2"], os=OSKind.linux, databases=[pg(), pg(port=9188)])
        self.assertEqual([d.port for d in two.databases], [9187, 9188])

    def test_at_most_four(self):
        many = [pg(port=9187 + i) for i in range(MAX_DATABASES + 1)]
        with self.assertRaises(ValidationError):
            Server(name="db", addresses=["10.0.0.2"], os=OSKind.linux, databases=many)
        with self.assertRaises(ValidationError):
            ServerUpdate(databases=many)
        self.assertEqual(len(ServerUpdate(databases=many[:MAX_DATABASES]).databases), MAX_DATABASES)

    def test_sql_server_only_on_windows_when_created(self):
        with self.assertRaises(ValidationError):
            ServerCreate(name="db", addresses=["10.0.0.2"], os=OSKind.linux, databases=[{"engine": "mssql"}])
        ok = ServerCreate(name="db", addresses=["10.0.0.2"], os=OSKind.windows, databases=[{"engine": "mssql"}])
        self.assertEqual(ok.databases[0].engine, DatabaseEngine.mssql)
        # Not on the stored model: a row that broke the rule must still load.
        Server(name="db", addresses=["10.0.0.2"], os=OSKind.linux, databases=[{"engine": "mssql"}])

    def test_a_patch_may_clear_the_list(self):
        self.assertEqual(ServerUpdate(databases=[]).databases, [])
        self.assertIsNone(ServerUpdate().databases)
        with self.assertRaises(ValidationError):
            ServerUpdate(databases=[pg(), pg()])


class MigrationTests(unittest.TestCase):
    def test_a_row_from_before_databases_reads_as_none(self):
        row = _migrate({"name": "old", "addresses": ["10.0.0.3"], "os": "linux"})
        self.assertEqual(Server(**row).databases, [])

    def test_a_list_the_model_would_refuse_still_loads(self):
        """Hand-edited, or from a newer build: refusing it would make the whole
        inventory unreadable over one row. What can be read is kept."""
        row = _migrate({
            "name": "odd", "addresses": ["10.0.0.4"], "os": "windows",
            "databases": [
                pg(name="first"), pg(port=9187, name="duplicate"), {"engine": "oracle"}, "garbage",
                {"engine": "mssql", "port": 1433}, pg(port=9188), pg(port=9189), pg(port=9190),
            ],
        })
        server = Server(**row)
        self.assertEqual(len(server.databases), MAX_DATABASES)
        self.assertEqual(server.databases[0].name, "first")
        self.assertIsNone(server.databases[1].port, "SQL Server keeps no port")
        self.assertEqual([d.port for d in server.databases[2:]], [9188, 9189])


class TargetsDocumentTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()

    def servers_doc(self):
        return json.loads(self.st.targets_file.read_text(encoding="utf-8"))

    def databases_doc(self):
        return json.loads(self.st.databases_file.read_text(encoding="utf-8"))

    def test_the_second_document_sits_beside_the_first(self):
        self.assertEqual(self.st.databases_file.parent, self.st.targets_file.parent)
        self.assertEqual(self.st.databases_file.name, "databases.json")
        # Written even when empty: a missing file is an error in Prometheus'
        # log every refresh.
        self.assertEqual(self.databases_doc(), [])

    def test_a_row_without_databases_leaves_servers_json_as_it_was(self):
        s = self.st.add(Server(name="plain", addresses=["10.1.0.1"], os=OSKind.linux))
        self.assertEqual(self.servers_doc(), [{
            "targets": ["10.1.0.1:9100"],
            "labels": {"server_id": s.id, "server_name": "plain", "os": "linux",
                       "server_state": "active", "host_server_id": s.id},
        }])
        self.assertEqual(self.databases_doc(), [])

    def test_databases_do_not_change_the_machines_own_entry(self):
        plain = self.st.add(Server(name="twin-a", addresses=["10.1.0.2"], os=OSKind.windows))
        with_db = self.st.add(Server(name="twin-b", addresses=["10.1.0.3"], os=OSKind.windows,
                                     databases=[pg(name="orders"), {"engine": "mssql"}]))
        entries = {e["labels"]["server_name"]: e for e in self.servers_doc()}
        self.assertEqual(set(entries["twin-b"]), {"targets", "labels"})
        self.assertEqual(set(entries["twin-b"]["labels"]), set(entries["twin-a"]["labels"]))
        self.assertEqual(entries["twin-b"]["targets"], ["10.1.0.3:9182"])
        self.assertNotEqual(plain.id, with_db.id)

    def test_each_database_is_a_target_group_on_the_agents_port_with_the_machines_labels(self):
        s = self.st.add(Server(
            name="dbhost", addresses=["10.1.0.4", "10.1.0.5"], os=OSKind.linux, domain="prod",
            databases=[pg(name="orders"), {"engine": "mysql", "port": 9307}],
        ))
        doc = self.databases_doc()
        self.assertEqual(len(doc), 2)
        postgres, mysql = doc
        # The agent answers for every database on the machine's own port; the
        # module and name reach it as the query string (__param_ labels).
        self.assertEqual(postgres["targets"], ["10.1.0.4:9100", "10.1.0.5:9100"])
        self.assertEqual(postgres["labels"], {
            "server_id": s.id, "server_name": "dbhost", "os": "linux", "server_state": "active",
            "domain": "prod", "host_server_id": s.id, "engine": "postgres", "db_name": "orders",
            "__param_module": "db", "__param_name": "orders",
        })
        self.assertEqual(mysql["targets"], ["10.1.0.4:9100", "10.1.0.5:9100"], "the entry's port is not a target")
        self.assertEqual(mysql["labels"]["engine"], "mysql")
        self.assertEqual(mysql["labels"]["__param_name"], "mysql", "unnamed: the engine is the name")
        self.assertNotIn("db_name", mysql["labels"], "absent, not empty, like `domain`")

    def test_sql_server_needs_no_target(self):
        self.st.add(Server(name="sql", addresses=["10.1.0.6"], os=OSKind.windows, databases=[{"engine": "mssql"}]))
        self.assertEqual(self.databases_doc(), [])

    def test_a_machine_out_of_the_fleet_takes_its_databases_with_it(self):
        s = self.st.add(Server(name="gone", addresses=["10.1.0.7"], os=OSKind.linux, databases=[pg()]))
        self.assertEqual(len(self.databases_doc()), 1)
        self.st.replace(Server(**{**s.model_dump(exclude={"address", "expires_at", "dormant_addresses"}),
                                  "state": ServerState.archived}))
        self.assertEqual(self.databases_doc(), [])

    def test_only_the_addresses_being_scraped(self):
        """A dormant address (announced once, not now) is out of the fleet's
        targets, and so out of its databases' too."""
        from datetime import datetime, timedelta, timezone

        now = datetime.now(timezone.utc)
        self.st.add(Server(name="laptop", addresses=["10.1.0.8", "10.1.0.9"], os=OSKind.linux,
                           address_seen={"10.1.0.8": now - timedelta(days=1), "10.1.0.9": now},
                           databases=[pg()]))
        self.assertEqual(self.databases_doc()[0]["targets"], ["10.1.0.9:9100"])

    def test_a_merge_brings_the_sources_databases_when_the_target_has_none(self):
        into = self.st.add(Server(name="m1", addresses=["10.1.0.10"], os=OSKind.linux))
        source = self.st.add(Server(name="m2", addresses=["10.1.0.11"], os=OSKind.linux, databases=[pg()]))
        merged = self.st.merge(into.id, source.id)
        self.assertEqual([d.engine for d in merged.databases], [DatabaseEngine.postgres])

    def test_a_copy_does_not_share_its_list_with_the_cache(self):
        s = self.st.add(Server(name="c", addresses=["10.1.0.12"], os=OSKind.linux, databases=[pg()]))
        copy = self.st.get(s.id)
        copy.databases.clear()
        self.assertEqual(len(self.st.get(s.id).databases), 1)


class RedactionTests(unittest.TestCase):
    def setUp(self):
        self.server = Server(name="db", addresses=["10.2.0.1"], os=OSKind.linux, databases=[pg(name="orders")])

    def test_nobody_but_an_admin_is_sent_an_exporter_port(self):
        for dumped in (redact.portless_server(self.server), redact.blank_server(self.server)):
            self.assertEqual(dumped["databases"], [{"engine": "postgres", "port": None, "name": "orders"}])

    def test_the_postgres_version_series_is_withheld_from_the_anonymous(self):
        self.assertTrue(redact.describes_hardware({"__name__": "pg_static", "version": "PostgreSQL 17.2"}))
        self.assertTrue(redact.describes_hardware({"__name__": "mysql_version_info", "version": "8.4.2"}))
        self.assertFalse(redact.describes_hardware({"__name__": "pg_up"}))


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


class RouteTests(unittest.TestCase):
    """PATCH replaces the list, is gated and audited; the create route takes it too."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.tag = uuid.uuid4().hex[:8]
        self.net = "10.{}.{}".format(int(self.tag[0:2], 16), int(self.tag[2:4], 16))
        self.admin = client()
        self.assertEqual(self.admin.post("/api/auth/login", json={"username": "alice", "password": "wonderland"}).status_code, 200)

    def _next(self) -> int:
        self._made = getattr(self, "_made", 0) + 1
        return self._made

    def _server(self, os="linux", domain=None, **extra):
        body = {"name": f"db-{self.tag}-{uuid.uuid4().hex[:4]}", "addresses": [f"{self.net}.{self._next()}"],
                "os": os, **({"domain": domain} if domain else {}), **extra}
        made = self.admin.post("/api/servers", json=body)
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/servers/{made.json()['id']}")
        return made.json()

    def _audit(self, action, subject):
        entries = self.admin.get(f"/api/audit?action={action}&limit=50").json()["entries"]
        return next((e for e in entries if e["subject"] == subject), None)

    def _db_targets(self, server_id):
        from app.main import store

        doc = json.loads(store.databases_file.read_text(encoding="utf-8"))
        return [g for g in doc if g["labels"]["server_id"] == server_id]

    def test_databases_can_be_listed_when_a_server_is_added(self):
        made = self._server(databases=[pg(name="orders")])
        self.assertEqual(made["databases"], [{"engine": "postgres", "port": 9187, "name": "orders"}])
        entry = self._audit("server.created", made["id"])
        self.assertEqual(entry["detail"]["databases"], ["postgres:9187 orders"])
        self.assertEqual(len(self._db_targets(made["id"])), 1)

    def test_a_patch_replaces_the_list_and_is_audited(self):
        made = self._server()
        r = self.admin.patch(f"/api/servers/{made['id']}", json={"databases": [pg(), {"engine": "mysql", "name": "shop"}]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([d["engine"] for d in r.json()["databases"]], ["postgres", "mysql"])
        self.assertEqual(sorted(g["labels"]["engine"] for g in self._db_targets(made["id"])), ["mysql", "postgres"])
        entry = self._audit("server.changed", made["id"])
        self.assertEqual(entry["detail"]["fields"], ["databases"])
        self.assertEqual(entry["detail"]["databases"], ["postgres:9187", "mysql:9104 shop"])

        cleared = self.admin.patch(f"/api/servers/{made['id']}", json={"databases": []})
        self.assertEqual(cleared.json()["databases"], [])
        self.assertEqual(self._db_targets(made["id"]), [])

    def test_two_of_one_engine_are_told_apart_by_name(self):
        made = self._server()
        r = self.admin.patch(f"/api/servers/{made['id']}",
                             json={"databases": [pg(name="orders"), pg(port=9188, name="billing")]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(sorted(g["labels"]["db_name"] for g in self._db_targets(made["id"])), ["billing", "orders"])

    def test_a_patch_without_the_field_keeps_the_list(self):
        made = self._server(databases=[pg()])
        r = self.admin.patch(f"/api/servers/{made['id']}", json={"name": f"renamed-{self.tag}"})
        self.assertEqual(len(r.json()["databases"]), 1)

    def test_what_cannot_be_is_refused_not_crashed_on(self):
        linux = self._server()
        windows = self._server(os="windows", databases=[{"engine": "mssql"}])
        for server, body, code in (
            (linux, {"databases": [{"engine": "mssql"}]}, 400),
            (windows, {"os": "linux"}, 400),                       # SQL Server would be stranded
            (linux, {"databases": [pg(port=9100)]}, 400),          # the machine's own exporter port
            (linux, {"databases": [pg(), pg(port=9188)]}, 400),    # two Postgres, no names to tell them by
            (linux, {"databases": [pg(name="a"), pg(port=9188, name="a")]}, 400),
            (linux, {"databases": [pg(), pg()]}, 422),
            (linux, {"databases": [pg(port=9187 + i) for i in range(5)]}, 422),
            (linux, {"databases": [{"engine": "oracle"}]}, 422),
        ):
            r = self.admin.patch(f"/api/servers/{server['id']}", json=body)
            self.assertEqual(r.status_code, code, f"{body} -> {r.text[:160]}")
        made = self.admin.post("/api/servers", json={"name": f"x-{self.tag}", "addresses": [f"{self.net}.200"],
                                                     "os": "linux", "databases": [{"engine": "mssql"}]})
        self.assertEqual(made.status_code, 422, made.text)

    def test_the_route_is_gated(self):
        made = self._server()
        r = client().patch(f"/api/servers/{made['id']}", json={"databases": [pg()]})
        self.assertIn(r.status_code, (401, 403), r.text)

    def test_a_domain_admin_is_held_to_the_default_ports_and_sees_none(self):
        dom, other = (self.admin.post("/api/domains", json={"name": f"db-{n}-{self.tag}"}).json()["id"]
                      for n in ("mine", "theirs"))
        for d in (dom, other):
            self.addCleanup(self.admin.delete, f"/api/domains/{d}")
        mine = self._server(domain=dom)
        theirs = self._server(domain=other)
        user = f"dbdom-{self.tag}"
        created = self.admin.post("/api/users", json={"username": user, "password": "Domain-Admin7!",
                                                      "role": ROLE_DOMAIN_ADMIN, "domains": [dom]})
        self.assertEqual(created.status_code, 201, created.text)
        self.addCleanup(self.admin.delete, f"/api/users/{user}")
        c = client()
        self.assertEqual(c.post("/api/auth/login", json={"username": user, "password": "Domain-Admin7!"}).status_code, 200)

        refused = c.patch(f"/api/servers/{mine['id']}", json={"databases": [pg(port=5432)]})
        self.assertEqual(refused.status_code, 403, refused.text)
        ok = c.patch(f"/api/servers/{mine['id']}", json={"databases": [pg(name="orders")]})
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertEqual(ok.json()["databases"], [{"engine": "postgres", "port": None, "name": "orders"}])
        listed = next(s for s in c.get("/api/servers").json() if s["id"] == mine["id"])
        self.assertIsNone(listed["databases"][0]["port"])
        # An admin's custom port survives the domain moderator's next edit of the
        # list, though the domain moderator was never shown it and sent none.
        self.assertEqual(self.admin.patch(f"/api/servers/{mine['id']}",
                                          json={"databases": [pg(port=19187, name="orders")]}).status_code, 200)
        edited = c.patch(f"/api/servers/{mine['id']}",
                         json={"databases": [{"engine": "postgres", "port": None, "name": "orders"}, {"engine": "mysql"}]})
        self.assertEqual(edited.status_code, 200, edited.text)
        as_admin = next(s for s in self.admin.get("/api/servers").json() if s["id"] == mine["id"])
        self.assertEqual([(d["engine"], d["port"]) for d in as_admin["databases"]], [("postgres", 19187), ("mysql", 9104)])
        # Outside its domains, the row is not there at all.
        self.assertEqual(c.patch(f"/api/servers/{theirs['id']}", json={"databases": [pg()]}).status_code, 404)


if __name__ == "__main__":
    unittest.main()
