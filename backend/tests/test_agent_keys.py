"""Per-machine agent keys (app/agentkeys.py) and what the announce route does with them.

The enrolment token is shared by every agent and a serial number is printed on
the chassis, so the token alone let anyone announce another machine's serial
and have Prometheus scrape their exporter in its place. These pin the fix:
a key issued on first contact, binding once the agent presents it, refusal
after that without it, the reset, and the old agent that never learns keys
still working until it is updated.
"""

from __future__ import annotations

import json

import unittest
from unittest import mock

from fastapi import HTTPException

from tests import _env
from tests._helpers import fresh_store, make_request, fresh_agent_keys

from app import agent, auth
from app.db import db
from app.models import Announcement, OSKind, Server


class AgentKeysTests(unittest.TestCase):
    def setUp(self):
        self.keys = fresh_agent_keys()

    def test_the_same_key_is_issued_until_it_is_presented_then_it_binds(self):
        first = self.keys.settle("row1", None)
        self.assertTrue(first)
        self.assertEqual(self.keys.settle("row1", None), first, "no write, no new key per announce")
        self.assertEqual(self.keys.check("row1", None), "unbound")
        self.assertIsNone(self.keys.settle("row1", first), "presented back: bound, nothing to send")
        self.assertEqual(self.keys.check("row1", first), "bound")
        self.assertEqual(self.keys.check("row1", None), "refused")
        self.assertEqual(self.keys.check("row1", "guess"), "refused")

    def test_the_table_never_holds_a_key(self):
        key = self.keys.settle("row1", None)
        self.keys.settle("row1", key)
        rows = db.query("SELECT server_id, generation, bound_hash FROM agent_keys")
        self.assertEqual(len(rows), 1)
        self.assertNotIn(key, repr(rows), "the hash, never the key")

    def test_the_old_file_is_imported_once_and_deleted(self):
        keys = fresh_agent_keys()
        keys.path.write_text(json.dumps({"row7": {"gen": 2, "bound": None}}), encoding="utf-8")
        self.assertEqual(keys.check("row7", None), "unbound")
        self.assertFalse(keys.path.exists())
        self.assertEqual(db.query("SELECT generation FROM agent_keys WHERE server_id = 'row7'"), [(2,)])
        # The generation came across, so the key is the reset one, not the first.
        self.assertNotEqual(keys.key_for("row7"), fresh_agent_keys().key_for("row7"))

    def test_reset_moves_to_a_new_key_and_drops_the_binding(self):
        old = self.keys.settle("row1", None)
        self.keys.settle("row1", old)
        self.keys.reset("row1")
        self.assertEqual(self.keys.check("row1", None), "unbound")
        new = self.keys.settle("row1", None)
        self.assertNotEqual(new, old)
        self.assertEqual(self.keys.settle("row1", old), new, "the old key no longer binds")

    def test_keys_differ_per_machine(self):
        self.assertNotEqual(self.keys.key_for("a"), self.keys.key_for("b"))


class AnnounceWithKeysTests(unittest.TestCase):
    def setUp(self):
        auth._failures.clear()
        self.st = fresh_store()
        self.keys = fresh_agent_keys()
        patcher = mock.patch.object(agent, "agent_keys", return_value=self.keys)
        patcher.start()
        self.addCleanup(patcher.stop)
        probe = mock.patch.object(agent, "check_reachability", side_effect=lambda a, p: (list(a), []))
        probe.start()
        self.addCleanup(probe.stop)

    def announce(self, ann, key=None, client="10.9.9.9"):
        headers = {"X-UniDash-Agent-Key": key} if key else {}
        return agent.announce(ann, make_request(client=client, headers=headers),
                              f"Bearer {_env.ENROLL_TOKEN}", self.st)

    def test_a_machine_that_bound_its_key_cannot_be_impersonated(self):
        self.st.add(Server(name="real", addresses=["10.0.0.1"], os=OSKind.linux, serial="SN-1"))
        ann = Announcement(serial="SN-1", hostname="real", os=OSKind.linux, addresses=["10.0.0.1"])
        issued = self.announce(ann).agent_key
        self.assertTrue(issued, "first contact is issued a key")
        self.assertIsNone(self.announce(ann, key=issued).agent_key, "presented back: bound")

        # Someone else with the shared token, quoting the sticker on the chassis.
        forged = Announcement(serial="SN-1", hostname="real", os=OSKind.linux, addresses=["10.0.0.66"])
        with self.assertRaises(HTTPException) as ctx:
            self.announce(forged, client="10.0.0.66")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertIn("agent key", ctx.exception.detail)
        self.assertEqual(self.st.list()[0].addresses, ["10.0.0.1"], "nothing was changed")

    def test_an_agent_that_predates_keys_keeps_working(self):
        self.st.add(Server(name="old", addresses=["10.0.0.2"], os=OSKind.linux, serial="SN-2"))
        ann = Announcement(serial="SN-2", hostname="old", os=OSKind.linux, addresses=["10.0.0.2", "10.0.0.3"])
        for _ in range(3):
            result = self.announce(ann)  # never sends the key back
            self.assertTrue(result.agent_key)
        self.assertIn("10.0.0.3", self.st.list()[0].addresses)

    def test_a_new_machine_is_issued_a_key_too(self):
        ann = Announcement(serial="NEW", hostname="n", os=OSKind.linux, addresses=["10.0.0.7"])
        result = self.announce(ann)
        self.assertTrue(result.created)
        self.assertEqual(result.agent_key, self.keys.key_for(result.server.id))

    def test_the_reset_lets_a_reinstalled_agent_in_again(self):
        self.st.add(Server(name="box", addresses=["10.0.0.4"], os=OSKind.linux, serial="SN-4"))
        ann = Announcement(serial="SN-4", hostname="box", os=OSKind.linux, addresses=["10.0.0.4"])
        key = self.announce(ann).agent_key
        self.announce(ann, key=key)
        with self.assertRaises(HTTPException):
            self.announce(ann)  # reinstalled, key file gone
        row = self.st.list()[0]
        admin = auth.Principal(username="admin", role="admin", domains=())
        agent.reset_agent_key(row.id, admin, self.st)
        self.assertTrue(self.announce(ann).agent_key, "issued a new key after the reset")

    def test_the_unreachable_list_is_not_given_back(self):
        ann = Announcement(serial="SN-5", hostname="x", os=OSKind.linux, addresses=["10.0.0.5", "10.0.0.6"])
        with mock.patch.object(agent, "check_reachability", return_value=(["10.0.0.5"], ["10.0.0.6"])):
            result = self.announce(ann)
        self.assertEqual(result.unreachable, 1)

    def test_only_addresses_new_to_the_row_are_probed(self):
        """One already on the row is stamped whether it answers or not; probing
        it every minute decided nothing and could hold a thread for the timeout."""
        with mock.patch.object(agent, "check_reachability", side_effect=lambda a, p: (list(a), [])):
            key = self.announce(Announcement(serial="SN-P", hostname="p", os=OSKind.linux,
                                             addresses=["10.0.0.5"])).agent_key
        with mock.patch.object(agent, "check_reachability", return_value=(["10.0.0.7"], [])) as probe:
            result = self.announce(Announcement(serial="SN-P", hostname="p", os=OSKind.linux,
                                                addresses=["10.0.0.5", "10.0.0.7"]), key=key)
        self.assertEqual(probe.call_args.args[0], ["10.0.0.7"])
        self.assertEqual(result.added, ["10.0.0.7"])
        with mock.patch.object(agent, "check_reachability") as probe:
            self.announce(Announcement(serial="SN-P", hostname="p", os=OSKind.linux,
                                       addresses=["10.0.0.5", "10.0.0.7"]), key=key)
        probe.assert_not_called()

    def test_the_stacks_own_network_is_never_probed(self):
        with mock.patch.object(agent, "_own_networks",
                               return_value=[__import__("ipaddress").ip_network("172.28.0.0/24")]):
            self.assertEqual(agent.announceable(["172.28.0.5", "10.0.0.9"]), ["10.0.0.9"])


class AnnouncedAddressTests(unittest.TestCase):
    def test_link_local_is_refused_like_the_scan_refuses_it(self):
        with self.assertRaises(ValueError):
            Announcement(serial="S", hostname="h", os=OSKind.linux, addresses=["169.254.169.254"])


if __name__ == "__main__":
    unittest.main()
