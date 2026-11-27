"""Failed-authentication throttling: a growing delay, never a lock.

Every check that takes a secret and says whether it was right - sign-in, a
password change, the bearer-token routes - counts its failures here, and a
client or an account past its limit waits before it may try again.
"""

from __future__ import annotations

import math
import threading
import time

from fastapi import HTTPException, Request, status

from .. import env_float
from .. import observability

# Brute-force ceiling. Small enough to matter, generous enough that a person
# fat-fingering a password is not slowed down at all. Past it, attempts are
# DELAYED, not refused outright: see check_not_throttled. The bearer-token
# routes (announce, notify webhook) are throttled too - a token guessed at
# through /api/agent/announce is a password guessed at by another name - but
# each on a counter of its own.
MAX_FAILURES = 10
FAILURE_WINDOW_SECONDS = 300
#: The delay after the first failure past a limit, doubling with each further
#: one up to the cap. A hard lock was a denial of service: every client
#: arrives as the Docker gateway, so ten bad tokens from anywhere refused
#: every agent, and anyone on the LAN could keep the admin account locked by
#: mistyping its password every few minutes. A delay bounds a guesser just as
#: well - one try per minute at worst - and never shuts the real owner out
#: for longer than the cap. An attempt refused for being too early is not
#: counted, so hammering the endpoint does not stretch the delay either.
#: UNIDASH_THROTTLE_BASE_DELAY and UNIDASH_THROTTLE_MAX_DELAY, in seconds.
THROTTLE_BASE_DELAY = env_float("UNIDASH_THROTTLE_BASE_DELAY", 2.0)
THROTTLE_MAX_DELAY = env_float("UNIDASH_THROTTLE_MAX_DELAY", 60.0)
#: Sign-in and password change count failures per ACCOUNT (MAX_FAILURES) and
#: keep only this much looser ceiling per address. Per address alone was wrong
#: wherever many people share one: behind Docker Desktop every visitor arrives
#: from the gateway, so ten typos by anyone locked the whole office out, and
#: anyone's successful sign-in wiped the counter an attacker was working
#: against. The bearer-token routes have no account and keep MAX_FAILURES per
#: address.
ADDRESS_MAX_FAILURES = 100
#: Bound on the failure table, since unknown usernames are counted too. At the
#: cap, keys with nothing recent go first and then the oldest; see
#: record_failure.
MAX_TRACKED = 10_000

_failures: dict[str, list[float]] = {}
#: The table is read and written from FastAPI's threadpool, and sign-in and the
#: bearer routes run there concurrently. The check, the append and the eviction
#: each walk or rebuild entries; interleaved, a failure could be lost or the
#: eviction could iterate a dict another thread was growing.
_failures_lock = threading.Lock()


def _client_key(request: Request) -> str:
    """See observability.client_key - a forgeable value here meant unlimited
    password guesses, one fresh counter per forged header."""
    return observability.client_key(request)


def _account_key(username: str) -> str:
    # One table for both kinds of counter, told apart by prefix: an address
    # never starts with "user:". Case-folded because sign-in is, and cut to a
    # username's maximum so a megabyte of name is not a megabyte of key.
    return "user:" + username.strip().lower()[:64]


def _bearer_key(route: str, request: Request) -> str:
    # A counter per bearer route per address. They used to share the address
    # counter with each other and with sign-in, so ten bad webhook tokens -
    # a misconfigured Alertmanager, say - answered 429 to every agent's
    # announcement from the same gateway address.
    return f"bearer:{route}|{_client_key(request)}"


def _recent(key: str, now: float) -> list[float]:
    """The live failures under `key`, oldest first. Caller holds the lock."""
    recent = [t for t in _failures.get(key, []) if now - t < FAILURE_WINDOW_SECONDS]
    # Keep the table to keys with live failures, so it does not grow by one
    # entry for every address or name that ever mistyped a password.
    if recent:
        _failures[key] = recent
    else:
        _failures.pop(key, None)
    return recent


def throttle_delay(failures: int) -> float:
    """Seconds to wait after the latest of `failures` recent ones, per limit step."""
    return min(THROTTLE_BASE_DELAY * 2 ** max(0, failures), THROTTLE_MAX_DELAY)


def _wait_needed(key: str, limit: int, now: float) -> float:
    """How long `key` must still wait, or 0. Caller holds the lock."""
    recent = _recent(key, now)
    if len(recent) < limit:
        return 0.0
    return max(0.0, throttle_delay(len(recent) - limit) - (now - recent[-1]))


def _throttle_keys(request: Request, username: str | None, route: str | None) -> list[tuple[str, int]]:
    if route is not None:
        return [(_bearer_key(route, request), MAX_FAILURES)]
    if username is None:
        return [(_client_key(request), MAX_FAILURES)]
    return [(_client_key(request), ADDRESS_MAX_FAILURES), (_account_key(username), MAX_FAILURES)]


def check_not_throttled(request: Request, username: str | None = None, *, route: str | None = None) -> None:
    """Refuse (429) a client or an account that must wait before trying again.

    With a username - sign-in, password change - the account is what is
    limited, at MAX_FAILURES, and the address only at ADDRESS_MAX_FAILURES.
    With a `route` - the bearer-token routes - that route's own counter for
    this address, at MAX_FAILURES. With neither, the address at MAX_FAILURES.

    Reaching a limit starts a delay rather than a lock: THROTTLE_BASE_DELAY
    after the latest failure, doubling with every failure past the limit, up
    to THROTTLE_MAX_DELAY. The 429 says how long in Retry-After.
    """
    now = time.time()
    with _failures_lock:
        wait = max(_wait_needed(key, limit, now) for key, limit in _throttle_keys(request, username, route))
    if wait > 0:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=(
                "Too many failed authentication attempts. "
                f"Try again in {math.ceil(wait)} second{'s' if math.ceil(wait) != 1 else ''}."
            ),
            headers={"Retry-After": str(math.ceil(wait))},
        )


def _evict(now: float) -> None:
    """Hold the table under MAX_TRACKED. Caller holds the lock.

    Keys with nothing recent go first. If that is not enough - a flood of
    fresh failures under distinct names - the oldest go next, which is the
    right way round: the newest failures are the ones a delay is protecting.
    """
    for key in [k for k, ts in _failures.items() if not ts or now - ts[-1] >= FAILURE_WINDOW_SECONDS]:
        del _failures[key]
    excess = len(_failures) - MAX_TRACKED + 1
    if excess > 0:
        oldest = sorted(_failures, key=lambda k: _failures[k][-1] if _failures[k] else 0.0)
        for key in oldest[:excess]:
            del _failures[key]


def record_failure(request: Request, username: str | None = None, *, route: str | None = None) -> None:
    now = time.time()
    with _failures_lock:
        if len(_failures) >= MAX_TRACKED:
            _evict(now)
        for key, _limit in _throttle_keys(request, username, route):
            _failures.setdefault(key, []).append(now)


def clear_failures(request: Request, username: str | None = None, *, route: str | None = None) -> None:
    """Forget failures after a success.

    With a username only that account's counter goes. The address counter is
    left to expire: clearing it on anyone's success is what let one person's
    sign-in reset the count another was guessing against, on a shared address.
    """
    with _failures_lock:
        if route is not None:
            _failures.pop(_bearer_key(route, request), None)
        elif username is not None:
            _failures.pop(_account_key(username), None)
        else:
            _failures.pop(_client_key(request), None)
