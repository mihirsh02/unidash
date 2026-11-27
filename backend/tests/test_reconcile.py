"""Automatic merging of a machine added twice: at add time by name, and from
the hostname the machine reports."""

from __future__ import annotations

import threading
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from tests import _env  # noqa: F401
from tests._helpers import fresh_store

from app import reconcile
from app.models import OSKind, Server, ServerState
from app.store import TargetClash

T0 = datetime(2026, 9, 1, tzinfo=timezone.utc)


def row(name, address, os=OSKind.windows, created=T0, **extra):
    return Server(name=name, addresses=[address], os=os, created_at=created, **extra)


def envelope(label, rows):
    return {
        "status": "success",
        "data": {"result": [{"metric": {"server_id": sid, label: host}, "value": [0, "1"]} for sid, host in rows]},
    }


class AddOrAbsorbTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()
        self.mihir = self.st.add(row("mihir", "192.168.1.7"))

    def test_same_name_os_port_adds_the_address_to_the_existing_row(self):
        result, absorbed = self.st.add_or_absorb(row("Mihir", "192.168.1.4"))
        self.assertTrue(absorbed)
        self.assertEqual(result.id, self.mihir.id)
        self.assertEqual(result.addresses, ["192.168.1.7", "192.168.1.4"])
        self.assertEqual(len(self.st.list()), 1)

    def test_different_os_or_port_or_name_creates_a_row(self):
        for candidate in (
            row("mihir", "10.0.0.2", os=OSKind.linux),
            row("mihir", "10.0.0.3", port=9999),
            row("mihir-2", "10.0.0.4"),
        ):
            _, absorbed = self.st.add_or_absorb(candidate)
            self.assertFalse(absorbed, candidate.name)
        self.assertEqual(len(self.st.list()), 4)

    def test_address_already_scraped_elsewhere_is_still_refused(self):
        self.st.add(row("anish", "172.23.4.112"))
        with self.assertRaises(TargetClash):
            self.st.add_or_absorb(row("mihir", "172.23.4.112"))

    def test_address_already_on_the_row_changes_nothing(self):
        result, absorbed = self.st.add_or_absorb(row("mihir", "192.168.1.7"))
        self.assertTrue(absorbed)
        self.assertEqual(result.addresses, ["192.168.1.7"])

    def test_a_trashed_row_does_not_absorb(self):
        self.st.replace(Server(**{**self.mihir.model_dump(exclude={"address", "expires_at"}), "state": ServerState.trashed}))
        _, absorbed = self.st.add_or_absorb(row("mihir", "192.168.1.4"))
        self.assertFalse(absorbed)


class DuplicatesTests(unittest.TestCase):
    def test_newer_unannounced_row_folds_into_the_oldest(self):
        old = row("mihir", "192.168.1.7")
        new = row("mihir-new", "192.168.1.4", created=T0 + timedelta(days=1))
        pairs = reconcile.duplicates([new, old], {old.id: "CIPL1000", new.id: "cipl1000"})
        self.assertEqual(pairs, [(old.id, new.id)])

    def test_an_announced_row_folds_into_the_hand_added_one_it_duplicates(self):
        """The common case: a row added by hand, then the machine announces
        from a new address and makes a second row. It used to be refused
        because merging would have dropped the announced row's serial; the
        store now carries the serial onto the target, so it can go ahead."""
        old = row("a", "10.0.0.1")
        new = row("b", "10.0.0.2", created=T0 + timedelta(days=1), serial="SN-2")
        self.assertEqual(reconcile.duplicates([old, new], {old.id: "H", new.id: "H"}), [(old.id, new.id)])

    def test_two_announced_rows_are_left_to_a_person(self):
        """Both have serials, so the agent already tells them apart - two
        machines with one hostname, or one machine mid-reinstall. Neither is
        a thing to guess at."""
        old = row("a", "10.0.0.1", serial="SN-1")
        new = row("b", "10.0.0.2", created=T0 + timedelta(days=1), serial="SN-2")
        self.assertEqual(reconcile.duplicates([old, new], {old.id: "H", new.id: "H"}), [])

    def test_a_silent_row_is_matched_on_the_hostname_it_last_reported(self):
        """The case this module used to miss entirely: the machine moved, so
        the old row answers nobody and reports no hostname now. What it said
        when it was last scraped is what identifies it."""
        moved = row("vaishnavi", "172.23.4.106", os=OSKind.linux, port=9100, hostname="cipl1235")
        fresh = row("cipl1235", "172.23.4.113", os=OSKind.linux, port=9100,
                    created=T0 + timedelta(days=1), serial="SN-9")
        # Only the new row is answering.
        pairs = reconcile.duplicates([moved, fresh], {fresh.id: "cipl1235"})
        self.assertEqual(pairs, [(moved.id, fresh.id)])

    def test_rows_in_different_domains_are_never_merged(self):
        """A hostname is what a machine says about itself; one team's row must
        not fold into another team's by saying the same thing."""
        a = row("a", "10.0.0.1", os=OSKind.linux, port=9100, domain="team-a")
        b = row("b", "10.0.0.2", os=OSKind.linux, port=9100, domain="team-b",
                created=T0 + timedelta(days=1))
        self.assertEqual(reconcile.duplicates([a, b], {a.id: "ubuntu", b.id: "ubuntu"}), [])
        c = row("c", "10.0.0.3", os=OSKind.linux, port=9100, domain="team-a",
                created=T0 + timedelta(days=2))
        self.assertEqual(reconcile.duplicates([a, b, c], {a.id: "ubuntu", b.id: "ubuntu", c.id: "ubuntu"}),
                         [(a.id, c.id)])

    def test_an_unfiled_row_folds_into_the_filed_one(self):
        """The laptop re-added by an admin as cipl1000 (no domain) beside its
        old row `mihir` (domain `it`, announced, so it has a serial). The first
        version of the domain rule treated "no domain" as a domain of its own,
        and they sat side by side for good."""
        mihir = row("mihir", "172.23.4.91", domain="it", serial="4KT5NL3", hostname="CIPL1000")
        cipl = row("cipl1000", "172.23.4.109", created=T0 + timedelta(days=14))
        self.assertEqual(reconcile.duplicates([mihir, cipl], {cipl.id: "CIPL1000"}), [(mihir.id, cipl.id)])

    def test_the_filed_row_is_the_target_even_when_it_is_newer(self):
        """Folding the filed row into an older unfiled one would take the
        machine out of its team's domain."""
        old_unfiled = row("a", "10.0.0.1")
        newer_filed = row("b", "10.0.0.2", domain="it", created=T0 + timedelta(days=1))
        self.assertEqual(reconcile.duplicates([old_unfiled, newer_filed], {old_unfiled.id: "H", newer_filed.id: "H"}),
                         [(newer_filed.id, old_unfiled.id)])

    def test_with_two_domains_involved_an_unfiled_row_is_left_to_a_person(self):
        a = row("a", "10.0.0.1", domain="team-a")
        b = row("b", "10.0.0.2", domain="team-b", created=T0 + timedelta(days=1))
        loose = row("c", "10.0.0.3", created=T0 + timedelta(days=2))
        self.assertEqual(reconcile.duplicates([a, b, loose], {a.id: "H", b.id: "H", loose.id: "H"}), [])

    def test_two_wsl_distributions_on_one_host_are_not_one_machine(self):
        """A WSL distribution reports its Windows host's hostname, so two of
        them on one laptop look identical: same name, both Linux, both 9100.
        The OS check separates a guest from its host but not a guest from its
        sibling, so wsl rows are excluded outright."""
        ubuntu = row("mihir-wsl-ubuntu", "172.19.0.5", os=OSKind.linux, port=9100, platform="wsl")
        debian = row("mihir-wsl-debian", "172.19.0.6", os=OSKind.linux, port=9100,
                     created=T0 + timedelta(days=1), platform="wsl")
        hostnames = {ubuntu.id: "CIPL1000", debian.id: "CIPL1000"}
        self.assertEqual(reconcile.duplicates([ubuntu, debian], hostnames), [])

    def test_os_and_port_separate_groups(self):
        host = row("mihir", "192.168.1.7")
        wsl = row("mihir-wsl", "172.19.0.5", os=OSKind.linux, created=T0 + timedelta(days=1))
        other_port = row("mihir-b", "192.168.1.9", port=9999, created=T0 + timedelta(days=2))
        hostnames = {host.id: "CIPL1000", wsl.id: "CIPL1000", other_port.id: "CIPL1000"}
        self.assertEqual(reconcile.duplicates([host, wsl, other_port], hostnames), [])

    def test_inactive_and_unknown_hostnames_are_ignored(self):
        old = row("a", "10.0.0.1")
        parked = row("b", "10.0.0.2", created=T0 + timedelta(days=1), state=ServerState.inactive)
        silent = row("c", "10.0.0.3", created=T0 + timedelta(days=2))
        self.assertEqual(reconcile.duplicates([old, parked, silent], {old.id: "H", parked.id: "H"}), [])


class RunOnceTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()
        self.old = self.st.add(row("mihir", "192.168.1.7"))
        self.new = self.st.add(row("mihir laptop", "192.168.1.4", created=T0 + timedelta(days=1)))

    def _query(self, hostnames_windows, hostnames_linux=()):
        def query(expr):
            if "windows_os_hostname" in expr:
                return envelope("hostname", hostnames_windows)
            return envelope("nodename", hostnames_linux)

        return query

    def test_merges_and_reports(self):
        with mock.patch.object(reconcile.db, "audit") as audit:
            lines = reconcile.run_once(self.st, self._query([(self.old.id, "CIPL1000"), (self.new.id, "CIPL1000")]))
        audit.assert_called_once()
        self.assertEqual(audit.call_args.args[0], "server.merged")
        self.assertEqual(audit.call_args.kwargs["actor"], "reconcile")
        self.assertEqual(len(lines), 1)
        self.assertIn("mihir laptop", lines[0])
        rows = self.st.list()
        self.assertEqual([s.id for s in rows], [self.old.id])
        self.assertEqual(rows[0].addresses, ["192.168.1.7", "192.168.1.4"])

    def test_a_silent_row_merges_and_the_report_names_its_last_hostname(self):
        """Production, 2026-09-17 to 09-23: the row being folded INTO had gone
        quiet, so it was grouped on the hostname it last reported - and the
        report line then looked it up among the live ones, raised KeyError
        after the merge had already happened, and threw away the rest of the
        pass."""
        st = fresh_store()
        quiet = st.add(row("vaishnavi", "172.23.4.106", os=OSKind.linux, port=9100, hostname="cipl1235"))
        loud = st.add(row("cipl1235", "172.23.4.113", os=OSKind.linux, port=9100,
                          created=T0 + timedelta(days=1)))
        lines = reconcile.run_once(st, self._query([], [(loud.id, "cipl1235")]))
        self.assertEqual(len(lines), 1)
        self.assertIn("'cipl1235'", lines[0])
        self.assertEqual([s.id for s in st.list()], [quiet.id])

    def _moved_twice(self, new_answers=True):
        """Production, 2026-09-28: Vaishnavi already held two addresses, both
        dead, and the machine turned up a third time as cipl1235. The merge
        was over the limit, refused, and the two cards stayed apart."""
        st = fresh_store()
        quiet = st.add(Server(name="Vaishnavi", addresses=["172.23.4.106", "172.23.10.182"],
                              os=OSKind.linux, port=9100, hostname="cipl1235", created_at=T0))
        loud = st.add(row("cipl1235", "172.23.4.113", os=OSKind.linux, port=9100,
                          created=T0 + timedelta(days=1)))
        up = {(quiet.id, "172.23.4.106"): "0", (quiet.id, "172.23.10.182"): "0",
              (loud.id, "172.23.4.113"): "1" if new_answers else "0"}

        def query(expr):
            if expr == reconcile.UP_QUERY:
                return {"status": "success", "data": {"result": [
                    {"metric": {"server_id": sid, "instance": f"{a}:9100"}, "value": [0, v]}
                    for (sid, a), v in up.items()]}}
            return envelope("nodename", [(loud.id, "cipl1235")])

        return st, quiet, query

    def test_a_merge_over_the_limit_drops_addresses_nobody_answers_on(self):
        st, quiet, query = self._moved_twice()
        with mock.patch.object(reconcile.db, "audit") as audit:
            lines = reconcile.run_once(st, query)
        self.assertEqual(len(lines), 1, lines)
        self.assertIn("dropped 172.23.4.106 (not answering)", lines[0])
        self.assertEqual(audit.call_args.kwargs["dropped"], ["172.23.4.106"])
        rows = st.list()
        self.assertEqual([s.id for s in rows], [quiet.id])
        self.assertEqual(sorted(rows[0].addresses), ["172.23.10.182", "172.23.4.113"])

    def test_nothing_is_dropped_when_no_address_of_the_pair_answers(self):
        st, _, query = self._moved_twice(new_answers=False)
        reconcile._refused.clear()
        with self.assertLogs("unidash.reconcile", level="WARNING") as caught:
            self.assertEqual(reconcile.run_once(st, query), [])
        self.assertIn("at most 2", caught.output[0])
        self.assertEqual(len(st.list()), 2)

    def test_nothing_reported_nothing_merged(self):
        self.assertEqual(reconcile.run_once(self.st, lambda expr: {"status": "error", "error": "down"}), [])
        self.assertEqual(len(self.st.list()), 2)

    def test_different_hostnames_stay_apart(self):
        lines = reconcile.run_once(self.st, self._query([(self.old.id, "CIPL1000"), (self.new.id, "OTHER")]))
        self.assertEqual(lines, [])
        self.assertEqual(len(self.st.list()), 2)

    def test_forever_returns_at_once_when_disabled(self):
        stop = threading.Event()
        reconcile.forever(self.st, self._query([]), stop, every=0)
        self.assertEqual(len(self.st.list()), 2)

    def test_a_merge_that_no_longer_qualifies_is_skipped_not_raised(self):
        """The rows are read, then merged, and a dashboard edit can land in
        between - a rename, a trash, an address moved. The next pass looks
        again, so losing this one costs nothing; raising would end the pass
        and leave the merges after it undone."""
        query = self._query([(self.old.id, "CIPL1000"), (self.new.id, "CIPL1000")])
        with mock.patch.object(type(self.st), "merge",
                               side_effect=ValueError("row changed underneath")):
            with self.assertLogs("unidash.reconcile", level="INFO") as caught:
                lines = reconcile.run_once(self.st, query)
        self.assertEqual(lines, [], "a merge that did not happen was reported as if it had")
        self.assertIn("did not merge", caught.output[0])
        self.assertEqual(len(self.st.list()), 2)

    def test_a_row_that_vanished_between_the_read_and_the_merge_is_skipped(self):
        query = self._query([(self.old.id, "CIPL1000"), (self.new.id, "CIPL1000")])
        with mock.patch.object(type(self.st), "merge", side_effect=KeyError(self.new.id)):
            with self.assertLogs("unidash.reconcile", level="INFO"):
                self.assertEqual(reconcile.run_once(self.st, query), [])


class ForeverTests(unittest.TestCase):
    """The lifespan thread. Its one hard rule is that it does not stop."""

    def setUp(self):
        self.st = fresh_store()

    def test_it_runs_passes_until_it_is_asked_to_stop(self):
        stop = threading.Event()
        passes = []

        def query(expr):
            passes.append(expr)
            if len(passes) >= 2:
                stop.set()
            return {"status": "success", "data": {"result": []}}

        reconcile.forever(self.st, query, stop, every=0.01)
        self.assertGreaterEqual(len(passes), 2)

    def test_a_pass_that_raises_is_logged_and_the_timer_survives_it(self):
        """A bad pass must not kill the loop: the merge it failed on would
        then never be retried, and nothing would say the thread had gone."""
        stop = threading.Event()
        calls = []

        def failing(store, query):
            calls.append(1)
            if len(calls) >= 3:
                stop.set()
            raise RuntimeError("Prometheus said something unexpected")

        with mock.patch.object(reconcile, "run_once", failing):
            with self.assertLogs("unidash.reconcile", level="ERROR") as caught:
                reconcile.forever(self.st, lambda expr: {}, stop, every=0.01)
        self.assertGreaterEqual(len(calls), 3, "the loop stopped at the first failure")
        self.assertIn("reconcile pass failed", caught.output[0])

    def test_it_waits_before_the_first_look(self):
        # Prometheus needs a moment after a restart; a pass that runs before
        # it has scraped anything reports no hostnames and does nothing.
        stop = threading.Event()
        stop.set()
        with mock.patch.object(reconcile, "run_once") as run_once:
            reconcile.forever(self.st, lambda expr: {}, stop, every=30)
        run_once.assert_not_called()


if __name__ == "__main__":
    unittest.main()
