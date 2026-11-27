"""Maintenance windows (app/maintenance.py): when they are open, who may make
them, the silences the reconciler keeps behind them, and the inventory's mark.

The recurrence tests are pure - a window is a dict and `now` is given - so
the awkward cases are pinned exactly: an occurrence that started on Sunday
and is still open on Monday, the week after a daylight-saving change, a
series with an end. The reconciler runs against the in-memory Alertmanager
from test_incidents, the boundary it crosses.
"""

from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock
from zoneinfo import ZoneInfo

from tests import _env  # noqa: F401
from tests.test_incidents import Fleet, audit_rows, client

from app import alertmanager, maintenance
from app import db as db_module
from app.db import db
from app.maintenance import maintenance_store, next_occurrence, occurrence, state_of

UTC = timezone.utc
KOLKATA = ZoneInfo("Asia/Kolkata")
LONDON = ZoneInfo("Europe/London")


def weekly(first: datetime, minutes: int, zone: ZoneInfo, until: datetime | None = None) -> dict:
    local = first.astimezone(zone)
    return {
        "id": "0123456789ab", "recurrence": "weekly", "starts_at": first.astimezone(UTC),
        "ends_at": until, "weekday": local.weekday(), "local_time": f"{local:%H:%M}",
        "duration_minutes": minutes, "timezone": zone.key,
    }


def once(start: datetime, minutes: int) -> dict:
    return {"id": "0123456789ab", "recurrence": "none", "starts_at": start,
            "ends_at": start + timedelta(minutes=minutes), "duration_minutes": minutes, "timezone": "UTC"}


class RecurrenceTests(unittest.TestCase):
    def test_a_one_off_window_is_open_between_its_start_and_its_end(self):
        start = datetime(2026, 9, 26, 10, 0, tzinfo=UTC)
        w = once(start, 60)
        self.assertIsNone(occurrence(w, start - timedelta(seconds=1)))
        self.assertEqual(occurrence(w, start), (start, start + timedelta(hours=1)))
        self.assertIsNone(occurrence(w, start + timedelta(hours=1)))
        self.assertEqual(next_occurrence(w, start - timedelta(hours=1))[0], start)
        self.assertEqual(state_of(w, start + timedelta(hours=2)), "over")

    def test_a_sunday_night_window_is_still_open_on_monday_morning(self):
        """Across the week boundary: Sunday 23:00 for three hours, local."""
        first = datetime(2026, 9, 27, 23, 0, tzinfo=KOLKATA)  # a Sunday
        w = weekly(first, 180, KOLKATA)
        monday_1am = datetime(2026, 10, 5, 1, 0, tzinfo=KOLKATA)
        start, end = occurrence(w, monday_1am)
        self.assertEqual(start.astimezone(KOLKATA), datetime(2026, 10, 4, 23, 0, tzinfo=KOLKATA))
        self.assertEqual(end - start, timedelta(hours=3))
        self.assertIsNone(occurrence(w, datetime(2026, 10, 5, 2, 0, tzinfo=KOLKATA)))

    def test_the_next_occurrence_is_the_coming_weekday(self):
        first = datetime(2026, 9, 27, 23, 0, tzinfo=KOLKATA)
        w = weekly(first, 180, KOLKATA)
        saturday = datetime(2026, 10, 3, 12, 0, tzinfo=KOLKATA)
        self.assertIsNone(occurrence(w, saturday))
        self.assertEqual(next_occurrence(w, saturday)[0].astimezone(KOLKATA),
                         datetime(2026, 10, 4, 23, 0, tzinfo=KOLKATA))
        self.assertEqual(state_of(w, saturday), "upcoming")

    def test_nothing_before_the_first_occurrence(self):
        first = datetime(2026, 9, 27, 23, 0, tzinfo=KOLKATA)
        w = weekly(first, 180, KOLKATA)
        week_before = first - timedelta(days=7) + timedelta(minutes=30)
        self.assertIsNone(occurrence(w, week_before))
        self.assertEqual(next_occurrence(w, week_before)[0], first.astimezone(UTC))

    def test_the_local_time_holds_across_a_clock_change(self):
        """London moves from BST to GMT on 25 October 2026. A 02:00 window
        stays at 02:00 on the wall clock, so an hour later in UTC."""
        first = datetime(2026, 10, 18, 2, 0, tzinfo=LONDON)
        w = weekly(first, 60, LONDON)
        before = occurrence(w, datetime(2026, 10, 18, 2, 30, tzinfo=LONDON))[0]
        after = occurrence(w, datetime(2026, 10, 25, 2, 30, tzinfo=LONDON))[0]
        self.assertEqual(before, datetime(2026, 10, 18, 1, 0, tzinfo=UTC))
        self.assertEqual(after, datetime(2026, 10, 25, 2, 0, tzinfo=UTC))

    def test_a_series_end_cuts_the_occurrence_it_falls_in(self):
        first = datetime(2026, 9, 27, 23, 0, tzinfo=KOLKATA)
        until = datetime(2026, 10, 5, 0, 30, tzinfo=KOLKATA).astimezone(UTC)
        w = weekly(first, 180, KOLKATA, until=until)
        self.assertEqual(occurrence(w, datetime(2026, 10, 5, 0, 0, tzinfo=KOLKATA))[1], until)
        self.assertIsNone(occurrence(w, datetime(2026, 10, 5, 1, 0, tzinfo=KOLKATA)))
        self.assertIsNone(next_occurrence(w, datetime(2026, 10, 5, 1, 0, tzinfo=KOLKATA)))
        self.assertEqual(state_of(w, datetime(2026, 10, 6, tzinfo=UTC)), "over")


class Windows(Fleet):
    def setUp(self):
        super().setUp()
        maintenance_store._cache.clear()
        self.addCleanup(maintenance_store._cache.clear)

    def window(self, c, *, server_id=None, domain_id=None, minutes=60, **extra):
        body = {"reason": "kernel update", "duration_minutes": minutes, **extra}
        if server_id:
            body["server_id"] = server_id
        if domain_id:
            body["domain_id"] = domain_id
        return c.post("/api/maintenance", json=body)

    def live(self):
        return [s for s in self.am.silences.values() if alertmanager.is_live(s)]


class RouteTests(Windows):
    def test_a_domain_admin_schedules_its_own_server(self):
        made = self.window(self.dom, server_id=self.id_mine)
        self.assertEqual(made.status_code, 201, made.text)
        body = made.json()
        self.assertEqual((body["state"], body["created_by"], body["recurrence"]), ("active", f"inc-dom-{self.tag}", "none"))
        self.assertIsNotNone(body["current"])
        self.assertEqual(audit_rows("maintenance.created")[-1][:2], (f"inc-dom-{self.tag}", body["id"]))

    def test_not_another_domains_server_nor_an_unfiled_one(self):
        self.assertEqual(self.window(self.dom, server_id=self.id_theirs).status_code, 404)
        self.assertEqual(self.window(self.dom, server_id=self.id_unfiled).status_code, 404)
        self.assertEqual(self.window(self.dom, server_id="nosuchserver").status_code, 404)

    def test_a_domain_window_is_an_admins(self):
        self.assertEqual(self.window(self.dom, domain_id=self.mine).status_code, 403)
        self.assertEqual(self.window(self.dom, domain_id=self.theirs).status_code, 404)
        self.assertEqual(self.window(self.admin, domain_id=self.mine).status_code, 201)
        self.assertEqual(self.window(self.admin, domain_id="no-such-domain").status_code, 404)

    def test_a_viewer_cannot_schedule(self):
        self.assertEqual(self.window(self.viewer, server_id=self.id_mine).status_code, 403)
        self.assertEqual(self.window(client(), server_id=self.id_mine).status_code, 401)

    def test_what_is_refused_at_the_edge(self):
        cases = [
            {"server_id": self.id_mine, "domain_id": self.mine},
            {},
            {"server_id": self.id_mine, "reason": " "},
            {"server_id": self.id_mine, "reason": "a\x07b"},
            {"server_id": self.id_mine, "minutes": 4},
            {"server_id": self.id_mine, "minutes": 30 * 24 * 60 + 1},
            {"server_id": self.id_mine, "recurrence": "weekly", "minutes": 7 * 24 * 60},
            {"server_id": self.id_mine, "timezone": "Mars/Olympus"},
            {"server_id": self.id_mine, "starts_at": "2026-09-27T02:00:00"},
            {"server_id": self.id_mine, "until": "2026-12-01T00:00:00Z"},
        ]
        for case in cases:
            body = {"reason": case.pop("reason", "kernel"), "duration_minutes": case.pop("minutes", 60), **case}
            self.assertEqual(self.admin.post("/api/maintenance", json=body).status_code, 422, body)

    def test_a_window_that_is_already_over_is_refused(self):
        start = (datetime.now(UTC) - timedelta(hours=3)).isoformat()
        self.assertEqual(self.window(self.admin, server_id=self.id_mine, starts_at=start).status_code, 400)

    def test_a_weekly_window_takes_its_weekday_and_time_from_the_first(self):
        made = self.window(self.admin, server_id=self.id_mine, recurrence="weekly", minutes=180,
                           starts_at="2026-10-04T17:30:00Z", timezone="Asia/Kolkata").json()
        self.assertEqual((made["weekday"], made["local_time"], made["timezone"]), (6, "23:00", "Asia/Kolkata"))
        self.assertIsNone(made["ends_at"])

    def test_the_list_is_scoped(self):
        mine = self.window(self.admin, server_id=self.id_mine).json()["id"]
        theirs = self.window(self.admin, server_id=self.id_theirs).json()["id"]
        domain = self.window(self.admin, domain_id=self.mine).json()["id"]
        self.assertEqual({w["id"] for w in self.admin.get("/api/maintenance").json()}, {mine, theirs, domain})
        self.assertEqual({w["id"] for w in self.dom.get("/api/maintenance").json()}, {mine, domain})
        self.assertEqual({w["id"] for w in self.viewer.get("/api/maintenance").json()}, {mine, domain})
        # A server's list includes its domain's windows, which cover it too.
        self.assertEqual({w["id"] for w in self.dom.get(f"/api/maintenance?server_id={self.id_mine}").json()},
                         {mine, domain})
        self.assertEqual(client().get("/api/maintenance").status_code, 401)

    def test_ending_a_window_early(self):
        wid = self.window(self.dom, server_id=self.id_mine).json()["id"]
        now = datetime.now(UTC).isoformat()
        ended = self.dom.patch(f"/api/maintenance/{wid}", json={"ends_at": now})
        self.assertEqual(ended.status_code, 200, ended.text)
        self.assertEqual(ended.json()["state"], "over")
        self.assertEqual(audit_rows("maintenance.changed")[-1][1], wid)
        self.assertEqual(self.dom.get("/api/maintenance").json(), [])
        self.assertEqual(len(self.dom.get("/api/maintenance?include_over=true").json()), 1)

    def test_changing_the_reason_and_the_length(self):
        wid = self.window(self.admin, server_id=self.id_mine).json()["id"]
        changed = self.admin.patch(f"/api/maintenance/{wid}", json={"reason": "firmware", "duration_minutes": 120}).json()
        self.assertEqual(changed["reason"], "firmware")
        start, end = (datetime.fromisoformat(changed[k]) for k in ("starts_at", "ends_at"))
        self.assertEqual(end - start, timedelta(minutes=120))
        self.assertEqual(self.admin.patch(f"/api/maintenance/{wid}", json={"reason": None}).status_code, 400)

    def test_another_domains_window_cannot_be_changed_or_deleted(self):
        wid = self.window(self.admin, server_id=self.id_theirs).json()["id"]
        self.assertEqual(self.dom.patch(f"/api/maintenance/{wid}", json={"reason": "mine now"}).status_code, 404)
        self.assertEqual(self.dom.delete(f"/api/maintenance/{wid}").status_code, 404)
        self.assertEqual(self.viewer.delete(f"/api/maintenance/{wid}").status_code, 403)
        self.assertIsNotNone(maintenance_store.get(wid))

    def test_deleting_a_window(self):
        wid = self.window(self.dom, server_id=self.id_mine).json()["id"]
        self.assertEqual(self.dom.delete(f"/api/maintenance/{wid}").status_code, 204)
        self.assertIsNone(maintenance_store.get(wid))
        self.assertEqual(self.dom.delete(f"/api/maintenance/{wid}").status_code, 404)
        self.assertEqual(audit_rows("maintenance.deleted")[-1][1], wid)

    def test_writes_need_the_database(self):
        with mock.patch("app.api.servers.db.available", return_value=False):
            self.assertEqual(self.window(self.admin, server_id=self.id_mine).status_code, 503)


class InventoryTests(Windows):
    def _row(self, c, server_id):
        return next(s for s in c.get("/api/servers").json() if s["id"] == server_id)

    def test_a_server_in_an_open_window_is_marked(self):
        self.window(self.admin, server_id=self.id_mine)
        for c in (self.admin, self.dom, self.viewer):
            mark = self._row(c, self.id_mine)["in_maintenance"]
            self.assertEqual(mark["reason"], "kernel update")
            self.assertGreater(datetime.fromisoformat(mark["until"]), datetime.now(UTC))
        self.assertNotIn("in_maintenance", self._row(self.admin, self.id_theirs))

    def test_signed_out_is_told_until_when_and_not_why(self):
        self.window(self.admin, server_id=self.id_mine)
        mark = self._row(client(), self.id_mine)["in_maintenance"]
        self.assertIsNone(mark["reason"])
        self.assertIsNotNone(mark["until"])

    def test_a_domain_window_marks_every_server_in_it(self):
        self.window(self.admin, domain_id=self.mine)
        self.assertIn("in_maintenance", self._row(self.admin, self.id_mine))
        self.assertNotIn("in_maintenance", self._row(self.admin, self.id_theirs))

    def test_an_upcoming_window_marks_nothing(self):
        later = (datetime.now(UTC) + timedelta(hours=2)).isoformat()
        self.window(self.admin, server_id=self.id_mine, starts_at=later)
        self.assertNotIn("in_maintenance", self._row(self.admin, self.id_mine))

    def test_a_failing_lookup_does_not_take_the_inventory_down(self):
        with mock.patch.object(maintenance_store, "list", side_effect=RuntimeError("boom")):
            self.assertEqual(self.admin.get("/api/servers").status_code, 200)


class ReconcileTests(Windows):
    def test_an_open_window_gets_its_silence(self):
        w = self.window(self.dom, server_id=self.id_mine).json()
        self.assertEqual(maintenance.reconcile_once(), {"created": 1, "expired": 0})
        (silence,) = self.live()
        self.assertEqual(silence["matchers"], [{"name": "server_id", "value": self.id_mine, "isRegex": False, "isEqual": True}])
        self.assertEqual(silence["createdBy"], f"inc-dom-{self.tag}")
        self.assertEqual(silence["comment"], f"Maintenance: kernel update (UniDash window {w['id']})")
        self.assertEqual(alertmanager.parse_time(silence["endsAt"]), datetime.fromisoformat(w["ends_at"]))
        self.assertEqual(maintenance_store.get(w["id"])["silence_id"], silence["id"])
        self.assertEqual(audit_rows("maintenance.silence_created")[-1][1], w["id"])

    def test_a_second_pass_changes_nothing(self):
        self.window(self.admin, server_id=self.id_mine)
        maintenance.reconcile_once()
        self.assertEqual(maintenance.reconcile_once(), {"created": 0, "expired": 0})
        self.assertEqual(len(self.live()), 1)

    def test_ending_a_window_lifts_its_silence(self):
        wid = self.window(self.admin, server_id=self.id_mine).json()["id"]
        maintenance.reconcile_once()
        self.admin.patch(f"/api/maintenance/{wid}", json={"ends_at": datetime.now(UTC).isoformat()})
        self.assertEqual(maintenance.reconcile_once()["expired"], 1)
        self.assertEqual(self.live(), [])
        self.assertIsNone(maintenance_store.get(wid)["silence_id"])

    def test_an_edit_replaces_the_silence(self):
        wid = self.window(self.admin, server_id=self.id_mine).json()["id"]
        maintenance.reconcile_once()
        self.admin.patch(f"/api/maintenance/{wid}", json={"duration_minutes": 240})
        self.assertEqual(maintenance.reconcile_once(), {"created": 1, "expired": 1})
        (silence,) = self.live()
        self.assertEqual(maintenance_store.get(wid)["silence_id"], silence["id"])

    def test_deleting_a_window_lifts_its_silence(self):
        wid = self.window(self.admin, server_id=self.id_mine).json()["id"]
        maintenance.reconcile_once()
        self.admin.delete(f"/api/maintenance/{wid}")
        self.assertEqual(maintenance.reconcile_once()["expired"], 1)
        self.assertEqual(self.live(), [])

    def test_a_silence_expired_by_hand_comes_back(self):
        self.window(self.admin, server_id=self.id_mine)
        maintenance.reconcile_once()
        (silence,) = self.live()
        silence["status"] = {"state": "expired"}
        self.assertEqual(maintenance.reconcile_once()["created"], 1)
        self.assertEqual(len(self.live()), 1)

    def test_a_domain_window_silences_its_servers_by_regex(self):
        self.window(self.admin, domain_id=self.mine)
        maintenance.reconcile_once()
        (silence,) = self.live()
        self.assertEqual(silence["matchers"][0]["value"], self.id_mine)
        self.assertTrue(silence["matchers"][0]["isRegex"])
        # A server filed into the domain mid-window is silenced on the next pass.
        extra = self._server(f"inc-d-{self.tag}", "10.250.250.9", self.mine)
        self.assertEqual(maintenance.reconcile_once(), {"created": 1, "expired": 1})
        (silence,) = self.live()
        self.assertEqual(set(silence["matchers"][0]["value"].split("|")), {self.id_mine, extra})

    def test_an_upcoming_window_has_no_silence_yet(self):
        later = (datetime.now(UTC) + timedelta(hours=2)).isoformat()
        self.window(self.admin, server_id=self.id_mine, starts_at=later)
        self.assertEqual(maintenance.reconcile_once(), {"created": 0, "expired": 0})
        self.assertEqual(self.live(), [])

    def test_nothing_is_done_while_alertmanager_is_down(self):
        self.window(self.admin, server_id=self.id_mine)
        self.am.down = True
        self.assertEqual(maintenance.reconcile_once(), {"created": 0, "expired": 0})

    def test_other_peoples_silences_are_left_alone(self):
        self.admin.post("/api/alerts/silence", json=self.silence(self.id_mine))
        self.assertEqual(maintenance.reconcile_once(), {"created": 0, "expired": 0})
        self.assertEqual(len(self.live()), 1)

    def test_long_over_windows_are_pruned(self):
        wid = self.window(self.admin, server_id=self.id_mine).json()["id"]
        db.execute("UPDATE maintenance_windows SET starts_at = now() - interval '40 days', "
                   "ends_at = now() - interval '39 days' WHERE id = %s", (wid,))
        maintenance_store._cache.clear()
        maintenance.reconcile_once()
        self.assertIsNone(maintenance_store.get(wid))
        self.assertEqual(audit_rows("maintenance.pruned")[-1][1], wid)

    def test_the_timer_wakes_early_and_stops(self):
        import threading

        stop = threading.Event()
        passes = []
        with mock.patch.object(maintenance, "reconcile_once", side_effect=lambda: passes.append(1)):
            thread = threading.Thread(target=maintenance.forever, args=(stop,))
            thread.start()
            maintenance.wake()
            for _ in range(40):
                if len(passes) >= 2:
                    break
                stop.wait(0.1)
            stop.set()
            thread.join(3)
        self.assertGreaterEqual(len(passes), 2)
        self.assertFalse(thread.is_alive())


class MirrorTests(Windows):
    def test_an_empty_table_is_refilled_from_the_mirror(self):
        wid = self.window(self.admin, server_id=self.id_mine).json()["id"]
        db.execute("TRUNCATE maintenance_windows")
        maintenance_store._cache.clear()
        self.assertEqual(maintenance_store.restore_from_mirror(), 1)
        self.assertEqual(maintenance_store.get(wid)["reason"], "kernel update")
        self.assertEqual(maintenance_store.restore_from_mirror(), 0)

    def test_the_mirror_answers_while_the_database_is_down(self):
        self.window(self.admin, server_id=self.id_mine)
        with mock.patch.object(maintenance.db, "query", side_effect=RuntimeError("down")):
            maintenance_store._cache.clear()
            self.assertIn(self.id_mine, maintenance.marks([]))


class MigrationTests(unittest.TestCase):
    def test_an_upgrade_from_v6_creates_both_tables(self):
        with db.transaction() as cur:
            cur.execute("DROP TABLE IF EXISTS alert_acks, maintenance_windows")
            cur.execute("DELETE FROM schema_version")
            cur.execute("INSERT INTO schema_version (version) VALUES (6)")
        self.assertTrue(db.ensure_schema())
        tables = {r[0] for r in db.query("SELECT tablename FROM pg_tables WHERE schemaname = current_schema()")}
        self.assertTrue({"alert_acks", "maintenance_windows"} <= tables)
        self.assertEqual(db.query("SELECT max(version) FROM schema_version")[0][0], db_module.SCHEMA_VERSION)


if __name__ == "__main__":
    unittest.main()
