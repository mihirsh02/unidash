"""The workers' side of the admin panel's requests (deploy/ops_requests.py),
against the test database: the one connection each worker keeps, the claim,
the answer that is retried when the connection is cut, and the rows a
restart left half-done - closed as interrupted, and only the worker's own.
"""

from __future__ import annotations

import os
import unittest
from unittest import mock

from tests import _env  # noqa: F401
from tests.test_backup_settings import load

from app.db import db


class RequestsTests(unittest.TestCase):
    def setUp(self):
        db.execute("TRUNCATE ops_requests RESTART IDENTITY")
        self.mod = load("ops_requests")
        self.said = []
        url = os.environ["UNIDASH_DATABASE_URL"]
        self.queue = self.mod.Requests(("backup", "delete_backup"), "scheduler",
                                       emit=lambda **f: self.said.append(f), url=lambda: url)
        self.addCleanup(self.queue.drop)

    def row(self, kind, target=None, *, started=None, finished=False) -> int:
        req_id = db.query("INSERT INTO ops_requests (kind, target, requested_by) VALUES (%s, %s, 'alice') "
                          "RETURNING id", (kind, target))[0][0]
        if started:
            db.execute("UPDATE ops_requests SET started_at = now() - %s::interval WHERE id = %s", (started, req_id))
        if finished:
            db.execute("UPDATE ops_requests SET started_at = now(), finished_at = now(), ok = true "
                       "WHERE id = %s", (req_id,))
        return req_id

    def state(self, req_id):
        return db.query("SELECT started_at IS NOT NULL, finished_at IS NOT NULL, ok, result "
                        "FROM ops_requests WHERE id = %s", (req_id,))[0]

    def test_a_restart_closes_its_own_half_done_rows_before_the_first_claim(self):
        mine = self.row("backup", started="10 minutes")
        theirs = self.row("restart", "api", started="10 minutes")
        waiting = self.row("delete_backup", "2026-09-26T023033Z")
        claimed = self.queue.claim()
        self.assertEqual(claimed[:2], (waiting, "delete_backup"), "the waiting one is still served")
        self.assertEqual(self.state(mine), (True, True, False, "interrupted: scheduler restarted"))
        self.assertEqual(self.state(theirs)[1:3], (False, None), "the control service's row is its own business")
        self.assertEqual([f["id"] for f in self.said if f.get("event") == "request-interrupted"], [mine])
        # Once per process: a row it claims itself is not closed on the next poll.
        self.assertIsNone(self.queue.claim())
        self.assertEqual(self.state(waiting)[:2], (True, False))

    def test_one_connection_is_kept_across_polls_and_made_again_when_cut(self):
        self.assertIsNone(self.queue.claim())
        first = self.queue.connect()
        self.assertIsNone(self.queue.claim())
        self.assertIs(self.queue.connect(), first, "not a new connection every five seconds")
        req_id = self.row("backup")
        # Cut, as a restart of postgres cuts it: the next statement finds
        # out, and the one after gets a new connection.
        db.execute("SELECT pg_terminate_backend(%s)", (first.info.backend_pid,))
        with self.assertRaises(Exception):
            self.queue.claim()
        self.assertEqual(self.queue.claim()[0], req_id)
        self.assertIsNot(self.queue.connect(), first)

    def test_an_answer_is_written_on_a_fresh_connection_and_retried(self):
        req_id = self.row("backup", started="1 second")
        claimed_on = self.queue.connect()
        real, calls = self.queue.execute, []

        def flaky(sql, params=()):
            calls.append(sql)
            if len(calls) == 1:
                raise OSError("the database is restarting")
            return real(sql, params)

        with mock.patch.object(self.queue, "execute", side_effect=flaky), \
             mock.patch.object(self.mod, "FINISH_RETRY_SECONDS", 0):
            self.assertTrue(self.queue.finish(req_id, True, "done"))
        self.assertEqual(len(calls), 2, "tried again")
        self.assertEqual(self.state(req_id), (True, True, True, "done"))
        self.assertIsNot(self.queue.connect(), claimed_on, "not the connection the request sat on")

    def test_an_answer_that_cannot_be_written_is_said_and_given_up(self):
        req_id = self.row("backup", started="1 second")
        with mock.patch.object(self.queue, "execute", side_effect=OSError("database gone")), \
             mock.patch.object(self.mod, "FINISH_RETRY_SECONDS", 0):
            self.assertFalse(self.queue.finish(req_id, True, "done", within=0))
        self.assertEqual([f["event"] for f in self.said], ["answer-lost"])
        self.assertEqual(self.state(req_id)[1], False, "left open, for the next start to close")

    def test_no_database_configured_is_nothing_to_claim(self):
        quiet = self.mod.Requests(("backup",), "scheduler", url=lambda: None)
        self.assertIsNone(quiet.claim())
        with self.assertRaises(RuntimeError):
            quiet.execute("SELECT 1")

    def test_prune_keeps_a_month(self):
        old = self.row("backup", finished=True)
        db.execute("UPDATE ops_requests SET requested_at = now() - interval '31 days' WHERE id = %s", (old,))
        new = self.row("delete_backup", "x", finished=True)
        self.queue.prune(30)
        self.assertEqual([r[0] for r in db.query("SELECT id FROM ops_requests")], [new])


if __name__ == "__main__":
    unittest.main()
