"""Sign-outs held through a database outage survive an API restart.

A logout made while Postgres is down is held in memory (auth/sessions.py) and
written into the database when it returns. Memory alone meant a restart in
between forgot it, and every copy of the signed-out cookie worked again. These
pin the file that closes that gap: written on every change, read back at
start-up, pruned by expiry, and emptied per account as each one reaches the
database - including across a simulated restart.
"""

from __future__ import annotations

import json
import os
import stat
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from unittest import mock

from tests import _env
from tests._helpers import clear_held_signouts

from app import auth
from app.auth import sessions
from app.users import ROLE_ADMIN


class HeldSignoutFileTests(unittest.TestCase):
    PASSWORD = "Heron-Ledger-41"

    def setUp(self):
        clear_held_signouts()
        self.file = Path(tempfile.mkdtemp(dir=_env.TMP)) / "held_signouts.json"
        patcher = mock.patch.object(sessions, "HELD_FILE", self.file)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(clear_held_signouts)
        self.name = f"dave{uuid.uuid4().hex[:6]}"
        auth.config.store.upsert(self.name, hashed=auth.hash_password(self.PASSWORD),
                                 role=ROLE_ADMIN, actor="tests")
        self.addCleanup(auth.config.store.delete, self.name, actor="tests")

    def on_disk(self) -> dict:
        return json.loads(self.file.read_text(encoding="utf-8")) if self.file.exists() else {}

    def restart(self) -> int:
        """What a new process sees: an empty table, then start-up's load."""
        with sessions._revoked_lock:
            sessions._revoked.clear()
        return auth.load_held_signouts()

    def test_a_held_sign_out_is_written_to_the_file(self):
        token = auth.issue_token(self.name)
        auth.revoke_locally(self.name)
        self.assertIn(self.name, self.on_disk())
        self.assertNotIn(token, self.file.read_text(encoding="utf-8"), "no token is kept")

    @unittest.skipIf(os.name == "nt", "POSIX permission bits")
    def test_the_file_is_private(self):
        auth.revoke_locally(self.name)
        self.assertEqual(stat.S_IMODE(self.file.stat().st_mode), 0o600)

    def test_a_restart_while_the_database_is_down_does_not_revive_the_session(self):
        token = auth.issue_token(self.name)
        auth.revoke_locally(self.name)
        self.assertIsNone(auth.read_token(token))
        with sessions._revoked_lock:
            sessions._revoked.clear()
        self.assertEqual(auth.read_token(token), self.name,
                         "memory alone was what held it - this is the bug the file fixes")
        self.assertEqual(auth.load_held_signouts(), 1)
        self.assertIsNone(auth.read_token(token), "held again after the restart")
        self.assertEqual(auth.pending_revocations(), [self.name])

    def test_after_the_restart_it_reaches_the_database_and_leaves_the_file(self):
        token = auth.issue_token(self.name)
        auth.revoke_locally(self.name)
        self.restart()
        before = auth.config.store.record(self.name).session_generation
        self.assertEqual(auth.flush_revocations(), 1)
        self.assertEqual(auth.config.store.record(self.name).session_generation, before + 1)
        self.assertFalse(self.file.exists(), "nothing held, no file")
        self.assertEqual(self.restart(), 0, "a second restart writes nothing twice")
        self.assertIsNone(auth.read_token(token), "the database holds it now")

    def test_the_file_is_cleared_per_account(self):
        other = f"erin{uuid.uuid4().hex[:6]}"
        auth.revoke_locally(self.name)
        auth.revoke_locally(other)
        real = auth.config.store.end_sessions

        def end_sessions(username, **kwargs):
            if username == other:
                raise Exception("down again")
            return real(username, **kwargs)

        with mock.patch.object(auth.config.store, "end_sessions", side_effect=end_sessions):
            auth.flush_revocations()
        self.assertEqual(list(self.on_disk()), [other],
                         "the one the database took is gone; the other is still held")

    def test_expired_entries_are_pruned_on_load(self):
        now = time.time()
        self.file.write_text(json.dumps({
            "gone": [int(now) - 50_000, now - 1],
            self.name: [int(now), now + 3600],
        }), encoding="utf-8")
        self.assertEqual(auth.load_held_signouts(), 1)
        self.assertEqual(auth.pending_revocations(), [self.name])
        self.assertEqual(list(self.on_disk()), [self.name], "the file is rewritten without it")

    def test_load_keeps_the_later_sign_out(self):
        auth.revoke_locally(self.name)
        cutoff, until = sessions._revoked[self.name]
        self.file.write_text(json.dumps({self.name: [cutoff - 100, until]}), encoding="utf-8")
        auth.load_held_signouts()
        self.assertEqual(sessions._revoked[self.name][0], cutoff)

    def test_an_unreadable_file_is_ignored(self):
        self.file.write_text("{not json", encoding="utf-8")
        with self.assertLogs("unidash.auth", level="WARNING"):
            self.assertEqual(auth.load_held_signouts(), 0)

    def test_a_file_that_cannot_be_written_does_not_stop_the_sign_out(self):
        token = auth.issue_token(self.name)
        with mock.patch.object(sessions, "write_private_json", side_effect=OSError("read-only")), \
             self.assertLogs("unidash.auth", level="WARNING"):
            auth.revoke_locally(self.name)
        self.assertIsNone(auth.read_token(token), "still held in memory")


if __name__ == "__main__":
    unittest.main()
