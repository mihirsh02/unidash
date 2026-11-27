"""Self-registration: monitored machines announce their own addresses.

Prometheus has to be told where to scrape, so a host whose address changes -
a laptop moving between office and home, a DHCP lease that moves - stops
being scraped until somebody notices and edits the inventory. This closes
that loop from the other end: the agent on each host (agent/, unidash-agent)
posts the machine's serial number and its current addresses here when they
change and every five minutes regardless, and the inventory follows.

What arrives is matched to a server by serial, or - for a machine that was
added from the dashboard before it could announce - by that row's primary
address, which attaches the serial for next time (see ServerStore.match_in
for why the primary and not any address). A machine nobody has heard of is
created in the `pending` state: scraped, so its metrics are already there,
but raising no alerts and set apart in the dashboard until a person approves
it. UNIDASH_AUTO_APPROVE=1 skips that step for a network where enrolment is
trusted enough.

Who may announce - any one of these is enough (see _authenticate):

  * the machine's own agent key (agentkeys.py) in X-UniDash-Agent-Key, for
    the row the announcement resolves to. This is how an enrolled agent
    announces from then on, with no bearer token at all;
  * a one-time enrolment code (enrolment.py) as the bearer token. How a new
    machine gets in: the reply carries its agent key, and the code is spent;
  * the legacy shared UNIDASH_ENROLL_TOKEN as the bearer token, while it is
    still configured. Deprecated: it admits any machine, for ever, and it was
    written into an installer that gets copied around. Unset it once every
    agent holds a key;
  * nothing, from its own address (open_admission; UNIDASH_OPEN_ENROLMENT,
    on by default): to claim a row with no agent key bound - one a person
    added by scan or by hand, or whose key a person reset - when the
    announcement comes from that row's address; or as a new machine
    announcing from an address it reports, which is created pending, always,
    until an admin approves it.

Only addresses this API can actually reach on the exporter port are added,
checked with a short TCP connect before the inventory is touched. A laptop
reports its Wi-Fi address from a network Prometheus cannot see; adding that
would only create a target that reads as down. The port probed is the one
the machine's row is scraped on, if it has a row - the machine does not get
to say it moved to another port by announcing, and probing the announced
port while scraping the row's would add addresses that read as down.

Announced addresses must be IPv4 literals and may not be loopback, multicast
or unspecified (models.Announcement): the API connects to whatever is sent
here, and a hostname or 127.0.0.1 would point that connection somewhere the
caller chose.

Two more things ride on the announcement (see "Self-update" and "The
outside watcher" below): the agent's own version, which lets an admin ask a
machine to update itself to the script this API ships, and whether the
machine is an outside watcher - the agent that tells Cliq when UniDash
stops answering, which is the one thing UniDash cannot say about itself.

Configure with:
  UNIDASH_ENROLL_TOKEN       deprecated shared secret any agent may present;
                              unset (the goal) means only enrolment codes and
                              agent keys are accepted
  UNIDASH_ENROL_CODES_FILE    where the enrolment codes are kept (default
                              enrolment_codes.json in the data directory)
  UNIDASH_AUTO_APPROVE=1      new machines land as active rather than pending
                              (not one admitted on its address alone)
  UNIDASH_OPEN_ENROLMENT=0    no key-less, code-less announcing at all: only a
                              code or a key admits an agent (default on)
  UNIDASH_ADDRESS_TTL_DAYS    drop an announced address not reported for this
                              long (default 7); hand-added ones are never dropped
  UNIDASH_REACH_TIMEOUT       seconds to wait for the exporter port (default 1.5)
"""

from __future__ import annotations

import hashlib
import ipaddress
import logging
import os
import re
import secrets
import socket
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request, status
from fastapi.responses import FileResponse

from . import DATA_DIR, auth, env_bool, env_float, env_str
from . import observability as obs
from .agentkeys import AgentKeys
from .auth import (
    Principal,
    bearer_token,
    check_not_throttled,
    record_failure,
    require_inventory_write,
    require_read,
    require_servers_admin,
    sees_server,
    side_of,
)
from .db import db
from .enrolment import CodeCreate, CodeInfo, CodeIssued, EnrolmentCodes
from .models import (
    AGENT_VERSION_PATTERN,
    DEFAULT_PORTS,
    AgentUpdate,
    Announcement,
    AnnounceResult,
    OSKind,
    Server,
)
from .store import ServerStore, TargetClash

log = logging.getLogger("unidash.agent")

router = APIRouter()

ENROLL_TOKEN = env_str("UNIDASH_ENROLL_TOKEN")
AUTO_APPROVE = env_bool("UNIDASH_AUTO_APPROVE")
#: Agents with no key and no code may still announce, from their own address:
#: to claim a row a person added (scan or by hand) that has no agent yet, or
#: as a new machine that waits, pending, for an admin's approval. Off with
#: UNIDASH_OPEN_ENROLMENT=0, and then only a code or a key admits one.
OPEN_ENROLMENT = env_bool("UNIDASH_OPEN_ENROLMENT", True)
ADDRESS_TTL = timedelta(days=env_float("UNIDASH_ADDRESS_TTL_DAYS", 7.0))
REACH_TIMEOUT = env_float("UNIDASH_REACH_TIMEOUT", 1.5)

# Filled in by main.py, which owns the store; a module-level import would make
# a cycle.
_store: Optional[ServerStore] = None


def configure(store: ServerStore) -> None:
    global _store
    _store = store
    # A lambda, not `store.list`: main.py hands over a stand-in that builds
    # the store on first use (api/deps.py), and taking the bound method here
    # would build it at import.
    obs.WATCHERS.source = lambda: store.list()
    log.info(
        "agent announcements enabled: one-time enrolment codes and agent keys%s "
        "(%s new machines, prune addresses after %s)",
        " and the deprecated shared UNIDASH_ENROLL_TOKEN" if ENROLL_TOKEN else "",
        "auto-approving" if AUTO_APPROVE else "pending approval for",
        ADDRESS_TTL,
    )
    # Read now, once: what is served for the life of the process is exactly
    # what was hashed here (see bundled_agents).
    shipped = bundled_agents()
    if shipped:
        log.info("agent self-update: shipping %s",
                 ", ".join(f"{kind.value} {a.version}" for kind, a in sorted(shipped.items())))
    else:
        log.warning("agent self-update: no agent build under %s - updates cannot be offered", AGENT_UPDATES_DIR)


# ---------------------------------------------------------------------------
# Self-update
# ---------------------------------------------------------------------------
# The agent updates by running its own installer (the Inno setup on Windows,
# deb/rpm/apk/tar.gz on Linux) silently. Which installer, and its hash, comes
# from a manifest signed by a key UniDash never holds (agent/build.sh signs
# it, in Jenkins's Agent stage; the public half is built into the agent).
# This API only serves the agent/dist its image was built with, in
# AGENT_UPDATES_DIR:
#
#   manifest.txt, manifest.txt.sig, linux/<installer>..., windows/<installer>...
#
# So the version on offer is the one in the repository at the deployed
# commit (agent/VERSION).
# and says, in the announce reply, which version the manifest carries. The
# agent checks the signature and the hash itself, so whoever controls this
# API cannot make a machine run anything the signing key did not sign.
#
#   * The agent asks only when an admin has asked (agent_update_requested, an
#     audited inventory write), or on its own daily check.
#   * The files are served to anyone who can reach /api: they are the same
#     installers anyone installing an agent is handed, and hold no secrets.

#: Where the image keeps agent/dist: /srv/agent-updates (Dockerfile.api), the
#: same relative place from backend/app.
AGENT_UPDATES_DIR = Path(env_str("UNIDASH_AGENT_UPDATES_DIR", "") or Path(__file__).resolve().parents[2] / "agent-updates")

#: Where in it the installers are, as agent/build.sh lays them out.
_INSTALLER_DIRS = ("linux", "windows")

#: `file unidash_agent <version> <os>-<arch>-<format> <file> <sha256>`
_MANIFEST_LINE = re.compile(r"^file unidash_agent (\S+) (linux|windows)-\S+ ([A-Za-z0-9._+-]+) ([0-9a-f]{64})$")


@dataclass(frozen=True)
class BundledAgent:
    version: str
    sha256: str  # of manifest.txt: what the announce reply carries


def parse_manifest(text: str) -> list[tuple[str, OSKind, str, str]]:
    """(version, os, file, sha256) for each installer the manifest lists."""
    out = []
    for line in text.splitlines():
        m = _MANIFEST_LINE.match(line.strip())
        if m and re.match(AGENT_VERSION_PATTERN, m.group(1)):
            out.append((m.group(1), OSKind(m.group(2)), m.group(3), m.group(4)))
    return out


def read_bundled(root: Path) -> dict[OSKind, BundledAgent]:
    """The agent version on offer per OS, from the manifest under `root`.

    No build, or a manifest that lists nothing usable, offers nothing:
    the safe way for this to fail.
    """
    try:
        body = (root / "manifest.txt").read_bytes()
    except OSError:
        return {}
    digest = hashlib.sha256(body).hexdigest()
    return {kind: BundledAgent(version, digest)
            for version, kind, _, _ in parse_manifest(body.decode("utf-8", errors="replace"))}


@lru_cache(maxsize=1)
def bundled_agents() -> dict[OSKind, BundledAgent]:
    """The agents on offer, read once: they are the image's, and change only with it."""
    return read_bundled(AGENT_UPDATES_DIR)


#: How an update's start is spread: this many seconds per machine asked, at
#: least SPREAD_MIN and at most SPREAD_MAX. One machine starts within half a
#: minute; forty or more spread over ten, so a fleet does not download at once.
SPREAD_PER_MACHINE, SPREAD_MIN, SPREAD_MAX = 15, 30, 600


def update_spread(servers) -> int:
    """Seconds an agent may wait before starting its update, given every row."""
    asked = sum(1 for s in servers if s.agent_update_requested)
    return max(SPREAD_MIN, min(SPREAD_MAX, SPREAD_PER_MACHINE * asked))


#: How often the offer stamp is rewritten while the same offer stands: each
#: announcement carries it again, and one write per heartbeat is not needed.
OFFER_RESTAMP = timedelta(minutes=15)


def update_for(server: Server, ann: Announcement) -> Optional[AgentUpdate]:
    """What to tell this agent to update to, or None.

    Only when an admin asked for it on the row, the agent reports a version
    at all, and that version is not the one on offer. "Not the one on offer"
    rather than "older": the build in the image is the one this deployment
    stands behind, and moving a host back to it is as legitimate as forward.
    """
    shipped = bundled_agents().get(ann.os)
    if not server.agent_update_requested or shipped is None or not ann.agent_version:
        return None
    if ann.agent_version == shipped.version:
        return None
    return AgentUpdate(version=shipped.version, sha256=shipped.sha256)


@lru_cache(maxsize=1)
def agent_keys() -> AgentKeys:
    """The per-machine key file (agentkeys.py), beside the inventory.

    Built on first use rather than at import: the session secret it derives
    keys from is only settled once auth has loaded its configuration.
    """
    path = Path(os.getenv("UNIDASH_AGENT_KEYS_FILE") or DATA_DIR / "agent_keys.json")
    return AgentKeys(path, auth.config.secret)


@lru_cache(maxsize=1)
def enrolment_codes() -> EnrolmentCodes:
    """The one-time enrolment codes (enrolment.py), beside the agent keys.

    Built on first use for the same reason as agent_keys, and so a test can
    replace it with one in a directory of its own.
    """
    path = Path(os.getenv("UNIDASH_ENROL_CODES_FILE") or DATA_DIR / "enrolment_codes.json")
    return EnrolmentCodes(path)


KEY_REFUSED = (
    "This machine's agent key is missing or wrong, so the announcement was refused. "
    "If the agent was reinstalled, an admin can reset the agent key on the server's page "
    "and re-run the installer with a new one-time enrolment code; that announcement is "
    "issued a new key."
)

#: The throttle counter every announcement failure is counted on - the same
#: one the shared token always used (auth.require_bearer's `what`).
THROTTLE_ROUTE = "enrollment"

NOT_ENROLLED = (
    "No valid enrolment code, enrolment token or agent key was presented. "
    "An admin can create a one-time enrolment code in the dashboard for this machine."
)
KEY_NOT_ACCEPTED = (
    "The agent key was not accepted and no enrolment code was presented. If this machine "
    "was deleted from the inventory or its agent key was reset, re-enrol it with a new "
    "one-time enrolment code."
)
CODE_UNUSABLE = {
    "used": "This enrolment code has already been used; each code enrols one machine. "
            "Ask an admin for a new one.",
    "expired": "This enrolment code has expired. Ask an admin for a new one.",
    "revoked": "This enrolment code was revoked. Ask an admin for a new one.",
    # Worded without "enrolment code": the agents drop a code whose refusal
    # says that, and this one is only busy.
    "active": "This code is being used by another announcement right now; try again shortly.",
}
#: Says "enrolment code" on purpose: an agent drops a code whose refusal
#: does, and this one will not start working on a retry.
CODE_SERVERS_ONLY = (
    "An enrolment code enrols a server, not a network device. Add a network device "
    "from the dashboard's network side instead."
)


def _own_networks() -> list[ipaddress.IPv4Network]:
    """The /24s this API itself sits on - the compose network, typically.

    An announced address there is one of the stack's own containers
    (postgres:5432, prometheus:9090), not a monitored machine; probing it on a
    port the caller chose would let the token holder map the inside of the
    stack. Computed from the host's own addresses so nothing has to know the
    compose subnet.
    """
    nets = []
    try:
        infos = socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
    except OSError:
        return nets
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if not ip.is_loopback:
            nets.append(ipaddress.ip_network(f"{ip}/24", strict=False))
    return nets


def announceable(addresses: list[str]) -> list[str]:
    """The announced addresses worth probing: none on the stack's own networks."""
    own = _own_networks()
    return [a for a in addresses if not any(ipaddress.ip_address(a) in n for n in own)]


def _get_store() -> ServerStore:
    assert _store is not None, "agent.configure() was not called"
    return _store


def open_admission(request: Request, addresses: list[str], owner: Optional[Server]) -> Optional[str]:
    """Why an agent with no key and no code may announce, or None.

    'adopt': the row it resolves to has no agent key bound - a person added it
    (scan or by hand), or reset its key on the server's page - and the
    announcement comes from one of that row's own addresses: the machine the
    person added, or let re-enrol, is the one speaking. A stale key it still
    sends is no matter; settle() issues the row's current one. 'new': no
    row, and it comes from one of the addresses it reports, so it cannot
    enrol another machine's; it is created pending (never auto-approved) and
    an admin approves it.

    Never for a network device, and never with OPEN_ENROLMENT off.
    """
    if not OPEN_ENROLMENT or request.client is None:
        return None
    client = request.client.host
    if owner is not None:
        if (owner.os != OSKind.network and client in owner.addresses
                and agent_keys().check(owner.id, None) == "unbound"):
            return "adopt"
        return None
    return "new" if client in addresses else None


def _authenticate(
    request: Request, authorization: Optional[str], presented: Optional[str], owner: Optional[Server],
    ann_addresses: Optional[list[str]] = None,
) -> Optional[str]:
    """Admit an announcement, or raise 401. Returns the enrolment code to spend, if any.

    In this order, and the first that holds is enough:

    1. The legacy shared token as the bearer, when one is configured.
    2. The agent key of the row this announcement resolves to. An enrolled
       agent needs nothing else, which is what lets the shared token be
       retired. A code offered alongside a valid key is left unspent.
    3. An active enrolment code as the bearer. Claimed here, and spent by the
       route only once the announcement has been recorded - so a probe that
       fails, or a 409, leaves the code usable for the next try.

    None of these decides whether the announcement may touch a row whose
    agent has bound its key: the route still refuses that (403) unless the
    matching key came too. A code enrols a new machine or an unbound row; it
    cannot take over a bound one.

    Failures are counted on the route's throttle counter, as the shared token's
    always were, and the caller checks that counter before anything else.
    Except a failure that offered no bearer at all, only a key: a key is a
    256-bit HMAC nobody can guess at, and an agent whose row was deleted or
    whose key was reset keeps retrying every 30 seconds - counted, it would
    hold every other agent behind the same gateway address in the throttle.
    """
    supplied = bearer_token(authorization)
    if ENROLL_TOKEN and supplied and secrets.compare_digest(
        supplied.encode("utf-8"), ENROLL_TOKEN.encode("utf-8")
    ):
        return None
    if presented and owner is not None and agent_keys().holds(owner.id, presented):
        return None
    if not supplied:
        if open_admission(request, ann_addresses or [], owner) is not None:
            return None
        detail = KEY_NOT_ACCEPTED if presented else NOT_ENROLLED
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=detail)
    codes = enrolment_codes()
    claimed = codes.claim(supplied)
    if claimed is not None:
        return claimed
    state = codes.state_of(supplied)
    record_failure(request, route=THROTTLE_ROUTE)
    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail=CODE_UNUSABLE.get(state, NOT_ENROLLED),
    )


def reachable(address: str, port: int, timeout: float = REACH_TIMEOUT) -> bool:
    """Does anything accept a TCP connection at address:port? Shared with scan.py."""
    try:
        with socket.create_connection((address, port), timeout=timeout):
            return True
    except OSError:
        return False


# One small pool for the life of the process. Announcements arrive once a
# minute per host, and a pool built and torn down per request cost more than
# the one or two connects it ran.
_probes = ThreadPoolExecutor(max_workers=8, thread_name_prefix="unidash-probe")


def check_reachability(addresses: list[str], port: int) -> tuple[list[str], list[str]]:
    """Split addresses into those the exporter answers at from here and the rest.

    In parallel: a host can report several, and each unreachable one costs
    the full timeout. Order is preserved so the first reported address stays
    first when it becomes a new row's primary.
    """
    if len(addresses) == 1:
        results = [reachable(addresses[0], port)]
    else:
        results = list(_probes.map(lambda a: reachable(a, port), addresses))
    up = [a for a, ok in zip(addresses, results, strict=False) if ok]
    down = [a for a, ok in zip(addresses, results, strict=False) if not ok]
    return up, down


def probe_port(ann: Announcement, owner: Optional[Server]) -> int:
    """Which port to probe the announced addresses on.

    The row's, when the announcement lands on an existing row: that is the
    port Prometheus scrapes, so it is the only port on which "reachable"
    means "will scrape". For a new machine there is no row yet, so the
    announcement's port, or the OS default when it gave none - the same
    choice the store makes when it creates the row.
    """
    if owner is not None:
        return owner.port
    return ann.port if ann.port is not None else DEFAULT_PORTS[ann.os]


def probes_by_tcp(ann: Announcement, owner: Optional[Server]) -> bool:
    """Whether "reachable" can be asked with a TCP connect: for every row but
    a network device, whose port is SNMP's (models.DEFAULT_PORTS). The row's
    kind when there is one, as probe_port takes the row's port."""
    return (owner.os if owner is not None else ann.os) != OSKind.network


# The reply echoes the row; its serial is the one thing the agent already
# knows, and the API never returns serials (api/servers.py, HIDDEN).
@router.post("/api/agent/announce", response_model=AnnounceResult, response_model_exclude={"server": {"serial"}})
def announce(
    ann: Announcement,
    request: Request,
    authorization: Optional[str] = Header(default=None),
    st: ServerStore = Depends(_get_store),
):
    """A machine reporting where it is.

    Idempotent and cheap to repeat: an announcement that changes nothing
    stamps the addresses as still current and returns. Runs in the thread
    pool (sync route), so the reachability probes do not block the loop.
    """
    # An address that must wait is refused before any credential is looked at.
    check_not_throttled(request, route=THROTTLE_ROUTE)
    presented = request.headers.get("x-unidash-agent-key") or None
    # Resolve the row first: the agent key is checked against it, and the
    # probe has to run on the port the row is actually scraped on. `match` is
    # read-only; the store applies the same rule again under its lock when it
    # writes.
    owner = st.match(ann)
    code = _authenticate(request, authorization, presented, owner, ann.addresses)
    # Admitted on neither a code, a token nor a key it holds: on its address.
    holds = presented is not None and owner is not None and agent_keys().holds(owner.id, presented)
    opened = None if (code or holds or bearer_token(authorization)) else open_admission(request, ann.addresses, owner)
    if opened is not None and ann.os == OSKind.network:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=CODE_SERVERS_ONLY)
    if opened is not None:
        db.audit("agent.open_admission", actor="agent", subject=owner.id if owner else None,
                 how=opened, hostname=ann.hostname, addresses=ann.addresses,
                 client=request.client.host if request.client else None)
    try:
        return _accept(ann, presented, owner, st, code, opened)
    finally:
        # A no-op once spent; after any failure it frees the code for a retry.
        if code is not None:
            enrolment_codes().release(code)


def _accept(
    ann: Announcement, presented: Optional[str], owner: Optional[Server], st: ServerStore,
    code: Optional[str], opened: Optional[str] = None,
) -> AnnounceResult:
    """The announcement, once it is admitted: key check, probe, record, reply."""
    keys = agent_keys()
    if owner is not None and keys.check(owner.id, presented) == "refused":
        # A row whose agent has bound its key, and this is not that agent -
        # or it is, after a reinstall that lost the key. Either way a person
        # decides (the reset on the server's page); nothing is changed.
        db.audit("agent.key_refused", actor="agent", subject=owner.id, name=owner.name,
                 addresses=ann.addresses, key_presented=presented is not None)
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=KEY_REFUSED)
    if code is not None and OSKind.network in (ann.os, owner.os if owner is not None else ann.os):
        # An enrolment code enrols a SERVER. No agent this API ships runs on a
        # network device - those are added by hand, and snmp-exporter asks
        # them - and a code is made by the super admin or the Server admin,
        # whose side is the servers. Admitting a network device on one would
        # let the Server admin put a row on the network side by handing a
        # code to something that announces as a switch. Nothing is spent: the
        # route releases the code.
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=CODE_SERVERS_ONLY)
    port = probe_port(ann, owner)
    # Not named `reachable`: that is the module's probe function, and shadowing
    # it here would make the next line of this route that wants to probe an
    # address fail on a list. The stack's own networks are never probed.
    candidates = announceable(ann.addresses)
    if not probes_by_tcp(ann, owner):
        # SNMP is UDP: a TCP connect to 161 is refused by every device that
        # answers SNMP perfectly well, and would have kept each of its
        # addresses off the row. Whether it answers is the unidash_snmp
        # scrape's `up` to say.
        up, down = list(candidates), []
    else:
        # Only addresses new to the row: one already on it is stamped whether
        # it answers or not, so probing it every minute decided nothing - and
        # one that stopped answering held a probe thread for the timeout on
        # every announcement. Left out of both lists, not counted as up, so an
        # address removed since `match` is not re-added without a probe.
        known = set(owner.addresses) if owner is not None else set()
        fresh = [a for a in candidates if a not in known]
        up, down = check_reachability(fresh, port) if fresh else ([], [])
    down += [a for a in ann.addresses if a not in candidates]
    shipped = bundled_agents().get(ann.os)
    try:
        result = st.record_announcement(
            # A machine in on its own word waits for a person, whatever the setting.
            ann, up, down, auto_approve=AUTO_APPROVE and opened != "new", prune_after=ADDRESS_TTL,
            agent_current=shipped.version if shipped else None,
        )
    except TargetClash as exc:
        # Every address this "new" machine reported is already scraped as
        # some other row. Most likely a second agent on a machine that is
        # already in the inventory under a different serial (a reinstall
        # that changed the BIOS string, a VM cloned with its disk). A person
        # has to decide which row is the machine; the API must not guess.
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    # Bind the key the agent sent back, or hand it the one it should hold.
    issued = keys.settle(result.server.id, presented)
    if code is not None:
        # Spent only now, with the announcement recorded and the key in the
        # reply: from here on the agent announces with that key.
        enrolment_codes().spend(code, result.server.id)
        db.audit("agent.code_used", actor="agent", subject=result.server.id,
                 name=result.server.name, code=code, created=result.created)
    if result.created or result.adopted:
        # A machine joining the inventory - or claiming a row that had no
        # serial yet - on the strength of an enrolment code or the shared token.
        db.audit("server.announced", actor="agent", subject=result.server.id,
                 name=result.server.name, created=result.created, adopted=result.adopted,
                 addresses=result.server.addresses, by="code" if code else "token or key")
    elif result.added or result.pruned:
        # Addresses changing on an existing row are what decides what
        # Prometheus scrapes as that machine; they used to reach the log only.
        db.audit("server.addresses_announced", actor="agent", subject=result.server.id,
                 name=result.server.name, added=result.added, pruned=result.pruned)
    if result.created or result.adopted or result.added or result.pruned:
        log.info(
            "announce %s (%s): %s%s%s%s",
            ann.hostname,
            ann.serial,
            "created " if result.created else "",
            "adopted " if result.adopted else "",
            f"added {result.added} " if result.added else "",
            f"pruned {result.pruned}" if result.pruned else "",
        )
    if (owner is not None and owner.agent_version and ann.agent_version
            and owner.agent_version != ann.agent_version):
        # What a self-update looks like from here, or somebody re-running an
        # installer: either way the code on that machine changed.
        db.audit("agent.version_changed", actor="agent", subject=result.server.id,
                 name=result.server.name, previous=owner.agent_version, version=ann.agent_version)
    update = update_for(result.server, ann)
    if update is not None:
        update = update.model_copy(update={"spread": update_spread(st.list())})
        log.info("announce %s: offering agent %s in place of %s (start within %d s)",
                 result.server.name, update.version, ann.agent_version, update.spread)
        offered = result.server.agent_update_offered
        now = datetime.now(timezone.utc)
        if offered is None or now - offered >= OFFER_RESTAMP:
            st.update(result.server.id, lambda s: s.model_copy(update={"agent_update_offered": now}))
    return result.model_copy(update={"agent_key": issued, "update": update})


def _update_file(name: str) -> Path:
    """An agent update file by name; only what the manifest lists, or the manifest itself."""
    if name in ("manifest.txt", "manifest.txt.sig"):
        path = AGENT_UPDATES_DIR / name
    else:
        try:
            listed = {f for _, _, f, _ in parse_manifest((AGENT_UPDATES_DIR / "manifest.txt").read_text("utf-8"))}
        except OSError:
            listed = set()
        if name not in listed:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No such agent update file")
        path = next((AGENT_UPDATES_DIR / d / name for d in _INSTALLER_DIRS if (AGENT_UPDATES_DIR / d / name).is_file()),
                    AGENT_UPDATES_DIR / name)
    if not path.is_file():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="This image carries no agent build")
    return path


@router.get("/api/agent/updates/{name}")
def agent_update_manifest(name: str):
    """manifest.txt and its signature, as built (see "Self-update")."""
    if name not in ("manifest.txt", "manifest.txt.sig"):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No such agent update file")
    return FileResponse(_update_file(name), headers={"Cache-Control": "no-store"})


@router.get("/api/agent/updates/files/{name}")
def agent_update_file(name: str):
    """One installer the manifest lists; the agent checks its hash and the signature."""
    return FileResponse(_update_file(name), media_type="application/octet-stream", filename=name)


@router.get("/api/agent/updates/{channel}/{name}")
def agent_update_channel_manifest(channel: str, name: str):
    """The same, under the agent's channel (update.go: <base>/<channel>/manifest.txt); only "stable" exists."""
    if channel != "stable":
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No such agent update channel")
    return agent_update_manifest(name)


@router.get("/api/agent/version")
def agent_version(_: Optional[str] = Depends(require_read)):
    """The agent versions this API ships, for the dashboard's "update available".

    Versions only - no hash, no script - behind the same gate as the
    inventory the dashboard compares them with.
    """
    return {kind.value: a.version for kind, a in bundled_agents().items()}


@router.post("/api/servers/{server_id}/agent-key/reset", status_code=status.HTTP_204_NO_CONTENT)
def reset_agent_key(
    server_id: str,
    principal: Optional[Principal] = Depends(require_inventory_write),
    st: ServerStore = Depends(_get_store),
):
    """Let this machine's agent be issued a new key - after a reinstall lost the old one.

    Admin only: it is exactly the step that lets a different agent speak for
    the machine, so it is kept to the people who could reassign it anyway -
    the super admin, and the admin of the machine's side, who can reassign
    every row there. Not a domain moderator, which can move a machine only
    between the domains it holds. The gate lets any writer through and the
    row decides, as every server route does: 404 for a machine this caller
    cannot see, so an id on the other side confirms nothing, and 403 for one
    it can see and is not the side's admin of.

    The old key stops admitting announcements at once; the reinstalled agent
    gets in with a new enrolment code (or the legacy token, while it is set)
    and that announcement is issued the new key.
    """
    server = st.get(server_id)
    if server is None or not sees_server(principal, server):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No such server")
    if principal is not None and not principal.admin_of(side_of(server)):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only a super admin or the admin of this machine's side can reset its agent key",
        )
    agent_keys().reset(server_id)
    db.audit("agent.key_reset", actor=_actor(principal), subject=server_id, name=server.name)


# ---------------------------------------------------------------------------
# Enrolment codes - the admin's side
# ---------------------------------------------------------------------------
# Admin only, all three: a code is exactly the thing that lets a machine into
# the inventory, so it is kept to the people who could add one by hand - and
# add it anywhere, since an enrolled machine lands unfiled and a domain moderator
# may not make an unfiled row. That is the super admin and the Server admin:
# a code enrols a server and never a network device (`_accept`), every row
# one can make is on the servers side, and the Server admin holds that side
# whole. The list is every code there is, which is every code for a server.
# The code itself is in the reply to POST and nowhere else - not in the list,
# not in the audit log, not in the file.


def _actor(principal: Optional[Principal]) -> str:
    return principal.username if principal else "admin"


@router.post("/api/agent/enrolment-codes", response_model=CodeIssued, status_code=status.HTTP_201_CREATED)
def create_enrolment_code(body: CodeCreate, principal: Optional[Principal] = Depends(require_servers_admin)):
    """A one-time code for enrolling one new machine; shown only in this reply."""
    issued = enrolment_codes().create(ttl_minutes=body.ttl_minutes, note=body.note.strip())
    db.audit("agent.code_created", actor=_actor(principal), subject=issued.id,
             note=issued.note, expires_at=issued.expires_at.isoformat())
    return issued


@router.get("/api/agent/enrolment-codes", response_model=list[CodeInfo])
def list_enrolment_codes(principal: Optional[Principal] = Depends(require_servers_admin)):
    """Recent codes, newest first, with what became of each. Never the codes themselves."""
    return enrolment_codes().list()


@router.delete("/api/agent/enrolment-codes/{code_id}", status_code=status.HTTP_204_NO_CONTENT)
def revoke_enrolment_code(code_id: str, principal: Optional[Principal] = Depends(require_servers_admin)):
    """Withdraw a code before it is used. A spent code stays listed as used."""
    info = enrolment_codes().revoke(code_id)
    if info is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No such enrolment code")
    db.audit("agent.code_revoked", actor=_actor(principal), subject=code_id,
             note=info.note, state=info.state)
