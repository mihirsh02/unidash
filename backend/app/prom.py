"""Query fan-out: several PromQL queries as one request.

The dashboard's panels each read a handful of metrics on every refresh tick,
and Prometheus answers one query per HTTP request. From the browser that was
twenty-odd round trips a tick. This route takes the batch - instant queries,
and the range queries the charts draw from - asks Prometheus for each in
parallel over the local link, and returns the answers keyed as they came.
What Prometheus does is unchanged; what the browser does is one request per
page section instead of one per metric.

Read-only, and gated like the other reads (a session is needed unless
UNIDASH_PROTECT_READS=0).
The queries are whatever the page sends: this is a proxy, not a query
language of its own, and Prometheus' own limits apply.

  UNIDASH_PROM_URL   where Prometheus is (default http://127.0.0.1:9090). An IP,
                     not `localhost`: Windows resolves localhost to ::1 first,
                     and a Prometheus bound to 127.0.0.1 makes every connection
                     wait out an IPv6 failure (~2 s) before falling back.
"""

from __future__ import annotations

import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field, model_validator

from . import env_float, env_str
from . import promscope, ratelimit, redact
from .auth import Principal, current_principal, require_read
from .auth import sees_server

router = APIRouter()

PROM_URL = (env_str("UNIDASH_PROM_URL", "http://127.0.0.1:9090") or "http://127.0.0.1:9090").rstrip("/")
ALERTMANAGER_URL = (
    env_str("UNIDASH_ALERTMANAGER_URL", "http://127.0.0.1:9093")
    or "http://127.0.0.1:9093"
).rstrip("/")
TIMEOUT = 20.0
#: How long the health check waits for Prometheus. Short: a probe that hangs
#: on a dependency is a probe that reports the API down for the wrong reason.
READY_TIMEOUT = 1.0
#: How many queries one batch may carry, and how many run at once.
MAX_QUERIES = 32

#: The longest span a range query may cover. A dashboard asks for hours; this
#: is generous enough for a month of history and short enough that no single
#: request can ask Prometheus to walk a year.
MAX_RANGE_SECONDS = env_float("UNIDASH_PROM_MAX_RANGE", 31 * 24 * 3600)

#: Points per series, which is the span divided by the step. 11 000 is
#: Prometheus' own ceiling; matching it means a caller who crosses the line
#: gets the message below - which names the parameter to change - rather than
#: Prometheus' generic refusal relayed through a proxy.
MAX_POINTS = 11_000

#: Series in one answer. A fleet-wide query over a per-CPU metric is thousands
#: of series, and every one of them is walked twice here: once by the scope
#: filter and once by the serialiser.
MAX_SERIES = env_float("UNIDASH_PROM_MAX_SERIES", 5000)

#: At most this many requests to Prometheus at once, from every route
#: together. A slow Prometheus then costs a bounded number of threads, and
#: the rest of the API - sign-in, the inventory, announcements - keeps
#: answering. A request that cannot get a slot quickly is told Prometheus
#: is busy rather than queued behind the slow ones.
PROM_SLOTS = 24
PROM_CONCURRENCY = threading.BoundedSemaphore(PROM_SLOTS)
PROM_SLOT_WAIT = 5.0

#: The batch pool is at least as big as the semaphore. It used to be 16
#: against 24 slots, so a slow Prometheus filled the pool before it filled the
#: semaphore, and further batch members waited in the pool's queue - where no
#: slot timeout applies - instead of being told "busy".
_pool = ThreadPoolExecutor(max_workers=PROM_SLOTS, thread_name_prefix="unidash-prom")

#: The longest one batch request may take, start to finish. Each member's slot
#: wait and Prometheus timeout come out of what is left of it, and a member
#: that is still queued when it runs out answers "busy" without asking
#: Prometheus anything. Without it a slow Prometheus let a batch of 32 take
#: minutes: every member could wait out the whole slot wait and then the
#: whole query timeout, one after another. UNIDASH_PROM_BATCH_DEADLINE, for a
#: deployment whose Prometheus is further away than loopback.
BATCH_DEADLINE = env_float("UNIDASH_PROM_BATCH_DEADLINE", 10.0)


class _Failure(dict):
    """An error envelope this module made up, rather than a body that came back.

    Still a plain dict to every caller and to the serialiser. The type is only
    so the two routes that answer a failed fetch with a 502 can tell "the
    fetch failed" from "the upstream answered, with something odd in it" -
    which they pass through untouched.
    """


def _busy() -> dict[str, Any]:
    return _Failure({"status": "error", "errorType": "unavailable",
                     "error": "Prometheus is busy answering other requests; try again shortly"})


#: errorType for an answer that came back but is not JSON. See _get_json.
BAD_GATEWAY = "bad_gateway"


def _get_json(url: str, *, what: str = "Prometheus", deadline: Optional[float] = None) -> Any:
    """One GET under the shared slot limit, as a parsed body or an error envelope.

    Never raises. Every failure comes back in Prometheus' own error envelope,
    so a batch member fails alone and the browser's normaliser needs no second
    code path:

    * no slot in time (or the batch's deadline already gone): "busy";
    * an HTTP error: the body when it is JSON (Prometheus explains a bad query
      there), else the bare status;
    * unreachable: "cannot reach";
    * a success whose body is not JSON: errorType BAD_GATEWAY. That is a proxy
      or a captive portal answering in Prometheus' place, and it used to
      surface as a JSONDecodeError that main.py reported as a corrupt
      inventory, telling the operator to restore from backup.
    """
    wait, timeout = PROM_SLOT_WAIT, TIMEOUT
    if deadline is not None:
        left = deadline - time.monotonic()
        if left <= 0:
            return _busy()
        wait, timeout = min(wait, left), min(timeout, max(left, 0.1))
    if not PROM_CONCURRENCY.acquire(timeout=wait):
        return _busy()
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:  # noqa: S310 - our own Prometheus
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        try:
            body = json.loads(exc.read().decode("utf-8"))
        except Exception:
            body = None
        if not isinstance(body, dict):
            body = {"status": "error", "error": f"HTTP {exc.code}"}
        return _Failure(body)
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return _Failure({"status": "error", "error": f"cannot reach {what}: {exc}"})
    finally:
        PROM_CONCURRENCY.release()
    try:
        return json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return _Failure({
            "status": "error",
            "errorType": BAD_GATEWAY,
            "error": f"{what} answered with something that is not JSON - is a proxy in the way?",
        })


def _strict(body: Any) -> Any:
    """For the single-query routes: a non-JSON upstream answer is a 502.

    A batch reports it per member instead (_get_json's envelope); a route
    that answers with one body has nothing to put it beside, and a 200 with an
    error inside would read as Prometheus having answered.
    """
    if isinstance(body, dict) and body.get("errorType") == BAD_GATEWAY:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=body.get("error"))
    return body


#: How long a readiness answer is reused. The reason is not the cost of the
#: call when Prometheus is up - that is a millisecond on loopback - but the
#: cost when it is DOWN: the probe then waits out READY_TIMEOUT, and the API
#: runs a single worker on purpose, so every second of that is a second in
#: which the service answers nothing else. A probe polling /api/health every
#: few seconds would have held the whole API at a standstill for as long as
#: Prometheus stayed down, which is precisely when the dashboard is most
#: needed. Two seconds of staleness in a readiness flag costs nothing.
READY_CACHE_SECONDS = env_float("UNIDASH_PROM_READY_TTL", 2.0)

_ready_cache: dict[str, float | bool] = {"at": -1e9, "value": False}


def ready(timeout: float = READY_TIMEOUT, *, cached: bool = True) -> bool:
    """Is Prometheus up and ready to serve queries? For /api/health.

    `/-/ready` answers 200 once Prometheus has loaded its configuration and
    TSDB; anything else, or nothing at all, reads as not ready. Never raises:
    the health route reports this, it does not fail on it.

    Answers from a short-lived cache by default; pass `cached=False` to force
    a fresh probe.
    """
    now = time.monotonic()
    if cached and now - float(_ready_cache["at"]) < READY_CACHE_SECONDS:
        return bool(_ready_cache["value"])
    try:
        with urllib.request.urlopen(f"{PROM_URL}/-/ready", timeout=timeout) as resp:  # noqa: S310 - our own Prometheus
            result = 200 <= resp.status < 300
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        result = False
    _ready_cache["at"] = now
    _ready_cache["value"] = result
    return result


class RangeQuery(BaseModel):
    """One range member of a batch: the four parameters /api/prom/query_range takes."""

    query: str
    start: float
    end: float
    step: str


class Batch(BaseModel):
    """Instant queries, range queries, or both, in one round trip.

    The two maps share one key space, because the answer is one map keyed as
    sent, and one limit, because each member is a request to Prometheus
    whichever kind it is.
    """

    #: key -> PromQL expression, evaluated at `time`
    queries: dict[str, str] = Field(default_factory=dict, max_length=MAX_QUERIES)
    #: key -> a range query, for the charts
    ranges: dict[str, RangeQuery] = Field(default_factory=dict, max_length=MAX_QUERIES)
    #: Evaluation time for `queries`, unix seconds; Prometheus' "now" when omitted.
    time: Optional[float] = None

    @model_validator(mode="after")
    def _one_key_space(self) -> "Batch":
        if not self.queries and not self.ranges:
            raise ValueError("a batch needs at least one query")
        if len(self.queries) + len(self.ranges) > MAX_QUERIES:
            raise ValueError(f"a batch may carry at most {MAX_QUERIES} queries")
        both = set(self.queries) & set(self.ranges)
        if both:
            raise ValueError(f"a key may name one query, not two: {', '.join(sorted(both))}")
        return self


#: Prometheus duration units, in seconds. `y` and `w` are here because
#: Prometheus accepts them, not because a chart would ask for one.
_UNITS = {"ms": 0.001, "s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800, "y": 31536000}


def step_seconds(step: str) -> float:
    """A Prometheus step as a number of seconds.

    Accepts what Prometheus accepts: a bare number of seconds, or a duration
    with units, including a compound one like `1h30m`. Raises ValueError on
    anything else rather than guessing - a step this cannot read is a step
    whose cost cannot be bounded, and guessing would put the limit below back
    to sleep for exactly the inputs it exists to catch.
    """
    text = (step or "").strip().lower()
    if not text:
        raise ValueError("a step is required")
    try:
        # A bare number still has to be positive. Returning it unchecked let
        # step=0 through, and the caller of this divides a span by it.
        bare = float(text)
    except ValueError:
        bare = None
    if bare is not None:
        if bare <= 0:
            raise ValueError(f"{step!r} is not a positive duration")
        return bare
    total, number = 0.0, ""
    unit = ""
    for char in text:
        if char.isdigit() or char == ".":
            if unit:
                total += _apply(number, unit)
                number, unit = "", ""
            number += char
        else:
            unit += char
    total += _apply(number, unit)
    if total <= 0:
        raise ValueError(f"{step!r} is not a positive duration")
    return total


def _apply(number: str, unit: str) -> float:
    if not number or unit not in _UNITS:
        raise ValueError(f"{number + unit!r} is not a duration Prometheus understands")
    return float(number) * _UNITS[unit]


def guard_range(start: float, end: float, step: str) -> None:
    """Refuse a range query that would cost more than it is worth.

    Before the request, not after: the point of a limit is that the expensive
    thing does not happen, and a check on the way back would have already paid
    for what it is refusing.
    """
    span = end - start
    if span <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="end must be after start"
        )
    if span > MAX_RANGE_SECONDS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"a range query may cover at most {int(MAX_RANGE_SECONDS // 86400)} days",
        )
    try:
        seconds = step_seconds(step)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    if span / seconds > MAX_POINTS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                f"that is more than {MAX_POINTS} points per series; "
                "use a longer step or a shorter range"
            ),
        )


def guard_size(payload: Any) -> Any:
    """Refuse an answer with more series in it than anyone asked to read."""
    data = payload.get("data") if isinstance(payload, dict) else None
    result = data.get("result") if isinstance(data, dict) else None
    if isinstance(result, list) and len(result) > MAX_SERIES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                f"that query matches {len(result)} series, more than the "
                f"{int(MAX_SERIES)} this will return; narrow it with a label matcher"
            ),
        )
    return payload


def _one(expr: str, time: Optional[float], deadline: Optional[float] = None) -> dict[str, Any]:
    params = {"query": expr}
    if time is not None:
        params["time"] = str(time)
    url = f"{PROM_URL}/api/v1/query?{urllib.parse.urlencode(params)}"
    # The same envelope the browser would have received directly, so the
    # client's normaliser needs no second code path.
    return _get_json(url, deadline=deadline)


def _range_params(expr: str, start: float, end: float, step: str) -> dict[str, Any]:
    """What Prometheus' query_range is sent - the one place both range paths build it."""
    return {"query": expr, "start": start, "end": end, "step": step}


def _range_one(
    expr: str, start: float, end: float, step: str, deadline: Optional[float] = None
) -> dict[str, Any]:
    """One range query for a batch member, as an envelope that never raises.

    The single route goes through _proxy instead, which turns a non-JSON
    answer into a 502; a batch member reports it in its own slot.
    """
    params = urllib.parse.urlencode(_range_params(expr, start, end, step))
    return _get_json(f"{PROM_URL}/api/v1/query_range?{params}", deadline=deadline)


def query(expr: str, time: Optional[float] = None) -> dict[str, Any]:
    """One instant query, as Prometheus' own envelope.

    The in-process entry point for the modules that ask a question without a
    browser in the loop (reconcile.py). Same answer shape as the batch route,
    so a caller's parsing is the same either way.
    """
    return _one(expr, time)


def allowed_ids(principal: Principal | None) -> Optional[frozenset[str]]:
    """Server ids this caller may read series for, or None for no limit.

    None means two different callers, exactly as it does in
    servers.list_servers: a signed-in global admin, and nobody at all on an
    install that leaves reads open. The second is what the `blank_*` redaction
    is for and it is applied separately, so returning None here is right for
    both - neither is limited to a SUBSET of machines.

    `sees_server` rather than a set comparison, so this and the inventory
    answer the question the same way - including the parts that are easy to
    get wrong: that a server with no domain at all is admin-only, and that the
    side decides before the domain does, so a network account's ids are every
    network device and a servers account's never include one, even when it
    is granted every server.

    Imported inside the function because main imports this module: the store
    is a module-level singleton over there, and reaching for it at import time
    would close the cycle.
    """
    if principal is None or principal.scope() is None:
        return None
    from .api.deps import store

    return store.ids(lambda srv: sees_server(principal, srv))


def confine(expr: str, principal: Principal | None, ids: Optional[frozenset[str]]) -> str:
    """The query as it may run for this caller. Raises promscope.ScopeError.

    A caller limited to some servers has every selector rewritten to those
    servers before Prometheus sees it (see promscope for why a filter on the
    results alone was forgeable). A signed-out caller, on an install that
    leaves reads open, may not copy a machine-naming label into another one.
    An admin's query runs as written.
    """
    scoper = promscope.default(PROM_URL)
    if principal is None:
        return scoper.refuse_relabelling(expr, redact.SENSITIVE_LABELS)
    if ids is None:
        return expr
    return scoper.confine(expr, ids)


def _refused(err: Exception) -> dict[str, Any]:
    """A refusal in Prometheus' own error envelope, for one member of a batch.

    A transient failure to confine (Prometheus unreachable or answering 5xx)
    is "unavailable", not "bad_data": the query is fine, and saying otherwise
    sends someone looking for a fault in it.
    """
    kind = "unavailable" if isinstance(err, promscope.UpstreamError) else "bad_data"
    return {"status": "error", "errorType": kind, "error": str(err)}


def _confine_or_raise(query: str, principal: Principal | None, ids: Optional[frozenset[str]]) -> str:
    """confine() for the single-query routes: 400 for a refused query, 502 when
    Prometheus could not be asked."""
    try:
        return confine(query, principal, ids)
    except promscope.UpstreamError as err:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(err)) from err
    except promscope.ScopeError as err:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(err)) from err


def _shape(body: Any, principal: Principal | None, ids: Optional[frozenset[str]]) -> Any:
    """The answer as this caller may see it - the second layer after confine()."""
    if principal is None:
        return redact.blank_prom_result(body)
    if principal.is_admin:
        return body
    return redact.scope_prom_result(body, ids, strip_ports=True)


@router.post("/api/prom/batch")
def batch(
    req: Batch,
    request: Request,
    _: str | None = Depends(require_read),
    principal: Principal | None = Depends(current_principal),
):
    """Several queries in one round trip: instant ones, range ones, or both.

    Each query is confined to the caller's servers on the way in and filtered
    again on the way back; a signed-out caller also gets the machine-naming
    labels taken out. A query that cannot be confined comes back as an error
    for that key alone, so one bad panel does not blank the rest.

    A range member goes through exactly the checks /api/prom/query_range
    makes, in the same order - the span and step bounds before anything is
    asked, then confine, then the series cap, then the same shaping - so a
    chart asked for in a batch can read nothing it could not read alone.
    """
    total = len(req.queries) + len(req.ranges)
    if not total:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="no queries")
    # Each query is a read, whichever kind: a batch of twelve charts costs
    # what twelve chart requests would. The middleware counted the request once.
    if not ratelimit.charge_reads(request, total - 1):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many queries this minute; the dashboard will retry.",
        )
    ids = allowed_ids(principal)
    keys = [*req.queries, *req.ranges]
    deadline = time.monotonic() + BATCH_DEADLINE

    def run(key: str) -> dict[str, Any]:
        if time.monotonic() >= deadline:
            # Still queued when the batch's time ran out: answer without
            # asking Prometheus, which is evidently not keeping up.
            return _busy()
        member = req.ranges.get(key)
        try:
            if member is not None:
                guard_range(member.start, member.end, member.step)
                expr = confine(member.query, principal, ids)
                body = _range_one(expr, member.start, member.end, member.step, deadline)
            else:
                expr = confine(req.queries[key], principal, ids)
                body = _one(expr, req.time, deadline)
            guard_size(body)
        except promscope.ScopeError as err:
            return _refused(err)
        except HTTPException as err:
            return _refused(err.detail)
        return _shape(body, principal, ids)

    futures = {key: _pool.submit(run, key) for key in keys}
    answers: dict[str, Any] = {}
    for key, future in futures.items():
        try:
            answers[key] = future.result(timeout=max(0.0, deadline - time.monotonic()) + 1.0)
        except FutureTimeout:
            future.cancel()
            answers[key] = _busy()
    return answers


def _proxy(path: str, params: dict) -> dict[str, Any]:
    """One GET to Prometheus, returning its own envelope whatever happens.

    Same contract as `_one`: an error comes back as a Prometheus-shaped
    `{"status": "error", "error": ...}` rather than as an exception, so the
    browser's normaliser needs no second code path for a failure.
    """
    return _strict(_get_json(f"{PROM_URL}{path}?{urllib.parse.urlencode(params)}"))


# ---------------------------------------------------------------------------
# The read paths the dashboard uses without a session
# ---------------------------------------------------------------------------
# nginx will not proxy /prom or /alertmanager without a cookie, because every
# series Prometheus holds carries an `instance` label and that is host:port.
# But the charts, the temperatures and the alerts are the readable half of the
# dashboard - the half a wall screen exists for - and they are all Prometheus
# reads. So they come through here instead, where the answer can have the
# machine-naming labels taken out of it on the way back.
#
# The numbers are untouched. What an anonymous viewer loses is which address a
# series belongs to, not what it says.


@router.get("/api/prom/query")
def instant(
    query: str,
    time: Optional[float] = None,
    _: str | None = Depends(require_read),
    principal: Principal | None = Depends(current_principal),
):
    """One instant query. The redacting replacement for /prom/api/v1/query."""
    ids = allowed_ids(principal)
    expr = _confine_or_raise(query, principal, ids)
    return _shape(guard_size(_strict(_one(expr, time))), principal, ids)


@router.get("/api/prom/query_range")
def range_query(
    query: str,
    start: float,
    end: float,
    step: str,
    _: str | None = Depends(require_read),
    principal: Principal | None = Depends(current_principal),
):
    """A range query, for the charts. Replaces /prom/api/v1/query_range."""
    guard_range(start, end, step)
    ids = allowed_ids(principal)
    expr = _confine_or_raise(query, principal, ids)
    body = _proxy("/api/v1/query_range", _range_params(expr, start, end, step))
    guard_size(body)
    return _shape(body, principal, ids)


@router.get("/api/prom/alerts")
def prom_alerts(
    _: str | None = Depends(require_read),
    principal: Principal | None = Depends(current_principal),
):
    """The alerts Prometheus itself is holding: firing, and pending.

    This is what the Active alerts panel draws, NOT Alertmanager's list -
    Prometheus knows about an alert a whole `for:` duration before Alertmanager
    does, and keeps evaluating whether or not Alertmanager is running.

    Each alert carries the labels of the series that triggered it, which
    includes `instance`. Stripping it leaves `server_name`, which is the label
    the dashboard prefers for the host anyway.
    """
    body = _proxy("/api/v1/alerts", {})
    if principal is not None:
        if principal.is_admin:
            return body
        ids = allowed_ids(principal)
        body = body if ids is None else redact.scope_prom_alerts(body, ids)
        data = body.get("data") if isinstance(body, dict) else None
        if isinstance(data, dict):
            body = {**body, "data": {**data, "alerts": redact.portless_alerts(data.get("alerts"))}}
        return body
    data = body.get("data") if isinstance(body, dict) else None
    if not isinstance(data, dict) or not isinstance(data.get("alerts"), list):
        return body
    # The identity is computed from the labels this is about to remove - see
    # redact.alert_identity. Without it the client cannot tell two alerts
    # apart once `instance` is gone.
    cleaned = [
        {
            **a,
            "fingerprint": a.get("fingerprint") or redact.alert_identity(a.get("labels") or {}),
            "labels": redact.strip_labels(a.get("labels") or {}),
        }
        if isinstance(a, dict)
        else a
        for a in data["alerts"]
    ]
    return {**body, "data": {**data, "alerts": cleaned}}


@router.get("/api/prom/buildinfo")
def buildinfo(_: str | None = Depends(require_read)):
    """Prometheus' version, for the admin panel's Monitoring stack tab.

    Not redacted: a version string names no machine. It is here only because
    the browser can no longer reach /prom directly to ask.
    """
    return _proxy("/api/v1/status/buildinfo", {})


def _upstream_or_502(body: Any, what: str) -> Any:
    """For the two routes that always answered a failure with 502: keep doing
    so, now that the fetch returns an envelope rather than raising.

    Busy, unreachable, an HTTP error with no JSON, a non-JSON success - each
    is a 502 (503 for busy) naming what happened, not a 200 with an error in
    it that the panel would have to recognise.
    """
    if isinstance(body, _Failure):
        code = (
            status.HTTP_503_SERVICE_UNAVAILABLE
            if body.get("errorType") == "unavailable"
            else status.HTTP_502_BAD_GATEWAY
        )
        raise HTTPException(status_code=code, detail=body.get("error") or f"{what} refused the request")
    return body


@router.get("/api/alerts")
def alerts(
    _: str | None = Depends(require_read),
    principal: Principal | None = Depends(current_principal),
):
    """What Alertmanager is holding, with the addresses taken out.

    An alert keeps `server_name`, so it still says which machine it is about -
    the dashboard prefers that label over `instance` anyway. What goes is the
    address, and `generatorURL`, which is a Prometheus console link with the
    whole expression, labels and all, in its query string.

    Each alert also says who acknowledged it and who silenced it, and until
    when (incidents.annotate) - after the scoping, so only for alerts this
    caller could already see.
    """
    from .incidents import annotate

    # Through the same slot limit as every Prometheus read: a hung
    # Alertmanager used to hold a thread per request for the full timeout
    # with nothing bounding how many.
    url = f"{ALERTMANAGER_URL}/api/v2/alerts?active=true&silenced=true&inhibited=true"
    body = _upstream_or_502(_get_json(url, what="Alertmanager"), "Alertmanager")
    if principal is not None:
        if principal.is_admin:
            return annotate(body, principal)
        ids = allowed_ids(principal)
        return annotate(redact.portless_alerts(body if ids is None else redact.scope_alertmanager(body, ids)), principal)
    if not isinstance(body, list):
        return body
    return annotate([
        {
            **{k: v for k, v in alert.items() if k != "generatorURL"},
            # Alertmanager sends its own fingerprint; fall back to ours for a
            # version or a proxy that does not.
            "fingerprint": alert.get("fingerprint") or redact.alert_identity(alert.get("labels") or {}),
            "labels": redact.strip_labels(alert.get("labels") or {}),
        }
        for alert in body
        if isinstance(alert, dict)
    ], principal)


@router.get("/api/prom/targets")
def targets(
    _: str | None = Depends(require_read),
    principal: Principal | None = Depends(current_principal),
):
    """The active scrape targets, trimmed to what the dashboard reads.

    Prometheus' own answer carries every discovered label, the full scrape
    URL, durations and more for each target - 9 KB for a fleet of five, on
    every tick. The panels read five things per target: its instance, the
    server it belongs to, its job, whether the last scrape worked, when, and
    what it said if it failed. This returns those and nothing else, in the
    same shape (`activeTargets`) so the client's code path is unchanged.
    """
    body = _upstream_or_502(_get_json(f"{PROM_URL}/api/v1/targets?state=active"), "Prometheus")
    if not isinstance(body, dict):
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Prometheus answered with an unexpected shape")
    keep = ("instance", "job", "server_id", "server_name", "server_state", "os")
    slim = [
        {
            "labels": {k: v for k, v in (t.get("labels") or {}).items() if k in keep},
            "scrapeUrl": t.get("scrapeUrl"),
            "health": t.get("health"),
            "lastScrape": t.get("lastScrape"),
            "lastError": t.get("lastError") or "",
        }
        for t in (body.get("data") or {}).get("activeTargets", [])
    ]
    if principal is None:
        # Everything here that could carry an address: the instance label, the
        # scrape URL, and lastError - which Prometheus writes with the URL it
        # could not reach embedded in the text.
        slim = [redact.blank_target(t) for t in slim]
    elif not principal.is_admin:
        ids = allowed_ids(principal)
        if ids is not None:
            slim = redact.scope_targets(slim, ids)
        slim = redact.portless_targets(slim)
    return {"status": "success", "data": {"activeTargets": slim}}
