"""Bringing a stored inventory row up to the current schema.

Every older shape the inventory file has held is translated on read, here,
so there is no migration script and no flag day: `_migrate` runs on each row
before it becomes a Server. Moved out of store.py, which re-exports it.
"""

from __future__ import annotations

from datetime import datetime

from .models import (
    DATABASE_PORTS,
    DEFAULT_DEVICE_TYPE,
    DEFAULT_PORTS,
    LEGACY_NETWORK_PORT,
    MAX_ADDRESSES,
    MAX_DATABASES,
    DatabaseEngine,
    OSKind,
    ServerState,
)


def _migrate(row: dict) -> dict:
    """Bring a stored row up to the current schema.

    The oldest shape had `enabled: false` as the way of saying "leave this one
    alone"; it reads as inactive. (`state: archived` was once folded into
    inactive as well, from a short-lived earlier archive feature; archived is
    a real state again, so such a row now simply is archived.) Translating on
    read means no migration script and no flag day.
    """
    row = dict(row)
    enabled = row.pop("enabled", None)
    if "state" not in row:
        row["state"] = ServerState.inactive.value if enabled is False else ServerState.active.value
    # A third older shape: one `address` rather than an `addresses` list. The
    # model accepts the shorthand itself; this just makes the translation
    # visible here with the others.
    if "addresses" not in row and "address" in row:
        row["addresses"] = [row.pop("address")]
    # A row from when a machine could hold eight addresses keeps its two
    # freshest - the most recently reported first, hand-added ones after, in
    # their stored order - so it still loads now that the model allows two.
    # Written back with the next change to the inventory.
    addresses = row.get("addresses")
    if isinstance(addresses, list) and len(dict.fromkeys(addresses)) > MAX_ADDRESSES:
        seen = row.get("address_seen") or {}
        keep = set(_by_freshness(addresses, seen)[:MAX_ADDRESSES])
        row["addresses"] = [a for a in dict.fromkeys(addresses) if a in keep]
        row["address_seen"] = {a: t for a, t in seen.items() if a in keep}
    # `role` and `thresholds` arrived later still and need nothing here: a
    # row without them reads as a general server on its role's lines, which
    # is exactly what every row was before they existed.
    # Rows from before agents reported a version or watched from outside
    # carry no agent_version, agent_seen, agent_update_requested or
    # watcher_seen. Nothing to translate: the model's defaults (None, None,
    # False, None) are exactly "not known yet", and the machine's next
    # announcement fills them in.
    # A network device stored with snmp_exporter's port, the old default
    # (models.DEFAULT_PORTS). A device answers SNMP on 161, never on 9116 -
    # that is the exporter's port, and the exporter is in the stack - so the
    # old value can only ever have meant "the default". Only that exact
    # value: any other port was typed by someone and is theirs.
    if row.get("os") == "network" and row.get("port") == LEGACY_NETWORK_PORT:
        row["port"] = DEFAULT_PORTS[OSKind.network]
    # A network row from before device types is a switch - the only kind of
    # network device there was - and one from before network rows lost their
    # domains loses its domain now. The model does both to every row it
    # builds (models.ServerBase._network_rules); spelt out here with the
    # other translations, and written back with the next change.
    if row.get("os") == "network":
        row["device_type"] = row.get("device_type") or DEFAULT_DEVICE_TYPE.value
        row["domain"] = None
    # `databases` arrived later still: a row from before it has none, and the
    # model's empty default is exactly right for it - no translation needed.
    # What IS handled here is a list the model would refuse (edited by hand,
    # or restored from a file written by a newer build): the same exporter
    # twice, an engine this build does not know, a port on SQL Server, or more
    # than MAX_DATABASES. Refusing on read would make the whole inventory
    # unreadable over one row, so what can be read is kept - the first of
    # each, up to the limit - and written back with the next change.
    databases = row.get("databases")
    if isinstance(databases, list):
        kept, keys = [], set()
        for db in databases:
            engine = _engine(db.get("engine")) if isinstance(db, dict) else None
            if engine is None:
                continue
            port = None if engine == DatabaseEngine.mssql else db.get("port") or DATABASE_PORTS[engine]
            if (engine, port) not in keys:
                keys.add((engine, port))
                kept.append({**db, "port": port})
        row["databases"] = kept[:MAX_DATABASES]
    return row


def _engine(value) -> DatabaseEngine | None:
    try:
        return DatabaseEngine(value)
    except ValueError:
        return None


def _by_freshness(addresses: list[str], seen: dict[str, datetime]) -> list[str]:
    """Addresses with the most recently confirmed one first, order kept otherwise.

    "Confirmed" means the machine itself reported it (address_seen). An address
    nobody has announced - every address on a hand-added row - has no timestamp
    and keeps its place behind the ones that do, rather than being promoted or
    demoted on a guess. Duplicates are dropped; the same address can be on both
    rows of a merge.
    """
    unique: list[str] = []
    for a in addresses:
        if a not in unique:
            unique.append(a)
    dated = [a for a in unique if a in seen]
    undated = [a for a in unique if a not in seen]
    dated.sort(key=lambda a: seen[a], reverse=True)
    return [*dated, *undated]
