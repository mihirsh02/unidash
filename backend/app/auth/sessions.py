"""Session cookies: minting, reading, renewing, and ending them.

* **Cookie sessions, not a bearer token in localStorage.** The token never
  reaches JavaScript (HttpOnly), so an XSS bug cannot read it, and SameSite=Lax
  means a cross-site form cannot POST with it. The cookie is signed rather than
  stored, so there is no session table to keep either.

* **Revocation without a session table.** The token carries a fingerprint of
  the account's password hash and session generation (``_password_epoch``), so
  a password change, a role change or a sign-out - each of which moves one of
  the two - ends every token minted before it.

* **...and while the database is down.** The generation lives in Postgres, so
  a sign-out during an outage could clear its own cookie and nothing else. The
  sign-outs it could not record are held here instead (``revoke_locally``)
  and written into the database as soon as it answers again
  (``flush_revocations``, from ``app.main``'s restore timer). They are kept
  in a small file in the data directory as well (``HELD_FILE``), so an API
  restart before the database returns does not forget them.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import os
import threading
import time
from pathlib import Path
from typing import Optional

from fastapi import Cookie, Request, Response

from .. import DATA_DIR, env_int
from ..store import read_json, write_private_json
from .configuration import current as _config

log = logging.getLogger("unidash.auth")

COOKIE_NAME = "unidash_session"

#: The header that marks a request as a background poll. See current_user.
BACKGROUND_HEADER = "x-unidash-background"

# An *idle* timeout, not a lifetime: every authenticated request re-issues the
# cookie with a fresh window, so a session ends 10 minutes after the last time
# it was used rather than 10 minutes after signing in. The cookie is the only
# session state, so re-issuing it IS the renewal - there is nothing to update
# server-side.
#
# The dashboard polls this API constantly - every Prometheus query goes through
# /api/prom - so those polls carry `X-UniDash-Background: 1` and do not renew
# (see current_user). The browser pings /api/auth/session only after real
# interaction (see AuthProvider). Leaving the dashboard open on a wall does not
# count as use.
SESSION_TTL_SECONDS = env_int("UNIDASH_SESSION_TTL", 600)
#: The longest a session lives however busy it is. The idle window slides on
#: every request, so without this a token stolen from a browser that is kept
#: in use - a wall display, a tab left open all week - was good for ever.
SESSION_MAX_AGE_SECONDS = env_int("UNIDASH_SESSION_MAX_AGE", 12 * 3600)

#: Which characters a username may not contain, and why: the session token is
#: `user|expiry|epoch`, so a `|` in a name would split wrongly on the way
#: back; and the old `name:hash` import format means a `:` cannot be one either.
_FORBIDDEN_IN_USERNAME = ("|", ":")


# ---------------------------------------------------------------------------
# Tokens
# ---------------------------------------------------------------------------


def _sign(payload: str) -> str:
    return hmac.new(_config().secret, payload.encode("utf-8"), hashlib.sha256).hexdigest()


def _password_epoch(username: str) -> str:
    """A short fingerprint of the user's current password hash.

    Carried inside the session token, which gives a stateless cookie something
    it normally cannot have: revocation. Change the password and every token
    minted against the old one stops verifying, so the other browser someone
    left signed in at a desk is signed out too. It is a fingerprint of the
    *hash*, never of the password.

    The account's session generation (users.py, schema v6) is folded in as
    well, which is what makes a sign-out end the session on the server: the
    logout bumps it, and every token minted before stops matching. Generation
    0 is fingerprinted exactly as before it existed, so the upgrade that
    introduced it signed nobody out.
    """
    return _epoch_of(_config().store.record(username))


def _epoch_of(record) -> str:
    """`_password_epoch` for an account record already in hand (None: no account)."""
    stored = record.password if record else ""
    generation = int(getattr(record, "session_generation", 0) or 0) if record else 0
    material = stored if generation == 0 else f"{stored}|{generation}"
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:12]


def issue_token(username: str, ttl: int = SESSION_TTL_SECONDS, issued_at: Optional[int] = None) -> str:
    """`base64(user|expiry|epoch|issued).signature` - stateless, so no session store.

    `issued` is when the session began, carried unchanged through every
    renewal so SESSION_MAX_AGE_SECONDS can end it however busy it is.
    """
    now = int(time.time())
    issued = _fresh_start(username, now) if issued_at is None else int(issued_at)
    return _mint(username, now + ttl, _password_epoch(username), issued)


def _mint(username: str, expiry: int, epoch: str, issued: int) -> str:
    payload = f"{username}|{expiry}|{epoch}|{issued}"
    encoded = base64.urlsafe_b64encode(payload.encode("utf-8")).decode("ascii").rstrip("=")
    return f"{encoded}.{_sign(payload)}"


def read_token(token: str) -> Optional[str]:
    """The username in a valid, unexpired token, or None."""
    details = read_token_details(token)
    return details[0] if details else None


def read_token_details(token: str) -> Optional[tuple[str, int]]:
    """(username, issued_at) for a valid, unexpired token, or None."""
    verified = _verify(token)
    return verified[:2] if verified else None


def _verify(token: str) -> Optional[tuple[str, int, str]]:
    """(username, issued_at, epoch) for a valid, unexpired token, or None.

    The account is looked up once, and both the "still configured" and the
    epoch checks below read that one record.
    """
    if not token or "." not in token:
        return None

    encoded, signature = token.rsplit(".", 1)
    try:
        padding = "=" * (-len(encoded) % 4)
        payload = base64.urlsafe_b64decode(encoded + padding).decode("utf-8")
        parts = payload.split("|")
        if len(parts) == 3:
            # Minted before sessions had a start time. Its lifetime counts
            # from now; the renewal below writes the start time into it.
            username, expiry, epoch = parts
            issued = int(time.time())
        else:
            username, expiry, epoch, issued_s = parts
            issued = int(issued_s)
    except (ValueError, UnicodeDecodeError):
        return None

    # Signature first: never trust the contents of an unverified token.
    if not hmac.compare_digest(signature, _sign(payload)):
        return None
    if int(expiry) < time.time():
        return None
    if issued + SESSION_MAX_AGE_SECONDS < time.time():
        return None
    # A user removed from configuration loses their sessions immediately.
    record = _config().store.record(username)
    if record is None:
        return None
    # ...and so does everyone holding a token minted before a password change.
    current = _epoch_of(record)
    if not hmac.compare_digest(epoch, current):
        return None
    # ...or before a sign-out the database was not there to record.
    if locally_revoked(username, issued):
        return None
    return username, issued, current


# ---------------------------------------------------------------------------
# Sign-outs held while the database is down
# ---------------------------------------------------------------------------
#
# The generation bump that ends a session everywhere is a database write. With
# Postgres down the logout route used to clear its own cookie and answer
# "sessions_ended: false" - honest, but every other copy of that cookie stayed
# good. So the sign-out is held here instead: every token for the account
# whose session began at or before the sign-out stops verifying in this
# process at once, which is exactly the set the generation bump would have
# ended. The restore timer in app.main writes it into the database as soon as
# the database answers. Until then it lives in this process's memory and in
# HELD_FILE beside it: memory is what every request checks, and the file is
# only what start-up reads back (load_held_signouts), so a restart while the
# database is still down does not quietly bring the ended sessions back.
#
# Keyed by account and session start rather than by token, because a token is
# re-issued on every request: the copy of a cookie somebody lifted renews into
# a new string the moment it is used, but it keeps the start time it began
# with. Bounded twice over: an entry is useless once SESSION_MAX_AGE_SECONDS
# has passed, since every token it covers has expired by then, and the table
# never holds more than MAX_REVOKED accounts.

#: Accounts held at once. One entry per account, not per sign-out, so this is
#: only reached by an outage long enough for this many different people to
#: sign out - and at the cap the entry closest to expiring goes first.
MAX_REVOKED = 10_000

#: username -> (latest session start revoked, when the entry can be forgotten)
_revoked: dict[str, tuple[int, float]] = {}
_revoked_lock = threading.Lock()

#: Where the held sign-outs are kept across a restart. Private to root and the
#: API (0600) like every other file here: it names accounts, and nothing else
#: has any business reading it. Holds no token and no secret - an account name,
#: a session start and an expiry per entry.
HELD_FILE = Path(os.getenv("UNIDASH_HELD_SIGNOUTS_FILE") or DATA_DIR / "held_signouts.json")


def _persist() -> None:
    """Write the table to HELD_FILE, or remove the file when there is nothing
    held. Caller holds the lock.

    Never raises. A file that cannot be written leaves the sign-out held in
    memory, which is what it was before the file existed; refusing the logout
    over it would be worse.
    """
    try:
        if not _revoked:
            HELD_FILE.unlink(missing_ok=True)
            return
        write_private_json(HELD_FILE, {name: [cutoff, until] for name, (cutoff, until) in _revoked.items()})
    except Exception as err:
        log.warning("held sign-outs not written to %s (kept in memory only): %s", HELD_FILE, err)


def load_held_signouts() -> int:
    """Read held sign-outs back after a restart. Returns how many are held now.

    Called once from app.main.startup, before the recovery timer starts, so the
    timer writes them into the database the moment it answers. Expired entries
    are dropped on the way in; an entry already in memory keeps the later of
    the two session starts. An unreadable file is logged and ignored - the
    worst it can do is what a restart did before this file existed.
    """
    try:
        raw = read_json(HELD_FILE, {})
    except Exception as err:
        log.warning("held sign-outs in %s could not be read, ignored: %s", HELD_FILE, err)
        return len(_revoked)
    now = time.time()
    changed = False
    with _revoked_lock:
        for name, entry in (raw.items() if isinstance(raw, dict) else []):
            try:
                cutoff, until = int(entry[0]), float(entry[1])
            except (TypeError, ValueError, IndexError, KeyError):
                changed = True
                continue
            if now >= until:
                changed = True
                continue
            mine = _revoked.get(name)
            if mine is None or mine[0] < cutoff:
                _revoked[name] = (cutoff, until)
        if changed or not isinstance(raw, dict):
            _persist()
        held = len(_revoked)
    if held:
        log.warning(
            "%d sign-out(s) held from before the restart; they are written into the "
            "database as soon as it answers", held,
        )
    return held


def revoke_locally(username: str) -> None:
    """End every session `username` began up to now, in this process, until
    the database can record it. See the notes above."""
    now = time.time()
    with _revoked_lock:
        _forget_expired(now)
        if username not in _revoked and len(_revoked) >= MAX_REVOKED:
            del _revoked[min(_revoked, key=lambda k: _revoked[k][1])]
        _revoked[username] = (int(now), now + SESSION_MAX_AGE_SECONDS)
        _persist()
    log.warning(
        "sign-out for %s held in memory until the database is back: its other "
        "sessions are ended in this process, and will be ended in the database "
        "when it answers",
        username,
    )


def locally_revoked(username: str, issued: int) -> bool:
    """Is a session `username` began at `issued` covered by a held sign-out?"""
    entry = _revoked.get(username)
    if entry is None:
        return False
    cutoff, until = entry
    if time.time() >= until:
        with _revoked_lock:
            if _revoked.get(username) == entry:
                del _revoked[username]
        return False
    return issued <= cutoff


def pending_revocations() -> list[str]:
    """The accounts whose sign-out is held here and not yet in the database."""
    with _revoked_lock:
        if _forget_expired(time.time()):
            _persist()
        return sorted(_revoked)


def flush_revocations() -> int:
    """Write the held sign-outs into the database. Returns how many went.

    Each one is the generation bump the logout could not make at the time,
    audited as such. Stops at the first failure - the database has gone again
    - and keeps the rest for the next call. An entry leaves the table only
    once the database holds it, and only if no newer sign-out replaced it
    meanwhile.

    The bump ends every session the account holds, including any begun AFTER
    the sign-out while the database was down. That is one sign-in too many
    ended, never one too few, and it is the same thing a sign-out does when
    the database is up.
    """
    flushed = 0
    for username in pending_revocations():
        with _revoked_lock:
            entry = _revoked.get(username)
        if entry is None:
            continue
        try:
            _config().store.end_sessions(
                username, actor=username, why="logout (recorded when the database returned)"
            )
        except Exception as err:
            log.info("held sign-outs not written yet, the database is still unavailable: %s", err)
            break
        with _revoked_lock:
            if _revoked.get(username) == entry:
                del _revoked[username]
                # Out of the file too: the database holds it now, and a
                # restart must not write it in a second time.
                _persist()
        flushed += 1
    if flushed:
        log.info("wrote %d held sign-out(s) into the database", flushed)
    return flushed


def _forget_expired(now: float) -> bool:
    """Drop entries past their usefulness. Caller holds the lock. True if any went."""
    expired = [k for k, (_cutoff, until) in _revoked.items() if now >= until]
    for key in expired:
        del _revoked[key]
    return bool(expired)


def _fresh_start(username: str, now: int) -> int:
    """The start time for a NEW session: now, or just after a held sign-out.

    Session starts are whole seconds, so a sign-in in the same second as a
    held sign-out would read as a session that began before it and be
    refused on its first request. Starting it one second later is harmless -
    it lives one second longer at most - and nothing else ever needs this:
    a session the database ended has a different fingerprint.
    """
    entry = _revoked.get(username)
    if entry is not None and entry[0] >= now:
        return entry[0] + 1
    return now


# ---------------------------------------------------------------------------
# The cookie
# ---------------------------------------------------------------------------


def request_is_https(request: Request) -> bool:
    """Did this request travel over TLS, as far as we can tell?

    Directly (uvicorn terminating TLS) the scheme says so. Behind nginx or
    another terminating proxy the request arrives here as plain HTTP, and the
    proxy says what it was originally in X-Forwarded-Proto - the first value
    if several proxies appended theirs. That header is only as trustworthy as
    the proxy setting it; it is used here to turn Secure *on*, never off, so
    a forged header can at worst produce a cookie the browser then refuses to
    send over plain HTTP, which is a lockout for the forger and nobody else.
    """
    if request.url.scheme == "https":
        return True
    forwarded = request.headers.get("x-forwarded-proto", "")
    return forwarded.split(",")[0].strip().lower() == "https"


def set_session_cookie(request: Request, response: Response, token: str) -> None:
    """Set the session cookie, `Secure` whenever it can be.

    Secure means the browser never sends the cookie over plain HTTP. It is
    forced by UNIDASH_COOKIE_SECURE and otherwise inferred from the request
    (`request_is_https`), so a TLS deployment gets it without configuration
    and a plain-HTTP checkout on localhost still gets a cookie that works.
    """
    _cookie(request, response, token, SESSION_TTL_SECONDS)


def clear_session_cookie(request: Request, response: Response) -> None:
    """Expire the session cookie, with the same attributes it was set with.

    Deletion matches on name, domain and path, so the flags are not what makes
    it work - but a browser that is told to store an empty, non-Secure,
    non-HttpOnly cookie for this name has been handed one, however briefly,
    and a clear that does not mirror its set is the kind of asymmetry that
    stops being cosmetic the moment either side grows a `domain` or a
    `__Host-` prefix. Cheaper to keep them in step than to remember why.
    """
    _cookie(request, response, "", 0)


def _cookie(request: Request, response: Response, value: str, max_age: int) -> None:
    response.set_cookie(
        COOKIE_NAME,
        value,
        max_age=max_age,
        httponly=True,  # unreadable from JavaScript, so XSS cannot steal it
        samesite="lax",  # not sent on cross-site POSTs, which is the CSRF guard
        secure=_config().cookie_secure or request_is_https(request),
        path="/",
    )


def current_user(
    request: Request,
    response: Response,
    session: Optional[str] = Cookie(default=None, alias=COOKIE_NAME),
) -> Optional[str]:
    """Whoever is signed in, or None. Never raises — reads may be anonymous.

    Also slides the idle window. FastAPI applies cookies set on an injected
    Response to the real one, so an authenticated request quietly renews the
    session; stop making requests and it lapses.

    Except a request marked `X-UniDash-Background: 1`. Those are the
    dashboard's own polls - every panel refreshing on its timer - and when
    they renewed the cookie, an open tab never went idle: the 10-minute
    timeout could not fire for a page that was merely visible, and an admin
    console left on a desk stayed signed in until the 12-hour maximum. They
    are authenticated exactly as before; they just do not count as use.
    """
    if not session:
        return None
    verified = _verify(session)
    if not verified:
        return None
    user, issued, epoch = verified
    if request.headers.get(BACKGROUND_HEADER, "").strip() != "1":
        renewed = _mint(user, int(time.time()) + SESSION_TTL_SECONDS, epoch, int(issued))
        set_session_cookie(request, response, renewed)
    return user
