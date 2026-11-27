"""A network device's traps and syslog, for its page's Events panel.

The rows are the events receiver's (events_receiver.py), in the device_events
table (device_events.py); this is who may read them, and how.

Who may read what
-----------------
Exactly what the inventory lets them see (auth.sees_server): an account that
cannot see the device gets 404 for its events, as the other per-server routes
answer, so an id outside its reach confirms nothing - a servers account asking
for a switch's events, a network account asking for a server's. A signed-out
caller, on an install that leaves reads open, gets nothing at all: an event is
free text the device wrote, full of addresses and names, and the redaction
that makes the rest of the dashboard safe to show signed out (redact.py) works
field by field, not by reading prose.
"""

from __future__ import annotations

from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Path, Query, status

from .. import device_events, env_int, env_str
from ..auth import Principal, require_principal, sees_server
from ..db import db
from .deps import get_store

router = APIRouter()

#: Where a device is told to send, for the panel's empty state. The ports are
#: the HOST's - what docker-compose.yml publishes, from the same variables -
#: not the receiver's unprivileged ones inside its container. The address is
#: only set where the site's own name is not where UDP arrives (a load
#: balancer that carries HTTPS only); unset, the panel names the host the
#: browser reached UniDash by.
TRAP_PORT = env_int("UNIDASH_TRAP_PORT", 162)
SYSLOG_PORT = env_int("UNIDASH_SYSLOG_PORT", 514)
EVENTS_ADDRESS = env_str("UNIDASH_EVENTS_ADDRESS", "")


def receiver_info() -> dict:
    """Where a device should send, and for how long what it sends is kept."""
    return {
        "address": EVENTS_ADDRESS or None,
        "trap_port": TRAP_PORT,
        "syslog_port": SYSLOG_PORT,
        "retention_days": device_events.RETENTION_DAYS,
    }


@router.get("/api/servers/{server_id}/events")
def server_events(
    server_id: str = Path(min_length=1, max_length=64),
    kind: Optional[Literal["link"]] = Query(default=None),
    limit: int = Query(default=200, ge=1, le=500),
    st=Depends(get_store),
    principal: Optional[Principal] = Depends(require_principal),
):
    """A device's traps and syslog, newest first. `kind=link`: link changes only.

    404 for a server this caller cannot see, as for one that is not there
    (see the module docstring); signed out, or signed in to an account that
    has since been deleted, 401 (require_principal). The answer also says
    where a device should send (`receiver`), which the panel's empty state is
    written from.
    """
    server = st.get(server_id)
    # principal None here is only the explicit anonymous-writes mode
    # (require_principal refuses every other way of having none): it sees
    # everything, as it does on every other route.
    if server is None or (principal is not None and not sees_server(principal, server)):
        raise HTTPException(status_code=404, detail="server not found")
    try:
        rows = device_events.recent(
            server_id, kinds=device_events.LINK_KINDS if kind == "link" else None, limit=limit
        )
    except Exception as err:
        if db.available():
            raise
        # No mirror for these, unlike the inventory: a month of a device's
        # log is not what degraded mode is for.
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Device events are kept in the database, which is unreachable right now.",
        ) from err
    return {"events": rows, "receiver": receiver_info()}
