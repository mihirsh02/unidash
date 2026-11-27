"""The admin panel's own routes: the stack's services, its storage, and backups.

Super Admin only (require_admin), like the rest of what belongs to neither
side: the audit log, the settings, the stack's health.

Services: what each long-running container of the stack is doing, read from
where each already says so - the API is answering this, the database answers
db.ping, Prometheus scrapes the rest (`up`), and the scheduler's heartbeat is
in its status file. A restart is a request the control service answers
(deploy/control.py, the one container with the Docker socket), which says it
is alive in app_state "control"; while it is not, restarts are refused here.

Storage: the database's size (db.stats), Prometheus's (its own tsdb metrics),
and the backups - the list the scheduler publishes in its status file, since
only the scheduler writes to the backups volume.

Backups: a request row in ops_requests - back up now, delete one run, delete
the failed runs - which the scheduler claims within seconds and answers in the
same row (deploy/scheduler.py, "Requests from the admin panel"). The newest
verified run is refused here as it is there: it is what a restore needs.
Old images and the build cache the same way, answered by the control service.

Agents: the machines whose UniDash agent is not the one this image ships, or
whose exporter is older than the one its installer pins - and only those
(`agents` says why the two are compared differently). Updating is by
hand (the installer run again on the machine), so this is a list to work
through, not a button.
"""

from __future__ import annotations

import re
import time
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Path, status

from .. import activity, agent
from .. import observability as obs
from .. import prom
from ..auth import Principal, require_admin, username_of
from ..db import db
from ..models import OSKind, ServerState
from ..store import ServerStore
from .deps import APP_VERSION, get_store

router = APIRouter()

#: A backup run's directory name (deploy/backup.py RUN_NAME) or a restore
#: snapshot's (deploy/scheduler.py SNAPSHOT_NAME). Checked before anything else.
RUN_NAME = re.compile(r"^(pre-restore-)?\d{4}-\d{2}-\d{2}T\d{6}Z$")

#: The stack's long-running services, and the Prometheus job that watches each
#: (None: known some other way). The order the panel lists them in.
SERVICES = (
    ("web", "unidash_web", "The dashboard and HTTPS, in front of everything."),
    ("api", None, "Inventory, accounts, alerts handling - what the dashboard asks."),
    ("postgres", None, "The database: every piece of UniDash's own data."),
    ("prometheus", "prometheus", "Collects and keeps the metrics, evaluates the alert rules."),
    ("alertmanager", "alertmanager", "Groups, silences and delivers alerts to Cliq."),
    ("snmp-exporter", "snmp_exporter", "Reads network devices over SNMP for Prometheus."),
    ("events", "unidash_events", "Receives traps and syslog from network devices."),
    ("scheduler", None, "Nightly backups, the weekly drill, the monthly rehearsal."),
    ("control", None, "Restarts the others and cleans up old images, when asked here."),
)

#: What may be restarted: every service but control itself (deploy/control.py
#: SERVICES, the same eight).
RESTARTABLE = tuple(name for name, _job, _about in SERVICES if name != "control")

#: The control service publishes every 30 s; older than this, it is not running.
CONTROL_STALE_SECONDS = 120

#: The requests the control service answers (deploy/control.py KINDS); the
#: scheduler answers the rest (deploy/scheduler.py REQUEST_KINDS).
CONTROL_KINDS = ("restart", "prune_images", "prune_build_cache")
SCHEDULER_KINDS = ("backup", "delete_backup", "delete_failed")

#: A request started this long ago and still unfinished is not on its way:
#: its worker died or was redeployed under it, and the worker's next start
#: closes it as interrupted (deploy/ops_requests.py). Until then it must not
#: block the same request - a restart of the scheduler is exactly when
#: somebody asks for a backup again. Twice the longest anything is allowed
#: to take (scheduler.JOB_TIMEOUT_SECONDS, an hour).
REQUEST_ABANDONED_AFTER = "2 hours"

#: A scheduler whose heartbeat is older than this is not running: it rewrites
#: the status file every minute.
HEARTBEAT_STALE_SECONDS = 200


def _iso(value) -> Optional[str]:
    return value.astimezone(timezone.utc).isoformat() if isinstance(value, datetime) else value


def _control() -> tuple[dict, Optional[float]]:
    """What the control service last published, and how many seconds ago."""
    try:
        rows = db.query("SELECT value FROM app_state WHERE key = 'control'")
    except Exception:
        return {}, None
    state = rows[0][0] if rows else {}
    at = state.get("at") if isinstance(state, dict) else None
    return (state or {}), (time.time() - float(at) if at else None)


def _control_ready(state: dict, age: Optional[float]) -> bool:
    """Is the control service running and able to reach Docker?"""
    return age is not None and age < CONTROL_STALE_SECONDS and not state.get("error")


def _scalar(expr: str) -> Optional[float]:
    try:
        body = prom.query(expr)
        if not isinstance(body, dict) or body.get("status") != "success":
            return None
        result = (body.get("data") or {}).get("result") or []
        return sum(float(r["value"][1]) for r in result) if result else None
    except Exception:
        return None


@router.get("/api/admin/services")
def services(_: Principal | None = Depends(require_admin)):
    """Each service: up or not, and the one line that says what it is for."""
    ups: dict[str, float] = {}
    prom_ok = False
    try:
        # An envelope, not an exception, when Prometheus is not there: only a
        # "success" is an answer.
        body = prom.query("max by (job) (up)")
        if isinstance(body, dict) and body.get("status") == "success":
            for r in (body.get("data") or {}).get("result") or []:
                ups[r["metric"].get("job", "")] = float(r["value"][1])
            prom_ok = True
    except Exception:
        prom_ok = False
    ops = obs.ops_status() or {}
    beat = ops.get("heartbeat")
    control, control_age = _control()
    control_up = _control_ready(control, control_age)
    out = []
    for name, job, about in SERVICES:
        if name == "control":
            if control_age is None:
                state, detail = "unknown", "has never reported"
            elif control.get("error") and control_age < CONTROL_STALE_SECONDS:
                state, detail = "down", str(control["error"])[:200]
            else:
                state = "up" if control_up else "down"
                detail = f"reported {int(control_age)}s ago"
        elif name == "api":
            state, detail = "up", f"answering, {APP_VERSION}"
        elif name == "postgres":
            ok, ms = db.ping() if db.configured else (False, 0.0)
            state, detail = ("up", f"answered in {ms:.0f} ms") if ok else ("down", db.last_error or "not answering")
        elif name == "scheduler":
            if beat is None:
                state, detail = "unknown", "no status file"
            else:
                age = time.time() - float(beat)
                state = "up" if age < HEARTBEAT_STALE_SECONDS else "down"
                detail = f"heartbeat {int(age)}s ago"
        elif name == "prometheus":
            state, detail = ("up", "answering queries") if prom_ok else ("down", "not answering")
        elif not prom_ok:
            state, detail = "unknown", "Prometheus is not answering, so this cannot be read"
        elif job in ups:
            state = "up" if ups[job] >= 1 else "down"
            detail = "scraped" if state == "up" else "Prometheus cannot scrape it"
        else:
            state, detail = "unknown", "not scraped"
        out.append({"name": name, "about": about, "state": state, "detail": detail,
                    "restartable": name in RESTARTABLE})
    try:
        requests = _requests(("restart",))
    except Exception:
        requests = []
    return {"services": out, "version": APP_VERSION, "can_restart": control_up, "requests": requests}


def _requests(kinds: tuple[str, ...], limit: int = 20) -> list[dict]:
    """The newest `limit` requests of these kinds. Filtered here, in SQL, not
    after: a burst of restarts must not push a pending backup out of the
    Storage tab's list."""
    rows = db.query(
        "SELECT id, kind, target, requested_by, requested_at, started_at, finished_at, ok, result "
        "FROM ops_requests WHERE kind = ANY(%s) ORDER BY id DESC LIMIT %s",
        (list(kinds), limit),
    )
    return [
        {"id": r[0], "kind": r[1], "target": r[2], "by": r[3], "requested_at": _iso(r[4]),
         "started_at": _iso(r[5]), "finished_at": _iso(r[6]), "ok": r[7], "result": r[8]}
        for r in rows
    ]


def _inventory() -> dict:
    return (obs.ops_status() or {}).get("backups") or {"at": None, "runs": []}


@router.get("/api/admin/storage")
def storage(_: Principal | None = Depends(require_admin)):
    """What the stack keeps on disk, and the backups with what was last asked of them."""
    stats = db.stats() if db.configured else {}
    try:
        # Everything but the restarts, which the Services tab lists.
        requests = _requests(SCHEDULER_KINDS + ("prune_images", "prune_build_cache"))
    except Exception:
        requests = []
    inventory = _inventory()
    runs = inventory.get("runs") or []
    control, control_age = _control()
    return {
        "database_bytes": stats.get("size_bytes"),
        "metrics_bytes": _scalar("prometheus_tsdb_storage_blocks_bytes + prometheus_tsdb_wal_storage_size_bytes"),
        "backups": {
            "at": inventory.get("at"),
            "runs": runs,
            "bytes": sum(int(r.get("bytes") or 0) for r in runs),
        },
        "requests": requests,
        # False when the activity archive's folder cannot be written (activity.py).
        "activity_archive_writable": activity.archive_writable(),
        # Old images and the build cache, as the control service measured them.
        "docker": {
            "running": _control_ready(control, control_age),
            "images": control.get("images"),
            "build_cache": control.get("build_cache"),
            "keep_releases": control.get("keep_releases"),
        },
    }


def _ask(kind: str, target: Optional[str], principal: Optional[Principal]) -> dict:
    # No principal is the anonymous-writes mode (require_admin lets it
    # through, for a local checkout with no accounts). Nothing here belongs
    # there: a restart or a clean-up is a Docker-socket action, a deletion
    # cannot be taken back, and every one of them is audited by name.
    if principal is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED,
                            detail="Sign in as a Super Admin to do this - it is never open to anonymous writes")
    if not db.available():
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                            detail="The database is unreachable, so the scheduler cannot be asked")
    if kind in CONTROL_KINDS:
        if not _control_ready(*_control()):
            raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                                detail="The control service is not running, so nothing can do that")
    import psycopg

    # A request its worker started long ago and never answered is not on its
    # way (REQUEST_ABANDONED_AFTER): closed here, so the index below lets the
    # new one in. Its worker would close it as interrupted on its next start;
    # this is for the worker that has not restarted, or whose answer was lost.
    db.execute(
        "UPDATE ops_requests SET finished_at = now(), ok = false, "
        "result = 'abandoned: no answer after ' || %s::text "
        "WHERE finished_at IS NULL AND kind = %s AND target IS NOT DISTINCT FROM %s "
        "AND started_at < now() - %s::interval",
        (REQUEST_ABANDONED_AFTER, kind, target, REQUEST_ABANDONED_AFTER),
    )
    try:
        # One open request per kind and target is the database's rule (schema
        # v16, ops_requests_one_open), not a check made first here: two quick
        # clicks both passed a check and queued the same backup twice.
        rows = db.query(
            "INSERT INTO ops_requests (kind, target, requested_by) VALUES (%s, %s, %s) RETURNING id",
            (kind, target, username_of(principal)),
        )
    except psycopg.errors.UniqueViolation:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="That is already on its way") from None
    db.audit(f"admin.{kind}_requested", actor=username_of(principal), subject=target, request=rows[0][0])
    return {"id": rows[0][0], "kind": kind, "target": target}


@router.post("/api/admin/backups", status_code=status.HTTP_202_ACCEPTED)
def backup_now(principal: Principal | None = Depends(require_admin)):
    """Take a verified backup now, as the nightly one is taken."""
    return _ask("backup", None, principal)


@router.post("/api/admin/backups/failed/delete", status_code=status.HTTP_202_ACCEPTED)
def delete_failed(principal: Principal | None = Depends(require_admin)):
    """Delete every run that did not verify."""
    return _ask("delete_failed", None, principal)


@router.delete("/api/admin/backups/{name}", status_code=status.HTTP_202_ACCEPTED)
def delete_backup(name: str = Path(max_length=64), principal: Principal | None = Depends(require_admin)):
    """Delete one run or restore snapshot - never the newest verified run."""
    if not RUN_NAME.match(name):
        raise HTTPException(status_code=422, detail="not a backup run")
    runs = {r.get("name"): r for r in _inventory().get("runs") or []}
    if name in runs and runs[name].get("newest"):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT,
                            detail="That is the newest verified backup - the one a restore needs - and is kept")
    return _ask("delete_backup", name, principal)


@router.post("/api/admin/services/{name}/restart", status_code=status.HTTP_202_ACCEPTED)
def restart_service(name: str = Path(max_length=32), principal: Principal | None = Depends(require_admin)):
    """Restart one of the stack's services (the control service does it)."""
    if name not in RESTARTABLE:
        raise HTTPException(status_code=422, detail="not a service that can be restarted from here")
    return _ask("restart", name, principal)


@router.post("/api/admin/images/prune", status_code=status.HTTP_202_ACCEPTED)
def prune_images(principal: Principal | None = Depends(require_admin)):
    """Delete UniDash images no container uses, older than the newest few releases."""
    return _ask("prune_images", None, principal)


@router.post("/api/admin/build-cache/prune", status_code=status.HTTP_202_ACCEPTED)
def prune_build_cache(principal: Principal | None = Depends(require_admin)):
    """Clear every Docker build cache layer no running build holds."""
    return _ask("prune_build_cache", None, principal)


def _published_agents() -> dict[str, Optional[str]]:
    """server_id -> the agent version its metrics page says, None when it says none.

    An agent that never announces - no API URL in its config, or a WSL guest
    that cannot reach the host - is still scraped: its page carries
    unidash_agent_info, and that is how its version reaches UniDash. The
    temperature run's stamp is on every agent's page; unidash_agent_info only
    from 2026.09.26 on, so a stamp without it is an agent too old to say.
    Vaishnavi was one, and the tab counted it up to date before this.
    """
    out: dict[str, Optional[str]] = {}
    for expr, label in (("max by (server_id) (unidash_temperature_last_run_timestamp_seconds)", None),
                        ("max by (server_id, version) (unidash_agent_info)", "version")):
        try:
            body = prom.query(expr)
        except Exception:
            return {}
        if not isinstance(body, dict) or body.get("status") != "success":
            return {}
        for r in (body.get("data") or {}).get("result") or []:
            sid = r["metric"].get("server_id")
            if sid:
                out[sid] = r["metric"].get(label) if label else out.get(sid)
    return out


#: How long since its last announcement before an agent counts as not
#: answering. Announcements refresh agent_seen on a ten-minute granularity
#: (store.SEEN_REFRESH) and come every five, so half an hour is three missed.
AGENT_SILENT_AFTER = timedelta(minutes=30)

#: The order the Agents tab lists machines in: what needs a look first.
_AGENT_STATUS_RANK = {"failed": 0, "downloading": 1, "installing": 1, "verifying": 1,
                      "waiting": 2, "behind": 3, "unenrolled": 4, "silent": 5, "ok": 6}


def _agent_status(server, version: Optional[str], want: Optional[str], now: datetime) -> str:
    """One word for where this machine's agent stands against the version on offer.

    failed:      the agent reported the offered version did not stay up (it
                 rolled back) or could not be fetched
    downloading, installing, verifying: the agent is on it, as it last said
    waiting:     an admin asked; the agent has not checked in since
    behind:      not the version on offer, and nobody has asked yet
    unenrolled:  not the version on offer, and the agent has never announced -
                 its version is known only from its metrics page, and no
                 update request can reach it until the current package is
                 installed on it once
    silent:      the agent has not announced for AGENT_SILENT_AFTER
    ok:          the version on offer
    """
    report = server.agent_update
    silent = server.agent_seen is not None and now - server.agent_seen > AGENT_SILENT_AFTER
    if report is not None and want and report.version == want:
        if report.status == "failed" and version != want:
            return "failed"
        if report.status in ("downloading", "installing", "verifying") and not silent:
            return report.status
    if want and version == want:
        return "ok"
    if server.agent_seen is None:
        return "unenrolled"
    if silent:
        return "silent"
    if want and server.agent_update_requested:
        return "waiting"
    return "behind"


@router.get("/api/admin/agents")
def agents(_: Principal | None = Depends(require_admin), st: ServerStore = Depends(get_store)):
    """Every machine with an agent and where its update stands; the ones behind, and on what.

    Behind: not the version this image ships (agent.update_for offers the
    shipped one to anything that differs, so a hand-installed newer agent is
    "behind" too - the update brings it back in step). `all` carries one row
    per machine with a status (_agent_status) and the agent's own last word
    on its update, for the Agents tab to show live; `behind` is the subset
    that is not on the version on offer.
    """
    shipped = {kind: a.version for kind, a in agent.bundled_agents().items()}
    published = _published_agents()
    now = datetime.now(timezone.utc)
    machines, behind, everyone = 0, [], []
    for server in st.list():
        if server.os not in (OSKind.windows, OSKind.linux):
            continue
        if server.state in (ServerState.archived, ServerState.trashed):
            continue
        # An agent has announced this machine (its serial is the agent's),
        # reports a version, or is scraped. A row added by hand with nothing
        # answering has nothing here to be behind on.
        if not (server.agent_version or server.serial or server.id in published):
            continue
        machines += 1
        # What the page says now beats the last announcement: it is scraped
        # every minute, and it is all a machine that never announces has.
        version = published.get(server.id) or server.agent_version
        late = []
        want = shipped.get(server.os)
        if want and version != want:
            # No version at all: an agent from before agents said theirs.
            late.append({"part": "agent", "has": version, "latest": want})
        row = {
            "id": server.id, "name": server.name, "os": server.os.value, "domain": server.domain,
            "state": server.state.value, "agent_seen": _iso(server.agent_seen), "behind": late,
        }
        if late:
            behind.append(row)
        report = server.agent_update
        everyone.append({
            **row, "version": version, "latest": want, "requested": server.agent_update_requested,
            "status": _agent_status(server, version, want, now),
            "offered": _iso(server.agent_update_offered) if server.agent_update_requested else None,
            "update": None if report is None else {**report.model_dump(exclude={"at"}), "at": _iso(report.at)},
        })
    behind.sort(key=lambda s: s["name"].lower())
    everyone.sort(key=lambda s: (_AGENT_STATUS_RANK.get(s["status"], 9), s["name"].lower()))
    return {
        "machines": machines,
        "behind": behind,
        "all": everyone,
        "spread": agent.update_spread(st.list()),
        "latest": {kind.value: {"agent": shipped.get(kind)} for kind in (OSKind.windows, OSKind.linux)},
    }
