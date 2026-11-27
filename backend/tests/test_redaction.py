"""What a visitor who has not signed in is not shown.

The dashboard stays readable without an account - names and health - but
anything that would help somebody REACH a machine is removed on the way out of
the API. These tests are the enforcement; the components that decline to draw
an address are only tidiness, because a component that declines to draw
something has still been sent it.

Written as pairs wherever it is worth it: the anonymous call must not have the
field AND the signed-in call must still have it. A redaction that quietly
applied to everyone would pass half of these on its own.
"""

from __future__ import annotations

import unittest

from fastapi.testclient import TestClient

from tests import _env  # noqa: F401
from tests._helpers import make_request  # noqa: F401

from app import auth, ratelimit, redact
from app.main import app


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


def signed_in() -> TestClient:
    c = client()
    r = c.post("/api/auth/login", json={"username": "alice", "password": "wonderland"})
    assert r.status_code == 200, r.text
    return c


class ServerFieldTests(unittest.TestCase):
    """The inventory, which is where the addresses actually live."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.admin = signed_in()
        made = self.admin.post(
            "/api/servers",
            json={
                "name": "redact-probe",
                "addresses": ["10.77.0.1", "10.77.0.2"],
                "os": "linux",
                "port": 9100,
            },
        )
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/servers/{made.json()['id']}")

    def _row(self, c: TestClient) -> dict:
        rows = c.get("/api/servers").json()
        return next(r for r in rows if r["name"] == "redact-probe")

    def test_an_anonymous_caller_gets_no_addresses(self):
        row = self._row(client())
        self.assertEqual(row["addresses"], [])
        self.assertIsNone(row["address"])
        self.assertEqual(row["dormant_addresses"], [])
        self.assertEqual(row["address_seen"], {})

    def test_an_anonymous_caller_gets_no_port_or_hostname(self):
        row = self._row(client())
        self.assertIsNone(row["port"])
        self.assertIsNone(row["hostname"])
        self.assertIsNone(row["host_id"])
        self.assertIsNone(row["platform"])

    def test_an_anonymous_caller_still_gets_the_name_and_the_state(self):
        """The point of leaving the page readable at all."""
        row = self._row(client())
        self.assertEqual(row["name"], "redact-probe")
        self.assertEqual(row["os"], "linux")
        self.assertIn("state", row)

    def test_a_signed_in_caller_gets_everything(self):
        row = self._row(self.admin)
        self.assertEqual(row["addresses"], ["10.77.0.1", "10.77.0.2"])
        self.assertEqual(row["address"], "10.77.0.1")
        self.assertEqual(row["port"], 9100)

    def test_redacting_does_not_mutate_the_stored_row(self):
        """The store hands out shared objects; a copy is made for a reason.

        Without it, one anonymous request would blank the inventory for every
        signed-in request afterwards - and only until the next restart, which
        is the hardest kind of bug to reproduce.
        """
        self.assertEqual(self._row(client())["addresses"], [])
        self.assertEqual(self._row(self.admin)["addresses"], ["10.77.0.1", "10.77.0.2"])


class PrometheusProxyTests(unittest.TestCase):
    """The other way the same information used to leave the building."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()

    def test_targets_lose_their_instance_and_scrape_url(self):
        r = client().get("/api/prom/targets")
        if r.status_code != 200:
            self.skipTest(f"Prometheus is not reachable from the tests ({r.status_code})")
        for target in r.json()["data"]["activeTargets"]:
            with self.subTest(target=target):
                self.assertNotIn("scrapeUrl", target)
                self.assertNotIn("lastError", target)
                self.assertNotIn("instance", target.get("labels", {}))

    def test_redacted_alerts_stay_distinguishable(self):
        """Stripping the labels must not merge two alerts into one.

        Driven through the route with a stubbed Prometheus, because the real
        one may not have three near-identical alerts firing when this runs -
        and this is exactly the case that broke.
        """
        from unittest import mock

        def alert(instance):
            return {"labels": {"alertname": "DiskFillingUpWindows", "server_name": "mihir",
                               "volume": "C:", "instance": instance},
                    "state": "firing", "annotations": {}}

        body = {"status": "success", "data": {"alerts": [
            alert("172.23.4.109:9182"), alert("172.23.4.91:9182"), alert("172.23.10.144:9182"),
        ]}}
        with mock.patch("app.prom._proxy", return_value=body):
            r = client().get("/api/prom/alerts")
        self.assertEqual(r.status_code, 200)
        alerts = r.json()["data"]["alerts"]
        self.assertEqual(len(alerts), 3)
        for a in alerts:
            self.assertNotIn("instance", a["labels"], "the address survived redaction")
        prints = {a["fingerprint"] for a in alerts}
        self.assertEqual(len(prints), 3, "three alerts collapsed into fewer identities")
        for p in prints:
            self.assertNotIn("172.23", p, "the identity leaked the address")

    def test_a_signed_in_caller_still_sees_the_instance(self):
        c = signed_in()
        r = c.get("/api/prom/targets")
        if r.status_code != 200:
            self.skipTest(f"Prometheus is not reachable from the tests ({r.status_code})")
        targets = r.json()["data"]["activeTargets"]
        if not targets:
            self.skipTest("no active targets to inspect")
        self.assertTrue(
            any("instance" in t.get("labels", {}) for t in targets),
            "a signed-in caller lost the instance label too",
        )


class RedactionUnitTests(unittest.TestCase):
    """The module itself, without a server or a network in the way."""

    def test_labels_that_name_a_machine_are_removed(self):
        cleaned = redact.strip_labels(
            {"instance": "10.0.0.1:9100", "job": "unidash", "server_name": "web1"}
        )
        self.assertNotIn("instance", cleaned)
        self.assertEqual(cleaned["job"], "unidash")
        self.assertEqual(cleaned["server_name"], "web1")

    def test_label_matching_ignores_case(self):
        self.assertEqual(redact.strip_labels({"Instance": "x", "job": "y"}), {"job": "y"})


class AlertIdentityTests(unittest.TestCase):
    """Telling two alerts apart after the label that separated them is gone.

    Three machines filling their C: drive produce three alerts whose labels
    differ by `instance` and nothing else. Stripping it left them identical,
    so the dashboard - which builds an alert's identity from its labels -
    saw one alert where three were firing. A browser audit found it as a
    duplicate-key warning; the warning was the symptom.
    """

    def labels(self, instance: str) -> dict:
        return {
            "alertname": "DiskFillingUpWindows", "domain": "it",
            "server_name": "mihir", "severity": "warning",
            "volume": "C:", "instance": instance,
        }

    def test_alerts_that_differ_only_by_instance_get_different_ids(self):
        a = redact.alert_identity(self.labels("172.23.4.109:9182"))
        b = redact.alert_identity(self.labels("172.23.4.91:9182"))
        c = redact.alert_identity(self.labels("172.23.10.144:9182"))
        self.assertEqual(len({a, b, c}), 3)

    def test_the_id_does_not_leak_the_address_it_was_built_from(self):
        """The whole point of stripping `instance` was that an anonymous
        caller does not get to see it."""
        identity = redact.alert_identity(self.labels("172.23.4.109:9182"))
        self.assertNotIn("172.23", identity)
        self.assertNotIn("9182", identity)
        self.assertTrue(all(ch in "0123456789abcdef" for ch in identity))

    def test_it_is_stable_across_calls_and_key_order(self):
        # It becomes a React key, so it has to survive a refetch that returns
        # the same alert with its labels in a different order.
        one = redact.alert_identity({"b": "2", "a": "1"})
        two = redact.alert_identity({"a": "1", "b": "2"})
        self.assertEqual(one, two)
        self.assertEqual(one, redact.alert_identity({"a": "1", "b": "2"}))

    def test_the_same_alert_on_two_machines_is_two_ids(self):
        self.assertNotEqual(
            redact.alert_identity({"alertname": "X", "server_name": "a"}),
            redact.alert_identity({"alertname": "X", "server_name": "b"}),
        )

    def test_a_value_containing_the_separator_cannot_forge_another_label(self):
        # {"a": "1=2"} and {"a=1": "2"} must not hash the same.
        self.assertNotEqual(
            redact.alert_identity({"a": "1=2"}),
            redact.alert_identity({"a=1": "2"}),
        )

    def test_junk_is_an_empty_id_rather_than_an_error(self):
        for junk in (None, [], "labels", 7):
            self.assertEqual(redact.alert_identity(junk), "", junk)

    def test_a_prometheus_result_keeps_its_numbers(self):
        payload = {
            "status": "success",
            "data": {
                "resultType": "vector",
                "result": [
                    {"metric": {"instance": "10.0.0.1:9100", "job": "u"}, "value": [1, "42"]}
                ],
            },
        }
        cleaned = redact.blank_prom_result(payload)
        series = cleaned["data"]["result"][0]
        self.assertEqual(series["value"], [1, "42"])
        self.assertNotIn("instance", series["metric"])
        self.assertEqual(series["metric"]["job"], "u")

    def test_a_shape_it_does_not_recognise_is_returned_untouched(self):
        """Guessing at an unfamiliar payload would be worse than passing it."""
        for odd in (None, [], "text", {"error": "boom"}, {"data": {"result": "nope"}}):
            with self.subTest(payload=odd):
                self.assertEqual(redact.blank_prom_result(odd), odd)

    def test_an_update_title_loses_its_os_build(self):
        """The patch level is the part of a title worth withholding.

        The title stays - "a security update is pending on mihir" is the
        readable half of the panel - and the build number, which says how far
        behind the machine is, does not.
        """
        trimmed = redact.blunt_title(
            {"title": "2026-09 Security Update (KB5129195) (26200.9457)"}
        )
        self.assertEqual(trimmed["title"], "2026-09 Security Update (KB5129195)")

    def test_an_update_title_keeps_everything_that_is_not_a_build(self):
        """The KB number, a version in the name, a year: all part of the name."""
        for title in (
            "2026-01 Cumulative Update for Windows 11 Version 24H2 for x64-based Systems (KB5034123)",
            "Windows Malicious Software Removal Tool x64 - v5.130 (KB890830)",
            "Update for Windows 10 Version 22H2 (KB5001716)",
            "Feature update to Windows 11, version 24H2",
        ):
            with self.subTest(title=title):
                self.assertEqual(redact.blunt_title({"title": title})["title"], title)

    def test_blunting_a_title_leaves_a_metric_without_one_alone(self):
        for metric in ({}, {"title": ""}, {"job": "unidash"}):
            with self.subTest(metric=metric):
                self.assertEqual(redact.blunt_title(metric), metric)

    def test_a_drive_sensor_becomes_its_kind_and_a_cpu_core_does_not(self):
        self.assertEqual(
            redact.blunt_sensor({"kind": "ssd", "sensor": "KBG50ZNS256G NVMe KIOXIA"})["sensor"],
            "SSD",
        )
        self.assertEqual(
            redact.blunt_sensor({"kind": "cpu", "sensor": "CPU Core #1"})["sensor"],
            "CPU Core #1",
        )

    def test_an_info_metric_is_withheld_and_a_reading_is_not(self):
        self.assertTrue(redact.describes_hardware({"__name__": "windows_cpu_info"}))
        self.assertTrue(redact.describes_hardware({"__name__": "node_dmi_info"}))
        self.assertFalse(redact.describes_hardware({"__name__": "windows_cpu_time_total"}))
        # An aggregation drops __name__, which is what lets the charts through.
        self.assertFalse(redact.describes_hardware({"server_name": "mihir"}))

    def test_a_network_device_keeps_its_readings_and_loses_what_names_it(self):
        # Its name and its model and software are descriptions, withheld whole.
        self.assertTrue(redact.describes_hardware({"__name__": "sysName", "sysName": "core-sw1"}))
        self.assertTrue(redact.describes_hardware({"__name__": "sysDescr", "sysDescr": "Cisco IOS 15.2(7)E8"}))
        self.assertTrue(redact.describes_hardware({"__name__": "ifType_info", "ifType": "ethernetCsmacd"}))
        self.assertFalse(redact.describes_hardware({"__name__": "ifOperStatus"}))
        # A port reading keeps its position and loses what someone wrote on it.
        cleaned = redact.strip_labels({"ifIndex": "1", "ifName": "Gi0/1", "ifDescr": "GigabitEthernet0/1",
                                       "ifAlias": "uplink to fw-01 10.1.1.1", "server_id": "sw1"})
        self.assertEqual(cleaned, {"ifIndex": "1", "ifName": "Gi0/1", "ifDescr": "GigabitEthernet0/1", "server_id": "sw1"})
        # The hostname a label_replace puts on sysName for the page goes too.
        self.assertEqual(redact.strip_labels({"hostname": "core-sw1", "sysName": "core-sw1"}), {})

    def test_health_loses_the_hardware_and_keeps_the_verdict(self):
        cleaned = redact.blank_health(
            {"status": "ok", "database": {}, "system": {"cores": 8}, "process": {"rss": 1}}
        )
        self.assertEqual(cleaned["status"], "ok")
        self.assertIn("database", cleaned)
        self.assertNotIn("system", cleaned)
        self.assertNotIn("process", cleaned)


class VerifyEndpointTests(unittest.TestCase):
    """The subrequest nginx makes before it will proxy /prom."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()

    def test_anonymous_is_refused(self):
        self.assertEqual(client().get("/api/auth/verify").status_code, 401)

    def test_a_session_is_accepted(self):
        self.assertEqual(signed_in().get("/api/auth/verify").status_code, 204)

    def test_it_returns_no_body(self):
        """nginx discards it, and a body would be sent on every proxied request."""
        r = signed_in().get("/api/auth/verify")
        self.assertEqual(r.content, b"")


if __name__ == "__main__":
    unittest.main()
