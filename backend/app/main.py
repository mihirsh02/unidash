"""UniDash backend — the composition root.

The routes live in `app.api`, one module per group (system, session, domains,
servers, accounts, admin), beside the routers that were always their own
modules (agent, scan, prom, notify). This file is what puts them on one
application: configuration, the startup checks, the background timers, the
FastAPI instance with its middleware and exception handlers, and the
`include_router` calls. It is the one module allowed to know about all of the
others, and nothing in `app.api` imports it back.

Metrics mostly do not flow through here: the dashboard queries Prometheus
through `/api/prom/*` (prom.py), which scopes every answer to what the caller
may see. Storage is two halves - PostgreSQL for accounts, domains, settings and
the audit log, a JSON document for the inventory - and the stores for both are
held in `app.api.deps` and re-exported here under their old names, so
`main.store` in a test is the object every route uses. They are built in
`startup()`, not at import (see deps).

Writes are authenticated (see app.auth) because they rewrite Prometheus'
service-discovery document: an open write path lets anyone who can reach the
dashboard start or stop monitoring machines. With no users configured writes
are refused unless UNIDASH_ALLOW_ANONYMOUS_WRITES says a local checkout is
meant to be open. Reads need a session too unless UNIDASH_PROTECT_READS=0.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from contextlib import asynccontextmanager
from datetime import timedelta
from typing import Optional

from fastapi import FastAPI, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from starlette.middleware.gzip import DEFAULT_EXCLUDED_CONTENT_TYPES

from . import acks, activity, agent, auth, cliq_channels, device_events, digest, env_float, env_int, handled, incidents, maintenance, monthly, prom, ratelimit, reconcile, scan, settings
from . import observability as obs
from .api import accounts, admin, admin_panel, client_errors, domains, events, servers, session, system
from .api import activity as activity_api
from .api.deps import DATA_FILE, DOMAINS_FILE, TARGETS_FILE, APP_VERSION, build_stores, domain_store, store  # noqa: F401 - re-exported
from .api.session import SETUP_ALLOW_REMOTE
from .db import Database, Unavailable, db
from .domains import mirrored_rows as mirrored_domain_rows
from .models import TRASH_TTL_DAYS
from .store import UnreadableDocument
from .notify import router as notify_router

log = logging.getLogger("unidash")


def restore_from_mirrors() -> None:
    """Refill an EMPTY cluster from the mirrors: the inventory, domains, accounts, then grants.

    MIRROR FIRST, then the legacy file. Both only fire on an EMPTY table, so
    either way this is recovery and never a routine overwrite - but the order
    between them matters and the obvious one is wrong. The mirror is rewritten
    on every change, so it is always at least as new as the pre-database JSON;
    importing the legacy file first leaves the table non-empty and the fresher
    copy is never read. That is not hypothetical: it restored one domain out
    of four, because domains.json had not been written since before they
    existed. Grants last: one can only name a domain that exists by then.

    Run once at startup (see startup), and again after every reconnection
    (db.add_restore_hook) - a cluster that comes back empty while the API is
    running must be refilled too, or the domain sweep reads its empty table as
    "every domain deleted".

    Every step survives a database that is not there, because at startup that
    is exactly the outage degraded mode is for: each one reads through the
    mirror or catches the failure, and this function must never be the reason
    the API cannot start.

    The stores are looked up on every call rather than bound once, so a test
    that replaces `auth.config` restores into the store it put there.
    """
    for step in (
        # The inventory's own rule, mirror first and then servers.json, is in
        # ServerStore.restore. It also runs when the store is built, which is
        # before this at startup; here it is for the reconnection.
        lambda: store.restore(),
        lambda: domain_store.restore_from_mirror() or domain_store.import_legacy(),
        lambda: auth.restore_accounts(auth.config),
        lambda: auth.config.store.restore_grants_from_mirror(),
        # Planned maintenance is configuration somebody typed, like a domain;
        # acknowledgements are not restored - they end with their alert.
        lambda: maintenance.maintenance_store.restore_from_mirror(),
    ):
        try:
            step()
        except Exception as err:
            log.warning("a restore from the mirror was skipped: %s", err)


# Registering the hook is the one piece of recovery done at import: it is a
# list append with no effect outside the process, and it has to be in place
# before the first connection can count as a reconnection. The restores
# themselves run in startup().
db.add_restore_hook(restore_from_mirrors)


def _startup_checks() -> None:
    """Say, once, what is configured in a way that will bite later.

    The rules live in app/settings.py, which also knows every setting this
    service reads - so this now catches a *misspelled* variable too, which no
    amount of per-variable care ever could: `UNIDASH_SECRET_KY` used to do
    nothing, in silence, forever.

    None of it stops the server. Each problem is a deployment that works today
    and goes wrong quietly - sessions that vanish on restart, a token a script
    can brute-force, a cookie sent over plain HTTP. Warnings at startup are
    where an operator reading the log after a deploy will see them; a 500 at
    3am is not.
    """
    settings.report(log, users_configured=auth.config.enabled)
    if SETUP_ALLOW_REMOTE and auth.config.store.is_empty():
        log.warning(
            "UNIDASH_SETUP_ALLOW_REMOTE is on and there are no accounts yet: "
            "anyone who can reach this API can claim the administrator account. "
            "Turn it off once you have signed in."
        )


def startup() -> None:
    """Everything the API does once before it serves: schema, restores, checks.

    All of this used to happen at import - the schema check and the account
    restore inside `import app.auth`, the other restores and the startup
    checks at the top of this module - so importing the application for a
    test, a CLI or a linter dialled the database and could write to it. It is
    called from `lifespan` now, before the timers start and before the first
    request, which is the same moment in a real start: uvicorn imports this
    module and runs the lifespan straight after.

    The order is the one restore_from_mirrors explains - the schema, then
    domains, accounts and grants - and it comes before the domain sweep's
    first pass, so an empty cluster is refilled before the sweep can read it.
    Nothing here raises: every step survives a database that is not there,
    because that is the outage degraded mode is for.

    The sign-outs held through an outage are read back from their file first
    (auth.load_held_signouts), so the recovery timer writes them into the
    database as soon as it answers and no ended session revives meanwhile.
    Then the schema, and only then the stores (app.api.deps): the inventory
    is a table now, so building its store - which imports the old
    servers.json into an empty table and rewrites the file_sd document from
    the result - needs the table to be there.
    """
    auth.load_held_signouts()
    db.ensure_schema()
    try:
        build_stores()
    except Exception:
        # An unreadable inventory. Not a reason to refuse to start: the store
        # is tried again on first use, and each request that needs it answers
        # 503 saying why (_unreadable_store) instead of the API not being there.
        log.exception("the inventory could not be loaded at start-up")
    restore_from_mirrors()
    auth.describe(auth.config)
    _startup_checks()


# ---------------------------------------------------------------------------
# The background timers
# ---------------------------------------------------------------------------
# The threads below run for the life of the app, all on the same pattern: a loop
# that does one pass, logs and survives a failure, and waits on the stop event
# so it ends with the server. Started in `lifespan`, never at import.


def _empty_trash_forever(stop: threading.Event) -> None:
    """Delete trashed servers once their clock runs out.

    Once at startup - so a restart never resurrects something that should
    have gone - then hourly until the app shuts down. A thread rather than a
    request hook: the purge must happen whether or not anyone opens the
    dashboard that week.
    """
    while not stop.is_set():
        try:
            gone = store.purge_trash(timedelta(days=TRASH_TTL_DAYS))
            if gone:
                log.info("trash emptied: %s", ", ".join(gone))
        except Exception:
            log.exception("trash purge failed")
        stop.wait(3600)


#: How often to look for servers whose domain has been deleted underneath
#: them. Slow on purpose: this recovers from a crash, not a routine event, and
#: the first pass happens at startup, when one has just occurred.
DOMAIN_SWEEP_SECONDS = env_float("UNIDASH_DOMAIN_SWEEP_SECONDS", 60.0)


def _mirrored_domain_ids() -> set[str]:
    """The domain ids the mirror holds - the last list the database confirmed."""
    return {str(r["id"]) for r in mirrored_domain_rows() if isinstance(r, dict) and r.get("id")}


def sweep_domains_once() -> list[str]:
    """One pass of the sweep. Returns the names of the servers it unassigned.

    Skipped entirely while the database is unreachable. In degraded mode the
    domain list is whatever the mirror last held, and treating a domain as
    deleted because the database is down would unassign the whole fleet.

    And refused when the table is EMPTY but the mirror still lists domains.
    That is not "every domain was deleted" - a delete rewrites the mirror, so
    the two would agree - it is a cluster that came back without its data,
    and the pending restore (run just before, below) has not refilled it.
    Sweeping then would unassign every server, and the assignments exist
    nowhere else.
    """
    if not db.available():
        return []
    # A reconnection's restores first, so an empty cluster is refilled before
    # it can be read as an empty domain list.
    db.run_pending_restores()
    known = {d.id for d in domain_store.list()}
    if not known:
        mirrored = _mirrored_domain_ids()
        if mirrored:
            log.error(
                "the domain sweep did nothing: the domains table is empty but the mirror "
                "still lists %d domain(s) (%s). That is a database that lost its data, not "
                "a deletion; servers keep their domains until it is restored.",
                len(mirrored),
                ", ".join(sorted(mirrored)),
            )
            return []
    return store.unassign_unknown_domains(known)


def _sweep_domains_forever(stop: threading.Event) -> None:
    """Unassign servers whose domain has gone, for as long as the app runs.

    Cheap - one read of the domain ids, one of the inventory, and a write only
    when something is actually wrong - so it can afford to be dull. The rules
    for when it holds back are in sweep_domains_once.
    """
    while True:
        try:
            healed = sweep_domains_once()
            if healed:
                log.warning(
                    "unassigned %d server(s) from domains that no longer exist: %s",
                    len(healed),
                    ", ".join(healed),
                )
        except Exception:
            log.warning("the domain sweep failed; it will try again", exc_info=True)
        if stop.wait(DOMAIN_SWEEP_SECONDS):
            return


#: How often to look for a reconnection whose restores have not run, or a
#: sign-out held in memory while the database was down. Short, because until
#: the restores run an empty users table shows the setup screen; cheap,
#: because on a healthy database a pass is two attribute reads and no query.
RECOVERY_CHECK_SECONDS = env_float("UNIDASH_RECOVERY_CHECK_SECONDS", 5.0)


def recover_once(database: Optional[Database] = None) -> bool:
    """One pass of the recovery timer. True if the mirror restores ran.

    The restores used to run only from the domain sweep, on its 60-second
    clock: for up to a minute after Postgres came back empty, the users table
    was empty and the dashboard offered its setup screen (to loopback callers
    only, but still). This runs them within RECOVERY_CHECK_SECONDS of the
    reconnection being noticed instead. The sweep still calls them first as
    well, which is what keeps its own guard in order; run_pending_restores
    runs the hooks once per reconnection however many callers ask.

    Never from db.connection() itself - see run_pending_restores for the
    lock-ordering reason. From here the restores take the stores' locks with
    nothing else held, the same as from the sweep.

    Quiet when there is nothing to do: no query at all unless a restore is
    pending, the last connection attempt failed, or a sign-out is being held.
    Only then does it ask the database whether it is there - which is what
    notices the database coming back when no request happens to - and, if it
    is, runs the restores and writes the held sign-outs into it
    (auth.flush_revocations). A connection that dropped silently is noticed
    by the next request that needs it, and its restores run on the next pass.
    """
    database = database or db
    if not database.configured:
        return False
    held = auth.pending_revocations()
    if not (database.restore_pending or database.last_error or held):
        return False
    if not database.available():
        return False
    ran = database.run_pending_restores()
    if held:
        auth.flush_revocations()
    return ran


def _recover_forever(stop: threading.Event) -> None:
    """Run recover_once on its short clock for as long as the app runs."""
    while True:
        try:
            recover_once()
        except Exception:
            log.warning("the recovery check failed; it will try again", exc_info=True)
        if stop.wait(RECOVERY_CHECK_SECONDS):
            return


#: The most audit history the log may hold: 30 days, by the owner's decision
#: (2026-09-27; it was 90). The log is a record of who changed what recently,
#: not an archive - the nightly backups keep older copies of the database.
AUDIT_RETENTION_MAX_DAYS = 30


def audit_retention_days(value: int) -> int:
    """The retention actually used: the setting, held to 1..30 days.

    A value over the limit is held to it, and so is 0, which used to mean
    "keep everything": the limit is a promise about the log, and a setting
    must not be able to switch it off. settings.py warns about either at start.
    """
    return AUDIT_RETENTION_MAX_DAYS if value <= 0 else min(value, AUDIT_RETENTION_MAX_DAYS)


#: Days of audit history to keep - see audit_retention_days.
AUDIT_RETENTION_DAYS = audit_retention_days(env_int("UNIDASH_AUDIT_RETENTION_DAYS", AUDIT_RETENTION_MAX_DAYS))


def _prune_audit_forever(stop: threading.Event) -> None:
    """Delete audit rows past the retention window, daily.

    Once at startup and then every 24 hours, on the same pattern as the trash
    timer: a thread, not a request hook, because the table must be trimmed
    whether or not anyone opens the dashboard. Skipped while the database is
    unreachable - there is nothing to delete from - and a failure is logged
    and survived, like every other timer here.

    What went is logged at INFO with the count, and a pruning pass is itself
    written to the audit log: the log should say when it was trimmed, by
    what rule, or a gap in it reads as a gap in the record.
    """
    while not stop.is_set():
        try:
            if AUDIT_RETENTION_DAYS > 0 and db.available():
                gone = db.prune_audit(AUDIT_RETENTION_DAYS)
                if gone:
                    log.info("audit log: %d row(s) older than %d days deleted", gone, AUDIT_RETENTION_DAYS)
                    db.audit("audit.pruned", actor="retention", subject=None,
                             rows=gone, retention_days=AUDIT_RETENTION_DAYS)
        except Exception:
            log.warning("the audit prune failed; it will try again tomorrow", exc_info=True)
        # The network devices' traps and syslog, on the same clock and the
        # same 30-day rule. The events receiver prunes them too, as the
        # table's writer; this is so a receiver that has been stopped does not
        # leave month-old rows readable for good (device_events.py).
        try:
            if db.available():
                gone = device_events.prune()
                if gone:
                    log.info("device events: %d row(s) older than %d days deleted",
                             gone, device_events.RETENTION_DAYS)
        except Exception:
            log.warning("the device events prune failed; it will try again tomorrow", exc_info=True)
        stop.wait(86400)


@asynccontextmanager
async def lifespan(_: FastAPI):
    # More threads for sync routes than AnyIO's default 40. Every route here
    # is sync, and a Prometheus that is slow to answer holds one thread per
    # waiting request for up to prom.TIMEOUT; with 40 in total a handful of
    # open dashboards could leave sign-in and agent announcements queueing
    # behind them. prom.py also caps its own share (PROM_CONCURRENCY).
    import anyio.to_thread

    anyio.to_thread.current_default_thread_limiter().total_tokens = 100
    # The schema, the restores and the startup checks, before any timer can
    # read an empty table and before the first request. See startup().
    startup()
    # Started with the app, not at import: importing the module (tests, the
    # auth CLI) must not start timers, and the thread stops with the server.
    stop = threading.Event()
    timers = (
        ("unidash-trash", _empty_trash_forever, (stop,)),
        # Fold hand-added duplicates of a machine back into its row, from the
        # hostname it reports - see reconcile.py.
        ("unidash-reconcile", reconcile.forever, (store, prom.query, stop)),
        # Heal the one disagreement the two stores can have: a server pointing
        # at a domain that no longer exists, left by a process that died
        # between the two writes of a domain delete. Runs once at startup -
        # which is exactly when a crash is being recovered from - and then on
        # a slow clock.
        ("unidash-domains", _sweep_domains_forever, (stop,)),
        # Trim the audit log to its retention window - the one table that used
        # to grow forever. See _prune_audit_forever.
        ("unidash-audit", _prune_audit_forever, (stop,)),
        # Restores after a reconnection, and sign-outs held while the database
        # was down, within seconds rather than on the sweep's minute. See
        # recover_once.
        ("unidash-recovery", _recover_forever, (stop,)),
        # Keep an Alertmanager silence behind every open maintenance window,
        # and none behind a closed one - see maintenance.py.
        ("unidash-maintenance", maintenance.forever, (stop,)),
        # Drop acknowledgements of alerts that have stopped firing - see acks.py.
        ("unidash-acks", acks.prune_forever, (stop,)),
        ("unidash-alert-events", handled.prune_forever, (stop,)),
        # The Monday-morning Cliq card about the week gone - see digest.py.
        # Returns at once when UNIDASH_DIGEST=0.
        ("unidash-digest", digest.forever, (stop,)),
        # The Cliq card on the 1st about the month gone - see monthly.py.
        # Returns at once when UNIDASH_MONTHLY_REPORT=0.
        ("unidash-monthly-report", monthly.forever, (stop,)),
        ("unidash-availability-days", monthly.record_forever, (stop,)),
        # Move server activity past its 30 days out of the database into the
        # gzip archives admins download - see activity.py.
        ("unidash-activity-archive", activity.archive_forever, (stop,)),
    )
    for name, target, args in timers:
        threading.Thread(target=target, args=args, name=name, daemon=True).start()
    yield
    stop.set()


# ---------------------------------------------------------------------------
# The application
# ---------------------------------------------------------------------------

app = FastAPI(
    title="UniDash API",
    version=APP_VERSION,
    description="Server inventory for the UniDash monitoring dashboard.",
    lifespan=lifespan,
)

# Compress anything over half a kilobyte when the browser asks. The batched
# metric answers, the target list and the inventory are JSON, which gzips to
# a quarter of its size or less; below 500 bytes the headers cost more than
# they save. Added first, so it runs innermost: CORS wraps it and the
# compressed response still carries the CORS headers.
# Installers and archive tars are compressed already (or not worth it at
# 9 MB a time): passed through as they are.
app.add_middleware(GZipMiddleware, minimum_size=500, exclude_content_types=(
    *DEFAULT_EXCLUDED_CONTENT_TYPES, "application/octet-stream", "application/x-tar", "application/gzip"))


@app.exception_handler(RequestValidationError)
async def _validation_error(request: Request, exc: RequestValidationError):
    """422s that say what was wrong without repeating what was sent.

    Pydantic v2 puts the rejected value in `input` on every error, and `ctx`
    can carry it too. That is a good default for a public API of harmless
    fields and a bad one here: the password fields validate through this path,
    so a refused password came back in the response body - and from there into
    any proxy log or error tracker that records bodies. `tests/test_security.py`
    caught exactly that.

    The location and the message are what a caller needs to fix a request; the
    value is something they already have.
    """
    cleaned = [
        {"type": error.get("type"), "loc": error.get("loc"), "msg": error.get("msg")}
        for error in exc.errors()
    ]
    return JSONResponse(status_code=422, content={"detail": cleaned})


@app.exception_handler(UnreadableDocument)
async def _unreadable_store(request: Request, exc: UnreadableDocument):
    """A corrupt JSON document on disk is a 503, not a 500.

    store.read_json lets a malformed inventory raise on purpose, so that the
    next write cannot overwrite real data with an empty document. The cost was
    that every route then returned an unexplained 500 and the operator had to
    read the log to find out why. This keeps the refusal and explains it: the
    service is unavailable, the data is intact, and a human has to look at the
    file.

    Only for a document read from this disk (store.UnreadableDocument). It
    used to catch every JSONDecodeError, so a proxy answering in Prometheus'
    place with an HTML page told the operator to restore the inventory from
    backup. Upstream answers are prom.py's to report now, as a 502.
    """
    log.error("a stored document is unreadable: %s", exc)
    return JSONResponse(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        content={
            "detail": (
                "A stored document is unreadable, so the inventory cannot be "
                "served. It has deliberately NOT been overwritten - restore it "
                "from the backups directory and restart. See the service log."
            )
        },
    )


@app.exception_handler(Unavailable)
async def _inventory_unavailable(request: Request, exc: Unavailable):
    """Something that needs the database while it is down: a 503 that says so.

    The routes check first (api/servers.require_database), so this is for
    what gets past them - an agent's announcement (its key, its code, the
    inventory row), or an outage that began between the check and the
    write. Reads never land here: they carry on from the mirrors.
    """
    log.warning("refused while the database is unreachable: %s", exc)
    return JSONResponse(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        content={"detail": "The database is unreachable, so this cannot be changed right now. "
                           "Everything is still readable; try again once it is back."},
    )


@app.exception_handler(json.JSONDecodeError)
async def _unparseable_text(request: Request, exc: json.JSONDecodeError):
    """Any other text that failed to parse: an upstream answer, never local data.

    Every local document goes through store.read_json, which raises the
    subclass above. What is left is something another service sent - a bug
    in whichever caller did not check - and it is reported as that, a 502,
    rather than as a corrupt inventory that needs restoring.
    """
    log.error("an upstream answer was not JSON during %s %s: %s", request.method, request.url.path, exc)
    return JSONResponse(
        status_code=status.HTTP_502_BAD_GATEWAY,
        content={"detail": "A service UniDash depends on answered with something that is not JSON. "
                           "The stored data is not affected. See the service log."},
    )


def _is_database_down(exc: BaseException) -> bool:
    try:
        import psycopg
    except ImportError:  # pragma: no cover - the API boots without it
        return False
    return isinstance(exc, psycopg.OperationalError)


@app.exception_handler(Exception)
async def _unhandled(request: Request, exc: Exception):
    """A database that went away mid-request is a 503 that says so.

    db.py promises degraded mode - reads from the mirror, writes refused -
    but a write that reached Postgres after it died used to surface as a
    bare 500, which reads as a bug in UniDash rather than an outage of its
    database. Everything else stays a 500, logged with its traceback.
    """
    if _is_database_down(exc):
        log.error("database unavailable during %s %s: %s", request.method, request.url.path, exc)
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={"detail": "The account database is unavailable; changes cannot be saved right now. Try again shortly."},
        )
    log.exception("unhandled error in %s %s", request.method, request.url.path)
    return JSONResponse(status_code=500, content={"detail": "Internal server error"})


# The rate limiter sits inside the observability middleware and outside the
# routes: a refused request should still get a correlation id and still be
# counted in the metrics - a 429 nobody can see is how you find out about a
# limit by being told the API is broken - but it must return before the route
# does any work, which is the entire point of refusing it.
app.middleware("http")(ratelimit.middleware)

# Added last of the three, which in Starlette means it runs FIRST and wraps
# the others: a correlation id has to exist before anything else can log
# under it, and the timer has to include the work gzip and CORS do.
app.middleware("http")(obs.observability_middleware)
obs.configure_logging()
obs.BUILD.labels(version=app.version).set(1)


def _cors_origins() -> list[str]:
    """Explicit origins only.

    The dev server runs on :5173 and proxies /api here, so same-origin holds in
    development; behind nginx (deploy/compose/nginx.conf) it holds in production too,
    and this list is only for a deployment that serves the built assets from a
    different host. `*` is refused: with allow_credentials on, Starlette would
    reflect any Origin back, which is credentialed access from every site.
    """
    # Empty by default: the dashboard is served from the same origin as the
    # API, and the Vite dev server proxies /api, so nothing needs CORS. The old
    # default let a page on any machine's localhost:5173 make credentialed calls.
    raw = os.getenv("UNIDASH_CORS_ORIGINS", "")
    origins = [o.strip() for o in raw.split(",") if o.strip()]
    if "*" in origins:
        raise RuntimeError(
            "UNIDASH_CORS_ORIGINS must list origins explicitly; '*' with credentials "
            "would let any site call this API with the user's session"
        )
    return origins


app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ---------------------------------------------------------------------------
# The routes
# ---------------------------------------------------------------------------

# The dashboard's own API, in the order a reader meets it: is it up, who am I,
# what groups exist, what machines, what accounts, and how is the service doing.
app.include_router(system.router)
app.include_router(session.router)
app.include_router(domains.router)
app.include_router(servers.router)
app.include_router(accounts.router)
app.include_router(admin.router)
app.include_router(admin_panel.router)
app.include_router(cliq_channels.router)

# Errors from people's browsers, reported by the dashboard itself - see
# app/api/client_errors.py.
app.include_router(client_errors.router)

# Alertmanager -> Zoho Cliq relay. Not a browser route: it is called by
# Alertmanager and authenticated with its own shared token.
app.include_router(notify_router)

# The weekly digest's "send one now", for admins - see digest.py.
app.include_router(digest.router)

# The monthly availability report: its figures for the dashboard's workbook,
# and "send one now" for admins - see monthly.py.
app.include_router(monthly.router)

# Monitored machines announcing their own addresses. Also not a browser
# route, also its own token - see agent.py.
agent.configure(store)
app.include_router(agent.router)

# Looking for machines that run an exporter but were never added - see scan.py.
scan.configure(store)
app.include_router(scan.router)

# Several PromQL queries per request, fanned out here over the local link -
# see prom.py. The dashboard's panels use it instead of one request per metric.
app.include_router(prom.router)

# Silencing and acknowledging alerts, and planned maintenance - see
# incidents.py and maintenance.py.
app.include_router(incidents.router)
app.include_router(handled.router)
app.include_router(maintenance.router)

# What the network devices said about themselves - traps and syslog, written
# by the events receiver - for the device page's Events panel. See
# app/api/events.py.
app.include_router(events.router)

# Who signed in to a server and what they ran: written by the host agent with
# its own key, read by admins and the server's moderators - see app/api/activity.py.
app.include_router(activity_api.router)

