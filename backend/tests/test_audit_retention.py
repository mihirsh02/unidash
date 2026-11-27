"""The audit log has a retention window now - the one table that used to grow forever.

Two halves. `db.prune_audit` is the deletion, and what matters about it is the
edge: a row exactly inside the window stays, a row outside it goes, and a
retention of zero deletes nothing at all rather than everything. The timer in
main.py is the schedule, and what matters about it is what every other timer
here is held to (test_main_workers): it survives a failure, it does nothing
while the database is down, and it says what it did.
"""

from __future__ import annotations

import threading
import unittest
from unittest import mock

from tests import _env

from app import main
from app.db import db


def _count() -> int:
    return db.query("SELECT count(*) FROM audit_log")[0][0]


def _backdate(action: str, days: int) -> None:
    """Move every row with this action `days` into the past."""
    db.execute(
        "UPDATE audit_log SET at = now() - make_interval(days => %s) WHERE action = %s",
        (days, action),
    )


class PruneTests(unittest.TestCase):
    def setUp(self):
        db.execute("TRUNCATE audit_log RESTART IDENTITY")
        db.audit("keep.recent", actor="t", subject="a")
        db.audit("keep.edge", actor="t", subject="b")
        db.audit("drop.old", actor="t", subject="c")
        db.audit("drop.ancient", actor="t", subject="d")
        _backdate("keep.edge", 89)
        _backdate("drop.old", 91)
        _backdate("drop.ancient", 400)

    def tearDown(self):
        _env.reset_database()

    def test_rows_past_the_window_go_and_the_rest_stay(self):
        gone = db.prune_audit(90)
        self.assertEqual(gone, 2)
        kept = {r[0] for r in db.query("SELECT action FROM audit_log")}
        self.assertEqual(kept, {"keep.recent", "keep.edge"})

    def test_zero_means_keep_everything(self):
        """Not "delete everything": the obvious bug in `at < now() - 0 days`."""
        self.assertEqual(db.prune_audit(0), 0)
        self.assertEqual(_count(), 4)
        self.assertEqual(db.prune_audit(-5), 0)
        self.assertEqual(_count(), 4)

    def test_it_reports_how_many_went(self):
        self.assertEqual(db.prune_audit(100), 1)
        self.assertEqual(db.prune_audit(100), 0)


class TimerTests(unittest.TestCase):
    """Same contract as the trash and domain timers."""

    def _once(self, stop: threading.Event):
        return mock.patch.object(stop, "wait", side_effect=lambda _s: (stop.set(), True)[1])

    def test_it_prunes_and_records_that_it_did(self):
        stop = threading.Event()
        with mock.patch.object(main, "AUDIT_RETENTION_DAYS", 30), \
             mock.patch.object(main.db, "available", return_value=True), \
             mock.patch.object(main.db, "prune_audit", return_value=3) as prune, \
             mock.patch.object(main.db, "audit") as audit, \
             mock.patch.object(main.log, "info") as info, \
             self._once(stop):
            main._prune_audit_forever(stop)
        prune.assert_called_once_with(30)
        audit.assert_called_once()
        self.assertEqual(audit.call_args.args[0], "audit.pruned")
        self.assertEqual(audit.call_args.kwargs["rows"], 3)
        info.assert_called_once()

    def test_nothing_to_prune_writes_nothing(self):
        stop = threading.Event()
        with mock.patch.object(main.db, "available", return_value=True), \
             mock.patch.object(main.db, "prune_audit", return_value=0), \
             mock.patch.object(main.db, "audit") as audit, \
             self._once(stop):
            main._prune_audit_forever(stop)
        audit.assert_not_called()

    def test_it_does_nothing_while_the_database_is_down(self):
        stop = threading.Event()
        with mock.patch.object(main.db, "available", return_value=False), \
             mock.patch.object(main.db, "prune_audit") as prune, \
             self._once(stop):
            main._prune_audit_forever(stop)
        prune.assert_not_called()

    def test_the_log_never_holds_more_than_thirty_days(self):
        # Held to 30 whatever the setting says: over it, and 0 - which used
        # to switch the pruning off - both come back as 30.
        self.assertEqual(main.audit_retention_days(90), 30)
        self.assertEqual(main.audit_retention_days(0), 30)
        self.assertEqual(main.audit_retention_days(-5), 30)
        self.assertEqual(main.audit_retention_days(7), 7)
        self.assertEqual(main.audit_retention_days(30), 30)
        self.assertLessEqual(main.AUDIT_RETENTION_DAYS, 30)

    def test_the_setting_warns_when_it_asks_for_more(self):
        from app import settings
        spec = next(s for s in settings.REGISTRY if s.name == "UNIDASH_AUDIT_RETENTION_DAYS")
        self.assertEqual(spec.default, "30")
        self.assertIsNone(spec.check("14"))
        self.assertIn("30", spec.check("90"))
        self.assertIn("30", spec.check("0"))

    def test_a_failed_prune_is_logged_and_the_timer_survives_it(self):
        stop = threading.Event()
        passes = []

        def failing(_days):
            passes.append(1)
            if len(passes) >= 3:
                stop.set()
            raise RuntimeError("boom")

        with mock.patch.object(main.db, "available", return_value=True), \
             mock.patch.object(main.db, "prune_audit", side_effect=failing), \
             mock.patch.object(main.log, "warning") as warn, \
             mock.patch.object(stop, "wait", side_effect=lambda _s: stop.is_set()):
            main._prune_audit_forever(stop)
        self.assertGreaterEqual(len(passes), 3, "the timer stopped at the first failure")
        self.assertTrue(warn.called)


if __name__ == "__main__":
    unittest.main()
