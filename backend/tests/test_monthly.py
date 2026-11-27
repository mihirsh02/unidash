"""The monthly availability report: which month, what it says, to whom, and once.

A month is not four weeks: it is 28 to 31 days, it begins at midnight in the
zone the team works in rather than the container's UTC, and in a zone with
daylight saving one of its days is an hour short or long. So the boundaries
are tested at those edges, and against what is actually asked of Prometheus.
Then the guard (the digest's rule, under its own key), the figures from
fixture answers, the narrowing to what a caller may see - the same machines
the inventory would show them, and not one more - and the routes' gates. No
network: Prometheus is a function returning fixtures, and Cliq is `_post`.
"""

from __future__ import annotations

import json
import threading
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from zoneinfo import ZoneInfo

from fastapi.testclient import TestClient

from tests import _env  # noqa: F401

from app import auth, digest, monthly, notify, prom, ratelimit
from app.auth import Principal
from app.db import db
from app.main import app
from app.users import ROLE_ADMIN, ROLE_VIEWER

KOLKATA = ZoneInfo("Asia/Kolkata")
LONDON = ZoneInfo("Europe/London")
UTC = timezone.utc

#: The same month as the browser's tests read it (tests/monthly-report.test.js):
#: the contract between this module and lib/workbook/monthlyReport.js.
FIXTURE = Path(__file__).resolve().parents[2] / "tests" / "support" / "monthly-report.json"

#: A whole 31-day month of 30-second samples.
AUGUST = 31 * 86400 // 30


def vector(*rows):
    return {"status": "success", "data": {"resultType": "vector", "result": [
        {"metric": labels, "value": [0, str(value)]} for labels, value in rows
    ]}}


def srv(sid, name, *, domain=None, os="linux", device_type=None, state="active"):
    """An inventory row, as far as the report and auth.sees_server read one."""
    return SimpleNamespace(id=sid, name=name, domain=domain, os=os, device_type=device_type, state=state)


#: The inventory: two domains, a machine nobody filed (parked), two network
#: devices of different kinds. "gone" has samples but is no longer listed.
INVENTORY = [
    srv("web", "web-01", domain="d1"),
    srv("mail", "mail-01", domain="d1"),
    srv("db", "db-01", domain="d2"),
    srv("spare", "spare", state="inactive"),
    srv("sw1", "core-switch", os="network", device_type="switch"),
    srv("ups1", "rack-ups", os="network", device_type="ups"),
]
DOMAINS = {"d1": "Apps", "d2": "Data"}


def L(sid, name, os="linux"):
    return {"server_id": sid, "server_name": name, "os": os}


#: Prometheus' answers for August on that fleet. web-01 was renamed during the
#: month (two series) and was down for two hours in two outages; db-01 for an
#: hour in one; the parked spare badly; the UPS for half an hour.
ANSWERS = {
    "samples": vector(
        (L("web", "old-web"), 40000), (L("web", "web-01"), AUGUST - 40000),
        (L("mail", "mail-01"), AUGUST), (L("db", "db-01"), AUGUST), (L("spare", "spare"), 1000),
        (L("sw1", "core-switch", "network"), AUGUST), (L("ups1", "rack-ups", "network"), AUGUST),
        (L("gone", "old-box"), 5000),
    ),
    "up": vector(
        (L("web", "old-web"), 40000), (L("web", "web-01"), AUGUST - 40000 - 240),
        (L("mail", "mail-01"), AUGUST), (L("db", "db-01"), AUGUST - 120), (L("spare", "spare"), 900),
        (L("sw1", "core-switch", "network"), AUGUST), (L("ups1", "rack-ups", "network"), AUGUST - 60),
        (L("gone", "old-box"), 5000),
    ),
    "outages": vector(
        (L("web", "old-web"), 0), (L("web", "web-01"), 2), (L("db", "db-01"), 1), (L("spare", "spare"), 1),
        (L("ups1", "rack-ups", "network"), 1),
    ),
}


def kind_of(expr: str) -> str:
    if "resets(" in expr:
        return "outages"
    if "sum_over_time(" in expr:
        return "up"
    return "samples"


class FakeProm:
    """Prometheus: the fixture answer for each question, and a note of what was asked."""

    def __init__(self, answers=ANSWERS):
        self.answers = answers
        self.asked: list[tuple[str, float]] = []

    def __call__(self, expr, time=None):
        self.asked.append((expr, time))
        return self.answers[kind_of(expr)]


def inventory_patch(servers=INVENTORY, domains=DOMAINS):
    return mock.patch.object(monthly, "_inventory", return_value=(list(servers), dict(domains)))


def august(**kwargs):
    kwargs.setdefault("now", datetime(2026, 9, 1, 9, 5, tzinfo=KOLKATA))
    kwargs.setdefault("zone", KOLKATA)
    kwargs.setdefault("query", FakeProm())
    return monthly.gather(2026, 8, **kwargs)


# --- When --------------------------------------------------------------------


class MonthTests(unittest.TestCase):
    def test_the_settings_are_read_and_refused_by_name(self):
        self.assertEqual(monthly.schedule("1", "09:00"), (1, 9, 0))
        self.assertEqual(monthly.schedule("28", "17:30"), (28, 17, 30))
        for bad in ("0", "29", "31", "first"):
            with self.assertRaisesRegex(ValueError, "UNIDASH_MONTHLY_REPORT_DAY"):
                monthly.schedule(bad, "09:00")
        for bad in ("9", "25:00", "nine"):
            with self.assertRaisesRegex(ValueError, "UNIDASH_MONTHLY_REPORT_TIME"):
                monthly.schedule("1", bad)

    def test_28_29_30_and_31_day_months(self):
        for (year, month), days in {(2026, 2): 28, (2028, 2): 29, (2026, 9): 30, (2026, 8): 31,
                                    (2026, 12): 31}.items():
            start, end = monthly.month_bounds(year, month, KOLKATA)
            self.assertEqual(end.timestamp() - start.timestamp(), days * 86400, f"{year}-{month:02d}")
            self.assertEqual((start.day, start.hour, end.day, end.hour), (1, 0, 1, 0))
        # December runs into the next year.
        self.assertEqual(monthly.month_bounds(2026, 12, KOLKATA)[1].year, 2027)

    def test_the_month_begins_at_midnight_in_tz_not_in_utc(self):
        start, end = monthly.month_bounds(2026, 8, KOLKATA)
        self.assertEqual(start.astimezone(UTC), datetime(2026, 7, 31, 18, 30, tzinfo=UTC))
        self.assertEqual(end.astimezone(UTC), datetime(2026, 8, 31, 18, 30, tzinfo=UTC))

    def test_a_month_with_a_clock_change_is_an_hour_short_or_long(self):
        start, end = monthly.month_bounds(2026, 3, LONDON)
        self.assertEqual(end.timestamp() - start.timestamp(), 31 * 86400 - 3600)
        start, end = monthly.month_bounds(2026, 10, LONDON)
        self.assertEqual(end.timestamp() - start.timestamp(), 31 * 86400 + 3600)

    def test_prometheus_is_asked_about_exactly_the_month(self):
        for (year, month, zone), seconds in {(2026, 8, KOLKATA): 2678400, (2026, 2, KOLKATA): 2419200,
                                             (2028, 2, KOLKATA): 2505600, (2026, 9, KOLKATA): 2592000,
                                             (2026, 3, LONDON): 2674800}.items():
            fake = FakeProm()
            with inventory_patch():
                monthly.gather(year, month, query=fake, zone=zone, now=datetime(2030, 1, 1, tzinfo=UTC))
            end = monthly.month_bounds(year, month, zone)[1].timestamp()
            self.assertEqual({t for _, t in fake.asked}, {end}, "asked at the month's end")
            self.assertTrue(all(f"[{seconds}s]" in expr for expr, _ in fake.asked), (year, month, fake.asked))

    def test_the_month_so_far_and_a_month_to_come(self):
        now = datetime(2026, 9, 10, 12, 0, tzinfo=KOLKATA)
        fake = FakeProm()
        with inventory_patch():
            data = monthly.gather(2026, 9, query=fake, zone=KOLKATA, now=now)
        self.assertFalse(data["complete"])
        self.assertEqual(data["until"], now.timestamp())
        self.assertEqual({t for _, t in fake.asked}, {now.timestamp()})
        with self.assertRaisesRegex(ValueError, "not started"):
            monthly.gather(2026, 10, query=fake, zone=KOLKATA, now=now)

    def test_previous_month_parse_and_label(self):
        self.assertEqual(monthly.previous_month(datetime(2027, 1, 1, 9, 0, tzinfo=KOLKATA)), (2026, 12))
        self.assertEqual(monthly.previous_month(datetime(2026, 3, 31, tzinfo=KOLKATA)), (2026, 2))
        self.assertEqual(monthly.parse_month("2026-08"), (2026, 8))
        for bad in ("2026-13", "2026-8", "Aug 2026", "", "1999-01"):
            with self.assertRaises(ValueError):
                monthly.parse_month(bad)
        self.assertEqual(monthly.month_label(2026, 8), "August 2026")

    def test_the_slot_is_the_latest_first_at_nine(self):
        early = datetime(2026, 9, 1, 8, 59, tzinfo=KOLKATA)
        self.assertEqual(monthly.last_slot(early, 1, 9, 0), datetime(2026, 8, 1, 9, 0, tzinfo=KOLKATA))
        on_time = datetime(2026, 9, 1, 9, 0, tzinfo=KOLKATA)
        self.assertEqual(monthly.last_slot(on_time, 1, 9, 0), on_time)
        self.assertEqual(monthly.next_slot(on_time, 1, 9, 0), datetime(2026, 10, 1, 9, 0, tzinfo=KOLKATA))
        december = datetime(2026, 12, 15, tzinfo=KOLKATA)
        self.assertEqual(monthly.next_slot(december, 1, 9, 0), datetime(2027, 1, 1, 9, 0, tzinfo=KOLKATA))


# --- What --------------------------------------------------------------------


class GatherTests(unittest.TestCase):
    def setUp(self):
        patcher = inventory_patch()
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_servers_by_domain_devices_by_kind(self):
        data = august()
        self.assertEqual(data["month"], "2026-08")
        self.assertEqual(data["label"], "August 2026")
        self.assertEqual(data["zone"], "Asia/Kolkata")
        self.assertTrue(data["complete"])
        self.assertEqual([g["name"] for g in data["servers"]["groups"]], ["Apps", "Data", "No domain"])
        self.assertEqual([g["name"] for g in data["network"]["groups"]], ["Switches", "UPSs"])
        apps = data["servers"]["groups"][0]
        # Worst first inside the domain.
        self.assertEqual([r["name"] for r in apps["servers"]], ["web-01", "mail-01"])
        self.assertAlmostEqual(apps["total"]["percent"], 100 * (2 * AUGUST - 240) / (2 * AUGUST))
        self.assertEqual(apps["total"]["down_seconds"], 240 * 30)
        self.assertEqual(apps["total"]["outages"], 2)
        self.assertEqual(apps["total"]["unreachable"], 1)

    def test_a_renamed_server_is_one_row_under_its_name_of_today(self):
        web = august()["servers"]["groups"][0]["servers"][0]
        self.assertEqual((web["id"], web["name"]), ("web", "web-01"))
        self.assertEqual(web["covered_seconds"], AUGUST * 30)
        self.assertEqual(web["down_seconds"], 7200)
        self.assertEqual(web["outages"], 2)

    def test_the_fleet_downtime_outages_and_worst(self):
        servers = august()["servers"]
        total = servers["total"]
        self.assertEqual(total["count"], 5, "web, mail, db, spare and the machine since removed")
        self.assertEqual(total["down_seconds"], (240 + 120 + 100) * 30)
        self.assertEqual(total["outages"], 4)
        # The parked spare and the removed box are not anybody's problem.
        self.assertEqual([r["name"] for r in servers["worst"]], ["web-01", "db-01"])
        unfiled = servers["groups"][-1]
        self.assertEqual([(r["name"], r["state"]) for r in unfiled["servers"]],
                         [("spare", "inactive"), ("old-box", "removed")])

    def test_a_question_prometheus_cannot_answer_stops_the_report(self):
        broken = dict(ANSWERS, outages={"status": "error", "error": "busy"})
        with self.assertRaisesRegex(digest.DigestError, "outages"):
            august(query=FakeProm(broken))

    def test_the_browsers_fixture_is_what_this_answers(self):
        # Regenerate after a deliberate change to the answer's shape:
        #   json.dumps(august(), indent=2, ensure_ascii=False) under inventory_patch()
        self.assertEqual(json.loads(json.dumps(august())), json.loads(FIXTURE.read_text(encoding="utf-8")))

    def test_outages_are_the_falls_of_the_recorded_series(self):
        exprs = monthly.queries(2678400)
        self.assertIn("resets(unidash_up_by_server[2678400s])", exprs["outages"])
        self.assertIn("count_over_time(unidash_up_by_server[2678400s])", exprs["samples"])


class ScopeTests(unittest.TestCase):
    """The report narrowed as the inventory is: the same rule, auth.sees_server."""

    def setUp(self):
        patcher = inventory_patch()
        patcher.start()
        self.addCleanup(patcher.stop)

    def report_for(self, principal):
        return august(visible=monthly.visible_for(principal), sides=monthly.sides_for(principal))

    @staticmethod
    def names(side):
        return sorted(r["name"] for g in side["groups"] for r in g["servers"])

    def test_a_viewer_of_one_domain_sees_that_domain_and_no_network(self):
        data = self.report_for(Principal(username="v", role=ROLE_VIEWER, domains=("d1",)))
        self.assertEqual(self.names(data["servers"]), ["mail-01", "web-01"])
        self.assertIsNone(data["network"])
        self.assertEqual(data["servers"]["total"]["count"], 2)

    def test_every_server_is_still_not_a_network_device_nor_a_removed_one(self):
        data = self.report_for(Principal(username="v", role=ROLE_VIEWER, domains=(), all_domains=True))
        self.assertEqual(self.names(data["servers"]), ["db-01", "mail-01", "spare", "web-01"])
        self.assertIsNone(data["network"])

    def test_a_network_account_sees_the_devices_and_nothing_else(self):
        data = self.report_for(Principal(username="n", role=ROLE_VIEWER, domains=(), side="network"))
        self.assertIsNone(data["servers"])
        self.assertEqual(self.names(data["network"]), ["core-switch", "rack-ups"])

    def test_an_admin_sees_everything_including_what_has_left_the_inventory(self):
        data = self.report_for(Principal(username="a", role=ROLE_ADMIN, domains=()))
        self.assertIn("old-box", self.names(data["servers"]))
        self.assertEqual(len(self.names(data["network"])), 2)


# --- The card ----------------------------------------------------------------


class CardTests(unittest.TestCase):
    def setUp(self):
        patcher = inventory_patch()
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_month_with_something_in_every_section(self):
        card = monthly.build_card(august(link="https://unidash.example"), KOLKATA)
        self.assertIn("August 2026", card["card"]["title"])
        self.assertIn("1 Aug – 31 Aug", card["card"]["title"])
        self.assertEqual([s["title"] for s in card["slides"]], ["By domain", "Least available", "Network devices", ""])
        self.assertEqual(card["slides"][0]["data"][0], {"Apps": "99.8% · down 2h 0m · 2 outages"})
        self.assertEqual(card["slides"][1]["data"][0], {"web-01": "99.7% · down 2h 0m · 2 outages"})
        self.assertEqual(card["slides"][2]["data"][0], {"Switches": "100% · never down"})
        self.assertIn("across 5 servers in August 2026", card["text"])
        self.assertIn("down 3h 50m in all over 4 outages", card["text"])
        self.assertEqual([b["label"] for b in card["buttons"]], ["Open UniDash", "Availability"])

    def test_a_month_prometheus_only_partly_holds_says_so(self):
        short = {k: vector(*[(r["metric"], float(r["value"][1]) * 0.9) for r in v["data"]["result"]])
                 for k, v in ANSWERS.items()}
        data = august(query=FakeProm(short))
        self.assertIn("Prometheus holds", monthly.coverage_text(data))
        self.assertIn("of the month's 31 days", monthly.build_card(data, KOLKATA)["text"])
        self.assertEqual(monthly.coverage_text(august()), "")

    def test_the_plain_text_says_the_same_month(self):
        text = monthly.format_report(august(link="https://unidash.example"), KOLKATA)
        self.assertIn("• Apps: 99.8% · down 2h 0m · 2 outages", text)
        self.assertIn("• UPSs: 99.9% · down 30m · 1 outage", text)
        self.assertTrue(text.endswith("https://unidash.example/"))

    def test_the_command_line_prints_or_refuses_a_month(self):
        with mock.patch.object(prom, "query", FakeProm()), \
                mock.patch.object(digest, "local_zone", return_value=KOLKATA), \
                mock.patch.object(digest, "dashboard_url", return_value=None), \
                mock.patch("builtins.print") as printed:
            self.assertEqual(monthly.main(["--print", "--month", "2026-08"]), 0)
            self.assertIn("Monthly availability", printed.call_args.args[0])
            self.assertEqual(monthly.main(["--print", "--month", "2999-01"]), 1)
            self.assertIn("has not started yet", printed.call_args.args[0])

    def test_delivery_goes_by_the_digests_rules(self):
        with mock.patch.object(notify, "CLIQ_URL", ""), mock.patch.object(notify, "_post") as post:
            result = monthly.deliver(august())
        post.assert_not_called()
        self.assertEqual(result["reason"], "no-url")
        with mock.patch.object(notify, "CLIQ_URL", "https://cliq.example/hook"), \
                mock.patch.object(notify, "DRY_RUN", False), \
                mock.patch.object(notify, "_post", return_value=200) as post:
            self.assertEqual(monthly.deliver(august()), {"delivered": True, "status": 200})
        self.assertIn("Monthly availability", post.call_args.args[1]["card"]["title"])


# --- Once a month ------------------------------------------------------------


class OncePerMonthTests(unittest.TestCase):
    """The guard: a restart on the 1st must not post the month twice."""

    def setUp(self):
        db.execute("DELETE FROM app_state WHERE key IN ('monthly_report', 'digest')")
        self.addCleanup(db.execute, "DELETE FROM app_state WHERE key IN ('monthly_report', 'digest')")
        monthly._sent_here.clear()
        self.addCleanup(monthly._sent_here.clear)
        for target, value in (("DAY", "1"), ("TIME", "09:00")):
            patcher = mock.patch.object(monthly, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        for module, target, value in ((digest, "dashboard_url", None), (digest, "local_zone", KOLKATA)):
            patcher = mock.patch.object(module, target, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = inventory_patch()
        patcher.start()
        self.addCleanup(patcher.stop)
        self.sent = []

    def send(self, data, zone=None):
        self.sent.append(data)
        return {"delivered": True, "status": 200}

    def run_at(self, when, answers=ANSWERS):
        return monthly.run_once(when, query=FakeProm(answers), send=self.send)

    def test_it_goes_once_for_the_previous_month_and_a_restart_does_not_send_it_again(self):
        first = datetime(2026, 9, 1, 9, 2, tzinfo=KOLKATA)
        self.assertTrue(self.run_at(first))
        self.assertEqual(self.sent[0]["month"], "2026-08")
        stored = db.query("SELECT value FROM app_state WHERE key = 'monthly_report'")[0][0]
        self.assertEqual(stored["month"], "2026-08")
        # The process restarts: nothing in memory, only the database.
        monthly._sent_here.clear()
        self.assertFalse(self.run_at(first + timedelta(minutes=30)))
        self.assertEqual(len(self.sent), 1)
        # And on the 1st of October, September's.
        self.assertTrue(self.run_at(datetime(2026, 10, 1, 9, 1, tzinfo=KOLKATA)))
        self.assertEqual(self.sent[1]["month"], "2026-09")

    def test_the_first_is_the_first_in_tz(self):
        # 03:00 UTC on 1 September is 08:30 in Kolkata: not yet.
        self.assertFalse(self.run_at(datetime(2026, 9, 1, 3, 0, tzinfo=UTC)))
        # 03:31 UTC is 09:01 there, and August is Kolkata's August.
        self.assertTrue(self.run_at(datetime(2026, 9, 1, 3, 31, tzinfo=UTC)))
        self.assertEqual(self.sent[0]["start"], datetime(2026, 7, 31, 18, 30, tzinfo=UTC).timestamp())

    def test_nothing_goes_between_slots_or_a_day_late(self):
        self.assertFalse(self.run_at(datetime(2026, 9, 15, 12, 0, tzinfo=KOLKATA)))
        self.assertFalse(self.run_at(datetime(2026, 9, 2, 10, 0, tzinfo=KOLKATA)), "a day and an hour late")
        self.assertEqual(self.sent, [])

    def test_a_report_that_failed_is_not_marked_sent(self):
        first = datetime(2026, 9, 1, 9, 2, tzinfo=KOLKATA)
        with self.assertRaises(digest.DigestError):
            self.run_at(first, dict(ANSWERS, up={"status": "error", "error": "busy"}))
        self.assertEqual(db.query("SELECT value FROM app_state WHERE key = 'monthly_report'"), [])
        self.assertTrue(self.run_at(first + timedelta(minutes=15)))

    def test_nothing_goes_while_the_database_cannot_say_whether_it_did(self):
        with mock.patch.object(db, "query", side_effect=RuntimeError("connection refused")):
            self.assertFalse(self.run_at(datetime(2026, 9, 1, 9, 2, tzinfo=KOLKATA)))
        self.assertEqual(self.sent, [])

    def test_a_slot_the_database_could_not_record_is_not_sent_twice(self):
        first = datetime(2026, 9, 1, 9, 2, tzinfo=KOLKATA)
        with mock.patch.object(monthly, "_write_state", side_effect=RuntimeError("read-only")):
            self.assertTrue(self.run_at(first))
        self.assertFalse(self.run_at(first + timedelta(minutes=15)))
        self.assertEqual(len(self.sent), 1)

    def test_its_guard_is_its_own_and_not_the_digests(self):
        # A digest sent the same morning does not stand for the month's report...
        digest.save_state({"slot": datetime(2026, 9, 1, 9, 0, tzinfo=KOLKATA).timestamp()})
        self.addCleanup(digest._sent_here.clear)
        self.assertTrue(self.run_at(datetime(2026, 9, 1, 9, 2, tzinfo=KOLKATA)))
        # ...and the report does not touch the digest's row.
        stored = db.query("SELECT value FROM app_state WHERE key = 'digest'")[0][0]
        self.assertNotIn("month", stored)

    def test_the_timer_does_nothing_when_turned_off(self):
        with mock.patch.object(monthly, "ENABLED", False), mock.patch.object(monthly, "run_once") as run:
            monthly.forever(threading.Event())
        run.assert_not_called()


# --- Routes ------------------------------------------------------------------


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


class RouteTests(unittest.TestCase):
    """GET /api/reports/monthly for anyone signed in, narrowed; POST .../send for admins."""

    PASSWORD = "Monthly-Reader7!"

    @classmethod
    def setUpClass(cls):
        admin = client()
        admin.post("/api/auth/login", json={"username": "alice", "password": "wonderland"})
        admin.post("/api/users", json={"username": "monthly-viewer", "password": cls.PASSWORD,
                                       "role": ROLE_VIEWER, "all_domains": True})
        admin.post("/api/users", json={"username": "monthly-network", "password": cls.PASSWORD,
                                       "role": ROLE_VIEWER, "side": "network", "domains": []})

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.prom = FakeProm()
        for patcher in (inventory_patch(), mock.patch.object(prom, "query", self.prom),
                        mock.patch.object(digest, "local_zone", return_value=KOLKATA),
                        mock.patch.object(digest, "dashboard_url", return_value=None)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def signed_in(self, username, password=None):
        c = client()
        r = c.post("/api/auth/login", json={"username": username, "password": password or self.PASSWORD})
        self.assertEqual(r.status_code, 200, r.text)
        return c

    def test_signed_out_is_refused(self):
        self.assertEqual(client().get("/api/reports/monthly?month=2026-08").status_code, 401)
        self.assertEqual(self.prom.asked, [])

    def test_a_servers_viewer_gets_the_servers_it_may_see(self):
        r = self.signed_in("monthly-viewer").get("/api/reports/monthly?month=2026-08")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["month"], "2026-08")
        self.assertIsNone(body["network"])
        names = sorted(s["name"] for g in body["servers"]["groups"] for s in g["servers"])
        self.assertEqual(names, ["db-01", "mail-01", "spare", "web-01"])
        self.assertNotIn("link", body)

    def test_a_network_viewer_gets_the_devices(self):
        body = self.signed_in("monthly-network").get("/api/reports/monthly?month=2026-08").json()
        self.assertIsNone(body["servers"])
        self.assertEqual([g["name"] for g in body["network"]["groups"]], ["Switches", "UPSs"])

    def test_the_previous_month_by_default(self):
        body = self.signed_in("monthly-viewer").get("/api/reports/monthly").json()
        year, month = monthly.previous_month(datetime.now(KOLKATA))
        self.assertEqual(body["month"], f"{year:04d}-{month:02d}")

    def test_a_bad_or_future_month_is_a_400(self):
        viewer = self.signed_in("monthly-viewer")
        for month in ("2026-13", "last", "2999-01"):
            r = viewer.get(f"/api/reports/monthly?month={month}")
            self.assertEqual(r.status_code, 400, (month, r.text))

    def test_prometheus_not_answering_is_a_502(self):
        self.prom.answers = dict(ANSWERS, up={"status": "error", "error": "busy"})
        r = self.signed_in("monthly-viewer").get("/api/reports/monthly?month=2026-08")
        self.assertEqual(r.status_code, 502)
        self.assertIn("busy", r.json()["detail"])

    def test_send_now_is_for_admins_and_is_audited(self):
        with mock.patch.object(monthly, "deliver", return_value={"delivered": True, "status": 200, "card": {}}) as deliver:
            self.assertEqual(client().post("/api/reports/monthly/send").status_code, 401)
            self.assertEqual(self.signed_in("monthly-viewer").post("/api/reports/monthly/send").status_code, 403)
            deliver.assert_not_called()
            admin = self.signed_in("alice", "wonderland")
            with mock.patch.object(monthly.db, "audit") as audit:
                r = admin.post("/api/reports/monthly/send?month=2026-08")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"delivered": True, "status": 200})
        # Everything, not the admin's view of a side: both halves.
        sent = deliver.call_args.args[0]
        self.assertIsNotNone(sent["servers"])
        self.assertIsNotNone(sent["network"])
        audit.assert_called_once()
        self.assertEqual(audit.call_args.args[0], "monthly_report.sent")
        self.assertEqual(audit.call_args.kwargs["subject"], "2026-08")

    def test_an_unreadable_inventory_is_a_503_not_an_empty_month(self):
        with mock.patch.object(monthly, "_inventory", side_effect=RuntimeError("database down")), \
                self.assertLogs(monthly.log, "WARNING"):
            r = self.signed_in("monthly-viewer").get("/api/reports/monthly?month=2026-08")
        self.assertEqual(r.status_code, 503)
        self.assertEqual(r.json()["detail"], "The inventory cannot be read right now")

    def test_a_send_cliq_refuses_is_a_502_and_is_not_audited(self):
        admin = self.signed_in("alice", "wonderland")
        with mock.patch.object(monthly, "deliver", side_effect=monthly.DigestError("Cliq delivery failed: 500")), \
                mock.patch.object(monthly.db, "audit") as audit:
            r = admin.post("/api/reports/monthly/send?month=2026-08")
        self.assertEqual(r.status_code, 502)
        self.assertIn("Cliq delivery failed", r.json()["detail"])
        audit.assert_not_called()


if __name__ == "__main__":
    unittest.main()


class DailySummaryTests(unittest.TestCase):
    """The daily summary: what lets the report on the 1st cover the whole month
    while Prometheus keeps 30 days (monthly.record_days, _daily_rows)."""

    def setUp(self):
        db.execute("TRUNCATE availability_daily, availability_days")
        # And after: every other test here reads a month from Prometheus alone.
        self.addCleanup(db.execute, "TRUNCATE availability_daily, availability_days")
        self.asked = []

    def fake(self, per_day=2880, down=0):
        """Prometheus for one machine: `per_day` samples a whole day, scaled to the window asked."""
        def query(expr, at):
            window = int(expr.split("[")[1].split("s]")[0])
            self.asked.append((expr.split("(")[1].strip(), window, at))
            samples = per_day * window / 86400
            value = samples if "count_over_time" in expr else (samples - down if "sum_over_time" in expr else (1 if down else 0))
            return vector((L("web", "web-01"), value))
        return query

    def test_finished_days_are_recorded_once_and_today_is_not(self):
        now = datetime(2026, 9, 27, 12, 0, tzinfo=UTC)
        with mock.patch.object(digest, "local_zone", return_value=UTC):
            self.assertEqual(monthly.record_days(now, query=self.fake()), monthly.RECORD_BACK_DAYS)
            asked = len(self.asked)
            self.assertEqual(monthly.record_days(now, query=self.fake()), 0, "nothing asked twice")
        self.assertEqual(len(self.asked), asked)
        days = [r[0] for r in db.query("SELECT day FROM availability_days ORDER BY day")]
        self.assertEqual(days[-1].isoformat(), "2026-09-26", "yesterday, never today")
        self.assertEqual(db.query("SELECT samples FROM availability_daily WHERE day = '2026-09-26'"), [(2880.0,)])

    def test_a_day_prometheus_cannot_answer_for_stops_the_pass(self):
        now = datetime(2026, 9, 27, 12, 0, tzinfo=UTC)
        with mock.patch.object(digest, "local_zone", return_value=UTC):
            with self.assertRaises(digest.DigestError):
                monthly.record_days(now, query=lambda expr, at: {"status": "error", "error": "busy"})
        self.assertEqual(db.query("SELECT count(*) FROM availability_days")[0][0], 0)

    def test_the_summary_is_kept_32_days(self):
        db.execute("INSERT INTO availability_days (day) VALUES ('2026-08-20'), ('2026-08-27')")
        now = datetime(2026, 9, 27, 12, 0, tzinfo=UTC)
        with mock.patch.object(digest, "local_zone", return_value=UTC):
            monthly.record_days(now, query=self.fake())
        days = {r[0].isoformat() for r in db.query("SELECT day FROM availability_days")}
        self.assertNotIn("2026-08-20", days)
        self.assertIn("2026-08-27", days, "32 days back is kept")

    def test_on_the_1st_the_month_is_whole_from_the_summary_alone(self):
        # Every day of September recorded - the pass on the 30th reaches back
        # to the 1st, the one on the 1st adds the 30th - so on 1 October
        # nothing is asked of Prometheus, whose 30 days no longer reach it.
        with mock.patch.object(digest, "local_zone", return_value=UTC):
            monthly.record_days(datetime(2026, 9, 30, 23, 0, tzinfo=UTC), query=self.fake(down=60))
            monthly.record_days(datetime(2026, 10, 1, 9, 0, tzinfo=UTC), query=self.fake(down=60))
        self.asked.clear()
        with mock.patch.object(monthly, "_inventory", return_value=([srv("web", "web-01", domain="d1")], DOMAINS)):
            data = monthly.gather(2026, 9, query=self.fake(), now=datetime(2026, 10, 1, 9, 0, tzinfo=UTC), zone=UTC)
        self.assertEqual(self.asked, [], "the whole month came from the summary")
        self.assertTrue(data["complete"])
        self.assertEqual(data["recorded_seconds"], 30 * 86400)
        web = data["servers"]["groups"][0]["servers"][0]
        self.assertEqual(web["outages"], 30)
        self.assertEqual(web["down_seconds"], 30 * 60 * 30)

    def test_part_way_through_prometheus_answers_only_for_after_the_last_recorded_day(self):
        now = datetime(2026, 9, 27, 12, 0, tzinfo=UTC)
        with mock.patch.object(digest, "local_zone", return_value=UTC):
            monthly.record_days(now, query=self.fake())
        self.asked.clear()
        with mock.patch.object(monthly, "_inventory", return_value=([srv("web", "web-01", domain="d1")], DOMAINS)):
            data = monthly.gather(2026, 9, query=self.fake(), now=now, zone=UTC)
        self.assertEqual({w for _, w, _ in self.asked}, {12 * 3600}, "today so far, and no more")
        self.assertEqual(data["recorded_seconds"], 26 * 86400 + 12 * 3600)

    def test_an_unreadable_summary_leaves_the_whole_month_to_prometheus(self):
        start = datetime(2026, 9, 1, tzinfo=UTC)
        with mock.patch.object(monthly.db, "query", side_effect=RuntimeError("database down")):
            rows, cursor = monthly._daily_rows(start, start.timestamp() + 5 * 86400, UTC)
        self.assertEqual(rows, {"samples": [], "up": [], "outages": []})
        self.assertEqual(cursor, start.timestamp())


class InventoryTests(unittest.TestCase):
    def test_an_unreadable_inventory_fails_a_narrowed_report_and_not_the_card(self):
        from app.api import deps

        with mock.patch.object(deps.store, "list", side_effect=RuntimeError("database down")):
            with self.assertRaises(RuntimeError):
                monthly._inventory(strict=True)
            self.assertEqual(monthly._inventory(strict=False), ([], {}))


def stop_after(waits: int) -> mock.Mock:
    """A stop event that lets the loop wait `waits` times, then is set."""
    stop = mock.Mock()
    stop.wait.side_effect = [False] * waits + [True]
    stop.is_set.side_effect = lambda: stop.wait.call_count > waits
    return stop


class TimerTests(unittest.TestCase):
    def test_the_daily_summary_survives_a_failed_pass_and_tries_again_hourly(self):
        stop = stop_after(2)
        with mock.patch.object(monthly.db, "available", return_value=True), \
                mock.patch.object(monthly, "record_days", side_effect=[RuntimeError("busy"), 1]) as record, \
                self.assertLogs(monthly.log, "WARNING"):
            monthly.record_forever(stop)
        self.assertEqual(record.call_count, 2)
        self.assertEqual([c.args[0] for c in stop.wait.call_args_list],
                         [monthly.STARTUP_DELAY, monthly.RECORD_EVERY_SECONDS, monthly.RECORD_EVERY_SECONDS])

    def test_the_daily_summary_waits_for_the_database(self):
        stop = stop_after(1)
        with mock.patch.object(monthly.db, "available", return_value=False), \
                mock.patch.object(monthly, "record_days") as record:
            monthly.record_forever(stop)
        record.assert_not_called()

    def test_a_bad_schedule_turns_the_report_off_and_says_why(self):
        with mock.patch.object(monthly, "ENABLED", True), mock.patch.object(monthly, "DAY", "31"), \
                mock.patch.object(monthly, "run_once") as run, self.assertLogs(monthly.log, "ERROR") as logged:
            monthly.forever(threading.Event())
        run.assert_not_called()
        self.assertIn("monthly report off", logged.output[0])

    def test_it_sleeps_until_the_next_slot_and_a_failure_retries_sooner(self):
        stop = stop_after(2)
        with mock.patch.object(monthly, "ENABLED", True), mock.patch.object(monthly, "DAY", "1"), \
                mock.patch.object(monthly, "TIME", "09:00"), \
                mock.patch.object(digest, "local_zone", return_value=KOLKATA), \
                mock.patch.object(monthly, "run_once", side_effect=[False, RuntimeError("cliq down")]), \
                self.assertLogs(monthly.log, "WARNING"):
            monthly.forever(stop)
        waits = [c.args[0] for c in stop.wait.call_args_list]
        self.assertEqual(waits[0], monthly.STARTUP_DELAY)
        self.assertLessEqual(waits[1], 3600.0)
        self.assertEqual(waits[2], monthly.RETRY_SECONDS)

    def test_the_command_line_sends_and_says_whether_it_went(self):
        with mock.patch.object(monthly, "gather", return_value={}), \
                mock.patch.object(digest, "local_zone", return_value=KOLKATA), \
                mock.patch.object(digest, "dashboard_url", return_value=None), \
                mock.patch("builtins.print") as printed:
            with mock.patch.object(monthly, "deliver", return_value={"delivered": True}):
                self.assertEqual(monthly.main(["--now", "--month", "2026-08"]), 0)
            self.assertEqual(printed.call_args.args[0], "delivered")
            with mock.patch.object(monthly, "deliver", return_value={"delivered": False, "reason": "dry run"}):
                self.assertEqual(monthly.main(["--now"]), 0)
            self.assertEqual(printed.call_args.args[0], "not sent: dry run")
            with mock.patch.object(monthly, "deliver", side_effect=monthly.DigestError("Cliq refused it")):
                self.assertEqual(monthly.main(["--now"]), 1)
            self.assertEqual(printed.call_args.args[0], "monthly report: Cliq refused it")
