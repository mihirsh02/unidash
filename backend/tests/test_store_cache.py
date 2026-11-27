"""The inventory cache, and the two ways a cache betrays you.

`list()` avoids re-reading and re-parsing the table on every call, for
CACHE_TTL or until this process writes. That is worth about a 5x on a
500-server fleet, and it introduces the only two bugs a cache ever has:
handing out something stale, and handing out something the caller can
mutate underneath it.

Both are cheap to get wrong and expensive to find, so both are pinned here.
"""

from __future__ import annotations

import json
import unittest
from unittest import mock

from tests import _env  # noqa: F401
from tests._helpers import fresh_store, stored_rows

from app.db import db

from app.models import OSKind, Server
from app.store import _MUTABLE_FIELDS


def _server(name: str, address: str) -> Server:
    return Server(name=name, addresses=[address], os=OSKind.linux, port=9100)


class ColdReadTests(unittest.TestCase):
    def test_the_first_read_after_a_change_hands_out_copies_too(self):
        """It returned the cached objects themselves, so a caller that
        mutated them changed the cache for everyone."""
        st = fresh_store()
        st.add(Server(name="a", addresses=["10.0.0.1"], os=OSKind.linux))
        first = st.list()  # a cold read: the table just changed
        first[0].addresses.append("10.9.9.9")
        self.assertEqual(st.list()[0].addresses, ["10.0.0.1"])


class FreshnessTests(unittest.TestCase):
    def setUp(self):
        self.store = fresh_store()
        self.store.add(_server("one", "10.0.0.1"))

    def test_a_write_through_the_store_is_visible_immediately(self):
        self.assertEqual([s.name for s in self.store.list()], ["one"])
        self.store.add(_server("two", "10.0.0.2"))
        self.assertEqual(sorted(s.name for s in self.store.list()), ["one", "two"])

    def test_many_writes_in_quick_succession_are_all_visible(self):
        """Each write drops the cache, however close together they come."""
        for i in range(12):
            servers, before = self.store._for_write()
            servers[0].name = f"renamed-{i:02d}"
            self.store._write_all(servers, before)
            self.assertEqual(self.store.list()[0].name, f"renamed-{i:02d}")

    def test_the_cache_holds_for_its_ttl_and_a_write_of_ours_ends_it(self):
        """An edit made straight in psql shows within CACHE_TTL; ours at once."""
        with mock.patch("app.store.CACHE_TTL", 60.0):
            self.store._invalidate()
            self.store.list()  # prime the cache
            db.execute(
                "INSERT INTO servers (id, name, os, state, doc) VALUES (%s, %s, %s, %s, %s::jsonb)",
                ("handmade", "by-hand", "linux", "active",
                 json.dumps({"id": "handmade", "name": "by-hand", "addresses": ["10.0.0.9"],
                             "os": "linux", "port": 9100})),
            )
            self.assertNotIn("by-hand", [s.name for s in self.store.list()], "cached for its TTL")
            self.store.add(_server("two", "10.0.0.2"))
            self.assertEqual(sorted(s.name for s in self.store.list()), ["by-hand", "one", "two"])

    def test_an_edit_made_outside_the_process_is_picked_up(self):
        """Somebody edits the table in psql while the service runs."""
        self.store.list()
        db.execute("UPDATE servers SET doc = jsonb_set(doc, '{name}', '\"by-hand\"')")
        self.assertEqual([s.name for s in self.store.list()], ["by-hand"])

    def test_rows_deleted_elsewhere_are_not_served_from_the_cache(self):
        self.store.list()
        db.execute("DELETE FROM servers")
        self.assertEqual(self.store.list(), [])

    def test_a_failed_write_does_not_leave_the_cache_claiming_to_know(self):
        self.store.list()
        with mock.patch.object(db, "transaction", side_effect=RuntimeError("the write failed")):
            with self.assertRaises(RuntimeError):
                self.store.add(_server("never", "10.0.0.7"))
        # What is stored is what comes back - not a remembered list that
        # includes a server the write never persisted.
        self.assertEqual(sorted(s.name for s in self.store.list()),
                         sorted(r["name"] for r in stored_rows()))


class IsolationTests(unittest.TestCase):
    """What list() returns is the caller's to wreck."""

    def setUp(self):
        self.store = fresh_store()
        self.store.add(_server("iso", "10.1.0.1"))
        self.store.list()  # prime

    def test_every_mutable_field_is_a_copy(self):
        """Derived from the model, so a new list field is covered the day it
        is added rather than the day it corrupts something."""
        self.assertTrue(_MUTABLE_FIELDS, "no mutable fields found - the check is doing nothing")
        first = self.store.list()[0]
        second = self.store.list()[0]
        for field in _MUTABLE_FIELDS:
            self.assertIsNot(getattr(first, field), getattr(second, field),
                             f"two reads shared the same {field} object")

    def test_appending_to_addresses_does_not_reach_the_next_read(self):
        self.store.list()[0].addresses.append("10.1.0.99")
        self.assertEqual(self.store.list()[0].addresses, ["10.1.0.1"])

    def test_writing_into_address_seen_does_not_reach_the_next_read(self):
        import datetime as dt

        self.store.list()[0].address_seen["10.1.0.1"] = dt.datetime.now(dt.timezone.utc)
        self.assertEqual(self.store.list()[0].address_seen, {})

    def test_reassigning_a_plain_field_does_not_reach_the_next_read(self):
        got = self.store.list()[0]
        got.name = "scribbled"
        got.domain = "nonsense"
        again = self.store.list()[0]
        self.assertEqual(again.name, "iso")
        self.assertIsNone(again.domain)

    def test_the_real_mutating_callers_still_behave(self):
        """clear_domain and _absorb are the two that mutate what list() gave
        them; run them for real against a primed cache."""
        self.store.add(_server("in-domain", "10.1.0.2"))
        servers, before = self.store._for_write()
        target = next(s for s in servers if s.name == "in-domain")
        target.domain = "d1"
        self.store._write_all(servers, before)
        self.assertEqual(
            [s.name for s in self.store.list() if s.domain == "d1"], ["in-domain"])

        cleared = self.store.clear_domain("d1")
        self.assertEqual(len(cleared), 1)
        self.assertEqual([s.domain for s in self.store.list()], [None, None])


if __name__ == "__main__":
    unittest.main()
