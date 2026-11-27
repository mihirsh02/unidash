"""SNMP v1 and v2c traps, decoded from the bytes a device sends.

A switch that loses a link says so at once, in a trap, and a poll every 30
seconds does not: a port that goes down and comes back between two scrapes
never appears in ifOperStatus at all. The events receiver (events_receiver.py)
listens for those traps, and this module turns one datagram into a `Trap`.

Standard library only, on purpose. A trap is a handful of nested BER TLVs -
a SEQUENCE holding a version, a community and one PDU of variable bindings -
and the part of ASN.1 BER that SNMP v1/v2c uses is small: definite lengths,
single-byte tags, and eleven types. A general ASN.1 package would be a new
dependency, reviewed and pinned in requirements.lock, to parse what fits on a
screen; so this is that screen, and nothing more:

* **Refuses rather than guesses.** A length that runs past the datagram, a
  tag it does not know in a place that matters, an indefinite length (which
  BER allows and SNMP forbids), a constructed value where a plain one belongs:
  each is a `TrapError`, which the receiver counts as undecodable and drops.
  There is no depth to limit - the decoder walks the one fixed shape, message
  > PDU > bindings > binding > value, without recursing, and a SEQUENCE in a
  value's place is an unknown value type (`_value`). Nothing
  here allocates in proportion to a length field, so a datagram that claims
  to be four gigabytes costs what its real 60 bytes cost.
* **v3 is refused**, by version number. Its PDUs are encrypted and its user
  model is a subsystem of its own; the owner's devices send v1 or v2c, and
  OPERATIONS.md says so.
* **Informs are decoded like traps but not answered.** An InformRequest wants
  a Response back, which would make this a UDP responder to anyone who can
  reach the port; a device configured for informs retries, and OPERATIONS.md
  says to configure traps.

What a trap means comes from its trap OID - v2c carries it as the second
variable binding (snmpTrapOID.0), v1 as generic-trap / enterprise /
specific-trap, which RFC 3584 maps onto the same OIDs - so both versions end
up with the one `trap_oid` and the rest of UniDash never asks which it was.
"""

from __future__ import annotations

import ipaddress
from dataclasses import dataclass, field
from typing import Any, Optional

# ---------------------------------------------------------------------------
# BER
# ---------------------------------------------------------------------------

INTEGER = 0x02
OCTET_STRING = 0x04
NULL = 0x05
OBJECT_IDENTIFIER = 0x06
SEQUENCE = 0x30
IP_ADDRESS = 0x40
COUNTER32 = 0x41
GAUGE32 = 0x42
TIMETICKS = 0x43
OPAQUE = 0x44
COUNTER64 = 0x46
NO_SUCH_OBJECT = 0x80
NO_SUCH_INSTANCE = 0x81
END_OF_MIB_VIEW = 0x82

#: The PDUs that carry a notification. GetRequest and the rest are what a
#: manager sends, never a device, and are refused.
TRAP_V1 = 0xA4
INFORM = 0xA6
TRAP_V2 = 0xA7

#: More bindings than any trap carries - linkDown has four or five - so a
#: datagram packed with thousands of tiny ones is refused, not walked.
MAX_BINDINGS = 64


class TrapError(ValueError):
    """The datagram is not an SNMP v1/v2c notification this module can read."""


def _length(data: bytes, pos: int) -> tuple[int, int]:
    """The length at data[pos], and where its content starts."""
    if pos >= len(data):
        raise TrapError("truncated: no length")
    first = data[pos]
    pos += 1
    if first < 0x80:
        return first, pos
    count = first & 0x7F
    if count == 0:
        raise TrapError("indefinite length, which SNMP does not use")
    if count > 4:
        raise TrapError("length of more than four bytes")
    if pos + count > len(data):
        raise TrapError("truncated: length runs past the datagram")
    value = int.from_bytes(data[pos:pos + count], "big")
    return value, pos + count


def _tlv(data: bytes, pos: int, end: int) -> tuple[int, int, int]:
    """One TLV inside data[pos:end]: its tag, where its content starts and ends."""
    if pos >= end:
        raise TrapError("truncated: expected a value")
    tag = data[pos]
    if tag & 0x1F == 0x1F:
        raise TrapError("multi-byte tag, which SNMP does not use")
    length, start = _length(data, pos + 1)
    stop = start + length
    if stop > end:
        raise TrapError("truncated: a value runs past its container")
    return tag, start, stop


def _integer(content: bytes) -> int:
    if not content:
        raise TrapError("an INTEGER with no content")
    if len(content) > 9:
        raise TrapError("an INTEGER longer than SNMP allows")
    return int.from_bytes(content, "big", signed=True)


def _unsigned(content: bytes) -> int:
    if len(content) > 9:
        raise TrapError("a counter longer than SNMP allows")
    return int.from_bytes(content, "big", signed=False) if content else 0


def _oid(content: bytes) -> str:
    """An OBJECT IDENTIFIER as dotted text."""
    if not content:
        raise TrapError("an empty OBJECT IDENTIFIER")
    if len(content) > 256:
        raise TrapError("an OBJECT IDENTIFIER longer than any trap uses")
    arcs: list[int] = []
    value = 0
    for byte in content:
        value = (value << 7) | (byte & 0x7F)
        if not byte & 0x80:
            arcs.append(value)
            value = 0
    if content[-1] & 0x80:
        raise TrapError("an OBJECT IDENTIFIER that ends mid-arc")
    first = arcs[0]
    # The first byte packs two arcs: 40 * X + Y, X being 0, 1 or 2.
    head = [min(first // 40, 2), first - 40 * min(first // 40, 2)]
    return ".".join(str(a) for a in head + arcs[1:])


def _value(tag: int, content: bytes) -> Any:
    """A variable binding's value, as the plain Python it stands for."""
    if tag == INTEGER:
        return _integer(content)
    if tag in (OCTET_STRING, OPAQUE):
        return content
    if tag == NULL:
        return None
    if tag == OBJECT_IDENTIFIER:
        return _oid(content)
    if tag == IP_ADDRESS:
        if len(content) != 4:
            raise TrapError("an IpAddress that is not four bytes")
        return str(ipaddress.IPv4Address(content))
    if tag in (COUNTER32, GAUGE32, TIMETICKS, COUNTER64):
        return _unsigned(content)
    if tag in (NO_SUCH_OBJECT, NO_SUCH_INSTANCE, END_OF_MIB_VIEW):
        return None
    raise TrapError(f"a value of unknown type 0x{tag:02x}")


def _bindings(data: bytes, start: int, end: int) -> list[tuple[str, Any]]:
    """The VarBindList between start and end, as (oid, value) pairs."""
    out: list[tuple[str, Any]] = []
    pos = start
    while pos < end:
        tag, b_start, b_end = _tlv(data, pos, end)
        if tag != SEQUENCE:
            raise TrapError("a variable binding that is not a SEQUENCE")
        n_tag, n_start, n_end = _tlv(data, b_start, b_end)
        if n_tag != OBJECT_IDENTIFIER:
            raise TrapError("a variable binding whose name is not an OID")
        v_tag, v_start, v_end = _tlv(data, n_end, b_end)
        out.append((_oid(data[n_start:n_end]), _value(v_tag, data[v_start:v_end])))
        if len(out) > MAX_BINDINGS:
            raise TrapError(f"more than {MAX_BINDINGS} variable bindings")
        pos = b_end
    return out


# ---------------------------------------------------------------------------
# What a trap means
# ---------------------------------------------------------------------------

SYS_UPTIME = "1.3.6.1.2.1.1.3.0"
SNMP_TRAP_OID = "1.3.6.1.6.3.1.1.4.1.0"
#: snmpTrapAddress.0 - the original sender, added by a device that forwards
#: another's traps (RFC 3584). v2c has no agent-addr field; this is its stand-in.
SNMP_TRAP_ADDRESS = "1.3.6.1.6.3.18.1.3.0"

#: The generic traps (RFC 3418 / 3584), by the OID v2c names them with.
COLD_START = "1.3.6.1.6.3.1.1.5.1"
WARM_START = "1.3.6.1.6.3.1.1.5.2"
LINK_DOWN = "1.3.6.1.6.3.1.1.5.3"
LINK_UP = "1.3.6.1.6.3.1.1.5.4"
AUTHENTICATION_FAILURE = "1.3.6.1.6.3.1.1.5.5"
EGP_NEIGHBOR_LOSS = "1.3.6.1.6.3.1.1.5.6"

#: v1 generic-trap 0..5 as those OIDs; 6 is enterpriseSpecific (below).
_V1_GENERIC = (COLD_START, WARM_START, LINK_DOWN, LINK_UP, AUTHENTICATION_FAILURE, EGP_NEIGHBOR_LOSS)

#: What UniDash calls each one it knows: the `kind` a stored event carries,
#: which the panel filters and the metrics label on. Every other trap is
#: stored as kind "trap" with its OID beside it.
KINDS = {
    COLD_START: "cold_start",
    WARM_START: "warm_start",
    LINK_DOWN: "link_down",
    LINK_UP: "link_up",
    AUTHENTICATION_FAILURE: "auth_failure",
}

# IF-MIB columns a linkDown/linkUp carries, each followed by .<ifIndex>.
IF_INDEX = "1.3.6.1.2.1.2.2.1.1."
IF_DESCR = "1.3.6.1.2.1.2.2.1.2."
IF_ADMIN_STATUS = "1.3.6.1.2.1.2.2.1.7."
IF_OPER_STATUS = "1.3.6.1.2.1.2.2.1.8."
IF_NAME = "1.3.6.1.2.1.31.1.1.1.1."
IF_ALIAS = "1.3.6.1.2.1.31.1.1.1.18."


@dataclass
class Trap:
    """One notification, as much of it as UniDash reads."""

    version: str                 # "v1" or "v2c"
    community: str
    trap_oid: str
    uptime: Optional[int] = None  # the sender's sysUpTime, hundredths of a second
    #: The address the trap says it is from: v1's agent-addr, or v2c's
    #: snmpTrapAddress.0 when a forwarder added one. Not what the receiver
    #: matches on unless told to (events_receiver.MATCH_REPORTED).
    agent_address: Optional[str] = None
    inform: bool = False
    bindings: list[tuple[str, Any]] = field(default_factory=list)

    @property
    def kind(self) -> str:
        return KINDS.get(self.trap_oid, "trap")

    def interface(self) -> tuple[Optional[int], Optional[str]]:
        """(ifIndex, a name for the port) from a link trap's bindings.

        The name is ifName when the device sent it, else ifDescr (Cisco sends
        that), else ifAlias (the description somebody gave the port - the
        only name some devices put in a trap), else None; the index is
        ifIndex's value, or the index the
        ifAdminStatus / ifOperStatus bindings are keyed by, which is all a
        minimal RFC 2863 linkDown carries.
        """
        index: Optional[int] = None
        names: dict[str, str] = {}
        for oid, value in self.bindings:
            for prefix in (IF_INDEX, IF_ADMIN_STATUS, IF_OPER_STATUS, IF_DESCR, IF_NAME, IF_ALIAS):
                if oid.startswith(prefix) and oid[len(prefix):].isdigit():
                    if index is None:
                        index = int(oid[len(prefix):])
                    if prefix in (IF_DESCR, IF_NAME, IF_ALIAS) and isinstance(value, bytes):
                        names[prefix] = value.decode("utf-8", "replace").strip()
                    if prefix == IF_INDEX and isinstance(value, int):
                        index = value
        name = names.get(IF_NAME) or names.get(IF_DESCR) or names.get(IF_ALIAS) or None
        return index, name


def decode(data: bytes) -> Trap:
    """One datagram as a Trap. Raises TrapError for anything else."""
    tag, start, end = _tlv(data, 0, len(data))
    if tag != SEQUENCE:
        raise TrapError("not an SNMP message: it does not start with a SEQUENCE")
    v_tag, v_start, v_end = _tlv(data, start, end)
    if v_tag != INTEGER:
        raise TrapError("not an SNMP message: no version")
    version = _integer(data[v_start:v_end])
    if version == 3:
        raise TrapError("SNMPv3, which this receiver does not read")
    if version not in (0, 1):
        raise TrapError(f"unknown SNMP version {version}")
    c_tag, c_start, c_end = _tlv(data, v_end, end)
    if c_tag != OCTET_STRING:
        raise TrapError("not an SNMP message: no community")
    community = data[c_start:c_end].decode("utf-8", "replace")
    p_tag, p_start, p_end = _tlv(data, c_end, end)

    if version == 0:
        if p_tag != TRAP_V1:
            raise TrapError(f"an SNMPv1 PDU 0x{p_tag:02x} that is not a trap")
        return _v1(data, p_start, p_end, community)
    if p_tag not in (TRAP_V2, INFORM):
        raise TrapError(f"an SNMPv2c PDU 0x{p_tag:02x} that is not a trap")
    return _v2(data, p_start, p_end, community, inform=p_tag == INFORM)


def _v1(data: bytes, start: int, end: int, community: str) -> Trap:
    fields = []
    pos = start
    # enterprise, agent-addr, generic-trap, specific-trap, time-stamp
    for _ in range(5):
        tag, v_start, v_end = _tlv(data, pos, end)
        fields.append((tag, data[v_start:v_end]))
        pos = v_end
    (e_tag, enterprise), (a_tag, agent), (g_tag, generic), (s_tag, specific), (t_tag, stamp) = fields
    if e_tag != OBJECT_IDENTIFIER or a_tag != IP_ADDRESS or g_tag != INTEGER or s_tag != INTEGER:
        raise TrapError("an SNMPv1 trap with its fields out of shape")
    b_tag, b_start, b_end = _tlv(data, pos, end)
    if b_tag != SEQUENCE:
        raise TrapError("an SNMPv1 trap with no variable bindings")
    enterprise_oid = _oid(enterprise)
    generic_trap = _integer(generic)
    specific_trap = _integer(specific)
    # RFC 3584 3.1: the generic traps map to their snmpTraps OIDs; an
    # enterprise-specific one to enterprise.0.specific.
    if 0 <= generic_trap < len(_V1_GENERIC):
        trap_oid = _V1_GENERIC[generic_trap]
    else:
        trap_oid = f"{enterprise_oid}.0.{specific_trap}"
    return Trap(
        version="v1",
        community=community,
        trap_oid=trap_oid,
        uptime=_unsigned(stamp) if t_tag == TIMETICKS else None,
        agent_address=_value(IP_ADDRESS, agent),
        bindings=_bindings(data, b_start, b_end),
    )


def _v2(data: bytes, start: int, end: int, community: str, *, inform: bool) -> Trap:
    pos = start
    # request-id, error-status, error-index
    for _ in range(3):
        tag, _s, pos = _tlv(data, pos, end)
        if tag != INTEGER:
            raise TrapError("an SNMPv2c trap with its header out of shape")
    b_tag, b_start, b_end = _tlv(data, pos, end)
    if b_tag != SEQUENCE:
        raise TrapError("an SNMPv2c trap with no variable bindings")
    bindings = _bindings(data, b_start, b_end)
    # RFC 3416 4.2.6: sysUpTime.0 first, snmpTrapOID.0 second. A device that
    # gets the order wrong is still read, by name.
    named = dict(bindings[:4])
    trap_oid = named.get(SNMP_TRAP_OID)
    if not isinstance(trap_oid, str):
        raise TrapError("an SNMPv2c trap without snmpTrapOID.0")
    uptime = named.get(SYS_UPTIME)
    reported = next((v for o, v in bindings if o == SNMP_TRAP_ADDRESS and isinstance(v, str)), None)
    return Trap(
        version="v2c",
        community=community,
        trap_oid=trap_oid,
        uptime=uptime if isinstance(uptime, int) else None,
        agent_address=reported,
        inform=inform,
        bindings=[(o, v) for o, v in bindings if o not in (SYS_UPTIME, SNMP_TRAP_OID)],
    )


# ---------------------------------------------------------------------------
# Encoding - for the tests' fixtures, and nothing in the receiver
# ---------------------------------------------------------------------------
# The decoder's fixtures are real bytes, written out in the tests by hand;
# these build the same shapes so a test can also make a trap with a detail
# changed without hand-editing length bytes. Kept beside the decoder so the
# two are read together.


def encode_length(n: int) -> bytes:
    if n < 0x80:
        return bytes([n])
    body = n.to_bytes((n.bit_length() + 7) // 8, "big")
    return bytes([0x80 | len(body)]) + body


def tlv(tag: int, content: bytes) -> bytes:
    return bytes([tag]) + encode_length(len(content)) + content


def encode_oid(dotted: str) -> bytes:
    arcs = [int(a) for a in dotted.split(".")]
    out = bytearray([40 * arcs[0] + arcs[1]])
    for arc in arcs[2:]:
        chunk = [arc & 0x7F]
        arc >>= 7
        while arc:
            chunk.append(0x80 | (arc & 0x7F))
            arc >>= 7
        out.extend(reversed(chunk))
    return tlv(OBJECT_IDENTIFIER, bytes(out))


def encode_int(n: int, tag: int = INTEGER) -> bytes:
    length = max(1, (n.bit_length() + 8) // 8)
    return tlv(tag, n.to_bytes(length, "big", signed=True))
