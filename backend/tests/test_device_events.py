"""SNMP traps and syslog from network devices (snmp_trap.py, syslog_parse.py,
events_receiver.py, device_events.py).

From the bytes up: the BER decoder against traps written out by hand, the
syslog formats devices actually send, the receiver's gate (an unknown sender
is counted and never stored), its per-device rate limit, the 30-day prune,
the schema upgrade, a datagram through a real socket into the table, and the
route - scoped exactly as the inventory is, written from both sides like
test_account_sides.py.
"""

from __future__ import annotations

import http.client
import socket
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from tests import _env
from tests.test_account_sides import SideFleet, client

from app import db as db_module
from app import device_events, events_receiver, snmp_trap, syslog_parse
from app.db import Database, db
from app.device_events import Event
from app.events_receiver import Inventory, Listener, RateLimiter, Receiver, Writer
from app.snmp_trap import TrapError

# ---------------------------------------------------------------------------
# Fixtures: real bytes
# ---------------------------------------------------------------------------

#: An SNMPv2c linkDown, community "public", as a switch sends it when port
#: Gi0/2 (ifIndex 2) loses its link. Written out by hand, field by field:
#:
#:   30 81 8a                        Message SEQUENCE, 138 bytes (long-form length)
#:     02 01 01                      version 1 = v2c
#:     04 06 7075626c6963            community "public"
#:     a7 7d                         SNMPv2-Trap-PDU, 125 bytes
#:       02 01 01                    request-id 1
#:       02 01 00  02 01 00          error-status 0, error-index 0
#:       30 72                       variable-bindings
#:         30 0e 06 08 2b06010201010300          sysUpTime.0 =
#:               43 02 3039                        TimeTicks 12345
#:         30 17 06 0a 2b060106030101040100      snmpTrapOID.0 =
#:               06 09 2b0601060301010503          linkDown (1.3.6.1.6.3.1.1.5.3)
#:         30 0f 06 0a 2b06010201020201 0102     ifIndex.2 = 2
#:               02 01 02
#:         30 0f 06 0a 2b06010201020201 0702     ifAdminStatus.2 = up(1)
#:               02 01 01
#:         30 0f 06 0a 2b06010201020201 0802     ifOperStatus.2 = down(2)
#:               02 01 02
#:         30 14 06 0b 2b060102011f0101010102    ifName.2 =
#:               04 05 4769302f32                  "Gi0/2"
V2C_LINK_DOWN = bytes.fromhex(
    "30818a" "020101" "04067075626c6963"
    "a77d" "020101" "020100" "020100"
    "3072"
    "300e" "06082b06010201010300" "43023039"
    "3017" "060a2b060106030101040100" "06092b0601060301010503"
    "300f" "060a2b060102010202010102" "020102"
    "300f" "060a2b060102010202010702" "020101"
    "300f" "060a2b060102010202010802" "020102"
    "3014" "060b2b060102011f0101010102" "04054769302f32"
)

#: An SNMPv1 linkUp (generic-trap 3) from agent 10.0.0.9, enterprise
#: 1.3.6.1.4.1.9 (Cisco), for ifIndex 3 with its ifDescr - the shape an older
#: IOS sends:
#:
#:   30 5a  02 01 00  04 06 "public"
#:     a4 4d                         Trap-PDU
#:       06 06 2b0601040109          enterprise 1.3.6.1.4.1.9
#:       40 04 0a000009              agent-addr 10.0.0.9
#:       02 01 03  02 01 00          generic-trap linkUp(3), specific-trap 0
#:       43 02 01f4                  time-stamp 500
#:       30 33 ...                   ifIndex.3 = 3, ifDescr.3 = "GigabitEthernet0/3"
V1_LINK_UP = bytes.fromhex(
    "305a02010004067075626c6963a44d06062b060104010940040a000009020103020100430201f4"
    "3033300f060a2b0601020102020101030201033020060a2b06010201020201020304124769676162697445746865726e6574302f33"
)


def v2c(trap_oid: str, *bindings: bytes, community: bytes = b"public", pdu: int = snmp_trap.TRAP_V2) -> bytes:
    """A v2c notification built with the module's own encoder, for the cases
    that differ from the fixtures above only in a detail."""
    t = snmp_trap

    def vb(oid, value):
        return t.tlv(t.SEQUENCE, t.encode_oid(oid) + value)

    body = vb(t.SYS_UPTIME, t.encode_int(100, t.TIMETICKS)) + vb(t.SNMP_TRAP_OID, t.encode_oid(trap_oid))
    body += b"".join(bindings)
    inner = t.encode_int(7) + t.encode_int(0) + t.encode_int(0) + t.tlv(t.SEQUENCE, body)
    return t.tlv(t.SEQUENCE, t.encode_int(1) + t.tlv(t.OCTET_STRING, community) + t.tlv(pdu, inner))


def sample(name: str, **labels) -> float:
    return events_receiver.REGISTRY.get_sample_value(name, labels) or 0.0


# ---------------------------------------------------------------------------
# The decoder
# ---------------------------------------------------------------------------


class TrapDecoderTests(unittest.TestCase):
    def test_a_hand_written_v2c_link_down(self):
        trap = snmp_trap.decode(V2C_LINK_DOWN)
        self.assertEqual(trap.version, "v2c")
        self.assertEqual(trap.community, "public")
        self.assertEqual(trap.trap_oid, snmp_trap.LINK_DOWN)
        self.assertEqual(trap.kind, "link_down")
        self.assertEqual(trap.uptime, 12345)
        self.assertEqual(trap.interface(), (2, "Gi0/2"))
        # sysUpTime and snmpTrapOID are read out; the rest are the bindings.
        self.assertEqual([oid for oid, _ in trap.bindings], [
            "1.3.6.1.2.1.2.2.1.1.2", "1.3.6.1.2.1.2.2.1.7.2", "1.3.6.1.2.1.2.2.1.8.2", "1.3.6.1.2.1.31.1.1.1.1.2",
        ])

    def test_the_encoder_writes_the_same_bytes_as_the_hand(self):
        t = snmp_trap
        rebuilt = v2c(
            t.LINK_DOWN,
            t.tlv(t.SEQUENCE, t.encode_oid("1.3.6.1.2.1.2.2.1.1.2") + t.encode_int(2)),
        )
        self.assertEqual(snmp_trap.decode(rebuilt).interface(), (2, None))
        # ifAlias, the port's description, when that is the only name sent.
        aliased = v2c(t.LINK_DOWN, t.tlv(t.SEQUENCE, t.encode_oid(t.IF_ALIAS + "7") + t.tlv(t.OCTET_STRING, b"uplink")))
        self.assertEqual(snmp_trap.decode(aliased).interface(), (7, "uplink"))
        self.assertEqual(t.encode_oid("1.3.6.1.6.3.1.1.5.3").hex(), "06092b0601060301010503")
        self.assertEqual(t.tlv(t.SEQUENCE, b"\x00" * 138)[:3].hex(), "30818a")

    def test_a_v1_link_up_maps_onto_the_same_oid(self):
        trap = snmp_trap.decode(V1_LINK_UP)
        self.assertEqual(trap.version, "v1")
        self.assertEqual(trap.trap_oid, snmp_trap.LINK_UP)
        self.assertEqual(trap.agent_address, "10.0.0.9")
        self.assertEqual(trap.uptime, 500)
        self.assertEqual(trap.interface(), (3, "GigabitEthernet0/3"))

    def test_the_generic_traps_and_an_enterprise_one(self):
        for oid, kind in ((snmp_trap.COLD_START, "cold_start"), (snmp_trap.WARM_START, "warm_start"),
                          (snmp_trap.AUTHENTICATION_FAILURE, "auth_failure"),
                          ("1.3.6.1.4.1.9.9.41.2.0.1", "trap")):
            with self.subTest(kind=kind):
                trap = snmp_trap.decode(v2c(oid))
                self.assertEqual((trap.trap_oid, trap.kind), (oid, kind))

    def test_a_v1_enterprise_specific_trap_is_enterprise_zero_specific(self):
        t = snmp_trap
        pdu = t.tlv(t.TRAP_V1, t.encode_oid("1.3.6.1.4.1.9") + t.tlv(t.IP_ADDRESS, bytes([10, 0, 0, 1]))
                    + t.encode_int(6) + t.encode_int(17) + t.encode_int(1, t.TIMETICKS) + t.tlv(t.SEQUENCE, b""))
        trap = t.decode(t.tlv(t.SEQUENCE, t.encode_int(0) + t.tlv(t.OCTET_STRING, b"c") + pdu))
        self.assertEqual(trap.trap_oid, "1.3.6.1.4.1.9.0.17")

    def test_an_inform_is_read_like_a_trap(self):
        trap = snmp_trap.decode(v2c(snmp_trap.COLD_START, pdu=snmp_trap.INFORM))
        self.assertTrue(trap.inform)
        self.assertEqual(trap.kind, "cold_start")

    def test_what_is_not_a_trap_is_refused(self):
        t = snmp_trap
        get_request = v2c(t.COLD_START, pdu=0xA0)
        v3 = t.tlv(t.SEQUENCE, t.encode_int(3) + t.tlv(t.SEQUENCE, b""))
        cases = {
            "empty": b"",
            "not BER": b"hello, world",
            "truncated": V2C_LINK_DOWN[:-3],
            "a length past the end": bytes.fromhex("3084ffffffff020101"),
            "indefinite length": bytes.fromhex("3080020101"),
            "a get-request": get_request,
            "SNMPv3": v3,
            "no snmpTrapOID": t.tlv(t.SEQUENCE, t.encode_int(1) + t.tlv(t.OCTET_STRING, b"p") + t.tlv(
                t.TRAP_V2, t.encode_int(1) + t.encode_int(0) + t.encode_int(0) + t.tlv(t.SEQUENCE, b""))),
        }
        for name, data in cases.items():
            with self.subTest(name), self.assertRaises(TrapError):
                snmp_trap.decode(data)

    def test_a_binding_flood_is_refused_not_walked(self):
        t = snmp_trap
        many = [t.tlv(t.SEQUENCE, t.encode_oid(f"1.3.6.1.4.1.1.{i}") + t.tlv(t.NULL, b"")) for i in range(100)]
        with self.assertRaises(TrapError):
            snmp_trap.decode(v2c(t.COLD_START, *many))

    def test_each_kind_of_value_is_read_as_the_plain_python_it_stands_for(self):
        t = snmp_trap

        def vb(oid, tag, content):
            return t.tlv(t.SEQUENCE, t.encode_oid(oid) + t.tlv(tag, content))

        trap = snmp_trap.decode(v2c(
            t.COLD_START,
            vb("1.3.6.1.4.1.1.1", t.COUNTER64, b"\x01\x00"),
            vb("1.3.6.1.4.1.1.2", t.GAUGE32, b""),
            vb("1.3.6.1.4.1.1.3", t.IP_ADDRESS, bytes([10, 0, 0, 9])),
            vb("1.3.6.1.4.1.1.4", t.NO_SUCH_INSTANCE, b""),
            vb("1.3.6.1.4.1.1.5", t.OPAQUE, b"\x9f"),
            vb("1.3.6.1.4.1.1.6", t.NULL, b""),
            t.tlv(t.SEQUENCE, t.encode_oid("1.3.6.1.4.1.1.7") + t.encode_oid("1.3.6.1.4.1.200.70000")),
        ))
        self.assertEqual(trap.bindings, [
            ("1.3.6.1.4.1.1.1", 256), ("1.3.6.1.4.1.1.2", 0), ("1.3.6.1.4.1.1.3", "10.0.0.9"),
            ("1.3.6.1.4.1.1.4", None), ("1.3.6.1.4.1.1.5", b"\x9f"), ("1.3.6.1.4.1.1.6", None),
            ("1.3.6.1.4.1.1.7", "1.3.6.1.4.1.200.70000"),
        ])

    def test_every_malformed_field_is_refused_with_a_reason(self):
        t = snmp_trap

        def message(version=1, community=b"public", pdu=t.TRAP_V2, inner=b""):
            return t.tlv(t.SEQUENCE, t.encode_int(version) + t.tlv(t.OCTET_STRING, community) + t.tlv(pdu, inner))

        def with_value(tag, content):
            return v2c(t.COLD_START, t.tlv(t.SEQUENCE, t.encode_oid("1.3.6.1.4.1.1") + t.tlv(tag, content)))

        header = t.encode_int(1) + t.encode_int(0) + t.encode_int(0)
        v1_fields = (t.encode_oid("1.3.6.1.4.1.9") + t.tlv(t.IP_ADDRESS, bytes(4)) + t.encode_int(3)
                     + t.encode_int(0) + t.encode_int(5, t.TIMETICKS))
        cases = {
            "no length": (b"\x30", "no length"),
            "a five-byte length": (bytes.fromhex("3085") + bytes(5), "more than four bytes"),
            "a length cut short": (bytes.fromhex("3082ff"), "length runs past"),
            "a multi-byte tag": (b"\x1f\x01\x00", "multi-byte tag"),
            "not a SEQUENCE": (t.encode_int(1), "does not start with a SEQUENCE"),
            "no version": (t.tlv(t.SEQUENCE, t.tlv(t.OCTET_STRING, b"x")), "no version"),
            "version 5": (message(version=5), "unknown SNMP version 5"),
            "no community": (t.tlv(t.SEQUENCE, t.encode_int(1) + t.encode_int(1)), "no community"),
            "a v1 get-request": (message(version=0, pdu=0xA0), "that is not a trap"),
            "a v1 trap out of shape": (message(version=0, pdu=t.TRAP_V1, inner=t.encode_int(0) * 5),
                                       "fields out of shape"),
            "a v1 trap with no bindings": (message(version=0, pdu=t.TRAP_V1, inner=v1_fields + t.encode_int(0)),
                                           "no variable bindings"),
            "a v2c header out of shape": (message(inner=t.encode_int(1) + t.tlv(t.NULL, b"")),
                                          "header out of shape"),
            "a v2c trap with no bindings": (message(inner=header + t.encode_int(0)), "no variable bindings"),
            "a binding that is no SEQUENCE": (message(inner=header + t.tlv(t.SEQUENCE, t.encode_int(1))),
                                              "is not a SEQUENCE"),
            "a binding named by no OID": (message(inner=header + t.tlv(t.SEQUENCE, t.tlv(
                t.SEQUENCE, t.encode_int(1) + t.tlv(t.NULL, b"")))), "name is not an OID"),
            "an empty INTEGER": (with_value(t.INTEGER, b""), "no content"),
            "a ten-byte INTEGER": (with_value(t.INTEGER, bytes(10)), "longer than SNMP allows"),
            "a ten-byte counter": (with_value(t.COUNTER32, bytes(10)), "longer than SNMP allows"),
            "an empty OID": (with_value(t.OBJECT_IDENTIFIER, b""), "an empty OBJECT IDENTIFIER"),
            "a huge OID": (with_value(t.OBJECT_IDENTIFIER, b"\x01" * 257), "longer than any trap uses"),
            "an OID cut mid-arc": (with_value(t.OBJECT_IDENTIFIER, b"\x2b\x86"), "ends mid-arc"),
            "a five-byte IpAddress": (with_value(t.IP_ADDRESS, bytes(5)), "not four bytes"),
            "an unknown type": (with_value(0x47, b""), "unknown type 0x47"),
        }
        for name, (data, reason) in cases.items():
            with self.subTest(name), self.assertRaises(TrapError) as caught:
                snmp_trap.decode(data)
            self.assertIn(reason, str(caught.exception), name)


# ---------------------------------------------------------------------------
# Syslog
# ---------------------------------------------------------------------------


class SyslogTests(unittest.TestCase):
    def test_rfc5424_with_structured_data(self):
        msg = syslog_parse.parse(
            b'<165>1 2026-09-27T10:00:00.003Z core-sw1 ifmgr 42 LINK [origin ip="10.0.0.9"][x a="b\\]c"] '
            b"\xef\xbb\xbfInterface ge-0/0/1 is down"
        )
        self.assertEqual((msg.facility, msg.severity, msg.format), (20, 5, "rfc5424"))
        self.assertEqual((msg.hostname, msg.app, msg.timestamp), ("core-sw1", "ifmgr", "2026-09-27T10:00:00.003Z"))
        self.assertEqual(msg.message, "Interface ge-0/0/1 is down")

    def test_rfc5424_with_nothing_in_it(self):
        msg = syslog_parse.parse(b"<14>1 - - - - - - hello")
        self.assertEqual((msg.hostname, msg.app, msg.timestamp, msg.message), (None, None, None, "hello"))

    def test_rfc3164(self):
        msg = syslog_parse.parse(b"<34>Oct 11 22:14:15 mymachine su[230]: 'su root' failed for lonvick")
        self.assertEqual((msg.facility, msg.severity, msg.format), (4, 2, "rfc3164"))
        self.assertEqual((msg.timestamp, msg.hostname, msg.app), ("Oct 11 22:14:15", "mymachine", "su"))
        self.assertEqual(msg.message, "'su root' failed for lonvick")

    def test_cisco_ios_with_a_sequence_number_and_no_hostname(self):
        msg = syslog_parse.parse(
            b"<187>123: *Mar  1 00:01:02.345: %LINK-3-UPDOWN: Interface GigabitEthernet1/0/5, changed state to down"
        )
        self.assertEqual((msg.facility, msg.severity), (23, 3))
        self.assertIsNone(msg.hostname)
        self.assertTrue(msg.message.startswith("%LINK-3-UPDOWN"))
        self.assertEqual(syslog_parse.link_event(msg.message), ("link_down", "GigabitEthernet1/0/5", False))

    def test_no_pri_at_all_is_user_notice(self):
        msg = syslog_parse.parse(b"port 3 link up")
        self.assertEqual((msg.facility, msg.severity, msg.message), (1, 5, "port 3 link up"))

    def test_link_events_in_each_vendor_s_words(self):
        cases = {
            "Line protocol on Interface Gi1/0/5, changed state to up": ("link_up", "Gi1/0/5", True),
            "Interface Gi1/0/6, changed state to administratively down": ("link_down", "Gi1/0/6", False),
            "SNMP_TRAP_LINK_DOWN: ifIndex 529, ifAdminStatus up(1), ifOperStatus down(2), ifName ge-0/0/1":
                ("link_down", "ge-0/0/1", False),
            "ports: port 12 is now off-line": ("link_down", "12", False),
            "ether1 link up (speed 1G, full duplex)": ("link_up", "ether1", False),
            "user admin logged in from 10.0.0.1": None,
        }
        for text, want in cases.items():
            with self.subTest(text):
                self.assertEqual(syslog_parse.link_event(text), want)


# ---------------------------------------------------------------------------
# The receiver's gate and limit
# ---------------------------------------------------------------------------

SWITCH = ("sw-1", "core-sw1", "active", {"addresses": ["10.9.0.1", "core-sw1.lan"], "hostname": "CORE-SW1"})


def inventory(*rows, resolved=None) -> Inventory:
    inv = Inventory(resolve=lambda host: (resolved or {}).get(host, []))
    inv.load(rows or [SWITCH])
    return inv


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class ReceiverTests(unittest.TestCase):
    def setUp(self):
        self.queued: list[Event] = []
        self.clock = Clock()

    def receiver(self, inv=None, **kw) -> Receiver:
        kw.setdefault("limiter", RateLimiter(rate_per_minute=60, burst=100))
        return Receiver(inv or inventory(), lambda e: self.queued.append(e) or True, clock=self.clock, **kw)

    def test_a_known_device_s_trap_is_queued_as_a_row(self):
        before = sample("unidash_device_link_events_total", server_id="sw-1", server_name="core-sw1",
                        port="Gi0/2", event="down", source="trap")
        got = self.receiver().handle("trap", V2C_LINK_DOWN, "10.9.0.1")
        self.assertEqual(len(got), 1)
        event = got[0]
        self.assertEqual((event.server_id, event.source, event.kind, event.port), ("sw-1", "trap", "link_down", "Gi0/2"))
        self.assertEqual(event.message, "Link down on Gi0/2")
        self.assertEqual(event.detail["trap_oid"], snmp_trap.LINK_DOWN)
        self.assertNotIn("public", repr(event.detail), "the community is a password and is never stored")
        self.assertEqual(sample("unidash_device_link_events_total", server_id="sw-1", server_name="core-sw1",
                                port="Gi0/2", event="down", source="trap"), before + 1)

    def test_an_unknown_sender_is_counted_and_dropped(self):
        before = sample("unidash_events_dropped_total", source="syslog", reason="unknown_sender")
        with self.assertLogs("unidash.events", "INFO") as logged:
            got = self.receiver().handle("syslog", b"<13>hello", "192.0.2.50")
            # Said once an hour per address, not once a datagram.
            self.receiver().handle("syslog", b"<13>hello", "192.0.2.50")
        self.assertEqual(got, [])
        self.assertEqual(self.queued, [], "nothing from an unknown sender reaches the table")
        self.assertEqual(sample("unidash_events_dropped_total", source="syslog", reason="unknown_sender"), before + 2)
        self.assertTrue(any("192.0.2.50" in line for line in logged.output))

    def test_a_flood_of_forged_senders_is_not_a_flood_of_log_lines(self):
        """The memory used to empty itself when full, so a forged source per
        datagram was a log line per datagram."""
        rx = self.receiver()
        with self.assertLogs("unidash.events", "INFO") as logged:
            for n in range(300):
                rx.handle("syslog", b"<13>x", f"198.51.{n // 250}.{n % 250}")
        self.assertEqual(len(logged.output), events_receiver.UNKNOWN_LOG_PER_MINUTE)
        self.clock.now += 61
        with self.assertLogs("unidash.events", "INFO") as later:
            rx.handle("syslog", b"<13>x", "203.0.113.9")
        self.assertIn(f"dropped {300 - events_receiver.UNKNOWN_LOG_PER_MINUTE} more", later.output[0])
        self.assertIn("203.0.113.9", later.output[1])

    def test_the_memory_of_unknown_senders_forgets_the_oldest_not_everyone(self):
        rx = self.receiver()
        with mock.patch.object(events_receiver, "UNKNOWN_LOG_PER_MINUTE", 10_000), \
             self.assertLogs("unidash.events", "INFO"):
            for n in range(events_receiver.UNKNOWN_REMEMBERED + 5):
                rx.handle("syslog", b"<13>x", f"198.51.100.{n}" if n < 250 else f"198.51.101.{n}")
        self.assertEqual(len(rx._unknown), events_receiver.UNKNOWN_REMEMBERED)
        self.assertNotIn("198.51.100.0", rx._unknown, "the oldest went")
        self.assertIn("198.51.100.5", rx._unknown, "the rest stayed")
        with self.assertNoLogs("unidash.events", "INFO"):
            rx.handle("syslog", b"<13>x", "198.51.100.5")

    def test_what_a_message_claims_is_not_believed_unless_told(self):
        # A v1 trap says it is from 10.0.0.9; a syslog line says CORE-SW1.
        inv = inventory(("sw-9", "edge", "active", {"addresses": ["10.0.0.9"]}), SWITCH)
        self.assertEqual(self.receiver(inv).handle("trap", V1_LINK_UP, "172.17.0.1"), [])
        self.assertEqual(self.receiver(inv).handle("syslog", b"<13>Mar  1 00:00:00 CORE-SW1 x: y", "172.17.0.1"), [])
        # Docker Desktop's mode: the real sender (the gateway) is unknown, so
        # the claim is looked up.
        trap = self.receiver(inv, match_reported=True).handle("trap", V1_LINK_UP, "172.17.0.1")
        self.assertEqual([e.server_id for e in trap], ["sw-9"])
        line = self.receiver(inv, match_reported=True).handle("syslog", b"<13>Mar  1 00:00:00 CORE-SW1 x: y", "172.17.0.1")
        self.assertEqual([e.server_id for e in line], ["sw-1"])

    def test_archived_trashed_and_non_listed_rows_are_not_heard(self):
        inv = inventory(
            ("a", "old", "archived", {"addresses": ["10.9.0.2"]}),
            ("t", "bin", "active", {"addresses": ["10.9.0.3"], "trashed_at": "2026-09-20T00:00:00Z"}),
            ("p", "new", "pending", {"addresses": ["10.9.0.4"]}),
        )
        self.assertIsNone(inv.by_address("10.9.0.2"))
        self.assertIsNone(inv.by_address("10.9.0.3"))
        self.assertEqual(inv.by_address("10.9.0.4").id, "p")

    def test_a_hostname_address_is_heard_at_what_it_resolves_to(self):
        inv = inventory(resolved={"core-sw1.lan": ["10.9.0.77"]})
        self.assertEqual(inv.by_address("10.9.0.77").id, "sw-1")

    def test_the_community_is_checked_when_one_is_set(self):
        before = sample("unidash_events_dropped_total", source="trap", reason="community")
        rx = self.receiver(communities=("s3cret",))
        self.assertEqual(rx.handle("trap", V2C_LINK_DOWN, "10.9.0.1"), [])
        self.assertEqual(sample("unidash_events_dropped_total", source="trap", reason="community"), before + 1)
        self.assertEqual(len(rx.handle("trap", v2c(snmp_trap.COLD_START, community=b"s3cret"), "10.9.0.1")), 1)

    def test_an_undecodable_trap_is_counted_and_dropped(self):
        before = sample("unidash_events_dropped_total", source="trap", reason="undecodable")
        self.assertEqual(self.receiver().handle("trap", b"\x30\x03\x02\x01", "10.9.0.1"), [])
        self.assertEqual(sample("unidash_events_dropped_total", source="trap", reason="undecodable"), before + 1)

    def test_a_syslog_link_line_is_a_link_event_and_its_echo_is_not_counted_twice(self):
        labels = dict(server_id="sw-1", server_name="core-sw1", port="Gi1/0/9", event="down", source="syslog")
        before = sample("unidash_device_link_events_total", **labels)
        rx = self.receiver()
        rx.handle("syslog", b"<187>%LINK-3-UPDOWN: Interface Gi1/0/9, changed state to down", "10.9.0.1")
        rx.handle("syslog", b"<189>%LINEPROTO-5-UPDOWN: Line protocol on Interface Gi1/0/9, changed state to down",
                  "10.9.0.1")
        self.assertEqual([e.kind for e in self.queued], ["link_down", "link_down"], "both are stored")
        self.assertEqual(sample("unidash_device_link_events_total", **labels), before + 1, "one flap, counted once")


class RateLimitTests(unittest.TestCase):
    def test_a_flapping_device_is_held_to_its_rate_and_the_gap_is_said(self):
        clock = Clock()
        queued: list[Event] = []
        rx = Receiver(inventory(), lambda e: queued.append(e) or True,
                      RateLimiter(rate_per_minute=60, burst=3), clock=clock)
        link = dict(server_id="sw-1", server_name="core-sw1", port="Gi0/2", event="down", source="trap")
        flaps_before = sample("unidash_device_link_events_total", **link)
        limited_before = sample("unidash_events_dropped_total", source="trap", reason="rate_limited")

        for _ in range(10):
            rx.handle("trap", V2C_LINK_DOWN, "10.9.0.1")
        self.assertEqual(len(queued), 3, "the burst, and nothing after it")
        self.assertEqual(sample("unidash_events_dropped_total", source="trap", reason="rate_limited"),
                         limited_before + 7)
        # Every flap still reaches the counter NetworkPortFlapping reads.
        self.assertEqual(sample("unidash_device_link_events_total", **link), flaps_before + 10)

        clock.now += 1.0  # one token back, at 60 a minute
        rx.handle("trap", V2C_LINK_DOWN, "10.9.0.1")
        marker, event = queued[3], queued[4]
        self.assertEqual((marker.kind, marker.source, marker.detail), ("suppressed", "receiver", {"suppressed": 7}))
        self.assertIn("7 events from this device were not stored", marker.message)
        self.assertEqual(event.kind, "link_down")

    def test_devices_have_a_bucket_each(self):
        limiter = RateLimiter(rate_per_minute=60, burst=1)
        self.assertEqual(limiter.take("a", 0.0), (True, 0))
        self.assertEqual(limiter.take("a", 0.0), (False, 0))
        self.assertEqual(limiter.take("b", 0.0), (True, 0))


# ---------------------------------------------------------------------------
# The table
# ---------------------------------------------------------------------------


class TableTests(unittest.TestCase):
    def setUp(self):
        db.execute("TRUNCATE device_events RESTART IDENTITY")

    def event(self, kind="syslog", at=None, **kw) -> Event:
        return Event(server_id=kw.pop("server_id", "sw-1"), source=kw.pop("source", "syslog"), kind=kind,
                     message=kw.pop("message", kind), at=at, **kw)

    def test_newest_first_and_the_link_filter(self):
        now = datetime.now(timezone.utc)
        device_events.insert([
            self.event("syslog", now - timedelta(minutes=3)),
            self.event("link_down", now - timedelta(minutes=2), port="Gi0/1"),
            self.event("link_up", now - timedelta(minutes=1), port="Gi0/1"),
            self.event("syslog", now, server_id="someone-else"),
        ])
        rows = device_events.recent("sw-1")
        self.assertEqual([r["kind"] for r in rows], ["link_up", "link_down", "syslog"])
        link = device_events.recent("sw-1", kinds=device_events.LINK_KINDS)
        self.assertEqual([r["kind"] for r in link], ["link_up", "link_down"])
        self.assertEqual(link[0]["port"], "Gi0/1")

    def test_the_prune_keeps_thirty_days_and_no_more(self):
        now = datetime.now(timezone.utc)
        device_events.insert([
            self.event(message="old", at=now - timedelta(days=31)),
            self.event(message="recent", at=now - timedelta(days=29)),
        ])
        # Asked for 90, it still prunes at 30: the setting cannot lengthen it.
        self.assertEqual(device_events.prune(90), 1)
        self.assertEqual([r["message"] for r in device_events.recent("sw-1")], ["recent"])
        self.assertEqual(device_events.retention_days(0), 30)
        self.assertEqual(device_events.retention_days(45), 30)
        self.assertEqual(device_events.retention_days(7), 7)

    def test_what_a_device_sends_is_made_storable(self):
        self.assertEqual(device_events.clean("a\x00b\x07c\td"), "a b c\td")
        self.assertEqual(len(device_events.clean("x" * 5000)), device_events.MESSAGE_MAX)

    def test_cleaning_only_the_part_kept_gives_the_answer_the_whole_walk_gave(self):
        import random
        import unicodedata

        def whole(value, limit):  # clean() as it was: every character walked
            text = "".join(" " if unicodedata.category(ch) == "Cc" and ch != "\t" else ch for ch in value)
            text = text.strip()
            return text if len(text) <= limit else text[: limit - 1] + "…"

        pieces = ["a", "b", " ", "\t", "\x00", "\x07", "\n", "\x85", " ", "é", "\x9f"]
        rng = random.Random(16)  # noqa: S311 - reproducible test inputs, not secrets
        for _ in range(3000):
            limit = rng.randint(1, 12)
            value = "".join(rng.choice(pieces) for _ in range(rng.randint(0, 30)))
            self.assertEqual(device_events.clean(value, limit), whole(value, limit), (value, limit))
        # A NUL straight from a syslog datagram, through to the table.
        writer = Writer()
        rx = Receiver(inventory(), writer.put, clock=Clock())
        self.assertEqual(len(rx.handle("syslog", b"<13>bad\x00byte", "10.9.0.1")), 1)
        writer.flush(timeout=0.1)
        self.assertEqual(device_events.recent("sw-1")[0]["message"], "bad byte")

    def test_a_database_that_refuses_a_batch_drops_it_and_says_so(self):
        def refuse(_batch):
            raise RuntimeError("database down")

        writer = Writer(insert=refuse)
        before = sample("unidash_events_dropped_total", source="syslog", reason="database")
        writer.put(self.event())
        with self.assertLogs("unidash.events", "WARNING"):
            self.assertEqual(writer.flush(timeout=0.1), 0)
        self.assertEqual(sample("unidash_events_dropped_total", source="syslog", reason="database"), before + 1)

    def test_a_full_queue_drops_rather_than_grows(self):
        writer = Writer(maxsize=100)
        for _ in range(100):
            self.assertTrue(writer.put(self.event()))
        self.assertFalse(writer.put(self.event()))


class SocketTests(unittest.TestCase):
    """A datagram through a real UDP socket, into the table."""

    def setUp(self):
        db.execute("TRUNCATE device_events RESTART IDENTITY")
        self.writer = Writer()
        inv = inventory(("sw-lo", "loopback-switch", "active", {"addresses": ["127.0.0.1"]}))
        self.listener = Listener(Receiver(inv, self.writer.put), bind="127.0.0.1", trap_port=0, syslog_port=0)
        self.addCleanup(self.listener.close)

    def send(self, source: str, data: bytes) -> None:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.sendto(data, ("127.0.0.1", self.listener.port(source)))

    def test_a_trap_and_a_syslog_line_arrive_as_rows(self):
        self.send("trap", V2C_LINK_DOWN)
        self.send("syslog", b"<189>%LINK-5-CHANGED: Interface Gi0/3, changed state to up")
        got = 0
        for _ in range(20):
            got += self.listener.poll(timeout=0.25)
            if got >= 2:
                break
        self.assertEqual(got, 2)
        self.assertEqual(self.writer.flush(timeout=1.0), 2)
        rows = device_events.recent("sw-lo")
        self.assertEqual({(r["source"], r["kind"], r["port"]) for r in rows},
                         {("trap", "link_down", "Gi0/2"), ("syslog", "link_up", "Gi0/3")})

    def test_a_flood_on_one_port_does_not_starve_the_other(self):
        heard = []

        class Recorder:
            def handle(self, source, data, host):
                heard.append(source)

        listener = Listener(Recorder(), bind="127.0.0.1", trap_port=0, syslog_port=0)
        self.addCleanup(listener.close)
        # A default receive buffer holds only ~220 of these in a container,
        # and the kernel drops the rest unread.
        listener.sockets["syslog"].setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1 << 20)
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            for _ in range(events_receiver.READ_PER_TURN + 40):
                s.sendto(b"<13>flood", ("127.0.0.1", listener.port("syslog")))
            s.sendto(V2C_LINK_DOWN, ("127.0.0.1", listener.port("trap")))
        time.sleep(0.2)
        got = listener.poll(timeout=0.5)
        self.assertLessEqual(heard.count("syslog"), events_receiver.READ_PER_TURN)
        self.assertIn("trap", heard, "the trap is read in the same turn as the flood")
        for _ in range(10):
            got += listener.poll(timeout=0.1)
        self.assertEqual(heard.count("trap"), 1)
        self.assertGreater(heard.count("syslog"), events_receiver.READ_PER_TURN, "and the rest of the flood after")


# ---------------------------------------------------------------------------
# The schema
# ---------------------------------------------------------------------------


class MigrationTests(unittest.TestCase):
    """An install from before device events, upgraded by a start of this version."""

    def tearDown(self):
        _env.reset_database()

    def _tables(self, cur) -> set[str]:
        cur.execute("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")
        return {r[0] for r in cur.fetchall()}

    def test_an_older_database_gets_the_table(self):
        old = Database(db.url)
        with old.connection().cursor() as cur:
            cur.execute("DROP TABLE IF EXISTS device_events")
            cur.execute("DELETE FROM schema_version")
            cur.execute("INSERT INTO schema_version (version) VALUES (9)")
            self.assertNotIn("device_events", self._tables(cur))
        upgraded = Database(db.url)
        self.assertTrue(upgraded.ensure_schema())
        upgraded._conn.close()
        with old.connection().cursor() as cur:
            self.assertIn("device_events", self._tables(cur))
            cur.execute("SELECT max(version) FROM schema_version")
            self.assertEqual(cur.fetchone()[0], db_module.SCHEMA_VERSION)
            cur.execute("SELECT indexname FROM pg_indexes WHERE tablename = 'device_events'")
            self.assertTrue({"device_events_server_at_idx", "device_events_at_idx"} <= {r[0] for r in cur.fetchall()})
        old._conn.close()

    def test_running_the_migration_twice_is_harmless(self):
        with db.transaction() as cur:
            cur.execute(db_module.MIGRATIONS)
            cur.execute(db_module.MIGRATIONS)
        self.assertEqual(db.query("SELECT count(*) FROM pg_class WHERE relname = 'device_events'")[0][0], 1)


# ---------------------------------------------------------------------------
# The route
# ---------------------------------------------------------------------------


class RouteTests(SideFleet):
    """Each kind of account sees the events of exactly the machines it sees."""

    def setUp(self):
        super().setUp()
        db.execute("TRUNCATE device_events RESTART IDENTITY")
        now = datetime.now(timezone.utc)
        device_events.insert([
            Event(server_id=self.switch, source="trap", kind="link_down", port="Gi0/2", message="Link down on Gi0/2",
                  severity=4, detail={"trap_oid": snmp_trap.LINK_DOWN}, at=now - timedelta(minutes=2)),
            Event(server_id=self.switch, source="syslog", kind="syslog", message="config changed", severity=5,
                  detail={"app": "cli"}, at=now - timedelta(minutes=1)),
            Event(server_id=self.linux_one, source="syslog", kind="syslog", message="on a server", at=now),
        ])

    def events(self, c, server_id, **params):
        return c.get(f"/api/servers/{server_id}/events", params=params)

    def test_each_kind_sees_the_events_of_its_side_and_no_other(self):
        sight = {
            "srv-viewer": {self.linux_one},
            # Every server - and still no network device.
            "srv-admin-all": {self.linux_one, self.linux_two},
            "net-viewer": {self.switch},
            "net-admin": {self.switch},
        }
        for kind, visible in sight.items():
            c = self.account(kind)
            for server_id in (self.switch, self.linux_one, self.linux_two):
                with self.subTest(kind=kind, server=server_id):
                    answer = self.events(c, server_id)
                    if server_id in visible:
                        self.assertEqual(answer.status_code, 200, answer.text)
                    else:
                        # 404, like every per-server route: an id outside its
                        # reach confirms nothing.
                        self.assertEqual(answer.status_code, 404, answer.text)
                        self.assertNotIn("config changed", answer.text)

    def test_newest_first_with_the_link_filter_and_where_to_send(self):
        body = self.events(self.admin, self.switch).json()
        self.assertEqual([e["message"] for e in body["events"]], ["config changed", "Link down on Gi0/2"])
        self.assertEqual(body["events"][1]["trap_oid"], snmp_trap.LINK_DOWN)
        self.assertEqual(body["events"][0]["app"], "cli")
        self.assertEqual(body["receiver"], {"address": None, "trap_port": 162, "syslog_port": 514,
                                            "retention_days": 30})
        link = self.events(self.admin, self.switch, kind="link").json()["events"]
        self.assertEqual([e["kind"] for e in link], ["link_down"])

    def test_signed_out_is_refused_and_a_bad_filter_is_a_422(self):
        self.assertEqual(self.events(client(), self.switch).status_code, 401)
        self.assertEqual(self.events(self.admin, self.switch, kind="everything").status_code, 422)
        self.assertEqual(self.events(self.admin, "no-such-server").status_code, 404)


# ---------------------------------------------------------------------------
# The receiver's edges, its timers and its own HTTP
# ---------------------------------------------------------------------------


class ReceiverEdgeTests(unittest.TestCase):
    def test_the_inventory_is_rebuilt_from_the_network_rows_in_the_table(self):
        rows = [("sw-db", "db-switch", "active", {"addresses": ["10.7.0.1"]})]
        inv = Inventory(resolve=lambda host: [])
        with mock.patch.object(events_receiver.db, "query", return_value=rows) as query:
            self.assertEqual(inv.refresh(), 1)
        self.assertIn("os = 'network'", query.call_args.args[0])
        self.assertEqual(inv.by_address("10.7.0.1").id, "sw-db")

    def test_no_address_and_no_claim_are_no_device(self):
        inv = inventory()
        self.assertIsNone(inv.by_address(None))
        self.assertIsNone(inv.by_reported(""))
        self.assertEqual(inv.by_reported("  core-sw1 ").id, "sw-1")

    def test_a_name_that_does_not_resolve_has_no_addresses(self):
        with mock.patch.object(socket, "getaddrinfo", side_effect=socket.gaierror("no such name")):
            self.assertEqual(events_receiver._resolve("nowhere.invalid"), [])
        with mock.patch.object(socket, "getaddrinfo", return_value=[(2, 2, 17, "", ("10.1.1.2", 0)),
                                                                   (2, 1, 6, "", ("10.1.1.1", 0)),
                                                                   (2, 2, 17, "", ("10.1.1.2", 0))]):
            self.assertEqual(events_receiver._resolve("twice.lan"), ["10.1.1.1", "10.1.1.2"])

    def test_idle_full_buckets_are_forgotten_and_owing_ones_are_kept(self):
        limiter = RateLimiter(rate_per_minute=60, burst=1)
        limiter.take("idle", 0.0)
        limiter.take("owing", 0.0)
        limiter.take("owing", 0.0)
        limiter._forget(100.0)
        self.assertEqual(set(limiter._buckets), {"owing"})

    def test_a_full_queue_is_counted_and_nothing_is_said_to_be_queued(self):
        rx = Receiver(inventory(), lambda e: False, RateLimiter(rate_per_minute=60, burst=10), clock=Clock())
        before = sample("unidash_events_dropped_total", source="syslog", reason="queue_full")
        self.assertEqual(rx.handle("syslog", b"<13>hello", "10.9.0.1"), [])
        self.assertEqual(sample("unidash_events_dropped_total", source="syslog", reason="queue_full"), before + 1)

    def test_link_series_past_the_cap_are_counted_as_other(self):
        rx = Receiver(inventory(), lambda e: True, RateLimiter(rate_per_minute=60, burst=100), clock=Clock())
        rx._link_series = {("sw-1", f"p{n}") for n in range(events_receiver.LINK_SERIES_MAX)}
        other = dict(server_id="sw-1", server_name="core-sw1", port="other", event="down", source="trap")
        before = sample("unidash_device_link_events_total", **other)
        rx.handle("trap", V2C_LINK_DOWN, "10.9.0.1")
        self.assertEqual(sample("unidash_device_link_events_total", **other), before + 1)
        self.assertNotIn(("sw-1", "Gi0/2"), rx._link_series)

    def test_the_writer_drains_what_is_left_when_told_to_stop(self):
        written = []
        writer = Writer(insert=lambda batch: written.extend(batch) or len(batch))
        for n in range(3):
            writer.put(Event(server_id="sw-1", source="trap", kind="syslog", message=str(n)))
        stop = mock.Mock()
        stop.is_set.side_effect = [False, True]
        writer.forever(stop)
        self.assertEqual([e.message for e in written], ["0", "1", "2"])
        self.assertTrue(writer.queue.empty())

    def test_an_unreadable_inventory_keeps_the_last_map_and_tries_again(self):
        inv = inventory()
        stop = mock.Mock()
        stop.is_set.side_effect = [False, True]
        with (mock.patch.object(inv, "refresh", side_effect=RuntimeError("database down")),
              self.assertLogs("unidash.events", "WARNING") as logged):
            events_receiver.refresh_forever(inv, stop)
        self.assertIn("keeping the last address map", logged.output[0])
        stop.wait.assert_called_once_with(events_receiver.INVENTORY_SECONDS)
        self.assertEqual(inv.by_address("10.9.0.1").id, "sw-1")

    def test_the_daily_prune_counts_what_it_deleted_and_survives_a_failure(self):
        stop = mock.Mock()
        stop.is_set.side_effect = [False, False, True]
        before = sample("unidash_events_pruned_total")
        with (mock.patch.object(device_events, "prune", side_effect=[4, RuntimeError("database down")]),
              self.assertLogs("unidash.events", "INFO") as logged):
            events_receiver.prune_forever(stop)
        self.assertEqual(sample("unidash_events_pruned_total"), before + 4)
        self.assertIn("4 row(s)", logged.output[0])
        self.assertIn("will try again tomorrow", logged.output[1])

    def test_a_datagram_the_receiver_chokes_on_is_logged_and_the_loop_goes_on(self):
        class Choking:
            def handle(self, source, data, host):
                raise ValueError("bad")

        listener = Listener(Choking(), bind="127.0.0.1", trap_port=0, syslog_port=0)
        self.addCleanup(listener.close)
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.sendto(b"<13>x", ("127.0.0.1", listener.port("syslog")))
        with self.assertLogs("unidash.events", "ERROR") as logged:
            got = 0
            for _ in range(20):
                got += listener.poll(timeout=0.25)
                if got:
                    break
        self.assertEqual(got, 1)
        self.assertIn("could not be handled", logged.output[0])

    def test_metrics_and_health_are_served_and_a_stalled_loop_is_a_503(self):
        listener = mock.Mock(heartbeat=time.monotonic())
        server = events_receiver.metrics_server(listener, port=0, bind="127.0.0.1")
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def get(path):
            conn = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
            conn.request("GET", path)
            answer = conn.getresponse()
            body = answer.read()
            conn.close()
            return answer.status, body

        status, body = get("/metrics")
        self.assertEqual(status, 200)
        self.assertIn(b"unidash_events_received_total", body)
        self.assertEqual(get("/healthz"), (200, b"ok\n"))
        self.assertEqual(get("/elsewhere"), (404, b"not found\n"))
        listener.heartbeat = time.monotonic() - events_receiver.HEALTHY_WITHIN - 1
        self.assertEqual(get("/healthz"), (503, b"stalled\n"))


if __name__ == "__main__":
    unittest.main()
