"""Maintenance windows: planned work that should not page anybody.

Patching a server on Sunday night used to mean either a Cliq channel full of
"ServerDown" for an outage everybody had agreed to, or somebody remembering to
open Alertmanager's UI, write a silence by hand and remember to take it off
again. A window says it once - this server (or every server in this domain),
from then to then, or every Sunday at 02:00 for three hours - and UniDash
keeps an Alertmanager silence in place for exactly as long as the window is
open.

The window is the record; the silence is derived
------------------------------------------------
The table (db.INCIDENT_TABLES) is what people edit. The silence is what
Alertmanager acts on, and the reconciler below keeps the two agreeing, every
MAINTENANCE_SECONDS and straight after every change made here:

* a window that is open now has exactly one live silence, whose matchers are
  the window's servers (`server_id="X"`, or `server_id=~"a|b|c"` for a
  domain - its servers as the inventory has them now, so a machine filed
  into the domain mid-window is silenced from the next pass) and whose end
  is the end of the current occurrence;
* a silence that no longer matches its window - edited, ended early, a
  domain that gained a server - is expired and replaced;
* a silence whose window is gone is expired.

Each silence's comment carries its window's id ("... (UniDash window
<id>)"), and the reconciler reads Alertmanager's own list rather than trusting
the id it last stored. So a silence expired by hand in Alertmanager's UI comes
back on the next pass (the window says so), a window deleted while
Alertmanager was down has its silence expired when it returns, and nothing
depends on a write to two systems having both succeeded.

Recurrence
----------
Once, or weekly. A weekly window is a weekday and a local time in a named
zone, taken from its first occurrence, and a duration. The zone is the one the
browser that made it was in (the person who says "every Sunday at 02:00"
means their 02:00), falling back to the API's TZ - the same ops setting the
backup scheduler reads (deploy/scheduler.py), UTC when unset. Local times go
through zoneinfo, so a window at 02:00 stays at 02:00 across a daylight-saving
change; a duration is a length of real time.

The occurrences themselves are worked out in maintenance_schedule.py.

The inventory answer marks every server in an open window
(`in_maintenance: {until, reason}`), computed at read time, so the fleet card
and the server page can say so without a second request.

Every write here, and every silence the reconciler makes or removes, is in the
audit log.
"""

from __future__ import annotations

import logging
import re
import threading
import uuid
from datetime import datetime, timedelta
from typing import Any, Literal, Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field, field_validator, model_validator

from . import DATA_DIR, env_float
from .auth import (
    Principal,
    current_principal,
    require_inventory_write,
    require_signed_in,
    username_of,
    sees_server,
    visible_to,
)
from .db import Cached, Mirror, db
from .users import SIDE_SERVERS
from .text import clean_text
from .maintenance_schedule import (
    WEEKDAYS as WEEKDAYS,
    _iso as _iso,
    _now as _now,
    _parse as _parse,
    _span as _span,
    _utc as _utc,
    _weekly_starts as _weekly_starts,
    _zone as _zone,
    next_occurrence as next_occurrence,
    occurrence as occurrence,
    ops_zone as ops_zone,
    state_of as state_of,
)

log = logging.getLogger("unidash.maintenance")

router = APIRouter()

MAINTENANCE_MIRROR = Mirror(DATA_DIR / "maintenance.mirror.json")

#: How often the reconciler checks that every open window has its silence.
#: A minute: a window opens within a minute of its start time, and every
#: change made from the dashboard wakes it at once anyway.
MAINTENANCE_SECONDS = env_float("UNIDASH_MAINTENANCE_SECONDS", 60.0)

#: Shortest and longest window, in minutes. Five minutes is a reboot; thirty
#: days is Alertmanager's own practical ceiling for a silence people will
#: remember they made.
MIN_MINUTES = 5
MAX_MINUTES = 30 * 24 * 60
#: A weekly occurrence must end before the next one starts.
MAX_WEEKLY_MINUTES = 7 * 24 * 60 - 1

#: How long a window that is over is kept, so "what did we have planned last
#: week" can still be answered from the audit log and the list for a while.
KEEP_OVER_DAYS = 30

MARKER = re.compile(r"\(UniDash window ([0-9a-f]{12})\)\s*$")


# ---------------------------------------------------------------------------
# The store
# ---------------------------------------------------------------------------

_COLUMNS = (
    "id, server_id, domain_id, starts_at, ends_at, recurrence, weekday, local_time, "
    "duration_minutes, timezone, reason, created_by, created_at, silence_id"
)
_NAMES = [c.strip() for c in _COLUMNS.split(",")]


def _from_row(r) -> dict:
    return dict(zip(_NAMES, r, strict=True))


def _from_mirror(row: dict) -> Optional[dict]:
    try:
        w = {name: row.get(name) for name in _NAMES}
        for key in ("starts_at", "ends_at", "created_at"):
            w[key] = _parse(w[key])
        if w["starts_at"] is None or not w["id"] or not w["duration_minutes"]:
            return None
        return w
    except Exception:
        return None


def _to_json(w: dict) -> dict:
    return {k: (_iso(v) if isinstance(v, datetime) else v) for k, v in w.items()}


class MaintenanceStore:
    """The maintenance_windows table, cached briefly and mirrored."""

    def __init__(self):
        self._lock = threading.RLock()
        self._cache = Cached()

    def _load(self) -> list[dict]:
        try:
            rows = db.query(f"SELECT {_COLUMNS} FROM maintenance_windows ORDER BY starts_at")  # noqa: S608 - a literal column list
            return [_from_row(r) for r in rows]
        except Exception as err:
            log.warning("reading maintenance windows from the mirror: %s", err)
            return self.mirrored()

    @staticmethod
    def mirrored() -> list[dict]:
        raw = MAINTENANCE_MIRROR.read({})
        rows = raw.get("windows") if isinstance(raw, dict) else None
        if not isinstance(rows, list):
            return []
        return [w for w in (_from_mirror(r) for r in rows if isinstance(r, dict)) if w]

    def list(self) -> list[dict]:
        return list(self._cache.get(self._load))

    def get(self, window_id: str) -> Optional[dict]:
        return next((w for w in self.list() if w["id"] == window_id), None)

    def _after_write(self) -> None:
        self._cache.clear()
        MAINTENANCE_MIRROR.write(
            {
                "_comment": "Read-only mirror of the maintenance_windows table. Edited here, it is ignored.",
                "windows": [_to_json(w) for w in self.list()],
            }
        )

    def add(self, w: dict) -> dict:
        with self._lock:
            rows = db.query(
                f"""
                INSERT INTO maintenance_windows
                    (id, server_id, domain_id, starts_at, ends_at, recurrence, weekday,
                     local_time, duration_minutes, timezone, reason, created_by)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                RETURNING {_COLUMNS}
                """,  # noqa: S608 - a literal column list
                (w["id"], w.get("server_id"), w.get("domain_id"), w["starts_at"], w.get("ends_at"),
                 w["recurrence"], w.get("weekday"), w.get("local_time"), w["duration_minutes"],
                 w["timezone"], w["reason"], w.get("created_by")),
            )
            self._after_write()
        return _from_row(rows[0])

    def replace(self, w: dict) -> dict:
        with self._lock:
            rows = db.query(
                f"""
                UPDATE maintenance_windows
                   SET starts_at = %s, ends_at = %s, weekday = %s, local_time = %s,
                       duration_minutes = %s, reason = %s
                 WHERE id = %s
                RETURNING {_COLUMNS}
                """,  # noqa: S608 - a literal column list
                (w["starts_at"], w.get("ends_at"), w.get("weekday"), w.get("local_time"),
                 w["duration_minutes"], w["reason"], w["id"]),
            )
            self._after_write()
        if not rows:
            raise KeyError(w["id"])
        return _from_row(rows[0])

    def set_silence(self, window_id: str, silence_id: Optional[str]) -> None:
        with self._lock:
            db.execute("UPDATE maintenance_windows SET silence_id = %s WHERE id = %s", (silence_id, window_id))
            self._after_write()

    def delete(self, window_id: str) -> bool:
        with self._lock:
            rows = db.query("DELETE FROM maintenance_windows WHERE id = %s RETURNING id", (window_id,))
            if rows:
                self._after_write()
        return bool(rows)

    def restore_from_mirror(self) -> int:
        """Load the mirror back into an EMPTY table - the domains' rule, for the
        same reason: a cluster that came back without its data."""
        if self.list():
            return 0
        restored = 0
        for w in self.mirrored():
            try:
                db.execute(
                    f"INSERT INTO maintenance_windows ({_COLUMNS}) "  # noqa: S608 - a literal column list
                    "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) ON CONFLICT (id) DO NOTHING",
                    tuple(w[name] for name in _NAMES),
                )
                restored += 1
            except Exception as err:
                log.error("could not restore maintenance window %r: %s", w.get("id"), err)
        if restored:
            self._after_write()
            log.warning("restored %d maintenance window(s) from the mirror", restored)
            db.audit("maintenance.restored_from_mirror", actor="restore", subject=None, count=restored)
        return restored


maintenance_store = MaintenanceStore()


# ---------------------------------------------------------------------------
# What the inventory says
# ---------------------------------------------------------------------------


def _servers_of(w: dict, servers) -> list[str]:
    if w.get("server_id"):
        return [w["server_id"]]
    return sorted(s.id for s in servers if getattr(s, "domain", None) == w.get("domain_id") and s.scraped)


def marks(servers, now: Optional[datetime] = None) -> dict[str, dict]:
    """server id -> {until, reason} for every server in an open window.

    Never raises: a maintenance lookup that fails must not take the
    inventory - the list everything else is drawn from - down with it.
    """
    now = now or _now()
    out: dict[str, dict] = {}
    try:
        windows = maintenance_store.list()
    except Exception:
        log.debug("no maintenance marks", exc_info=True)
        return out
    for w in windows:
        occ = occurrence(w, now)
        if not occ:
            continue
        for server_id in _servers_of(w, servers):
            held = out.get(server_id)
            if held is None or held["_until"] < occ[1]:
                out[server_id] = {"_until": occ[1], "until": _iso(occ[1]), "reason": w["reason"], "window_id": w["id"]}
    for mark in out.values():
        mark.pop("_until")
    return out


def marked(rows: list, found: dict[str, dict], *, reasons: bool = True) -> list:
    """The inventory's rows, with `in_maintenance` on the ones in a window.

    `reasons` False for a signed-out caller: the reason is free text somebody
    typed, and it can name what is being done to which address.
    """
    if not found:
        return rows
    for row in rows:
        mark = found.get(row.get("id")) if isinstance(row, dict) else None
        if mark:
            row["in_maintenance"] = {"until": mark["until"], "reason": mark["reason"] if reasons else None}
    return rows


# ---------------------------------------------------------------------------
# The reconciler
# ---------------------------------------------------------------------------

_wake = threading.Event()


def wake() -> None:
    """Ask for a reconcile pass now rather than at the next tick."""
    _wake.set()


def matchers_for(w: dict, servers) -> Optional[list[dict]]:
    """The Alertmanager matchers for a window, or None when it covers nobody."""
    if w.get("server_id"):
        return [{"name": "server_id", "value": w["server_id"], "isRegex": False}]
    ids = _servers_of(w, servers)
    if not ids:
        return None
    return [{"name": "server_id", "value": "|".join(re.escape(i) for i in ids), "isRegex": True}]


def _matcher_key(matchers) -> list[tuple]:
    return sorted((m.get("name"), m.get("value"), bool(m.get("isRegex"))) for m in matchers or [])


def comment_for(w: dict) -> str:
    return f"Maintenance: {w['reason']} (UniDash window {w['id']})"


def window_of(silence: dict) -> Optional[str]:
    """The window id a silence was made for, from its comment, or None."""
    found = MARKER.search(str(silence.get("comment") or ""))
    return found.group(1) if found else None


def _same(silence: dict, end: datetime, matchers: list[dict]) -> bool:
    from . import alertmanager

    ends = alertmanager.parse_time(silence.get("endsAt"))
    return (
        ends is not None
        and abs((ends - end).total_seconds()) < 2
        and _matcher_key(silence.get("matchers")) == _matcher_key(matchers)
    )


def _expire(silence: dict, why: str) -> None:
    from . import alertmanager

    try:
        alertmanager.expire_silence(silence["id"])
    except alertmanager.NotFound:
        return
    db.audit("maintenance.silence_expired", actor="maintenance", subject=window_of(silence),
             silence_id=silence["id"], reason=why)


def reconcile_once(now: Optional[datetime] = None, servers=None) -> dict[str, int]:
    """One pass: make Alertmanager's silences agree with the windows.

    Skipped entirely when the database or Alertmanager cannot be asked. The
    silences already there stay, and end on their own at the end they were
    given; a pass that could not see one side must not act on the other.
    """
    from . import alertmanager

    done = {"created": 0, "expired": 0}
    if not db.configured or not db.available():
        return done
    now = now or _now()
    try:
        held = [s for s in alertmanager.silences() if alertmanager.is_live(s) and window_of(s)]
    except alertmanager.Unavailable as err:
        log.info("maintenance reconcile skipped: %s", err)
        return done
    if servers is None:
        from .api.deps import store

        servers = store.list()
    windows = maintenance_store.list()
    by_window: dict[str, list[dict]] = {}
    for silence in held:
        by_window.setdefault(window_of(silence), []).append(silence)

    known = {w["id"] for w in windows}
    for window_id, silences in by_window.items():
        if window_id not in known:
            for silence in silences:
                _expire(silence, "window deleted")
                done["expired"] += 1

    for w in windows:
        occ = occurrence(w, now)
        matchers = matchers_for(w, servers) if occ else None
        keep = None
        for silence in by_window.get(w["id"], []):
            if keep is None and occ and matchers and _same(silence, occ[1], matchers):
                keep = silence
                continue
            _expire(silence, "window changed" if occ else "window closed")
            done["expired"] += 1
        if occ and matchers and keep is None:
            silence_id = alertmanager.create_silence(
                matchers, ends_at=occ[1], created_by=w.get("created_by") or "UniDash", comment=comment_for(w)
            )
            maintenance_store.set_silence(w["id"], silence_id)
            db.audit("maintenance.silence_created", actor="maintenance", subject=w["id"],
                     silence_id=silence_id, until=_iso(occ[1]), matchers=matchers)
            done["created"] += 1
        elif keep is not None and w.get("silence_id") != keep["id"]:
            maintenance_store.set_silence(w["id"], keep["id"])
        elif keep is None and w.get("silence_id"):
            maintenance_store.set_silence(w["id"], None)

    # Windows long over are dropped, so the table stays the size of what is
    # planned rather than of everything ever planned.
    cutoff = now - timedelta(days=KEEP_OVER_DAYS)
    for w in windows:
        end = w.get("ends_at")
        if end is not None and end < cutoff and state_of(w, now) == "over":
            if maintenance_store.delete(w["id"]):
                db.audit("maintenance.pruned", actor="maintenance", subject=w["id"], reason=w["reason"])
    return done


def forever(stop: threading.Event) -> None:
    """The reconciler, every MAINTENANCE_SECONDS or when woken (main.py)."""
    while not stop.is_set():
        try:
            reconcile_once()
        except Exception:
            log.warning("the maintenance reconcile failed; it will try again", exc_info=True)
        waited = 0.0
        while waited < MAINTENANCE_SECONDS:
            if stop.wait(0.5):
                return
            waited += 0.5
            if _wake.is_set():
                _wake.clear()
                break


# ---------------------------------------------------------------------------
# The routes
# ---------------------------------------------------------------------------


def _clean_reason(v: Optional[str]) -> Optional[str]:
    return None if v is None else clean_text(v, field="reason")


def _aware(v: Optional[datetime], field: str) -> Optional[datetime]:
    if v is None:
        return None
    if v.tzinfo is None:
        raise ValueError(f"{field} needs a UTC offset (for example 2026-09-27T02:00:00Z)")
    return _utc(v).replace(second=0, microsecond=0)


class MaintenanceCreate(BaseModel):
    """A new window: a server or a domain, when, how long, why."""

    server_id: Optional[str] = Field(default=None, max_length=64)
    domain_id: Optional[str] = Field(default=None, max_length=64)
    #: The first (or only) occurrence. Omitted: now.
    starts_at: Optional[datetime] = None
    duration_minutes: int = Field(ge=MIN_MINUTES, le=MAX_MINUTES)
    recurrence: Literal["none", "weekly"] = "none"
    #: Weekly only: no occurrence starts at or after this. Omitted: no end.
    until: Optional[datetime] = None
    #: The zone a weekly window's local time is read in. Omitted: the API's TZ.
    timezone: Optional[str] = Field(default=None, max_length=64)
    reason: str = Field(min_length=1, max_length=200)

    @field_validator("reason")
    @classmethod
    def _reason(cls, v):
        return _clean_reason(v)

    @field_validator("starts_at")
    @classmethod
    def _starts(cls, v):
        return _aware(v, "starts_at")

    @field_validator("until")
    @classmethod
    def _until(cls, v):
        return _aware(v, "until")

    @field_validator("timezone")
    @classmethod
    def _tz(cls, v):
        if v is None or not v.strip():
            return None
        try:
            ZoneInfo(v.strip())
        except (KeyError, ValueError, OSError):
            raise ValueError(f"{v!r} is not a time zone name (use one like Asia/Kolkata or UTC)") from None
        return v.strip()

    @model_validator(mode="after")
    def _one_scope(self):
        if bool(self.server_id) == bool(self.domain_id):
            raise ValueError("a window is for one server_id or one domain_id")
        if self.recurrence == "weekly" and self.duration_minutes > MAX_WEEKLY_MINUTES:
            raise ValueError("a weekly window must be shorter than a week")
        if self.recurrence != "weekly" and self.until is not None:
            raise ValueError("until is for a weekly window; a one-off window ends after its duration")
        return self


class MaintenanceUpdate(BaseModel):
    """PATCH: the reason, the timing, or the end - "end it now" is ends_at=now."""

    reason: Optional[str] = Field(default=None, min_length=1, max_length=200)
    starts_at: Optional[datetime] = None
    duration_minutes: Optional[int] = Field(default=None, ge=MIN_MINUTES, le=MAX_MINUTES)
    #: A one-off window's end; a weekly window's series end (null: none).
    ends_at: Optional[datetime] = None

    @field_validator("reason")
    @classmethod
    def _reason(cls, v):
        return _clean_reason(v)

    @field_validator("starts_at")
    @classmethod
    def _starts(cls, v):
        return _aware(v, "starts_at")

    @field_validator("ends_at")
    @classmethod
    def _ends(cls, v):
        return _aware(v, "ends_at")


def _stores():
    from .api.deps import domain_store, store

    return store, domain_store


def _is_admin(principal: Optional[Principal]) -> bool:
    return principal is None or principal.is_admin


def _guard(principal: Optional[Principal], w: dict, doing: str) -> None:
    """May this caller make or change a window with this scope?

    A server's window: whoever may change the server (servers._guard_domain,
    404 for one they cannot see). A domain's: the global admin or the Server
    admin only - a domain's window silences every machine in it, including
    ones filed there after the window was made, so it is for whoever holds
    every machine that could ever be filed there. Domains are the servers
    side's, which the Server admin holds whole; a domain moderator holding the
    domain does not hold what will be filed in it, and a network account
    holds no domain at all.
    """
    from .api.servers import _guard_domain

    store, domain_store = _stores()
    if w.get("server_id"):
        server = store.get(w["server_id"])
        if server is None:
            raise HTTPException(status_code=404, detail="server not found")
        _guard_domain(principal, server, doing)
        return
    if not _is_admin(principal) and not principal.admin_of(SIDE_SERVERS):
        if not visible_to(principal, w.get("domain_id")):
            raise HTTPException(status_code=404, detail="no such domain")
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only a super admin or a Server admin can schedule maintenance for a whole domain",
        )
    if domain_store.get(w["domain_id"]) is None:
        raise HTTPException(status_code=404, detail="no such domain")


def _visible(principal: Optional[Principal], w: dict) -> bool:
    """May this caller see this window? The server's reach, or the domain's.

    A window for a server that has since gone is shown to whoever sees every
    server, as it always was - but not to a network account, which holds no
    domain and so has no claim on a row nobody can say the side of any more.
    """
    if _is_admin(principal):
        return True
    if w.get("server_id"):
        store, _ = _stores()
        server = store.get(w["server_id"])
        if server is None:
            return principal.sees_every_domain
        return sees_server(principal, server)
    return visible_to(principal, w.get("domain_id"))


def _answer(w: dict, now: datetime) -> dict:
    occ, nxt = occurrence(w, now), next_occurrence(w, now)
    out = _to_json(w)
    out["state"] = "active" if occ else ("upcoming" if nxt else "over")
    out["current"] = {"starts_at": _iso(occ[0]), "ends_at": _iso(occ[1])} if occ else None
    out["next"] = {"starts_at": _iso(nxt[0]), "ends_at": _iso(nxt[1])} if nxt else None
    return out


def _require_database() -> None:
    from .api.servers import require_database

    require_database()


def _weekly_fields(starts_at: datetime, zone_name: str) -> tuple[int, str]:
    local = starts_at.astimezone(_zone(zone_name))
    return local.weekday(), f"{local.hour:02d}:{local.minute:02d}"


@router.get("/api/maintenance")
def list_windows(
    server_id: Optional[str] = Query(default=None, max_length=64),
    domain_id: Optional[str] = Query(default=None, max_length=64),
    include_over: bool = False,
    _: Optional[str] = Depends(require_signed_in),
    principal: Optional[Principal] = Depends(current_principal),
):
    """The windows this caller may see: open and upcoming, newest plans last.

    `server_id` also lists the windows of the server's domain, since those
    cover it too.
    """
    now = _now()
    store, _ds = _stores()
    wanted_domain = domain_id
    if server_id:
        server = store.get(server_id)
        wanted_domain = server.domain if server is not None else None
    out = []
    for w in maintenance_store.list():
        if server_id and not (w.get("server_id") == server_id or (wanted_domain and w.get("domain_id") == wanted_domain)):
            continue
        if domain_id and not server_id and w.get("domain_id") != domain_id:
            continue
        if not _visible(principal, w):
            continue
        answer = _answer(w, now)
        if answer["state"] == "over" and not include_over:
            continue
        out.append(answer)
    return out


@router.post("/api/maintenance", status_code=status.HTTP_201_CREATED)
def create_window(
    payload: MaintenanceCreate,
    principal: Optional[Principal] = Depends(require_inventory_write),
    _db: None = Depends(_require_database),
):
    now = _now()
    starts_at = payload.starts_at or now.replace(second=0, microsecond=0)
    zone_name = payload.timezone or ops_zone().key
    w: dict[str, Any] = {
        "id": uuid.uuid4().hex[:12],
        "server_id": payload.server_id,
        "domain_id": payload.domain_id,
        "starts_at": starts_at,
        "recurrence": payload.recurrence,
        "duration_minutes": payload.duration_minutes,
        "timezone": zone_name,
        "reason": payload.reason,
        "created_by": username_of(principal),
    }
    if payload.recurrence == "weekly":
        w["weekday"], w["local_time"] = _weekly_fields(starts_at, zone_name)
        w["ends_at"] = payload.until
        if payload.until is not None and payload.until <= starts_at:
            raise HTTPException(status_code=400, detail="until must be after the first occurrence")
    else:
        w["ends_at"] = starts_at + timedelta(minutes=payload.duration_minutes)
        if w["ends_at"] <= now:
            raise HTTPException(status_code=400, detail="that window is already over")
    _guard(principal, w, "schedule maintenance for")
    created = maintenance_store.add(w)
    db.audit("maintenance.created", actor=username_of(principal), subject=created["id"],
             server_id=created["server_id"], domain_id=created["domain_id"],
             starts_at=_iso(created["starts_at"]), ends_at=_iso(created["ends_at"]),
             recurrence=created["recurrence"], reason=created["reason"])
    wake()
    return _answer(created, now)


def _existing(window_id: str, principal: Optional[Principal], doing: str) -> dict:
    w = maintenance_store.get(window_id)
    if w is None or not _visible(principal, w):
        raise HTTPException(status_code=404, detail="maintenance window not found")
    _guard(principal, w, doing)
    return w


@router.patch("/api/maintenance/{window_id}")
def update_window(
    window_id: str,
    payload: MaintenanceUpdate,
    principal: Optional[Principal] = Depends(require_inventory_write),
    _db: None = Depends(_require_database),
):
    now = _now()
    w = dict(_existing(window_id, principal, "change maintenance for"))
    changes = payload.model_dump(exclude_unset=True)
    if "reason" in changes and changes["reason"] is None:
        raise HTTPException(status_code=400, detail="reason must not be blank")
    if changes.get("starts_at") is None:
        changes.pop("starts_at", None)
    if changes.get("duration_minutes") is None:
        changes.pop("duration_minutes", None)
    w.update(changes)
    if w["recurrence"] == "weekly":
        if w["duration_minutes"] > MAX_WEEKLY_MINUTES:
            raise HTTPException(status_code=400, detail="a weekly window must be shorter than a week")
        if "starts_at" in changes:
            w["weekday"], w["local_time"] = _weekly_fields(w["starts_at"], w["timezone"])
        if w.get("ends_at") is not None and w["ends_at"] < w["starts_at"]:
            raise HTTPException(status_code=400, detail="the series cannot end before it starts")
    else:
        if "ends_at" not in changes and ("starts_at" in changes or "duration_minutes" in changes):
            w["ends_at"] = w["starts_at"] + timedelta(minutes=w["duration_minutes"])
        if w.get("ends_at") is None:
            raise HTTPException(status_code=400, detail="a one-off window needs an end")
        if "ends_at" in changes:
            # Ending early is the common edit: "done, lift it". A window may
            # end now, but not before it started.
            w["ends_at"] = max(w["ends_at"], w["starts_at"])
            w["duration_minutes"] = max(1, int((w["ends_at"] - w["starts_at"]).total_seconds() // 60))
    try:
        updated = maintenance_store.replace(w)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="maintenance window not found") from exc
    db.audit("maintenance.changed", actor=username_of(principal), subject=window_id,
             fields=sorted(changes), starts_at=_iso(updated["starts_at"]), ends_at=_iso(updated["ends_at"]))
    wake()
    return _answer(updated, now)


@router.delete("/api/maintenance/{window_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_window(
    window_id: str,
    principal: Optional[Principal] = Depends(require_inventory_write),
    _db: None = Depends(_require_database),
):
    w = _existing(window_id, principal, "cancel maintenance for")
    if not maintenance_store.delete(window_id):
        raise HTTPException(status_code=404, detail="maintenance window not found")
    db.audit("maintenance.deleted", actor=username_of(principal), subject=window_id,
             server_id=w.get("server_id"), domain_id=w.get("domain_id"), reason=w["reason"])
    # The silence goes on the reconciler's next pass, which this brings
    # forward to now: it finds a silence whose window is gone and expires it.
    wake()
