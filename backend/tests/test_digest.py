"""The weekly digest: when it goes, what it says, and that it goes once.

A digest that posts twice after a restart teaches a channel to mute UniDash,
and one that says "a quiet week" because Prometheus did not answer is worse
than none. So the schedule is tested at its edges (the slot itself, a
daylight-saving week), the once-a-week guard across a "restart", the card
from fixture answers, and the admin route's gate. No network: Prometheus is a
function returning fixtures, and Cliq is `_post`.
"""

from __future__ import annotations

import json
import tempfile
import threading
import unittest
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock
from zoneinfo import ZoneInfo

from fastapi.testclient import TestClient

from tests import _env  # noqa: F401

from app.db import db
from app import auth, digest, notify, ratelimit
from app.main import app
from app.users import ROLE_VIEWER

KOLKATA = ZoneInfo("Asia/Kolkata")
END = datetime(2026, 9, 28, 9, 0, tzinfo=KOLKATA).timestamp()


def vector(*rows):
    return {"status": "success", "data": {"resultType": "vector", "result": [
        {"metric": labels, "value": [END, str(value)]} for labels, value in rows
    ]}}


#: Prometheus' answers for a week on a small fleet: a laptop that was down for
#: an hour (renamed mid-week, so two series), a server that was always up, a
#: disk filling, a Linux host and a Windows host with security fixes waiting.
ANSWERS = {
    "samples": vector(
        ({"server_id": "lap", "server_name": "old-laptop"}, 10000),
        ({"server_id": "lap", "server_name": "laptop"}, 10160),
        ({"server_id": "web", "server_name": "web-01"}, 20160),
    ),
    "up": vector(
        ({"server_id": "lap", "server_name": "old-laptop"}, 10000),
        ({"server_id": "lap", "server_name": "laptop"}, 10040),
        ({"server_id": "web", "server_name": "web-01"}, 20160),
    ),
    "episodes": vector(({"alertname": "DiskFullWindows"}, 3), ({"alertname": "ServerDown"}, 1)),
    "firing_minutes": vector(({"alertname": "DiskFullWindows"}, 200), ({"alertname": "ServerDown"}, 60)),
    "filling": vector(({"server_id": "web", "server_name": "web-01", "mountpoint": "/var"}, 11.6)),
    "security": vector(
        ({"server_id": "web", "server_name": "web-01"}, 3),
        ({"server_id": "lap", "server_name": "laptop"}, 5),
    ),
}

BY_EXPR = {expr: key for key, expr in digest.QUERIES.items()}


def fake_query(answers=ANSWERS):
    def query(expr, time=None):
        return answers[BY_EXPR[expr]]
    return query


def week(**over):
    data = digest.gather(fake_query(), end=END, link="https://unidash.example")
    data.update(over)
    return data


class ScheduleTests(unittest.TestCase):
    def test_the_settings_are_read_and_refused_by_name(self):
        self.assertEqual(digest.schedule("mon", "09:00"), (0, 9, 0))
        self.assertEqual(digest.schedule("Friday", "17:30"), (4, 17, 30))
        with self.assertRaisesRegex(ValueError, "UNIDASH_DIGEST_DAY"):
            digest.schedule("someday", "09:00")
        for bad in ("9", "25:00", "09:60", "nine"):
            with self.assertRaisesRegex(ValueError, "UNIDASH_DIGEST_TIME"):
                digest.schedule("mon", bad)

    def test_the_slot_is_the_latest_monday_nine_at_or_before_now(self):
        # Sunday evening: last week's Monday.
        sunday = datetime(2026, 9, 27, 20, 0, tzinfo=KOLKATA)
        self.assertEqual(digest.last_slot(sunday, 0, 9, 0), datetime(2026, 9, 21, 9, 0, tzinfo=KOLKATA))
        # Monday 08:59: still last week's. 09:00 exactly: this one.
        early = datetime(2026, 9, 28, 8, 59, tzinfo=KOLKATA)
        self.assertEqual(digest.last_slot(early, 0, 9, 0).day, 21)
        on_time = datetime(2026, 9, 28, 9, 0, tzinfo=KOLKATA)
        self.assertEqual(digest.last_slot(on_time, 0, 9, 0), on_time)
        self.assertEqual(digest.next_slot(on_time, 0, 9, 0), datetime(2026, 10, 5, 9, 0, tzinfo=KOLKATA))

    def test_nine_stays_nine_across_a_clock_change(self):
        # London goes back an hour on Sunday 25 October 2026. The Monday after
        # is 09:00 on the wall, which is 169 hours after the Monday before.
        london = ZoneInfo("Europe/London")
        before = datetime(2026, 10, 19, 9, 0, tzinfo=london)
        after = digest.next_slot(before, 0, 9, 0)
        self.assertEqual((after.hour, after.minute), (9, 0))
        self.assertEqual(after.timestamp() - before.timestamp(), 169 * 3600)

    def test_due_once_and_only_inside_the_catch_up_day(self):
        slot = datetime(2026, 9, 28, 9, 0, tzinfo=KOLKATA)
        self.assertTrue(digest.due({}, slot, slot))
        self.assertTrue(digest.due({}, slot, slot + timedelta(hours=23)))
        self.assertFalse(digest.due({}, slot, slot + timedelta(hours=25)), "a Tuesday digest for Monday")
        self.assertFalse(digest.due({"slot": slot.timestamp()}, slot, slot + timedelta(minutes=5)))
        # Last week's record does not stop this week's.
        self.assertTrue(digest.due({"slot": (slot - timedelta(days=7)).timestamp()}, slot, slot))

    def test_a_bad_tz_falls_back_to_utc_rather_than_stopping_the_api(self):
        with mock.patch.dict("os.environ", {"TZ": "Mars/Olympus"}):
            self.assertIs(digest.local_zone(), timezone.utc)
        with mock.patch.dict("os.environ", {"TZ": "Asia/Kolkata"}):
            self.assertEqual(str(digest.local_zone()), "Asia/Kolkata")

    def test_a_bad_tz_is_said_once_not_on_every_pass(self):
        with mock.patch.dict("os.environ", {"TZ": "Venus/Maxwell_Montes"}), \
             mock.patch.object(digest, "_WARNED_ZONES", set()), \
             mock.patch.object(digest.log, "warning") as warned:
            for _ in range(5):
                self.assertIs(digest.local_zone(), timezone.utc)
        self.assertEqual(warned.call_count, 1)


class GatherTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(digest, "_names", return_value={"lap": "laptop"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_downtime_is_the_zero_samples_times_the_step(self):
        data = week()
        self.assertEqual(data["servers"], 2)
        # One machine, both of its names' series added: 120 missing samples.
        self.assertEqual([d["name"] for d in data["down"]], ["laptop"])
        down = data["down"][0]
        self.assertEqual(down["seconds"], 120 * 30)
        self.assertAlmostEqual(down["percent"], 100 * 20040 / 20160)

    def test_alerts_disks_and_updates_are_sorted_worst_first(self):
        data = week()
        self.assertEqual([(a["name"], a["episodes"], a["minutes"]) for a in data["alerts"]],
                         [("DiskFullWindows", 3, 200), ("ServerDown", 1, 60)])
        self.assertEqual(data["disks"], [{"server": "web-01", "disk": "/var", "days": 11.6}])
        self.assertEqual([(s["server"], s["count"]) for s in data["security"]], [("laptop", 5), ("web-01", 3)])

    def test_a_question_prometheus_cannot_answer_stops_the_digest(self):
        answers = dict(ANSWERS, episodes={"status": "error", "error": "cannot reach Prometheus"})
        with self.assertRaisesRegex(digest.DigestError, "episodes.*cannot reach"):
            digest.gather(fake_query(answers), end=END)

    def test_the_forecast_and_the_episodes_are_the_rules_own(self):
        # The digest's horizon is 30 days where the rule's alarm is 4, and it
        # still reads only active machines.
        self.assertIn("< 30 and on (server_id) unidash_active", digest.QUERIES["filling"])
        self.assertIn('alertname!="Watchdog"', digest.QUERIES["episodes"])
        self.assertIn("unidash_up_by_server[7d]", digest.QUERIES["samples"])


class CardTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(digest, "_names", return_value={"lap": "laptop"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_week_with_something_in_every_section(self):
        card = digest.build_digest_card(week(), KOLKATA)
        self.assertEqual(card["card"]["title"], "\U0001F4CB Weekly digest · 21 Sep – 28 Sep")
        self.assertEqual(card["bot"]["name"], "UniDash")
        self.assertIn("1 of 2 servers was unreachable", card["text"])
        self.assertIn("Alerts fired 4 times.", card["text"])
        self.assertIn("8 security updates waiting.", card["text"])
        titles = [s["title"] for s in card["slides"]]
        self.assertEqual(titles, ["Downtime", "Noisiest alerts", "Filling within 30 days", "Security updates", ""])
        self.assertEqual(card["slides"][0]["data"], [{"laptop": "99.4% · down 1h 0m"}])
        self.assertEqual(card["slides"][1]["data"][0], "*Disk Full Windows* · 3 times · 3h 20m firing")
        self.assertEqual(card["slides"][2]["data"], [{"web-01 /var": "full in ~12 days"}])
        self.assertEqual([b["action"]["data"]["web"] for b in card["buttons"]],
                         ["https://unidash.example/", "https://unidash.example/#/availability"])

    def test_a_quiet_week_says_so_and_carries_no_empty_sections(self):
        card = digest.build_digest_card(week(down=[], alerts=[], disks=[], security=[], link=None), KOLKATA)
        self.assertEqual(card["text"], "All 2 servers answered throughout the last 7 days. No alert fired.")
        self.assertEqual([s["type"] for s in card["slides"]], ["text"])
        self.assertNotIn("buttons", card)

    def test_a_long_list_is_cut_and_counted(self):
        many = [{"id": f"s{i}", "name": f"host-{i}", "seconds": 60 * (20 - i), "percent": 99.0} for i in range(12)]
        card = digest.build_digest_card(week(down=many), KOLKATA)
        rows = card["slides"][0]["data"]
        self.assertEqual(len(rows), digest.MAX_LISTED + 1)
        self.assertEqual(rows[-1], {"…": "and 4 more"})

    def test_a_server_that_was_down_is_never_one_hundred_percent(self):
        self.assertEqual(digest.availability_text(99.996), "99.9%")
        self.assertEqual(digest.availability_text(100.0), "100%")
        self.assertEqual(digest.availability_text(87.25), "87.2%")

    def test_the_plain_text_says_the_same_week(self):
        text = digest.format_digest(week(), KOLKATA)
        self.assertIn("laptop: 99.4%, down 1h 0m", text)
        self.assertIn("web-01 /var full in ~12 days", text)
        self.assertTrue(text.endswith("https://unidash.example/"))


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(digest, "_names", return_value={})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_without_a_webhook_it_is_logged_not_sent(self):
        with mock.patch.object(notify, "CLIQ_URL", ""), mock.patch.object(notify, "_post") as post:
            result = digest.deliver(week())
        post.assert_not_called()
        self.assertEqual(result["reason"], "no-url")

    def test_a_refused_card_goes_again_as_text(self):
        refused = urllib.error.HTTPError("https://cliq", 400, "bad card", {}, None)
        self.addCleanup(refused.close)
        with mock.patch.object(notify, "CLIQ_URL", "https://cliq.example/hook"), \
                mock.patch.object(notify, "DRY_RUN", False), \
                mock.patch.object(notify, "_post", side_effect=[refused, 200]) as post:
            result = digest.deliver(week())
        self.assertEqual(result, {"delivered": True, "status": 200})
        self.assertEqual(list(post.call_args_list[1].args[1]), ["text"])

    def test_an_unreachable_cliq_is_an_error_and_is_counted(self):
        before = notify.obs.NOTIFY_FAILURES.labels(reason="unreachable")._value.get()
        with mock.patch.object(notify, "CLIQ_URL", "https://cliq.example/hook"), \
                mock.patch.object(notify, "DRY_RUN", False), \
                mock.patch.object(notify, "_post", side_effect=urllib.error.URLError("no route")):
            with self.assertRaises(digest.DigestError):
                digest.deliver(week())
        self.assertEqual(notify.obs.NOTIFY_FAILURES.labels(reason="unreachable")._value.get(), before + 1)


class OncePerWeekTests(unittest.TestCase):
    """The guard: a restart on Monday morning must not post the week twice."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="digest-"))
        db.execute("DELETE FROM app_state WHERE key = 'digest'")
        digest._sent_here.clear()
        self.addCleanup(digest._sent_here.clear)
        for target, value in (("STATE_FILE", self.dir / "digest.json"), ("DAY", "mon"), ("TIME", "09:00")):
            patcher = mock.patch.object(digest, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        for target, value in (("_names", {}), ("dashboard_url", None), ("local_zone", KOLKATA)):
            patcher = mock.patch.object(digest, target, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.sent = []

    def send(self, data, zone=None):
        self.sent.append(data)
        return {"delivered": True, "status": 200}

    def test_it_goes_once_and_a_restart_does_not_send_it_again(self):
        monday = datetime(2026, 9, 28, 9, 2, tzinfo=KOLKATA)
        self.assertTrue(digest.run_once(monday, query=fake_query(), send=self.send))
        # The process restarts: nothing in memory, only the database.
        digest._sent_here.clear()
        self.assertFalse(digest.run_once(monday + timedelta(minutes=30), query=fake_query(), send=self.send))
        self.assertEqual(len(self.sent), 1)
        # And next Monday it goes again.
        self.assertTrue(digest.run_once(monday + timedelta(days=7), query=fake_query(), send=self.send))
        self.assertEqual(len(self.sent), 2)

    def test_nothing_goes_between_slots(self):
        wednesday = datetime(2026, 9, 30, 12, 0, tzinfo=KOLKATA)
        self.assertFalse(digest.run_once(wednesday, query=fake_query(), send=self.send))
        self.assertEqual(self.sent, [])

    def test_a_digest_that_failed_is_not_marked_sent(self):
        monday = datetime(2026, 9, 28, 9, 2, tzinfo=KOLKATA)
        broken = dict(ANSWERS, up={"status": "error", "error": "busy"})
        with self.assertRaises(digest.DigestError):
            digest.run_once(monday, query=fake_query(broken), send=self.send)
        self.assertEqual(db.query("SELECT value FROM app_state WHERE key = 'digest'"), [])
        self.assertTrue(digest.run_once(monday + timedelta(minutes=15), query=fake_query(), send=self.send))

    def test_nothing_goes_while_the_database_cannot_say_whether_it_did(self):
        monday = datetime(2026, 9, 28, 9, 2, tzinfo=KOLKATA)
        with mock.patch.object(db, "query", side_effect=RuntimeError("connection refused")):
            self.assertFalse(digest.run_once(monday, query=fake_query(), send=self.send))
        self.assertEqual(self.sent, [])

    def test_a_slot_the_database_could_not_record_is_not_sent_twice(self):
        monday = datetime(2026, 9, 28, 9, 2, tzinfo=KOLKATA)
        with mock.patch.object(digest, "_write_state", side_effect=RuntimeError("read-only")):
            self.assertTrue(digest.run_once(monday, query=fake_query(), send=self.send))
        self.assertFalse(digest.run_once(monday + timedelta(minutes=15), query=fake_query(), send=self.send))
        self.assertEqual(len(self.sent), 1)

    def test_the_old_file_is_imported_and_deleted(self):
        monday = datetime(2026, 9, 28, 9, 2, tzinfo=KOLKATA)
        slot = digest.last_slot(monday, *digest.schedule())
        (self.dir / "digest.json").write_text(json.dumps({"slot": slot.timestamp()}), encoding="utf-8")
        self.assertFalse(digest.run_once(monday, query=fake_query(), send=self.send), "already sent, says the file")
        self.assertFalse((self.dir / "digest.json").exists())
        self.assertEqual(db.query("SELECT value FROM app_state WHERE key = 'digest'")[0][0]["slot"], slot.timestamp())

    def test_the_timer_does_nothing_when_turned_off(self):
        with mock.patch.object(digest, "ENABLED", False), mock.patch.object(digest, "run_once") as run:
            digest.forever(threading.Event())
        run.assert_not_called()


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


class RouteTests(unittest.TestCase):
    """POST /api/digest/send posts to the team's channel: admins only."""

    @classmethod
    def setUpClass(cls):
        admin = client()
        admin.post("/api/auth/login", json={"username": "alice", "password": "wonderland"})
        admin.post("/api/users", json={"username": "digest-viewer", "password": "Weekly-Reader7!",
                                       "role": ROLE_VIEWER, "all_domains": True})

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        for target, value in (("gather", {"fixture": True}), ("dashboard_url", None)):
            patcher = mock.patch.object(digest, target, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_signed_out_and_viewers_are_refused(self):
        with mock.patch.object(digest, "deliver") as deliver:
            self.assertIn(client().post("/api/digest/send").status_code, (401, 403))
            viewer = client()
            signed_in = viewer.post("/api/auth/login", json={"username": "digest-viewer", "password": "Weekly-Reader7!"})
            self.assertEqual(signed_in.status_code, 200, signed_in.text)
            self.assertEqual(viewer.post("/api/digest/send").status_code, 403)
        deliver.assert_not_called()

    def test_an_admin_sends_one_and_it_is_audited(self):
        admin = client()
        admin.post("/api/auth/login", json={"username": "alice", "password": "wonderland"})
        with mock.patch.object(digest, "deliver", return_value={"delivered": True, "status": 200, "card": {}}), \
                mock.patch.object(digest.db, "audit") as audit:
            r = admin.post("/api/digest/send")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"delivered": True, "status": 200})
        audit.assert_called_once()
        self.assertEqual(audit.call_args.args[0], "digest.sent")
        self.assertEqual(audit.call_args.kwargs["actor"], "alice")

    def test_a_failure_is_a_502_that_says_why(self):
        admin = client()
        admin.post("/api/auth/login", json={"username": "alice", "password": "wonderland"})
        with mock.patch.object(digest, "deliver", side_effect=digest.DigestError("Cliq delivery failed: no route")):
            r = admin.post("/api/digest/send")
        self.assertEqual(r.status_code, 502)
        self.assertIn("no route", r.json()["detail"])


class EdgeTests(unittest.TestCase):
    def test_a_sample_that_is_not_a_finite_number_is_left_out(self):
        answers = dict(ANSWERS, filling=vector(
            ({"server_id": "web", "mountpoint": "/a"}, "NaN"),
            ({"server_id": "web", "mountpoint": "/b"}, "soon"),
            ({"server_id": "web", "mountpoint": "/c"}, 4),
        ))
        data = digest.gather(fake_query(answers), end=END)
        self.assertEqual([d["disk"] for d in data["disks"]], ["/c"])

    def test_a_series_with_no_server_id_counts_for_no_server(self):
        answers = dict(ANSWERS, samples=vector(({"server_name": "ghost"}, 100), ({"server_id": "web"}, 20160)))
        data = digest.gather(fake_query(answers), end=END)
        self.assertEqual(data["servers"], 1)

    def test_names_come_from_the_inventory_and_an_unreadable_one_gives_none(self):
        from app.api import deps

        server = mock.Mock(id="lap")
        server.name = "laptop-renamed"
        with mock.patch.object(deps.store, "list", return_value=[server]):
            self.assertEqual(digest._names(), {"lap": "laptop-renamed"})
        with mock.patch.object(deps.store, "list", side_effect=RuntimeError("database down")):
            self.assertEqual(digest._names(), {})

    def test_the_dashboard_is_one_level_above_prometheus_external_url(self):
        def flags(url):
            return mock.patch.object(digest.prom, "_get_json",
                                     return_value={"data": {"web.external-url": url}})

        with flags("https://unidash.example/prom/"):
            self.assertEqual(digest.dashboard_url(), "https://unidash.example")
        with flags("http://10.0.0.5:9090"):
            self.assertEqual(digest.dashboard_url(), "http://10.0.0.5:9090")
        with flags("/prom"):
            self.assertIsNone(digest.dashboard_url())
        with mock.patch.object(digest.prom, "_get_json", return_value=None):
            self.assertIsNone(digest.dashboard_url())

    def test_an_unreadable_old_file_is_not_imported_but_is_deleted(self):
        path = Path(tempfile.mkdtemp(prefix="digest-")) / "digest.json"
        path.write_text("{not json", encoding="utf-8")
        with (mock.patch.object(digest, "STATE_FILE", path), mock.patch.object(digest, "_write_state") as write,
              self.assertLogs(digest.log, "WARNING")):
            self.assertEqual(digest._import_state_file(), {})
        write.assert_not_called()
        self.assertFalse(path.exists())

    def test_without_a_database_the_slot_is_what_this_process_sent(self):
        sent_here = {"slot": 5.0}
        with mock.patch.object(type(db), "configured", new_callable=mock.PropertyMock, return_value=False):
            self.assertEqual(digest.read_slot_state("digest", sent_here, "the digest"), {"slot": 5.0})
            write = mock.Mock()
            digest.record_slot_state({"slot": 6.0}, sent_here, write, "the digest")
        write.assert_not_called()
        self.assertEqual(sent_here, {"slot": 6.0})


class TimerTests(unittest.TestCase):
    def stop_after(self, waits: int) -> mock.Mock:
        stop = mock.Mock()
        stop.wait.side_effect = [False] * waits + [True]
        stop.is_set.side_effect = lambda: stop.wait.call_count > waits
        return stop

    def test_a_bad_schedule_turns_the_timer_off_and_says_why(self):
        with (mock.patch.object(digest, "ENABLED", True), mock.patch.object(digest, "DAY", "someday"),
              mock.patch.object(digest, "run_once") as run, self.assertLogs(digest.log, "ERROR") as logged):
            digest.forever(threading.Event())
        run.assert_not_called()
        self.assertIn("weekly digest off", logged.output[0])

    def test_it_sleeps_until_the_next_slot_and_a_failure_retries_sooner(self):
        stop = self.stop_after(2)
        with (mock.patch.object(digest, "ENABLED", True), mock.patch.object(digest, "DAY", "mon"),
              mock.patch.object(digest, "TIME", "09:00"),
              mock.patch.object(digest, "run_once", side_effect=[False, RuntimeError("cliq down")]),
              self.assertLogs(digest.log, "WARNING")):
            digest.forever(stop)
        waits = [c.args[0] for c in stop.wait.call_args_list]
        self.assertEqual(waits[0], digest.STARTUP_DELAY)
        self.assertLessEqual(waits[1], 3600.0)
        self.assertEqual(waits[2], digest.RETRY_SECONDS)


class CommandTests(unittest.TestCase):
    def setUp(self):
        for target, value in (("dashboard_url", None), ("local_zone", KOLKATA)):
            patcher = mock.patch.object(digest, target, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = mock.patch.object(digest, "gather", return_value=week())
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_main(self, *argv):
        with mock.patch("builtins.print") as out:
            code = digest.main(list(argv))
        return code, "\n".join(str(c.args[0]) for c in out.call_args_list)

    def test_print_shows_the_card_and_sends_nothing(self):
        with mock.patch.object(digest, "deliver") as deliver:
            code, out = self.run_main("--print")
        self.assertEqual(code, 0)
        deliver.assert_not_called()
        self.assertIn("Weekly digest", json.loads(out)["card"]["title"])

    def test_now_sends_and_says_whether_it_went(self):
        with mock.patch.object(digest, "deliver", return_value={"delivered": True}):
            self.assertEqual(self.run_main("--now"), (0, "delivered"))
        with mock.patch.object(digest, "deliver", return_value={"delivered": False, "reason": "no webhook"}):
            self.assertEqual(self.run_main("--now"), (0, "not sent: no webhook"))

    def test_a_failure_is_said_and_exits_one(self):
        with mock.patch.object(digest, "deliver", side_effect=digest.DigestError("Cliq refused it")):
            self.assertEqual(self.run_main("--now"), (1, "digest: Cliq refused it"))


if __name__ == "__main__":
    unittest.main()
