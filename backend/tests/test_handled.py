"""The record of handled alerts (app/handled.py): what is written, who sees
it, "while you were away", and the month it is kept."""

from __future__ import annotations

from unittest import mock

from tests import _env  # noqa: F401
from tests.test_incidents import PASSWORD, Fleet

from app import handled
from app.db import db


class HandledTests(Fleet):
    def setUp(self):
        super().setUp()
        db.execute("TRUNCATE alert_events, alert_events_seen RESTART IDENTITY")
        self.am.alert("aaaa000000000001", "HighMemory", self.id_mine, "vx-db")
        self.am.alert("bbbb000000000001", "HighMemory", self.id_theirs, "other")

    def events(self, c, **params):
        answer = c.get("/api/alerts/events", params=params)
        self.assertEqual(answer.status_code, 200, answer.text)
        return answer.json()["events"]

    # -- what is written ---------------------------------------------------

    def test_each_action_is_recorded_with_who_what_and_why(self):
        self.dom.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001", "note": "on it"})
        self.dom.delete("/api/alerts/ack/aaaa000000000001")
        sid = self.dom.post("/api/alerts/silence", json=self.silence(self.id_mine, comment="patching")).json()["id"]
        self.dom.delete(f"/api/alerts/silence/{sid}")
        got = self.events(self.admin)
        self.assertEqual([e["kind"] for e in got], ["unsilenced", "silenced", "unacknowledged", "acknowledged"])
        ack = got[-1]
        self.assertEqual((ack["by"], ack["alertname"], ack["server_id"], ack["note"]),
                         (f"inc-dom-{self.tag}", "HighMemory", self.id_mine, "on it"))
        silenced = got[1]
        self.assertEqual((silenced["silence_id"], silenced["note"], silenced["server_id"]), (sid, "patching", self.id_mine))
        self.assertIsNotNone(silenced["ends_at"])

    def test_a_failed_write_does_not_fail_the_action(self):
        from unittest import mock

        with mock.patch.object(db, "execute", side_effect=RuntimeError("disk full")):
            handled.record("acknowledged", actor="x", alertname="A", server_id="s")  # no raise

    # -- who sees it -------------------------------------------------------

    def test_people_see_the_events_of_the_servers_they_can_see(self):
        self.admin.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001"})
        self.admin.post("/api/alerts/ack", json={"fingerprint": "bbbb000000000001"})
        self.admin.post("/api/alerts/silence", json=self.silence(None, alertname="Everywhere"))
        self.assertEqual(len(self.events(self.admin)), 3)
        viewer = self.events(self.viewer)
        self.assertEqual([e["server_id"] for e in viewer], [self.id_mine],
                         "their domain's server only; not another domain's, not an alert-wide silence")

    def test_polling_after_an_id_returns_only_what_is_newer(self):
        self.admin.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001"})
        latest = self.admin.get("/api/alerts/events").json()["latest_id"]
        self.admin.delete("/api/alerts/ack/aaaa000000000001")
        newer = self.events(self.viewer, after=latest)
        self.assertEqual([e["kind"] for e in newer], ["unacknowledged"])

    # -- while you were away -----------------------------------------------

    def test_while_you_were_away_is_other_peoples_actions_since_you_last_looked(self):
        first = self.viewer.get("/api/alerts/events/unseen").json()
        self.assertEqual(first["events"], [], "a first look starts from now, not from last month")
        self.dom.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001", "note": "rebooting"})
        self.admin.post("/api/alerts/ack", json={"fingerprint": "bbbb000000000001"})
        away = self.viewer.get("/api/alerts/events/unseen").json()
        self.assertEqual([(e["by"], e["server_id"]) for e in away["events"]], [(f"inc-dom-{self.tag}", self.id_mine)])
        # Marked seen, it is gone - and stays gone on another browser.
        self.viewer.post("/api/alerts/events/seen", json={"id": away["latest_id"]})
        self.assertEqual(self.viewer.get("/api/alerts/events/unseen").json()["events"], [])
        elsewhere = self._sign_in(f"inc-view-{self.tag}", PASSWORD)
        self.assertEqual(elsewhere.get("/api/alerts/events/unseen").json()["events"], [])
        # The domain moderator is not told about its own acknowledgement - and the
        # viewer, who has seen everything before it, is.
        self.dom.get("/api/alerts/events/unseen")  # its first look
        self.dom.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001"})
        self.assertEqual(self.dom.get("/api/alerts/events/unseen").json()["events"], [])
        self.assertEqual(len(self.viewer.get("/api/alerts/events/unseen").json()["events"]), 1)

    def test_marking_an_older_id_does_not_undo_a_newer_one(self):
        self.viewer.get("/api/alerts/events/unseen")
        self.dom.post("/api/alerts/ack", json={"fingerprint": "aaaa000000000001"})
        latest = self.viewer.get("/api/alerts/events/unseen").json()["latest_id"]
        self.viewer.post("/api/alerts/events/seen", json={"id": latest})
        self.viewer.post("/api/alerts/events/seen", json={"id": 0})
        self.assertEqual(self.viewer.get("/api/alerts/events/unseen").json()["events"], [])

    def test_a_busy_fleet_does_not_crowd_out_a_viewers_own_events(self):
        """The newest 500 fleet-wide used to be taken first and filtered after:
        600 events elsewhere left the viewer with none of its own."""
        handled.record("acknowledged", actor="dom", alertname="Mine", server_id=self.id_mine)
        db.execute(
            "INSERT INTO alert_events (kind, actor, alertname, server_id) "
            "SELECT 'acknowledged', 'someone', 'Elsewhere', %s FROM generate_series(1, 600)",
            (self.id_theirs,),
        )
        self.assertEqual([e["alertname"] for e in self.events(self.viewer)], ["Mine"])
        away = self.viewer.get("/api/alerts/events/unseen").json()  # a first look
        handled.record("acknowledged", actor="dom", alertname="Mine again", server_id=self.id_mine)
        db.execute(
            "INSERT INTO alert_events (kind, actor, alertname, server_id) "
            "SELECT 'acknowledged', 'someone', 'Elsewhere', %s FROM generate_series(1, 600)",
            (self.id_theirs,),
        )
        self.assertEqual(away["events"], [])
        news = self.viewer.get("/api/alerts/events/unseen").json()["events"]
        self.assertEqual([e["alertname"] for e in news], ["Mine again"])

    def test_polling_through_a_burst_bigger_than_one_answer_misses_none_of_it(self):
        start = self.admin.get("/api/alerts/events").json()["latest_id"]
        db.execute(
            "INSERT INTO alert_events (kind, actor, alertname, server_id) "
            "SELECT 'acknowledged', 'someone', 'Burst ' || n, %s FROM generate_series(1, 25) AS n",
            (self.id_mine,),
        )
        seen, cursor = [], start
        for _ in range(5):
            body = self.admin.get("/api/alerts/events", params={"after": cursor, "limit": 10}).json()
            seen += [e["id"] for e in body["events"]]
            self.assertEqual([e["id"] for e in body["events"]], sorted((e["id"] for e in body["events"]), reverse=True),
                             "each answer newest first, as the history is")
            if body["latest_id"] == cursor:
                break
            cursor = body["latest_id"]
        self.assertEqual(sorted(seen), list(range(start + 1, start + 26)), "every one, once")

    def test_signed_out_callers_get_nothing(self):
        from tests.test_incidents import client

        self.assertIn(client().get("/api/alerts/events").status_code, (401, 403))

    def test_a_session_whose_account_is_gone_is_refused_not_shown_everything(self):
        """current_principal is None for it, which the scoping reads as the
        anonymous-writes mode's "everything"; require_principal says 401."""
        from app.auth import gates

        self.admin.post("/api/alerts/ack", json={"fingerprint": "bbbb000000000001"})
        with mock.patch.object(gates, "principal_for", return_value=None):
            for path in ("/api/alerts/events", "/api/alerts/events/unseen", f"/api/servers/{self.id_theirs}/events"):
                with self.subTest(path=path):
                    self.assertEqual(self.viewer.get(path).status_code, 401)

    # -- a month -------------------------------------------------------------

    def test_events_older_than_thirty_days_are_pruned(self):
        handled.record("acknowledged", actor="old", alertname="A", server_id=self.id_mine)
        handled.record("acknowledged", actor="new", alertname="A", server_id=self.id_mine)
        db.execute("UPDATE alert_events SET at = now() - interval '31 days' WHERE actor = 'old'")
        self.assertEqual(handled.prune(), 1)
        self.assertEqual([r[0] for r in db.query("SELECT actor FROM alert_events")], ["new"])
