"""The backup scheduler (deploy/scheduler.py): when it runs things, and what it notices.

Three behaviours that each failed silently before:

* the schedule is read in a real time zone, so a daylight-saving change does
  not move the backup by an hour, and the week wraps where it should;
* a job missed while the host was off is caught up - once, and only when it
  is actually overdue, so an ordinary restart does not dump the database;
* a gap in the heartbeat is recorded as downtime, which is how the stack
  reports afterwards the hours in which it could not report anything.

No database and no Docker: jobs are replaced with tiny Python commands.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock
from zoneinfo import ZoneInfo

from tests import _env  # noqa: F401

DEPLOY = Path(__file__).resolve().parents[2] / "deploy"


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), DEPLOY / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


LONDON = ZoneInfo("Europe/London")
KOLKATA = ZoneInfo("Asia/Kolkata")
SUN = 6


class ScheduleTests(unittest.TestCase):
    def setUp(self):
        self.s = load("scheduler")

    def test_daily_later_today_or_tomorrow(self):
        now = datetime(2026, 9, 24, 1, 0, tzinfo=KOLKATA)
        self.assertEqual(self.s.next_daily(now, 2, 30), datetime(2026, 9, 24, 2, 30, tzinfo=KOLKATA))
        now = datetime(2026, 9, 24, 2, 30, tzinfo=KOLKATA)
        self.assertEqual(self.s.next_daily(now, 2, 30), datetime(2026, 9, 25, 2, 30, tzinfo=KOLKATA),
                         "exactly now is not later than now")

    def test_daily_wraps_the_month_and_the_year(self):
        now = datetime(2026, 12, 31, 23, 0, tzinfo=KOLKATA)
        self.assertEqual(self.s.next_daily(now, 2, 30), datetime(2027, 1, 1, 2, 30, tzinfo=KOLKATA))

    def test_daily_keeps_its_wall_clock_time_across_the_spring_change(self):
        # Europe/London goes from GMT to BST at 01:00 UTC on 29 March 2026.
        now = datetime(2026, 3, 28, 5, 0, tzinfo=LONDON)
        at = self.s.next_daily(now, 4, 0)
        self.assertEqual(at.astimezone(timezone.utc), datetime(2026, 3, 29, 3, 0, tzinfo=timezone.utc),
                         "04:00 BST is 03:00 UTC; a fixed offset taken on Saturday said 04:00 UTC")
        self.assertEqual(at.timestamp() - now.timestamp(), 22 * 3600, "the day is an hour short")

    def test_daily_keeps_its_wall_clock_time_across_the_autumn_change(self):
        now = datetime(2026, 10, 24, 5, 0, tzinfo=LONDON)
        at = self.s.next_daily(now, 4, 0)
        self.assertEqual(at.astimezone(timezone.utc), datetime(2026, 10, 25, 4, 0, tzinfo=timezone.utc))
        self.assertEqual(at.timestamp() - now.timestamp(), 24 * 3600,
                         "23 hours on the clock, 24 in fact: the day is an hour longer")

    def test_a_time_that_does_not_exist_that_day_still_runs_once(self):
        # 01:30 on 29 March 2026 does not exist in London; it must neither be
        # skipped nor run twice.
        now = datetime(2026, 3, 28, 12, 0, tzinfo=LONDON)
        at = self.s.next_daily(now, 1, 30)
        self.assertGreater(at.timestamp(), now.timestamp())
        self.assertLess(at.timestamp() - now.timestamp(), 24 * 3600)
        after = self.s.next_daily(at + timedelta(minutes=1), 1, 30)
        self.assertEqual(after.date(), datetime(2026, 3, 30).date())

    def test_weekly_wraps_the_week(self):
        sat_late = datetime(2026, 9, 26, 23, 59, tzinfo=KOLKATA)          # a Saturday
        self.assertEqual(self.s.next_weekly(sat_late, SUN, 4, 0), datetime(2026, 9, 27, 4, 0, tzinfo=KOLKATA))
        sun_early = datetime(2026, 9, 27, 3, 59, tzinfo=KOLKATA)
        self.assertEqual(self.s.next_weekly(sun_early, SUN, 4, 0), datetime(2026, 9, 27, 4, 0, tzinfo=KOLKATA))
        sun_after = datetime(2026, 9, 27, 4, 0, tzinfo=KOLKATA)
        self.assertEqual(self.s.next_weekly(sun_after, SUN, 4, 0), datetime(2026, 10, 4, 4, 0, tzinfo=KOLKATA))
        monday = datetime(2026, 9, 28, 10, 0, tzinfo=KOLKATA)
        self.assertEqual(self.s.next_weekly(monday, SUN, 4, 0), datetime(2026, 10, 4, 4, 0, tzinfo=KOLKATA))

    def test_monthly_is_the_first_such_weekday_of_the_month(self):
        # 26 September 2026 is a Saturday; September's first Sunday (the 6th)
        # has passed, so the next is October's, the 4th.
        now = datetime(2026, 9, 26, 12, 0, tzinfo=KOLKATA)
        self.assertEqual(self.s.next_monthly(now, SUN, 5, 0), datetime(2026, 10, 4, 5, 0, tzinfo=KOLKATA))
        just_before = datetime(2026, 10, 4, 4, 59, tzinfo=KOLKATA)
        self.assertEqual(self.s.next_monthly(just_before, SUN, 5, 0),
                         datetime(2026, 10, 4, 5, 0, tzinfo=KOLKATA))
        at = datetime(2026, 10, 4, 5, 0, tzinfo=KOLKATA)
        self.assertEqual(self.s.next_monthly(at, SUN, 5, 0), datetime(2026, 11, 1, 5, 0, tzinfo=KOLKATA),
                         "exactly then is not later than then: November's first Sunday is the 1st")

    def test_monthly_wraps_the_year_and_keeps_its_wall_clock_time(self):
        now = datetime(2026, 12, 10, 12, 0, tzinfo=KOLKATA)
        self.assertEqual(self.s.next_monthly(now, SUN, 5, 0), datetime(2027, 1, 3, 5, 0, tzinfo=KOLKATA))
        # Europe/London is on BST by April's first Sunday (5 April 2026).
        at = self.s.next_monthly(datetime(2026, 3, 20, 12, 0, tzinfo=LONDON), SUN, 5, 0)
        self.assertEqual(at.astimezone(timezone.utc), datetime(2026, 4, 5, 4, 0, tzinfo=timezone.utc))

    def test_weekly_across_the_autumn_change(self):
        now = datetime(2026, 10, 24, 5, 0, tzinfo=LONDON)                 # the Saturday before
        at = self.s.next_weekly(now, SUN, 4, 0)
        self.assertEqual(at.astimezone(timezone.utc), datetime(2026, 10, 25, 4, 0, tzinfo=timezone.utc))

    def test_the_zone_comes_from_tz_and_a_bad_one_stops_the_scheduler(self):
        with mock.patch.dict(os.environ, {"TZ": "Asia/Kolkata"}):
            self.assertEqual(str(self.s.local_zone()), "Asia/Kolkata")
        with mock.patch.dict(os.environ, {"TZ": "Mars/Olympus_Mons"}):
            with self.assertRaises(SystemExit):
                self.s.local_zone()
        with mock.patch.dict(os.environ, {"TZ": ""}):
            self.assertIsNotNone(self.s.local_zone())

    def test_settings_are_parsed_strictly(self):
        with mock.patch.dict(os.environ, {"UNIDASH_BACKUP_TIME": "25:00"}):
            with self.assertRaises(SystemExit):
                self.s.parse_hhmm("UNIDASH_BACKUP_TIME", "02:30")
        with mock.patch.dict(os.environ, {"UNIDASH_DRILL_DAY": "someday"}):
            with self.assertRaises(SystemExit):
                self.s.drill_weekday()
        with mock.patch.dict(os.environ, {"UNIDASH_REHEARSAL_DAY": "someday"}):
            with self.assertRaises(SystemExit):
                self.s.rehearsal_weekday()
        with mock.patch.dict(os.environ, {"UNIDASH_REHEARSAL_DAY": "Saturday"}):
            self.assertEqual(self.s.rehearsal_weekday(), 5)
        for raw, want in (("", 600), ("0", 0), ("120", 120), ("off", None)):
            with mock.patch.dict(os.environ, {"UNIDASH_CATCHUP_DELAY": raw}):
                self.assertEqual(self.s.catchup_delay(), want, raw)
        with mock.patch.dict(os.environ, {"UNIDASH_CATCHUP_DELAY": "-5"}):
            with self.assertRaises(SystemExit):
                self.s.catchup_delay()


class CatchUpTests(unittest.TestCase):
    def setUp(self):
        self.s = load("scheduler")
        self.now = datetime(2026, 9, 24, 12, 0, tzinfo=KOLKATA)
        self.ts = self.now.timestamp()
        self.schedule = {
            "backup": lambda now: self.s.next_daily(now, 2, 30),
            "drill": lambda now: self.s.next_weekly(now, SUN, 4, 0),
            "rehearsal": lambda now: self.s.next_monthly(now, SUN, 5, 0),
        }

    def plan(self, jobs, delay=600):
        return self.s.plan_start({"jobs": jobs}, self.now, self.schedule, delay)

    def test_a_fresh_install_catches_up_every_job_backup_first(self):
        due, catchup = self.plan({})
        self.assertEqual(catchup, {"backup", "drill", "rehearsal"})
        self.assertEqual(due["backup"], self.now + timedelta(seconds=600))
        self.assertEqual(self.s.JOBS, ("backup", "drill", "rehearsal"),
                         "the drill and the rehearsal must test the fresh backup")

    def test_a_recent_success_is_not_caught_up(self):
        jobs = {"backup": {"last_success": self.ts - 3600, "last_run": self.ts - 3600},
                "drill": {"last_success": self.ts - 3 * 86400, "last_run": self.ts - 3 * 86400},
                "rehearsal": {"last_success": self.ts - 20 * 86400, "last_run": self.ts - 20 * 86400}}
        due, catchup = self.plan(jobs)
        self.assertEqual(catchup, set())
        self.assertEqual(due["backup"], datetime(2026, 9, 25, 2, 30, tzinfo=KOLKATA))

    def test_a_host_off_over_the_drill_catches_the_drill_up(self):
        jobs = {"backup": {"last_success": self.ts - 3600, "last_run": self.ts - 3600},
                "drill": {"last_success": self.ts - 9 * 86400, "last_run": self.ts - 9 * 86400},
                "rehearsal": {"last_success": self.ts - 9 * 86400, "last_run": self.ts - 9 * 86400}}
        _, catchup = self.plan(jobs)
        self.assertEqual(catchup, {"drill"}, "nine days is overdue for a weekly job, not a monthly one")

    def test_a_host_off_over_the_first_sunday_catches_the_rehearsal_up(self):
        jobs = {"backup": {"last_success": self.ts - 3600, "last_run": self.ts - 3600},
                "drill": {"last_success": self.ts - 3 * 86400, "last_run": self.ts - 3 * 86400},
                "rehearsal": {"last_success": self.ts - 36 * 86400, "last_run": self.ts - 36 * 86400}}
        _, catchup = self.plan(jobs)
        self.assertEqual(catchup, {"rehearsal"})

    def test_a_job_attempted_within_the_hour_is_not_retried_on_restart(self):
        jobs = {"backup": {"last_success": self.ts - 5 * 86400, "last_failure": self.ts - 600,
                           "last_run": self.ts - 600}}
        self.assertFalse(self.s.overdue(jobs["backup"], "backup", self.ts))
        self.assertTrue(self.s.overdue(jobs["backup"], "backup", self.ts + 3600))

    def test_off_means_no_catch_up_and_a_near_schedule_wins(self):
        _, catchup = self.plan({}, delay=None)
        self.assertEqual(catchup, set())
        # The regular backup at 02:30 is sooner than a catch-up would be.
        early = datetime(2026, 9, 24, 2, 25, tzinfo=KOLKATA)
        due, catchup = self.s.plan_start({"jobs": {}}, early, self.schedule, 600)
        self.assertNotIn("backup", catchup)
        self.assertEqual(due["backup"], datetime(2026, 9, 24, 2, 30, tzinfo=KOLKATA))


class StatusFileTests(unittest.TestCase):
    def setUp(self):
        self.s = load("scheduler")
        self.dir = Path(tempfile.mkdtemp())
        self.s.STATUS_FILE = self.dir / "status.json"

    def status(self):
        return json.loads(self.s.STATUS_FILE.read_text(encoding="utf-8"))

    def test_a_gap_longer_than_five_minutes_is_recorded_as_downtime(self):
        now = time.time()
        status = {"jobs": {}, "heartbeat": now - 7200}
        gap = self.s.note_downtime(status, now, KOLKATA)
        self.assertEqual(gap["duration_seconds"], 7200)
        self.assertEqual(status["downtime"]["count"], 1)
        self.assertTrue(gap["start_local"].endswith("IST"), gap["start_local"])
        self.assertIsNone(self.s.note_downtime({"heartbeat": now - 120}, now, KOLKATA),
                          "a restart is not downtime")
        self.assertIsNone(self.s.note_downtime({}, now, KOLKATA), "no heartbeat yet, no gap")

    def test_the_history_is_bounded(self):
        status = {"jobs": {}}
        now = 1_000_000.0
        for i in range(15):
            status["heartbeat"] = now + i * 10_000
            self.s.note_downtime(status, now + i * 10_000 + 1000, timezone.utc)
        self.assertEqual(len(status["downtime"]["recent"]), self.s.DOWNTIME_HISTORY)
        self.assertEqual(status["downtime"]["count"], 15)

    def test_beat_notes_the_gap_and_refreshes_the_heartbeat(self):
        self.s.STATUS_FILE.write_text(json.dumps({"jobs": {}, "heartbeat": time.time() - 3600}),
                                      encoding="utf-8")
        with mock.patch.object(self.s, "emit") as emitted:
            self.s.beat(timezone.utc)
        got = self.status()
        self.assertLess(time.time() - got["heartbeat"], 5)
        self.assertEqual(got["downtime"]["count"], 1)
        self.assertEqual(emitted.call_args.kwargs["event"], "downtime")

    def fake(self, code: str):
        return mock.patch.object(self.s, "command",
                                 return_value=[sys.executable, "-c", code])

    def test_a_job_is_recorded_and_a_run_by_hand_does_not_touch_the_heartbeat(self):
        self.s.STATUS_FILE.write_text(json.dumps({"jobs": {}, "heartbeat": 123.0}), encoding="utf-8")
        with self.fake("pass"), mock.patch.object(self.s, "emit"):
            self.assertEqual(self.s.run_job("backup", interactive=True), 0)
        got = self.status()
        self.assertEqual(got["heartbeat"], 123.0, "--run-now must not make a dead loop look alive")
        self.assertEqual(got["jobs"]["backup"]["last_exit_code"], 0)
        self.assertIsNotNone(got["jobs"]["backup"]["last_success"])

    def test_a_failure_is_recorded_with_its_output(self):
        with self.fake("import sys; print('share gone', file=sys.stderr); sys.exit(3)"), \
                mock.patch.object(self.s, "emit") as emitted:
            self.assertEqual(self.s.run_job("backup", next_run=42.0), 3)
        record = self.status()["jobs"]["backup"]
        self.assertEqual(record["last_exit_code"], 3)
        self.assertIsNone(record["last_success"])
        self.assertEqual(record["next_run"], 42.0)
        self.assertIn("share gone", emitted.call_args.kwargs["output"])

    def test_a_long_job_keeps_the_heart_beating_and_a_stuck_one_is_killed(self):
        ticks = []
        with self.fake("import time; time.sleep(1.2)"), mock.patch.object(self.s, "emit"), \
                mock.patch.object(self.s, "TICK_SECONDS", 0.3):
            self.assertEqual(self.s.run_job("drill", on_tick=lambda: ticks.append(1)), 0)
        self.assertGreaterEqual(len(ticks), 2, "the heartbeat must go on while a job runs")
        with self.fake("import time; time.sleep(30)"), mock.patch.object(self.s, "emit"), \
                mock.patch.object(self.s, "TICK_SECONDS", 0.2), \
                mock.patch.object(self.s, "JOB_TIMEOUT_SECONDS", 0.5):
            self.assertEqual(self.s.run_job("drill"), 124)

    def fake_backup(self, dump_bytes: int, exit_code: int = 0, extra: dict | None = None):
        """A backup that writes a verified run with a dump of `dump_bytes` (and
        whatever else `extra` puts in its manifest), then exits."""
        root = self.dir / "backups"
        root.mkdir(exist_ok=True)
        code = (
            "import datetime, json, pathlib, sys, time\n"
            f"root = pathlib.Path({str(root)!r})\n"
            "while True:\n"
            "    name = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H%M%SZ')\n"
            "    if not (root / name).exists():\n"
            "        break\n"
            "    time.sleep(0.2)\n"
            "run = root / name\n"
            "run.mkdir()\n"
            f"(run / 'database.dump').write_bytes(b'x' * {dump_bytes})\n"
            f"manifest = {{'verified': True, 'database': {{'file': 'database.dump', 'bytes': {dump_bytes}}}}}\n"
            f"manifest.update({extra or {}!r})\n"
            "(run / 'manifest.json').write_text(json.dumps(manifest))\n"
            f"sys.exit({exit_code})\n"
        )
        return mock.patch.multiple(self.s, BACKUP_DIR=str(root),
                                   command=mock.Mock(return_value=[sys.executable, "-c", code]))

    def test_a_good_backup_records_its_sizes_and_the_dump_size_before(self):
        with self.fake_backup(5000), mock.patch.object(self.s, "emit"):
            self.assertEqual(self.s.run_job("backup"), 0)
        first = self.status()["jobs"]["backup"]
        self.assertEqual(first["last_database_bytes"], 5000)
        self.assertGreater(first["last_size_bytes"], 5000, "the whole run: dump and manifest")
        self.assertNotIn("previous_database_bytes", first, "nothing before the first")

        # Exit 3 (only the share copy failed) still leaves a good local run.
        with self.fake_backup(2000, exit_code=3), mock.patch.object(self.s, "emit"):
            self.assertEqual(self.s.run_job("backup"), 3)
        second = self.status()["jobs"]["backup"]
        self.assertEqual((second["last_database_bytes"], second["previous_database_bytes"]), (2000, 5000))

        # A failed backup measures nothing and moves nothing: the pair still
        # describes the last two good runs.
        with self.fake_backup(10, exit_code=1), mock.patch.object(self.s, "emit"):
            self.assertEqual(self.s.run_job("backup"), 1)
        third = self.status()["jobs"]["backup"]
        self.assertEqual((third["last_database_bytes"], third["previous_database_bytes"]), (2000, 5000))

    def test_the_history_is_recorded_after_every_good_run_missing_or_not(self):
        whole = {"prometheus": {"ok": True, "file": "prometheus.tar.gz", "bytes": 7000, "blocks": 3},
                 "alertmanager": {"ok": True, "files": []}}
        with self.fake_backup(5000, extra=whole), mock.patch.object(self.s, "emit"):
            self.assertEqual(self.s.run_job("backup"), 0)
        record = self.status()["jobs"]["backup"]
        self.assertEqual((record["last_tsdb_ok"], record["last_tsdb_bytes"], record["last_tsdb_error"]),
                         (True, 7000, None))
        self.assertTrue(record["last_alertmanager_ok"])

        # Prometheus down: the backup is still good (exit 0) and says what it lacks.
        partial = {"prometheus": {"ok": False, "file": None,
                                  "error": "Prometheus at http://prometheus:9090 did not answer"},
                   "alertmanager": {"ok": False, "files": [], "error": "/alertmanager-data is not there"}}
        with self.fake_backup(5000, extra=partial), mock.patch.object(self.s, "emit"):
            self.assertEqual(self.s.run_job("backup"), 0)
        record = self.status()["jobs"]["backup"]
        self.assertFalse(record["last_tsdb_ok"])
        self.assertIsNone(record["last_tsdb_bytes"])
        self.assertIn("did not answer", record["last_tsdb_error"])
        self.assertFalse(record["last_alertmanager_ok"])
        self.assertIn("not there", record["last_alertmanager_error"])

    def test_a_run_not_asked_for_its_history_records_none(self):
        with self.fake_backup(5000, extra={"prometheus": None, "alertmanager": None}), \
                mock.patch.object(self.s, "emit"):
            self.assertEqual(self.s.run_job("backup"), 0)
        record = self.status()["jobs"]["backup"]
        for key in ("last_tsdb_ok", "last_tsdb_bytes", "last_alertmanager_ok"):
            self.assertNotIn(key, record, "a checkout without the volumes is not a backup that lost them")

    def test_a_failure_keeps_its_reason_with_passwords_hidden_and_a_success_clears_it(self):
        code = ("import sys; print('pg_dump failed: postgresql://app:hunter2@db/unidash refused', "
                "file=sys.stderr); sys.exit(1)")
        with self.fake(code), mock.patch.object(self.s, "emit"):
            self.assertEqual(self.s.run_job("backup"), 1)
        reason = self.status()["jobs"]["backup"]["last_reason"]
        self.assertIn("pg_dump failed", reason)
        self.assertIn("app:***@db", reason)
        self.assertNotIn("hunter2", reason)
        with self.fake("pass"), mock.patch.object(self.s, "emit"):
            self.assertEqual(self.s.run_job("backup"), 0)
        self.assertIsNone(self.status()["jobs"]["backup"]["last_reason"])

    def test_the_rehearsals_reason_is_its_logged_verdict_even_run_by_hand(self):
        root = self.dir / "backups"
        root.mkdir()
        (root / "restore-rehearsals.log").write_text(
            json.dumps({"ok": True}) + "\n" + json.dumps({"ok": False, "reason": "the accounts differ"}) + "\n",
            encoding="utf-8")
        with self.fake("import sys; sys.exit(1)"), mock.patch.object(self.s, "BACKUP_DIR", str(root)), \
                mock.patch.object(self.s, "emit"):
            self.assertEqual(self.s.run_job("rehearsal", interactive=True), 1)
        self.assertEqual(self.status()["jobs"]["rehearsal"]["last_reason"], "the accounts differ")

    def test_a_backup_that_left_no_run_records_no_size(self):
        (self.dir / "backups").mkdir()
        with self.fake("pass"), mock.patch.object(self.s, "BACKUP_DIR", str(self.dir / "backups")), \
                mock.patch.object(self.s, "emit"):
            self.assertEqual(self.s.run_job("backup"), 0)
        self.assertNotIn("last_database_bytes", self.status()["jobs"]["backup"])

    def test_a_job_that_cannot_start_is_a_failure_not_a_crash(self):
        with mock.patch.object(self.s, "command", return_value=[str(self.dir / "missing-binary")]), \
                mock.patch.object(self.s, "emit"):
            self.assertEqual(self.s.run_job("backup"), 127)

    def test_the_commands_are_the_sibling_scripts(self):
        backup = self.s.command("backup", quiet=True)
        self.assertTrue(backup[1].endswith("backup.py"))
        self.assertIn("--quiet", backup)
        # The whole retention policy, not only the daily count.
        for flag, value in (("--keep", "7"), ("--keep-weekly", "0"), ("--keep-monthly", "0"),
                            ("--max-age-days", "7")):
            self.assertEqual(backup[backup.index(flag) + 1], value, flag)
        self.assertEqual(backup[backup.index("--keep-tsdb") + 1], "3")
        self.assertTrue(self.s.command("drill", quiet=False)[1].endswith("restore-drill.py"))
        rehearsal = self.s.command("rehearsal", quiet=True)
        self.assertTrue(rehearsal[1].endswith("restore-rehearsal.py"))
        self.assertEqual(rehearsal[rehearsal.index("--backups") + 1], self.s.BACKUP_DIR)
        with self.assertRaises(ValueError):
            self.s.command("vacuum", quiet=True)


class LoopTests(unittest.TestCase):
    """The loop once through: start, catch up, skip what was done by hand, stop."""

    def setUp(self):
        self.s = load("scheduler")
        self.dir = Path(tempfile.mkdtemp())
        self.s.STATUS_FILE = self.dir / "status.json"

    def run_loop(self, status, env, ran):
        self.s.STATUS_FILE.write_text(json.dumps(status), encoding="utf-8")

        def fake_run(job, next_run=None, interactive=False, on_tick=None):
            ran.append(job)
            return 0

        waits = []

        def fake_wait(_seconds):
            waits.append(1)
            if len(waits) >= 2:
                self.s.stop.set()

        self.s.stop.clear()
        with mock.patch.dict(os.environ, env), \
                mock.patch.object(self.s, "run_job", side_effect=fake_run), \
                mock.patch.object(self.s.stop, "wait", side_effect=fake_wait), \
                mock.patch.object(self.s.signal, "signal"), \
                mock.patch.object(self.s, "emit") as emitted:
            self.assertEqual(self.s.loop(), 0)
        return emitted

    def test_after_a_long_outage_it_records_the_gap_and_catches_up(self):
        ran = []
        emitted = self.run_loop({"jobs": {}, "heartbeat": time.time() - 3 * 86400},
                                {"UNIDASH_CATCHUP_DELAY": "0", "TZ": "UTC"}, ran)
        self.assertEqual(ran[:3], ["backup", "drill", "rehearsal"])
        status = json.loads(self.s.STATUS_FILE.read_text(encoding="utf-8"))
        self.assertEqual(status["downtime"]["count"], 1)
        self.assertGreater(status["downtime"]["last"]["duration_seconds"], 2 * 86400)
        events = [c.kwargs.get("event") for c in emitted.call_args_list]
        self.assertIn("downtime", events)

    def test_a_catch_up_is_skipped_when_it_was_done_by_hand_meanwhile(self):
        ran = []
        now = time.time()
        # Overdue at start by the plan, but the file says it ran a minute ago:
        # that is what the re-check just before running sees.
        with mock.patch.object(self.s, "plan_start", wraps=self.s.plan_start) as plan:
            plan.side_effect = lambda status, now_dt, schedule, delay: (
                {"backup": now_dt, "drill": now_dt + timedelta(days=3),
                 "rehearsal": now_dt + timedelta(days=20)}, {"backup"})
            emitted = self.run_loop(
                {"jobs": {"backup": {"last_run": now - 60, "last_success": now - 60}},
                 "heartbeat": now - 30},
                {"UNIDASH_CATCHUP_DELAY": "0", "TZ": "UTC"}, ran)
        self.assertEqual(ran, [])
        events = [c.kwargs.get("event") for c in emitted.call_args_list]
        self.assertIn("catch-up-skipped", events)
        self.assertNotIn("downtime", events)


class FakeQueue:
    def __init__(self, rows, prune_error=None):
        self.rows, self.finished, self.prune_error = list(rows), [], prune_error

    def claim(self):
        return self.rows.pop(0) if self.rows else None

    def finish(self, req_id, ok, result):
        self.finished.append((req_id, ok, result))

    def prune(self, days):
        if self.prune_error:
            raise self.prune_error


class RequestEdgeTests(unittest.TestCase):
    def setUp(self):
        self.s = load("scheduler")
        self.dir = Path(tempfile.mkdtemp())
        self.s.STATUS_FILE = self.dir / "status.json"
        self.s.BACKUP_DIR = str(self.dir / "backups")

    def test_every_request_is_answered_even_unknown_or_failing_ones(self):
        queue = FakeQueue([(1, "delete_failed", None, "a"), (2, "vacuum", None, "a"),
                           (3, "backup", None, "a")], prune_error=OSError("db gone"))
        with mock.patch.object(self.s, "_requests", return_value=queue),                 mock.patch.object(self.s, "run_job", side_effect=RuntimeError("no python")),                 mock.patch.object(self.s, "emit") as emitted:
            while self.s.serve_request():
                pass
        self.assertEqual(queue.finished, [(1, True, "deleted 0 failed run(s)"),
                                          (2, False, "unknown request 'vacuum'"),
                                          (3, False, "failed: no python")])
        events = [c.kwargs.get("event") for c in emitted.call_args_list]
        self.assertEqual(events.count("request-prune-failed"), 3)
        self.assertEqual(json.loads(self.s.STATUS_FILE.read_text(encoding="utf-8"))["backups"]["runs"], [])

    def test_an_inventory_that_fails_is_said_and_the_status_left_alone(self):
        with mock.patch.object(self.s, "backup_inventory", side_effect=OSError("share gone")),                 mock.patch.object(self.s, "emit") as emitted:
            self.s.publish_inventory()
        self.assertEqual(emitted.call_args.kwargs, {"event": "inventory-failed", "error": "share gone"})
        self.assertFalse(self.s.STATUS_FILE.exists())

    def test_requests_are_served_until_the_time_is_up_and_a_failed_poll_is_survived(self):
        polls = mock.Mock(side_effect=[True, RuntimeError("db down"), False])
        self.s.stop.clear()
        with mock.patch.object(self.s, "serve_request", polls),                 mock.patch.object(self.s.stop, "wait", side_effect=lambda t: polls.call_count >= 3 and self.s.stop.set()),                 mock.patch.object(self.s, "emit") as emitted:
            self.s.serve_requests_for(60)
        self.assertEqual(polls.call_count, 3)
        self.assertEqual(emitted.call_args_list[0].kwargs, {"event": "request-poll-failed", "error": "db down"})

    def test_a_status_file_that_cannot_be_written_is_said_not_raised(self):
        (self.dir / "a-file").write_text("", encoding="utf-8")
        self.s.STATUS_FILE = self.dir / "a-file" / "status.json"
        with mock.patch.object(self.s, "emit") as emitted:
            self.s.save_status({"jobs": {}})
        self.assertEqual(emitted.call_args.kwargs["event"], "status-write-failed")

    def test_show_prints_the_status_and_run_now_runs_one_job(self):
        self.s.STATUS_FILE.write_text(json.dumps({"jobs": {"backup": {"last_run": 1}}}), encoding="utf-8")
        with mock.patch.object(sys, "argv", ["scheduler.py", "--show"]), mock.patch("builtins.print") as out:
            self.assertEqual(self.s.main(), 0)
        self.assertEqual(json.loads(out.call_args.args[0])["jobs"]["backup"]["last_run"], 1)
        with mock.patch.object(sys, "argv", ["scheduler.py", "--run-now", "drill"]),                 mock.patch.object(self.s, "run_job", return_value=4) as run:
            self.assertEqual(self.s.main(), 4)
        run.assert_called_once_with("drill", interactive=True)
        with mock.patch.object(sys, "argv", ["scheduler.py"]), mock.patch.object(self.s, "loop", return_value=0):
            self.assertEqual(self.s.main(), 0)


if __name__ == "__main__":
    unittest.main()
