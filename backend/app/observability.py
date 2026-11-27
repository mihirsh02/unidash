"""Correlation ids, structured logs, metrics and performance monitoring.

One module because the four are the same thing seen from different distances:
a request arrives, gets an id, is timed, is counted, and says so in the log.
Splitting them would mean four copies of the same middleware.

What this adds
--------------
* **A correlation id per request.** Taken from ``X-Request-Id`` if the caller
  sent one — so a trace survives nginx and any client that threads it — and
  generated otherwise. It goes back on the response, into every log line
  written while that request is being served, and into the performance record.
  A `contextvars.ContextVar` rather than a thread-local: FastAPI serves async
  handlers on one thread and sync ones on a threadpool, and only a ContextVar
  is correct for both.

* **Structured logging.** ``UNIDASH_LOG_FORMAT=json`` switches every log line
  to one JSON object per line, which is what a log shipper wants. The default
  stays human-readable, because the usual reader here is a person tailing the
  container's log.

* **Prometheus metrics for the API itself.** UniDash watches a fleet and has
  never watched itself. `/api/metrics` fixes that, in the exposition format
  the Prometheus already running on this box can scrape.

* **Performance monitoring.** A ring of the most recent requests, which is
  what answers "what is slow *right now*" — the histogram gives percentiles
  over all time, and cannot tell you which route regressed ten minutes ago.

The one label that matters
--------------------------
Requests are labelled with the ROUTE TEMPLATE (``/api/servers/{server_id}``),
never the raw path. Labelling by path would mint a new time series for every
server id ever requested, and an unbounded label is the classic way to take
Prometheus down with the thing that was meant to monitor it.
"""

from __future__ import annotations

import hmac
import json
import logging
import os
import time
import uuid
from contextvars import ContextVar
from dataclasses import dataclass
from threading import Lock
from typing import Optional

from prometheus_client import (
    CONTENT_TYPE_LATEST,
    CollectorRegistry,
    Counter,
    Gauge,
    Histogram,
    generate_latest,
)
from prometheus_client.core import CounterMetricFamily, GaugeMetricFamily

from . import env_bool, env_int, env_str

log = logging.getLogger("unidash.observability")

#: The current request's correlation id, or "-" outside a request.
REQUEST_ID: ContextVar[str] = ContextVar("unidash_request_id", default="-")

REQUEST_ID_HEADER = "X-Request-Id"

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------


class RequestIdFilter(logging.Filter):
    """Put the correlation id on every record, whatever wrote it.

    A filter rather than an adapter, so third-party loggers (uvicorn, psycopg)
    carry the id too without any of them knowing this module exists.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        record.request_id = REQUEST_ID.get()
        return True


class JsonFormatter(logging.Formatter):
    """One JSON object per line."""

    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S%z"),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
            "request_id": getattr(record, "request_id", "-"),
        }
        # Anything an `extra=` put on the record, minus the noise every record
        # carries. This is what lets the access line below add its own fields
        # without a second formatter.
        for key, value in record.__dict__.items():
            if key in _RESERVED or key in payload:
                continue
            if isinstance(value, (str, int, float, bool)) or value is None:
                payload[key] = value
        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)
        return json.dumps(payload, default=str)


_RESERVED = frozenset(
    vars(logging.LogRecord("", 0, "", 0, "", (), None)).keys()
    | {"asctime", "message", "taskName"}
)


def configure_logging() -> None:
    """Re-dress the handlers `app/__init__.py` already installed.

    Called once at startup. It changes the formatter rather than adding a
    handler, because adding one to a root that already has one is how a log
    ends up with every line twice.
    """
    as_json = env_str("UNIDASH_LOG_FORMAT", "text").strip().lower() == "json"
    fmt = (
        JsonFormatter()
        if as_json
        else logging.Formatter("%(asctime)s %(levelname)s [%(request_id)s] %(name)s: %(message)s")
    )
    root = logging.getLogger()
    id_filter = RequestIdFilter()
    for handler in root.handlers:
        handler.setFormatter(fmt)
        # On the handler, not the logger: a filter on a logger does not see
        # records that propagated up from a child, which is most of them.
        handler.addFilter(id_filter)
    log.info("logging configured (%s)", "json" if as_json else "text")


# ---------------------------------------------------------------------------
# Metrics
# ---------------------------------------------------------------------------
# A registry of its own rather than the global default: the default is shared
# process-wide, so anything else that imports prometheus_client would end up
# in UniDash's /api/metrics, and a duplicate registration would raise at
# import time during tests.

REGISTRY = CollectorRegistry()

REQUESTS = Counter(
    "unidash_api_requests_total",
    "HTTP requests served by the UniDash API.",
    ["method", "route", "status"],
    registry=REGISTRY,
)
DURATION = Histogram(
    "unidash_api_request_duration_seconds",
    "Time to serve a request, by route.",
    ["method", "route"],
    registry=REGISTRY,
)
IN_FLIGHT = Gauge(
    "unidash_api_requests_in_flight",
    "Requests being served right now.",
    registry=REGISTRY,
)
EXCEPTIONS = Counter(
    "unidash_api_exceptions_total",
    "Requests that ended in an unhandled exception.",
    ["route"],
    registry=REGISTRY,
)
BUILD = Gauge(
    "unidash_api_build_info",
    "Always 1; the version is in the label.",
    ["version"],
    registry=REGISTRY,
)
PROCESS_CPU = Gauge(
    "unidash_api_process_cpu_percent", "API process CPU, percent of one core.", registry=REGISTRY
)
PROCESS_RSS = Gauge(
    "unidash_api_process_resident_bytes", "API process resident memory.", registry=REGISTRY
)
PROCESS_UPTIME = Gauge(
    "unidash_api_process_uptime_seconds", "Seconds since this process started.", registry=REGISTRY
)
HOST_CPU = Gauge("unidash_api_host_cpu_percent", "Host CPU, all cores.", registry=REGISTRY)
HOST_MEMORY = Gauge("unidash_api_host_memory_percent", "Host memory in use.", registry=REGISTRY)
HOST_DISK = Gauge("unidash_api_host_disk_percent", "Host disk in use, data volume.", registry=REGISTRY)


NOTIFY_FAILURES = Counter(
    "unidash_notify_failures_total",
    "Alert notifications that could not be forwarded to Cliq, by reason.",
    ["reason"],
    registry=REGISTRY,
)

#: What a browser can report (app/api/client_errors.py): a render that threw
#: into an error boundary, an uncaught exception, a promise nobody awaited.
#: The label takes these three values and no others - the route refuses the
#: rest - so a browser cannot mint series.
CLIENT_ERROR_KINDS = ("render", "unhandled", "rejection")

CLIENT_ERRORS = Counter(
    "unidash_client_errors_total",
    "Errors the dashboard reported from people's browsers, by kind.",
    ["kind"],
    registry=REGISTRY,
)
# Every kind from zero, at start: a series that first appears at 1 has no
# earlier sample to increase() from, so UniDashClientErrors would never count
# the first report after a restart.
for _kind in CLIENT_ERROR_KINDS:
    CLIENT_ERRORS.labels(kind=_kind)

#: The backup scheduler's status file (deploy/scheduler.py), published as
#: metrics so Prometheus can alert when backups stop - BackupStale and
#: friends in alert.rules.yml. Unset: nothing is published.
OPS_STATUS_FILE = os.getenv("UNIDASH_OPS_STATUS_FILE", "").strip()

#: A file holding the bearer token Prometheus scrapes /api/metrics with.
#: Prometheus runs in its own container, so the "direct loopback" rule does
#: not let it in. Re-read on every check, so rotating it needs no restart.
#: Unset or empty: off.
METRICS_TOKEN_FILE = os.getenv("UNIDASH_METRICS_TOKEN_FILE", "").strip()


def metrics_token_ok(authorization: str | None) -> bool:
    """True for `Authorization: Bearer <the token in METRICS_TOKEN_FILE>`."""
    if not METRICS_TOKEN_FILE or not authorization or not authorization.lower().startswith("bearer "):
        return False
    try:
        expected = open(METRICS_TOKEN_FILE, encoding="utf-8").read().strip()
    except OSError:
        return False
    supplied = authorization[7:].strip()
    return bool(expected) and hmac.compare_digest(supplied.encode("utf-8"), expected.encode("utf-8"))


def ops_status() -> Optional[dict]:
    """The scheduler's status file as it is, or None when there is no file to
    read (not configured, not written yet, or a torn write). The collector
    below turns it into metrics for the rules; /api/backups hands it to the
    admin panel's Monitoring stack tab, which shows the same facts as words."""
    if not OPS_STATUS_FILE:
        return None
    try:
        with open(OPS_STATUS_FILE, encoding="utf-8") as f:
            status = json.loads(f.read())
    except (OSError, ValueError):
        return None
    return status if isinstance(status, dict) else None


class OpsStatusCollector:
    """Backup, restore-drill and rehearsal freshness, and the stack's own downtime, read
    from the scheduler's status file per scrape."""

    FIELDS = (
        ("last_success", "unidash_backup_last_success_timestamp_seconds", "Last successful run, Unix time; 0 if it never succeeded."),
        ("last_failure", "unidash_backup_last_failure_timestamp_seconds", "Last failed run, Unix time; 0 if it never failed."),
        ("last_run", "unidash_backup_last_run_timestamp_seconds", "Last run of any outcome, Unix time."),
        ("last_exit_code", "unidash_backup_last_exit_code", "Exit code of the last run; 0 is success."),
        ("last_duration_seconds", "unidash_backup_last_duration_seconds", "How long the last run took."),
    )

    #: Only the backup has sizes, and a size is published only when it is
    #: known: a 0 standing in for "never measured" would read to BackupShrank
    #: as a dump of nothing.
    SIZE_FIELDS = (
        ("last_size_bytes", "unidash_backup_last_size_bytes", "Size of the newest good run's directory, everything in it."),
        ("last_database_bytes", "unidash_backup_last_database_bytes", "Size of the newest good run's database dump."),
        ("previous_database_bytes", "unidash_backup_previous_database_bytes", "Size of the database dump in the good run before it."),
        ("last_tsdb_bytes", "unidash_backup_last_tsdb_bytes", "Size of the newest good run's Prometheus TSDB archive."),
    )

    #: Whether the newest good run carries the history (deploy/backup.py, "The
    #: history"), as 1 or 0 - published only where the scheduler recorded it,
    #: which it does only when the history was asked for, so a checkout
    #: without those volumes never looks like a backup that lost its charts.
    HISTORY_FIELDS = (
        ("last_tsdb_ok", "unidash_backup_last_tsdb_ok", "1 when the newest good run holds Prometheus's TSDB, 0 when that part failed."),
        ("last_alertmanager_ok", "unidash_backup_last_alertmanager_ok", "1 when the newest good run holds Alertmanager's silences, 0 when that part failed."),
    )

    DOWNTIME_FIELDS = (
        ("start", "unidash_downtime_last_start_timestamp_seconds", "Start of the last recorded downtime (the last heartbeat before it), Unix time."),
        ("end", "unidash_downtime_last_end_timestamp_seconds", "End of the last recorded downtime (when the scheduler saw it), Unix time."),
        ("duration_seconds", "unidash_downtime_last_duration_seconds", "Length of the last recorded downtime."),
    )

    def __init__(self, path: str):
        self.path = path

    def collect(self):
        # Always, file or no file: it is what lets a rule tell "this stack has
        # a scheduler whose status is missing" (BackupStale's absent() arm)
        # from "this checkout has no scheduler at all", which must stay quiet.
        configured = GaugeMetricFamily(
            "unidash_backup_status_configured",
            "1 when the API is told where the backup scheduler's status file is.")
        configured.add_metric([], 1.0)
        yield configured

        try:
            status = json.loads(open(self.path, encoding="utf-8").read())
        except (OSError, ValueError):
            # No file yet (the scheduler has not run) or a torn read: publish
            # nothing more. BackupStale fires on the absence.
            return
        if not isinstance(status, dict):
            return
        jobs = status.get("jobs")
        jobs = jobs if isinstance(jobs, dict) else {}
        for key, name, help_text in self.FIELDS:
            family = GaugeMetricFamily(name, help_text, labels=["task"])
            for task, job in jobs.items():
                if isinstance(job, dict):
                    value = job.get(key)
                    family.add_metric([str(task)], float(value) if isinstance(value, (int, float)) else 0.0)
            yield family
        for key, name, help_text in self.SIZE_FIELDS:
            family = GaugeMetricFamily(name, help_text, labels=["task"])
            for task, job in jobs.items():
                value = job.get(key) if isinstance(job, dict) else None
                if isinstance(value, (int, float)) and not isinstance(value, bool):
                    family.add_metric([str(task)], float(value))
            if family.samples:
                yield family
        for key, name, help_text in self.HISTORY_FIELDS:
            family = GaugeMetricFamily(name, help_text, labels=["task"])
            for task, job in jobs.items():
                value = job.get(key) if isinstance(job, dict) else None
                if isinstance(value, bool):
                    family.add_metric([str(task)], 1.0 if value else 0.0)
            if family.samples:
                yield family
        heartbeat = status.get("heartbeat")
        if isinstance(heartbeat, (int, float)):
            hb = GaugeMetricFamily("unidash_backup_scheduler_heartbeat_timestamp_seconds",
                                   "When the backup scheduler last wrote its status, Unix time.")
            hb.add_metric([], float(heartbeat))
            yield hb
        # The scheduler is not scraped - it serves nothing - so its start time
        # travels in the status file (written once per start of the loop, never
        # by --run-now) and UniDashServiceRestarting counts its restarts from here.
        started = status.get("started")
        if isinstance(started, (int, float)) and not isinstance(started, bool):
            st = GaugeMetricFamily("unidash_backup_scheduler_started_timestamp_seconds",
                                   "When the backup scheduler's loop last started, Unix time.")
            st.add_metric([], float(started))
            yield st
        yield from self._downtime(status.get("downtime"))

    def _downtime(self, downtime):
        """The last gap in the heartbeat: the stack reporting, after the fact,
        the hours in which it could not report anything (UniDashWasDown)."""
        if not isinstance(downtime, dict) or not isinstance(downtime.get("last"), dict):
            return
        last = downtime["last"]
        if not all(isinstance(last.get(k), (int, float)) for k, _, _ in self.DOWNTIME_FIELDS):
            return
        for key, name, help_text in self.DOWNTIME_FIELDS:
            family = GaugeMetricFamily(name, help_text)
            family.add_metric([], float(last[key]))
            yield family
        count = downtime.get("count")
        total = GaugeMetricFamily("unidash_downtime_recorded",
                                  "Downtimes the scheduler has recorded since its status file was created.")
        total.add_metric([], float(count) if isinstance(count, int) else 1.0)
        yield total
        # The same window as text in the stack's own time zone, for the alert
        # to quote. One series at a time: it changes only when the stack was down.
        info = GaugeMetricFamily("unidash_downtime_last_info",
                                 "Always 1; the last downtime in local time is in the labels.",
                                 labels=["start", "end"])
        info.add_metric([str(last.get("start_local") or "")[:40], str(last.get("end_local") or "")[:40]], 1.0)
        yield info


if OPS_STATUS_FILE:
    REGISTRY.register(OpsStatusCollector(OPS_STATUS_FILE))


class DatabaseCollector:
    """Whether the API has its database, per scrape.

    Without it, a Postgres outage showed only as the dashboard's "degraded"
    banner - a thing someone has to be looking at. `available()` is one
    `SELECT 1`, and fails instantly while the connection circuit is open, so a
    scrape during an outage costs nothing.
    """

    def collect(self):
        from .db import db

        configured = GaugeMetricFamily(
            "unidash_database_configured", "1 when the API has a database URL at all.")
        configured.add_metric([], 1.0 if db.configured else 0.0)
        yield configured
        up = GaugeMetricFamily(
            "unidash_database_up",
            "1 when the API can query its database; 0 means degraded, read-only from the mirror.")
        is_up = db.configured and db.available()
        up.add_metric([], 1.0 if is_up else 0.0)
        yield up
        if not is_up:
            return
        # What it is doing, for the UniDashDatabase* rules (db.metrics: one
        # query of views Postgres keeps in memory). Nothing at all when it is
        # down, rather than zeros a rule could read as "no connections".
        figures = db.metrics()
        if not figures:
            return
        for key, name, help_text in (
            ("size_bytes", "unidash_database_size_bytes", "Size of the UniDash database on disk."),
            ("connections", "unidash_database_connections", "Sessions connected to the UniDash database."),
            ("max_connections", "unidash_database_max_connections", "The server's max_connections."),
            ("oldest_transaction_seconds", "unidash_database_oldest_transaction_seconds",
             "Age of the oldest open transaction in the UniDash database the app role can see; 0 when none is open."),
        ):
            family = GaugeMetricFamily(name, help_text)
            family.add_metric([], float(figures[key]))
            yield family
        deadlocks = CounterMetricFamily("unidash_database_deadlocks",
                                        "Deadlocks Postgres has detected in the UniDash database.")
        deadlocks.add_metric([], float(figures["deadlocks"]))
        yield deadlocks


REGISTRY.register(DatabaseCollector())


class ThresholdCollector:
    """The line each scraped server is judged against, for the alert rules.

    `unidash_threshold{server_id, metric, level}`, in percent, one series per
    scraped row per metric per level - the row's effective thresholds
    (thresholds.py), read from the inventory on every scrape, so a change made
    in the dashboard reaches the rules at the next scrape with nothing to
    reload. HighCPU*, HighMemory* and DiskFull* join on it by server_id and
    fall back to the old fixed lines for a server that has no series, so a
    scrape of this API that failed does not silence them.

    `server_id` and nothing else about the machine: the join is exact, and
    Prometheus adds the scrape's own job and instance, which name this API
    rather than the server. An inventory that cannot be read publishes
    nothing - the rules' fallback is for exactly that - rather than failing
    the whole scrape and taking every other metric here with it.

    `rows` is where the inventory comes from, for the tests; by default the
    API's own store, looked up at scrape time because it is built at start-up.
    """

    def __init__(self, rows=None):
        self._rows = rows

    def _servers(self):
        if self._rows is not None:
            return self._rows()
        from .api.deps import store

        return store.list()

    def collect(self):
        family = GaugeMetricFamily(
            "unidash_threshold",
            "The percentage a server's CPU, memory or disk is judged against (warn: the alert rules' line).",
            labels=["server_id", "metric", "level"],
        )
        try:
            servers = [s for s in self._servers() if s.scraped]
        except Exception as err:
            log.warning("thresholds not published: the inventory is unreadable (%s)", err)
            servers = []
        for server in servers:
            for metric, levels in server.effective_thresholds.items():
                for level, value in levels.items():
                    family.add_metric([server.id, metric, level], float(value))
        yield family


REGISTRY.register(ThresholdCollector())


class WatcherCollector:
    """When each outside watcher last announced, per scrape.

    An outside watcher is a monitored machine whose agent also checks,
    from outside the stack, that UniDash answers - and tells Cliq when it
    does not, which is the one outage the stack cannot report itself
    (agent/README.md, --watch-webhook). This is how the stack knows its
    watchers are still there: OutsideWatcherSilent fires when one that was
    heard this week has gone quiet, and the admin panel's Monitoring stack
    tab lists them.

    Read from the inventory row (Server.watcher_seen, stamped by the
    announcement) through `source`, which agent.configure sets to the
    store's list - this module is imported long before there is a store.
    """

    def __init__(self):
        self.source = None

    def collect(self):
        family = GaugeMetricFamily(
            "unidash_outside_watcher_seen_timestamp_seconds",
            "When this machine's agent last announced as an outside watcher, Unix time.",
            labels=["server_id", "server_name"],
        )
        if self.source is not None:
            try:
                rows = self.source()
            except Exception:
                # An unreadable inventory is /api/health's news, not this
                # scrape's; the rest of the metrics still go out.
                rows = []
            for row in rows:
                if row.watcher_seen is not None:
                    family.add_metric([row.id, row.name], row.watcher_seen.timestamp())
        yield family


WATCHERS = WatcherCollector()
REGISTRY.register(WATCHERS)


def render_metrics() -> tuple[bytes, str]:
    """The exposition payload and its content type."""
    _refresh_process_gauges()
    return generate_latest(REGISTRY), CONTENT_TYPE_LATEST


# ---------------------------------------------------------------------------
# System and process readings
# ---------------------------------------------------------------------------

_started_at = time.time()
_process = None

#: The standard name, so one rule (UniDashServiceRestarting) counts restarts
#: of the API, Prometheus, Alertmanager and the web front alike. Set from the
#: wall clock at import, not from /proc the way prometheus_client's process
#: collector would: under Docker Desktop the VM's boot time drifts back a
#: second every few hours, and a start time derived from it "changes" with
#: it, which the rule would count as a restart.
PROCESS_START = Gauge(
    "process_start_time_seconds", "When this API process started, Unix time.", registry=REGISTRY
)
PROCESS_START.set(_started_at)


def _proc():
    global _process
    if _process is None:
        import psutil

        _process = psutil.Process(os.getpid())
        # The first call to cpu_percent() always returns 0.0 - it has nothing
        # to compare against yet - so prime it here and let the real readings
        # start from the second call.
        _process.cpu_percent(None)
    return _process


def process_snapshot() -> dict:
    try:
        p = _proc()
        with p.oneshot():
            return {
                "pid": p.pid,
                "cpu_percent": round(p.cpu_percent(None), 1),
                "resident_bytes": p.memory_info().rss,
                "threads": p.num_threads(),
                "uptime_seconds": round(time.time() - _started_at, 1),
            }
    except Exception as err:
        return {"error": str(err)}


def system_snapshot(data_path: Optional[str] = None) -> dict:
    try:
        import psutil

        disk = psutil.disk_usage(data_path or os.getcwd())
        return {
            "cpu_percent": round(psutil.cpu_percent(None), 1),
            "memory_percent": round(psutil.virtual_memory().percent, 1),
            "disk_percent": round(disk.percent, 1),
            "disk_free_bytes": disk.free,
            "cores": psutil.cpu_count(logical=True),
        }
    except Exception as err:
        return {"error": str(err)}


def _refresh_process_gauges() -> None:
    """Fill the process/host gauges at scrape time, not on a timer.

    Prometheus asks every 30s; a background thread updating them more often
    would burn CPU on a laptop to produce numbers nobody read.
    """
    proc = process_snapshot()
    if "error" not in proc:
        PROCESS_CPU.set(proc["cpu_percent"])
        PROCESS_RSS.set(proc["resident_bytes"])
        PROCESS_UPTIME.set(proc["uptime_seconds"])
    host = system_snapshot()
    if "error" not in host:
        HOST_CPU.set(host["cpu_percent"])
        HOST_MEMORY.set(host["memory_percent"])
        HOST_DISK.set(host["disk_percent"])


# ---------------------------------------------------------------------------
# Performance monitoring
# ---------------------------------------------------------------------------


@dataclass
class Sample:
    at: float
    method: str
    route: str
    status: int
    seconds: float
    request_id: str


class Performance:
    """The most recent requests, and what they say about each route.

    Deliberately a fixed ring rather than a growing list: this is a monitoring
    dashboard's own diagnostics, and diagnostics that leak memory are worse
    than none. The histogram in Prometheus is the long-term record; this
    answers the different question of what is slow *right now*.
    """

    def __init__(self, size: int = 500):
        self.size = size
        self._lock = Lock()
        self._samples: list[Sample] = []

    def record(self, sample: Sample) -> None:
        with self._lock:
            self._samples.append(sample)
            if len(self._samples) > self.size:
                del self._samples[: len(self._samples) - self.size]

    def snapshot(self, slowest: int = 8) -> dict:
        with self._lock:
            samples = list(self._samples)
        if not samples:
            return {"requests": 0, "routes": [], "slowest": [], "window_seconds": 0}

        by_route: dict[tuple[str, str], list[Sample]] = {}
        for s in samples:
            by_route.setdefault((s.method, s.route), []).append(s)

        routes = []
        for (method, route), rows in by_route.items():
            times = sorted(r.seconds for r in rows)
            routes.append(
                {
                    "method": method,
                    "route": route,
                    "count": len(rows),
                    "errors": sum(1 for r in rows if r.status >= 500),
                    "p50_ms": round(_percentile(times, 0.50) * 1000, 1),
                    "p95_ms": round(_percentile(times, 0.95) * 1000, 1),
                    "max_ms": round(times[-1] * 1000, 1),
                }
            )
        routes.sort(key=lambda r: r["p95_ms"], reverse=True)

        worst = sorted(samples, key=lambda s: s.seconds, reverse=True)[:slowest]
        return {
            "requests": len(samples),
            "window_seconds": round(samples[-1].at - samples[0].at, 1),
            "routes": routes,
            "slowest": [
                {
                    "method": s.method,
                    "route": s.route,
                    "status": s.status,
                    "ms": round(s.seconds * 1000, 1),
                    "request_id": s.request_id,
                    "at": s.at,
                }
                for s in worst
            ],
        }


def _percentile(sorted_values: list[float], q: float) -> float:
    """Nearest-rank, which needs no interpolation and no numpy."""
    if not sorted_values:
        return 0.0
    i = max(0, min(len(sorted_values) - 1, int(round(q * (len(sorted_values) - 1)))))
    return sorted_values[i]


performance = Performance(size=env_int("UNIDASH_PERF_SAMPLES", 500))


# ---------------------------------------------------------------------------
# The middleware
# ---------------------------------------------------------------------------


def route_of(request) -> str:
    """The route TEMPLATE, or a constant for anything unmatched.

    `request.scope["route"]` is only populated once the router has matched, so
    this must be read after the handler has run. An unmatched path collapses
    to one series rather than minting one per 404 - which is otherwise a free
    way for anyone on the network to fill the metrics store.
    """
    route = request.scope.get("route")
    path = getattr(route, "path", None)
    return path or "<unmatched>"


async def observability_middleware(request, call_next):
    incoming = request.headers.get(REQUEST_ID_HEADER, "").strip()
    # Accept a caller's id only if it looks like one. An unvalidated header
    # ends up in log lines and in a metrics label, and neither should take
    # arbitrary text from the network.
    request_id = incoming if _plausible_id(incoming) else uuid.uuid4().hex[:16]
    token = REQUEST_ID.set(request_id)
    started = time.perf_counter()
    IN_FLIGHT.inc()
    status = 500
    try:
        response = await call_next(request)
        status = response.status_code
        response.headers[REQUEST_ID_HEADER] = request_id
        return response
    except Exception:
        EXCEPTIONS.labels(route=route_of(request)).inc()
        raise
    finally:
        IN_FLIGHT.dec()
        seconds = time.perf_counter() - started
        route = route_of(request)
        method = request.method
        REQUESTS.labels(method=method, route=route, status=str(status)).inc()
        DURATION.labels(method=method, route=route).observe(seconds)
        performance.record(
            Sample(
                at=time.time(),
                method=method,
                route=route,
                status=status,
                seconds=seconds,
                request_id=request_id,
            )
        )
        if _access_log:
            log.info(
                "%s %s %s %.1fms",
                method,
                request.url.path,
                status,
                seconds * 1000,
                extra={
                    "http_method": method,
                    "http_route": route,
                    "http_status": status,
                    "duration_ms": round(seconds * 1000, 2),
                },
            )
        REQUEST_ID.reset(token)


_access_log = env_bool("UNIDASH_ACCESS_LOG", False)


def _plausible_id(value: str) -> bool:
    return bool(value) and len(value) <= 64 and all(c.isalnum() or c in "-_" for c in value)


# ---------------------------------------------------------------------------
# Who may read the metrics
# ---------------------------------------------------------------------------


#: The bucket every request whose origin cannot be established shares. One
#: bucket, deliberately: an attacker rotating a forged header then competes
#: with themselves instead of getting a fresh allowance each time.
UNTRUSTED_CLIENT = "untrusted-proxy-chain"


def client_key(request) -> str:
    """Who to hold responsible for this request.

    Every per-client control keys on this: the login throttle, the rate limit
    and the first-admin setup gate. They are only as sound as this value, and
    it used to be forgeable.

    nginx sets `X-Forwarded-For: $remote_addr` - the peer it is actually
    talking to, replacing anything the client sent - and uvicorn rewrites
    `request.client` from it. So in a correct deployment this header holds
    exactly one address and it is the truth.

    It previously used `$proxy_add_x_forwarded_for`, which APPENDS this hop to
    whatever arrived. uvicorn trusts the leftmost entry, so a request carrying
    `X-Forwarded-For: 127.0.0.1` reached the application as loopback and every
    one of those controls believed it: the setup gate let a stranger claim the
    first admin, and rotating the forged value gave an unlimited supply of
    fresh login-failure counters.

    That is fixed in nginx, and this is the second lock. A comma means more
    than one hop is being claimed, which after that fix can only be a proxy
    nobody declared or a client forging one. Either way the value identifies
    nobody, so they all share one key.
    """
    forwarded = request.headers.get("x-forwarded-for", "")
    if "," in forwarded:
        return UNTRUSTED_CLIENT
    return (request.client.host if request.client else "") or "unknown"


def is_direct_loopback(request) -> bool:
    """A scrape straight from this machine, not one relayed by nginx.

    Both look like 127.0.0.1 to the app, because nginx proxies from loopback -
    so "client is loopback" alone would publish /api/metrics to the whole LAN
    through https://unidash/. A relayed request carries the forwarding headers
    nginx adds; a direct one does not. Prometheus scrapes 127.0.0.1:8000
    directly and so needs no credential.
    """
    host = (request.client.host if request.client else "") or ""
    if host not in ("127.0.0.1", "::1", "localhost"):
        return False
    forwarded = ("x-forwarded-for", "x-forwarded-proto", "x-real-ip", "forwarded")
    return not any(h in request.headers for h in forwarded)
