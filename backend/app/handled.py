"""What people did about alerts: acknowledged, silenced, and took either back.

An acknowledgement lives only as long as its alert (acks.py drops the row
when the alert stops firing) and a silence lives in Alertmanager until it
ends, so neither says afterwards who handled what last Tuesday. This keeps
that record: one row in `alert_events` per action, written by the routes in
incidents.py beside their audit row, for 30 days - the owner's month, the
same as the audit log's. It is what the dashboard's history of handled
alerts reads, and what tells the other people watching a server that
somebody is on it: live while they have the dashboard open, and as "while
you were away" on their next visit (`alert_events_seen` holds, per account,
the last event it has been shown).

Who sees an event is who sees its server (prom.allowed_ids, the rule every
per-server route uses): a viewer or domain moderator the servers in its domains,
a network account the network devices, the admin everything. An event with
no server - a silence over an alertname everywhere, which only an admin can
make - is the admin's alone. Nobody is shown their own actions as news.

Writing an event never fails the action it records: the silence is already
in Alertmanager, the acknowledgement already stored, and the audit log has
it too. A failure is logged, like db.audit's.
"""

from __future__ import annotations

import json
import logging
import threading
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field

from .auth import Principal, require_principal, username_of
from .db import db

log = logging.getLogger("unidash.handled")

router = APIRouter()

#: How long an event is kept. The owner's rule: nothing older than a month.
RETENTION_DAYS = 30

KINDS = ("acknowledged", "unacknowledged", "silenced", "unsilenced")

#: The most rows one answer carries. A month of a busy fleet is hundreds, not
#: thousands, and the dashboard shows the newest first.
LIMIT_MAX = 500

_COLUMNS = "id, at, kind, actor, alertname, server_id, fingerprint, silence_id, note, ends_at, matchers"


def record(kind: str, *, actor: Optional[str], alertname: Optional[str] = None,
           server_id: Optional[str] = None, fingerprint: Optional[str] = None,
           silence_id: Optional[str] = None, note: Optional[str] = None,
           ends_at: Optional[datetime] = None, matchers: Optional[list] = None) -> None:
    """One action, as it happened. Never raises: see the module docstring."""
    if kind not in KINDS:
        raise ValueError(f"not an alert event: {kind}")
    try:
        db.execute(
            "INSERT INTO alert_events (kind, actor, alertname, server_id, fingerprint, silence_id, note, "
            "ends_at, matchers) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)",
            (kind, actor, alertname, server_id, fingerprint, silence_id, note, ends_at,
             json.dumps(matchers) if matchers is not None else None),
        )
    except Exception as err:
        log.warning("the %s event for %s was not recorded: %s", kind, alertname or silence_id, err)


def _iso(value) -> Optional[str]:
    return value.astimezone(timezone.utc).isoformat() if isinstance(value, datetime) else value


def _view(row) -> dict:
    (event_id, at, kind, actor, alertname, server_id, fingerprint, silence_id, note, ends_at, _m) = row
    return {
        "id": event_id, "at": _iso(at), "kind": kind, "by": actor, "alertname": alertname,
        "server_id": server_id, "fingerprint": fingerprint, "silence_id": silence_id,
        "note": note, "ends_at": _iso(ends_at),
    }


def _scope(principal: Optional[Principal]):
    """The WHERE clause, and its parameters, for the events this caller may see.

    In SQL rather than on the rows after: the queries take a limited number
    of rows, and taking the newest 500 of the whole fleet first and only then
    keeping this caller's left a domain moderator with few of its own events, or
    none, whenever the rest of the fleet had been busy. No server id matches
    `= ANY` of a list, so an event with no server is the admin's alone.

    `principal` None is the anonymous-writes mode only (auth.require_principal
    refuses every other way of having none), which sees everything, as it
    does on every route.

    The clause is a psycopg sql.SQL, so the queries can only be composed
    from SQL written here; the ids travel as a parameter.
    """
    from psycopg import sql

    from .prom import allowed_ids

    ids = allowed_ids(principal)
    if ids is None:
        return sql.SQL("TRUE"), ()
    return sql.SQL("server_id = ANY(%s)"), (sorted(ids),)


def prune(days: int = RETENTION_DAYS) -> int:
    """Delete events older than `days`. Returns how many went."""
    rows = db.query("DELETE FROM alert_events WHERE at < now() - make_interval(days => %s) RETURNING id", (days,))
    return len(rows)


def prune_forever(stop: threading.Event) -> None:
    """Daily, from startup (main.py), like the audit log's prune."""
    while not stop.is_set():
        try:
            if db.available():
                gone = prune()
                if gone:
                    log.info("alert events: %d older than %d days deleted", gone, RETENTION_DAYS)
        except Exception:
            log.warning("the alert-event prune failed; it will try again tomorrow", exc_info=True)
        stop.wait(86400)


def _seen_id(username: str) -> Optional[int]:
    rows = db.query("SELECT last_id FROM alert_events_seen WHERE username = %s", (username,))
    return rows[0][0] if rows else None


def _mark_seen(username: str, event_id: int) -> None:
    # GREATEST: a slow tab marking an older id must not undo a newer one.
    db.execute(
        "INSERT INTO alert_events_seen (username, last_id, at) VALUES (%s, %s, now()) "
        "ON CONFLICT (username) DO UPDATE SET last_id = GREATEST(alert_events_seen.last_id, EXCLUDED.last_id), "
        "at = now()",
        (username, event_id),
    )


def _latest_id() -> int:
    return db.query("SELECT COALESCE(max(id), 0) FROM alert_events")[0][0]


@router.get("/api/alerts/events")
def list_events(
    days: int = Query(default=7, ge=1, le=RETENTION_DAYS),
    after: Optional[int] = Query(default=None, ge=0),
    limit: int = Query(default=200, ge=1, le=LIMIT_MAX),
    principal: Optional[Principal] = Depends(require_principal),
):
    """The handled-alerts history, newest first: the last `days` days, or,
    with `after`, only the events since that id - what an open dashboard
    polls for, to tell its reader what somebody else just did.

    `latest_id` is where the next `after` poll should start. With `after`
    the events are taken OLDEST first, `limit` of them, so a burst bigger
    than one answer is not cut from the middle: when the answer is full,
    `latest_id` is the last event in it and the next poll picks up the rest;
    otherwise it is the newest event of all, seen or not.
    """
    from psycopg import sql

    where, params = _scope(principal)
    latest = _latest_id()
    if after is not None:
        rows = db.query(
            sql.SQL("SELECT {} FROM alert_events WHERE id > %s AND {} ORDER BY id LIMIT %s").format(
                sql.SQL(_COLUMNS), where
            ),
            (after, *params, limit),
        )
        if len(rows) == limit:
            latest = rows[-1][0]
        rows.reverse()
    else:
        rows = db.query(
            sql.SQL(
                "SELECT {} FROM alert_events WHERE at >= now() - make_interval(days => %s) "
                "AND {} ORDER BY id DESC LIMIT %s"
            ).format(sql.SQL(_COLUMNS), where),
            (days, *params, limit),
        )
    return {"events": [_view(row) for row in rows], "latest_id": latest, "me": username_of(principal)}


@router.get("/api/alerts/events/unseen")
def unseen_events(principal: Optional[Principal] = Depends(require_principal)):
    """What this account has not been shown yet: "while you were away".

    Other people's actions only. An account's first look starts it from now,
    rather than handing it the last month as news.
    """
    me = username_of(principal)
    latest = _latest_id()
    if me is None:
        return {"events": [], "latest_id": latest}
    seen = _seen_id(me)
    if seen is None:
        _mark_seen(me, latest)
        return {"events": [], "latest_id": latest}
    from psycopg import sql

    where, params = _scope(principal)
    # The newest LIMIT_MAX of this caller's own, scoped in SQL (_scope): a
    # card, not an archive - what is older than that is in the history.
    rows = db.query(
        sql.SQL(
            "SELECT {} FROM alert_events WHERE id > %s AND actor IS DISTINCT FROM %s "
            "AND {} ORDER BY id DESC LIMIT %s"
        ).format(sql.SQL(_COLUMNS), where),
        (seen, me, *params, LIMIT_MAX),
    )
    return {"events": [_view(row) for row in rows], "latest_id": latest}


class Seen(BaseModel):
    id: int = Field(ge=0)


@router.post("/api/alerts/events/seen", status_code=204)
def mark_seen(payload: Seen, principal: Optional[Principal] = Depends(require_principal)):
    """Everything up to this id has been shown to this account."""
    me = username_of(principal)
    if me is not None:
        _mark_seen(me, min(payload.id, _latest_id()))
