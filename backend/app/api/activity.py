"""A server's sign-ins and commands: the agent writes them, admins and the server's moderators read them.

The table and the archive are activity.py's; this is who may touch them.

Writing: the host agent, with its own key
-----------------------------------------
POST /api/agent/servers/{id}/activity takes the machine's agent key
(X-UniDash-Agent-Key) and nothing else - not the shared enrolment token and
not an enrolment code, which agent._authenticate would accept for an
announcement: a code enrols a machine, it does not speak for one. The key must
be the one for the row in the path (AgentKeys.holds), so one machine cannot
write another's history. The id is the one the announce reply carried
(`server.id`), which the agent keeps.

As on the announce route, an address held by the throttle is refused before
anything is looked at, and a wrong key is not counted towards it: the key is a
256-bit HMAC nobody guesses, and an agent whose key was reset keeps posting
every minute - counted, it would hold every other agent behind the same
gateway in the throttle (agent._authenticate says the same).

Reading: admins and the server's moderators
-------------------------------------------
A command line can hold a password (activity.py), so a server's panel is for
whoever may change that row (require_inventory_write + may_change_server), and
the archive list and the downloads, every server at once, are require_admin's;
every download is audited.
"""

from __future__ import annotations

import os
import re
import tarfile
import tempfile
from datetime import datetime, timedelta, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, status
from fastapi.responses import FileResponse
from pydantic import AwareDatetime, BaseModel, Field
from starlette.background import BackgroundTask

from .. import activity, agent
from ..auth import Principal, check_not_throttled, may_change_server, require_admin, require_inventory_write
from ..db import db
from .deps import get_store

router = APIRouter()

Kind = Literal["login", "logout", "failed_login", "command", "elevation", "session_disconnect", "session_reconnect"]


class ActivityEvent(BaseModel):
    """One event as the agent sends it. Every string is optional but `kind`."""

    at: AwareDatetime
    kind: Kind
    user: Optional[str] = Field(default=None, max_length=activity.CAPS["user"])
    source: Optional[str] = Field(default=None, max_length=activity.CAPS["source"])
    method: Optional[str] = Field(default=None, max_length=activity.CAPS["method"])
    session: Optional[str] = Field(default=None, max_length=activity.CAPS["session"])
    detail: Optional[str] = Field(default=None, max_length=activity.CAPS["detail"])
    key: Optional[str] = Field(default=None, max_length=activity.CAPS["key"])


class ActivityBatch(BaseModel):
    # 500 at the 4000-character detail cap is more than nginx's 256k body
    # limit lets through; the agent sends at most 200, well inside it.
    events: list[ActivityEvent] = Field(max_length=500)


@router.post("/api/agent/servers/{server_id}/activity")
def post_activity(
    batch: ActivityBatch,
    request: Request,
    server_id: str = Path(min_length=1, max_length=64),
    st=Depends(agent._get_store),
):
    """Store a batch. 401 without this row's key, 404 for a row that is gone. `{stored: n}`."""
    check_not_throttled(request, route=agent.THROTTLE_ROUTE)
    presented = request.headers.get("x-unidash-agent-key") or None
    if not presented or not agent.agent_keys().holds(server_id, presented):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=agent.KEY_NOT_ACCEPTED)
    if st.get(server_id) is None:
        raise HTTPException(status_code=404, detail="server not found")
    events = [e.model_dump() for e in batch.events if activity.cutoff_ok(e.at)]
    try:
        stored = activity.insert(server_id, events)
    except Exception as err:
        if db.available():
            raise
        # The agent keeps the batch and sends it again.
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Activity is kept in the database, which is unreachable right now.",
        ) from err
    return {"stored": stored}


def _may_see_activity(principal: Optional[Principal], server) -> None:
    if server is None:
        raise HTTPException(status_code=404, detail="server not found")
    if not may_change_server(principal, server):
        raise HTTPException(status_code=403, detail="Activity is for this server's admins and moderators")


@router.get("/api/servers/{server_id}/activity")
def server_activity(
    server_id: str = Path(min_length=1, max_length=64),
    kind: Optional[str] = Query(default=None, max_length=200,
                                description="One kind, or several separated by commas"),
    user: Optional[str] = Query(default=None, max_length=128),
    limit: int = Query(default=200, ge=1, le=5000),
    before: Optional[datetime] = Query(default=None),
    minutes: Optional[int] = Query(default=None, ge=1, le=60 * 24 * 366,
                                   description="Only the last this many minutes (the Export data workbook's range)"),
    st=Depends(get_store),
    principal: Optional[Principal] = Depends(require_inventory_write),
):
    """A server's activity, newest first, with the last 24 hours' counts and who is signed in now.

    Admins and the moderators of the server's domain: whoever may change the row.
    """
    _may_see_activity(principal, st.get(server_id))
    kinds = [k for k in (kind or "").split(",") if k]
    if any(k not in activity.KINDS for k in kinds):
        raise HTTPException(status_code=422, detail=f"kind must be among {', '.join(activity.KINDS)}")
    try:
        since = datetime.now(timezone.utc) - timedelta(minutes=minutes) if minutes else None
        rows = activity.recent(server_id, kinds=kinds, user=user, before=before, since=since, limit=limit)
        head = activity.summary(server_id)
    except Exception as err:
        if db.available():
            raise
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Activity is kept in the database, which is unreachable right now.",
        ) from err
    return {"events": rows, **head, "retention_days": activity.RETENTION_DAYS}


@router.get("/api/activity/signed-in")
def signed_in_now(st=Depends(get_store), principal: Optional[Principal] = Depends(require_inventory_write)):
    """Who is signed in right now, across every server the caller may change (the fleet page's card)."""
    mine = {s.id: s.name for s in st.list() if may_change_server(principal, s)}
    try:
        rows = activity.signed_in(list(mine))
    except Exception as err:
        if db.available():
            raise
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Activity is kept in the database, which is unreachable right now.",
        ) from err
    return {"sessions": [{**r, "server_name": mine[r["server_id"]]} for r in rows]}


@router.get("/api/admin/activity-archives/months")
def activity_archive_months(_: Optional[Principal] = Depends(require_admin)):
    """The archive by month, newest first: [{month, servers, files, bytes}]."""
    return activity.months()


@router.get("/api/admin/activity-archives/month/{month}")
def download_activity_month(
    month: str = Path(pattern=r"^\d{4}-(0[1-9]|1[0-2])$"),
    st=Depends(get_store),
    principal: Optional[Principal] = Depends(require_admin),
):
    """One month of every server's daily files, as one .tar download. Audited.

    The daily files are already gzip, so the tar is not compressed again; each
    is stored as <server name or id>/<file>. Built in a temp file, deleted
    once sent (or failed).
    """
    files = activity.month_files(month)
    if not files:
        raise HTTPException(status_code=404, detail="no archive for that month")
    # Beside the archive, not in /tmp (a 16 MB tmpfs in the container); the
    # dot keeps it out of activity.archives(), which only lists server folders.
    fd, tmp = tempfile.mkstemp(prefix=".download-", suffix=".tar", dir=activity.ARCHIVE_DIR)
    try:
        with os.fdopen(fd, "wb") as out, tarfile.open(fileobj=out, mode="w") as tar:
            names: dict[str, str] = {}
            for a in files:
                if a["server_id"] not in names:
                    server = st.get(a["server_id"])
                    name = server.name if server is not None else ""
                    # A name is a folder in the tar: keep it to safe characters, the id when it has none.
                    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("._")
                    names[a["server_id"]] = f"{safe}-{a['server_id']}" if safe else a["server_id"]
                tar.add(a["path"], arcname=f"{names[a['server_id']]}/{a['file']}", recursive=False)
    except BaseException:
        os.unlink(tmp)
        raise
    db.audit("activity.archive_downloaded", actor=principal.username if principal else "admin",
             subject=None, month=month, files=len(files))
    return FileResponse(tmp, media_type="application/x-tar", filename=f"activity-{month}.tar",
                        background=BackgroundTask(os.unlink, tmp))
