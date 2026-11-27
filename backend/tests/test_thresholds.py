"""Roles and thresholds: what line each server is judged against, and who says so."""

from __future__ import annotations

import json
import re
import unittest
from datetime import timedelta
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient
from pydantic import ValidationError

from tests import _env  # noqa: F401
from tests._helpers import fresh_store, put_rows, stored_rows

from app import observability as obs
from app import ratelimit, thresholds
from app.api import servers as servers_api
from app.main import app
from app.models import (
    Announcement,
    OSKind,
    Server,
    ServerCreate,
    ServerRole,
    ServerState,
    ServerUpdate,
    ThresholdLevel,
)

REPO = Path(__file__).resolve().parents[2]
WEEK = timedelta(days=7)


def box(**extra) -> Server:
    return Server(**{"name": "box", "addresses": ["10.0.0.1"], "os": OSKind.linux, **extra})


class DefaultsTests(unittest.TestCase):
    def test_every_role_has_every_metric_with_warn_below_crit(self):
        self.assertEqual(set(thresholds.DEFAULTS), {r.value for r in ServerRole})
        for role, table in thresholds.DEFAULTS.items():
            self.assertEqual(tuple(table), thresholds.METRICS, role)
            for metric, pair in table.items():
                self.assertLess(pair["warn"], pair["crit"], f"{role}.{metric}")

    def test_general_is_the_old_fixed_line(self):
        """A row nobody has classified must behave exactly as before roles:
        the constants the rules used to hard-code, and config.js THRESHOLDS."""
        self.assertEqual(
            thresholds.DEFAULTS["general"],
            {"cpu": {"warn": 80, "crit": 95}, "memory": {"warn": 80, "crit": 95}, "disk": {"warn": 85, "crit": 95}},
        )

    def test_the_dashboards_copy_of_the_table_agrees(self):
        """src/lib/thresholds.js mirrors the table for the editor's
        placeholders. Read with a pattern rather than run: the file is plain
        literals, and a drift between the two would show a placeholder that is
        not the line the rules use."""
        source = (REPO / "src" / "lib" / "thresholds.js").read_text(encoding="utf-8")
        block = re.search(r"export const ROLE_DEFAULTS = \{(.*?)\n\}", source, re.S).group(1)
        mirrored: dict = {}
        for role, body in re.findall(r"\n  (\w+): \{(.*?)\n  \}", block, re.S):
            mirrored[role] = {
                metric: {"warn": float(w), "crit": float(c)}
                for metric, w, c in re.findall(r"(\w+): \{ warn: ([\d.]+), crit: ([\d.]+) \}", body)
            }
        expected = {
            role: {m: {k: float(v) for k, v in pair.items()} for m, pair in table.items()}
            for role, table in thresholds.DEFAULTS.items()
        }
        self.assertEqual(mirrored, expected)

    def test_config_js_fallback_is_the_general_line(self):
        """THRESHOLDS in config.js colours a row that carries no thresholds of
        its own (none does today, but an older API would send none)."""
        source = (REPO / "src" / "config.js").read_text(encoding="utf-8")
        block = re.search(r"export const THRESHOLDS = \{(.*?)\n\}", source, re.S).group(1)
        found = {
            m: {"warn": float(w), "crit": float(c)}
            for m, w, c in re.findall(r"(\w+): \{ warn: ([\d.]+), crit: ([\d.]+) \}", block)
        }
        self.assertEqual(found, {m: {k: float(v) for k, v in p.items()} for m, p in thresholds.DEFAULTS["general"].items()})

    def test_effective_replaces_whole_metrics_and_leaves_the_rest(self):
        got = thresholds.effective("database", {"disk": {"warn": 70, "crit": 90}, "cpu": None})
        self.assertEqual(got["disk"], {"warn": 70.0, "crit": 90.0})
        self.assertEqual(got["memory"], {"warn": 95, "crit": 98})
        self.assertEqual(got["cpu"], {"warn": 85, "crit": 95})

    def test_an_unknown_role_reads_as_general(self):
        self.assertEqual(thresholds.effective("mainframe"), thresholds.DEFAULTS["general"])

    def test_defaults_for_is_a_copy(self):
        thresholds.defaults_for("general")["cpu"]["warn"] = 1
        self.assertEqual(thresholds.DEFAULTS["general"]["cpu"]["warn"], 80)


class ModelTests(unittest.TestCase):
    def test_a_new_row_is_general_with_no_overrides(self):
        s = box()
        self.assertEqual(s.role, ServerRole.general)
        self.assertIsNone(s.thresholds)
        self.assertEqual(s.effective_thresholds, thresholds.DEFAULTS["general"])

    def test_a_database_row_is_judged_by_the_database_line(self):
        s = box(role="database")
        self.assertEqual(s.effective_thresholds["memory"], {"warn": 95, "crit": 98})

    def test_an_override_wins_for_its_metric_only(self):
        s = box(role="database", thresholds={"memory": {"warn": 90, "crit": 97}})
        self.assertEqual(s.effective_thresholds["memory"], {"warn": 90.0, "crit": 97.0})
        self.assertEqual(s.effective_thresholds["cpu"], {"warn": 85, "crit": 95})

    def test_levels_are_percentages_with_warn_below_crit(self):
        for bad in ({"warn": 90, "crit": 90}, {"warn": 95, "crit": 90}, {"warn": -1, "crit": 50},
                    {"warn": 50, "crit": 101}, {"warn": 50}, {"warn": 50, "crit": 60, "for": "10m"}):
            with self.assertRaises(ValidationError, msg=bad):
                ThresholdLevel(**bad)
        self.assertEqual(ThresholdLevel(warn=0, crit=100).crit, 100)

    def test_only_the_three_metrics_can_be_overridden(self):
        with self.assertRaises(ValidationError):
            box(thresholds={"swap": {"warn": 50, "crit": 60}})

    def test_an_override_of_nothing_is_none(self):
        self.assertIsNone(box(thresholds={}).thresholds)
        self.assertIsNone(box(thresholds={"cpu": None, "memory": None}).thresholds)

    def test_an_unknown_role_is_refused(self):
        with self.assertRaises(ValidationError):
            box(role="mainframe")

    def test_a_network_devices_role_is_fixed(self):
        """Normalised on every path that builds a row, so a row read back from
        disk or turned into a network device by a PATCH never fails over it."""
        s = Server(name="sw", addresses=["10.0.0.2"], os=OSKind.network, role="database")
        self.assertEqual(s.role, ServerRole.general)
        self.assertEqual(s.effective_thresholds, thresholds.DEFAULTS["general"])

    def test_creating_a_network_device_with_a_role_is_refused_not_ignored(self):
        with self.assertRaises(ValidationError):
            ServerCreate(name="sw", addresses=["10.0.0.2"], os="network", role="database")
        self.assertEqual(ServerCreate(name="sw", addresses=["10.0.0.2"], os="network", role="general").role,
                         ServerRole.general)

    def test_the_patch_model_takes_a_role_overrides_or_a_clear(self):
        self.assertEqual(ServerUpdate(role="file").role, ServerRole.file)
        self.assertEqual(ServerUpdate(thresholds="").thresholds, "")
        self.assertEqual(ServerUpdate(thresholds={"disk": {"warn": 90, "crit": 97}}).thresholds.disk.warn, 90)
        with self.assertRaises(ValidationError):
            ServerUpdate(thresholds="none")
        with self.assertRaises(ValidationError):
            ServerUpdate(thresholds={"disk": {"warn": 97, "crit": 90}})

    def test_overrides_cannot_be_changed_in_place(self):
        """The store's copies share anything that is not a list, dict or set."""
        s = box(thresholds={"cpu": {"warn": 50, "crit": 60}})
        with self.assertRaises(ValidationError):
            s.thresholds.cpu.warn = 10


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()

    def test_role_and_overrides_round_trip_and_the_effective_lines_are_not_stored(self):
        s = self.st.add(box(role="file", thresholds={"cpu": {"warn": 70, "crit": 90}}))
        stored = stored_rows()[0]
        self.assertEqual(stored["role"], "file")
        self.assertEqual(stored["thresholds"]["cpu"], {"warn": 70.0, "crit": 90.0})
        self.assertNotIn("effective_thresholds", stored)
        again = self.st.get(s.id)
        self.assertEqual(again.role, ServerRole.file)
        self.assertEqual(again.effective_thresholds["disk"], {"warn": 92, "crit": 97})

    def test_a_row_from_before_roles_reads_as_general(self):
        put_rows(self.st, [
            {"id": "old1", "name": "old", "addresses": ["10.0.0.3"], "os": "windows"}
        ])
        self.assertEqual(self.st.get("old1").role, ServerRole.general)
        self.assertIsNone(self.st.get("old1").thresholds)

    def test_an_announcement_never_changes_the_role(self):
        s = self.st.add(box(role="database", serial="SER-1"))
        self.st.record_announcement(
            Announcement(serial="SER-1", hostname="box", os=OSKind.linux, addresses=["10.0.0.1", "10.0.0.7"]),
            ["10.0.0.1", "10.0.0.7"], [], auto_approve=True, prune_after=WEEK,
        )
        self.assertEqual(self.st.get(s.id).role, ServerRole.database)

    def test_a_new_machine_that_announces_itself_is_general(self):
        res = self.st.record_announcement(
            Announcement(serial="SER-2", hostname="fresh", os=OSKind.windows, addresses=["10.0.0.8"]),
            ["10.0.0.8"], [], auto_approve=True, prune_after=WEEK,
        )
        self.assertEqual(res.server.role, ServerRole.general)


class CollectorTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()

    def _series(self, collector):
        family = next(iter(collector.collect()))
        return {(s.labels["server_id"], s.labels["metric"], s.labels["level"]): s.value for s in family.samples}

    def test_every_scraped_row_publishes_its_effective_lines(self):
        db = self.st.add(box(name="sql", role="database", addresses=["10.0.1.1"],
                             thresholds={"disk": {"warn": 80, "crit": 90}}))
        general = self.st.add(box(name="app", addresses=["10.0.1.2"]))
        series = self._series(obs.ThresholdCollector(self.st.list))
        self.assertEqual(series[(db.id, "memory", "warn")], 95.0)
        self.assertEqual(series[(db.id, "memory", "crit")], 98.0)
        self.assertEqual(series[(db.id, "disk", "warn")], 80.0)
        self.assertEqual(series[(general.id, "cpu", "warn")], 80.0)
        self.assertEqual(len(series), 2 * 3 * 2)

    def test_the_series_names_the_server_by_id_and_nothing_else(self):
        self.st.add(box())
        family = next(iter(obs.ThresholdCollector(self.st.list).collect()))
        self.assertEqual(family.name, "unidash_threshold")
        for sample in family.samples:
            self.assertEqual(set(sample.labels), {"server_id", "metric", "level"})

    def test_a_row_that_is_not_scraped_publishes_nothing(self):
        self.st.add(box(state=ServerState.archived))
        self.st.add(box(name="gone", addresses=["10.0.1.3"], state=ServerState.trashed))
        self.assertEqual(self._series(obs.ThresholdCollector(self.st.list)), {})

    def test_an_unreadable_inventory_publishes_nothing_rather_than_failing_the_scrape(self):
        def broken():
            raise json.JSONDecodeError("bad", "{", 0)

        with self.assertLogs("unidash.observability", "WARNING"):
            self.assertEqual(self._series(obs.ThresholdCollector(broken)), {})

    def test_the_apis_own_metrics_carry_the_series(self):
        payload, _ = obs.render_metrics()
        self.assertIn(b"# TYPE unidash_threshold gauge", payload)


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


class RouteTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        self.c = client()
        self.assertEqual(self.c.post("/api/auth/login", json={"username": "alice", "password": "wonderland"}).status_code, 200)
        r = self.c.post("/api/servers", json={"name": "thr-one", "addresses": ["10.77.0.1"], "os": "windows"})
        self.assertEqual(r.status_code, 201, r.text)
        self.row = r.json()

    def tearDown(self):
        for s in self.c.get("/api/servers").json():
            if s.get("name", "").startswith("thr-"):
                self.c.delete(f"/api/servers/{s['id']}?purge=true")

    def _patch(self, body):
        return self.c.patch(f"/api/servers/{self.row['id']}", json=body)

    def test_a_new_row_says_what_it_is_judged_against(self):
        self.assertEqual(self.row["role"], "general")
        self.assertIsNone(self.row["thresholds"])
        self.assertEqual(self.row["effective_thresholds"]["memory"], {"warn": 80.0, "crit": 95.0})

    def test_create_takes_a_role(self):
        r = self.c.post("/api/servers", json={"name": "thr-sql", "addresses": ["10.77.0.2"], "os": "windows",
                                              "role": "database"})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual(r.json()["effective_thresholds"]["memory"], {"warn": 95.0, "crit": 98.0})

    def test_create_refuses_a_role_for_a_network_device(self):
        r = self.c.post("/api/servers", json={"name": "thr-sw", "addresses": ["10.77.0.3"], "os": "network",
                                              "role": "database"})
        self.assertEqual(r.status_code, 422, r.text)

    def test_patch_sets_and_clears_the_role(self):
        r = self._patch({"role": "database"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["role"], "database")
        self.assertEqual(r.json()["effective_thresholds"]["cpu"], {"warn": 85.0, "crit": 95.0})
        r = self._patch({"role": None})
        self.assertEqual(r.json()["role"], "general")

    def test_patch_sets_and_clears_overrides(self):
        r = self._patch({"thresholds": {"memory": {"warn": 90, "crit": 97}}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["effective_thresholds"]["memory"], {"warn": 90.0, "crit": 97.0})
        self.assertEqual(r.json()["thresholds"]["memory"], {"warn": 90.0, "crit": 97.0})
        for clear in ("", None):
            self._patch({"thresholds": {"disk": {"warn": 90, "crit": 97}}})
            r = self._patch({"thresholds": clear})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertIsNone(r.json()["thresholds"], clear)
            self.assertEqual(r.json()["effective_thresholds"]["disk"], {"warn": 85.0, "crit": 95.0})

    def test_bad_overrides_are_422_not_500(self):
        for bad in ({"memory": {"warn": 97, "crit": 90}}, {"memory": {"warn": 50}}, {"memory": {"warn": 50, "crit": 150}},
                    {"swap": {"warn": 1, "crit": 2}}, "off", 80):
            r = self._patch({"thresholds": bad})
            self.assertEqual(r.status_code, 422, f"{bad} -> {r.status_code} {r.text[:120]}")
        self.assertEqual(self._patch({"role": "mainframe"}).status_code, 422)

    def test_a_network_devices_role_cannot_be_changed(self):
        r = self._patch({"os": "network", "role": "web"})
        self.assertEqual(r.status_code, 400, r.text)
        self.assertIn("fixed", r.json()["detail"])
        self._patch({"role": "database"})
        # Turned into a network device without naming a role: it becomes general.
        r = self._patch({"os": "network"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["role"], "general")
        self.assertEqual(self._patch({"role": "file"}).status_code, 400)
        self.assertEqual(self._patch({"role": "general"}).status_code, 200)

    def test_the_audit_log_records_the_old_and_new_values(self):
        self._patch({"role": "file"})
        with mock.patch.object(servers_api.db, "audit") as audit:
            self._patch({"role": "database", "thresholds": {"cpu": {"warn": 70, "crit": 90}}})
        detail = audit.call_args.kwargs
        self.assertEqual(audit.call_args.args[0], "server.changed")
        self.assertEqual(detail["role"], {"from": "file", "to": "database"})
        self.assertEqual(detail["thresholds"], {"from": None, "to": {"cpu": {"warn": 70.0, "crit": 90.0}}})
        with mock.patch.object(servers_api.db, "audit") as audit:
            self._patch({"name": "thr-renamed"})
        self.assertNotIn("role", audit.call_args.kwargs)
        self.assertNotIn("thresholds", audit.call_args.kwargs)

    def test_a_role_lost_to_a_change_of_os_is_audited_too(self):
        self._patch({"role": "database"})
        with mock.patch.object(servers_api.db, "audit") as audit:
            self._patch({"os": "network"})
        self.assertEqual(audit.call_args.kwargs["role"], {"from": "database", "to": "general"})

    def test_create_is_audited_with_its_role(self):
        with mock.patch.object(servers_api.db, "audit") as audit:
            self.c.post("/api/servers", json={"name": "thr-web", "addresses": ["10.77.0.4"], "os": "linux", "role": "web"})
        self.assertEqual(audit.call_args.kwargs["role"], "web")
        self.assertIsNone(audit.call_args.kwargs["thresholds"])

    def test_writes_need_a_session(self):
        r = client().patch(f"/api/servers/{self.row['id']}", json={"role": "database"})
        self.assertIn(r.status_code, (401, 403), r.text)

    def test_a_signed_out_reader_still_sees_the_lines(self):
        """Inventory data, not a way to reach the machine: the wall screen's
        cards colour by the same lines as everyone else's."""
        self._patch({"role": "database"})
        rows = [s for s in client().get("/api/servers").json() if s["id"] == self.row["id"]]
        self.assertEqual(rows[0]["role"], "database")
        self.assertEqual(rows[0]["effective_thresholds"]["memory"], {"warn": 95.0, "crit": 98.0})
        self.assertEqual(rows[0]["addresses"], [])


if __name__ == "__main__":
    unittest.main()
