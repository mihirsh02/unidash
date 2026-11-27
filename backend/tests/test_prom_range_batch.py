"""Range queries in /api/prom/batch, from the attacker's side.

The server page's charts used to ask /api/prom/query_range one chart at a
time; they now ask for all of them in one batch. A batch is a second door into
the same data, and test_prom_scope.py explains why each door gets its own
test: a filter that is correct but not applied to one route passes every unit
test of the filter.

So this is the range half of test_prom_scope.ScopedRouteTests, walked through
the batch: one account holding one domain, asking questions whose honest
answer would include a machine it may not see.
"""

from __future__ import annotations

import unittest
import uuid
from unittest.mock import patch

from fastapi.testclient import TestClient

from tests import _env  # noqa: F401

from app import auth, ratelimit
from app.main import app
from app.users import ROLE_DOMAIN_ADMIN

PASSWORD = "Range-Batch7!"

WINDOW = {"start": 1_700_000_000, "end": 1_700_003_600, "step": "60"}


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


def series(server_id: str | None) -> dict:
    """One range series, in the shape Prometheus returns."""
    metric = {"__name__": "up", "instance": "10.0.0.1:9100"}
    if server_id is not None:
        metric["server_id"] = server_id
    return {"metric": metric, "values": [[1_700_000_000, "1"], [1_700_000_060, "1"]]}


def matrix(*rows: dict) -> dict:
    return {"status": "success", "data": {"resultType": "matrix", "result": list(rows)}}


class RangeBatchScopeTests(unittest.TestCase):
    """One account, one domain, three servers - one of them unfiled."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.tag = uuid.uuid4().hex[:8]
        self.net = "10.{}.{}".format(int(self.tag[0:2], 16), int(self.tag[2:4], 16))

        self.admin = client()
        signed_in = self.admin.post("/api/auth/login", json={"username": "alice", "password": "wonderland"})
        self.assertEqual(signed_in.status_code, 200, signed_in.text)

        mine = self._domain(f"rb-mine-{self.tag}")
        theirs = self._domain(f"rb-theirs-{self.tag}")
        self.id_mine = self._server(f"rb-in-mine-{self.tag}", f"{self.net}.1", mine)
        self.id_theirs = self._server(f"rb-in-theirs-{self.tag}", f"{self.net}.2", theirs)
        self.id_unfiled = self._server(f"rb-unfiled-{self.tag}", f"{self.net}.3", None)

        created = self.admin.post(
            "/api/users",
            json={"username": f"rb-dom-{self.tag}", "password": PASSWORD,
                  "role": ROLE_DOMAIN_ADMIN, "domains": [mine]},
        )
        self.assertEqual(created.status_code, 201, created.text)
        self.addCleanup(self.admin.delete, f"/api/users/rb-dom-{self.tag}")

        self.dom = client()
        signed_in = self.dom.post("/api/auth/login", json={"username": f"rb-dom-{self.tag}", "password": PASSWORD})
        self.assertEqual(signed_in.status_code, 200, signed_in.text)

    # -- fixtures -------------------------------------------------------------

    def _domain(self, name: str) -> str:
        made = self.admin.post("/api/domains", json={"name": name})
        self.assertIn(made.status_code, (200, 201), made.text)
        domain_id = made.json()["id"]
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

    def _everything(self) -> dict:
        """What Prometheus would say if asked about all three, and the fleet."""
        return matrix(series(self.id_mine), series(self.id_theirs), series(self.id_unfiled), series(None))

    def _ranges(self, who: TestClient, query: str = "up") -> dict:
        answer = who.post("/api/prom/batch", json={"ranges": {"cpu": {"query": query, **WINDOW}}})
        self.assertEqual(answer.status_code, 200, answer.text)
        return answer.json()["cpu"]

    @staticmethod
    def _ids_in(payload: dict) -> set[str]:
        return {row["metric"]["server_id"] for row in payload["data"]["result"] if "server_id" in row["metric"]}

    # -- the answer on the way back -------------------------------------------

    def test_a_scoped_account_gets_only_its_own_series(self):
        with patch("app.prom._range_one", return_value=self._everything()):
            body = self._ranges(self.dom)
        self.assertEqual(self._ids_in(body), {self.id_mine})
        # Neither the unfiled machine nor the fleet-wide series with no
        # server_id at all: neither can be shown to be in scope.
        self.assertEqual(len(body["data"]["result"]), 1)

    def test_ports_come_off_instance_as_they_do_on_the_single_route(self):
        with patch("app.prom._range_one", return_value=self._everything()):
            body = self._ranges(self.dom)
        self.assertEqual({r["metric"]["instance"] for r in body["data"]["result"]}, {"10.0.0.1"})

    def test_an_admin_still_sees_the_whole_fleet(self):
        with patch("app.prom._range_one", return_value=self._everything()):
            body = self._ranges(self.admin)
        self.assertEqual(len(body["data"]["result"]), 4)

    def test_a_signed_out_reader_gets_the_numbers_without_the_addresses(self):
        with patch("app.prom._range_one", return_value=self._everything()), \
             patch("app.prom.confine", side_effect=lambda expr, _p, _ids: expr):
            body = self._ranges(client())
        self.assertTrue(body["data"]["result"], "the readings themselves should still be there")
        self.assertNotIn("10.0.0.1", repr(body))

    # -- the query on the way in ----------------------------------------------

    def test_a_forged_range_query_reaches_prometheus_confined(self):
        """The bypass the batch must not reopen: relabel every machine with
        one of your own ids. The query has to arrive at Prometheus already
        limited to the caller's servers, so there is nothing foreign for the
        relabelling to disguise."""
        forged = f'label_replace(node_uname_info, "server_id", "{self.id_mine}", "", "")'
        with patch("app.prom._range_one", return_value=matrix()) as fetch:
            self._ranges(self.dom, forged)
        sent = fetch.call_args.args[0]
        self.assertIn(f'node_uname_info{{server_id=~"{self.id_mine}"}}', sent)
        self.assertNotIn(self.id_theirs, sent)

    def test_the_window_reaches_prometheus_as_asked(self):
        with patch("app.prom._range_one", return_value=matrix()) as fetch:
            self._ranges(self.dom)
        _expr, start, end, step, _deadline = fetch.call_args.args
        self.assertEqual((start, end, step), (WINDOW["start"], WINDOW["end"], WINDOW["step"]))

    def test_a_range_beyond_the_bounds_is_refused_before_prometheus_is_asked(self):
        huge = {"query": "up", "start": 0, "end": 3600 * 24 * 365, "step": "1h"}
        with patch("app.prom._range_one", return_value=matrix()) as fetch:
            answer = self.dom.post("/api/prom/batch", json={"ranges": {"year": huge}}).json()
        self.assertEqual(answer["year"]["status"], "error")
        fetch.assert_not_called()

    def test_instant_and_range_members_are_both_scoped_in_one_batch(self):
        instant = {"status": "success", "data": {"resultType": "vector", "result": [
            {"metric": {"server_id": sid}, "value": [1, "1"]} for sid in (self.id_mine, self.id_theirs)
        ]}}
        with patch("app.prom._range_one", return_value=self._everything()), \
             patch("app.prom._one", return_value=instant):
            body = self.dom.post(
                "/api/prom/batch",
                json={"queries": {"now": "up"}, "ranges": {"history": {"query": "up", **WINDOW}}},
            ).json()
        self.assertEqual(self._ids_in(body["now"]), {self.id_mine})
        self.assertEqual(self._ids_in(body["history"]), {self.id_mine})


if __name__ == "__main__":
    unittest.main()
