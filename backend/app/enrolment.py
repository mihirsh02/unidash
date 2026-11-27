"""One-time enrolment codes: what lets a NEW machine in, one machine per code.

Announcements used to be admitted on one shared token (UNIDASH_ENROLL_TOKEN),
and that token was written into the old installer scripts - files that got
copied from machine to machine and left in download folders. Whoever held a
copy could add any machine they liked to the inventory as pending, for ever,
and the only way to take that away was to change the token on every agent at
once. Per-machine keys (agentkeys.py) limit what a machine can do once it is
enrolled; they do nothing about who may enrol.

A code does:

* **One machine.** An admin creates a code on the dashboard for the machine
  being installed. The first announcement that presents it and succeeds spends
  it, and the machine is issued its own agent key in the same reply; from then
  on the key is what the agent presents. A second use of the code is refused.
* **Short-lived.** An hour by default, a day at most. A code copied into an
  installer that is then forgotten is useless by the time anyone finds it.
* **Never stored.** The table holds a SHA-256 of each code, not the code, and
  the backup leaves its rows out (deploy/backup.py), so a backup cannot enrol
  anything. The code itself is shown
  once, in the reply to the admin who created it.
* **Revocable.** A code handed out by mistake can be withdrawn before use.

Codes do not decide WHICH row a machine becomes - the serial does, as before
(ServerStore.match) - and they cannot take over a machine whose agent has
bound its key: agent.py refuses that announcement unless the matching key is
presented as well, exactly as it does for the shared token.

In the enrolment_codes table since schema v9 (2026-09-27); the first use
imports the old enrolment_codes.json into the empty table and deletes it
(db.TableDocument). They used to be a file so that announcements kept working
while the database was down; the inventory is in the database now as well,
so an announcement during an outage has nowhere to land either way, and is
answered 503. The API runs as a single worker, so the one lock here is enough.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal, Optional

from pydantic import BaseModel, Field

from .db import TableDocument, db

State = Literal["active", "used", "expired", "revoked"]

#: Bounds on how long a code lives, in minutes. A day is the longest an
#: install plausibly waits between "make me a code" and running the installer;
#: anything longer is a shared token again by another name.
MIN_TTL_MINUTES = 1
MAX_TTL_MINUTES = 1440
DEFAULT_TTL_MINUTES = 60
MAX_NOTE_LENGTH = 120

#: How long a spent, revoked or expired code stays listed after it expired,
#: so the admin page can still say "used by X yesterday". After that it is
#: pruned: the table is a list of recent codes, not a history (the audit log
#: is the history).
KEEP_AFTER_EXPIRY = timedelta(days=7)


class CodeCreate(BaseModel):
    """What an admin asks for: how long the code should live, and a note."""

    ttl_minutes: int = Field(default=DEFAULT_TTL_MINUTES, ge=MIN_TTL_MINUTES, le=MAX_TTL_MINUTES)
    note: str = Field(default="", max_length=MAX_NOTE_LENGTH)


class CodeInfo(BaseModel):
    """One code as the admin page lists it. Never carries the code."""

    id: str
    note: str
    created_at: datetime
    expires_at: datetime
    used_at: Optional[datetime] = None
    used_by: Optional[str] = None
    state: State


class CodeIssued(BaseModel):
    """The reply to creating a code: the only time the code is ever shown."""

    id: str
    code: str
    note: str
    created_at: datetime
    expires_at: datetime


def _digest(code: str) -> str:
    return hashlib.sha256(code.encode("utf-8")).hexdigest()


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _parse(value) -> Optional[datetime]:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _state(entry: dict, now: datetime) -> State:
    """Used beats revoked beats expired: say the most useful true thing."""
    if entry.get("used_at"):
        return "used"
    if entry.get("revoked_at"):
        return "revoked"
    expires = _parse(entry.get("expires_at"))
    if expires is None or expires <= now:
        return "expired"
    return "active"


_COLUMNS = ("hash", "note", "created_at", "expires_at", "used_at", "used_by", "revoked_at")
_TIMES = ("created_at", "expires_at", "used_at", "revoked_at")


class EnrolmentCodes(TableDocument):
    IMPORTED = "enrolment_codes.imported"

    def _read(self) -> dict:
        rows = db.query(f"SELECT id, {', '.join(_COLUMNS)} FROM enrolment_codes")  # noqa: S608 - a literal column list
        data = {}
        for cid, *values in rows:
            entry = dict(zip(_COLUMNS, values, strict=True))
            for name in _TIMES:
                if isinstance(entry[name], datetime):
                    entry[name] = entry[name].astimezone(timezone.utc).isoformat()
            data[cid] = entry
        return data

    def _write(self, cur, data: dict) -> None:
        cur.execute("DELETE FROM enrolment_codes")
        for cid, entry in data.items():
            if not isinstance(entry, dict) or not entry.get("hash"):
                continue
            row = {name: entry.get(name) for name in _COLUMNS}
            for name in _TIMES:
                row[name] = _parse(row[name])
            if row["created_at"] is None or row["expires_at"] is None:
                continue
            row["note"] = str(row["note"] or "")
            cur.execute(
                f"INSERT INTO enrolment_codes (id, {', '.join(_COLUMNS)}) "  # noqa: S608 - a literal column list
                "VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                (cid, *(row[name] for name in _COLUMNS)),
            )

    def __init__(self, path: Path) -> None:
        super().__init__(path)
        #: Codes an announcement is using right now, between the check and the
        #: write that spends it. Two announcements racing on one code would
        #: otherwise both pass the check and both enrol; the second is refused
        #: instead. In memory, because a single worker is the only writer.
        self._in_flight: set[str] = set()

    # -- storage ------------------------------------------------------------
    def _prune(self, data: dict, now: datetime) -> bool:
        """Drop codes a week past their expiry. Caller holds the lock."""
        stale = [
            cid for cid, entry in data.items()
            if not isinstance(entry, dict)
            or (_parse(entry.get("expires_at")) or now) + KEEP_AFTER_EXPIRY <= now
        ]
        for cid in stale:
            del data[cid]
        return bool(stale)

    def _find(self, data: dict, code: str) -> Optional[str]:
        """The id of the entry holding this code's hash. Caller holds the lock.

        Every entry is compared, in constant time, rather than stopping at the
        first match: the list is a handful of codes, and how long the answer
        took should not say how far down it was.
        """
        wanted = _digest(code)
        found = None
        for cid, entry in data.items():
            if isinstance(entry, dict) and hmac.compare_digest(str(entry.get("hash", "")), wanted):
                found = cid
        return found

    @staticmethod
    def _info(cid: str, entry: dict, now: datetime) -> CodeInfo:
        return CodeInfo(
            id=cid,
            note=str(entry.get("note") or ""),
            created_at=_parse(entry.get("created_at")) or now,
            expires_at=_parse(entry.get("expires_at")) or now,
            used_at=_parse(entry.get("used_at")),
            used_by=entry.get("used_by") or None,
            state=_state(entry, now),
        )

    # -- the admin's side ---------------------------------------------------
    def create(self, ttl_minutes: int = DEFAULT_TTL_MINUTES, note: str = "") -> CodeIssued:
        """A new code. The reply is the only place the code itself ever appears."""
        now = _now()
        code = secrets.token_urlsafe(24)
        with self._lock:
            data = self._load()
            self._prune(data, now)
            cid = secrets.token_hex(8)
            while cid in data:
                cid = secrets.token_hex(8)
            entry = {
                "hash": _digest(code),
                "note": note,
                "created_at": now.isoformat(),
                "expires_at": (now + timedelta(minutes=ttl_minutes)).isoformat(),
                "used_at": None,
                "used_by": None,
                "revoked_at": None,
            }
            data[cid] = entry
            self._save(data)
        return CodeIssued(id=cid, code=code, note=note, created_at=now,
                          expires_at=_parse(entry["expires_at"]) or now)

    def list(self) -> list[CodeInfo]:
        """Every code still worth showing, newest first. Prunes on the way."""
        now = _now()
        with self._lock:
            data = self._load()
            if self._prune(data, now):
                self._save(data)
        infos = [self._info(cid, entry, now) for cid, entry in data.items()]
        return sorted(infos, key=lambda i: i.created_at, reverse=True)

    def revoke(self, cid: str) -> Optional[CodeInfo]:
        """Withdraw a code. None if there is no such code.

        A code already spent stays "used" - revoking it now would change
        nothing about the machine it let in, and would hide which one that
        was. Revoking twice is harmless.
        """
        now = _now()
        with self._lock:
            data = self._load()
            entry = data.get(cid)
            if not isinstance(entry, dict):
                return None
            if not entry.get("used_at") and not entry.get("revoked_at"):
                entry["revoked_at"] = now.isoformat()
                self._save(data)
            return self._info(cid, entry, now)

    # -- the announcement's side -------------------------------------------
    def state_of(self, code: str) -> Optional[State]:
        """What this code is now, or None if it is not one of ours (or was pruned)."""
        now = _now()
        with self._lock:
            data = self._load()
            cid = self._find(data, code)
            return _state(data[cid], now) if cid else None

    def claim(self, code: str) -> Optional[str]:
        """Hold an active code for one announcement. Its id, or None.

        None for a code that is unknown, spent, revoked, expired - or being
        used by another announcement at this moment. Every claim must end in
        `spend` or `release`.
        """
        now = _now()
        with self._lock:
            data = self._load()
            cid = self._find(data, code)
            if cid is None or cid in self._in_flight or _state(data[cid], now) != "active":
                return None
            self._in_flight.add(cid)
            return cid

    def spend(self, cid: str, server_id: str) -> None:
        """Mark a claimed code used, by the row the announcement landed on."""
        with self._lock:
            data = self._load()
            entry = data.get(cid)
            if isinstance(entry, dict) and not entry.get("used_at"):
                entry["used_at"] = _now().isoformat()
                entry["used_by"] = server_id
                self._save(data)
            self._in_flight.discard(cid)

    def release(self, cid: str) -> None:
        """Let go of a claim without spending it - the announcement failed."""
        with self._lock:
            self._in_flight.discard(cid)
