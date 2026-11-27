"""What network devices say about themselves: the device_events table.

Polling misses things. Prometheus asks each device for its figures every 30
seconds, so a port that drops and comes back between two scrapes never shows
in ifOperStatus at all - and a switch that is flapping a port does exactly
that, over and over. The device knows, and says so at the moment it happens:
an SNMP trap, a syslog line. The events receiver (events_receiver.py, the
`events` service in docker-compose.yml) listens for both and writes what it
hears here; the device page's Events panel reads it back through
GET /api/servers/{id}/events (api/events.py, which says who may read what).

This module is the part both sides share: turning a decoded trap or syslog
message into a row (`from_trap`, `from_syslog`), writing rows, reading them,
and the retention prune. It imports nothing of the API's - no FastAPI, no
auth - because the receiver runs it in a process of its own, holding no
secret but its database URL, and importing app.auth there would configure
sessions it has no key for.

Retention
---------
Thirty days, the owner's rule for anything that accumulates, and held there:
UNIDASH_EVENTS_RETENTION_DAYS may shorten it, never lengthen it or switch it
off - like the audit log's (main.audit_retention_days). Pruned daily by the
receiver, which writes the table, and by the API as well, so a receiver that
has been stopped does not leave month-old rows readable for good.
"""

from __future__ import annotations

import json
import logging
import re
import unicodedata
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal, Optional

from . import env_int
from .db import db
from .snmp_trap import LINK_DOWN, LINK_UP, Trap
from .syslog_parse import SyslogMessage, link_event

log = logging.getLogger("unidash.events")

#: The most history the table may hold, by the owner's rule: 30 days.
RETENTION_MAX_DAYS = 30


def retention_days(value: int) -> int:
    """The retention actually used: the setting, held to 1..30 days."""
    return RETENTION_MAX_DAYS if value <= 0 else min(value, RETENTION_MAX_DAYS)


RETENTION_DAYS = retention_days(env_int("UNIDASH_EVENTS_RETENTION_DAYS", RETENTION_MAX_DAYS))

#: The kinds the panel's "Link" filter keeps.
LINK_KINDS = ("link_down", "link_up")

#: A message longer than this is cut, with an ellipsis. A syslog line is
#: rarely a tenth of it; the cap is what keeps one datagram from being 64 KB
#: of row.
MESSAGE_MAX = 2000
#: How many of a trap's bindings are kept in `detail`, each value cut to
#: VALUE_MAX. A linkDown carries four or five.
BINDINGS_MAX = 16
VALUE_MAX = 200

#: Severities, syslog's scale (0 emergency .. 7 debug), for the traps that
#: have no severity of their own.
_TRAP_SEVERITY = {"link_down": 4, "link_up": 5, "cold_start": 4, "warm_start": 5, "auth_failure": 4}


def clean(value: Any, limit: int = MESSAGE_MAX) -> str:
    """Text a device sent, safe to store and to show.

    PostgreSQL text cannot hold a NUL, and the other control characters break
    every log line and table they reach (text.py says why); here they are not
    a person's typing to refuse but a device's bytes to keep, so they become a
    space instead. Cut to `limit` characters.

    Only the part that can survive the cut goes through the per-character
    loop: a 64 KB datagram used to be walked a character at a time to keep
    2000 of them. What is left of it is only asked whether it holds anything
    but spaces - which decides the ellipsis - so the answer is exactly the
    one the whole walk gave.
    """
    if isinstance(value, bytes):
        value = value.decode("utf-8", "replace")
    raw = str(value)
    start = _STRIPPED.match(raw).end()
    stop = start + limit + 1
    text = "".join(" " if unicodedata.category(ch) == "Cc" and ch != "\t" else ch for ch in raw[start:stop])
    if _STRIPPED.fullmatch(raw, stop) is None:
        # More text follows the part kept: it is cut whatever the end holds.
        return text[: limit - 1] + "…"
    text = text.strip()
    return text if len(text) <= limit else text[: limit - 1] + "…"


#: What `clean` strips from either end: whitespace, and the control
#: characters (category Cc: U+0000-001F, U+007F-009F) that become spaces.
_STRIPPED = re.compile(r"[\s\x00-\x1f\x7f-\x9f]*")


@dataclass
class Event:
    """One row of device_events, before it is written."""

    server_id: str
    source: Literal["trap", "syslog", "receiver"]
    kind: str
    message: str
    severity: Optional[int] = None
    port: Optional[str] = None
    detail: dict = field(default_factory=dict)
    #: For a link event: whether it counts towards NetworkPortFlapping. False
    #: for the echo of one already counted (syslog_parse.link_event).
    counts: bool = True
    at: Optional[datetime] = None


def _binding_text(value: Any) -> str:
    if isinstance(value, bytes):
        # An octet string that is text shows as text; a MAC or any other
        # binary one as hex, which is how every MIB browser shows it.
        try:
            decoded = value.decode("utf-8")
            if all(ch.isprintable() or ch in "\t" for ch in decoded):
                return clean(decoded, VALUE_MAX)
        except UnicodeDecodeError:
            pass
        return clean(value.hex(":"), VALUE_MAX)
    return clean("" if value is None else value, VALUE_MAX)


#: What each generic trap says, in words.
_TRAP_WORDS = {
    "cold_start": "Restarted (coldStart): the device has just booted",
    "warm_start": "Restarted (warmStart): the device's agent reinitialised",
    "auth_failure": "Authentication failure: something asked it with the wrong SNMP community",
}


def from_trap(trap: Trap, server_id: str) -> Event:
    """A decoded trap as a row. The community is never part of it."""
    kind = trap.kind
    port: Optional[str] = None
    detail: dict[str, Any] = {"trap_oid": trap.trap_oid, "version": trap.version}
    if trap.uptime is not None:
        detail["uptime_seconds"] = trap.uptime // 100
    if trap.inform:
        detail["inform"] = True
    if trap.bindings:
        detail["bindings"] = [[oid, _binding_text(v)] for oid, v in trap.bindings[:BINDINGS_MAX]]
    if trap.trap_oid in (LINK_DOWN, LINK_UP):
        index, name = trap.interface()
        port = clean(name, 64) if name else (f"ifIndex {index}" if index is not None else None)
        if index is not None:
            detail["ifIndex"] = index
        state = "down" if trap.trap_oid == LINK_DOWN else "up"
        message = f"Link {state} on {port}" if port else f"Link {state}"
    elif kind in _TRAP_WORDS:
        message = _TRAP_WORDS[kind]
    else:
        message = f"Trap {trap.trap_oid}"
        shown = [f"{oid} = {_binding_text(v)}" for oid, v in trap.bindings[:4]]
        if shown:
            message += ": " + "; ".join(shown)
    return Event(
        server_id=server_id,
        source="trap",
        kind=kind,
        severity=_TRAP_SEVERITY.get(kind, 5),
        port=port,
        message=clean(message),
        detail=detail,
    )


def from_syslog(msg: SyslogMessage, server_id: str) -> Event:
    """A parsed syslog message as a row; a port going down or up says so in `kind`."""
    kind, port, counts = "syslog", None, True
    link = link_event(msg.message)
    if link:
        kind, port, echo = link
        port = clean(port, 64)
        counts = not echo
    detail: dict[str, Any] = {"facility": msg.facility, "format": msg.format}
    for key in ("app", "hostname", "timestamp"):
        value = getattr(msg, key)
        if value:
            detail[key] = clean(value, 128)
    return Event(
        server_id=server_id,
        source="syslog",
        kind=kind,
        severity=msg.severity,
        port=port,
        message=clean(msg.message) or "(empty message)",
        detail=detail,
        counts=counts,
    )


# ---------------------------------------------------------------------------
# The table
# ---------------------------------------------------------------------------


def insert(events: list[Event]) -> int:
    """Write rows, all or none. Returns how many. Raises when the database does."""
    if not events:
        return 0
    with db.transaction() as cur:
        cur.executemany(
            "INSERT INTO device_events (at, server_id, source, kind, severity, port, message, detail) "
            "VALUES (COALESCE(%s, now()), %s, %s, %s, %s, %s, %s, %s::jsonb)",
            [
                (e.at, e.server_id, e.source, e.kind, e.severity, e.port, e.message,
                 json.dumps(e.detail or {}, default=str))
                for e in events
            ],
        )
    return len(events)


def prune(days: int = RETENTION_DAYS) -> int:
    """Delete rows older than `days` (held to 1..30). Returns how many went."""
    rows = db.query(
        "WITH gone AS (DELETE FROM device_events WHERE at < now() - make_interval(days => %s) RETURNING 1) "
        "SELECT count(*) FROM gone",
        (retention_days(int(days)),),
    )
    return int(rows[0][0]) if rows else 0


def recent(server_id: str, *, kinds: Optional[tuple[str, ...]] = None, limit: int = 200) -> list[dict]:
    """This device's events, newest first, within the retention window."""
    sql = (
        "SELECT id, at, source, kind, severity, port, message, detail FROM device_events "
        "WHERE server_id = %s AND at >= now() - make_interval(days => %s)"
    )
    params: list[Any] = [server_id, RETENTION_DAYS]
    if kinds:
        sql += " AND kind = ANY(%s)"
        params.append(list(kinds))
    sql += " ORDER BY at DESC, id DESC LIMIT %s"
    params.append(int(limit))
    rows = db.query(sql, tuple(params))
    out = []
    for rid, at, source, kind, severity, port, message, detail in rows:
        detail = detail if isinstance(detail, dict) else {}
        out.append({
            "id": rid,
            "at": at.isoformat() if hasattr(at, "isoformat") else str(at),
            "source": source,
            "kind": kind,
            "severity": severity,
            "port": port,
            "message": message,
            # What the panel shows beside the message; the bindings stay in
            # the table for anyone who needs them from psql.
            "trap_oid": detail.get("trap_oid"),
            "app": detail.get("app"),
        })
    return out

