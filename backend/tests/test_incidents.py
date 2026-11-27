"""Silencing and acknowledging alerts from the dashboard (app/incidents.py, app/acks.py).

Written from both sides, like test_domain_admin.py: what each role may do, and
what an account holding one domain may NOT do to another domain's machine by
naming it - by server_id, by a regex, by an unfiled server, or by reading a
silence back through the list.

Alertmanager is never contacted. The functions of app.alertmanager are
replaced with a small fake that holds alerts and silences in memory, which is
the boundary the routes cross; the client itself is tested on its own below
with urlopen replaced.
"""

from __future__ import annotations

import io
import json
import threading
import unittest
import urllib.error
import uuid
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from unittest import mock

from fastapi.testclient import TestClient

from tests import _env  # noqa: F401

from app import acks, alertmanager, auth, incidents, notify, ratelimit
from app.db import db
from app.main import app
from app.users import ROLE_DOMAIN_ADMIN

PASSWORD = "Incident-Admin7!"


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


def _later(minutes: int = 10) -> str:
    return alertmanager.stamp(datetime.now(timezone.utc) + timedelta(minutes=minutes))


class FakeAlertmanager:
    """Alerts and silences in memory, behind app.alertmanager's functions."""

    def __init__(self):
        self.alerts: list[dict] = []
        self.silences: dict[str, dict] = {}
        self.down = False

    def alert(self, fingerprint, alertname, server_id=None, server_name=None, silenced_by=()):
        labels = {"alertname": alertname, "severity": "warning", "instance": "10.0.0.1:9100"}
        if server_id:
            labels["server_id"] = server_id
        if server_name:
            labels["server_name"] = server_name
        self.alerts.append({
            "fingerprint": fingerprint, "labels": labels, "annotations": {},
            "startsAt": alertmanager.stamp(datetime.now(timezone.utc) - timedelta(minutes=5)),
            "endsAt": _later(),
            "status": {"state": "suppressed" if silenced_by else "active",
                       "silencedBy": list(silenced_by), "inhibitedBy": []},
        })

    def _check(self):
        if self.down:
            raise alertmanager.Unavailable("cannot reach Alertmanager: refused")

    def patches(self):
        def create(matchers, *, ends_at, created_by, comment, starts_at=None):
            self._check()
            sid = str(uuid.uuid4())
            self.silences[sid] = {
                "id": sid, "createdBy": created_by, "comment": comment,
                "matchers": [{**m, "isEqual": True, "isRegex": bool(m.get("isRegex"))} for m in matchers],
                "startsAt": alertmanager.stamp(datetime.now(timezone.utc)),
                "endsAt": alertmanager.stamp(ends_at), "status": {"state": "active"},
            }
            return sid

        def get(sid):
            self._check()
            if sid not in self.silences:
                raise alertmanager.NotFound(sid)
            return self.silences[sid]

        def expire(sid):
            self._check()
            if sid not in self.silences:
                raise alertmanager.NotFound(sid)
            self.silences[sid]["status"] = {"state": "expired"}

        def silences():
            self._check()
            return list(self.silences.values())

        def firing(now=None):
            self._check()
            return list(self.alerts)

        return [
            mock.patch.object(alertmanager, "create_silence", side_effect=create),
            mock.patch.object(alertmanager, "get_silence", side_effect=get),
            mock.patch.object(alertmanager, "expire_silence", side_effect=expire),
            mock.patch.object(alertmanager, "silences", side_effect=silences),
            mock.patch.object(alertmanager, "firing", side_effect=firing),
            mock.patch.object(alertmanager, "alerts", side_effect=firing),
        ]


def audit_rows(action: str) -> list[tuple]:
    return db.query("SELECT actor, subject, detail FROM audit_log WHERE action = %s ORDER BY id", (action,))


class Fleet(unittest.TestCase):
    """An admin, a domain moderator holding one domain, a viewer of that domain,
    and three servers: one in each of two domains and one unfiled."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        db.execute("TRUNCATE alert_acks, maintenance_windows")
        acks.ack_store._cache.clear()
        incidents._forget_silences()
        self.am = FakeAlertmanager()
        stack = ExitStack()
        for patch in self.am.patches():
            stack.enter_context(patch)
        self.addCleanup(stack.close)
        # No Cliq in the suite unless a test asks for it.
        stack.enter_context(mock.patch.object(notify, "CLIQ_URL", ""))

        self.tag = uuid.uuid4().hex[:8]
        net = "10.{}.{}".format(int(self.tag[0:2], 16), int(self.tag[2:4], 16))
        self.admin = self._sign_in("alice", "wonderland")
        self.mine = self._domain(f"inc-mine-{self.tag}")
        self.theirs = self._domain(f"inc-theirs-{self.tag}")
        self.id_mine = self._server(f"inc-a-{self.tag}", f"{net}.1", self.mine)
        self.id_theirs = self._server(f"inc-b-{self.tag}", f"{net}.2", self.theirs)
        self.id_unfiled = self._server(f"inc-c-{self.tag}", f"{net}.3", None)
        self.dom = self._account(f"inc-dom-{self.tag}", ROLE_DOMAIN_ADMIN)
        self.viewer = self._account(f"inc-view-{self.tag}", "viewer")

    def _sign_in(self, username, password) -> TestClient:
        c = client()
        answer = c.post("/api/auth/login", json={"username": username, "password": password})
        self.assertEqual(answer.status_code, 200, answer.text)
        return c

    def _account(self, username, role) -> TestClient:
        made = self.admin.post("/api/users", json={
            "username": username, "password": PASSWORD, "role": role, "domains": [self.mine],
        })
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/users/{username}")
        return self._sign_in(username, PASSWORD)

    def _domain(self, name) -> str:
        made = self.admin.post("/api/domains", json={"name": name})
        self.assertIn(made.status_code, (200, 201), made.text)
        self.addCleanup(self.admin.delete, f"/api/domains/{made.json()['id']}")
        return made.json()["id"]

    def _server(self, name, address, domain) -> str:
        body = {"name": name, "addresses": [address], "os": "linux", **({"domain": domain} if domain else {})}
        made = self.admin.post("/api/servers", json=body)
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/servers/{made.json()['id']}")
        return made.json()["id"]

    @staticmethod
    def silence(server_id=None, *, alertname="HighMemory", minutes=60, comment="patching", regex=False):
        matchers = [{"name": "alertname", "value": alertname}]
        if server_id:
            matchers.append({"name": "server_id", "value": server_id, "isRegex": regex})
        return {"matchers": matchers, "duration_minutes": minutes, "comment": comment}


class SilenceTests(Fleet):
    def test_an_admin_silences_an_alert_everywhere(self):
        made = self.admin.post("/api/alerts/silence", json=self.silence(None))
        self.assertEqual(made.status_code, 201, made.text)
        held = self.am.silences[made.json()["id"]]
        self.assertEqual(held["createdBy"], "alice")
        self.assertEqual(held["comment"], "patching")
        self.assertEqual([m["name"] for m in held["matchers"]], ["alertname"])

    def test_the_duration_sets_the_end(self):
        made = self.admin.post("/api/alerts/silence", json=self.silence(self.id_mine, minutes=240)).json()
        ends = alertmanager.parse_time(made["endsAt"])
        self.assertAlmostEqual((ends - datetime.now(timezone.utc)).total_seconds(), 240 * 60, delta=30)

    def test_a_domain_admin_silences_its_own_server(self):
        made = self.dom.post("/api/alerts/silence", json=self.silence(self.id_mine))
        self.assertEqual(made.status_code, 201, made.text)
        self.assertEqual(self.am.silences[made.json()["id"]]["createdBy"], f"inc-dom-{self.tag}")

    def test_a_domain_admin_cannot_silence_another_domains_server(self):
        answer = self.dom.post("/api/alerts/silence", json=self.silence(self.id_theirs))
        # 404, not 403: the id outside its domains confirms nothing.
        self.assertEqual(answer.status_code, 404, answer.text)
        self.assertEqual(self.am.silences, {})

    def test_a_domain_admin_cannot_silence_an_unfiled_server(self):
        self.assertEqual(self.dom.post("/api/alerts/silence", json=self.silence(self.id_unfiled)).status_code, 404)

    def test_a_domain_admin_must_name_a_server(self):
        answer = self.dom.post("/api/alerts/silence", json=self.silence(None))
        self.assertEqual(answer.status_code, 403)
        self.assertIn("one server", answer.json()["detail"])

    def test_a_domain_admin_may_not_use_a_regex(self):
        """server_id=~".*" names a server by the rules of a naive check and
        silences every machine in the fleet."""
        answer = self.dom.post("/api/alerts/silence", json=self.silence(".*", regex=True))
        self.assertEqual(answer.status_code, 403)
        body = self.silence(self.id_mine)
        body["matchers"].append({"name": "instance", "value": ".*", "isRegex": True})
        self.assertEqual(self.dom.post("/api/alerts/silence", json=body).status_code, 403)

    def test_two_server_matchers_are_refused(self):
        body = self.silence(self.id_mine)
        body["matchers"].append({"name": "server_id", "value": self.id_theirs})
        self.assertEqual(self.dom.post("/api/alerts/silence", json=body).status_code, 403)

    def test_a_viewer_cannot_silence(self):
        self.assertEqual(self.viewer.post("/api/alerts/silence", json=self.silence(self.id_mine)).status_code, 403)

    def test_signed_out_cannot_silence(self):
        self.assertEqual(client().post("/api/alerts/silence", json=self.silence(self.id_mine)).status_code, 401)

    def test_the_bounds_are_enforced(self):
        for minutes in (14, 30 * 24 * 60 + 1):
            self.assertEqual(
                self.admin.post("/api/alerts/silence", json=self.silence(self.id_mine, minutes=minutes)).status_code, 422
            )

    def test_a_comment_is_required_and_cleaned(self):
        for comment in ("", "   ", "a\x00b", "x" * 301):
            self.assertEqual(
                self.admin.post("/api/alerts/silence", json=self.silence(self.id_mine, comment=comment)).status_code,
                422, comment,
            )

    def test_a_silence_is_audited(self):
        made = self.admin.post("/api/alerts/silence", json=self.silence(self.id_mine)).json()
        rows = [r for r in audit_rows("alert.silenced") if r[1] == made["id"]]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][0], "alice")
        self.assertEqual(rows[0][2]["comment"], "patching")

    def test_alertmanager_down_is_a_503(self):
        self.am.down = True
        answer = self.admin.post("/api/alerts/silence", json=self.silence(self.id_mine))
        self.assertEqual(answer.status_code, 503)
        self.assertIn("Alertmanager", answer.json()["detail"])


class UnsilenceTests(Fleet):
    def _made_by_admin(self, server_id):
        return self.admin.post("/api/alerts/silence", json=self.silence(server_id)).json()["id"]

    def test_a_domain_admin_lifts_a_silence_on_its_server(self):
        sid = self._made_by_admin(self.id_mine)
        self.assertEqual(self.dom.delete(f"/api/alerts/silence/{sid}").status_code, 204)
        self.assertEqual(self.am.silences[sid]["status"]["state"], "expired")
        self.assertEqual(audit_rows("alert.unsilenced")[-1][:2], (f"inc-dom-{self.tag}", sid))

    def test_the_silence_is_read_back_not_trusted(self):
        """The id is all the request carries; what it covers is read from
        Alertmanager, so another domain's silence cannot be lifted."""
        sid = self._made_by_admin(self.id_theirs)
        self.assertEqual(self.dom.delete(f"/api/alerts/silence/{sid}").status_code, 404)
        self.assertEqual(self.am.silences[sid]["status"]["state"], "active")

    def test_a_fleet_wide_silence_is_an_admins_to_lift(self):
        sid = self.admin.post("/api/alerts/silence", json=self.silence(None)).json()["id"]
        self.assertEqual(self.dom.delete(f"/api/alerts/silence/{sid}").status_code, 403)
        self.assertEqual(self.admin.delete(f"/api/alerts/silence/{sid}").status_code, 204)

    def test_an_unknown_silence_is_a_404(self):
        self.assertEqual(self.admin.delete(f"/api/alerts/silence/{uuid.uuid4()}").status_code, 404)

    def test_a_maintenance_silence_is_refused(self):
        sid = alertmanager.create_silence(
            [{"name": "server_id", "value": self.id_mine}], ends_at=datetime.now(timezone.utc) + timedelta(hours=1),
            created_by="alice", comment="Maintenance: patching (UniDash window 0123456789ab)",
        )
        answer = self.admin.delete(f"/api/alerts/silence/{sid}")
        self.assertEqual(answer.status_code, 409)
        self.assertIn("maintenance window", answer.json()["detail"])

    def test_a_viewer_cannot_lift_one(self):
        sid = self._made_by_admin(self.id_mine)
        self.assertEqual(self.viewer.delete(f"/api/alerts/silence/{sid}").status_code, 403)


class SilenceListTests(Fleet):
    def test_each_caller_sees_the_silences_on_its_servers(self):
        mine = self.admin.post("/api/alerts/silence", json=self.silence(self.id_mine)).json()["id"]
        theirs = self.admin.post("/api/alerts/silence", json=self.silence(self.id_theirs)).json()["id"]
        everywhere = self.admin.post("/api/alerts/silence", json=self.silence(None)).json()["id"]
        self.assertEqual({s["id"] for s in self.admin.get("/api/alerts/silences").json()}, {mine, theirs, everywhere})
        self.assertEqual({s["id"] for s in self.dom.get("/api/alerts/silences").json()}, {mine})
        self.assertEqual({s["id"] for s in self.viewer.get("/api/alerts/silences").json()}, {mine})

    def test_expired_ones_are_not_listed(self):
        sid = self.admin.post("/api/alerts/silence", json=self.silence(self.id_mine)).json()["id"]
        self.admin.delete(f"/api/alerts/silence/{sid}")
        self.assertEqual(self.admin.get("/api/alerts/silences").json(), [])

    def test_signed_out_is_refused(self):
        self.assertEqual(client().get("/api/alerts/silences").status_code, 401)


class AckTests(Fleet):
    def setUp(self):
        super().setUp()
        self.am.alert("aaaa000000000001", "HighMemory", self.id_mine, "vx-db")
        self.am.alert("aaaa000000000002", "DiskFull", self.id_mine, "vx-db")
        self.am.alert("aaaa000000000003", "DiskFull", self.id_mine, "vx-db")
        self.am.alert("bbbb000000000001", "HighMemory", self.id_theirs, "other")
        self.am.alert("cccc000000000001", "PrometheusDown")

    def test_acknowledge_by_fingerprint(self):
        made = self.dom.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001", "note": "looking at it"})
        self.assertEqual(made.status_code, 201, made.text)
        ack = acks.ack_store.get("aaaa000000000001")
        self.assertEqual((ack["by"], ack["note"], ack["alertname"], ack["server_id"]),
                         (f"inc-dom-{self.tag}", "looking at it", "HighMemory", self.id_mine))

    def test_acknowledge_by_labels_takes_every_matching_alert(self):
        made = self.admin.post("/api/alerts/ack", json={"alertname": "DiskFull", "server_id": self.id_mine})
        self.assertEqual(made.status_code, 201, made.text)
        self.assertEqual({a["fingerprint"] for a in made.json()["acknowledged"]},
                         {"aaaa000000000002", "aaaa000000000003"})

    def test_a_second_ack_replaces_the_first(self):
        self.admin.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001", "note": "first"})
        self.dom.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001"})
        ack = acks.ack_store.get("aaaa000000000001")
        self.assertEqual((ack["by"], ack["note"]), (f"inc-dom-{self.tag}", None))
        self.assertEqual(len(acks.ack_store.list()), 1)

    def test_an_alert_that_is_not_firing_cannot_be_acknowledged(self):
        answer = self.admin.post("/api/alerts/ack", json={"fingerprint": "ffff000000000000"})
        self.assertEqual(answer.status_code, 404)

    def test_another_domains_alert_answers_as_not_firing(self):
        answer = self.dom.post("/api/alerts/ack", json={"fingerprint": "bbbb000000000001"})
        self.assertEqual(answer.status_code, 404)
        self.assertEqual(answer.json()["detail"], incidents.NOT_FIRING)
        self.assertIsNone(acks.ack_store.get("bbbb000000000001"))

    def test_a_stack_alert_is_an_admins_to_acknowledge(self):
        self.assertEqual(self.dom.post("/api/alerts/ack", json={"fingerprint": "cccc000000000001"}).status_code, 403)
        self.assertEqual(self.admin.post("/api/alerts/ack", json={"fingerprint": "cccc000000000001"}).status_code, 201)

    def test_a_viewer_cannot_acknowledge(self):
        self.assertEqual(self.viewer.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001"}).status_code, 403)

    def test_the_request_must_name_an_alert(self):
        for body in ({}, {"alertname": "HighMemory"}, {"fingerprint": "not hex!"}, {"fingerprint": "aa", "note": "x" * 301}):
            self.assertEqual(self.admin.post("/api/alerts/ack", json=body).status_code, 422, body)

    def test_an_ack_is_audited(self):
        self.dom.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001", "note": "on it"})
        actor, subject, detail = audit_rows("alert.acknowledged")[-1]
        self.assertEqual((actor, subject, detail["note"]), (f"inc-dom-{self.tag}", "aaaa000000000001", "on it"))

    def test_removing_an_ack(self):
        self.dom.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001"})
        self.assertEqual(self.dom.delete("/api/alerts/ack/aaaa000000000001").status_code, 204)
        self.assertIsNone(acks.ack_store.get("aaaa000000000001"))
        self.assertEqual(self.dom.delete("/api/alerts/ack/aaaa000000000001").status_code, 404)
        self.assertEqual(audit_rows("alert.unacknowledged")[-1][1], "aaaa000000000001")

    def test_another_domains_ack_cannot_be_removed(self):
        self.admin.post("/api/alerts/ack", json={"fingerprint": "bbbb000000000001"})
        self.assertEqual(self.dom.delete("/api/alerts/ack/bbbb000000000001").status_code, 404)
        self.assertIsNotNone(acks.ack_store.get("bbbb000000000001"))

    def test_the_ack_is_posted_to_cliq_off_the_request(self):
        posted = []
        done = threading.Event()

        def post(url, payload):
            posted.append((url, payload))
            done.set()
            return 200

        with mock.patch.object(notify, "CLIQ_URL", "https://cliq.example/hook"), \
             mock.patch.object(notify, "DRY_RUN", False), \
             mock.patch.object(notify, "_post", side_effect=post):
            self.dom.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001", "note": "looking at it"})
            self.assertTrue(done.wait(5))
        url, payload = posted[0]
        self.assertEqual(payload["text"], f"inc-dom-{self.tag} acknowledged HighMemory on vx-db: looking at it")
        self.assertEqual(payload["bot"]["name"], "UniDash")

    def test_a_failed_cliq_note_is_counted_and_does_not_fail_the_ack(self):
        done = threading.Event()

        def post(url, payload):
            done.set()
            raise urllib.error.URLError("refused")

        counter = mock.MagicMock()
        with mock.patch.object(notify, "CLIQ_URL", "https://cliq.example/hook"), \
             mock.patch.object(notify, "DRY_RUN", False), \
             mock.patch.object(notify, "_post", side_effect=post), \
             mock.patch.object(notify.obs, "NOTIFY_FAILURES", counter):
            answer = self.admin.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001"})
            self.assertTrue(done.wait(5))
            for thread in threading.enumerate():
                if thread.name == "unidash-cliq-note":
                    thread.join(5)
        self.assertEqual(answer.status_code, 201)
        counter.labels.assert_called_with(reason="unreachable")


class AnnotateTests(Fleet):
    """GET /api/alerts says who acknowledged and who silenced each alert."""

    def _alerts_as(self, c):
        with mock.patch("app.prom._get_json", return_value=list(self.am.alerts)):
            answer = c.get("/api/alerts")
        self.assertEqual(answer.status_code, 200, answer.text)
        return {a["fingerprint"]: a for a in answer.json()}

    def test_acknowledged_and_silenced_are_attached(self):
        sid = self.admin.post("/api/alerts/silence", json=self.silence(self.id_mine, comment="deploy")).json()["id"]
        self.am.alert("aaaa000000000001", "HighMemory", self.id_mine, "vx-db")
        self.am.alert("aaaa000000000009", "DiskFull", self.id_mine, "vx-db", silenced_by=[sid])
        self.admin.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001", "note": "mine"})
        got = self._alerts_as(self.dom)
        self.assertEqual(got["aaaa000000000001"]["acknowledged"]["by"], "alice")
        self.assertEqual(got["aaaa000000000001"]["acknowledged"]["note"], "mine")
        self.assertNotIn("silence", got["aaaa000000000001"])
        silence = got["aaaa000000000009"]["silence"]
        self.assertEqual((silence["id"], silence["createdBy"], silence["comment"]), (sid, "alice", "deploy"))
        self.assertFalse(silence["maintenance"])

    def test_signed_out_is_told_when_and_not_who(self):
        sid = self.admin.post("/api/alerts/silence", json=self.silence(self.id_mine)).json()["id"]
        self.am.alert("aaaa000000000001", "HighMemory", self.id_mine, "vx-db", silenced_by=[sid])
        self.admin.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001", "note": "secret plan"})
        got = self._alerts_as(client())["aaaa000000000001"]
        self.assertEqual(set(got["acknowledged"]), {"at"})
        self.assertEqual(set(got["silence"]) - {"id", "endsAt", "maintenance"}, set())
        self.assertNotIn("secret plan", json.dumps(got))

    def test_a_maintenance_comment_loses_its_marker(self):
        sid = alertmanager.create_silence(
            [{"name": "server_id", "value": self.id_mine}], ends_at=datetime.now(timezone.utc) + timedelta(hours=1),
            created_by="alice", comment="Maintenance: kernel (UniDash window 0123456789ab)",
        )
        self.am.alert("aaaa000000000001", "HighMemory", self.id_mine, "vx-db", silenced_by=[sid])
        silence = self._alerts_as(self.admin)["aaaa000000000001"]["silence"]
        self.assertEqual(silence["comment"], "Maintenance: kernel")
        self.assertTrue(silence["maintenance"])

    def test_alertmanager_not_listing_silences_leaves_the_alerts_alone(self):
        self.am.alert("aaaa000000000001", "HighMemory", self.id_mine, "vx-db", silenced_by=["gone"])
        with mock.patch.object(alertmanager, "silences", side_effect=alertmanager.Unavailable("down")):
            got = self._alerts_as(self.admin)
        self.assertNotIn("silence", got["aaaa000000000001"])

    def test_another_domains_alert_is_still_not_shown(self):
        self.am.alert("bbbb000000000001", "HighMemory", self.id_theirs, "other")
        self.admin.post("/api/alerts/ack", json={"fingerprint": "bbbb000000000001"})
        self.assertNotIn("bbbb000000000001", self._alerts_as(self.dom))


class PruneTests(Fleet):
    def test_acks_of_alerts_no_longer_firing_are_dropped(self):
        self.am.alert("aaaa000000000001", "HighMemory", self.id_mine)
        self.am.alert("aaaa000000000002", "DiskFull", self.id_mine)
        self.admin.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001"})
        self.admin.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000002"})
        self.am.alerts = [a for a in self.am.alerts if a["fingerprint"] != "aaaa000000000001"]
        self.assertEqual(acks.prune_once(), 1)
        self.assertEqual([a["fingerprint"] for a in acks.ack_store.list()], ["aaaa000000000002"])
        self.assertEqual(audit_rows("alert.ack_expired")[-1][1], "aaaa000000000001")

    def test_nothing_is_dropped_while_alertmanager_is_down(self):
        self.am.alert("aaaa000000000001", "HighMemory", self.id_mine)
        self.admin.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001"})
        self.am.down = True
        self.assertEqual(acks.prune_once(), 0)
        self.assertIsNotNone(acks.ack_store.get("aaaa000000000001"))

    def test_the_mirror_answers_while_the_database_is_down(self):
        self.am.alert("aaaa000000000001", "HighMemory", self.id_mine)
        self.admin.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001", "note": "mirrored"})
        with mock.patch.object(acks.db, "query", side_effect=RuntimeError("down")):
            acks.ack_store._cache.clear()
            self.assertEqual(acks.ack_store.get("aaaa000000000001")["note"], "mirrored")
        acks.ack_store._cache.clear()


class CardTests(unittest.TestCase):
    """The relay's card says who has an alert when somebody does."""

    def setUp(self):
        db.execute("TRUNCATE alert_acks")
        acks.ack_store._cache.clear()
        acks.ack_store.put(fingerprint="f00d000000000001", alertname="HighMemory", server_id="x",
                           actor="mihir", note=None)
        self.at = datetime.fromisoformat(acks.ack_store.get("f00d000000000001")["at"])

    def tearDown(self):
        db.execute("TRUNCATE alert_acks")
        acks.ack_store._cache.clear()

    def _group(self, *fingerprints, status="firing", value=None):
        alerts = [
            notify.Alert(status=status, fingerprint=f, labels={"alertname": "HighMemory", "server_name": f"h{i}"},
                         annotations={"summary": "memory at 97%", **({"value": value} if value else {})},
                         startsAt="2026-09-26T10:00:00Z")
            for i, f in enumerate(fingerprints)
        ]
        return notify.AlertGroup(status=status, groupLabels={"alertname": "HighMemory"},
                                 commonLabels={"alertname": "HighMemory", "severity": "warning"}, alerts=alerts)

    def test_one_acknowledged_alert_says_by_whom_and_when(self):
        with mock.patch.dict("os.environ", {"TZ": "Asia/Kolkata"}):
            card = notify.build_card(self._group("f00d000000000001"))
        from zoneinfo import ZoneInfo

        when = self.at.astimezone(ZoneInfo("Asia/Kolkata")).strftime("%H:%M")
        self.assertIn(f"_Acknowledged by mihir, {when}_", card["text"])

    def test_an_unacknowledged_alert_says_nothing(self):
        card = notify.build_card(self._group("f00d0000000000ff"))
        self.assertNotIn("Acknowledged", card["text"])

    def test_a_resolved_alert_says_nothing(self):
        card = notify.build_card(self._group("f00d000000000001", status="resolved"))
        self.assertNotIn("cknowledged", json.dumps(card))

    def test_a_group_marks_the_acknowledged_line(self):
        card = notify.build_card(self._group("f00d000000000001", "f00d0000000000ff", value="97%"))
        fields = card["slides"][0]["data"]
        self.assertIn("ack mihir", list(fields[0].values())[0])
        self.assertNotIn("ack", list(fields[1].values())[0])
        bullets = notify.build_card(self._group("f00d000000000001", "f00d0000000000ff"))["slides"][0]["data"]
        self.assertIn("acknowledged by mihir", bullets[0])
        self.assertIn("acknowledged by mihir", notify.format_message(self._group("f00d000000000001")))


class ClientTests(unittest.TestCase):
    """app.alertmanager against a stand-in for urlopen."""

    class Answer(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def test_a_silence_is_posted_in_the_v2_shape(self):
        sent = {}

        def urlopen(request, timeout):
            sent.update(url=request.full_url, method=request.get_method(), body=json.loads(request.data))
            return self.Answer(b'{"silenceID": "abc-123"}')

        ends = datetime(2026, 9, 27, 2, 0, tzinfo=timezone.utc)
        with mock.patch("urllib.request.urlopen", side_effect=urlopen):
            sid = alertmanager.create_silence([{"name": "server_id", "value": "x"}], ends_at=ends,
                                              created_by="mihir", comment="patching")
        self.assertEqual(sid, "abc-123")
        self.assertTrue(sent["url"].endswith("/api/v2/silences"))
        self.assertEqual(sent["method"], "POST")
        self.assertEqual(sent["body"]["endsAt"], "2026-09-27T02:00:00Z")
        self.assertEqual(sent["body"]["matchers"], [{"name": "server_id", "value": "x", "isRegex": False, "isEqual": True}])
        self.assertEqual((sent["body"]["createdBy"], sent["body"]["comment"]), ("mihir", "patching"))

    def test_a_404_is_not_found_and_a_refusal_is_unavailable(self):
        missing = urllib.error.HTTPError("u", 404, "nf", {}, io.BytesIO(b""))
        with mock.patch("urllib.request.urlopen", side_effect=missing), self.assertRaises(alertmanager.NotFound):
            alertmanager.expire_silence("abc")
        for failure in (urllib.error.URLError("refused"), TimeoutError("slow"),
                        urllib.error.HTTPError("u", 500, "boom", {}, io.BytesIO(b"bad matcher"))):
            with mock.patch("urllib.request.urlopen", side_effect=failure), self.assertRaises(alertmanager.Unavailable):
                alertmanager.silences()

    def test_an_answer_that_is_not_json_is_unavailable(self):
        with mock.patch("urllib.request.urlopen", return_value=self.Answer(b"<html>")), \
             self.assertRaises(alertmanager.Unavailable):
            alertmanager.silences()

    def test_firing_leaves_out_alerts_whose_end_has_passed(self):
        now = datetime(2026, 9, 26, 12, 0, tzinfo=timezone.utc)
        body = [
            {"fingerprint": "a", "endsAt": "2026-09-26T12:05:00Z"},
            {"fingerprint": "b", "endsAt": "2026-09-26T11:55:00Z"},
            {"fingerprint": "c", "endsAt": "0001-01-01T00:00:00Z"},
        ]
        with mock.patch("urllib.request.urlopen", return_value=self.Answer(json.dumps(body).encode())):
            self.assertEqual([a["fingerprint"] for a in alertmanager.firing(now)], ["a", "c"])

    def test_live_means_active_or_pending(self):
        self.assertTrue(alertmanager.is_live({"status": {"state": "active"}}))
        self.assertTrue(alertmanager.is_live({"status": {"state": "pending"}}))
        self.assertFalse(alertmanager.is_live({"status": {"state": "expired"}}))
        self.assertFalse(alertmanager.is_live({}))


if __name__ == "__main__":
    unittest.main()
