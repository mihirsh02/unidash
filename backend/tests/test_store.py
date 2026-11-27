"""ServerStore: clashes, announcements, matching, JSON reading."""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from tests import _env
from tests._helpers import fresh_store, put_rows, stored_rows

from app.models import MAX_ADDRESSES, Announcement, OSKind, Server, ServerState
from app.store import ServerStore, TargetClash, read_json

WEEK = timedelta(days=7)


def ann(serial="SN-1", hostname="box", os=OSKind.linux, addresses=("10.0.0.10",), port=None):
    return Announcement(serial=serial, hostname=hostname, os=os, addresses=list(addresses), port=port)


class ClashTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()

    def test_add_then_add_same_target_clashes(self):
        self.st.add(Server(name="a", addresses=["10.0.0.1"], os=OSKind.linux))
        with self.assertRaises(TargetClash) as ctx:
            self.st.add(Server(name="b", addresses=["10.0.0.9", "10.0.0.1"], os=OSKind.linux))
        self.assertEqual(ctx.exception.target, "10.0.0.1:9100")
        self.assertEqual(ctx.exception.other.name, "a")
        self.assertEqual(len(self.st.list()), 1)

    def test_same_address_different_port_is_fine(self):
        self.st.add(Server(name="a", addresses=["10.0.0.1"], os=OSKind.linux))
        self.st.add(Server(name="w", addresses=["10.0.0.1"], os=OSKind.windows))
        self.assertEqual(len(self.st.list()), 2)

    def test_replace_ignores_own_row_but_not_others(self):
        a = self.st.add(Server(name="a", addresses=["10.0.0.1"], os=OSKind.linux))
        b = self.st.add(Server(name="b", addresses=["10.0.0.2"], os=OSKind.linux))
        # Editing a to keep its own address is not a clash with itself.
        self.st.replace(Server(**{**a.model_dump(exclude={"address", "expires_at"}), "name": "a2"}))
        self.assertEqual(self.st.get(a.id).name, "a2")
        # Editing b onto a's address is.
        with self.assertRaises(TargetClash):
            self.st.replace(Server(**{**b.model_dump(exclude={"address", "expires_at"}), "addresses": ["10.0.0.1"]}))

    def test_targets_file_written(self):
        self.st.add(Server(name="a", addresses=["10.0.0.1", "10.0.0.2"], os=OSKind.linux))
        doc = json.loads(self.st.targets_file.read_text())
        self.assertEqual(doc[0]["targets"], ["10.0.0.1:9100", "10.0.0.2:9100"])
        self.assertEqual(doc[0]["labels"]["server_state"], "active")


class AnnouncementTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()

    def test_new_machine_is_created_pending(self):
        res = self.st.record_announcement(ann(), ["10.0.0.10"], [], auto_approve=False, prune_after=WEEK)
        self.assertTrue(res.created)
        self.assertEqual(res.server.state, ServerState.pending)
        self.assertEqual(res.server.serial, "SN-1")
        self.assertEqual(res.server.addresses, ["10.0.0.10"])

    def test_an_unchanged_announcement_does_not_rewrite_the_inventory(self):
        """Every announcement used to restamp and rewrite everything - two
        fsyncs and a Prometheus reload per machine per minute."""
        self.st.record_announcement(ann(), ["10.0.0.10"], [], auto_approve=True, prune_after=WEEK)
        writes = self.st._writes
        self.st.record_announcement(ann(), ["10.0.0.10"], [], auto_approve=True, prune_after=WEEK)
        self.assertEqual(self.st._writes, writes, "an identical announcement wrote the file")
        # A new address is a change, and is written.
        self.st.record_announcement(ann(addresses=["10.0.0.10", "10.0.0.11"]), ["10.0.0.10", "10.0.0.11"], [],
                                    auto_approve=True, prune_after=WEEK)
        self.assertGreater(self.st._writes, writes)

    def test_an_unchanged_announcement_is_answered_from_the_cache(self):
        """With the production cache on (the suite runs with it off), a repeat
        announcement neither takes the write lock nor reads the table - the
        cost that grew with the fleet, once per machine per minute - and
        answers with the row as stored. One that changes something still
        goes to the table and is written."""
        with mock.patch("app.store.CACHE_TTL", 60.0):
            first = self.st.record_announcement(ann(), ["10.0.0.10"], [], auto_approve=True, prune_after=WEEK)
            self.st.list()  # the cache, as the dashboard's reads leave it
            with mock.patch.object(self.st, "_for_write", side_effect=AssertionError("read for a write")):
                again = self.st.record_announcement(ann(), ["10.0.0.10"], [], auto_approve=True, prune_after=WEEK)
            self.assertEqual(again.server.id, first.server.id)
            self.assertEqual(again.server.addresses, ["10.0.0.10"])
            self.assertFalse(again.created or again.added or again.pruned)
            # The cache's own row was not touched by applying it.
            self.assertEqual(self.st._cache[0].addresses, ["10.0.0.10"])

            moved = self.st.record_announcement(ann(addresses=["10.0.0.10", "10.0.0.11"]),
                                                ["10.0.0.10", "10.0.0.11"], [], auto_approve=True, prune_after=WEEK)
            self.assertEqual(moved.added, ["10.0.0.11"])
            self.assertIn("10.0.0.11", stored_rows()[0]["addresses"])

    def test_a_hostname_longer_than_a_name_is_cut_not_refused(self):
        """253 characters is a legal hostname and 64 the longest name: this
        used to fail validation - a 500 on every announcement, forever."""
        long = "h" * 200
        res = self.st.record_announcement(ann(hostname=long), ["10.0.0.10"], [], auto_approve=False, prune_after=WEEK)
        self.assertTrue(res.created)
        self.assertEqual(res.server.name, long[:64])

    def test_serial_match_adds_reachable_addresses(self):
        self.st.record_announcement(ann(), ["10.0.0.10"], [], auto_approve=True, prune_after=WEEK)
        res = self.st.record_announcement(
            ann(addresses=["10.0.0.10", "10.0.0.11", "10.0.0.12"]), ["10.0.0.11"], ["10.0.0.12"],
            auto_approve=True, prune_after=WEEK,
        )
        self.assertFalse(res.created)
        self.assertFalse(res.adopted)
        self.assertEqual(res.added, ["10.0.0.11"])
        # A count: the API no longer tells an agent WHICH addresses it could
        # not reach (models.AnnounceResult).
        self.assertEqual(res.unreachable, 1)
        self.assertEqual(res.server.addresses, ["10.0.0.10", "10.0.0.11"])
        self.assertEqual(len(self.st.list()), 1)

    def test_adoption_requires_primary_address(self):
        row = self.st.add(Server(name="hand-added", addresses=["10.0.0.1", "10.0.0.2"], os=OSKind.linux))
        # Reporting only the secondary address does not adopt - and since that
        # address is already the row's scrape target, it cannot become a new
        # row's either: the announcement is a clash, and the row is untouched.
        with self.assertRaises(TargetClash):
            self.st.record_announcement(ann(addresses=["10.0.0.2"]), [], ["10.0.0.2"], auto_approve=True, prune_after=WEEK)
        self.assertIsNone(self.st.get(row.id).serial)
        self.assertEqual(len(self.st.list()), 1)
        # Reporting a secondary plus a free address: still no adoption; the
        # machine gets its own row on the free address only.
        res = self.st.record_announcement(ann(addresses=["10.0.0.2", "10.0.0.9"]), ["10.0.0.9"], ["10.0.0.2"], auto_approve=True, prune_after=WEEK)
        self.assertTrue(res.created)
        self.assertEqual(res.server.addresses, ["10.0.0.9"])
        self.assertIsNone(self.st.get(row.id).serial)
        self.assertEqual(len(self.st.list()), 2)
        # Reporting the primary does.
        res = self.st.record_announcement(ann(serial="SN-2", addresses=["10.0.0.1"]), ["10.0.0.1"], [], auto_approve=True, prune_after=WEEK)
        self.assertTrue(res.adopted)
        self.assertEqual(res.server.id, row.id)
        self.assertEqual(self.st.get(row.id).serial, "SN-2")

    def test_adoption_needs_same_os_and_no_serial(self):
        self.st.add(Server(name="win", addresses=["10.0.0.1"], os=OSKind.windows))
        self.st.add(Server(name="claimed", addresses=["10.0.0.3"], os=OSKind.linux, serial="OTHER"))
        res = self.st.record_announcement(ann(addresses=["10.0.0.1", "10.0.0.3"]), [], [], auto_approve=True, prune_after=WEEK)
        self.assertTrue(res.created)

    def test_address_owned_by_another_row_is_not_added(self):
        # `other` has its own serial, so it cannot be adopted; the announced
        # 10.0.0.50 is simply an address another machine is scraped at.
        self.st.add(Server(name="other", addresses=["10.0.0.50"], os=OSKind.linux, serial="OTHER"))
        res = self.st.record_announcement(
            ann(addresses=["10.0.0.10", "10.0.0.50"]), ["10.0.0.10", "10.0.0.50"], [],
            auto_approve=True, prune_after=WEEK,
        )
        self.assertTrue(res.created)
        self.assertEqual(res.server.addresses, ["10.0.0.10"])
        self.assertNotIn("10.0.0.50", res.added)
        # The uniqueness rule is per target, so the other row still owns it.
        servers = self.st.list()
        self.assertEqual(ServerStore.owner_of(servers, "10.0.0.50", 9100).name, "other")

    def test_new_machine_primary_skips_owned_addresses(self):
        self.st.add(Server(name="other", addresses=["10.0.0.50"], os=OSKind.linux, serial="OTHER"))
        # The first reachable address is taken; the row starts on the next free one.
        res = self.st.record_announcement(
            ann(addresses=["10.0.0.50", "10.0.0.10"]), ["10.0.0.50", "10.0.0.10"], [],
            auto_approve=True, prune_after=WEEK,
        )
        self.assertEqual(res.server.addresses, ["10.0.0.10"])
        # Nothing reachable and the only announced address taken: a clash, not a duplicate target.
        with self.assertRaises(TargetClash):
            self.st.record_announcement(ann(serial="SN-9", addresses=["10.0.0.50"]), [], ["10.0.0.50"], auto_approve=True, prune_after=WEEK)
        self.assertEqual(len(self.st.list()), 2)
        # Same address, different port: not a clash.
        res = self.st.record_announcement(ann(serial="SN-8", addresses=["10.0.0.50"], port=9101), [], ["10.0.0.50"], auto_approve=True, prune_after=WEEK)
        self.assertTrue(res.created)
        self.assertEqual(res.server.port, 9101)

    def test_two_addresses_at_most(self):
        self.assertEqual(MAX_ADDRESSES, 2)
        first = self.st.record_announcement(ann(), ["10.0.0.10"], [], auto_approve=True, prune_after=WEEK)
        res = self.st.record_announcement(ann(addresses=["10.0.0.10", "10.0.1.1"]), ["10.0.1.1"], [], auto_approve=True, prune_after=WEEK)
        self.assertEqual(res.server.addresses, ["10.0.0.10", "10.0.1.1"])
        # Both named in the same announcement as a third: nothing to give up,
        # so the third is not added - and it is not a 500 either.
        res = self.st.record_announcement(ann(addresses=["10.0.0.10", "10.0.1.1", "10.0.2.1"]), ["10.0.2.1"], [], auto_approve=True, prune_after=WEEK)
        self.assertEqual(len(res.server.addresses), MAX_ADDRESSES)
        self.assertEqual(res.added, [])
        self.assertEqual(res.server.id, first.server.id)

    def test_a_third_network_replaces_the_address_named_longest_ago(self):
        self.st.record_announcement(ann(addresses=["10.0.0.10"]), ["10.0.0.10"], [], auto_approve=True, prune_after=WEEK)
        row = self.st.list()[0]
        # Office, then home: two addresses, the office one named earlier.
        self.st.update(row.id, lambda s: s.model_copy(update={"address_seen": {"10.0.0.10": datetime(2026, 9, 1, tzinfo=timezone.utc)}}))
        self.st.record_announcement(ann(addresses=["192.168.1.5"]), ["192.168.1.5"], [], auto_approve=True, prune_after=WEEK)
        # Now a third network: the office address, named longest ago, goes.
        res = self.st.record_announcement(ann(addresses=["172.20.0.7"]), ["172.20.0.7"], [], auto_approve=True, prune_after=WEEK)
        self.assertEqual(res.server.addresses, ["192.168.1.5", "172.20.0.7"])
        self.assertEqual(res.added, ["172.20.0.7"])
        self.assertIn("10.0.0.10", res.pruned)

    def test_hand_added_addresses_are_never_replaced(self):
        self.st.add(Server(name="box", addresses=["10.0.0.1", "10.0.0.2"], os=OSKind.linux, serial="SN-1"))
        res = self.st.record_announcement(ann(addresses=["10.0.0.3"]), ["10.0.0.3"], [], auto_approve=True, prune_after=WEEK)
        self.assertEqual(res.server.addresses, ["10.0.0.1", "10.0.0.2"])
        self.assertEqual(res.added, [])

    def test_a_row_stored_with_more_keeps_its_two_freshest(self):
        from app.store import _migrate
        row = _migrate({
            "name": "lap", "os": "windows",
            "addresses": ["10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.4"],
            "address_seen": {"10.0.0.2": "2026-09-01T00:00:00+00:00", "10.0.0.3": "2026-09-20T00:00:00+00:00",
                             "10.0.0.4": "2026-09-10T00:00:00+00:00"},
        })
        # The two most recently reported, in their stored order.
        self.assertEqual(row["addresses"], ["10.0.0.3", "10.0.0.4"])
        self.assertEqual(set(row["address_seen"]), {"10.0.0.3", "10.0.0.4"})
        Server(**row)  # and it loads

    def test_a_network_row_stored_with_the_exporters_port_moves_to_snmps(self):
        """9116 was the default when a device was imagined running its own
        snmp_exporter; a device answers SNMP on 161. Any other port was typed
        by someone, and a Linux row on 9116 is somebody's choice too."""
        from app.store import _migrate
        self.assertEqual(_migrate({"name": "sw", "os": "network", "addresses": ["10.0.0.9"], "port": 9116})["port"], 161)
        self.assertEqual(_migrate({"name": "sw", "os": "network", "addresses": ["10.0.0.9"], "port": 1161})["port"], 1161)
        self.assertEqual(_migrate({"name": "b", "os": "linux", "addresses": ["10.0.0.8"], "port": 9116})["port"], 9116)
        # And through the store: the targets file says 161 from the first read.
        rows = [{"id": "sw1", "name": "sw", "os": "network", "addresses": ["10.0.0.9"], "port": 9116,
                 "state": "active", "created_at": "2026-09-01T00:00:00+00:00"}]
        put_rows(self.st, rows)
        (row,) = self.st.list()
        self.assertEqual(row.targets, ["10.0.0.9:161"])

    def test_pruning_of_stale_announced_addresses_only(self):
        row = self.st.add(Server(name="lap", addresses=["10.0.0.2"], os=OSKind.linux, serial="SN-1"))
        # 10.0.0.3 announced and stamped; 10.0.0.2 was hand-added (no stamp).
        self.st.record_announcement(ann(addresses=["10.0.0.2", "10.0.0.3"]), ["10.0.0.3"], [], auto_approve=True, prune_after=WEEK)
        # Age the stamp on 10.0.0.3 past the TTL by hand.
        rows = stored_rows()
        old = (datetime.now(timezone.utc) - timedelta(days=30)).isoformat()
        rows[0]["address_seen"]["10.0.0.3"] = old
        put_rows(self.st, rows)
        res = self.st.record_announcement(ann(addresses=["10.0.0.2"]), ["10.0.0.2"], [], auto_approve=True, prune_after=WEEK)
        self.assertEqual(res.pruned, ["10.0.0.3"])
        self.assertEqual(res.server.addresses, ["10.0.0.2"], "hand-added address survives")
        self.assertEqual(res.server.id, row.id)

    def test_only_the_latest_announced_set_is_scraped(self):
        # Office lease first, home Wi-Fi later: both stay on the row, one is
        # scraped - the one the machine named last.
        self.st.record_announcement(ann(addresses=["10.0.0.10"]), ["10.0.0.10"], [], auto_approve=True, prune_after=WEEK)
        res = self.st.record_announcement(ann(addresses=["192.168.1.8"]), ["192.168.1.8"], [], auto_approve=True, prune_after=WEEK)
        self.assertEqual(res.server.addresses, ["10.0.0.10", "192.168.1.8"])
        self.assertEqual(res.server.dormant_addresses, ["10.0.0.10"])
        doc = json.loads(self.st.targets_file.read_text())
        self.assertEqual(doc[0]["targets"], ["192.168.1.8:9100"])
        # Back at the office: the scraped set follows the announcement.
        res = self.st.record_announcement(ann(addresses=["10.0.0.10"]), ["10.0.0.10"], [], auto_approve=True, prune_after=WEEK)
        self.assertEqual(res.server.dormant_addresses, ["192.168.1.8"])
        doc = json.loads(self.st.targets_file.read_text())
        self.assertEqual(doc[0]["targets"], ["10.0.0.10:9100"])

    def test_addresses_announced_together_are_scraped_together(self):
        # A host with two routed NICs names both every time: neither is dormant.
        res = self.st.record_announcement(
            ann(addresses=["10.0.0.10", "10.0.1.10"]), ["10.0.0.10", "10.0.1.10"], [],
            auto_approve=True, prune_after=WEEK,
        )
        self.assertEqual(res.server.dormant_addresses, [])
        doc = json.loads(self.st.targets_file.read_text())
        self.assertEqual(doc[0]["targets"], ["10.0.0.10:9100", "10.0.1.10:9100"])

    def test_hand_added_addresses_are_scraped_regardless(self):
        # No stamp means nobody announced it, and it is never dormant.
        self.st.add(Server(name="lap", addresses=["10.0.0.1"], os=OSKind.linux, serial="SN-1"))
        self.st.record_announcement(ann(addresses=["10.0.0.3"]), ["10.0.0.3"], [], auto_approve=True, prune_after=WEEK)
        doc = json.loads(self.st.targets_file.read_text())
        self.assertEqual(doc[0]["targets"], ["10.0.0.1:9100", "10.0.0.3:9100"])

    def test_primary_is_never_pruned(self):
        self.st.record_announcement(ann(), ["10.0.0.10"], [], auto_approve=True, prune_after=WEEK)
        rows = stored_rows()
        rows[0]["address_seen"]["10.0.0.10"] = (datetime.now(timezone.utc) - timedelta(days=30)).isoformat()
        put_rows(self.st, rows)
        # An announcement of a *different* address: the stale primary stays.
        res = self.st.record_announcement(ann(addresses=["10.0.0.11"]), ["10.0.0.11"], [], auto_approve=True, prune_after=WEEK)
        self.assertEqual(res.server.addresses[0], "10.0.0.10")
        self.assertEqual(res.pruned, [])


class MatchTests(unittest.TestCase):
    """`match` is what agent.py probes on; its port must be the row's."""

    def setUp(self):
        self.st = fresh_store()

    def test_match_by_serial_returns_row_with_its_port(self):
        self.st.add(Server(name="custom", addresses=["10.0.0.1"], os=OSKind.linux, port=9200, serial="SN-1"))
        owner = self.st.match(ann(serial="SN-1", addresses=["10.0.9.9"], port=9100))
        self.assertIsNotNone(owner)
        self.assertEqual(owner.port, 9200)

    def test_match_by_primary_address(self):
        self.st.add(Server(name="hand", addresses=["10.0.0.1", "10.0.0.2"], os=OSKind.linux, port=9300))
        self.assertEqual(self.st.match(ann(addresses=["10.0.0.1"])).port, 9300)
        self.assertIsNone(self.st.match(ann(addresses=["10.0.0.2"])), "secondary address does not adopt")
        self.assertIsNone(self.st.match(ann(os=OSKind.windows, addresses=["10.0.0.1"])), "OS must agree")

    def test_no_match_for_new_machine(self):
        self.assertIsNone(self.st.match(ann()))

    def test_match_does_not_write(self):
        before = stored_rows()
        self.st.match(ann())
        self.assertEqual(stored_rows(), before)


class ReadJsonTests(unittest.TestCase):
    def test_missing_returns_default_but_corrupt_is_explicit(self):
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.assertEqual(read_json(root / "nope.json", {"d": 1}), {"d": 1})
        bad = root / "bad.json"
        bad.write_text("{not json")
        with self.assertRaises(json.JSONDecodeError):
            read_json(bad, [])

    def test_corrupt_inventory_cannot_be_overwritten_as_empty(self):
        # The old servers.json, on its way into an empty table: one that does
        # not parse stops the store being built, and is left as it was - not
        # read as an empty fleet, not deleted.
        from app.db import db

        db.execute("TRUNCATE servers")
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        data = root / "servers.json"
        data.write_text("{not json")
        with self.assertRaises(json.JSONDecodeError):
            ServerStore(data, root / "targets" / "servers.json")
        self.assertEqual(data.read_text(), "{not json")
        self.assertEqual(db.query("SELECT count(*) FROM servers")[0][0], 0)

    def test_retries_permission_error(self):
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        good = root / "ok.json"
        good.write_text('{"a": 1}')
        real = Path.read_text
        calls = {"n": 0}

        def flaky(self, *args, **kwargs):
            calls["n"] += 1
            if calls["n"] < 3:
                raise PermissionError(13, "in use")
            return real(self, *args, **kwargs)

        with mock.patch.object(Path, "read_text", flaky), mock.patch("app.store_docs.time.sleep"):
            self.assertEqual(read_json(good, None), {"a": 1})
        self.assertEqual(calls["n"], 3)

    def test_gives_up_eventually(self):
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        with mock.patch.object(Path, "read_text", side_effect=PermissionError(13, "locked")), \
             mock.patch("app.store_docs.time.sleep"):
            with self.assertRaises(PermissionError):
                read_json(root / "x.json", None)


if __name__ == "__main__":
    unittest.main()


class MergeIdentityTests(unittest.TestCase):
    """What a merge must not lose.

    The case behind these: a laptop was added by hand, moved to a new address,
    announced itself into a second row, and the two were merged into the older
    (hand-added) one. That row had no serial, so the merge dropped the only
    thing that could recognise the machine next time, and its primary address
    stayed the one nobody answers on - which is also the only address
    `match_in` considers. The next move would have made a third row.
    """

    def setUp(self):
        self.st = fresh_store()

    def test_the_serial_and_hostname_survive_a_merge_into_a_row_without_them(self):
        hand = self.st.add(Server(name="vaishnavi", addresses=["172.23.4.106"], os=OSKind.linux, port=9100))
        announced = self.st.add(Server(
            name="cipl1235", addresses=["172.23.4.113"], os=OSKind.linux, port=9100,
            serial="SN-1235", hostname="cipl1235",
        ))
        merged = self.st.merge(hand.id, announced.id)
        self.assertEqual(merged.id, hand.id, "the older row keeps its id, history and alerts")
        self.assertEqual(merged.name, "vaishnavi", "and the name a person chose")
        self.assertEqual(merged.serial, "SN-1235", "but it gains what identifies the machine")
        self.assertEqual(merged.hostname, "cipl1235")

    def test_the_target_keeps_its_own_serial(self):
        keep = self.st.add(Server(name="a", addresses=["10.0.0.1"], os=OSKind.linux, port=9100, serial="SN-A"))
        other = self.st.add(Server(name="b", addresses=["10.0.0.2"], os=OSKind.linux, port=9100, serial="SN-B"))
        self.assertEqual(self.st.merge(keep.id, other.id).serial, "SN-A")

    def test_the_freshest_address_becomes_primary(self):
        """`match_in` considers the primary only, so after a move it has to be
        the address the machine was last actually seen at."""
        now = datetime.now(timezone.utc)
        hand = self.st.add(Server(name="vaishnavi", addresses=["172.23.4.106"], os=OSKind.linux, port=9100))
        announced = self.st.add(Server(
            name="cipl1235", addresses=["172.23.4.113"], os=OSKind.linux, port=9100,
            serial="SN-1235", address_seen={"172.23.4.113": now},
        ))
        merged = self.st.merge(hand.id, announced.id)
        self.assertEqual(merged.addresses[0], "172.23.4.113")
        self.assertIn("172.23.4.106", merged.addresses)

    def test_addresses_nobody_has_announced_keep_their_order(self):
        a = self.st.add(Server(name="a", addresses=["10.0.0.1"], os=OSKind.linux, port=9100))
        b = self.st.add(Server(name="b", addresses=["10.0.0.3"], os=OSKind.linux, port=9100))
        self.assertEqual(self.st.merge(a.id, b.id).addresses, ["10.0.0.1", "10.0.0.3"])


class RecordHostnamesTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()
        self.row = self.st.add(Server(name="a", addresses=["10.0.0.1"], os=OSKind.linux, port=9100))

    def test_a_reported_hostname_is_remembered(self):
        self.assertEqual(self.st.record_hostnames({self.row.id: "CIPL1235"}), 1)
        self.assertEqual(self.st.get(self.row.id).hostname, "CIPL1235")

    def test_writing_the_same_name_again_changes_nothing(self):
        self.st.record_hostnames({self.row.id: "CIPL1235"})
        self.assertEqual(self.st.record_hostnames({self.row.id: "CIPL1235"}), 0)

    def test_nothing_new_takes_neither_the_write_lock_nor_the_write_read(self):
        """Every 20 seconds, almost always with nothing new: the rows as last
        read answer that, and the lock and the uncached read are for a change."""
        self.st.record_hostnames({self.row.id: "CIPL1235"})
        with mock.patch.object(self.st, "_for_write", side_effect=AssertionError("read for a write")):
            self.assertEqual(self.st.record_hostnames({self.row.id: "CIPL1235"}), 0)
            self.assertEqual(self.st.unassign_unknown_domains(set()), [])
            self.assertEqual(self.st.purge_trash(timedelta(days=30)), [])
        self.assertEqual(self.st.record_hostnames({self.row.id: "CIPL1236"}), 1, "a change still goes through")

    def test_a_row_that_stops_reporting_keeps_the_last_name(self):
        self.st.record_hostnames({self.row.id: "CIPL1235"})
        self.st.record_hostnames({})
        self.assertEqual(self.st.get(self.row.id).hostname, "CIPL1235")
