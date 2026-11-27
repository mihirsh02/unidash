"""Acknowledgements: "I have this", said about one firing alert.

Lighter than a silence, on purpose. A silence stops delivery, and is the right
tool when everyone already knows; an acknowledgement stops nothing. The alert
keeps firing, keeps being delivered on Alertmanager's repeat interval, and
still counts on the dashboard - but its row, the Cliq card for it and the
rest of the team can see that somebody is on it, and who, and since when. Two
people starting on the same outage from two ends is the thing it prevents.

One row per alert, keyed on Alertmanager's fingerprint (the hash of the
alert's labels, stable for as long as it fires). A second acknowledgement of
the same alert replaces the first: the question is who has it now.

An acknowledgement lasts as long as its alert. The next time the same rule
fires on the same machine it is a new incident, and an "acknowledged by mihir,
last Tuesday" carried over onto it would be a lie. So a timer (main.py,
`prune_forever`) drops every row whose alert is no longer firing, every
ACK_SWEEP_SECONDS; the dashboard also ignores a row for an alert it is not
showing, so the lag costs nothing on screen.

Stored in PostgreSQL with a JSON mirror, like the domains, so the "by whom"
still reads while the database is down; making or removing one needs the
database, and says so.
"""

from __future__ import annotations

import logging
import threading
from datetime import datetime, timezone
from typing import Optional

from . import DATA_DIR, env_float
from .db import Cached, Mirror, db

log = logging.getLogger("unidash.acks")

ACKS_MIRROR = Mirror(DATA_DIR / "alert_acks.mirror.json")

#: How often acknowledgements of alerts that have stopped firing are dropped.
#: Five minutes: nothing on screen waits for it (see the module docstring),
#: and each pass is one read of Alertmanager's alert list.
ACK_SWEEP_SECONDS = env_float("UNIDASH_ACK_SWEEP_SECONDS", 300.0)

#: The longest note an acknowledgement may carry. A line, not a report.
NOTE_MAX = 300


def _row(r) -> dict:
    """An ack from `SELECT fingerprint, alertname, server_id, actor, note, at`."""
    at = r[5]
    return {
        "fingerprint": r[0],
        "alertname": r[1],
        "server_id": r[2],
        "by": r[3],
        "note": r[4],
        "at": at.astimezone(timezone.utc).isoformat() if isinstance(at, datetime) else at,
    }


class AckStore:
    """The alert_acks table, cached briefly and mirrored for degraded reads."""

    def __init__(self):
        self._lock = threading.RLock()
        self._cache = Cached()

    def _load(self) -> list[dict]:
        try:
            rows = db.query("SELECT fingerprint, alertname, server_id, actor, note, at FROM alert_acks")
            return [_row(r) for r in rows]
        except Exception as err:
            log.warning("reading acknowledgements from the mirror: %s", err)
            raw = ACKS_MIRROR.read({})
            rows = raw.get("acks") if isinstance(raw, dict) else None
            return [r for r in rows if isinstance(r, dict) and r.get("fingerprint")] if isinstance(rows, list) else []

    def list(self) -> list[dict]:
        return list(self._cache.get(self._load))

    def by_fingerprint(self) -> dict[str, dict]:
        return {a["fingerprint"]: a for a in self.list()}

    def get(self, fingerprint: str) -> Optional[dict]:
        return self.by_fingerprint().get(fingerprint)

    def _after_write(self) -> None:
        self._cache.clear()
        ACKS_MIRROR.write(
            {
                "_comment": "Read-only mirror of the alert_acks table. Edited here, it is ignored.",
                "acks": self.list(),
            }
        )

    def put(self, *, fingerprint: str, alertname: str, server_id: Optional[str],
            actor: Optional[str], note: Optional[str]) -> dict:
        """Record (or replace) the acknowledgement of one alert."""
        with self._lock:
            rows = db.query(
                """
                INSERT INTO alert_acks (fingerprint, alertname, server_id, actor, note, at)
                VALUES (%s, %s, %s, %s, %s, now())
                ON CONFLICT (fingerprint) DO UPDATE
                   SET alertname = EXCLUDED.alertname, server_id = EXCLUDED.server_id,
                       actor = EXCLUDED.actor, note = EXCLUDED.note, at = EXCLUDED.at
                RETURNING fingerprint, alertname, server_id, actor, note, at
                """,
                (fingerprint, alertname, server_id, actor, note),
            )
            self._after_write()
        return _row(rows[0])

    def delete(self, fingerprint: str) -> bool:
        with self._lock:
            rows = db.query("DELETE FROM alert_acks WHERE fingerprint = %s RETURNING fingerprint", (fingerprint,))
            if rows:
                self._after_write()
        return bool(rows)

    def prune(self, firing: set[str]) -> list[dict]:
        """Drop every acknowledgement whose alert is not in `firing`. Returns them."""
        gone = [a for a in self.list() if a["fingerprint"] not in firing]
        if not gone:
            return []
        with self._lock:
            db.execute(
                "DELETE FROM alert_acks WHERE fingerprint = ANY(%s)",
                ([a["fingerprint"] for a in gone],),
            )
            self._after_write()
        return gone


ack_store = AckStore()


def prune_once() -> int:
    """One pass of the sweep. Returns how many acknowledgements went.

    Skipped - nothing is dropped - when Alertmanager cannot be asked, or the
    database is down: "I could not see the alert list" is not "no alert is
    firing", and treating it as one would clear every acknowledgement in the
    middle of the outage people were acknowledging.
    """
    from . import alertmanager

    if not db.available():
        return 0
    if not ack_store.list():
        return 0
    try:
        live = {a.get("fingerprint") for a in alertmanager.firing() if a.get("fingerprint")}
    except alertmanager.Unavailable as err:
        log.info("acknowledgement sweep skipped: %s", err)
        return 0
    gone = ack_store.prune(live)
    for ack in gone:
        db.audit("alert.ack_expired", actor="acks", subject=ack["fingerprint"],
                 alertname=ack["alertname"], server_id=ack["server_id"], by=ack["by"])
    if gone:
        log.info("dropped %d acknowledgement(s) of alerts no longer firing", len(gone))
    return len(gone)


def prune_forever(stop: threading.Event) -> None:
    """The sweep, on its clock, for as long as the app runs (main.py)."""
    while True:
        try:
            prune_once()
        except Exception:
            log.warning("the acknowledgement sweep failed; it will try again", exc_info=True)
        if stop.wait(ACK_SWEEP_SECONDS):
            return
