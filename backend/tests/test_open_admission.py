"""Announcing with no key and no code (app/agent.py, open_admission).

From its own address only: a machine claims a row with no agent key bound
(added by scan, or its key reset), or enrols as new - always pending.
Everything else still needs a key or a code.
"""

from __future__ import annotations

import unittest
from unittest import mock

from fastapi import HTTPException

from tests._helpers import fresh_agent_keys, fresh_store, make_request

from app import agent, auth
from app.models import Announcement, OSKind, Server, ServerState


def ann(**kw) -> Announcement:
    base = {"serial": "SN-9", "hostname": "box", "os": "linux", "addresses": ["10.0.0.9"],
            "agent_version": "2026.10.29.1"}
    return Announcement(**{**base, **kw})


class OpenAdmissionTests(unittest.TestCase):
    def setUp(self):
        auth._failures.clear()
        self.st = fresh_store()
        self.keys = fresh_agent_keys()
        for patcher in (
            mock.patch.object(agent, "agent_keys", return_value=self.keys),
            mock.patch.object(agent, "check_reachability", side_effect=lambda a, p: (list(a), [])),
            mock.patch.object(agent.db, "audit"),
            mock.patch.object(agent, "OPEN_ENROLMENT", True),
            mock.patch.object(agent, "AUTO_APPROVE", True),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def announce(self, a, client="10.0.0.9", headers=None):
        return agent.announce(a, make_request(client=client, headers=headers or {}), None, self.st)

    def test_a_new_machine_from_its_own_address_lands_pending_with_a_key(self):
        result = self.announce(ann())
        self.assertEqual(result.server.state, ServerState.pending, "pending even with auto-approve on")
        self.assertTrue(result.agent_key)

    def test_a_new_machine_announcing_someone_elses_address_is_refused(self):
        with self.assertRaises(HTTPException) as ctx:
            self.announce(ann(), client="10.0.0.50")
        self.assertEqual(ctx.exception.status_code, 401)
        self.assertEqual(self.st.list(), [])

    def test_a_scanned_row_is_claimed_from_its_address(self):
        row = self.st.add(Server(name="scanned", addresses=["10.0.0.9"], os=OSKind.linux))
        result = self.announce(ann())
        self.assertEqual(result.server.id, row.id)
        self.assertTrue(result.agent_key)

    def test_a_row_whose_agent_holds_its_key_is_not_claimed_without_it(self):
        row = self.st.add(Server(name="enrolled", addresses=["10.0.0.9"], os=OSKind.linux, serial="SN-9"))
        self.keys.settle(row.id, self.keys.key_for(row.id))  # bound
        with self.assertRaises(HTTPException) as ctx:
            self.announce(ann(), headers={"X-UniDash-Agent-Key": "stale"})
        self.assertIn(ctx.exception.status_code, (401, 403))

    def test_after_a_key_reset_the_machine_re_enrols_with_a_stale_key(self):
        row = self.st.add(Server(name="pc", addresses=["10.0.0.9"], os=OSKind.linux, serial="SN-9"))
        self.keys.settle(row.id, self.keys.key_for(row.id))
        self.keys.reset(row.id)
        result = self.announce(ann(), headers={"X-UniDash-Agent-Key": "stale"})
        self.assertEqual(result.server.id, row.id)
        self.assertEqual(result.agent_key, self.keys.key_for(row.id), "the row's current key is issued")

    def test_off_means_a_key_or_a_code_only(self):
        with mock.patch.object(agent, "OPEN_ENROLMENT", False):
            with self.assertRaises(HTTPException) as ctx:
                self.announce(ann())
        self.assertEqual(ctx.exception.status_code, 401)
