"""The reachability probe in front of every announced address.

A host announces the addresses it can see on itself, and those are not the
same set as the addresses this API can reach: a laptop reports its Wi-Fi
address from a network Prometheus cannot see, and adding it would only create
a target that reads as down. So every announced address is TCP-connected to on
the exporter port before the inventory is touched, and this is that check.

Against real sockets on loopback, not a mocked `socket`. The thing being
tested is "does a connect succeed", and a mock answers that question by
assumption. A listener is opened on an ephemeral port for reachable, and a
port that was bound and released for unreachable.

The announce route around this is covered by test_main.py; what is here is the
probe itself and the port it chooses, including the rule that an existing row
is probed on the port Prometheus scrapes it on rather than the one the
announcement asked for - a machine does not get to move its own scrape port by
announcing.
"""

from __future__ import annotations

import socket
import unittest

from tests import _env  # noqa: F401

from app.agent import check_reachability, probe_port, probes_by_tcp, reachable
from app.models import DEFAULT_PORTS, Announcement, Server


def listener() -> tuple[socket.socket, int]:
    """A listening socket on loopback, and the port it got."""
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen(8)
    return sock, sock.getsockname()[1]


def dead_port() -> int:
    """A port nothing is listening on - bound, read, then released."""
    sock, port = listener()
    sock.close()
    return port


class ReachableTests(unittest.TestCase):
    def setUp(self):
        self.sock, self.port = listener()
        self.addCleanup(self.sock.close)

    def test_something_listening_is_reachable(self):
        self.assertTrue(reachable("127.0.0.1", self.port, timeout=2.0))

    def test_nothing_listening_is_not(self):
        self.assertFalse(reachable("127.0.0.1", dead_port(), timeout=2.0))

    def test_an_address_that_cannot_be_resolved_is_not_reachable(self):
        # Not an exception: this runs inside a request, and a host sending a
        # nonsense address must get a 200 saying it was not added, not a 500.
        self.assertFalse(reachable("no-such-host.invalid", self.port, timeout=2.0))

    def test_an_unroutable_address_fails_within_the_timeout(self):
        # 192.0.2.0/24 is reserved for documentation and goes nowhere.
        self.assertFalse(reachable("192.0.2.1", 9182, timeout=0.2))


class CheckReachabilityTests(unittest.TestCase):
    def setUp(self):
        self.sock, self.port = listener()
        self.addCleanup(self.sock.close)
        self.dead = dead_port()

    def test_one_address_is_split_into_up_and_down(self):
        self.assertEqual(check_reachability(["127.0.0.1"], self.port), (["127.0.0.1"], []))
        self.assertEqual(check_reachability(["127.0.0.1"], self.dead), ([], ["127.0.0.1"]))

    def test_several_addresses_are_sorted_into_the_two_lists(self):
        second, second_port = listener()
        self.addCleanup(second.close)
        # Same address, different ports, so only the matching one answers.
        up, down = check_reachability(["127.0.0.1"], second_port)
        self.assertEqual((up, down), (["127.0.0.1"], []))

        up, down = check_reachability(["127.0.0.1", "192.0.2.1"], self.port)
        self.assertEqual(up, ["127.0.0.1"])
        self.assertEqual(down, ["192.0.2.1"])

    def test_the_reported_order_is_preserved(self):
        """The first reported address becomes a new row's primary, so a probe
        that reorders them changes which address Prometheus scrapes."""
        addresses = ["192.0.2.1", "127.0.0.1", "192.0.2.2", "127.0.0.1"]
        up, down = check_reachability(addresses, self.port)
        self.assertEqual(up, ["127.0.0.1", "127.0.0.1"])
        self.assertEqual(down, ["192.0.2.1", "192.0.2.2"])

    def test_nothing_to_probe_is_two_empty_lists(self):
        self.assertEqual(check_reachability([], self.port), ([], []))

    def test_several_unreachable_addresses_do_not_cost_one_timeout_each(self):
        """Probed in parallel: a host can report several, and serially a
        laptop with four dead addresses would hold the request open for four
        timeouts."""
        import time

        many = ["192.0.2.%d" % n for n in range(1, 9)]
        began = time.monotonic()
        up, down = check_reachability(many, 9182)
        elapsed = time.monotonic() - began
        self.assertEqual(up, [])
        self.assertEqual(len(down), 8)
        # The pool is 8 wide and the default timeout is 1.5s, so a serial
        # sweep would be around 12 seconds.
        self.assertLess(elapsed, 8.0, "the probes did not overlap")


class ProbePortTests(unittest.TestCase):
    """Which port the announced addresses are probed on."""

    def announcement(self, **fields):
        fields.setdefault("serial", "SER-1")
        fields.setdefault("hostname", "mihir")
        fields.setdefault("os", "windows")
        fields.setdefault("addresses", ["10.0.0.5"])
        return Announcement(**fields)

    def server(self, port: int) -> Server:
        return Server(id="s1", name="mihir", address="10.0.0.5", os="windows", port=port)

    def test_an_existing_row_is_probed_on_the_port_it_is_scraped_on(self):
        """The only port on which "reachable" means "will scrape". A machine
        does not get to move its own scrape port by announcing one."""
        ann = self.announcement(port=9999)
        self.assertEqual(probe_port(ann, self.server(9182)), 9182)

    def test_a_new_machine_is_probed_on_the_port_it_announced(self):
        self.assertEqual(probe_port(self.announcement(port=9100), None), 9100)

    def test_a_new_machine_that_named_no_port_gets_the_os_default(self):
        # The same choice the store makes when it creates the row.
        for os_name in ("windows", "linux"):
            ann = self.announcement(os=os_name, port=None)
            self.assertEqual(probe_port(ann, None), DEFAULT_PORTS[os_name], os_name)

    def test_a_network_device_is_never_probed_by_tcp(self):
        # Its port is SNMP's, and SNMP is UDP. The row decides, as for the port.
        device = Server(id="s2", name="core-sw1", address="10.0.0.9", os="network")
        self.assertEqual(device.port, 161)
        self.assertFalse(probes_by_tcp(self.announcement(os="network"), None))
        self.assertFalse(probes_by_tcp(self.announcement(os="linux"), device))
        self.assertTrue(probes_by_tcp(self.announcement(os="network"), self.server(9182)))
        self.assertTrue(probes_by_tcp(self.announcement(os="windows"), None))


if __name__ == "__main__":
    unittest.main()
