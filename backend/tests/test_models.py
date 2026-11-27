"""Model validation: announcements and domains."""

from __future__ import annotations

import unittest

from pydantic import ValidationError

from tests._helpers import fresh_domains

from app.domains import DomainCreate, DomainUpdate
from app.models import Announcement, OSKind, Server


class AnnouncementAddressTests(unittest.TestCase):
    def _ann(self, *addresses):
        return Announcement(serial="S", hostname="h", os=OSKind.linux, addresses=list(addresses))

    def test_ipv4_literals_accepted(self):
        self.assertEqual(self._ann("10.0.0.1", " 192.168.1.2 ").addresses, ["10.0.0.1", "192.168.1.2"])

    def test_hostname_refused(self):
        with self.assertRaises(ValidationError) as ctx:
            self._ann("box.example.com")
        self.assertIn("IP literal", str(ctx.exception))

    def test_loopback_multicast_unspecified_refused(self):
        for bad in ("127.0.0.1", "224.0.0.1", "0.0.0.0"):
            with self.assertRaises(ValidationError, msg=bad):
                self._ann(bad)

    def test_ipv6_refused_for_now(self):
        with self.assertRaises(ValidationError):
            self._ann("fd00::1")

    def test_invalid_ipv4_octet_refused(self):
        with self.assertRaises(ValidationError):
            self._ann("10.0.0.256")


class IPv6Tests(unittest.TestCase):
    """IPv6 is NOT supported, and this is where that is written down.

    It was implicit and contradictory: announcements refused it, `scan.py`
    carries IPv6Address handling, and `Server.targets` builds a target as
    f"{address}:{port}" - which for an IPv6 address produces `fe80::1:9100`,
    not the `[fe80::1]:9100` Prometheus requires. Unreachable today because
    validation refuses the address first, and a trap the day somebody relaxes
    that without reading this far.

    So the refusal is asserted at every door rather than at one, and the test
    below fails the moment a target string could be built wrong.
    """

    def test_an_ipv6_address_is_refused_on_a_server(self):
        with self.assertRaises(ValidationError) as ctx:
            Server(name="v6", addresses=["fd00::1"], os=OSKind.linux)
        self.assertIn("IPv4", str(ctx.exception))

    def test_an_ipv6_address_is_refused_beside_a_good_one(self):
        """A list is validated per entry, not just at its head."""
        with self.assertRaises(ValidationError):
            Server(name="v6", addresses=["10.0.0.1", "fd00::1"], os=OSKind.linux)

    def test_no_target_this_model_can_build_is_ambiguous(self):
        """The guard on the other side of the refusal.

        A target is `address:port`, which is only unambiguous while the address
        holds no colons of its own. If IPv6 is ever allowed in, this fails and
        points at the bracketing that has to be written with it.
        """
        server = Server(name="ok", addresses=["10.0.0.1", "10.0.0.2"], os=OSKind.linux)
        for target in server.targets:
            host, _, port = target.rpartition(":")
            self.assertNotIn(":", host, f"{target!r} needs brackets to be read correctly")
            self.assertTrue(port.isdigit(), f"{target!r} does not end in a port")


class DomainModelTests(unittest.TestCase):
    def test_blank_name_rejected_on_create(self):
        with self.assertRaises(ValidationError):
            DomainCreate(name="   ")
        with self.assertRaises(ValidationError):
            DomainCreate(name="")

    def test_blank_name_rejected_on_update_but_omitted_is_fine(self):
        with self.assertRaises(ValidationError):
            DomainUpdate(name="  ")
        self.assertIsNone(DomainUpdate().name)
        self.assertEqual(DomainUpdate(name=" Prod ").name, "Prod")

    def test_description_blank_becomes_none(self):
        self.assertIsNone(DomainCreate(name="x", description="   ").description)


class DomainStoreTests(unittest.TestCase):
    def setUp(self):
        self.ds = fresh_domains()

    def test_slug_clash(self):
        d = self.ds.add(DomainCreate(name="Prod DB"))
        self.assertEqual(d.id, "prod-db")
        with self.assertRaises(ValueError):
            self.ds.add(DomainCreate(name="prod-db"))
        with self.assertRaises(ValueError):
            self.ds.add(DomainCreate(name="  PROD   db "))
        self.assertEqual(len(self.ds.list()), 1)

    def test_list_sorted_and_delete(self):
        self.ds.add(DomainCreate(name="zeta"))
        self.ds.add(DomainCreate(name="Alpha"))
        self.assertEqual([d.name for d in self.ds.list()], ["Alpha", "zeta"])
        self.assertTrue(self.ds.delete("zeta"))
        self.assertFalse(self.ds.delete("zeta"))
        self.assertEqual(self.ds.ids(), {"alpha"})


if __name__ == "__main__":
    unittest.main()
