"""How long backups are kept (deploy/backup.py, `retained` and `prune`).

Fourteen verified runs used to be all there was: a problem noticed on the
fifteenth day had nothing left to go back to. Retention is now
grandfather-father-son - the newest 14, plus the newest run of each of the 8
most recent weeks and of the 6 most recent months that have one - on the
local volume and on the share alike. Failed runs keep their own rule: kept for
a few days to diagnose, then deleted, and never counted toward any of it.

Runs are directories with a manifest saying `verified`, which is all prune
reads; no database and no pg_dump.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock
from zoneinfo import ZoneInfo

from tests import _env  # noqa: F401
from tests.test_backup_settings import load

NOW = datetime(2026, 9, 26, 21, 0, tzinfo=timezone.utc)


def stamp(at: datetime) -> str:
    return at.strftime("%Y-%m-%dT%H%M%SZ")


class RetentionTests(unittest.TestCase):
    def setUp(self):
        self.backup = load("backup")
        # The periods are the local zone's (TZ); these read them in UTC, so
        # the answers below do not depend on the machine running the suite.
        patcher = mock.patch.dict(os.environ, {"TZ": "UTC"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_weeks_and_months_are_the_local_zones(self):
        """02:30 IST on the 1st is 21:00 UTC on the last day of the month
        before: read in UTC, the first run of October was September's newest."""
        runs = [Path(stamp(datetime(2026, 9, 30, 21, 0, tzinfo=timezone.utc))),   # 1 Oct 02:30 IST
                Path(stamp(datetime(2026, 9, 29, 21, 0, tzinfo=timezone.utc))),   # 30 Sep 02:30 IST
                Path(stamp(datetime(2026, 8, 31, 21, 0, tzinfo=timezone.utc)))]   # 1 Sep 02:30 IST
        now = datetime(2026, 10, 1, 0, 0, tzinfo=timezone.utc)
        ist = self.backup.retained(runs, 1, 0, 3, max_age_days=92, now=now, zone=ZoneInfo("Asia/Kolkata"))
        self.assertEqual(ist, {runs[0].name, runs[1].name}, "October's run, and September's newest")
        utc = self.backup.retained(runs, 1, 0, 3, max_age_days=92, now=now, zone=timezone.utc)
        self.assertEqual(utc, {runs[0].name, runs[2].name},
                         "in UTC October's run stood for September, and 1 September for August")
        with mock.patch.dict(os.environ, {"TZ": "Asia/Kolkata"}):
            self.assertEqual(self.backup.retained(runs, 1, 0, 3, max_age_days=92, now=now), ist, "TZ is the default")
        with mock.patch.dict(os.environ, {"TZ": "Not/AZone"}):
            self.assertEqual(self.backup.local_zone(), timezone.utc)

    def nightly(self, days: int, start: datetime = NOW) -> list[Path]:
        """One run a night for `days` nights, newest first, as prune sees them."""
        return [Path(stamp(start - timedelta(days=i))) for i in range(days)]

    def test_the_newest_fourteen_then_one_a_week_then_one_a_month(self):
        good = self.nightly(400)
        kept = self.backup.retained(good, 14, 8, 4, max_age_days=92, now=NOW)
        self.assertTrue({r.name for r in good[:14]} <= kept, "the dailies are all there")
        weeks = {self.backup.run_started(Path(n)).isocalendar()[:2] for n in kept}
        months = {(self.backup.run_started(Path(n)).year, self.backup.run_started(Path(n)).month)
                  for n in kept}
        self.assertGreaterEqual(len(weeks), 8, "eight weeks reached (the months add more)")
        self.assertEqual(len(months), 4, "this month and three back, and no fifth")
        # Each week and month is represented by its NEWEST run: 30 June is the
        # last night of June, three months back from September - 88 days, inside
        # the 92-day limit.
        self.assertEqual(min(kept), stamp(datetime(2026, 6, 30, 21, 0, tzinfo=timezone.utc)))
        self.assertLessEqual(len(kept), 22, "overlapping periods are not counted twice")

    def test_the_age_limit_cuts_what_the_counts_would_keep(self):
        # Six months by count, but nothing past 92 days: the limit wins.
        good = self.nightly(400)
        kept = self.backup.retained(good, 14, 8, 6, max_age_days=92, now=NOW)
        oldest = min(self.backup.run_started(Path(n)) for n in kept)
        self.assertLessEqual((NOW - oldest).days, 92)
        self.assertNotIn(stamp(datetime(2026, 5, 31, 21, 0, tzinfo=timezone.utc)), kept)

    def test_zero_weekly_and_monthly_is_the_old_fourteen(self):
        good = self.nightly(60)
        self.assertEqual(self.backup.retained(good, 14, 0, 0, max_age_days=0), {r.name for r in good[:14]})

    def test_a_gap_does_not_spend_the_weekly_window(self):
        """Weeks without a run are not counted: a host off for five weeks
        still keeps eight weeks' worth of runs, reaching further back."""
        recent = self.nightly(7)
        older = self.nightly(90, start=NOW - timedelta(days=7 + 35))
        # now=NOW: the age limit reads the clock otherwise, and once the real
        # date was 92 days past the oldest of these, it cut a week.
        kept = self.backup.retained(recent + older, 1, 8, 0, max_age_days=92, now=NOW)
        weeks = {self.backup.run_started(Path(n)).isocalendar()[:2] for n in kept}
        self.assertEqual(len(weeks), 8)
        self.assertTrue(all(self.backup.run_started(Path(n)) > NOW - timedelta(days=7 + 35 + 8 * 7)
                            for n in kept))

    def test_several_runs_a_day_keep_the_newest_of_the_week(self):
        good = [Path(stamp(NOW - timedelta(hours=6 * i))) for i in range(4 * 30)]
        kept = self.backup.retained(good, 2, 3, 0)
        for name in kept - {r.name for r in good[:2]}:
            at = self.backup.run_started(Path(name))
            same_week = [r for r in good
                         if self.backup.run_started(r).isocalendar()[:2] == at.isocalendar()[:2]]
            self.assertEqual(name, same_week[0].name, "the newest of its week")


class PruneTests(unittest.TestCase):
    def setUp(self):
        self.backup = load("backup")
        self.root = Path(tempfile.mkdtemp())

    def make(self, at: datetime, verified: bool = True) -> Path:
        run = self.root / stamp(at)
        run.mkdir()
        if verified:
            (run / "manifest.json").write_text(json.dumps({"verified": True}), encoding="utf-8")
        return run

    def names(self) -> set[str]:
        return {p.name for p in self.root.iterdir() if p.is_dir()}

    def test_prune_removes_exactly_what_the_retention_does_not_keep(self):
        # Nightly runs ending yesterday, so the failed-run rule sees real ages.
        today = datetime.now(timezone.utc).replace(hour=21, minute=0, second=0, microsecond=0)
        runs = [self.make(today - timedelta(days=i + 1)) for i in range(200)]
        expected = self.backup.retained(sorted(runs, reverse=True), 14, 8, 4, max_age_days=92)
        self.backup.prune(self.root, 14, 7, True, keep_weekly=8, keep_monthly=4, max_age_days=92)
        self.assertEqual(self.names(), expected)

    def test_nothing_older_than_three_months_is_kept(self):
        # A run every night for 200 days: what is left reaches back no further
        # than 92 days, and still holds one run a month inside that.
        today = datetime.now(timezone.utc).replace(microsecond=0)
        for i in range(200):
            self.make(today - timedelta(days=i + 1))
        self.backup.prune(self.root, 14, 7, True, keep_weekly=8, keep_monthly=4, max_age_days=92)
        ages = sorted((today - self.backup.run_started(self.root / n)).days for n in self.names())
        self.assertLessEqual(ages[-1], 92, ages)
        self.assertGreaterEqual(ages[-1], 58, "the oldest monthly run is two to three months back")
        self.assertLessEqual(len(ages), 26)

    def test_the_newest_run_survives_the_age_limit(self):
        # A host that was off for half a year: its only runs are old, and the
        # last good one must still be there when it comes back.
        today = datetime.now(timezone.utc).replace(microsecond=0)
        runs = [self.make(today - timedelta(days=d)) for d in (180, 200, 230)]
        self.backup.prune(self.root, 14, 7, True)
        self.assertEqual(self.names(), {runs[0].name})

    def test_no_age_limit_when_it_is_zero(self):
        today = datetime.now(timezone.utc).replace(microsecond=0)
        runs = [self.make(today - timedelta(days=d)) for d in (1, 150)]
        self.backup.prune(self.root, 14, 7, True, max_age_days=0)
        self.assertEqual(self.names(), {r.name for r in runs})

    def test_failed_runs_count_toward_nothing_and_age_out_as_before(self):
        today = datetime.now(timezone.utc).replace(microsecond=0)
        # A week apart, so each is in an ISO week of its own.
        good = [self.make(today - timedelta(days=30 + 7 * i)) for i in range(3)]
        # Two newer weeks hold only failed runs. Were they counted, they would
        # be the two kept weeks and the second good run would go.
        failed_old = self.make(today - timedelta(days=10), verified=False)
        failed_new = self.make(today - timedelta(days=2), verified=False)
        self.backup.prune(self.root, 1, 7, True, keep_weekly=2, keep_monthly=0, max_age_days=92)
        left = self.names()
        self.assertIn(good[0].name, left, "the newest verified run survives")
        self.assertIn(good[1].name, left, "weeks with only failed runs are not counted")
        self.assertNotIn(good[2].name, left)
        self.assertNotIn(failed_old.name, left, "a failed run older than failed_days goes")
        self.assertIn(failed_new.name, left, "a recent failed run stays, to diagnose")

    def test_the_share_is_pruned_with_the_same_policy(self):
        share = Path(tempfile.mkdtemp())
        (share / self.backup.SHARE_MARKER).write_text("", encoding="utf-8")
        # Saturday 26 September less 42 and 43 days is one ISO week; less 77
        # and 78, another.
        old = [share / stamp(NOW - timedelta(days=d)) for d in (42, 43, 77, 78, 400)]
        for run in old:
            run.mkdir()
            (run / "manifest.json").write_text(json.dumps({"verified": True}), encoding="utf-8")
        data = Path(tempfile.mkdtemp())
        (data / "servers.json").write_text("[]", encoding="utf-8")
        with mock.patch.object(self.backup, "database_url", return_value=None):
            code = self.backup.run_backup(self.root, 1, True, data, copy_to=share,
                                          keep_weekly=3, keep_monthly=0,
                                          # The runs are dated from NOW but the
                                          # new one from the clock; the age
                                          # limit is not under test here.
                                          max_age_days=0)
        self.assertEqual(code, 0)
        left = {p.name for p in share.iterdir() if p.is_dir()}
        # The new run (daily), then the newest of the next two weeks that have
        # one: day 42 and day 77. Their older neighbours and day 400 go.
        self.assertEqual(len(left), 3, left)
        self.assertIn(old[0].name, left)
        self.assertIn(old[2].name, left)
        self.assertNotIn(old[4].name, left)

    def test_the_command_line_takes_the_weekly_and_monthly_counts(self):
        data = Path(tempfile.mkdtemp())
        (data / "servers.json").write_text("[]", encoding="utf-8")
        argv = ["backup.py", "--out", str(self.root), "--data-dir", str(data), "--quiet", "--max-age-days", "0",
                "--keep", "2", "--keep-weekly", "0", "--keep-monthly", "0"]
        for d in (40, 41, 42):
            self.make(NOW - timedelta(days=d))
        with mock.patch.object(sys, "argv", argv), \
                mock.patch.object(self.backup, "database_url", return_value=None):
            self.assertEqual(self.backup.main(), 0)
        self.assertEqual(len(self.names()), 2, "0 and 0 is the old count-only retention")
        with mock.patch.object(sys, "argv", [*argv[:-4], "--keep-weekly", "-1"]), \
                self.assertRaises(SystemExit):
            self.backup.main()


if __name__ == "__main__":
    unittest.main()
