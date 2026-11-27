"""Handling an alert from the dashboard: silence it, or say you have it.

Two actions on one alert row, deliberately different in weight:

* **Silence** stops delivery. It is an Alertmanager silence, made through its
  v2 API with the caller's username as `createdBy`, so it is exactly what the
  Alertmanager UI would have made and shows there too. From 15 minutes to 30
  days, always with a reason.
* **Acknowledge** stops nothing (acks.py). The alert goes on firing and being
  delivered; the row, the Cliq card and the channel say who has it.

Who may do what
---------------
The rule is the inventory's: you may silence or acknowledge an alert if you
may change the server it is about. A global admin may silence anything,
including "this alert everywhere" (a matcher on alertname alone) and a regex.
Anyone else - a domain moderator - must name one server by an exact `server_id`
matcher, may not use a regex (`server_id=~".*"` is every server), and that
server must be one they may change; a server they cannot see answers 404, as
the inventory routes do. A viewer can do neither. Taking a silence off is
checked the same way, against the silence as Alertmanager holds it, not
against anything the request says about it.

A silence that backs a maintenance window (maintenance.py) cannot be taken
off here: the window would put it straight back. End the window instead.

What the alert list says
------------------------
GET /api/alerts (prom.py) passes its answer through `annotate`, which adds
`acknowledged: {by, at, note}` to each acknowledged alert and, to each
silenced one, `silence: {id, endsAt, createdBy, comment}` - so the row can say
"silenced until 18:00 by mihir" without a second request. A signed-out caller
(an install that leaves reads open) is told when, and not who or why.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Path, status
from pydantic import BaseModel, Field, field_validator, model_validator

from . import acks, alertmanager, handled, maintenance
from .acks import ack_store
from .auth import (
    Principal,
    current_principal,
    may_change_server,
    require_inventory_write,
    require_signed_in,
    sees_server,
    username_of,
)
from .db import db
from .text import clean_text

log = logging.getLogger("unidash.incidents")

router = APIRouter()

#: Silences from a quarter of an hour to thirty days. Shorter is a silence
#: that ends before anyone has looked; longer is a silence nobody remembers.
MIN_SILENCE_MINUTES = 15
MAX_SILENCE_MINUTES = 30 * 24 * 60
COMMENT_MAX = 300

_LABEL_NAME = r"^[A-Za-z_][A-Za-z0-9_]*$"
#: Alertmanager's silence ids are UUIDs; its fingerprints are 16 hex digits.
_SILENCE_ID = r"^[0-9A-Za-z-]{1,64}$"
_FINGERPRINT = r"^[0-9A-Za-z]{1,64}$"


def _require_database() -> None:
    from .api.servers import require_database

    require_database()


def _is_admin(principal: Optional[Principal]) -> bool:
    """The global admin - or nobody, in the explicit anonymous-writes mode,
    which require_inventory_write has already let through.

    Not a side admin, deliberately. A side admin silences and acknowledges
    by server id, through `_guard_server`, on every row of its side - which
    is everything the super admin can do there. What it may not do is what
    reaches past one server: an alertname-wide silence, a regex, a negative
    matcher, an alert that names no server. Any of those can select alerts
    on the other side, or the stack's own, and no matcher can be checked
    against a side before it matches."""
    return principal is None or principal.is_admin


def _guard_server(principal: Optional[Principal], server_id: Optional[str], doing: str, missing: str) -> None:
    """Refuse unless this caller may change the server `server_id` names.

    404 with `missing` for a server they cannot see (or that is not there),
    so an id outside their domains confirms nothing; 403 for one they can see
    and may not change.
    """
    if _is_admin(principal):
        return
    if not server_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Only a super admin can {doing} an alert that is not about one server",
        )
    from .api.deps import store

    server = store.get(server_id)
    if server is None or not sees_server(principal, server):
        raise HTTPException(status_code=404, detail=missing)
    if not may_change_server(principal, server):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"This account may not {doing} alerts for a server outside its domains",
        )


def _unavailable(err: Exception) -> HTTPException:
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(err))


# ---------------------------------------------------------------------------
# Silences
# ---------------------------------------------------------------------------


class Matcher(BaseModel):
    name: str = Field(min_length=1, max_length=100, pattern=_LABEL_NAME)
    value: str = Field(min_length=1, max_length=200)
    #: Alertmanager's own field name, so a matcher is sent as it arrived.
    isRegex: bool = False

    @field_validator("value")
    @classmethod
    def _value(cls, v: str) -> str:
        return clean_text(v, field="value")


class SilenceRequest(BaseModel):
    matchers: list[Matcher] = Field(min_length=1, max_length=8)
    duration_minutes: int = Field(ge=MIN_SILENCE_MINUTES, le=MAX_SILENCE_MINUTES)
    comment: str = Field(min_length=1, max_length=COMMENT_MAX)

    @field_validator("comment")
    @classmethod
    def _comment(cls, v: str) -> str:
        return clean_text(v, field="comment")


def _server_matcher(matchers: list[dict]) -> Optional[str]:
    """The server a set of matchers is confined to, or None if it is not
    confined to exactly one by an exact, positive `server_id` matcher."""
    exact = [
        m for m in matchers
        if m.get("name") == "server_id" and not m.get("isRegex") and m.get("isEqual", True)
    ]
    others = [m for m in matchers if m.get("name") == "server_id" and m not in exact]
    if len(exact) != 1 or others:
        return None
    return exact[0].get("value")


def _alertname_matcher(matchers: list[dict]) -> Optional[str]:
    """The alert a silence names by an exact alertname matcher, for the record."""
    for m in matchers:
        if m.get("name") == "alertname" and not m.get("isRegex") and m.get("isEqual", True):
            return m.get("value")
    return None


def _guard_matchers(principal: Optional[Principal], matchers: list[dict], doing: str) -> None:
    """The silence scope rule for a non-admin; see the module docstring."""
    if _is_admin(principal):
        return
    if any(m.get("isRegex") or not m.get("isEqual", True) for m in matchers):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only a super admin can use a regex or a negative matcher in a silence",
        )
    server_id = _server_matcher(matchers)
    if not server_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="A silence must name one server (server_id) unless a super admin makes it",
        )
    _guard_server(principal, server_id, doing, "server not found")


def _silence_view(s: dict, *, named: bool = True) -> dict:
    out = {
        "id": s.get("id"),
        "matchers": [
            {"name": m.get("name"), "value": m.get("value"), "isRegex": bool(m.get("isRegex")),
             "isEqual": m.get("isEqual", True)}
            for m in s.get("matchers") or []
        ],
        "startsAt": s.get("startsAt"),
        "endsAt": s.get("endsAt"),
        "state": (s.get("status") or {}).get("state"),
        "maintenance": maintenance.window_of(s),
    }
    if named:
        out["createdBy"] = s.get("createdBy")
        out["comment"] = s.get("comment")
    return out


@router.post("/api/alerts/silence", status_code=status.HTTP_201_CREATED)
def create_silence(
    payload: SilenceRequest,
    principal: Optional[Principal] = Depends(require_inventory_write),
    _db: None = Depends(_require_database),
):
    """Silence the alerts these matchers select, for this long, for this reason."""
    matchers = [m.model_dump() for m in payload.matchers]
    _guard_matchers(principal, matchers, "silence")
    ends_at = datetime.now(timezone.utc) + timedelta(minutes=payload.duration_minutes)
    actor = username_of(principal) or "UniDash"
    try:
        silence_id = alertmanager.create_silence(
            matchers, ends_at=ends_at, created_by=actor, comment=payload.comment
        )
    except alertmanager.Unavailable as err:
        raise _unavailable(err) from err
    _forget_silences()
    db.audit("alert.silenced", actor=username_of(principal), subject=silence_id,
             matchers=matchers, ends_at=alertmanager.stamp(ends_at), comment=payload.comment)
    handled.record("silenced", actor=username_of(principal), alertname=_alertname_matcher(matchers),
                   server_id=_server_matcher(matchers), silence_id=silence_id, note=payload.comment,
                   ends_at=ends_at, matchers=matchers)
    return {"id": silence_id, "endsAt": alertmanager.stamp(ends_at)}


@router.delete("/api/alerts/silence/{silence_id}", status_code=status.HTTP_204_NO_CONTENT)
def expire_silence(
    silence_id: str = Path(pattern=_SILENCE_ID),
    principal: Optional[Principal] = Depends(require_inventory_write),
    _db: None = Depends(_require_database),
):
    """Take a silence off, early. Checked against the silence as held."""
    try:
        held = alertmanager.get_silence(silence_id)
    except alertmanager.NotFound as err:
        raise HTTPException(status_code=404, detail="no such silence") from err
    except alertmanager.Unavailable as err:
        raise _unavailable(err) from err
    _guard_matchers(principal, held.get("matchers") or [], "unsilence")
    if maintenance.window_of(held):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This silence belongs to a maintenance window; end the window instead",
        )
    if not alertmanager.is_live(held):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="That silence has already ended")
    try:
        alertmanager.expire_silence(silence_id)
    except alertmanager.NotFound as err:
        raise HTTPException(status_code=404, detail="no such silence") from err
    except alertmanager.Unavailable as err:
        raise _unavailable(err) from err
    _forget_silences()
    db.audit("alert.unsilenced", actor=username_of(principal), subject=silence_id,
             matchers=held.get("matchers"), created_by=held.get("createdBy"))
    held_matchers = held.get("matchers") or []
    handled.record("unsilenced", actor=username_of(principal), alertname=_alertname_matcher(held_matchers),
                   server_id=_server_matcher(held_matchers), silence_id=silence_id,
                   note=held.get("comment"), matchers=held_matchers)


@router.get("/api/alerts/silences")
def list_silences(
    _: Optional[str] = Depends(require_signed_in),
    principal: Optional[Principal] = Depends(current_principal),
):
    """The live silences (active or scheduled) about this caller's servers.

    An admin sees every one. Anyone else sees the ones confined to a server
    they can see by an exact server_id matcher - a silence over several
    servers or the whole fleet is not theirs to read the reason of.
    """
    try:
        held = [s for s in alertmanager.silences() if alertmanager.is_live(s)]
    except alertmanager.Unavailable as err:
        raise _unavailable(err) from err
    if not _is_admin(principal):
        from .prom import allowed_ids

        ids = allowed_ids(principal)
        if ids is not None:
            held = [s for s in held if _server_matcher(s.get("matchers") or []) in ids]
    held.sort(key=lambda s: str(s.get("endsAt") or ""))
    return [_silence_view(s) for s in held]


# ---------------------------------------------------------------------------
# Acknowledgements
# ---------------------------------------------------------------------------


class AckRequest(BaseModel):
    """One alert, by Alertmanager's fingerprint or by alertname + server_id."""

    fingerprint: Optional[str] = Field(default=None, pattern=_FINGERPRINT)
    alertname: Optional[str] = Field(default=None, min_length=1, max_length=200, pattern=_LABEL_NAME)
    server_id: Optional[str] = Field(default=None, min_length=1, max_length=64)
    note: Optional[str] = Field(default=None, max_length=acks.NOTE_MAX)

    @field_validator("note")
    @classmethod
    def _note(cls, v: Optional[str]) -> Optional[str]:
        if v is None or not v.strip():
            return None
        return clean_text(v, field="note")

    @model_validator(mode="after")
    def _which(self):
        if not self.fingerprint and not (self.alertname and self.server_id):
            raise ValueError("name the alert: a fingerprint, or alertname and server_id")
        return self


NOT_FIRING = "That alert is not firing"


def _cliq_note(actor: Optional[str], labels: dict, note: Optional[str]) -> None:
    from . import notify

    where = labels.get("server_name") or labels.get("instance") or labels.get("job") or "the stack"
    text = f"{actor or 'Someone'} acknowledged {labels.get('alertname') or 'an alert'} on {where}"
    notify.post_note(text + (f": {note}" if note else ""))


@router.post("/api/alerts/ack", status_code=status.HTTP_201_CREATED)
def acknowledge(
    payload: AckRequest,
    principal: Optional[Principal] = Depends(require_inventory_write),
    _db: None = Depends(_require_database),
):
    """Say you have an alert. Delivery carries on; the row says who.

    Named by labels, every firing alert with that alertname on that server is
    acknowledged - a disk rule fires once per volume, and "I have DiskFull on
    vx-db" means all of them.
    """
    try:
        live = alertmanager.firing()
    except alertmanager.Unavailable as err:
        raise _unavailable(err) from err
    if payload.fingerprint:
        targets = [a for a in live if a.get("fingerprint") == payload.fingerprint]
    else:
        targets = [
            a for a in live
            if (a.get("labels") or {}).get("alertname") == payload.alertname
            and (a.get("labels") or {}).get("server_id") == payload.server_id
        ]
    if not targets:
        raise HTTPException(status_code=404, detail=NOT_FIRING)
    for alert in targets:
        _guard_server(principal, (alert.get("labels") or {}).get("server_id"), "acknowledge", NOT_FIRING)
    actor = username_of(principal)
    done = []
    for alert in targets:
        labels = alert.get("labels") or {}
        ack = ack_store.put(
            fingerprint=alert["fingerprint"], alertname=labels.get("alertname") or "alert",
            server_id=labels.get("server_id"), actor=actor, note=payload.note,
        )
        db.audit("alert.acknowledged", actor=actor, subject=ack["fingerprint"],
                 alertname=ack["alertname"], server_id=ack["server_id"], note=payload.note)
        handled.record("acknowledged", actor=actor, alertname=ack["alertname"], server_id=ack["server_id"],
                       fingerprint=ack["fingerprint"], note=payload.note)
        done.append(ack)
    # One message for the lot, off the request thread: Cliq taking ten
    # seconds to answer must not be ten seconds on the button.
    _cliq_note(actor, targets[0].get("labels") or {}, payload.note)
    return {"acknowledged": done}


@router.delete("/api/alerts/ack/{fingerprint}", status_code=status.HTTP_204_NO_CONTENT)
def unacknowledge(
    fingerprint: str = Path(pattern=_FINGERPRINT),
    principal: Optional[Principal] = Depends(require_inventory_write),
    _db: None = Depends(_require_database),
):
    ack = ack_store.get(fingerprint)
    if ack is None:
        raise HTTPException(status_code=404, detail="That alert is not acknowledged")
    _guard_server(principal, ack.get("server_id"), "acknowledge", "That alert is not acknowledged")
    ack_store.delete(fingerprint)
    db.audit("alert.unacknowledged", actor=username_of(principal), subject=fingerprint,
             alertname=ack["alertname"], server_id=ack["server_id"], was_by=ack["by"])
    handled.record("unacknowledged", actor=username_of(principal), alertname=ack["alertname"],
                   server_id=ack["server_id"], fingerprint=fingerprint)


# ---------------------------------------------------------------------------
# The alert list, annotated
# ---------------------------------------------------------------------------

#: How long the silence details behind the alert list are reused. Every open
#: dashboard asks for the alert list on each tick, and the details only
#: matter when something is silenced; a few seconds of reuse turns N browsers
#: into one call.
SILENCE_CACHE_SECONDS = 5.0
_silence_cache: dict[str, Any] = {"at": -1e9, "by_id": {}}
_silence_lock = threading.Lock()


def _forget_silences() -> None:
    with _silence_lock:
        _silence_cache["at"] = -1e9


def _silences_by_id() -> dict[str, dict]:
    with _silence_lock:
        if time.monotonic() - _silence_cache["at"] < SILENCE_CACHE_SECONDS:
            return _silence_cache["by_id"]
    try:
        by_id = {s["id"]: s for s in alertmanager.silences() if s.get("id") and alertmanager.is_live(s)}
    except alertmanager.Unavailable:
        by_id = {}
    with _silence_lock:
        _silence_cache.update(at=time.monotonic(), by_id=by_id)
    return by_id


def annotate(body: Any, principal: Optional[Principal]) -> Any:
    """The alert list with who acknowledged and who silenced each alert.

    Never fails the list: an acknowledgement table that cannot be read, or an
    Alertmanager that will not list its silences, leaves the alerts as they
    were.
    """
    if not isinstance(body, list):
        return body
    named = principal is not None
    try:
        acked = ack_store.by_fingerprint()
    except Exception:
        acked = {}
    wanted = {
        sid
        for alert in body if isinstance(alert, dict)
        for sid in ((alert.get("status") or {}).get("silencedBy") or [])
    }
    silences = _silences_by_id() if wanted else {}
    out = []
    for alert in body:
        if not isinstance(alert, dict):
            out.append(alert)
            continue
        extra: dict[str, Any] = {}
        ack = acked.get(alert.get("fingerprint"))
        if ack:
            extra["acknowledged"] = (
                {"by": ack["by"], "at": ack["at"], "note": ack["note"]} if named else {"at": ack["at"]}
            )
        held = [silences[s] for s in ((alert.get("status") or {}).get("silencedBy") or []) if s in silences]
        if held:
            latest = max(held, key=lambda s: str(s.get("endsAt") or ""))
            extra["silence"] = {
                "id": latest.get("id"),
                "endsAt": latest.get("endsAt"),
                "maintenance": maintenance.window_of(latest) is not None,
                **({"createdBy": latest.get("createdBy"), "comment": _strip_marker(latest.get("comment"))} if named else {}),
            }
        out.append({**alert, **extra} if extra else alert)
    return out


def _strip_marker(comment: Optional[str]) -> Optional[str]:
    """A maintenance silence's comment without the window id on the end."""
    return re.sub(maintenance.MARKER, "", comment).rstrip() if comment else comment
