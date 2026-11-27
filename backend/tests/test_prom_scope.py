"""What a scoped account may read from Prometheus.

/api/servers has always been the single choke point for a viewer's visibility,
and the dashboard joins everything it draws onto that list - so a machine
outside a viewer's domains never appeared in the UI. The Prometheus routes
underneath it had no such limit: every one of them answered any signed-in
caller with the whole fleet, including /api/prom/targets, which carries the
scrape ADDRESS of every machine.

So these are written from the attacker's side, like test_domain_admin.py. Each
route test is an account holding one domain asking a question whose honest
answer would include a machine it may not see, and the assertion is that the
answer comes back without it.

There is a test per ROUTE and not only per helper, for the reason the domain
admin suite gives: a filter that is correct but simply not applied to one route
passes every unit test of the filter.
"""

from __future__ import annotations

import json
import unittest
import uuid
from unittest.mock import patch

from fastapi.testclient import TestClient

from tests import _env  # noqa: F401
from tests._helpers import make_request  # noqa: F401

from app import auth, prom, ratelimit, redact
from app.main import app
from app.users import ROLE_DOMAIN_ADMIN


ADMIN_PASSWORD = "Domain-Admin7!"


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


class FakeResponse:
    """What urlopen returns, enough of it for the routes that call it.

    Patching `json.loads` instead was the obvious shortcut and the wrong one:
    it is the same `json` module the server store uses to read servers.json, so
    stubbing it fed the store a canned Prometheus payload and the fixture blew
    up somewhere unrelated. Stub the transport, and let the real parser run.
    """

    def __init__(self, payload):
        self._body = json.dumps(payload).encode("utf-8")

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def series(server_id: str | None, value: str = "1") -> dict:
    """One instant-vector sample, in the shape Prometheus returns."""
    metric = {"__name__": "up", "instance": "10.0.0.1:9100"}
    if server_id is not None:
        metric["server_id"] = server_id
    return {"metric": metric, "value": [1700000000, value]}


def vector(*rows: dict) -> dict:
    return {"status": "success", "data": {"resultType": "vector", "result": list(rows)}}


class ScopeFilterTests(unittest.TestCase):
    """The pure filters, with no database and no HTTP in the way."""

    allowed = frozenset({"keep-me"})

    def test_a_series_for_a_visible_server_is_kept(self):
        out = redact.scope_prom_result(vector(series("keep-me")), self.allowed)
        self.assertEqual(len(out["data"]["result"]), 1)

    def test_a_series_for_another_domains_server_is_dropped(self):
        out = redact.scope_prom_result(vector(series("not-mine")), self.allowed)
        self.assertEqual(out["data"]["result"], [])

    def test_the_kept_series_is_returned_unchanged(self):
        row = series("keep-me", "42")
        out = redact.scope_prom_result(vector(row), self.allowed)
        self.assertEqual(out["data"]["result"][0], row)

    def test_a_series_with_no_server_id_is_dropped(self):
        """The fleet-wide aggregate. `sum(up)` answers a question about every
        machine and carries no label saying which, so it cannot be shown to be
        in scope and must not be answered."""
        out = redact.scope_prom_result(vector(series(None)), self.allowed)
        self.assertEqual(out["data"]["result"], [])

    def test_an_empty_server_id_is_not_a_free_pass(self):
        out = redact.scope_prom_result(vector(series("")), self.allowed)
        self.assertEqual(out["data"]["result"], [])

    def test_a_scalar_result_is_emptied_but_keeps_its_type(self):
        payload = {"status": "success", "data": {"resultType": "scalar", "result": [1700000000, "7"]}}
        out = redact.scope_prom_result(payload, self.allowed)
        self.assertEqual(out["data"]["result"], [])
        self.assertEqual(out["data"]["resultType"], "scalar")

    def test_a_payload_that_is_not_a_query_response_is_untouched(self):
        for odd in (None, [], "no", {"status": "error", "error": "boom"}):
            self.assertEqual(redact.scope_prom_result(odd, self.allowed), odd)

    def test_targets_outside_the_scope_go_and_take_their_address_with_them(self):
        targets = [
            {"labels": {"server_id": "keep-me", "instance": "10.0.0.1:9100"}},
            {"labels": {"server_id": "not-mine", "instance": "10.9.9.9:9100"}},
        ]
        out = redact.scope_targets(targets, self.allowed)
        self.assertEqual(len(out), 1)
        self.assertNotIn("10.9.9.9:9100", repr(out))

    def test_prometheus_alerts_are_filtered(self):
        payload = {
            "status": "success",
            "data": {"alerts": [{"labels": {"server_id": "keep-me"}}, {"labels": {"server_id": "x"}}]},
        }
        out = redact.scope_prom_alerts(payload, self.allowed)
        self.assertEqual(len(out["data"]["alerts"]), 1)

    def test_alertmanager_alerts_are_filtered(self):
        body = [{"labels": {"server_id": "keep-me"}}, {"labels": {"server_id": "x"}}]
        self.assertEqual(len(redact.scope_alertmanager(body, self.allowed)), 1)


class ScopedRouteTests(unittest.TestCase):
    """One account, one domain, three servers - one of them unfiled."""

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

        self.mine = self._domain(f"ps-mine-{self.tag}")
        self.theirs = self._domain(f"ps-theirs-{self.tag}")

        self.id_mine = self._server(f"ps-in-mine-{self.tag}", f"{self.net}.1", self.mine)
        self.id_theirs = self._server(f"ps-in-theirs-{self.tag}", f"{self.net}.2", self.theirs)
        self.id_unfiled = self._server(f"ps-unfiled-{self.tag}", f"{self.net}.3", None)

        created = self.admin.post(
            "/api/users",
            json={
                "username": f"ps-dom-{self.tag}",
                "password": ADMIN_PASSWORD,
                "role": ROLE_DOMAIN_ADMIN,
                "domains": [self.mine],
            },
        )
        self.assertEqual(created.status_code, 201, created.text)
        self.addCleanup(self.admin.delete, f"/api/users/ps-dom-{self.tag}")

        self.dom = client()
        signed_in = self.dom.post(
            "/api/auth/login",
            json={"username": f"ps-dom-{self.tag}", "password": ADMIN_PASSWORD},
        )
        self.assertEqual(signed_in.status_code, 200, signed_in.text)

    # -- fixtures -------------------------------------------------------------

    def _domain(self, name: str) -> str:
        made = self.admin.post("/api/domains", json={"name": name})
        self.assertIn(made.status_code, (200, 201), made.text)
        domain_id = made.json()["id"]
        # addCleanup rather than tearDown: unittest skips tearDown when setUp
        # raises, and a leftover fixture fails every later test on a collision.
        self.addCleanup(self.admin.delete, f"/api/domains/{domain_id}")
        return domain_id

    def _server(self, name: str, address: str, domain: str | None) -> str:
        body = {"name": name, "addresses": [address], "os": "linux"}
        if domain:
            body["domain"] = domain
        made = self.admin.post("/api/servers", json=body)
        self.assertEqual(made.status_code, 201, made.text)
        server_id = made.json()["id"]
        self.addCleanup(self.admin.delete, f"/api/servers/{server_id}")
        return server_id

    def _answer(self):
        """What Prometheus would say if asked about all three."""
        return vector(
            series(self.id_mine), series(self.id_theirs), series(self.id_unfiled), series(None)
        )

    def _ids_in(self, payload) -> set[str]:
        return {
            row["metric"]["server_id"]
            for row in payload["data"]["result"]
            if "server_id" in row.get("metric", {})
        }

    # -- the routes -----------------------------------------------------------

    def test_query_returns_only_the_callers_own_servers(self):
        with patch("app.prom._one", return_value=self._answer()):
            body = self.dom.get("/api/prom/query", params={"query": "up"}).json()
        self.assertEqual(self._ids_in(body), {self.id_mine})

    def test_the_query_reaches_prometheus_confined_to_the_callers_servers(self):
        """The bypass: relabel every machine with one of your own ids. The
        query must arrive at Prometheus already limited to the caller's
        servers, so there is nothing foreign for the relabelling to disguise."""
        forged = f'label_replace(node_uname_info, "server_id", "{self.id_mine}", "", "")'
        with patch("app.prom._one", return_value=vector()) as one:
            self.dom.get("/api/prom/query", params={"query": forged})
            self.dom.post("/api/prom/batch", json={"queries": {"k": forged}})
        for call in one.call_args_list:
            sent = call.args[0]
            self.assertIn(f'node_uname_info{{server_id=~"{self.id_mine}"}}', sent)
            self.assertNotIn(self.id_theirs, sent)

    def test_ports_are_taken_off_instance_for_anyone_but_an_admin(self):
        with patch("app.prom._one", return_value=self._answer()):
            dom = self.dom.get("/api/prom/query", params={"query": "up"}).json()
            admin = self.admin.get("/api/prom/query", params={"query": "up"}).json()
        self.assertEqual({r["metric"]["instance"] for r in dom["data"]["result"]}, {"10.0.0.1"})
        self.assertIn("10.0.0.1:9100", {r["metric"]["instance"] for r in admin["data"]["result"]})

    def test_an_admins_query_runs_as_written(self):
        with patch("app.prom._one", return_value=vector()) as one:
            self.admin.get("/api/prom/query", params={"query": "up"})
        self.assertEqual(one.call_args.args[0], "up")

    def test_query_does_not_answer_for_an_unfiled_server(self):
        """A machine with no domain is admin-only, exactly as it is in the
        inventory - a host discovered but not yet filed is not everyone's."""
        with patch("app.prom._one", return_value=self._answer()):
            body = self.dom.get("/api/prom/query", params={"query": "up"}).json()
        self.assertNotIn(self.id_unfiled, self._ids_in(body))

    def test_query_drops_the_unattributable_series(self):
        with patch("app.prom._one", return_value=self._answer()):
            body = self.dom.get("/api/prom/query", params={"query": "sum(up)"}).json()
        self.assertEqual(len(body["data"]["result"]), 1)

    def test_an_admin_still_sees_the_whole_fleet(self):
        with patch("app.prom._one", return_value=self._answer()):
            body = self.admin.get("/api/prom/query", params={"query": "up"}).json()
        self.assertEqual(len(body["data"]["result"]), 4)

    def test_query_range_is_scoped_too(self):
        with patch("app.prom._proxy", return_value=self._answer()):
            body = self.dom.get(
                "/api/prom/query_range",
                params={"query": "up", "start": 1, "end": 2, "step": "15s"},
            ).json()
        self.assertEqual(self._ids_in(body), {self.id_mine})

    def test_batch_is_scoped_too(self):
        with patch("app.prom._one", return_value=self._answer()):
            body = self.dom.post("/api/prom/batch", json={"queries": {"a": "up"}}).json()
        self.assertEqual(self._ids_in(body["a"]), {self.id_mine})

    def test_targets_does_not_hand_over_another_domains_address(self):
        """The one that mattered most: a target carries `instance` and
        `scrapeUrl`, so an unscoped answer gave every caller the address of
        every machine."""
        answer = {
            "status": "success",
            "data": {
                "activeTargets": [
                    {"labels": {"server_id": self.id_mine, "instance": f"{self.net}.1:9100"},
                     "scrapeUrl": f"http://{self.net}.1:9100/metrics", "health": "up"},
                    {"labels": {"server_id": self.id_theirs, "instance": f"{self.net}.2:9100"},
                     "scrapeUrl": f"http://{self.net}.2:9100/metrics", "health": "up"},
                ]
            },
        }
        with patch("app.prom.urllib.request.urlopen", return_value=FakeResponse(answer)):
            body = self.dom.get("/api/prom/targets").json()
        found = body["data"]["activeTargets"]
        self.assertEqual(len(found), 1)
        self.assertNotIn(f"{self.net}.2", repr(found))

    def test_prom_alerts_are_scoped(self):
        answer = {
            "status": "success",
            "data": {
                "alerts": [
                    {"labels": {"server_id": self.id_mine, "alertname": "DiskFull"}},
                    {"labels": {"server_id": self.id_theirs, "alertname": "DiskFull"}},
                ]
            },
        }
        with patch("app.prom._proxy", return_value=answer):
            body = self.dom.get("/api/prom/alerts").json()
        self.assertEqual(len(body["data"]["alerts"]), 1)

    def test_alertmanager_alerts_are_scoped(self):
        answer = [
            {"labels": {"server_id": self.id_mine}},
            {"labels": {"server_id": self.id_theirs}},
        ]
        with patch("app.prom.urllib.request.urlopen", return_value=FakeResponse(answer)):
            body = self.dom.get("/api/alerts").json()
        self.assertEqual(len(body), 1)


class ProxyGateTests(unittest.TestCase):
    """The raw /prom and /alertmanager paths, which sit BESIDE this API.

    nginx guarded them with a subrequest to /api/auth/verify, which asks
    whether a session exists and not what it may see - so every filter in
    prom.py was walked around by typing the URL. Measured on the live install
    before this: a viewer holding one domain got 2 series from
    /api/prom/query and 9, with every machine's address, from
    /prom/api/v1/query beside it.

    nginx is not running in these tests, so what is asserted here is the
    endpoint nginx asks: 204 lets the proxy through, anything else stops it.
    """

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.tag = uuid.uuid4().hex[:8]
        self.admin = client()
        signed_in = self.admin.post(
            "/api/auth/login", json={"username": "alice", "password": "wonderland"}
        )
        self.assertEqual(signed_in.status_code, 200, signed_in.text)

    def _viewer(self) -> TestClient:
        name = f"gate-{self.tag}"
        made = self.admin.post(
            "/api/users",
            json={"username": name, "password": ADMIN_PASSWORD, "role": "viewer", "all_domains": True},
        )
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/users/{name}")
        who = client()
        signed_in = who.post(
            "/api/auth/login", json={"username": name, "password": ADMIN_PASSWORD}
        )
        self.assertEqual(signed_in.status_code, 200, signed_in.text)
        return who

    def test_an_admin_may_reach_the_raw_proxies(self):
        self.assertEqual(self.admin.get("/api/auth/verify-admin").status_code, 204)

    def test_a_viewer_may_not(self):
        self.assertEqual(self._viewer().get("/api/auth/verify-admin").status_code, 403)

    def test_nobody_may(self):
        self.assertEqual(client().get("/api/auth/verify-admin").status_code, 401)

    def test_a_viewer_still_passes_the_plain_session_check(self):
        """The two gates are different questions, and the difference is the
        point: /api/* still only needs a session, because the routes behind it
        filter per caller."""
        self.assertEqual(self._viewer().get("/api/auth/verify").status_code, 204)


class QueryBoundsTests(unittest.TestCase):
    """What one query may cost."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.admin = client()
        self.admin.post("/api/auth/login", json={"username": "alice", "password": "wonderland"})

    def _range(self, start, end, step):
        return self.admin.get(
            "/api/prom/query_range",
            params={"query": "up", "start": start, "end": end, "step": step},
        )

    def test_a_step_may_be_written_the_way_prometheus_writes_it(self):
        for text, seconds in [("15s", 15), ("1m", 60), ("2h", 7200), ("1d", 86400),
                              ("30", 30), ("1h30m", 5400), ("500ms", 0.5)]:
            with self.subTest(step=text):
                self.assertEqual(prom.step_seconds(text), seconds)

    def test_a_step_it_cannot_read_is_refused_rather_than_guessed(self):
        for bad in ("", "soon", "15x", "-1m", "0"):
            with self.subTest(step=bad):
                with self.assertRaises(ValueError):
                    prom.step_seconds(bad)

    def test_a_range_longer_than_the_cap_is_refused(self):
        answer = self._range(0, prom.MAX_RANGE_SECONDS + 1, "1h")
        self.assertEqual(answer.status_code, 400)
        self.assertIn("days", answer.json()["detail"])

    def test_too_many_points_is_refused_before_prometheus_is_asked(self):
        """A year at a one-second step. The refusal names the parameter to
        change rather than timing out."""
        answer = self._range(0, 3600 * 24 * 30, "1s")
        self.assertEqual(answer.status_code, 400)
        self.assertIn("points", answer.json()["detail"])

    def test_an_end_before_its_start_is_refused(self):
        self.assertEqual(self._range(500, 100, "15s").status_code, 400)

    def test_a_reasonable_range_is_not_refused(self):
        """Six hours at a fifteen-second step - what a chart actually asks for.
        Prometheus is unreachable in tests, so a 502 here is the request having
        passed every guard and gone looking for it."""
        answer = self._range(0, 6 * 3600, "15s")
        self.assertIn(answer.status_code, (200, 502), answer.text)

    def test_an_answer_with_too_many_series_is_refused(self):
        big = {
            "status": "success",
            "data": {
                "resultType": "vector",
                "result": [series(f"s{i}") for i in range(int(prom.MAX_SERIES) + 1)],
            },
        }
        with patch("app.prom._one", return_value=big):
            answer = self.admin.get("/api/prom/query", params={"query": "up"})
        self.assertEqual(answer.status_code, 400)
        self.assertIn("narrow it", answer.json()["detail"])


if __name__ == "__main__":
    unittest.main()
