"""Fold hand-added duplicates of a machine back into its row, automatically.

A laptop's address changes and somebody adds the new address as a new server:
the inventory now has two rows for one machine, and the dashboard shows two
cards, one of them dead. The announce agent prevents this on machines that run
it (agent.py); this module catches the rest, from what the machine itself says
once it is scraped.

Every exporter reports the machine's hostname - `windows_os_hostname` on
Windows, `node_uname_info` on Linux. Two *active* rows with the same operating
system and exporter port whose targets report the same hostname are one
machine, and the newer row is folded into the older one with `ServerStore.merge`
(same write as the dashboard's Merge action; the older id keeps the history
and the alerts). Runs on a timer from main.py, one scrape interval or so
after a row is added, so the duplicate lives for seconds.

Three guards, because a wrong merge is worse than a missed one:

- Rows in two different domains are never merged here: a hostname is
  something a machine reports about itself, and one team's row must not be
  able to fold itself into another team's by reporting the same name. An
  unfiled row - which only an admin can create - does fold into a filed one,
  and the result stays in that domain.

- A row that has announced itself (has a serial) is never the one absorbed.
  Two announced rows with the same hostname are two machines the agent knows
  apart by serial - or one machine mid-reinstall - and either way a person
  decides.
- Operating system and port must match, which `merge` enforces anyway. A WSL
  distribution reports its Windows host's hostname, and this is what keeps
  it a separate row: it is Linux, the host is Windows.

A merge over the address limit makes room with addresses whose last scrape
failed (`dead_addresses`), and only when one address of the pair is
answering; a machine that has moved twice has exactly that shape.

The instant path - adding a server whose name and OS already exist - does not
come through here; that is `ServerStore.add_or_absorb`, at add time.
"""

from __future__ import annotations

import logging
import threading
from typing import Callable

from . import env_float
from .db import db
from .models import PlatformKind, Server, ServerState
from .store import ServerStore, TooManyAddresses

log = logging.getLogger("unidash.reconcile")

#: How often to look. One scrape interval (10s) is the soonest a new row can
#: have reported a hostname; twice that keeps the check cheap and still means
#: a duplicate is gone before anyone has finished reading the card. 0 disables.
EVERY_SECONDS = env_float("UNIDASH_RECONCILE_SECONDS", 20.0)

#: What each dialect calls the machine's own name, folded to one series per
#: server so a machine with two addresses answers once.
HOSTNAME_QUERIES: dict[str, tuple[str, str]] = {
    "windows": ('max by (server_id, hostname) (windows_os_hostname{job="unidash"})', "hostname"),
    "linux": ('max by (server_id, nodename) (node_uname_info{job="unidash"})', "nodename"),
}


#: One series per scrape target, 1 or 0, labelled with the row and the
#: `instance` (address:port). Asked only when a merge is over the limit.
UP_QUERY = 'up{job="unidash"}'

#: Merges refused for being over the address limit on the last pass, as
#: (into, source, count), so each is logged once rather than every pass.
_refused: set[tuple[str, str, int]] = set()


def reported_hostnames(query: Callable[[str], dict]) -> dict[str, str]:
    """server_id -> hostname, as the machines report it right now.

    `query` runs one PromQL expression and returns Prometheus' envelope
    (prom.query); anything but a clean success for a dialect simply yields
    no hostnames for that dialect, and nothing is merged on its account.
    """
    out: dict[str, str] = {}
    for expr, label in HOSTNAME_QUERIES.values():
        body = query(expr)
        if body.get("status") != "success":
            continue
        for row in body.get("data", {}).get("result", []):
            metric = row.get("metric", {})
            sid, name = metric.get("server_id"), (metric.get(label) or "").strip()
            if sid and name:
                out[sid] = name
    return out


def answering(query: Callable[[str], dict]) -> dict[tuple[str, str], bool]:
    """(server_id, address) -> whether its last scrape succeeded.

    An address with no series yet - added a moment ago, not scraped - is
    simply absent, and so never counts as dead.
    """
    body = query(UP_QUERY)
    if body.get("status") != "success":
        return {}
    out: dict[tuple[str, str], bool] = {}
    for row in body.get("data", {}).get("result", []):
        metric = row.get("metric", {})
        sid, instance = metric.get("server_id"), metric.get("instance") or ""
        if not sid or ":" not in instance:
            continue
        address = instance.rpartition(":")[0].strip("[]")
        out[(sid, address)] = row.get("value", [0, "0"])[1] == "1"
    return out


def dead_addresses(into: Server, source: Server, up: dict[tuple[str, str], bool]) -> list[str]:
    """The addresses a merge of these two rows may leave behind to fit the limit.

    Only the ones whose last scrape failed, the target's first (it is the
    older row, so its addresses are the ones the machine moved away from).
    None at all unless one of the addresses is answering: dropping dead
    addresses to make room is only safe when the machine is plainly alive
    somewhere else in the pair. Two silent rows are left to a person.
    """
    rows = [(into.id, a) for a in into.addresses] + [(source.id, a) for a in source.addresses]
    if not any(up.get(key) for key in rows):
        return []
    return list(dict.fromkeys(a for sid, a in rows if up.get((sid, a)) is False))


def duplicates(servers: list[Server], hostnames: dict[str, str]) -> list[tuple[str, str]]:
    """(into_id, source_id) pairs to merge, oldest row as the target.

    Pure, so it is testable without a store or a Prometheus: groups the
    active rows by (os, port, hostname), and within a group of more than one
    the earliest-created row absorbs the later ones.

    The hostname is the one reported right now, or - for a row that is not
    answering - the last one it reported, remembered on the row. That fallback
    is the whole case this module used to miss: a machine that changes address
    leaves its old row silent, somebody adds the new address, and the two rows
    never report a hostname at the same moment, so nothing matched them. The
    row that has gone quiet is exactly the one that needs recognising.

    Rows with platform=wsl are left out entirely. A WSL distribution reports
    its Windows host's hostname, so the name is not its own: two distributions
    on one host report the same name, are both Linux and are both scraped on
    9100, and grouping them would fold two machines into one row. (The guest
    and its host are separated by the OS check anyway; two guests are not.)

    Only one guard on the merge itself: two rows that have both announced are
    two machines the agent tells apart by serial - or one machine mid-reinstall
    - and a person decides. A serial on the *source* alone is no longer a
    reason to refuse, because `ServerStore.merge` now carries it onto the
    target instead of dropping it.
    """
    # Domains decide the target, and whether to merge at all:
    #
    #   * rows in two DIFFERENT domains are never merged here. A hostname is
    #     what a machine says about itself, and one team's row must not be
    #     able to fold itself into - or swallow - another team's by saying it.
    #   * an UNFILED row (no domain) may fold into a filed one. Only an admin
    #     can create an unfiled row - a domain moderator must file what it adds -
    #     so it is the admin re-adding a machine that is already here. The
    #     filed row is the target, so the result stays in its domain. (The
    #     first version of this rule treated "no domain" as a domain of its
    #     own and refused, which left the laptop re-added as cipl1000 beside
    #     its old row in `it`.)
    #   * when two or more domains are involved, unfiled rows are left alone:
    #     which team they belong to is a person's call.
    groups: dict[tuple[str, int, str], list[Server]] = {}
    for s in servers:
        if s.state != ServerState.active:
            continue
        if s.platform == PlatformKind.wsl:
            continue
        name = hostnames.get(s.id) or s.hostname
        if not name:
            continue
        groups.setdefault((s.os.value, s.port or 0, name.lower()), []).append(s)

    def fold(members: list[Server], target: Server) -> list[tuple[str, str]]:
        out = []
        for source in members:
            if source.id == target.id:
                continue
            if source.serial is not None and target.serial is not None:
                continue
            out.append((target.id, source.id))
        return out

    pairs: list[tuple[str, str]] = []
    for members in groups.values():
        if len(members) < 2:
            continue
        members.sort(key=lambda s: s.created_at)
        filed = sorted({s.domain for s in members if s.domain})
        if not filed:
            pairs += fold(members, members[0])
        elif len(filed) == 1:
            target = next(s for s in members if s.domain == filed[0])
            pairs += fold(members, target)
        else:
            for domain in filed:
                same = [s for s in members if s.domain == domain]
                if len(same) > 1:
                    pairs += fold(same, same[0])
    return pairs


def run_once(store: ServerStore, query: Callable[[str], dict]) -> list[str]:
    """One pass: find and merge. Returns one line per merge, for the log."""
    hostnames = reported_hostnames(query)
    if not hostnames:
        return []
    # Remember them first. A hostname is only scraped while the machine is
    # answering, and the row that will need it later is the one that has
    # stopped - so it has to be written down while it is still there to read.
    store.record_hostnames(hostnames)
    servers = store.list()
    by_id = {s.id: s for s in servers}
    done: list[str] = []
    refused: set[tuple[str, str, int]] = set()
    try:
        _merge_pairs(store, query, servers, hostnames, by_id, done, refused)
    finally:
        # Only the pairs still refused this pass are remembered, so one that
        # is fixed and later fills up again is reported again.
        _refused.clear()
        _refused.update(refused)
    return done


def _merge_pairs(store, query, servers, hostnames, by_id, done, refused) -> None:
    up: dict[tuple[str, str], bool] | None = None
    for into_id, source_id in duplicates(servers, hostnames):
        into, source = by_id[into_id], by_id[source_id]
        dropped: list[str] = []
        try:
            try:
                merged = store.merge(into_id, source_id)
            except TooManyAddresses:
                # Over the limit: make room with addresses nobody answers on,
                # if there are any, and try once more. Asked once per pass.
                if up is None:
                    up = answering(query)
                dead = dead_addresses(into, source, up)
                if not dead:
                    raise
                merged = store.merge(into_id, source_id, drop_if_full=dead)
                dropped = [a for a in dead if a not in merged.addresses]
        except TooManyAddresses as exc:
            # Not a race: this pair will be refused on every pass until a
            # person removes some addresses. Said once, at WARNING, rather
            # than at INFO every twenty seconds for as long as it lasts.
            key = (into_id, source_id, exc.count)
            if key not in _refused:
                log.warning("did not merge %s into %s: %s", source.name, into.name, exc)
            refused.add(key)
            continue
        except (KeyError, ValueError) as exc:
            # Raced with a dashboard edit, or the rows stopped qualifying
            # between the read and the merge; the next pass will look again.
            log.info("did not merge %s into %s: %s", source.name, into.name, exc)
            continue
        # The name they were grouped on, which for a row that has gone quiet is
        # the one it last reported - not in `hostnames`, which is only who is
        # answering now. Indexing that map here raised after the merge had
        # already happened, and lost the rest of the pass.
        name = hostnames.get(into_id) or into.hostname or hostnames.get(source_id) or source.hostname
        # A merge deletes a row, so it is audited like one made by a person.
        db.audit("server.merged", actor="reconcile", subject=merged.id, name=merged.name,
                 domain=merged.domain, source=source.id, source_name=source.name, hostname=name,
                 **({"dropped": dropped} if dropped else {}))
        done.append(
            f"{source.name} ({', '.join(source.addresses)}) folded into {into.name}"
            f" - both report hostname {name!r}; now {', '.join(merged.addresses)}"
            + (f"; dropped {', '.join(dropped)} (not answering)" if dropped else "")
        )


def forever(store: ServerStore, query: Callable[[str], dict], stop: threading.Event, every: float | None = None) -> None:
    """Loop for main.py's lifespan thread. A failure logs and waits; it never ends the loop."""
    every = EVERY_SECONDS if every is None else every
    if every <= 0:
        return
    # Give Prometheus a moment after a restart before the first look.
    stop.wait(min(every, 5.0))
    while not stop.is_set():
        try:
            for line in run_once(store, query):
                log.info("reconciled: %s", line)
        except Exception:
            log.exception("reconcile pass failed")
        stop.wait(every)
