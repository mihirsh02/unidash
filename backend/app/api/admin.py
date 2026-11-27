"""The API's own observability: metrics, configuration, audit, database, performance.

Admin-only, every one of them (or a loopback scrape, for /api/metrics): each
is a map of the deployment - which routes are hot, what is configured, who
changed what, how the database is doing - and a map of a service is the first
thing anyone attacking it would like to have.
"""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status

from .. import DATA_DIR, auth, env_bool, env_str, settings
from .. import observability as obs
from ..auth import Principal, current_principal, require_admin
from ..db import db

router = APIRouter()


@router.get("/api/metrics")
def metrics(request: Request, principal: Principal | None = Depends(current_principal)):
    """This service's own metrics, for the Prometheus already on this box.

    Open to a scrape that arrives DIRECTLY on loopback, which is how
    Prometheus reaches it, and to a signed-in admin, which is how the
    dashboard reads it. Everything else is refused - request counts by route
    and process memory are a map of the service, and nginx relays from
    loopback too, so "the client is 127.0.0.1" on its own would have published
    this to the whole LAN through https://unidash/.
    """
    allowed = (
        obs.is_direct_loopback(request)
        or obs.metrics_token_ok(request.headers.get("authorization"))
        or (principal is not None and principal.is_admin)
    )
    if not allowed:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Metrics are for Prometheus (with its token), a local scrape, or an admin session",
        )
    payload, content_type = obs.render_metrics()
    return Response(content=payload, media_type=content_type)


@router.get("/api/config")
def configuration(_: Principal | None = Depends(require_admin)):
    """What this deployment is actually running with, and what is wrong with it.

    Admin-only, and secrets are redacted to a length and their last four
    characters - enough to tell two keys apart when comparing against a
    password manager, not enough to use. The point is the question an operator
    asks after every deploy: did my change take? A variable set in the wrong
    file, or misspelled, used to look exactly like one that was never set.
    """
    found = settings.problems(users_configured=auth.config.enabled)
    effective = settings.effective()
    return {
        "settings": [vars(e) for e in effective],
        "unknown": settings.unknown_variables(),
        "problems": [vars(p) for p in found],
        "counts": {
            "total": len(settings.REGISTRY),
            "set": sum(1 for e in effective if e.set_in_env),
            "errors": sum(1 for p in found if p.level == "error"),
            "warnings": sum(1 for p in found if p.level == "warning"),
        },
    }


@router.get("/api/audit")
def audit_log(
    _: Principal | None = Depends(require_admin),
    limit: int = Query(100, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    action: str | None = Query(None, max_length=200),
    actor: str | None = Query(None, max_length=64),
    since: datetime | None = Query(None),
):
    """Read the audit trail.

    Every privileged change has been written to `audit_log` since the database
    arrived - who did it, to what, and when - and until now nothing could read
    it back. An audit trail that cannot be read is a compliance artifact, not
    a tool: the one moment anybody wants it is while working out what happened,
    and "open a psql session" is not an answer at that moment.

    Newest first, paged, admin-only. `action` and `actor` are exact matches,
    which is what you want when following one account or one kind of event;
    an `action` ending in `*` is a family instead (`user.*` for every account
    change), and several comma-separated are any of them. `since` (ISO 8601; UTC when it names no zone) keeps rows at or
    after it - the viewer's "last 24 hours". Every value is passed as a
    parameter, never interpolated. Rows older than
    UNIDASH_AUDIT_RETENTION_DAYS are gone - see _prune_audit_forever in main.

    `actions` is every action name the log holds, for the viewer's filter:
    read from the rows rather than kept as a list here, so a new kind of
    event is offered the first time one is written.
    """
    # Composed with psycopg's sql module rather than as a string: every piece
    # of the query text is a sql.SQL written here, so a caller's value can
    # only ever arrive as a placeholder's parameter, never as SQL - and a
    # later edit cannot change that by accident, as it could an f-string.
    from psycopg import sql

    where, params = [], []
    # Several, comma-separated, are any of them: the viewer's categories
    # ("user.*,users.*,login.*" is every account event).
    matches = []
    for name in filter(None, (a.strip() for a in (action or "").split(","))):
        if name.endswith("*"):
            # LIKE's own wildcards in the name are taken literally.
            matches.append(sql.SQL("action LIKE %s"))
            params.append(name[:-1].replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%")
        else:
            matches.append(sql.SQL("action = %s"))
            params.append(name)
    if matches:
        where.append(sql.SQL("({})").format(sql.SQL(" OR ").join(matches)))
    if since is not None:
        where.append(sql.SQL("at >= %s"))
        params.append(since if since.tzinfo else since.replace(tzinfo=timezone.utc))
    if actor:
        where.append(sql.SQL("actor = %s"))
        params.append(actor)
    clause = sql.SQL("WHERE {}").format(sql.SQL(" AND ").join(where)) if where else sql.SQL("")

    try:
        total = db.query(sql.SQL("SELECT count(*) FROM audit_log {}").format(clause), tuple(params))[0][0]
        rows = db.query(
            sql.SQL(
                "SELECT id, at, actor, action, subject, detail FROM audit_log {} "
                "ORDER BY at DESC, id DESC LIMIT %s OFFSET %s"
            ).format(clause),
            tuple(params) + (limit, offset),
        )
        actions = [r[0] for r in db.query("SELECT DISTINCT action FROM audit_log ORDER BY action")]
    except Exception as err:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"The audit log is unreadable: {err}",
        ) from None

    return {
        "total": total,
        "limit": limit,
        "offset": offset,
        "actions": actions,
        "entries": [
            {
                "id": row[0],
                "at": row[1].isoformat() if row[1] else None,
                "actor": row[2],
                "action": row[3],
                "subject": row[4],
                "detail": row[5],
            }
            for row in rows
        ],
    }


@router.get("/api/database")
def database(_: Principal | None = Depends(require_admin)):
    """The database's own vital signs, for the monitoring stack.

    Admin-only for the same reason /api/performance is: connection counts,
    transaction rates and table sizes are a map of the deployment.

    Reachability is timed here rather than taken from the stats query, so a
    database that is up but slow is visible as latency instead of hiding
    behind a successful read.
    """
    reachable, latency_ms = db.ping()
    return {
        "configured": db.configured,
        "reachable": reachable,
        "latency_ms": latency_ms,
        "error": None if reachable else db.last_error,
        "stats": db.stats() if reachable else {},
    }


@router.get("/api/backups")
def backups(_: Principal | None = Depends(require_admin)):
    """The backup scheduler's status, for the Backups block of the admin panel's
    Monitoring stack tab (src/components/StackPanel.jsx).

    The same file the metrics come from (observability.OpsStatusCollector),
    handed over whole: when the last backup ran and how big it was, whether
    it holds Prometheus's history and Alertmanager's silences, when the next
    is due, the weekly drill, the monthly restore rehearsal (each with the
    reason for its last failure), and the downtime the scheduler has seen.
    `configured` says whether this API was told where the file is at all -
    a checkout without the scheduler has nothing to report and should say
    that rather than "no backups". Admin-only like its neighbours: backup
    times and sizes are a map of the deployment.
    """
    status_doc = obs.ops_status()
    return {
        "configured": bool(obs.OPS_STATUS_FILE),
        "present": status_doc is not None,
        "started": (status_doc or {}).get("started"),
        "heartbeat": (status_doc or {}).get("heartbeat"),
        "jobs": (status_doc or {}).get("jobs") or {},
        "downtime": (status_doc or {}).get("downtime"),
    }


@router.get("/api/performance")
def performance(_: Principal | None = Depends(require_admin)):
    """What is slow right now, from the ring of recent requests.

    Different question from the Prometheus histogram, which covers all of
    time: this one says which route regressed in the last few hundred
    requests, and names the slowest of them by correlation id so the log can
    be searched for exactly that request.
    """
    return {
        "window": obs.performance.snapshot(),
        "in_flight": obs.IN_FLIGHT._value.get(),
        "process": obs.process_snapshot(),
        "system": obs.system_snapshot(str(DATA_DIR)),
        "log_format": env_str("UNIDASH_LOG_FORMAT", "text"),
        "access_log": env_bool("UNIDASH_ACCESS_LOG", False),
    }
