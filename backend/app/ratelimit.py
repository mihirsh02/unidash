"""A per-client ceiling on requests, for every route rather than just sign-in.

There was already a throttle, and it is still here: `auth.check_not_throttled`
counts *failed* authentications and locks an address out after ten. That is a
different instrument from this one and both are wanted.

* The auth throttle answers "is this address guessing passwords?" It counts
  failures, so a hundred correct requests cost nothing.
* This answers "is this address hammering the API?" It counts requests,
  successful or not, so a script in a loop against `/api/servers` is bounded
  even though every call is perfectly valid.

Neither would catch what the other does. A scraper that never touches
`/api/auth/login` never trips the first; a password guesser pacing itself under
this limit never trips the second.

Two buckets per client, not one, because the two kinds of request are not
comparable. A read is a cached lookup. A write rewrites the inventory, the
file_sd document Prometheus polls, and an audit row - so writes get a much
lower ceiling, and exhausting the read budget still leaves an operator able to
fix something.

Deliberately in-process and approximate:

* The counters live in this process. The service runs one worker on purpose
  (the inventory lock, the login throttle and the session key are all
  per-process), so there is nothing to share them with. If that ever changes,
  this needs Redis and the docstring needs rewriting.
* The window is fixed, not sliding. A client can therefore send up to twice
  the limit across a window boundary. For a ceiling whose job is to stop a
  runaway loop rather than to meter a paid API, that is a fair trade against
  keeping a timestamp per request.

Client identity comes from `observability.client_key`, not from
`request.client.host` directly. It has to: a client that sent its own
`X-Forwarded-For` used to get a fresh allowance per forged value, which is no
ceiling at all. See that function, and the X-Forwarded-For note in
deploy/compose/nginx.conf on which header nginx forwards.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass

from fastapi import Request
from fastapi.responses import JSONResponse

from . import env_bool, env_int, observability

log = logging.getLogger("unidash.ratelimit")

ENABLED = env_bool("UNIDASH_RATE_LIMIT", True)
WINDOW_SECONDS = env_int("UNIDASH_RATE_WINDOW", 60)

#: Generous on purpose: a ceiling on a runaway loop, not a quota. A batch is
#: charged per query, and one open dashboard tab asks ~300 a minute, so 600
#: (the old value) locked out anyone with two tabs or a server page open -
#: 575 refusals for one desk on 2026-10-28.
READ_LIMIT = env_int("UNIDASH_RATE_LIMIT_READS", 3000)

#: Much lower, because a write costs far more and a burst of them is far more
#: likely to be a mistake than a person working quickly.
WRITE_LIMIT = env_int("UNIDASH_RATE_LIMIT_WRITES", 60)

#: Beyond this many distinct addresses in one window, stop adding entries.
#: Bounds the memory a spoofed-source flood can make this table consume; the
#: addresses already in it stay limited, and new ones go unlimited rather than
#: the process going down. Being unable to throttle is better than being OOM.
MAX_CLIENTS = env_int("UNIDASH_RATE_LIMIT_MAX_CLIENTS", 10_000)

WRITE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

#: Never throttled. `/api/health` is what a probe or an orchestrator polls, and
#: throttling it turns a busy minute into a restart loop. `/api/metrics` is
#: refused to anyone but a loopback scrape or an admin anyway, and a scrape
#: that gets a 429 leaves a hole in the graphs of the thing meant to be
#: watching everything else.
EXEMPT_PATHS = frozenset({"/api/health", "/api/metrics"})

#: The host agents' routes: every agent behind one NAT shares an address, and
#: sixty writes a minute would 429 a fleet of them. They prove themselves with
#: an agent key and have agent.THROTTLE_ROUTE's failure throttle instead. The
#: enrolment codes under the same prefix are a browser's admin routes, counted.
AGENT_PREFIX = "/api/agent/"
AGENT_COUNTED = "/api/agent/enrolment-codes"

#: POSTs that are reads. `/api/prom/batch` carries its queries in a body because
#: they do not fit in a URL, but it changes nothing. Counted as a write, one
#: open dashboard spent the whole write budget on its own refreshes - production
#: logged 540 refusals in one night hour on 2026-09-20 - and the operator's real
#: edits from the same address were then refused with it.
#:
#: /api/client-errors changes nothing either, and has a far stricter bucket of
#: its own (app/api/client_errors.py). Counted as a write, a page crashing on
#: every refresh would spend the same operator's edits in the same way.
READ_POSTS = frozenset({"/api/prom/batch", "/api/client-errors"})  # batch is charged per query: see charge_reads


@dataclass
class _Bucket:
    started: float
    reads: int = 0
    writes: int = 0


_clients: dict[str, _Bucket] = {}


def _client_key(request: Request) -> str:
    """See observability.client_key. A forgeable value here meant a fresh
    allowance per forged header, which is no ceiling at all."""
    return observability.client_key(request)


def reset() -> None:
    """Forget every counter. For tests, and for nothing else."""
    _clients.clear()


def _prune(now: float) -> None:
    """Drop buckets whose window has passed.

    Called on the sweep rather than on a timer: a table entry for an address
    that has gone away is only a problem if it is never collected, and every
    request already walks past here.
    """
    stale = [key for key, b in _clients.items() if now - b.started >= WINDOW_SECONDS]
    for key in stale:
        del _clients[key]


def check(request: Request) -> tuple[bool, int, int]:
    """(allowed, remaining, retry_after_seconds) for this request.

    Counts the request when it allows it. A refused request is not counted,
    so a client that keeps hammering after a 429 does not extend its own
    penalty indefinitely - the window still expires on schedule.
    """
    path = request.url.path
    if not ENABLED or path in EXEMPT_PATHS or (path.startswith(AGENT_PREFIX) and not path.startswith(AGENT_COUNTED)):
        return True, -1, 0

    is_write = request.method in WRITE_METHODS and request.url.path not in READ_POSTS
    limit = WRITE_LIMIT if is_write else READ_LIMIT
    if limit <= 0:  # 0 disables that bucket rather than blocking everything
        return True, -1, 0

    now = time.monotonic()
    key = _client_key(request)
    bucket = _clients.get(key)

    if bucket is None or now - bucket.started >= WINDOW_SECONDS:
        if bucket is None and len(_clients) >= MAX_CLIENTS:
            _prune(now)
            if len(_clients) >= MAX_CLIENTS:
                return True, -1, 0
        bucket = _Bucket(started=now)
        _clients[key] = bucket

    used = bucket.writes if is_write else bucket.reads
    if used >= limit:
        retry_after = max(1, int(WINDOW_SECONDS - (now - bucket.started)) + 1)
        return False, 0, retry_after

    if is_write:
        bucket.writes += 1
    else:
        bucket.reads += 1
    return True, limit - used - 1, 0


def charge_reads(request: Request, extra: int) -> bool:
    """Count `extra` more reads against this client; False if that is over.

    For a request that is several reads in one: /api/prom/batch carries up to
    32 queries, and counting it once let a client run 32 times the read limit.
    The middleware has already counted the request itself.
    """
    if not ENABLED or extra <= 0 or READ_LIMIT <= 0:
        return True
    bucket = _clients.get(_client_key(request))
    if bucket is None:
        return True
    bucket.reads += extra
    return bucket.reads <= READ_LIMIT


async def middleware(request: Request, call_next):
    """Refuse with 429 before the route does any work."""
    allowed, remaining, retry_after = check(request)
    if not allowed:
        kind = "write" if request.method in WRITE_METHODS and request.url.path not in READ_POSTS else "read"
        limit = WRITE_LIMIT if kind == "write" else READ_LIMIT
        log.warning(
            "rate limit: %s exceeded %d %ss in %ds on %s",
            _client_key(request),
            limit,
            kind,
            WINDOW_SECONDS,
            request.url.path,
        )
        return JSONResponse(
            status_code=429,
            content={
                "detail": (
                    f"Too many requests: more than {limit} {kind}s in {WINDOW_SECONDS} "
                    f"seconds. Try again in {retry_after}s."
                )
            },
            headers={"Retry-After": str(retry_after)},
        )

    response = await call_next(request)
    if remaining >= 0:
        # Only the remaining count, not the limit or a reset timestamp: a
        # client that needs to pace itself needs this number and nothing else,
        # and the other two describe the shape of the defence to anyone
        # probing it.
        response.headers["X-RateLimit-Remaining"] = str(remaining)
    return response
