"""Syslog messages from network devices: RFC 5424, RFC 3164, and what devices send.

The events receiver (events_receiver.py) hands each UDP datagram on the syslog
port to `parse`, which returns a `SyslogMessage` - or, for bytes that are not
syslog at all, still one: RFC 3164 section 4.3.3 says a relay that receives a
message with no PRI part treats the whole datagram as the message, at
facility user and severity notice, and that is what a switch with a
half-configured logger actually sends.

Two formats, told apart by what follows the PRI:

* **RFC 5424** - `<PRI>1 TIMESTAMP HOSTNAME APP-NAME PROCID MSGID [SD] MSG`,
  with `-` for anything absent and structured data in brackets. Newer Junos,
  Arista, PAN-OS and most Linux-based appliances.
* **RFC 3164** ("BSD syslog") - `<PRI>Mmm dd hh:mm:ss HOSTNAME TAG: MSG`. In
  practice nothing after the PRI can be relied on: Cisco IOS sends
  `<189>123: *Mar  1 00:01:02.345: %LINK-3-UPDOWN: ...` - a sequence number,
  a timestamp with milliseconds and an asterisk for "clock not set", and no
  hostname at all. So the header is read leniently, field by field, and
  whatever does not parse is left in the message rather than guessed at.

The device's own timestamp is kept as the text it sent, never parsed into
the event's time: a device clock is wrong often enough (the IOS asterisk is
it saying so) that the receiver stamps each event with when it arrived.

`link_event` then reads a message for the one thing UniDash acts on - a port
going down or up - in the forms the common vendors write it.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional

#: Facility user (1), severity notice (5): RFC 3164's default for a message
#: that has no PRI.
DEFAULT_PRI = 13

_PRI = re.compile(rb"^<(\d{1,3})>")
_BOM = "﻿"

# RFC 3164's TIMESTAMP, and the forms devices put in its place: Cisco's
# optional leading `*` or `.`, a year, milliseconds, a zone.
_BSD_TIME = re.compile(
    r"^[*.]?(?:[A-Z][a-z]{2}) {1,2}\d{1,2}(?: \d{4})? \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?: [A-Z]{2,5})?:?\s"
)
# Cisco's sequence number ahead of the timestamp: `123: `.
_SEQUENCE = re.compile(r"^\d{1,10}:\s")
# A TAG: letters, digits and a few punctuation marks, optionally [pid], then
# a colon. Cisco's `%LINK-3-UPDOWN:` is a message, not a tag, and starts with
# `%`, which this does not accept.
_TAG = re.compile(r"^([A-Za-z0-9_.\-/]{1,48})(\[[^\]]{0,32}\])?:\s?")
# A hostname or an address: what may stand between the timestamp and the tag.
_HOST = re.compile(r"^([A-Za-z0-9][A-Za-z0-9_.:\-]{0,252})\s")


@dataclass
class SyslogMessage:
    facility: int
    severity: int
    message: str
    #: What the device said its name was, if it said. Not what the receiver
    #: matches on unless told to (events_receiver.MATCH_REPORTED).
    hostname: Optional[str] = None
    app: Optional[str] = None
    #: The device's own timestamp, as sent. See the module docstring.
    timestamp: Optional[str] = None
    format: str = "rfc3164"


def _text(raw: bytes) -> str:
    return raw.decode("utf-8", "replace")


def parse(data: bytes) -> SyslogMessage:
    """One datagram as a syslog message. Never raises: see the module docstring."""
    match = _PRI.match(data)
    pri = DEFAULT_PRI
    rest = data
    if match and int(match.group(1)) <= 191:
        pri = int(match.group(1))
        rest = data[match.end():]
    facility, severity = divmod(pri, 8)
    if match and rest[:2] == b"1 ":
        parsed = _rfc5424(_text(rest[2:]), facility, severity)
        if parsed is not None:
            return parsed
    return _rfc3164(_text(rest).strip("\r\n\x00"), facility, severity)


def _nil(value: str) -> Optional[str]:
    return None if value == "-" else value


def _rfc5424(text: str, facility: int, severity: int) -> Optional[SyslogMessage]:
    """`TIMESTAMP HOSTNAME APP-NAME PROCID MSGID SD [MSG]`, or None if it is not."""
    parts = text.split(" ", 5)
    if len(parts) < 6:
        # A message with no MSG after its structured data still has all six.
        if len(parts) == 5:
            parts.append("-")
        else:
            return None
    timestamp, hostname, app, _procid, _msgid, tail = parts
    structured, message = _structured_data(tail)
    if structured is None:
        return None
    message = (message[1:] if message.startswith(_BOM) else message).strip("\r\n\x00")
    # A message that is all structured data says what it has to say there.
    if not message and structured != "-":
        message = structured
    return SyslogMessage(
        facility=facility,
        severity=severity,
        message=message,
        hostname=_nil(hostname),
        app=_nil(app),
        timestamp=_nil(timestamp),
        format="rfc5424",
    )


def _structured_data(tail: str) -> tuple[Optional[str], str]:
    """Split `SD MSG` into the structured data (as text) and the message.

    `-`, or one or more `[id param="value" ...]` elements, in which a value
    may contain `\\]`, `\\"` and `\\\\`. None if it is neither - the caller
    then reads the datagram as RFC 3164 instead.
    """
    if tail.startswith("-"):
        return "-", tail[2:] if tail[1:2] == " " else tail[1:]
    if not tail.startswith("["):
        return None, tail
    i, n = 0, len(tail)
    while i < n and tail[i] == "[":
        i += 1
        quoted = False
        while i < n:
            ch = tail[i]
            if ch == "\\" and quoted:
                i += 2
                continue
            if ch == '"':
                quoted = not quoted
            elif ch == "]" and not quoted:
                break
            i += 1
        if i >= n:
            return None, tail
        i += 1  # past the ]
    structured = tail[:i]
    rest = tail[i:]
    return structured, rest[1:] if rest.startswith(" ") else rest


def _rfc3164(text: str, facility: int, severity: int) -> SyslogMessage:
    """The BSD header, as much of it as is there."""
    rest = text
    timestamp = hostname = app = None
    if seq := _SEQUENCE.match(rest):
        rest = rest[seq.end():]
    if stamp := _BSD_TIME.match(rest):
        timestamp = stamp.group(0).strip().rstrip(":")
        rest = rest[stamp.end():]
        # A hostname only after a timestamp: without one there is no way to
        # tell `switch1 ...` from the first word of a message.
        # And not when the word is itself the tag (`myapp: ...`), which the
        # hostname pattern would otherwise take, colon and all.
        host = _HOST.match(rest)
        if host and not _TAG.match(rest):
            hostname = host.group(1)
            rest = rest[host.end():]
    if tag := _TAG.match(rest):
        app = tag.group(1)
        rest = rest[tag.end():]
    return SyslogMessage(
        facility=facility,
        severity=severity,
        message=rest.strip() or text.strip(),
        hostname=hostname,
        app=app,
        timestamp=timestamp,
        format="rfc3164",
    )


# ---------------------------------------------------------------------------
# Link events
# ---------------------------------------------------------------------------

#: A port going down or up, as the common vendors write it. Each pattern has
#: a `port` group and a `state` group; the first that matches wins.
_LINK_PATTERNS = (
    # Cisco IOS / IOS-XE / NX-OS: "%LINK-3-UPDOWN: Interface GigabitEthernet1/0/1,
    # changed state to down" (and "administratively down"), and the
    # line-protocol message beside it, which is the same flap told twice.
    re.compile(r"Interface (?P<port>[^\s,]+), changed state to (?:administratively )?(?P<state>up|down)", re.I),
    # Junos: "SNMP_TRAP_LINK_DOWN: ifIndex 529, ifAdminStatus up(1),
    # ifOperStatus down(2), ifName ge-0/0/1".
    re.compile(r"SNMP_TRAP_LINK_(?P<state>UP|DOWN):.*?ifName (?P<port>\S+)", re.I),
    # HPE/Aruba ProCurve: "ports: port 12 is now off-line".
    re.compile(r"\bport (?P<port>\S+) is now (?P<state>on-line|off-line)", re.I),
    # MikroTik, Ubiquiti and many others: "ether1 link down", "Port 3 link up".
    re.compile(r"(?:^|\s)(?:port )?(?P<port>[\w/.:-]+) link (?P<state>up|down)\b", re.I),
)

_STATE = {"up": "link_up", "down": "link_down", "on-line": "link_up", "off-line": "link_down"}


def link_event(message: str) -> Optional[tuple[str, str, bool]]:
    """(kind, port, echo) for a message about a port's link, else None.

    `echo` is true for Cisco's line-protocol message, which follows every
    LINK-UPDOWN for the same port: stored like the other, but not counted a
    second time towards NetworkPortFlapping.
    """
    for pattern in _LINK_PATTERNS:
        found = pattern.search(message)
        if found:
            state = _STATE[found.group("state").lower()]
            echo = "line protocol" in message.lower()
            return state, found.group("port").rstrip(",:"), echo
    return None
