"""Platforms and the "runs on" link: WSL guests and their Windows hosts."""

from __future__ import annotations

import json
import unittest
from datetime import timedelta
from typing import get_args

from fastapi import HTTPException
from pydantic import ValidationError

from tests import _env  # noqa: F401
from tests._helpers import fresh_store

from app.api import servers as servers_api
from app.models import Announcement, OSKind, PlatformKind, Server, ServerUpdate

WEEK = timedelta(days=7)


def ann(serial="WSL-1", hostname="CIPL1000", addresses=("172.19.0.5",), **extra):
    return Announcement(serial=serial, hostname=hostname, os=OSKind.linux, addresses=list(addresses), **extra)


class ModelTests(unittest.TestCase):
    def test_platform_and_host_default_to_none(self):
        s = Server(name="box", addresses=["10.0.0.1"], os=OSKind.linux)
        self.assertIsNone(s.platform)
        self.assertIsNone(s.host_id)

    def test_blank_host_id_reads_as_none(self):
        s = Server(name="box", addresses=["10.0.0.1"], os=OSKind.linux, host_id="  ")
        self.assertIsNone(s.host_id)

    def test_update_accepts_the_platform_kinds_or_empty_only(self):
        self.assertEqual(ServerUpdate(platform="wsl").platform, "wsl")
        self.assertEqual(ServerUpdate(platform="vm").platform, "vm")
        self.assertEqual(ServerUpdate(platform="").platform, "")
        # The hypervisor is what the dashboard reads off the firmware; the
        # inventory only ever holds the kind.
        with self.assertRaises(ValidationError):
            ServerUpdate(platform="hyperv")

    def test_update_offers_exactly_the_platform_kinds(self):
        """The PATCH literal is written out by hand; a kind added to the enum
        and not to it would be a platform nobody could set from the page."""
        allowed = set(get_args(get_args(ServerUpdate.model_fields["platform"].annotation)[0]))
        self.assertEqual(allowed, {""} | {kind.value for kind in PlatformKind})

    def test_a_virtual_machine_is_a_platform_of_any_os(self):
        s = Server(name="guest", addresses=["10.0.0.5"], os=OSKind.windows, platform="vm")
        self.assertEqual(s.platform, PlatformKind.vm)

    def test_announcement_host_serial_is_stripped(self):
        self.assertEqual(ann(platform="wsl", host_serial=" 4KT5NL3 ").host_serial, "4KT5NL3")
        self.assertIsNone(ann(host_serial="   ").host_serial)
        self.assertEqual(ann(platform="wsl").platform, PlatformKind.wsl)


class AnnouncementLinkTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()
        self.host = self.st.add(
            Server(name="mihir", addresses=["192.168.1.7"], os=OSKind.windows, serial="4KT5NL3")
        )

    def test_wsl_announcement_links_to_host_by_serial(self):
        res = self.st.record_announcement(
            ann(platform="wsl", host_serial="4KT5NL3"), ["172.19.0.5"], [], auto_approve=True, prune_after=WEEK
        )
        self.assertTrue(res.created)
        self.assertEqual(res.server.platform, PlatformKind.wsl)
        self.assertEqual(res.server.host_id, self.host.id)

    def test_unknown_host_serial_leaves_no_link(self):
        res = self.st.record_announcement(
            ann(platform="wsl", host_serial="NOBODY"), ["172.19.0.5"], [], auto_approve=True, prune_after=WEEK
        )
        self.assertEqual(res.server.platform, PlatformKind.wsl)
        self.assertIsNone(res.server.host_id)

    def test_announcement_without_host_keeps_a_hand_set_link(self):
        guest = self.st.add(
            Server(name="wsl", addresses=["172.19.0.5"], os=OSKind.linux, serial="WSL-1", host_id=self.host.id)
        )
        # Interop disabled: the guest says it is WSL but cannot name its host.
        res = self.st.record_announcement(ann(platform="wsl"), ["172.19.0.5"], [], auto_approve=True, prune_after=WEEK)
        self.assertEqual(res.server.id, guest.id)
        self.assertEqual(res.server.host_id, self.host.id)
        self.assertEqual(res.server.platform, PlatformKind.wsl)

    def test_a_machine_never_becomes_its_own_host(self):
        # A Linux box whose own serial is sent as host_serial (a buggy agent).
        res = self.st.record_announcement(
            ann(serial="SELF", host_serial="SELF"), ["172.19.0.5"], [], auto_approve=True, prune_after=WEEK
        )
        self.assertIsNone(res.server.host_id)


class TargetLabelTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()
        self.host = self.st.add(Server(name="mihir", addresses=["192.168.1.7"], os=OSKind.windows))
        self.guest = self.st.add(
            Server(name="wsl", addresses=["172.19.0.5"], os=OSKind.linux, platform=PlatformKind.wsl, host_id=self.host.id)
        )
        self.lone = self.st.add(Server(name="lone", addresses=["10.0.0.9"], os=OSKind.linux))

    def _labels(self):
        doc = json.loads(self.st.targets_file.read_text(encoding="utf-8"))
        return {entry["labels"]["server_name"]: entry["labels"] for entry in doc}

    def test_host_server_id_is_own_id_for_hardware_and_hosts_id_for_a_guest(self):
        labels = self._labels()
        self.assertEqual(labels["mihir"]["host_server_id"], self.host.id)
        self.assertEqual(labels["lone"]["host_server_id"], self.lone.id)
        self.assertEqual(labels["wsl"]["host_server_id"], self.host.id)

    def test_platform_label_only_on_guests(self):
        labels = self._labels()
        self.assertEqual(labels["wsl"]["platform"], "wsl")
        self.assertNotIn("platform", labels["mihir"])
        self.assertNotIn("platform", labels["lone"])

    def test_a_virtual_machine_is_labelled_as_one_and_stays_its_own_hardware(self):
        """A VM with no host in the fleet: `platform="vm"` on its targets, and
        its own id as `host_server_id`, so the WSL mute rule never matches it."""
        vm = self.st.add(Server(name="vm", addresses=["10.0.0.11"], os=OSKind.linux, platform=PlatformKind.vm))
        labels = self._labels()
        self.assertEqual(labels["vm"]["platform"], "vm")
        self.assertEqual(labels["vm"]["host_server_id"], vm.id)

    def test_deleting_the_host_frees_the_guest(self):
        self.assertTrue(self.st.delete(self.host.id))
        guest = self.st.get(self.guest.id)
        self.assertIsNone(guest.host_id)
        self.assertEqual(self._labels()["wsl"]["host_server_id"], self.guest.id)

    def test_dangling_host_reference_falls_back_to_own_id(self):
        # A row whose host id points at nothing (edited by hand, restored from
        # an older backup) is still scraped, and labelled as its own hardware.
        self.st.add(Server(name="orphan", addresses=["10.0.0.10"], os=OSKind.linux, host_id="gone"))
        labels = self._labels()
        self.assertEqual(labels["orphan"]["host_server_id"], labels["orphan"]["server_id"])


class RouteCheckTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()
        self.a = self.st.add(Server(name="a", addresses=["10.0.0.1"], os=OSKind.windows))
        self.b = self.st.add(Server(name="b", addresses=["10.0.0.2"], os=OSKind.linux))

    def test_empty_clears(self):
        self.assertIsNone(servers_api._check_host("", self.b.id, self.st))
        self.assertIsNone(servers_api._check_host(None, self.b.id, self.st))

    def test_valid_host_passes_through(self):
        self.assertEqual(servers_api._check_host(self.a.id, self.b.id, self.st), self.a.id)

    def test_self_and_unknown_refused(self):
        with self.assertRaises(HTTPException) as ctx:
            servers_api._check_host(self.b.id, self.b.id, self.st)
        self.assertEqual(ctx.exception.status_code, 400)
        with self.assertRaises(HTTPException) as ctx:
            servers_api._check_host("nope", self.b.id, self.st)
        self.assertEqual(ctx.exception.status_code, 400)

    def test_two_machine_loop_refused(self):
        self.st.replace(Server(**{**self.b.model_dump(exclude={"address", "expires_at"}), "host_id": self.a.id}))
        with self.assertRaises(HTTPException) as ctx:
            servers_api._check_host(self.b.id, self.a.id, self.st)
        self.assertIn("loop", ctx.exception.detail)


if __name__ == "__main__":
    unittest.main()
