"""A network device's type, and a network device's lack of a domain.

`device_type` decides what the unidash_snmp job asks a device for (the file_sd
label the job relabels on) and which panels its page shows; every network row
has one and nothing else does. Network rows have no domain at all, and the API
says so rather than quietly dropping one it was given.
"""

from __future__ import annotations

import json
import unittest
import uuid
from unittest import mock

from fastapi.testclient import TestClient
from pydantic import ValidationError

from tests import _env  # noqa: F401
from tests._helpers import fresh_store, put_rows, stored_rows

from app import auth, ratelimit, redact
from app.api import servers as servers_api
from app.main import app
from app.models import DEFAULT_DEVICE_TYPE, DeviceType, OSKind, Server, ServerUpdate
from app.store import _migrate
from app.store_targets import targets_documents
from app.users import ROLE_DOMAIN_ADMIN


class ModelTests(unittest.TestCase):
    def test_the_nine_types_in_the_order_every_list_shows_them(self):
        self.assertEqual([t.value for t in DeviceType],
                         ["switch", "router", "firewall", "nas", "wap", "nic", "ups", "pdu", "sensor"])
        self.assertEqual(DEFAULT_DEVICE_TYPE, DeviceType.switch)

    def test_a_network_row_without_a_type_is_a_switch(self):
        s = Server(name="sw", addresses=["10.0.0.2"], os=OSKind.network)
        self.assertEqual(s.device_type, DeviceType.switch)
        self.assertEqual(Server(name="u", addresses=["10.0.0.3"], os="network", device_type="ups").device_type,
                         DeviceType.ups)

    def test_only_a_network_row_has_a_type(self):
        for os_kind in ("linux", "windows"):
            s = Server(name="box", addresses=["10.0.0.4"], os=os_kind, device_type="ups")
            self.assertIsNone(s.device_type, os_kind)

    def test_a_network_row_has_no_domain(self):
        s = Server(name="sw", addresses=["10.0.0.2"], os="network", domain="prod")
        self.assertIsNone(s.domain)
        self.assertEqual(Server(name="box", addresses=["10.0.0.4"], os="linux", domain="prod").domain, "prod")

    def test_an_unknown_type_is_refused(self):
        with self.assertRaises(ValidationError):
            Server(name="sw", addresses=["10.0.0.2"], os="network", device_type="toaster")
        with self.assertRaises(ValidationError):
            ServerUpdate(device_type="toaster")
        self.assertEqual(ServerUpdate(device_type="pdu").device_type, DeviceType.pdu)


class MigrationTests(unittest.TestCase):
    def test_a_stored_network_row_becomes_a_switch_with_no_domain(self):
        row = _migrate({"id": "a1", "name": "core", "addresses": ["10.0.0.9"], "os": "network", "domain": "prod"})
        self.assertEqual(row["device_type"], "switch")
        self.assertIsNone(row["domain"])

    def test_a_stored_type_is_kept(self):
        row = _migrate({"id": "a1", "name": "ups", "addresses": ["10.0.0.9"], "os": "network", "device_type": "ups"})
        self.assertEqual(row["device_type"], "ups")

    def test_a_server_is_left_alone(self):
        row = _migrate({"id": "a2", "name": "box", "addresses": ["10.0.0.8"], "os": "linux", "domain": "prod"})
        self.assertNotIn("device_type", row)
        self.assertEqual(row["domain"], "prod")

    def test_the_store_reads_an_old_file_as_the_new_shape_and_writes_it_back(self):
        st = fresh_store()
        put_rows(st, [
            {"id": "old-sw", "name": "old-sw", "addresses": ["10.0.0.20"], "os": "network", "domain": "prod",
             "port": 161, "created_at": "2026-01-01T00:00:00+00:00"},
            {"id": "old-box", "name": "old-box", "addresses": ["10.0.0.21"], "os": "linux", "domain": "prod",
             "port": 9100, "created_at": "2026-01-01T00:00:00+00:00"},
        ])
        sw, box = sorted(st.list(), key=lambda s: s.name != "old-sw")
        self.assertEqual((sw.device_type, sw.domain), (DeviceType.switch, None))
        self.assertEqual((box.device_type, box.domain), (None, "prod"))
        st.update("old-box", lambda s: s.model_copy(update={"name": "old-box2"}))
        stored = {r["id"]: r for r in stored_rows()}
        self.assertEqual(stored["old-sw"]["device_type"], "switch")
        self.assertIsNone(stored["old-sw"]["domain"])
        self.assertIsNone(stored["old-box"]["device_type"])


class TargetsTests(unittest.TestCase):
    def test_a_network_target_carries_its_type_and_a_server_none(self):
        rows = [
            Server(id="u1", name="ups-1", addresses=["10.0.0.30"], os="network", device_type="ups"),
            Server(id="s1", name="sw-1", addresses=["10.0.0.31"], os="network"),
            Server(id="l1", name="box", addresses=["10.0.0.32"], os="linux", domain="prod"),
        ]
        doc, _ = targets_documents(rows)
        labels = {entry["labels"]["server_id"]: entry["labels"] for entry in doc}
        self.assertEqual(labels["u1"]["device_type"], "ups")
        self.assertEqual(labels["s1"]["device_type"], "switch")
        self.assertNotIn("device_type", labels["l1"])
        self.assertNotIn("domain", labels["u1"])

    def test_the_store_writes_the_label(self):
        st = fresh_store()
        st.add(Server(name="pdu-1", addresses=["10.0.0.33"], os="network", device_type="pdu"))
        (entry,) = json.loads(st.targets_file.read_text(encoding="utf-8"))
        self.assertEqual(entry["labels"]["device_type"], "pdu")


class RedactionTests(unittest.TestCase):
    def test_the_type_is_not_sensitive(self):
        s = Server(name="ups-1", addresses=["10.0.0.30"], os="network", device_type="ups")
        blanked = redact.blank_server(s)
        self.assertEqual(blanked["device_type"], "ups")
        self.assertEqual(blanked["addresses"], [])
        self.assertEqual(redact.portless_server(s)["device_type"], "ups")

    def test_a_vendor_mibs_serials_and_ups_identity_are_withheld_signed_out(self):
        payload = {"status": "success", "data": {"resultType": "vector", "result": [
            {"metric": {"__name__": "pduSerialNumber", "pduSerialNumber": "QFA1234", "pduId": "1"}, "value": [0, "1"]},
            {"metric": {"__name__": "upsBasicIdentModel", "upsBasicIdentModel": "Smart-UPS 1500"}, "value": [0, "1"]},
            {"metric": {"__name__": "upsIdentModel", "upsIdentModel": "X"}, "value": [0, "1"]},
            {"metric": {"__name__": "upsBasicOutputStatus", "upsBasicOutputStatus": "onBattery",
                        "server_id": "u1"}, "value": [0, "1"]},
            {"metric": {"server_id": "u1", "upsAdvIdentSerialNumber": "AS1"}, "value": [0, "42"]},
        ]}}
        result = redact.blank_prom_result(payload)["data"]["result"]
        names = [r["metric"].get("__name__") for r in result]
        self.assertEqual(names, ["upsBasicOutputStatus", None], "the readings stay, the descriptions go")
        self.assertEqual(result[0]["metric"]["upsBasicOutputStatus"], "onBattery")
        self.assertNotIn("upsAdvIdentSerialNumber", result[1]["metric"])
        # The label names a reading carries are not caught by the pattern.
        for label in ("upsInputLineIndex", "upsOutputLineIndex", "outletLabel", "sensorProbeTempDescription"):
            self.assertIsNone(redact.SPEC_NAME_PATTERN.search(label), label)


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


class RouteTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        self.tag = uuid.uuid4().hex[:6]
        self.net = "10.{}.{}".format(int(self.tag[0:2], 16), int(self.tag[2:4], 16))
        self.c = client()
        self.assertEqual(self.c.post("/api/auth/login", json={"username": "alice", "password": "wonderland"}).status_code, 200)
        made = self.c.post("/api/domains", json={"name": f"dt-dom-{self.tag}"})
        self.assertIn(made.status_code, (200, 201), made.text)
        self.domain = made.json()["id"]
        self.addCleanup(self.c.delete, f"/api/domains/{self.domain}")
        self.hosts = 0

    def _create(self, body, code=201):
        self.hosts += 1
        r = self.c.post("/api/servers", json={"addresses": [f"{self.net}.{self.hosts}"], **body})
        self.assertEqual(r.status_code, code, r.text)
        if r.status_code in (200, 201):
            self.addCleanup(self.c.delete, f"/api/servers/{r.json()['id']}?purge=true")
        return r

    def test_create_takes_a_type_and_defaults_to_a_switch(self):
        ups = self._create({"name": f"dt-ups-{self.tag}", "os": "network", "device_type": "ups"}).json()
        self.assertEqual((ups["device_type"], ups["port"], ups["domain"]), ("ups", 161, None))
        sw = self._create({"name": f"dt-switch-{self.tag}", "os": "network"}).json()
        self.assertEqual(sw["device_type"], "switch")
        box = self._create({"name": f"dt-box-{self.tag}", "os": "linux"}).json()
        self.assertIsNone(box["device_type"])
        listed = {s["id"]: s for s in self.c.get("/api/servers").json()}
        self.assertEqual(listed[ups["id"]]["device_type"], "ups")

    def test_create_refuses_a_domain_for_a_network_device(self):
        r = self._create({"name": f"dt-dom-{self.tag}", "os": "network", "domain": self.domain}, code=400)
        self.assertIn("no domain", r.json()["detail"])
        # "" is the dashboard's "No domain", and is not a domain.
        self._create({"name": f"dt-nodom-{self.tag}", "os": "network", "domain": ""})

    def test_create_refuses_a_type_for_a_server(self):
        r = self._create({"name": f"dt-typed-{self.tag}", "os": "linux", "device_type": "ups"}, code=400)
        self.assertIn("Only a network device", r.json()["detail"])
        self._create({"name": f"dt-null-{self.tag}", "os": "windows", "device_type": None})
        self._create({"name": f"dt-bad-{self.tag}", "os": "network", "device_type": "toaster"}, code=422)

    def test_the_create_is_audited_with_its_type(self):
        with mock.patch.object(servers_api.db, "audit") as audit:
            self._create({"name": f"dt-aud-{self.tag}", "os": "network", "device_type": "sensor"})
        self.assertEqual(audit.call_args.args[0], "server.created")
        self.assertEqual(audit.call_args.kwargs["device_type"], "sensor")

    def test_patch_changes_the_type_and_the_audit_says_from_what(self):
        sw = self._create({"name": f"dt-chg-{self.tag}", "os": "network"}).json()
        with mock.patch.object(servers_api.db, "audit") as audit:
            r = self.c.patch(f"/api/servers/{sw['id']}", json={"device_type": "pdu"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["device_type"], "pdu")
        self.assertEqual(audit.call_args.kwargs["device_type"], {"from": "switch", "to": "pdu"})
        self.assertEqual(audit.call_args.kwargs["fields"], ["device_type"])
        # null is no change; an unknown type is a 422.
        r = self.c.patch(f"/api/servers/{sw['id']}", json={"device_type": None, "name": f"dt-chg2-{self.tag}"})
        self.assertEqual((r.status_code, r.json()["device_type"]), (200, "pdu"))
        self.assertEqual(self.c.patch(f"/api/servers/{sw['id']}", json={"device_type": "toaster"}).status_code, 422)
        with mock.patch.object(servers_api.db, "audit") as audit:
            self.c.patch(f"/api/servers/{sw['id']}", json={"name": f"dt-chg3-{self.tag}"})
        self.assertNotIn("device_type", audit.call_args.kwargs)

    def test_patch_refuses_a_domain_for_a_network_device(self):
        sw = self._create({"name": f"dt-pdom-{self.tag}", "os": "network"}).json()
        r = self.c.patch(f"/api/servers/{sw['id']}", json={"domain": self.domain})
        self.assertEqual(r.status_code, 400, r.text)
        self.assertIn("no domain", r.json()["detail"])
        self.assertEqual(self.c.patch(f"/api/servers/{sw['id']}", json={"domain": ""}).status_code, 200)

    def test_patch_refuses_a_type_for_a_server(self):
        box = self._create({"name": f"dt-ptyp-{self.tag}", "os": "linux"}).json()
        r = self.c.patch(f"/api/servers/{box['id']}", json={"device_type": "nas"})
        self.assertEqual(r.status_code, 400, r.text)
        # Nor in the same breath as turning a device back into a server.
        sw = self._create({"name": f"dt-back-{self.tag}", "os": "network", "device_type": "nas"}).json()
        r = self.c.patch(f"/api/servers/{sw['id']}", json={"os": "linux", "device_type": "nas"})
        self.assertEqual(r.status_code, 400, r.text)

    def test_a_server_turned_into_a_device_leaves_its_domain_and_becomes_a_switch(self):
        box = self._create({"name": f"dt-turn-{self.tag}", "os": "linux", "domain": self.domain}).json()
        with mock.patch.object(servers_api.db, "audit") as audit:
            r = self.c.patch(f"/api/servers/{box['id']}", json={"os": "network"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((r.json()["device_type"], r.json()["domain"], r.json()["port"]), ("switch", None, 161))
        self.assertEqual(audit.call_args.kwargs["device_type"], {"from": None, "to": "switch"})
        # And typed in the same PATCH, as the dashboard sends it.
        r = self.c.patch(f"/api/servers/{box['id']}", json={"os": "linux"})
        self.assertEqual((r.json()["device_type"], r.json()["port"]), (None, 9100))
        r = self.c.patch(f"/api/servers/{box['id']}", json={"os": "network", "device_type": "wap"})
        self.assertEqual((r.status_code, r.json()["device_type"]), (200, "wap"))
        # Asking for a domain while becoming a device is refused, not half-done.
        r = self.c.patch(f"/api/servers/{box['id']}", json={"os": "linux"})
        r = self.c.patch(f"/api/servers/{box['id']}", json={"os": "network", "domain": self.domain})
        self.assertEqual(r.status_code, 400, r.text)


class DomainAdminTests(unittest.TestCase):
    """Turning a server into a network device takes it out of its domain."""

    PASSWORD = "Device-Types7!"

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.tag = uuid.uuid4().hex[:8]
        self.net = "10.{}.{}".format(int(self.tag[0:2], 16), int(self.tag[2:4], 16))
        self.admin = client()
        self.assertEqual(self.admin.post("/api/auth/login", json={"username": "alice", "password": "wonderland"}).status_code, 200)
        made = self.admin.post("/api/domains", json={"name": f"dt-da-{self.tag}"})
        self.domain = made.json()["id"]
        self.addCleanup(self.admin.delete, f"/api/domains/{self.domain}")
        box = self.admin.post("/api/servers", json={"name": f"dt-da-box-{self.tag}", "addresses": [f"{self.net}.1"],
                                                     "os": "linux", "domain": self.domain})
        self.assertEqual(box.status_code, 201, box.text)
        self.box = box.json()["id"]
        self.addCleanup(self.admin.delete, f"/api/servers/{self.box}?purge=true")
        user = f"dt-da-{self.tag}"
        created = self.admin.post("/api/users", json={"username": user, "password": self.PASSWORD,
                                                       "role": ROLE_DOMAIN_ADMIN, "domains": [self.domain]})
        self.assertEqual(created.status_code, 201, created.text)
        self.addCleanup(self.admin.delete, f"/api/users/{user}")
        self.dom = client()
        self.assertEqual(self.dom.post("/api/auth/login", json={"username": user, "password": self.PASSWORD}).status_code, 200)

    def test_it_is_refused_like_filing_the_server_outside_their_domains(self):
        r = self.dom.patch(f"/api/servers/{self.box}", json={"os": "network"})
        self.assertIn(r.status_code, (403, 404), r.text)
        after = self.admin.get("/api/servers").json()
        (row,) = [s for s in after if s["id"] == self.box]
        self.assertEqual((row["os"], row["domain"]), ("linux", self.domain), "nothing was changed")


if __name__ == "__main__":
    unittest.main()
