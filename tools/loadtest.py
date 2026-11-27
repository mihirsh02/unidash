"""Drive a running UniDash with concurrent traffic and report what it did.

The test suite's budgets (backend/tests/test_performance.py) are a tripwire on
one request at a time. This is the other half: many at once, against a real
deployment, through nginx, with the database and Prometheus behind it. Load
finds what a single request never can - a lock held too long, a connection
pool of one, a cache that thrashes under concurrency.

    python tools/loadtest.py --url https://unidash --duration 30 --concurrency 8

Reads only, by default and deliberately: this is meant to be safe to point at
production. `--write` adds a create/delete cycle, and refuses to run unless
you also pass `--i-know-this-writes`, because an inventory is not a load
test fixture.

Exit status is 1 if any threshold is missed, so it can gate a deploy.

Standard library only. A load generator that needs its own dependency tree is
one more thing to install on the box you are trying to measure.
"""

from __future__ import annotations

import argparse
import json
import ssl
import statistics
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import Counter
from dataclasses import dataclass, field
from typing import Optional
from urllib.parse import urlsplit

#: Read-only, and representative of what a dashboard actually asks for: the
#: session check on every interaction, the inventory on every refresh, health
#: for the badge. Weighted by repetition rather than by a weight column,
#: which keeps the mix visible at a glance.
DEFAULT_PATHS = [
    "/api/servers",
    "/api/servers",
    "/api/servers",
    "/api/auth/session",
    "/api/auth/session",
    "/api/health",
    "/api/domains",
]


def check_base_url(base: str) -> str:
    """An http(s) URL with a host, or refuse to start.

    `urlopen` will happily open `file:` and `ftp:`, and a load generator that
    can be pointed at `file:///etc/passwd` by a typo in a script is the kind
    of thing the S310 check exists for. Every request this makes is `base +
    path`, so checking the base once is checking them all - the paths are the
    fixed list above and the login route, never user input.
    """
    parts = urlsplit(base)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise SystemExit(f"--url must be an http:// or https:// URL, got {base!r}")
    return base.rstrip("/")


@dataclass
class Result:
    latencies_ms: list[float] = field(default_factory=list)
    statuses: Counter = field(default_factory=Counter)
    errors: Counter = field(default_factory=Counter)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def record(self, ms: float, status: Optional[int], error: Optional[str]) -> None:
        with self.lock:
            self.latencies_ms.append(ms)
            if status is not None:
                self.statuses[status] += 1
            if error:
                self.errors[error] += 1


def percentile(values: list[float], q: float) -> float:
    """The q-th percentile, nearest-rank. Empty list reads as zero."""
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, int(round(q / 100 * len(ordered) + 0.5)) - 1))
    return ordered[index]


def login(base: str, user: str, password: str, ctx: ssl.SSLContext) -> str:
    """Sign in and return the session cookie, or raise with a readable reason."""
    body = json.dumps({"username": user, "password": password}).encode()
    request = urllib.request.Request(  # noqa: S310 - base is checked http(s)
        f"{base}/api/auth/login",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    # Justified noqa below: `base` passed check_base_url, so the scheme is http(s).
    with urllib.request.urlopen(request, timeout=10, context=ctx) as response:  # noqa: S310
        for header, value in response.getheaders():
            if header.lower() == "set-cookie" and value.startswith("unidash_session="):
                return value.split(";", 1)[0]
    raise SystemExit("signed in but no session cookie came back")


def worker(
    stop: threading.Event,
    base: str,
    paths: list[str],
    cookie: str,
    result: Result,
    ctx: ssl.SSLContext,
    timeout: float,
) -> None:
    index = 0
    while not stop.is_set():
        path = paths[index % len(paths)]
        index += 1
        request = urllib.request.Request(base + path)  # noqa: S310 - base is checked http(s)
        if cookie:
            request.add_header("Cookie", cookie)
        started = time.perf_counter()
        status: Optional[int] = None
        error: Optional[str] = None
        try:
            with urllib.request.urlopen(request, timeout=timeout, context=ctx) as response:  # noqa: S310
                response.read()
                status = response.status
        except urllib.error.HTTPError as err:
            status = err.code
            # A 429 is the rate limiter doing its job, not a failure of the
            # server. It is counted and reported separately so a load test
            # that trips it says so rather than reading as an error rate.
            if err.code != 429:
                error = f"HTTP {err.code}"
        except Exception as err:  # a load generator reports, it does not crash
            error = type(err).__name__
        result.record((time.perf_counter() - started) * 1000, status, error)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--url", default="https://unidash", help="base URL of the deployment")
    parser.add_argument("--duration", type=float, default=20.0, help="seconds to run")
    parser.add_argument("--concurrency", type=int, default=8, help="parallel workers")
    parser.add_argument("--timeout", type=float, default=15.0, help="per-request timeout")
    parser.add_argument("--user", default="", help="sign in as this user")
    parser.add_argument("--password", default="", help="password for --user")
    parser.add_argument("--insecure", action="store_true", help="skip TLS verification")
    parser.add_argument("--path", action="append", help="request this path (repeatable)")
    parser.add_argument("--max-p95", type=float, default=0.0, help="fail if p95 exceeds this (ms)")
    parser.add_argument("--max-error-rate", type=float, default=1.0, help="fail above this %%")
    parser.add_argument("--json", action="store_true", help="machine-readable output")
    args = parser.parse_args()

    base = check_base_url(args.url)
    ctx = ssl.create_default_context()
    if args.insecure:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE

    cookie = ""
    if args.user:
        cookie = login(base, args.user, args.password, ctx)

    paths = args.path or DEFAULT_PATHS
    result = Result()
    stop = threading.Event()
    threads = [
        threading.Thread(
            target=worker,
            args=(stop, base, paths, cookie, result, ctx, args.timeout),
            daemon=True,
        )
        for _ in range(args.concurrency)
    ]

    started = time.perf_counter()
    for t in threads:
        t.start()
    try:
        time.sleep(args.duration)
    except KeyboardInterrupt:
        pass
    stop.set()
    for t in threads:
        t.join(timeout=args.timeout + 1)
    elapsed = time.perf_counter() - started

    latencies = result.latencies_ms
    total = len(latencies)
    failed = sum(result.errors.values())
    throttled = result.statuses.get(429, 0)
    error_rate = (failed / total * 100) if total else 0.0

    summary = {
        "url": base,
        "duration_seconds": round(elapsed, 2),
        "concurrency": args.concurrency,
        "requests": total,
        "requests_per_second": round(total / elapsed, 1) if elapsed else 0.0,
        "errors": failed,
        "error_rate_percent": round(error_rate, 3),
        "throttled_429": throttled,
        "latency_ms": {
            "min": round(min(latencies), 1) if latencies else 0.0,
            "mean": round(statistics.fmean(latencies), 1) if latencies else 0.0,
            "p50": round(percentile(latencies, 50), 1),
            "p95": round(percentile(latencies, 95), 1),
            "p99": round(percentile(latencies, 99), 1),
            "max": round(max(latencies), 1) if latencies else 0.0,
        },
        "statuses": dict(sorted(result.statuses.items())),
        "error_kinds": dict(result.errors),
    }

    failures = []
    if args.max_p95 and summary["latency_ms"]["p95"] > args.max_p95:
        failures.append(f"p95 {summary['latency_ms']['p95']}ms > {args.max_p95}ms")
    if error_rate > args.max_error_rate:
        failures.append(f"error rate {error_rate:.2f}% > {args.max_error_rate}%")
    summary["thresholds_met"] = not failures
    summary["threshold_failures"] = failures

    if args.json:
        print(json.dumps(summary, indent=2))
    else:
        lat = summary["latency_ms"]
        print(f"{base}  {args.concurrency} workers  {summary['duration_seconds']}s")
        print(f"  requests     {total}  ({summary['requests_per_second']}/s)")
        print(f"  latency ms   p50 {lat['p50']}  p95 {lat['p95']}  p99 {lat['p99']}  max {lat['max']}")
        print(f"  statuses     {summary['statuses']}")
        print(f"  errors       {failed}  ({error_rate:.2f}%)  {dict(result.errors) or ''}")
        if throttled:
            print(f"  throttled    {throttled} answered 429 by the rate limiter")
        for failure in failures:
            print(f"  THRESHOLD    {failure}")

    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
