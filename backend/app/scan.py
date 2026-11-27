"""Network scan: find machines already running an exporter.

Prometheus cannot look for targets - every one of its discovery mechanisms
reads from something that already knows the hosts - so this does the looking.
Given an address range, it tries a TCP connect to each exporter port on each
address, and for every port that answers it reads the first part of the
metrics page to learn what is there: node_exporter names the machine in
node_uname_info, windows_exporter in windows_os_hostname, snmp_exporter has
What comes back is a list the dashboard shows with the unknown machines
ticked for adding.

Network devices are not found this way. A switch answers SNMP, over UDP, and
runs no exporter to connect to; it is added by hand, and snmp-exporter in
the stack asks it (models.DEFAULT_PORTS). A port answering with
snmp_exporter's own page is that exporter, not a machine, and is not a hit.

Scope is deliberately narrow, because a scanner that runs on the API host is
a way of making the API host connect to things on the caller's behalf:

* It probes the agent's ports only - the Linux and Windows defaults - so it
  finds machines that were set up to be monitored and nothing else.
  UNIDASH_SCAN_ANY_PORT=1 lifts that.
* It takes one explicit range per call, capped at a /22 (1024 addresses),
  and the range must lie inside private address space (RFC 1918 or IPv6
  ULA). Loopback, link-local, multicast and the unspecified address are
  always refused; public ranges are refused unless UNIDASH_SCAN_ALLOW_PUBLIC=1.
* The metrics fetch follows no redirects and reads a bounded number of
  bytes, so a port that answers with `Location: http://169.254.169.254/...`
  gets nowhere.
* One scan runs at a time per process. A second, concurrent request is told
  429 rather than doubling the probe load.
* It needs the servers side's admin - the super admin or the Server admin
  (auth.require_write) - since finding a machine here is the step before
  adding it, and a machine found in a range belongs to no domain yet.

On a fleet network it is quick - a /24 against two ports is 508 probes,
run 128 at a time with a half-second timeout, about two seconds.
"""

from __future__ import annotations

import ipaddress
import re
import threading
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Optional, Union

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from . import env_bool
from .agent import reachable
from .db import db
from .auth import principal_for, require_write, sees_server
from .models import DEFAULT_PORTS, OSKind
from .store import ServerStore

router = APIRouter()

#: The most addresses one scan may cover. A /22.
MAX_ADDRESSES = 1024
CONNECT_TIMEOUT = 0.5
READ_TIMEOUT = 3.0
#: How much of a metrics page to read looking for the hostname. The info
#: series are near the top on both exporters; a full page can be megabytes,
#: and a hostile port could serve an endless one.
READ_BYTES = 256 * 1024
WORKERS = 128

#: The exporters a TCP connect can find, by the port each listens on: every
#: fleet default but the network one, which is SNMP's UDP port.
EXPORTER_PORTS: dict[OSKind, int] = {k: p for k, p in DEFAULT_PORTS.items() if k != OSKind.network}

#: Ports a scan may probe unless UNIDASH_SCAN_ANY_PORT is set: the agent's
#: ports, one per OS.
KNOWN_PORTS: frozenset[int] = frozenset(EXPORTER_PORTS.values())
ALLOW_ANY_PORT = env_bool("UNIDASH_SCAN_ANY_PORT")
ALLOW_PUBLIC = env_bool("UNIDASH_SCAN_ALLOW_PUBLIC")

#: Where a scan may point by default: the private ranges an office or a data
#: centre fleet actually lives in. `is_private` is deliberately not used -
#: it also covers loopback, link-local, carrier NAT and documentation space,
#: none of which a fleet is on and two of which are how a scanner gets at
#: the API host's own services or a cloud metadata endpoint.
PRIVATE_NETWORKS = (
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("fc00::/7"),
)

#: One scan at a time. Not a lock: `acquire(blocking=False)` says no at once
#: instead of queueing callers behind a three-second sweep.
_scan_slot = threading.Semaphore(1)

_store: Optional[ServerStore] = None

IPAddress = Union[ipaddress.IPv4Address, ipaddress.IPv6Address]


def configure(store: ServerStore) -> None:
    global _store
    _store = store


def _get_store() -> ServerStore:
    assert _store is not None, "scan.configure() was not called"
    return _store


class ScanRequest(BaseModel):
    #: A CIDR ("172.23.4.0/24"), a dashed range ("172.23.4.1-172.23.4.60"),
    #: or one address.
    range: str = Field(min_length=1, max_length=64)
    #: Which exporter ports to try. Default: both the fleet uses.
    ports: list[int] = Field(default_factory=lambda: sorted(set(EXPORTER_PORTS.values())), max_length=8)


class ScanHit(BaseModel):
    address: str
    port: int
    os: OSKind
    exporter: str
    hostname: Optional[str] = None
    #: The inventory row already scraping this address:port, if any.
    known_as: Optional[str] = None
    known_id: Optional[str] = None


class ScanResult(BaseModel):
    range: str
    addresses: int
    ports: list[int]
    hits: list[ScanHit]


def expand_range(text: str) -> list[IPAddress]:
    """CIDR, a-b range, or a single address -> the addresses to probe.

    Address objects, not strings, so `check_allowed` can classify them
    without parsing each one a second time.
    """
    text = text.strip()
    try:
        if "/" in text:
            net = ipaddress.ip_network(text, strict=False)
            if net.num_addresses > MAX_ADDRESSES + 2:
                raise ValueError(f"{text} is {net.num_addresses} addresses; the most one scan covers is {MAX_ADDRESSES} (a /22)")
            # Hosts only: the network and broadcast addresses never run anything.
            return list(net.hosts()) if net.num_addresses > 2 else list(net)
        if "-" in text:
            lo, hi = (ipaddress.ip_address(p.strip()) for p in text.split("-", 1))
            if lo.version != hi.version:
                raise ValueError("range start and end must be the same address family")
            if int(hi) < int(lo):
                raise ValueError("range end is before its start")
            if int(hi) - int(lo) + 1 > MAX_ADDRESSES:
                raise ValueError(f"the most one scan covers is {MAX_ADDRESSES} addresses")
            return [ipaddress.ip_address(i) for i in range(int(lo), int(hi) + 1)]
        return [ipaddress.ip_address(text)]
    except (ipaddress.AddressValueError, ipaddress.NetmaskValueError) as exc:
        raise ValueError(f"not an address or range: {text}") from exc


def refusal_reason(addr: IPAddress, *, allow_public: bool) -> Optional[str]:
    """Why this address may not be scanned, or None if it may.

    Loopback, link-local, multicast and unspecified are refused whatever the
    flags: the first two are how a scan reaches the API host itself or a
    cloud metadata service, the last two are not hosts. Everything outside
    `PRIVATE_NETWORKS` is "public" and needs UNIDASH_SCAN_ALLOW_PUBLIC.
    """
    if addr.is_loopback:
        return "loopback"
    if addr.is_link_local:
        return "link-local"
    if addr.is_multicast:
        return "multicast"
    if addr.is_unspecified:
        return "unspecified"
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        # ::ffff:10.0.0.1 is 10.0.0.1 in disguise; judge the address inside.
        return refusal_reason(addr.ipv4_mapped, allow_public=allow_public)
    if any(addr in net for net in PRIVATE_NETWORKS):
        return None
    if allow_public:
        return None
    return "public"


def check_allowed(addresses: list[IPAddress], *, allow_public: Optional[bool] = None) -> None:
    """Raise ValueError naming the first address the scanner will not touch.

    Every address is checked rather than the range's ends. A range is at
    most 1024 addresses, so the cost is nothing, and it makes the rule
    obviously right rather than right given an argument about contiguity.
    """
    if allow_public is None:
        allow_public = ALLOW_PUBLIC
    for addr in addresses:
        reason = refusal_reason(addr, allow_public=allow_public)
        if reason == "public":
            raise ValueError(
                f"{addr} is not a private address; scans are limited to RFC 1918 and IPv6 ULA "
                "ranges unless UNIDASH_SCAN_ALLOW_PUBLIC is set"
            )
        if reason is not None:
            raise ValueError(f"{addr} is a {reason} address and cannot be scanned")


def check_ports(ports: list[int], *, allow_any: Optional[bool] = None) -> list[int]:
    """The ports to probe, sorted and de-duplicated, or ValueError."""
    if allow_any is None:
        allow_any = ALLOW_ANY_PORT
    wanted = sorted({p for p in ports if 1 <= p <= 65535})
    if not wanted:
        raise ValueError("no ports to scan")
    if not allow_any:
        unknown = [p for p in wanted if p not in KNOWN_PORTS]
        if unknown:
            raise ValueError(
                f"port(s) {', '.join(map(str, unknown))} are not exporter ports; scans are limited "
                f"to {', '.join(map(str, sorted(KNOWN_PORTS)))} unless UNIDASH_SCAN_ANY_PORT is set"
            )
    return wanted


# Which OS an exporter port implies, from the fleet's port defaults.
_OS_FOR_PORT = {port: kind for kind, port in EXPORTER_PORTS.items()}
_EXPORTER = {OSKind.linux: "node_exporter", OSKind.windows: "windows_exporter"}

_NODE_HOST = re.compile(r'node_uname_info\{[^}]*nodename="([^"]*)"')
_WIN_HOST = re.compile(r'windows_(?:os|cs)_hostname\{[^}]*hostname="([^"]*)"')


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Treat a redirect as a failed fetch.

    urllib follows 3xx by default, and the new location is whatever the
    listener chose - including addresses this module refused to scan. An
    exporter never redirects, so a port that does is not an exporter.
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


#: No proxy: a scan through an environment's HTTP proxy would reach whatever
#: the proxy can, and the address filter above would have judged the wrong
#: host. Built once; the opener is thread-safe for concurrent `open` calls.
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def _probe(address: str, port: int) -> Optional[ScanHit]:
    """One address, one port: does an exporter answer, and what does it call itself?"""
    if not reachable(address, port, timeout=CONNECT_TIMEOUT):
        return None

    kind = _OS_FOR_PORT.get(port, OSKind.linux)
    hostname = None
    try:
        host = f"[{address}]" if ":" in address else address
        req = urllib.request.Request(f"http://{host}:{port}/metrics", headers={"Accept": "text/plain"})
        with _opener.open(req, timeout=READ_TIMEOUT) as resp:
            text = resp.read(READ_BYTES).decode("utf-8", "replace")
        if "windows_" in text:
            kind = OSKind.windows
            m = _WIN_HOST.search(text)
            hostname = m.group(1) if m else None
        elif "node_" in text:
            kind = OSKind.linux
            m = _NODE_HOST.search(text)
            hostname = m.group(1) if m else None
        elif "snmp_" in text:
            # snmp_exporter's own page: the exporter, not a device.
            return None
    except Exception:
        # Something listens, but it did not serve a metrics page (or it
        # tried to redirect us somewhere). Not ours.
        return None

    return ScanHit(address=address, port=port, os=kind, exporter=_EXPORTER[kind], hostname=hostname)


def _sort_key(hit: ScanHit):
    return (hit.known_as is not None, int(ipaddress.ip_address(hit.address)), hit.port)


@router.post("/api/scan", response_model=ScanResult)
def scan(req: ScanRequest, st: ServerStore = Depends(_get_store), who: str | None = Depends(require_write)):
    """Sweep a range for exporters. Sync route: FastAPI runs it in its thread
    pool, and the probes fan out across their own pool inside that."""
    try:
        addresses = expand_range(req.range)
        check_allowed(addresses)
        ports = check_ports(req.ports)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    if not _scan_slot.acquire(blocking=False):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="a scan is already running; wait for it to finish",
        )
    try:
        pairs = [(str(a), p) for a in addresses for p in ports]
        with ThreadPoolExecutor(max_workers=min(WORKERS, len(pairs))) as pool:
            results = list(pool.map(lambda ap: _probe(*ap), pairs))
    finally:
        _scan_slot.release()
    hits = [h for h in results if h is not None]

    # Say which hits are already in the inventory, so the dashboard can tick
    # only the new ones and name the rest - by the rows this caller may see.
    # A scan finds exporters, so a row it names is a server, and the Server
    # admin sees every one; but a super admin can give a network device any
    # port, and the scan must not be how the servers side learns one's name.
    principal = principal_for(who)
    servers = [s for s in st.list() if sees_server(principal, s)]
    for h in hits:
        owner = ServerStore.owner_of(servers, h.address, h.port)
        if owner:
            h.known_as = owner.name
            h.known_id = owner.id

    hits.sort(key=_sort_key)
    # A scan probes the network from this host; who asked, and for what, is
    # worth a line.
    db.audit("network.scanned", actor=who, subject=req.range.strip()[:120],
             addresses=len(addresses), ports=ports, hits=len(hits))
    return ScanResult(range=req.range.strip(), addresses=len(addresses), ports=ports, hits=hits)
