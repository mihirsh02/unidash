"""Server inventory persistence and Prometheus file_sd generation.

Every mutation writes three places:

  the `servers` table      the inventory, in PostgreSQL (our source of truth)
  targets/servers.json     the Prometheus file_sd document (derived)
  targets/databases.json   the database exporters' file_sd document (derived)

and, after the commit, `servers.mirror.json` in the data directory: the copy
read while PostgreSQL cannot be reached, so the fleet is still on screen and
still scraped through an outage (db.py, "Staying up when the database is
not"). Writes need the database; during an outage they are refused with
InventoryUnavailable, which the API answers as a 503.

The inventory was a JSON document, data/servers.json, until schema v9
(2026-09-27). `restore()` imports that file into the empty table, once, and
deletes it; see there for which copy wins when there are two.

The targets documents are separate from the inventory because the inventory
carries fields Prometheus has no use for (display name, created_at, enabled)
and because file_sd has a fixed schema we must not pollute. The two targets
documents are separate because they feed different jobs: every job that
reads servers.json scrapes each target there as a machine, and a Postgres
exporter is not one.

Both targets writes are atomic — write a temp file next to the target, then
replace. Prometheus polls targets/servers.json every 10s and would otherwise
be able to read a half-written document and drop the whole fleet.

What is not the store itself lives beside it and is re-exported from here,
so `from .store import X`, `store.X` and `mock.patch("app.store.X")` all
still find it: store_docs.py (reading and atomically writing the JSON
documents every store uses), store_targets.py (what the two file_sd
documents contain) and store_migrate.py (older stored rows, read as the
current schema). A patch on a name here reaches what ServerStore calls -
every write it makes goes through this module's `atomic_write` - and not
the module the name came from.
"""

from __future__ import annotations

import contextlib
import json
import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Iterable, Optional, Sequence

from .db import CACHE_TTL, Mirror, Unavailable, db
from .models import (
    COMPUTED_FIELDS,
    DEFAULT_PORTS,
    MAX_ADDRESSES,
    Announcement,
    AnnounceResult,
    Server,
    ServerState,
)
from .store_docs import (
    PRIVATE_MODE as PRIVATE_MODE,
    TARGETS_MODE as TARGETS_MODE,
    UnreadableDocument as UnreadableDocument,
    atomic_write as atomic_write,
    read_json as read_json,
    write_private_json as write_private_json,
)
from .store_migrate import (
    _by_freshness as _by_freshness,
    _engine as _engine,
    _migrate as _migrate,
)
from .store_targets import (
    DATABASE_TARGETS_NAME as DATABASE_TARGETS_NAME,
    _target_labels as _target_labels,
    targets_documents as targets_documents,
)


log = logging.getLogger("unidash.store")


class InventoryUnavailable(Unavailable):
    """A write to the inventory while PostgreSQL cannot be reached.

    Reads carry on from the mirror; a change has nowhere to go. The API
    answers it as a 503 (main.py), which is what degraded mode promises:
    looking works, changing says plainly why it cannot.
    """


#: How stale an announced address's "last seen" stamp may get before an
#: announcement rewrites it. Every announcement used to restamp every
#: address, so every one rewrote the whole inventory and the file_sd
#: document - two fsyncs under the store lock, a cache invalidation, and a
#: Prometheus target reload - once a minute per machine, for a timestamp.
#: Pruning works in days, so ten minutes of granularity costs nothing.
SEEN_REFRESH = timedelta(minutes=10)

#: The same for an outside watcher's seen-time, which an alert rule reads
#: with a ten-minute limit and so cannot be ten minutes stale itself.
WATCHER_REFRESH = timedelta(minutes=1)


class TargetClash(ValueError):
    """A write would put two rows on one Prometheus `instance`."""

    def __init__(self, other: Server, target: str):
        super().__init__(f"{target} is already monitored as {other.name}")
        self.other = other
        self.target = target


class TooManyAddresses(ValueError):
    """A merge would give one row more than MAX_ADDRESSES.

    Checked before the merged Server is built. Built first, the model's own
    limit refused it with a pydantic ValidationError that nothing caught - a
    500 from "Add server", and a reconcile pass that logged "did not merge"
    for the same pair every twenty seconds, for ever. An absorb (add_or_absorb)
    no longer raises this: a full row makes room instead.
    """

    def __init__(self, name: str, count: int):
        super().__init__(
            f"{name} would have {count} addresses; a server may have at most "
            f"{MAX_ADDRESSES}. Remove some of its old addresses first."
        )
        self.name = name
        self.count = count


def _check_capacity(name: str, addresses: list[str]) -> None:
    count = len(dict.fromkeys(addresses))
    if count > MAX_ADDRESSES:
        raise TooManyAddresses(name, count)



#: Computed fields left out of the inventory file. The effective thresholds
#: are the role's defaults plus the row's overrides, and a stored copy would
#: go on claiming the old defaults after thresholds.py changed them.
NOT_STORED = frozenset({"effective_thresholds"})


def _copy(row: Server) -> Server:
    """A row the caller may change freely: its mutable containers are its own."""
    return row.model_copy(update={f: type(getattr(row, f))(getattr(row, f)) for f in _MUTABLE_FIELDS})


def _find(servers: Iterable[Server], server_id: str) -> Server | None:
    return next((s for s in servers if s.id == server_id), None)


def _replaced(servers: list[Server], row: Server) -> list[Server]:
    """The list with whatever row had `row`'s id swapped for `row`."""
    return [*(s for s in servers if s.id != row.id), row]


#: Fields of `Server` whose value is a container the caller can mutate in
#: place. Derived from the model rather than listed by hand: `list()` hands out
#: copies, and a copy that SHARED one of these would let
#: `server.addresses.append(...)` in _absorb reach back into the cache. Adding
#: a `tags: list[str]` to Server later would otherwise reintroduce that bug
#: silently, which is exactly the kind nobody finds.
_MUTABLE_FIELDS = tuple(
    name
    for name, field in Server.model_fields.items()
    if isinstance(field.default_factory, type)
    and issubclass(field.default_factory, (list, dict, set))
    or (getattr(field.annotation, "__origin__", None) in (list, dict, set))
)


def _canonical(doc: dict) -> str:
    """A stored row as text that compares equal exactly when the row does."""
    return json.dumps(doc, sort_keys=True, separators=(",", ":"), default=str)


class ServerStore:
    def __init__(self, data_file: Path, targets_file: Path):
        #: The pre-database inventory, servers.json. Only ever read, and only
        #: by restore(): imported into an empty table, then deleted.
        self.legacy_file = data_file
        self.mirror = Mirror(data_file.with_name("servers.mirror.json"))
        self.targets_file = targets_file
        # Beside the fleet's document, so the one volume Prometheus mounts
        # (docker-compose.yml, `targets`) carries both.
        self.databases_file = targets_file.with_name(DATABASE_TARGETS_NAME)
        # Mutations are read-modify-write; serialise them so two concurrent
        # POSTs cannot interleave and lose one.
        self._lock = threading.Lock()
        # Parsed inventory and when it was read. See `list()`.
        self._cache: list[Server] | None = None
        self._cached_at = 0.0
        self._cache_lock = threading.Lock()
        #: Bumped on every write this process makes. A read that began before
        #: a write and finished after it must not put the old rows in the
        #: cache - db.Cached's rule, for the same reason.
        self._writes = 0
        #: Whether the last read came from the mirror, so an outage is logged
        #: once when it starts and once when it ends, not on every read.
        self._degraded = False
        self.targets_file.parent.mkdir(parents=True, exist_ok=True)
        # The old file into an empty table first, so the file_sd document
        # below is written from the whole fleet and never, for a moment,
        # from an empty one - Prometheus would drop every target. Not caught:
        # an old file that does not parse must stop the store being built,
        # as it always did (main._unreadable_store), rather than leave an
        # empty table to write an empty fleet from. A database that is down
        # is not an error here; restore() waits for it.
        self.restore()
        # Regenerate file_sd at startup so Prometheus agrees with the
        # inventory even if the targets file was deleted or hand-edited.
        self._write_targets(self.list())

    # -- reads ---------------------------------------------------------------

    def list(self) -> list[Server]:
        """Every row, freshly copied so the caller may do as it likes with them.

        Read from the database at most once per CACHE_TTL (2 s), and at once
        after a write this process made. Parsing and validating is most of
        the cost of a read - 8 ms for 500 servers - and the dashboard reads
        the inventory several times per request; the API is the only writer,
        so the TTL only covers an edit made straight in psql.

        What comes back is always a copy. Callers mutate these objects
        (`_absorb` appends to `addresses`, `clear_domain` clears `domain`), and
        sharing the cached instances would let that reach back into the cache.
        The mutable containers are copied explicitly; everything else is a
        string, a number or a datetime, and reassigning one of those on a copy
        cannot touch the original.
        """
        rows, cached = self._rows()
        return [_copy(row) for row in rows] if cached else rows

    def _rows(self) -> tuple[list[Server], bool]:
        """The parsed inventory, and whether it is the cache's own list.

        When it is, neither the list nor a row in it may be handed out or
        changed: callers copy what they return (`list`, `get`, `match`).
        A read from the mirror is never cached, so the first read after the
        database comes back is from the database.
        """
        with self._cache_lock:
            if self._cache is not None and time.monotonic() - self._cached_at < CACHE_TTL:
                return self._cache, True
            writes = self._writes
        rows, stored = self._load()
        if stored is None or CACHE_TTL <= 0:
            return rows, False
        with self._cache_lock:
            if writes != self._writes:
                return rows, False  # a write landed meanwhile; not ours to keep
            self._cache, self._cached_at = rows, time.monotonic()
        return rows, True

    def _load(self) -> tuple[list[Server], dict[str, str] | None]:
        """Every row from the database, with each one's stored text for diffing.

        The stored texts are None when the rows came from the mirror instead:
        PostgreSQL is down, or this install has none.
        """
        if db.configured:
            try:
                raw = db.query("SELECT id, doc FROM servers")
            except Exception as err:
                if not self._degraded:
                    log.warning("the inventory is read from its mirror until the database answers: %s", err)
                self._degraded = True
            else:
                if self._degraded:
                    log.warning("the inventory is read from the database again")
                self._degraded = False
                stored = {row_id: _canonical(doc) for row_id, doc in raw}
                return [Server(**_migrate(doc)) for _, doc in raw], stored
        return self._fallback(), None

    def _fallback(self) -> list[Server]:
        """What to show without the database: the mirror, else the old file.

        The old file only for the one start that has not imported it yet -
        the first one after an upgrade, with the database down. Without it
        that start would show, and hand Prometheus, an empty fleet.
        """
        raw = self.mirror.read(None)
        rows = raw.get("servers") if isinstance(raw, dict) else None
        if not isinstance(rows, list):
            rows = read_json(self.legacy_file, [])
        return [Server(**_migrate(row)) for row in rows if isinstance(row, dict)]

    def _nothing_to_do(self, would_change: Callable[[Server], bool]) -> bool:
        """True when no row as last read would be changed by a sweep.

        For the timers that ask the same question every few seconds and are
        almost always told "nothing" - reconcile's hostnames every 20 s, the
        domain sweep every minute, the trash hourly. Each used to take the
        write lock and read and parse the whole table uncached (_for_write)
        just to find that out, holding up every edit for the length of it.
        The cached rows answer it now; only a "yes" goes on to the lock and
        the real read, which decides again on what is stored - so a cache a
        moment old can delay a change by one pass, never make a wrong one.
        `would_change` only reads the rows: they may be the cache's own.
        """
        try:
            rows, _cached = self._rows()
        except Exception:
            return False  # let the write path say what is wrong
        return not any(would_change(s) for s in rows)

    def _for_write(self) -> tuple[list[Server], dict[str, str]]:
        """The rows as the database holds them right now, for a change.

        Never the cache and never the mirror: a change is made to what is
        stored, and `before` is what `_write_all` diffs against.
        """
        if not db.configured:
            raise InventoryUnavailable("this install has no database, so the inventory is read-only")
        try:
            raw = db.query("SELECT id, doc FROM servers")
        except Exception as err:
            raise InventoryUnavailable(f"the database is unreachable, so the inventory cannot be changed: {err}") from err
        return [Server(**_migrate(doc)) for _, doc in raw], {row_id: _canonical(doc) for row_id, doc in raw}

    # -- the move from servers.json -----------------------------------------

    def restore(self) -> int:
        """Fill an EMPTY table: from the mirror, or else from the old servers.json.

        Returns how many rows went in. Does nothing when the table has rows,
        or when the database cannot be reached - it runs again on the next
        start and after every reconnection (main.restore_from_mirrors).

        The mirror first: it is rewritten on every change, so when both are
        there it is the newer copy - the order the domains learned the hard
        way (main.restore_from_mirrors). A restore of a backup from before
        v9 brings back its servers.json and removes any mirror the run did
        not have (deploy/restore.py), so the backup's own inventory is the
        one that comes back.

        The old file is deleted once its rows are in the table and counted;
        from then on the table is the inventory and the mirror is its copy.
        A file left beside a table that has rows is logged and left alone:
        something put it there, and deleting it is not this function's call.
        """
        if not db.configured or not db.available():
            return 0
        count = db.query("SELECT count(*) FROM servers")[0][0]
        if count:
            if self.legacy_file.exists():
                log.warning("%s is ignored: the inventory is in the database (%d rows)",
                            self.legacy_file, count)
            return 0
        raw = self.mirror.read(None)
        mirrored = raw.get("servers") if isinstance(raw, dict) else None
        source = "mirror"
        if not mirrored:
            if not self.legacy_file.exists():
                return 0
            mirrored = read_json(self.legacy_file, [])
            source = "servers.json"
        rows = [Server(**_migrate(row)) for row in mirrored if isinstance(row, dict)]
        if not rows:
            return 0
        with self._lock:
            self._write_all(rows, {})
        stored = db.query("SELECT count(*) FROM servers")[0][0]
        if stored != len(rows):
            raise RuntimeError(f"restored {len(rows)} servers from the {source} but the table holds {stored}")
        log.warning("the inventory was restored into the database from %s: %d rows",
                    "its mirror" if source == "mirror" else source, len(rows))
        db.audit("servers.restored", actor="restore", subject=None, source=source, count=len(rows))
        if source == "servers.json":
            self.legacy_file.unlink(missing_ok=True)
            log.warning("%s imported and deleted", self.legacy_file)
        return len(rows)

    def _one(self, pick: Callable[[list[Server]], Server | None]) -> Server | None:
        """The row `pick` chooses from the inventory, copied like `list` copies -
        without copying every other row to find it."""
        rows, cached = self._rows()
        row = pick(rows)
        return _copy(row) if row is not None and cached else row

    def get(self, server_id: str) -> Server | None:
        return self._one(lambda rows: _find(rows, server_id))

    def ids(self, keep: Callable[[Server], bool]) -> frozenset[str]:
        """The ids of the rows `keep` accepts, read without copying any row.

        For the per-request scope check in prom.py, which needs ids only and
        runs on every metrics request a scoped caller makes. `keep` must
        only read the row it is given.
        """
        return frozenset(s.id for s in self._rows()[0] if keep(s))

    @staticmethod
    def match_in(servers: Iterable[Server], ann: Announcement) -> tuple[Server | None, bool]:
        """Which row an announcement is about: `(row, adopted)`, or `(None, False)`.

        The one identity rule for announcements, used by `match` (read-only,
        before the reachability probes) and `record_announcement` (under the
        lock, before the write), so the two cannot disagree:

          1. a row with this serial - the normal case after the first contact
          2. a serial-less row with the same OS whose PRIMARY address the
             machine reports - one added from the dashboard before it could
             announce. `adopted` is True. The primary, not any address: a
             row's secondary addresses are the ones a DHCP lease may have
             handed to another machine since, and matching on one of those
             would attach this machine's serial to somebody else's row.
        """
        server = next((s for s in servers if s.serial and s.serial == ann.serial), None)
        if server is not None:
            return server, False
        for s in servers:
            if s.os == ann.os and s.serial is None and s.addresses[0] in ann.addresses:
                return s, True
        return None, False

    def match(self, ann: Announcement) -> Server | None:
        """The row an announcement would land on, without changing anything.

        agent.py asks this before probing, so the probes use the row's actual
        exporter port rather than the announcement's. The row may change
        between this read and `record_announcement`'s own resolution under
        the lock; both apply `match_in`, so at worst the probe ran on a port
        that was correct a moment ago.
        """
        return self._one(lambda rows: self.match_in(rows, ann)[0])

    @staticmethod
    def owner_of(servers: Iterable[Server], address: str, port: int) -> Server | None:
        """The server scraped at `address:port`, whichever of its addresses that
        is, from a list already loaded - callers holding one must not pay for
        a second read of the file."""
        return next((s for s in servers if s.has_target(address, port)), None)

    @staticmethod
    def clash_in(servers: Iterable[Server], server: Server) -> tuple[Server, str] | None:
        """Another server already scraped at one of `server`'s targets.

        Returns that server and the offending `host:port`, or None. Every
        target is checked, not just the primary: a host:port is the Prometheus
        `instance`, and two rows sharing one would double-scrape it and show
        one machine's metrics under two names.

        Takes the list rather than reading it, so `add` and `replace` can run
        the check inside the lock against the rows they are about to write.
        Checked outside the lock, two concurrent requests for the same target
        both pass and both land.
        """
        for other in servers:
            if other.id == server.id:
                continue
            for address in server.addresses:
                if other.has_target(address, server.port):
                    return other, f"{address}:{server.port}"
        return None

    # -- writes --------------------------------------------------------------

    def add(self, server: Server) -> Server:
        """Append a row. Raises TargetClash if a target is already taken."""
        with self._lock:
            servers, before = self._for_write()
            self._reject_clash(servers, server)
            servers.append(server)
            self._write_all(servers, before)
        return server

    def add_or_absorb(
        self, server: Server, may_absorb: Optional[Callable[[Server], bool]] = None
    ) -> tuple[Server, bool]:
        """Add a row - or, if it names a machine already here, add its address.

        A server added with the same name (case-insensitive), operating
        system and exporter port as an existing row that is not in the trash
        is the same machine with a new address - a laptop after a DHCP
        change, re-added by hand. Its addresses join that row and the row
        comes back with `True`; nothing new is created. Otherwise this is
        `add`, and the pair is `(server, False)`.

        The clash rule still applies to each address joining the row: one
        another machine is scraped at is refused, as it would be on `add`.
        Same-hostname duplicates under a *different* name are caught later,
        from what the machine reports, by reconcile.py.

        `may_absorb` limits which rows can take the address: only ones the
        caller may change. Without it a domain moderator could add a server
        named like one in someone else's domain and have their address
        attached to that row - fake metrics under another team's machine,
        and the whole row handed back in the reply. A same-named row the
        caller may not change is simply not a match; a new row is made.
        """
        with self._lock:
            servers, before = self._for_write()
            same = next(
                (
                    s
                    for s in servers
                    if s.name.lower() == server.name.lower()
                    and s.os == server.os
                    and s.port == server.port
                    and s.state != ServerState.trashed
                    and (may_absorb is None or may_absorb(s))
                ),
                None,
            )
            if same is None:
                self._reject_clash(servers, server)
                servers.append(server)
                self._write_all(servers, before)
                return server, False

            new = [a for a in server.addresses if a not in same.addresses]
            for a in new:
                owner = self.owner_of((s for s in servers if s.id != same.id), a, same.port)
                if owner is not None:
                    raise TargetClash(owner, f"{a}:{same.port}")
            if not new:
                return same, True
            # A full row makes room rather than refusing (owner, 2026-10-05:
            # "this should be automatic, keep the latest two"). The address
            # just typed, or just found by a scan, is the newest; of the old
            # ones the row gives up the one the machine has gone longest
            # without naming - the oldest stamp - and an address with no
            # stamp (added by hand, never announced) before any that has
            # one, last-listed first. The same reasoning as
            # record_announcement, minus its hand-added exemption: here a
            # person is asking. Its stamp goes with it (Server._default_port
            # drops stamps for addresses no longer listed).
            kept = list(same.addresses)
            for a in reversed(_by_freshness(kept, same.address_seen)):
                if len(kept) + len(new) <= MAX_ADDRESSES:
                    break
                kept.remove(a)
            merged = Server(
                **{**same.model_dump(exclude=COMPUTED_FIELDS), "addresses": [*kept, *new]}
            )
            self._write_all(_replaced(servers, merged), before)
            return merged, True

    def update(self, server_id: str, change: Callable[[Server], Server]) -> Server:
        """Read the row, apply `change`, write it back - all under the lock.

        A PATCH used to read the row outside the lock and replace it later,
        so an agent announcement or a reconcile pass landing in between was
        silently undone. `change` may raise to refuse; KeyError if the row
        is gone. Raises TargetClash like `add`.
        """
        with self._lock:
            servers, before = self._for_write()
            current = _find(servers, server_id)
            if current is None:
                raise KeyError(server_id)
            updated = change(current)
            self._reject_clash(servers, updated)
            self._write_all([*(s for s in servers if s.id != server_id), updated], before)
        return updated

    def replace(self, server: Server) -> Server:
        """Overwrite the row with this id. Raises TargetClash like `add`."""
        with self._lock:
            servers, before = self._for_write()
            self._reject_clash(servers, server)
            self._write_all(_replaced(servers, server), before)
        return server

    @classmethod
    def _reject_clash(cls, servers: list[Server], server: Server) -> None:
        clash = cls.clash_in(servers, server)
        if clash:
            other, target = clash
            raise TargetClash(other, target)

    def record_announcement(
        self,
        ann: Announcement,
        reachable: list[str],
        unreachable: list[str],
        *,
        auto_approve: bool,
        prune_after: timedelta,
        agent_current: Optional[str] = None,
    ) -> AnnounceResult:
        """Apply what a machine just said about itself.

        Identity is resolved by `match_in` (serial first, then adoption of a
        serial-less row by its primary address); an adopted row gets the
        serial attached so from then on it matches by serial. No match means
        a new machine, created as `pending` unless `auto_approve`, named
        after its hostname.

        Then the reported addresses that the API could reach are added (never
        removed by this call: a machine on two networks only ever sees one
        of them), each announced address is stamped with now, and announced
        addresses not heard of for `prune_after` are dropped. One `now` for
        the whole announcement, on purpose: Server.scrape_addresses reads the
        addresses sharing the newest stamp as "where the machine is right
        now" and Prometheus scrapes those, while older announced ones stay
        on the row but out of the targets file until they are named again
        or pruned. Addresses added
        by hand carry no stamp and are never pruned - and the primary is never
        pruned either, so a row cannot empty itself.

        `reachable` may be empty (the host is on a network the API cannot
        see); the row is still stamped and the caller still learns what was
        rejected, so the agent's log says why nothing changed.

        Raises TargetClash if a new machine's every address is already
        another row's scrape target; the route answers 409.

        `agent_current` is the agent version the API ships for this machine's
        OS; an announcement reporting it clears a pending update request
        (see `_note_agent`).
        """
        now = datetime.now(timezone.utc)
        # Almost every announcement repeats the last one: the stamps refresh
        # on a ten-minute granularity, so the other nine minutes change
        # nothing. Those are answered from the cached rows, without the write
        # lock and the whole table read and parsed for it - the cost that grew
        # with the fleet, once per machine per minute. Only one that would
        # change something goes on to the lock and decides again on what is
        # stored, as `_nothing_to_do` does for the sweeps.
        unchanged = self._unchanged_by(ann, reachable, now, prune_after, agent_current)
        if unchanged is not None:
            return AnnounceResult(server=unchanged, created=False, adopted=False, added=[], pruned=[],
                                  unreachable=unreachable)
        with self._lock:
            servers, before = self._for_write()
            fresh, created, adopted, added, pruned, changed = self._apply_announcement(
                servers, ann, reachable, now, auto_approve=auto_approve, prune_after=prune_after,
                agent_current=agent_current,
            )
            if changed:
                self._write_all(_replaced(servers, fresh), before)

        return AnnounceResult(
            server=fresh,
            created=created,
            adopted=adopted,
            added=added,
            pruned=pruned,
            unreachable=unreachable,
        )

    def _unchanged_by(
        self, ann: Announcement, reachable: list[str], now: datetime, prune_after: timedelta,
        agent_current: Optional[str],
    ) -> Server | None:
        """The row as it stands, if this announcement would change nothing on it.

        None when it would, or when the rows are not the database's cached
        ones (read from the mirror while it is down: a write could not be
        made, and the locked path says so). The matched row is copied before
        the announcement is applied to it - the cache's own rows are never
        changed - and a new or adopted machine is always a change.
        """
        try:
            rows, cached = self._rows()
        except Exception:
            return None  # let the write path say what is wrong
        if not cached:
            return None
        server, adopted = self.match_in(rows, ann)
        if server is None or adopted:
            return None
        view = [_copy(s) if s is server else s for s in rows]
        fresh, _created, _adopted, _added, _pruned, changed = self._apply_announcement(
            view, ann, reachable, now, auto_approve=False, prune_after=prune_after, agent_current=agent_current,
        )
        return None if changed else fresh

    def _apply_announcement(
        self, servers: list[Server], ann: Announcement, reachable: list[str], now: datetime, *,
        auto_approve: bool, prune_after: timedelta, agent_current: Optional[str],
    ) -> tuple[Server, bool, bool, list[str], list[str], bool]:
        """Apply an announcement to `servers` in place (see record_announcement).

        Returns the row as it now is, whether it was created or adopted, the
        addresses added and pruned, and whether anything needs writing.
        """
        created = False

        server, adopted = self.match_in(servers, ann)
        if server is None:
            # A new row starts with one address - the primary - and the
            # loop below adds the other reachable ones under the same
            # ownership check it applies to every row. The primary is the
            # first reachable address no other row is scraped at, or
            # failing that the first announced one nobody owns: an
            # address the API cannot reach is still this machine's, and
            # a row needs one. If every address the machine reported is
            # already another row's target, this is not a new machine
            # but a clash, and it is refused like one from the dashboard.
            port = ann.port if ann.port is not None else DEFAULT_PORTS[ann.os]
            candidates = [*reachable, *(a for a in ann.addresses if a not in reachable)]
            primary = next(
                (a for a in candidates if self.owner_of(servers, a, port) is None), None
            )
            if primary is None:
                owner = self.owner_of(servers, candidates[0], port)
                raise TargetClash(owner, f"{candidates[0]}:{port}")
            server = Server(
                # A hostname may be 253 characters and a name only 64.
                # Unchecked, a long one failed validation on every
                # announcement - a 500 every minute, forever.
                name=ann.hostname[:64],
                addresses=[primary],
                os=ann.os,
                port=port,
                state=ServerState.active if auto_approve else ServerState.pending,
                serial=ann.serial,
                platform=ann.platform,
            )
            created = True
            servers.append(server)

        # What the machine says it runs on. A WSL distribution knows it
        # is one, and can usually name its Windows host by serial; that
        # host's own agent announces under the same serial, so the link
        # is exact. Never cleared here: an announcement that says nothing
        # about a host (interop disabled, as in docker-desktop) leaves a
        # link someone set by hand alone.
        if ann.platform is not None:
            server.platform = ann.platform
        if ann.host_serial:
            host = next(
                (s for s in servers if s.serial == ann.host_serial and s.id != server.id), None
            )
            if host is not None:
                server.host_id = host.id

        agent_changed = self._note_agent(server, ann, now, agent_current)

        # The same uniqueness rule the dashboard's add/edit path enforces:
        # an address another row is already scraped at on this port is not
        # added here either, and the row never grows past what the model
        # allows - an over-full row would fail validation below and turn
        # every later announcement from this machine into a 500.
        #
        # A full row makes room rather than refusing: a machine that has
        # moved to a third network is AT the third network, and the
        # address to give up is the one it has gone longest without
        # naming. Only an address it did not name in this announcement,
        # and only one it named at some point - an address added by hand
        # has no stamp and is never replaced from here. With nothing to
        # give up (both named just now, or both hand-added) the new
        # address is not added.
        added: list[str] = []
        replaced: list[str] = []
        named = set(ann.addresses)
        for a in reachable:
            if a in server.addresses:
                continue
            if self.owner_of(servers, a, server.port) is not None:
                continue
            if len(server.addresses) >= MAX_ADDRESSES:
                stale = sorted(
                    (x for x in server.addresses if x not in named and x in server.address_seen),
                    key=lambda x: server.address_seen[x],
                )
                if not stale:
                    break
                server.addresses.remove(stale[0])
                server.address_seen.pop(stale[0], None)
                replaced.append(stale[0])
            server.addresses.append(a)
            added.append(a)
        # Stamp every reported address that is on the row, reachable or
        # not: "reported but unreachable from here" is still "this
        # machine still has this address", and must not count as stale.
        #
        # All of them at once, and only when it matters: the addresses
        # stamped with the newest time are the ones Prometheus scrapes
        # (Server.current_addresses), so they must move together; and a
        # restamp is only worth a write when a stamp is getting old or
        # the machine now reports a different set of addresses.
        announced = [a for a in ann.addresses if a in server.addresses]
        seen = server.address_seen
        newest = max(seen.values()) if seen else None
        current = {a for a, t in seen.items() if t == newest}
        restamp = created or current != set(announced) or any(
            seen.get(a) is None or now - seen[a] >= SEEN_REFRESH for a in announced
        )
        if restamp:
            for a in announced:
                server.address_seen[a] = now
        if created:
            # A fresh row's addresses were all just announced.
            for a in server.addresses:
                server.address_seen[a] = now

        pruned: list[str] = list(replaced)
        cutoff = now - prune_after
        for a in list(server.addresses[1:]):
            seen = server.address_seen.get(a)
            if seen is not None and seen < cutoff:
                server.addresses.remove(a)
                server.address_seen.pop(a, None)
                pruned.append(a)

        if adopted:
            server.serial = ann.serial

        # Re-validate through the model so de-duplication and the
        # address_seen tidy-up run, then persist - if anything changed.
        fresh = Server(**server.model_dump(exclude=COMPUTED_FIELDS))
        changed = bool(created or adopted or added or pruned or restamp or agent_changed)
        return fresh, created, adopted, added, pruned, changed

    @staticmethod
    def _note_agent(server: Server, ann: Announcement, now: datetime, current: Optional[str]) -> bool:
        """Record the agent's version and watcher role on the row. True if it changed.

        The version is written when it differs, and its seen-time on the
        address stamps' ten-minute granularity: it is shown, not alerted on.
        An announcement that reports the version the API ships settles an
        update request - the agent has what it was asked to fetch.

        The watcher's seen-time is refreshed far more often, once a minute,
        because OutsideWatcherSilent reads it with a ten-minute limit: a stamp
        refreshed on SEEN_REFRESH could be ten minutes old on a watcher that
        announced a moment ago. Agents announce on their five-minute heartbeat,
        so in practice this is one write per watcher per heartbeat. `watcher:
        false` - the watcher switched off on the host - forgets it, so the
        rule does not report a watcher that was retired on purpose; an agent
        that says nothing about it (one from before the watcher) changes
        nothing.
        """
        changed = False
        if ann.agent_version is not None:
            if server.agent_version != ann.agent_version:
                server.agent_version = ann.agent_version
                server.agent_seen = now
                changed = True
            # On the ten-minute granularity as a rule; on every announcement
            # while an update is asked for or under way, when the Agents tab
            # shows "checked in N ago" live and ten minutes stale misleads.
            elif (server.agent_seen is None or now - server.agent_seen >= SEEN_REFRESH
                  or server.agent_update_requested
                  or (ann.update is not None and ann.update.status in ("downloading", "installing", "verifying"))):
                server.agent_seen = now
                changed = True
            if server.agent_update_requested and current and ann.agent_version == current:
                server.agent_update_requested = False
                server.agent_update_offered = None
                changed = True
        if ann.update is not None:
            report = ann.update if ann.update.at is not None else ann.update.model_copy(update={"at": now})
            if server.agent_update is None or server.agent_update.model_dump(exclude={"at"}) != report.model_dump(exclude={"at"}):
                server.agent_update = report
                changed = True
        if ann.watcher is True:
            if server.watcher_seen is None or now - server.watcher_seen >= WATCHER_REFRESH:
                server.watcher_seen = now
                changed = True
        elif ann.watcher is False and server.watcher_seen is not None:
            server.watcher_seen = None
            changed = True
        return changed

    def merge(
        self,
        into_id: str,
        source_id: str,
        guard: Optional[Callable[[Server, Server], None]] = None,
        drop_if_full: Sequence[str] = (),
    ) -> Server:
        """Fold `source` into `into`: one machine that was added twice.

        The source's addresses are appended to the target's (the target keeps
        its name and metadata) and the source row is deleted, in one write, so
        Prometheus never sees a moment with the address in neither row or in
        both.

        Two things are taken from the source when the target has none of its
        own, because they are what identity is made of and losing them is
        silent:

          serial     how a machine is recognised after it moves. Merging an
                     announced row into a hand-added one used to throw it
                     away, so the next address change made a third row, and
                     nothing said why. The hand-added row is usually the
                     target - it is older and carries the name a person chose
                     - which is exactly the case that lost it.
          hostname   the same argument, for the name the machine reports.

        The source's databases come along on the same terms - when the target
        lists none - since they are what the machine runs, whichever of its
        two rows somebody happened to attach them to.

        The primary address is the freshest one the machine has actually been
        seen at, not whichever row happened to be the target: after a move,
        the target's primary is the address nobody answers on, and leaving it
        first means the next announcement matches nothing (ServerStore.match_in
        deliberately considers only the primary).

        Only rows with the same OS and exporter port can be merged: a Linux row
        and a Windows row are not one machine whatever their addresses say, and
        the port is part of every target string.

        What this cannot do is rewrite history. Series Prometheus already
        stored under the source's `server_id` keep that label; from the next
        scrape on, every address reports under the target's id. Raises
        ValueError when the rows cannot be merged - TooManyAddresses when the
        result would be over the limit; the route turns either into a 409.

        `drop_if_full` is addresses that may be left out, in that order and
        only as many as it takes to fit the limit. reconcile.py passes the
        ones Prometheus says nobody answers on: a machine that moved twice
        has two dead addresses and one live one, and refusing that merge
        left its cards apart for good (Vaishnavi / cipl1235, 2026-09-28).

        `guard(into, source)` runs under the lock against the rows as they
        are, and may raise to refuse. The route's domain check used to run on
        a read taken before the lock, so a row moved into another domain in
        between was merged - and deleted - on the strength of where it had
        been a moment earlier.
        """
        if into_id == source_id:
            raise ValueError("a server cannot be merged into itself")
        with self._lock:
            servers, before = self._for_write()
            into, source = _find(servers, into_id), _find(servers, source_id)
            if into is None or source is None:
                raise KeyError("server not found")
            if guard is not None:
                guard(into, source)
            if into.os != source.os:
                raise ValueError(
                    f"{source.name} runs {source.os.value}, {into.name} runs {into.os.value} - not one machine"
                )
            if into.port != source.port:
                raise ValueError(
                    f"{source.name} is scraped on port {source.port}, {into.name} on {into.port}"
                )
            seen = {**source.address_seen, **into.address_seen}
            addresses = list(dict.fromkeys([*into.addresses, *source.addresses]))
            for a in drop_if_full:
                if len(addresses) <= MAX_ADDRESSES:
                    break
                if a in addresses:
                    addresses.remove(a)
                    seen.pop(a, None)
            _check_capacity(into.name, addresses)
            merged = Server(
                **{
                    **into.model_dump(exclude=COMPUTED_FIELDS),
                    "addresses": _by_freshness(addresses, seen),
                    "address_seen": seen,
                    "serial": into.serial or source.serial,
                    "hostname": into.hostname or source.hostname,
                    "databases": [
                        d.model_dump() for d in (into.databases or source.databases)
                    ],
                }
            )
            remaining = [s for s in servers if s.id not in (into_id, source_id)]
            remaining.append(merged)
            self._write_all(remaining, before)
        return merged

    def record_hostnames(self, hostnames: dict[str, str]) -> int:
        """Remember what each machine calls itself. Returns how many changed.

        Called by reconcile.py with what the exporters report. Writes only
        when something actually differs: this runs every 20 seconds against
        a file that is rewritten atomically along with Prometheus' service
        discovery document, and rewriting both to store the same values would
        be a needless churn of the targets file on every pass.

        A row whose machine has fallen silent keeps the last name it gave.
        That is the point of storing it - see reconcile.duplicates.
        """
        def differs(s: Server) -> bool:
            name = (hostnames.get(s.id) or "").strip()
            return bool(name) and s.hostname != name

        if self._nothing_to_do(differs):
            return 0
        with self._lock:
            servers, before = self._for_write()
            changed = 0
            for s in servers:
                name = (hostnames.get(s.id) or "").strip()
                if name and s.hostname != name:
                    s.hostname = name
                    changed += 1
            if changed:
                self._write_all(servers, before)
            return changed

    def clear_domain(self, domain_id: str) -> list[str]:
        """Unassign every server in a domain. Returns the ids that changed.

        Called when a domain is deleted. Unassigning rather than refusing the
        delete: a domain is a label somebody applied, and removing a label
        should not require first dismantling everything it is on.

        The ids rather than a count so the caller can say what it changed.
        The domain is already gone from PostgreSQL by the time this runs - see
        delete_domain in api/domains.py for why that ordering, and
        unassign_unknown_domains below for what finishes the job if this half
        never happens.
        """
        with self._lock:
            servers, before = self._for_write()
            hit = [s for s in servers if s.domain == domain_id]
            if not hit:
                return []
            for s in hit:
                s.domain = None
            self._write_all(servers, before)
        return [s.id for s in hit]

    def unassign_unknown_domains(self, known: set[str]) -> list[str]:
        """Unassign servers pointing at a domain that no longer exists.

        The domains and the inventory are separate stores, each writing in
        its own transaction (the inventory's also rewrites file_sd), so the
        two cannot share one. Deleting a domain is therefore
        two writes, and a process that dies between them leaves the pair
        disagreeing. This is how that disagreement ends.

        It only has to exist because of which write goes first. The domain is
        removed from PostgreSQL first and the servers are cleared second, so
        an interruption leaves servers referencing a domain that is gone - a
        stale `domain=` label on a Prometheus target, visible and fixable. The
        other order loses the assignments outright: the servers are cleared,
        the domain survives, and nothing anywhere records which servers used
        to be in it. A wrong label that heals in a minute beats data that is
        simply gone.

        Returns the names it changed, for the log.
        """
        if self._nothing_to_do(lambda s: bool(s.domain) and s.domain not in known):
            return []
        with self._lock:
            servers, before = self._for_write()
            hit = [s for s in servers if s.domain and s.domain not in known]
            if not hit:
                return []
            for s in hit:
                s.domain = None
            self._write_all(servers, before)
        return [s.name for s in hit]

    def purge_trash(self, older_than: timedelta) -> list[str]:
        """Delete for good every trashed row older than `older_than`.

        Returns the names removed, for the log. Called at startup and on a
        timer by main.py; the trash's whole promise is that nothing in it
        outlives its clock, and a row must not survive just because the API
        happened to be restarted on the day.
        """
        cutoff = datetime.now(timezone.utc) - older_than

        def expired(s: Server) -> bool:
            return s.state == ServerState.trashed and s.trashed_at is not None and s.trashed_at < cutoff

        if self._nothing_to_do(expired):
            return []
        with self._lock:
            servers, before = self._for_write()
            gone = [s for s in servers if expired(s)]
            if not gone:
                return []
            gone_ids = {s.id for s in gone}
            remaining = [s for s in servers if s.id not in gone_ids]
            self._write_all(remaining, before)
        return [s.name for s in gone]

    def delete(self, server_id: str, guard: Optional[Callable[[Server], None]] = None) -> bool:
        """Remove a row. False if it is not there.

        `guard(row)` runs under the lock, against the row as it is at that
        moment, and may raise to refuse - the same reason `update` and `merge`
        take one: a check made on an earlier read can be out of date by the
        time the write happens.
        """
        with self._lock:
            servers, before = self._for_write()
            doomed = _find(servers, server_id)
            if doomed is None:
                return False
            if guard is not None:
                guard(doomed)
            remaining = [s for s in servers if s.id != server_id]
            # Whatever ran inside the deleted machine is on its own now.
            for s in remaining:
                if s.host_id == server_id:
                    s.host_id = None
            self._write_all(remaining, before)
        return True

    # -- internals -----------------------------------------------------------

    def _write_all(self, servers: Iterable[Server], before: dict[str, str]) -> None:
        """Make the table hold exactly `servers`, given it held `before`.

        Only the rows that changed are written, and the rows that went are
        deleted, in one transaction: an announcement changes one row, and
        rewriting every row for it would be a write per server per minute.
        """
        self._invalidate()
        servers = sorted(servers, key=lambda s: s.name.lower())
        docs = {s.id: s.model_dump(mode="json", exclude=NOT_STORED) for s in servers}

        # file_sd first, the table second. If the file_sd write fails, nothing
        # has changed anywhere and the request fails cleanly. The other order
        # can leave a server deleted from the inventory but still scraped by
        # Prometheus — the UI and reality disagreeing is the worst outcome.
        #
        # There are two targets documents, so a failure can come between
        # them: servers.json already new, databases.json still old. Both are
        # then put back as the unchanged inventory describes them.
        try:
            self._write_targets(servers)
        except OSError:
            # The original failure is the one worth reporting.
            with contextlib.suppress(Exception):
                self._write_targets(self._as_stored(before))
            raise
        try:
            with db.transaction() as cur:
                for s in servers:
                    doc = docs[s.id]
                    if before.get(s.id) == _canonical(doc):
                        continue
                    cur.execute(
                        """
                        INSERT INTO servers (id, name, os, state, domain_id, doc, updated_at)
                        VALUES (%s, %s, %s, %s, %s, %s::jsonb, now())
                        ON CONFLICT (id) DO UPDATE
                           SET name = EXCLUDED.name, os = EXCLUDED.os, state = EXCLUDED.state,
                               domain_id = EXCLUDED.domain_id, doc = EXCLUDED.doc, updated_at = now()
                        """,
                        (s.id, s.name, s.os.value, s.state.value, s.domain, json.dumps(doc)),
                    )
                gone = [row_id for row_id in before if row_id not in docs]
                if gone:
                    cur.execute("DELETE FROM servers WHERE id = ANY(%s)", (gone,))
        except Exception as err:
            # Put file_sd back as the table still describes it, then report:
            # as the database being unreachable when it is, and as itself
            # when it is not - that is a fault in the write, not an outage.
            with contextlib.suppress(Exception):
                self._write_targets(self._as_stored(before))
            if db.available():
                raise
            raise InventoryUnavailable(f"the inventory could not be written to the database: {err}") from err
        finally:
            # And again after. A read on another thread - list() takes no
            # lock - that ran during the transaction could otherwise cache the
            # rows from before it.
            self._invalidate()
        self.mirror.write({
            "_comment": "Read-only mirror of the servers table, read while the database is down. Edited here, it is ignored.",
            "servers": [docs[s.id] for s in servers],
        })

    @staticmethod
    def _as_stored(before: dict[str, str]) -> list[Server]:
        """The rows `before` describes, for putting file_sd back after a failed write."""
        return [Server(**_migrate(json.loads(text))) for text in before.values()]

    def _invalidate(self) -> None:
        with self._cache_lock:
            self._writes += 1
            self._cache = None

    def _write_targets(self, servers: Iterable[Server]) -> None:
        """Write both file_sd documents, the fleet's and then the databases'.

        What goes in each, and why every label is there, is store_targets.py.
        """
        fleet, databases = targets_documents(servers)
        atomic_write(self.targets_file, json.dumps(fleet, indent=2), mode=TARGETS_MODE)
        atomic_write(self.databases_file, json.dumps(databases, indent=2), mode=TARGETS_MODE)
