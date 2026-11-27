"""Liveness, version, defaults - what a probe or a fresh page asks first."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Response, status

from .. import DATA_DIR, prom, redact
from .. import observability as obs
from ..auth import Principal, current_principal
from ..db import db
from ..models import DEFAULT_PORTS
from . import deps
from .deps import APP_VERSION

router = APIRouter()


def _targets_writable() -> bool:
    # Indirection kept so a test can patch it here, where the route reads it.
    return deps.targets_writable()


@router.get("/api/health")
def health(
    response: Response,
    principal: Principal | None = Depends(current_principal),
):
    """Liveness plus the one thing this service must be able to do.

    Every write ends in rewriting the file_sd document, so a targets directory
    that is not writable - a permissions change, a full or unmounted volume -
    means the API is up and useless. 503 in that case, so a probe notices.

    Prometheus' readiness is reported but not fatal: the inventory API works
    without it, and a 503 here would make an orchestrator restart the wrong
    service. The path itself is not returned: it is a fact about the host's
    layout that an unauthenticated caller has no use for.
    """
    writable = _targets_writable()
    if not writable:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE

    # The inventory is deliberately allowed to raise when it is corrupt rather
    # than read as empty - see read_json in store.py, where treating a damaged
    # file as "no servers" would let the next write replace the real inventory
    # with an empty one. That is the right call, and it used to mean every
    # route including this one answered a bare 500, so a probe could not tell
    # a corrupt file from a dead service. Now this says which it is.
    inventory_error = None
    try:
        server_count = len(deps.store.list())
    except Exception as err:
        server_count = None
        inventory_error = f"{type(err).__name__}: {err}"
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE

    # Timed rather than asked - see Database.ping.
    db_ok, db_ms = db.ping()

    prom_ready = prom.ready()
    # "degraded" whenever something the dashboard needs is down - it used to
    # say "ok" with the database or Prometheus unreachable. The HTTP status
    # is still 200 for those two: the API keeps working without them (read-only
    # from the mirror; charts empty), and a 503 would get it restarted for
    # someone else's outage.
    healthy = writable and not inventory_error and prom_ready and (db_ok or not db.configured)
    payload = {
        "status": "ok" if healthy else "degraded",
        "version": APP_VERSION,
        "servers": server_count,
        "targets_writable": writable,
        "inventory_readable": inventory_error is None,
        "inventory_error": inventory_error,
        "prometheus": "ready" if prom_ready else "unreachable",
        "database": {
            "configured": db.configured,
            "reachable": db_ok,
            "latency_ms": db_ms,
            "error": None if db_ok else db.last_error,
        },
        "process": obs.process_snapshot(),
        "system": obs.system_snapshot(str(DATA_DIR)),
    }
    if principal is None:
        # `system` is this host's CPU, memory, disk and core count and
        # `process` is the API's own footprint. Both describe a real machine,
        # and neither is needed to answer "is the dashboard up", which is the
        # entire job of an unauthenticated health check.
        return redact.blank_health(payload)
    return payload


@router.get("/api/version")
def version():
    """The API's version, for the dashboard's footer and for a deploy check."""
    return {"version": APP_VERSION}


@router.get("/api/defaults")
def defaults():
    """Exporter port per OS, so the UI can prefill without hardcoding it too."""
    return {"ports": {kind.value: port for kind, port in DEFAULT_PORTS.items()}}
