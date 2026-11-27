"""Alertmanager's v2 API, for the few writes UniDash makes to it.

Everything the dashboard READS from Alertmanager goes through prom.py, under
the shared slot limit and with the per-caller scoping on the way back. This is
the other half: creating a silence, expiring one, and the two reads the
silence and acknowledgement code needs to decide whether it may - the silence
itself, and which alerts are firing right now.

Alertmanager is at UNIDASH_ALERTMANAGER_URL (prom.ALERTMANAGER_URL), on the
stack's own network. Every call has a short timeout and raises Unavailable
rather than hanging a request thread: a person pressing "Silence" is told
Alertmanager is not answering in a few seconds, not after the proxy gives up.

The v2 API (prom/alertmanager v0.34):

    GET    /api/v2/alerts?active=true&silenced=true&inhibited=true
    GET    /api/v2/silences            every silence it still holds, expired too
    GET    /api/v2/silence/{id}
    POST   /api/v2/silences            {matchers, startsAt, endsAt, createdBy, comment}
    DELETE /api/v2/silence/{id}        expires it; it stays listed as expired
"""

from __future__ import annotations

import http.client
import json
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any, Optional

#: Seconds to wait for Alertmanager. It is on the same Docker network and
#: answers in milliseconds; five seconds is an outage, not a slow answer.
TIMEOUT = 5.0


class Unavailable(RuntimeError):
    """Alertmanager could not be asked, or answered with something unusable."""


class NotFound(LookupError):
    """Alertmanager holds no silence with that id."""


def _base() -> str:
    # Read at call time, so a test that patches prom.ALERTMANAGER_URL is seen.
    from . import prom

    return prom.ALERTMANAGER_URL


def _call(method: str, path: str, body: Any = None) -> Any:
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(  # noqa: S310 - our own Alertmanager
        f"{_base()}{path}",
        data=data,
        method=method,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as resp:  # noqa: S310 - our own Alertmanager
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        try:
            detail = "" if exc.code == 404 else exc.read().decode("utf-8", "replace").strip()
        except Exception:
            detail = ""
        finally:
            exc.close()
        if exc.code == 404:
            raise NotFound(path) from exc
        raise Unavailable(f"Alertmanager refused the request (HTTP {exc.code}){': ' + detail[:200] if detail else ''}") from exc
    except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as exc:
        # HTTPException too: a connection cut mid-answer (IncompleteRead) or
        # an Alertmanager answering with something that is not HTTP
        # (BadStatusLine, RemoteDisconnected's parent) is not an OSError, and
        # got out of here as a 500 rather than "Alertmanager is not answering".
        raise Unavailable(f"cannot reach Alertmanager: {exc or type(exc).__name__}") from exc
    if not raw:
        return None
    try:
        return json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise Unavailable("Alertmanager answered with something that is not JSON") from exc


def stamp(at: datetime) -> str:
    """An RFC 3339 time in UTC, as Alertmanager writes them."""
    return at.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_time(text: Optional[str]) -> Optional[datetime]:
    """An Alertmanager time, or None for missing or unparseable."""
    if not text:
        return None
    try:
        return datetime.fromisoformat(str(text).replace("Z", "+00:00"))
    except ValueError:
        return None


def _list(path: str) -> Any:
    """A GET of one of the list endpoints. A 404 there is not "no such
    silence" - the endpoint itself is missing: a proxy in the way, the wrong
    URL, a version without the v2 API - so it is Unavailable, which every
    caller of the lists handles (acks.prune_once among them), not NotFound,
    which only the single-silence callers expect."""
    try:
        return _call("GET", path)
    except NotFound as exc:
        raise Unavailable(f"Alertmanager has no {path.split('?')[0]} (HTTP 404) - is the URL right?") from exc


def alerts() -> list[dict]:
    """Every alert Alertmanager holds, silenced and inhibited included."""
    body = _list("/api/v2/alerts?active=true&silenced=true&inhibited=true")
    if not isinstance(body, list):
        raise Unavailable("Alertmanager answered the alert list with an unexpected shape")
    return [a for a in body if isinstance(a, dict)]


def firing(now: Optional[datetime] = None) -> list[dict]:
    """The alerts that are still firing: those whose end is not yet past.

    Prometheus re-sends a firing alert every evaluation with an end a few
    intervals ahead; one it stopped sending (resolved, or its rule gone) has
    an end in the past, and Alertmanager may still list it until it is
    garbage-collected. Counting those as firing would keep an acknowledgement
    alive for an alert nobody can see any more.
    """
    now = now or datetime.now(timezone.utc)
    out = []
    for alert in alerts():
        ends = parse_time(alert.get("endsAt"))
        if ends is not None and ends.year > 1 and ends <= now:
            continue
        out.append(alert)
    return out


def silences() -> list[dict]:
    """Every silence Alertmanager holds - expired ones too; see is_live."""
    body = _list("/api/v2/silences")
    if not isinstance(body, list):
        raise Unavailable("Alertmanager answered the silence list with an unexpected shape")
    return [s for s in body if isinstance(s, dict)]


def is_live(silence: dict) -> bool:
    """Active now, or scheduled to be: not expired."""
    return (silence.get("status") or {}).get("state") in ("active", "pending")


def get_silence(silence_id: str) -> dict:
    body = _call("GET", f"/api/v2/silence/{urllib.parse.quote(silence_id, safe='')}")
    if not isinstance(body, dict):
        raise Unavailable("Alertmanager answered with an unexpected shape")
    return body


def create_silence(
    matchers: list[dict], *, ends_at: datetime, created_by: str, comment: str,
    starts_at: Optional[datetime] = None,
) -> str:
    """Create a silence and return its id."""
    body = {
        "matchers": [
            {"name": m["name"], "value": m["value"], "isRegex": bool(m.get("isRegex")), "isEqual": True}
            for m in matchers
        ],
        "startsAt": stamp(starts_at or datetime.now(timezone.utc)),
        "endsAt": stamp(ends_at),
        "createdBy": created_by,
        "comment": comment,
    }
    answer = _call("POST", "/api/v2/silences", body)
    silence_id = answer.get("silenceID") if isinstance(answer, dict) else None
    if not silence_id:
        raise Unavailable("Alertmanager did not say which silence it created")
    return str(silence_id)


def expire_silence(silence_id: str) -> None:
    """Expire a silence. Already expired, or unknown: NotFound."""
    _call("DELETE", f"/api/v2/silence/{urllib.parse.quote(silence_id, safe='')}")
