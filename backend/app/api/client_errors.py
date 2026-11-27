"""Errors from people's browsers: reported here, counted, kept briefly.

A panel that crashed in one person's browser used to be invisible to everyone
else. The error boundary kept the rest of the page up and wrote to that
browser's console, which nobody but its owner can read, and nothing reached
the server - so "the Updates panel says it ran into a problem" was a thing an
operator heard about from a colleague, days later, with no message to go on.

The dashboard now POSTs each one here (src/lib/clientErrors.js): a render that
threw into an error boundary, an exception nothing caught, a promise nobody
awaited. Each report is one warning line in the log, one increment of
`unidash_client_errors_total{kind}` (UniDashClientErrors watches it), and an
entry in a ring of the last RING_SIZE, which the admin panel's Monitoring
stack tab (src/components/StackPanel.jsx) shows to global admins through
GET /api/client-errors.

What a report may carry is refused at the edge like every other input here:
fixed lengths, no control characters (a stack keeps its newlines and nothing
else), three kinds and no others - the kind becomes a metric label, and a
label a browser could choose freely is a way to fill Prometheus. The browser
trims and flattens before it sends (clientErrors.js), so a refusal means the
report did not come from the dashboard.

Anyone who may read the dashboard may report; a crash in a viewer's browser is
as much a fault as one in an admin's. Reading them back is admin-only: a stack
names files, routes and sometimes the data being drawn.

Two token buckets, held here rather than in app.ratelimit: RATE_PER_CLIENT a
minute from one address and RATE_OVERALL from everyone. A page that fails on
every render - the case this is for - would otherwise report on every
refresh tick from every open browser, and the log would be that and nothing
else. Refused reports get a 429 and are not counted; the ones that got
through already say what is wrong. The general limiter counts this route as a
read (ratelimit.READ_POSTS) so a crash loop cannot spend an operator's writes.
"""

from __future__ import annotations

import logging
import math
import threading
import time
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable, Literal, Optional

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .. import observability as obs
from ..auth import Principal, require_admin, require_read
from ..text import clean_lines, clean_text

log = logging.getLogger("unidash.client")

router = APIRouter()

#: Reports kept for GET /api/client-errors. Enough to see what is failing and
#: where, not a history - the log is the history.
RING_SIZE = 50

#: Reports a minute: from one address, and from everyone together.
RATE_PER_CLIENT = 10
RATE_OVERALL = 100

#: Past this many addresses in the table, new ones share one bucket rather
#: than each getting a fresh allowance - the same bound app.ratelimit keeps
#: against a flood of forged sources.
MAX_CLIENTS = 1000
OVERFLOW_KEY = "overflow"


class ClientErrorReport(BaseModel):
    """One error, as src/lib/clientErrors.js sends it."""

    model_config = ConfigDict(extra="forbid")

    message: str = Field(min_length=1, max_length=500)
    stack: Optional[str] = Field(default=None, max_length=4000)
    #: Where it was thrown - a script URL and position, or a panel's name.
    source: Optional[str] = Field(default=None, max_length=200)
    #: The hash route the page was on, e.g. "#/server/web-01".
    page: str = Field(min_length=1, max_length=200)
    #: The build that was running: the entry chunk's content hash.
    version: str = Field(min_length=1, max_length=64)
    kind: Literal["render", "unhandled", "rejection"]

    @field_validator("message", "page", "version")
    @classmethod
    def _one_line(cls, v: str, info) -> str:
        return clean_text(v, field=info.field_name)

    @field_validator("source")
    @classmethod
    def _source(cls, v: Optional[str]) -> Optional[str]:
        if v is None or not v.strip():
            return None
        return clean_text(v, field="source")

    @field_validator("stack")
    @classmethod
    def _stack(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        return clean_lines(v, field="stack") or None


@dataclass
class _Bucket:
    tokens: float
    at: float


class TokenBuckets:
    """A bucket per client and one for everybody, refilled continuously.

    A token bucket rather than app.ratelimit's fixed window, because the
    burst matters here: a page that throws on load reports several errors
    in its first second, and those are the useful ones. A full bucket lets
    them through and then holds the page to its rate.

    A report takes a token from both buckets or from neither, so a client
    refused by the overall limit keeps its own allowance for later.
    """

    def __init__(self, per_client: int, overall: int, window: float = 60.0,
                 clock: Callable[[], float] = time.monotonic):
        self.per_client = per_client
        self.overall = overall
        self.window = window
        self.clock = clock
        self._lock = threading.Lock()
        self._clients: dict[str, _Bucket] = {}
        self._all = _Bucket(tokens=float(overall), at=clock())

    def _refill(self, bucket: _Bucket, capacity: int, now: float) -> None:
        bucket.tokens = min(capacity, bucket.tokens + (now - bucket.at) * capacity / self.window)
        bucket.at = now

    def _client(self, key: str, now: float) -> _Bucket:
        bucket = self._clients.get(key)
        if bucket is not None:
            return bucket
        if len(self._clients) >= MAX_CLIENTS:
            # A bucket that has filled up again is the same as no bucket.
            for k, b in list(self._clients.items()):
                self._refill(b, self.per_client, now)
                if b.tokens >= self.per_client:
                    del self._clients[k]
            if len(self._clients) >= MAX_CLIENTS:
                key = OVERFLOW_KEY
                if key in self._clients:
                    return self._clients[key]
        bucket = self._clients[key] = _Bucket(tokens=float(self.per_client), at=now)
        return bucket

    def take(self, key: str) -> tuple[bool, int]:
        """(allowed, retry_after_seconds) for one report from `key`."""
        with self._lock:
            now = self.clock()
            mine = self._client(key, now)
            self._refill(mine, self.per_client, now)
            self._refill(self._all, self.overall, now)
            if mine.tokens >= 1 and self._all.tokens >= 1:
                mine.tokens -= 1
                self._all.tokens -= 1
                return True, 0
            wait = max(
                (1 - mine.tokens) * self.window / self.per_client if mine.tokens < 1 else 0,
                (1 - self._all.tokens) * self.window / self.overall if self._all.tokens < 1 else 0,
            )
            return False, max(1, math.ceil(wait))


buckets = TokenBuckets(RATE_PER_CLIENT, RATE_OVERALL)
_ring: deque[dict] = deque(maxlen=RING_SIZE)
_ring_lock = threading.Lock()


def reset() -> None:
    """Empty the ring and refill the buckets. For tests, and for nothing else."""
    global buckets
    buckets = TokenBuckets(RATE_PER_CLIENT, RATE_OVERALL, clock=buckets.clock)
    with _ring_lock:
        _ring.clear()


@router.post("/api/client-errors", status_code=204)
def report_client_error(
    report: ClientErrorReport,
    request: Request,
    user: Optional[str] = Depends(require_read),
):
    """Take one report from a browser. 204, or 429 past the rate."""
    allowed, retry_after = buckets.take(obs.client_key(request))
    if not allowed:
        return JSONResponse(
            status_code=429,
            content={"detail": f"Too many error reports. Try again in {retry_after}s."},
            headers={"Retry-After": str(retry_after)},
        )

    obs.CLIENT_ERRORS.labels(kind=report.kind).inc()
    # Every field has been refused any control character on the way in, so
    # none of them can start a line of its own in the log.
    log.warning(
        "browser error (%s) on %s, build %s, %s: %s",
        report.kind, report.page, report.version, user or "signed out", report.message,
    )
    if report.stack:
        log.debug("browser error stack:\n%s", report.stack)
    entry = {
        "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "kind": report.kind,
        "message": report.message,
        "stack": report.stack,
        "source": report.source,
        "page": report.page,
        "version": report.version,
        "user": user,
    }
    with _ring_lock:
        _ring.append(entry)
    return Response(status_code=204)


@router.get("/api/client-errors")
def client_errors(_: Principal | None = Depends(require_admin)):
    """The last RING_SIZE reports since this process started, newest first."""
    with _ring_lock:
        entries = list(reversed(_ring))
    return {"entries": entries, "kept": RING_SIZE}
