"""The inventory: the one list everything the dashboard draws is joined onto.

Every write here ends in rewriting Prometheus' file_sd document, which is why
writes are authenticated (app.auth) and why each route that takes a server id
runs `_guard_domain` - a domain moderator may change SOME servers, and this is
where "this one?" is answered. A route that takes an id and skips it is a hole.
"""

from __future__ import annotations

import ipaddress

from fastapi import APIRouter, Depends, HTTPException, Response, status
from fastapi.responses import JSONResponse

from .. import maintenance, redact
from ..db import db
from ..auth import (
    Principal,
    current_principal,
    may_change_server,
    require_inventory_write,
    require_read,
    sees_server,
    side_of,
    username_of,
)
from ..domains import DomainStore
from ..models import (
    COMPUTED_FIELDS,
    DATABASE_PORTS,
    DEFAULT_PORTS,
    OSKind,
    PlatformKind,
    Server,
    ServerCreate,
    ServerMerge,
    ServerRole,
    ServerUpdate,
    mssql_mismatch,
)
from ..store import ServerStore, TargetClash, TooManyAddresses
from .deps import get_domains, get_store

router = APIRouter()

#: Fields of a Server that every route keeps to itself. The BIOS serial is the
#: credential-like key an announcing agent identifies itself by (agent.py): a
#: browser that could read it could impersonate the machine to the announce
#: endpoint, and it is nobody's business besides. Stored, matched on, never
#: returned - `response_model_exclude` on every route that answers with a
#: Server, and on the announce reply's nested server (agent.py).
HIDDEN = {"serial"}

#: Fields a browser may not set on create. The serial is how an announcing
#: agent is recognised - pre-claiming a known one would file that machine's
#: announcements into the caller's domain - and the rest are the store's own
#: bookkeeping, or what the machine's agent reports about itself. (An update
#: request is a PATCH on a row that exists, never part of creating one.)
SERVER_MANAGED = {
    "serial", "address_seen", "trashed_at",
    "agent_version", "agent_seen", "agent_update_requested", "agent_update", "agent_update_offered",
    "watcher_seen",
}

#: The only ports a caller who is not a global admin may scrape at: the
#: fleet's defaults (for a network device, SNMP's 161 - see
#: models.DEFAULT_PORTS), and process-exporter. Anything else would let a
#: domain moderator point Prometheus at an arbitrary service - including the
#: ones inside this stack - and read whether it answers, under their own
#: server id.
EXPORTER_PORTS = frozenset(DEFAULT_PORTS.values())


def _audit(action: str, principal, server: Server, **detail) -> None:
    """Every inventory change, with who made it. Deleting a target is how
    a machine's alerts go quiet, and that used to leave nothing but an IP
    address in nginx's log."""
    db.audit(action, actor=username_of(principal), subject=server.id, name=server.name,
             domain=server.domain, **detail)


def _is_admin(principal) -> bool:
    """A global admin - or nobody, on an install with no accounts (anonymous
    writes, a local checkout), which require_inventory_write already allowed.

    Not a side admin, on purpose, for the three things this decides: seeing
    exporter ports, scraping a port other than the defaults, and pointing a
    target at a single-label name or a loopback address. None of them is
    about a row of either side. A port or a name like `prometheus` or `api`
    reaches the services inside this stack, which belong to neither side, and
    the owner's rule is that ports are the super admin's to see. Everything
    else a side admin does to its rows - add, edit, archive, delete, merge,
    thresholds, roles - goes through `_guard_domain` like anyone's, and
    `may_change_server` gives it the whole of its side."""
    return principal is None or principal.is_admin


def _answer(principal, server: Server, code: int = status.HTTP_200_OK):
    """A server as this caller may see it: everything but the exporter port,
    unless they are a global admin (the owner's rule; the dashboard used to
    hide it on screen only)."""
    if _is_admin(principal):
        return server
    return JSONResponse(redact.portless_server(server, exclude=HIDDEN), status_code=code)


def _guard_target(principal, addresses: list[str], port: int | None) -> None:
    """Refuse, for anyone but a global admin, a target that is not a plain
    exporter on a real machine."""
    if _is_admin(principal):
        return
    if port is not None and port not in EXPORTER_PORTS:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only an admin can scrape a port other than the exporter defaults",
        )
    for address in addresses:
        try:
            ip = ipaddress.ip_address(address.strip("[]"))
        except ValueError:
            # A single-label name is how containers and local services are
            # reached (prometheus, api, localhost); a machine on the network
            # has an IP address or a full name.
            if "." not in address.strip("."):
                raise HTTPException(
                    status_code=400,
                    detail=f"{address} is not a full host name; use an IP address or a name with its domain",
                ) from None
            continue
        if ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast:
            raise HTTPException(status_code=400, detail=f"{address} is not the address of a machine on the network")


def _keep_database_ports(principal, existing: Server, databases: list[dict]) -> list[dict]:
    """A non-admin's list, with the ports it could not have seen put back.

    Everyone but a global admin is sent the databases without their ports
    (redact.py), so the list such a caller sends back - to add one database,
    or remove another - carries none, and the model fills in each engine's
    default. An admin's custom port on an entry the caller left alone would
    silently become the default. Matched by engine and name, which is how
    the page tells two databases apart without ports.
    """
    if _is_admin(principal):
        return databases
    had = {(d.engine, d.name): d.port for d in existing.databases}
    return [{**d, "port": had.get((d["engine"], d.get("name")), d.get("port"))} for d in databases]


def _guard_databases(principal, server: Server, before: Server | None = None) -> None:
    """Refuse databases this machine cannot have, or this caller may not add.

    SQL Server only on Windows (models.mssql_mismatch). A database exporter
    on the machine's own exporter port would be the same target twice. And,
    for anyone but a global admin, only the exporters' default ports - the
    rule _guard_target applies to the machine's own port, for the same
    reason: any other port would let a domain moderator point Prometheus at an
    arbitrary service and read whether it answers.
    """
    why = mssql_mismatch(server.os, server.databases)
    if why:
        raise HTTPException(status_code=400, detail=why)
    # Two servers of one engine on one machine are told apart by name - the
    # `db_name` label - on the server page and in every alert. The port would
    # do it too, but only an admin is shown ports, so it cannot be what a
    # domain moderator or a viewer reads the difference from.
    by_engine: dict = {}
    for entry in server.databases:
        by_engine.setdefault(entry.engine, []).append(entry.name)
    for engine, labels in by_engine.items():
        if len(labels) > 1 and (None in labels or len(set(labels)) < len(labels)):
            raise HTTPException(
                status_code=400,
                detail=f"two {engine.value} servers on one machine need a name each, and different ones",
            )
    kept = {(d.engine, d.name, d.port) for d in before.databases} if before else set()
    for entry in server.databases:
        if entry.port is not None and entry.port == server.port:
            raise HTTPException(
                status_code=400,
                detail=f"port {entry.port} is this machine's own exporter; "
                f"the {entry.engine.value} exporter needs its own port",
            )
        if (
            entry.port is not None
            and not _is_admin(principal)
            and entry.port != DATABASE_PORTS[entry.engine]
            and (entry.engine, entry.name, entry.port) not in kept
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only an admin can scrape a database exporter on a port other than its default",
            )


def _databases_detail(server: Server) -> list[str]:
    """The databases as the audit log records them: `postgres:9187 orders`."""
    return [
        f"{d.engine.value}{f':{d.port}' if d.port else ''}{f' {d.name}' if d.name else ''}"
        for d in server.databases
    ]


def _check_domain(domain: str | None, ds: DomainStore) -> str | None:
    """Normalise and validate a server's domain reference.

    An empty string means "unassigned" — a PATCH cannot say that by omitting
    the field, and the dashboard's "No domain" option has to send something.
    An unknown id is rejected rather than accepted quietly: a filter that
    silently matches nothing is much harder to diagnose than a 400.
    """
    if domain is None or domain == "":
        return None
    if domain not in ds.ids():
        raise HTTPException(status_code=400, detail=f"no such domain: {domain}")
    return domain


def _check_host(host_id: str | None, self_id: str | None, st: ServerStore) -> str | None:
    """Normalise and validate a server's "runs on" reference.

    Same shape as _check_domain: "" clears. The host must be a row that
    exists, must not be the server itself, and must not itself run inside
    this server - a two-machine loop would make the ServerDown inhibit rule
    mute both outages. Deeper nesting (a container in a VM in a host) is
    allowed; only the loop is refused.
    """
    if host_id is None or host_id == "":
        return None
    if host_id == self_id:
        raise HTTPException(status_code=400, detail="a server cannot run on itself")
    host = st.get(host_id)
    if host is None:
        raise HTTPException(status_code=400, detail=f"no such server to run on: {host_id}")
    if self_id is not None and host.host_id == self_id:
        raise HTTPException(
            status_code=400, detail=f"{host.name} already runs on this server; that would be a loop"
        )
    return host_id


def require_database() -> None:
    """Refuse (503) an inventory write while the database is unreachable.

    The inventory itself is a JSON file and could be written perfectly well -
    but every write here is recorded in the audit log, and db.audit swallows
    its own failure by design, so a write made during an outage used to land
    with no record of who made it. Deleting a target is how a machine's
    alerts go quiet; that is exactly the change that must not be anonymous.
    Reads are untouched: degraded mode is for looking, not for changing.

    Only when a database is configured. An install that has none keeps its
    inventory writes, as it always did.
    """
    if db.configured and not db.available():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "The database is unreachable, so this change could not be recorded in the "
                "audit log and has not been made. The inventory is read-only until it is back."
            ),
        )


def _write_row(write, principal=None) -> Server:
    """Run a store write, turning a target clash into a 409.

    host:port is the Prometheus `instance` label and must be unique — two
    entries for one target would double-scrape and render as one server. The
    store checks that under its lock, against the rows it is about to write,
    so two simultaneous requests for one target cannot both get through.
    """
    try:
        return write()
    except TooManyAddresses as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TargetClash as exc:
        # Only name the other machine to someone who may see it: probing
        # addresses must not map out another domain's inventory.
        target = exc.target if _is_admin(principal) else redact.without_port(exc.target)
        if _is_admin(principal) or (exc.other is not None and sees_server(principal, exc.other)):
            detail = f"{target} is already monitored as {exc.other.name}"
        else:
            detail = f"{target} is already monitored"
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail) from exc


def _guard_domain(principal, row, doing: str) -> None:
    """Refuse a write to a server outside this principal's reach.

    `row` is the server as it is (or, for a create or a move, as it would
    be): its domain and its side both decide, through `may_change_server`.

    404 rather than 403 when the caller cannot SEE the server either: telling
    a domain moderator "forbidden" for an id confirms that the id exists and that
    something is filed under a domain they do not have, which is an inventory
    oracle. When they can see it but may not change it - a viewer never reaches
    here, so in practice this is the unfiled case - 403 is the honest answer.
    """
    if may_change_server(principal, row):
        return
    if not sees_server(principal, row):
        raise HTTPException(status_code=404, detail="server not found")
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail=f"This account may not {doing} a server outside its domains",
    )


def _guard_side(principal, row) -> None:
    """Refuse, with a 403 that says why, a row on the other side of this account.

    For what a request is about to CREATE, or what a PATCH of `os` would turn
    a row into - neither exists yet, so there is no inventory to leak by
    saying so, and "server not found" for a device someone is adding would
    be a puzzle. A servers account may not add a network device or turn a
    server into one, and a network account the other way round: either would
    put a row out of its own reach in one request.
    """
    if principal is None or principal.is_admin or side_of(row) == principal.side:
        return
    if principal.on_network:
        detail = "A network account works on network devices only, not servers"
    else:
        detail = "A servers account works on servers only; a super admin or a network admin adds network devices"
    raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)


# A list excludes per item - pydantic's `__all__` - not by key; a bare
# {"serial"} on a list route would exclude nothing and return every serial.
@router.get("/api/servers", response_model=list[Server], response_model_exclude={"__all__": HIDDEN})
def list_servers(
    st: ServerStore = Depends(get_store),
    principal: Principal | None = Depends(current_principal),
    _: str | None = Depends(require_read),
):
    """The inventory, narrowed to what this caller is allowed to see.

    This is the single choke point for a viewer's visibility: the dashboard
    joins everything it draws - the cards, the alert list, the services and
    updates panels, the sidebar tallies - onto this list, so a machine that is
    not in it does not appear anywhere in the UI.

    A server inside an open maintenance window carries `in_maintenance:
    {until, reason}` (maintenance.marks), worked out now rather than stored,
    so it appears and goes on the minute. Only on those rows; the rest of the
    answer is exactly as it was.
    """
    servers = st.list()
    marks = maintenance.marks(servers)
    scope = principal.scope() if principal else None
    if scope is None:
        # Two very different callers reach here with an unlimited scope: a
        # signed-in global admin, and nobody at all on an install that leaves
        # reads open. The second is what `redact` is for - the fleet stays
        # legible, without the parts of a row that would let someone reach it.
        #
        # JSONResponse, not a list of models: returning models would send them
        # back through this route's `response_model`, whose after-validator
        # fills an absent port in from the OS and would undo half of this.
        if principal is None:
            return JSONResponse(maintenance.marked(redact.blank_servers(servers, exclude=HIDDEN), marks, reasons=False))
        if principal.is_admin:
            if not marks:
                return servers
            return JSONResponse(maintenance.marked([s.model_dump(mode="json", exclude=HIDDEN) for s in servers], marks))
        return JSONResponse(maintenance.marked(redact.portless_servers(servers, exclude=HIDDEN), marks))
    visible = [srv for srv in servers if sees_server(principal, srv)]
    return JSONResponse(maintenance.marked(redact.portless_servers(visible, exclude=HIDDEN), marks))


@router.post(
    "/api/servers", response_model=Server, response_model_exclude=HIDDEN, status_code=status.HTTP_201_CREATED
)
def create_server(
    payload: ServerCreate,
    response: Response,
    st: ServerStore = Depends(get_store),
    ds: DomainStore = Depends(get_domains),
    principal: Principal | None = Depends(require_inventory_write),
    _db: None = Depends(require_database),
):
    row = payload.model_dump(exclude=COMPUTED_FIELDS | SERVER_MANAGED)
    _check_network_fields(payload.os, row.get("domain"), "device_type" in payload.model_fields_set
                          and row.get("device_type") is not None)
    row["domain"] = _check_domain(row.get("domain"), ds)
    # A domain moderator must file what it creates inside its own domains. Leaving
    # the domain blank would otherwise be a way to create a machine it could
    # not then see, which is both useless to them and a hole in the scoping.
    # The side first, so a servers account adding a network device is told
    # that, and not that its domain is wrong.
    _guard_side(principal, row)
    _guard_domain(principal, row, "create")
    row["host_id"] = _check_host(row.get("host_id"), None, st)
    server = Server(**row)
    _guard_target(principal, server.addresses, server.port)
    _guard_databases(principal, server)

    # A name, OS and port that already exist are a machine that is already
    # here with a new address: the address joins that row, and the reply is
    # the row it joined - 200, since nothing was created - so the dashboard
    # opens the machine, not a duplicate of it. An address that belongs to a
    # different machine is still refused (_write_row).
    absorbed = False

    def write():
        nonlocal absorbed
        # Only into a row this caller may change - see add_or_absorb.
        result, absorbed = st.add_or_absorb(server, may_absorb=lambda s: may_change_server(principal, s))
        if absorbed:
            response.status_code = status.HTTP_200_OK
        return result

    result = _write_row(write, principal)
    # A server that joined an existing row keeps that row's databases; what
    # the request listed is recorded only for a row it actually created.
    _audit("server.address_added" if absorbed else "server.created", principal, result,
           addresses=result.addresses, role=result.role.value, thresholds=_thresholds_of(result),
           **({"device_type": result.device_type.value} if result.device_type else {}),
           **({"databases": _databases_detail(result)} if not absorbed and result.databases else {}))
    return _answer(principal, result, status.HTTP_200_OK if absorbed else status.HTTP_201_CREATED)


@router.patch("/api/servers/{server_id}", response_model=Server, response_model_exclude=HIDDEN)
def update_server(
    server_id: str,
    payload: ServerUpdate,
    st: ServerStore = Depends(get_store),
    ds: DomainStore = Depends(get_domains),
    principal: Principal | None = Depends(require_inventory_write),
    _db: None = Depends(require_database),
):
    requested = payload.model_dump(exclude_unset=True)
    # An explicit null is "no change": the row's field is a plain boolean,
    # and None reaching the Server built from it would fail there as a 500.
    if requested.get("agent_update_requested", False) is None:
        requested.pop("agent_update_requested")
    # Likewise a null type: a network row always has one.
    if "device_type" in requested and requested["device_type"] is None:
        requested.pop("device_type")
    if "domain" in requested:
        requested["domain"] = _check_domain(requested["domain"], ds)

    before: list[Server] = []

    def change(existing: Server) -> Server:
        before.append(existing)
        return _apply_update(existing, dict(requested), principal, st)

    try:
        updated = _write_row(lambda: st.update(server_id, change), principal)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="server not found") from exc
    # The fields changed, and for the one list the page edits as a list - the
    # databases - what it now holds: "fields: databases" alone does not say
    # whether one was added or all of them removed.
    _audit("server.changed", principal, updated, fields=sorted(requested),
           **_judged_by(before[-1] if before else None, updated, requested),
           **_typed_as(before[-1] if before else None, updated),
           **({"databases": _databases_detail(updated)} if "databases" in requested else {}))
    if "agent_update_requested" in requested:
        # Its own entry as well: this is the write that has a machine replace
        # its agent script, and it should be findable as that.
        _audit("agent.update_requested" if updated.agent_update_requested else "agent.update_withdrawn",
               principal, updated, agent_version=updated.agent_version)
    return _answer(principal, updated)


def _apply_update(existing: Server, changes: dict, principal, st: ServerStore) -> Server:
    """The PATCH itself, run by the store under its lock against the row as
    it is at that moment - so nothing written in between is lost."""
    # Where it is NOW decides whether this caller may touch it at all.
    _guard_domain(principal, existing, "change")

    # `address` on its own means "change the primary": swap the first entry
    # and keep the others. Alongside `addresses` it is ambiguous - which list
    # is the one meant? - so that combination is refused rather than guessed.
    if "address" in changes:
        if "addresses" in changes:
            raise HTTPException(
                status_code=400, detail="send either address or addresses, not both"
            )
        changes["addresses"] = [changes.pop("address"), *existing.addresses[1:]]

    # Changing the OS moves the exporter port unless one was set explicitly —
    # a machine reinstalled from Linux to Windows moves 9100 -> 9182. State
    # changes (active / inactive) come through this same PATCH.
    if "os" in changes and "port" not in changes:
        if existing.port == DEFAULT_PORTS[existing.os]:
            changes["port"] = DEFAULT_PORTS[OSKind(changes["os"])]

    becomes = OSKind(changes.get("os") or existing.os)
    _check_network_fields(becomes, changes.get("domain"), "device_type" in changes)
    if "domain" in changes or "os" in changes:
        # And where it would END UP. Without this a domain moderator could file a
        # machine into a domain it does not hold - moving it permanently out
        # of its own reach, and into someone else's, in one PATCH. A change of
        # OS can do the same across sides: a Linux row turned into a network
        # device leaves a servers account's reach for a network admin's.
        after = {"os": changes.get("os", existing.os), "domain": changes.get("domain", existing.domain)}
        _guard_side(principal, after)
        _guard_domain(principal, after, "move a server into")
    if "host_id" in changes:
        changes["host_id"] = _check_host(changes["host_id"], existing.id, st)
    if "platform" in changes:
        changes["platform"] = PlatformKind(changes["platform"]) if changes["platform"] else None
    _check_role(existing, changes)
    if "databases" in changes:
        changes["databases"] = _keep_database_ports(principal, existing, changes["databases"])

    updated = Server(**{**existing.model_dump(exclude=COMPUTED_FIELDS), **changes})
    if "addresses" in changes or "port" in changes:
        _guard_target(principal, updated.addresses, updated.port)
    # An OS or port change can break the databases as surely as editing them:
    # a Windows row with SQL Server moved to Linux, a machine port moved onto
    # its Postgres exporter's. Without a database change the ports on the list
    # are not this caller's choice, so only the rules about the machine apply.
    if "databases" in changes:
        _guard_databases(principal, updated, existing)
    elif "os" in changes or "port" in changes:
        _guard_databases(None, updated)
    return updated


def _check_role(existing: Server, changes: dict) -> None:
    """Normalise a PATCH's `role` and `thresholds`, refusing a network role.

    null asks for general, the way "" clears the other references. A network
    device's role is fixed (models.ServerRole), and a request to change it is
    refused rather than quietly ignored - including one that arrives in the
    same PATCH as the change of OS that makes the row a network device.
    `thresholds` of "" or null clears the row's overrides.
    """
    if "role" in changes:
        changes["role"] = changes["role"] or ServerRole.general
        becomes = OSKind(changes.get("os") or existing.os)
        if becomes == OSKind.network and changes["role"] != ServerRole.general:
            raise HTTPException(status_code=400, detail="A network device's role is fixed; it has no role to choose")
    if "thresholds" in changes:
        changes["thresholds"] = changes["thresholds"] or None


def _check_network_fields(os_kind: OSKind, domain: str | None, typed: bool) -> None:
    """Refuse a domain for a network device, and a device type for a server.

    A network row has no domain (models._network_rules would drop one), and
    only a network row has a type. Refused rather than dropped, so a caller
    that asked for either learns it did not happen: "" - the dashboard's "No
    domain" - is not a domain, and passes.
    """
    if os_kind == OSKind.network and domain:
        raise HTTPException(
            status_code=400,
            detail="A network device has no domain; network devices are seen by the accounts on the network side",
        )
    if os_kind != OSKind.network and typed:
        raise HTTPException(status_code=400, detail="Only a network device has a device type")


def _typed_as(before: Server | None, after: Server) -> dict:
    """For the audit row: the type a device was and became, when that
    changed - named or not, as it is when a server becomes a switch. It
    decides what the device is asked over SNMP and which alerts it can raise."""
    if before is None or before.device_type == after.device_type:
        return {}
    def value(kind):
        return kind.value if kind else None

    return {"device_type": {"from": value(before.device_type), "to": value(after.device_type)}}


def _thresholds_of(server: Server) -> dict | None:
    """A row's own overrides as the audit log records them: only what is set."""
    return server.thresholds.model_dump(exclude_none=True) if server.thresholds is not None else None


def _judged_by(before: Server | None, after: Server, requested: dict) -> dict:
    """For the audit row: the old and new value of each threshold field the
    PATCH named. A role or a line is what decides whether a machine pages
    anyone, so the log says what it was as well as what it became - also
    when the role changed without being named, as it does for a row turned
    into a network device."""
    detail = {}
    if before is None:
        return detail
    if "role" in requested or before.role != after.role:
        detail["role"] = {"from": before.role.value, "to": after.role.value}
    if "thresholds" in requested:
        detail["thresholds"] = {"from": _thresholds_of(before), "to": _thresholds_of(after)}
    return detail


@router.post("/api/servers/{server_id}/merge", response_model=Server, response_model_exclude=HIDDEN)
def merge_server(
    server_id: str,
    payload: ServerMerge,
    st: ServerStore = Depends(get_store),
    principal: Principal | None = Depends(require_inventory_write),
    _db: None = Depends(require_database),
):
    """Absorb another row into this one - the same machine, added twice.

    A laptop registered once from the office and once from home is one server
    with two addresses, not two servers. This moves the source's addresses
    onto this row and deletes the source, so every address reports under one
    `server_id` from the next scrape on.

    History already stored under the source's id stays under it: Prometheus
    does not rewrite labels on past samples. The dashboard's charts for this
    server therefore start at the merge for the absorbed address.
    """
    # BOTH rows, because a merge deletes the source. Checking only the target
    # would let a domain moderator destroy a machine in someone else's domain by
    # naming it as the source of a merge into one of its own. Checked by the
    # store under its lock, against the rows as they are when it writes.
    absorbed: list[Server] = []

    def guard(into: Server, source: Server) -> None:
        _guard_domain(principal, into, "change")
        _guard_domain(principal, source, "merge")
        absorbed.append(source)

    try:
        merged = st.merge(server_id, payload.source, guard=guard)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="server not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    source = absorbed[-1]
    _audit("server.merged", principal, merged, source=source.id, source_name=source.name)
    return _answer(principal, merged)


@router.delete("/api/servers/{server_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_server(
    server_id: str,
    st: ServerStore = Depends(get_store),
    principal: Principal | None = Depends(require_inventory_write),
    _db: None = Depends(require_database),
):
    # The domain check runs inside the store's lock, on the row as it is at
    # the moment of the delete - see ServerStore.delete.
    deleted: list[Server] = []

    def guard(existing: Server) -> None:
        _guard_domain(principal, existing, "delete")
        deleted.append(existing)

    if not st.delete(server_id, guard=guard):
        raise HTTPException(status_code=404, detail="server not found")
    existing = deleted[-1]
    _audit("server.deleted", principal, existing, addresses=existing.addresses)
