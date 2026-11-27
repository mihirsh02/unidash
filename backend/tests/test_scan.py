"""Scanner guard rails: address ranges, ports, redirects, one-at-a-time."""

from __future__ import annotations

import ipaddress
import unittest
from unittest import mock

from fastapi import HTTPException

from tests import _env  # noqa: F401
from tests._helpers import fresh_store

from app import scan


def addrs(text):
    return scan.expand_range(text)


class RangeTests(unittest.TestCase):
    def test_expand(self):
        self.assertEqual([str(a) for a in addrs("10.0.0.0/30")], ["10.0.0.1", "10.0.0.2"])
        self.assertEqual([str(a) for a in addrs("10.0.0.1-10.0.0.3")], ["10.0.0.1", "10.0.0.2", "10.0.0.3"])
        self.assertEqual([str(a) for a in addrs(" 10.0.0.9 ")], ["10.0.0.9"])
        self.assertEqual(len(addrs("10.0.0.0/22")), 1022)

    def test_expand_refusals(self):
        for bad in ("10.0.0.0/21", "10.0.0.5-10.0.0.1", "10.0.0.1-10.0.8.1", "banana", "10.0.0.1-fd00::1", "10.0.0.0/33"):
            with self.assertRaises(ValueError, msg=bad):
                addrs(bad)

    def test_private_ranges_allowed(self):
        for ok in ("10.0.0.0/24", "172.16.5.1-172.16.5.20", "192.168.1.1", "172.31.255.254", "fd00::1", "fc00::/126"):
            scan.check_allowed(addrs(ok), allow_public=False)

    def test_public_refused_by_default_allowed_with_flag(self):
        for public in ("8.8.8.8", "172.32.0.1", "100.64.0.1", "2001:db8::1", "203.0.113.0/30"):
            with self.assertRaises(ValueError, msg=public) as ctx:
                scan.check_allowed(addrs(public), allow_public=False)
            self.assertIn("UNIDASH_SCAN_ALLOW_PUBLIC", str(ctx.exception))
            scan.check_allowed(addrs(public), allow_public=True)

    def test_loopback_linklocal_multicast_always_refused(self):
        for bad, why in (("127.0.0.1", "loopback"), ("127.0.0.0/30", "loopback"), ("169.254.169.254", "link-local"),
                         ("fe80::1", "link-local"), ("224.0.0.1", "multicast"), ("ff02::1", "multicast"),
                         ("0.0.0.0", "unspecified"), ("::1", "loopback")):
            for allow_public in (False, True):
                with self.assertRaises(ValueError, msg=f"{bad} allow_public={allow_public}") as ctx:
                    scan.check_allowed(addrs(bad), allow_public=allow_public)
                self.assertIn(why, str(ctx.exception))

    def test_range_straddling_private_boundary_refused(self):
        with self.assertRaises(ValueError):
            scan.check_allowed(addrs("172.31.255.250-172.32.0.5"), allow_public=False)

    def test_ipv4_mapped_ipv6_judged_by_inner_address(self):
        scan.check_allowed([ipaddress.ip_address("::ffff:10.1.2.3")], allow_public=False)
        with self.assertRaises(ValueError):
            scan.check_allowed([ipaddress.ip_address("::ffff:127.0.0.1")], allow_public=True)

    def test_module_default_is_private_only(self):
        self.assertFalse(scan.ALLOW_PUBLIC)
        with self.assertRaises(ValueError):
            scan.check_allowed(addrs("8.8.8.8"))


class PortTests(unittest.TestCase):
    def test_known_ports_only_by_default(self):
        self.assertEqual(scan.check_ports([9182, 9100, 9100], allow_any=False), [9100, 9182])
        with self.assertRaises(ValueError):
            scan.check_ports([9256], allow_any=False)  # process-exporter is gone with the old agents
        with self.assertRaises(ValueError) as ctx:
            scan.check_ports([9100, 22], allow_any=False)
        self.assertIn("22", str(ctx.exception))
        self.assertIn("UNIDASH_SCAN_ANY_PORT", str(ctx.exception))
        self.assertEqual(scan.check_ports([22, 80], allow_any=True), [22, 80])

    def test_no_ports(self):
        with self.assertRaises(ValueError):
            scan.check_ports([0, 70000], allow_any=True)
        self.assertFalse(scan.ALLOW_ANY_PORT)


class ProbeSafetyTests(unittest.TestCase):
    def test_redirects_are_not_followed(self):
        handler = scan._NoRedirect()
        self.assertIsNone(handler.redirect_request(None, None, 302, "Found", {}, "http://169.254.169.254/"))

    def test_opener_has_no_proxy_and_no_redirect(self):
        kinds = {type(h).__name__ for h in scan._opener.handlers}
        self.assertIn("_NoRedirect", kinds)
        self.assertNotIn("HTTPRedirectHandler", kinds)
        # build_opener does not register a ProxyHandler with no proxies (it
        # has no handler methods), which is exactly the "no proxy" we want;
        # what must not be there is one carrying the environment's proxies.
        for h in scan._opener.handlers:
            if type(h).__name__ == "ProxyHandler":
                self.assertEqual(h.proxies, {})


class RouteTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()

    def test_bad_range_and_bad_port_are_400(self):
        with self.assertRaises(HTTPException) as ctx:
            scan.scan(scan.ScanRequest(range="8.8.8.8"), self.st, None)
        self.assertEqual(ctx.exception.status_code, 400)
        with self.assertRaises(HTTPException) as ctx:
            scan.scan(scan.ScanRequest(range="10.0.0.1", ports=[22]), self.st, None)
        self.assertEqual(ctx.exception.status_code, 400)

    def test_second_concurrent_scan_is_429(self):
        self.assertTrue(scan._scan_slot.acquire(blocking=False))
        try:
            with self.assertRaises(HTTPException) as ctx:
                scan.scan(scan.ScanRequest(range="10.0.0.1"), self.st, None)
            self.assertEqual(ctx.exception.status_code, 429)
        finally:
            scan._scan_slot.release()
        # Released: the slot is free again (no network: the probe is stubbed).
        with mock.patch.object(scan, "_probe", return_value=None):
            result = scan.scan(scan.ScanRequest(range="10.0.0.1"), self.st, None)
        self.assertEqual(result.hits, [])
        self.assertTrue(scan._scan_slot.acquire(blocking=False))
        scan._scan_slot.release()


if __name__ == "__main__":
    unittest.main()
