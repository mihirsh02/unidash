"""Server inventory model.

One Server row is both a dashboard entry and a Prometheus scrape target, which
is why the exporter port is derived from the OS rather than asked for: an
operator adding a machine knows it is a Windows box, not that Windows Exporter
listens on 9182.

The database entries a row lists and the role and threshold models live in
models_databases.py and models_thresholds.py, and are re-exported here.
"""

from __future__ import annotations

import ipaddress
import re
from datetime import datetime, timedelta, timezone
from enum import Enum
from typing import Literal, Optional
from uuid import uuid4

from pydantic import BaseModel, Field, computed_field, field_validator, model_validator
from .text import clean_text

from . import env_float
from . import thresholds as _thresholds
from .models_databases import (
    DATABASE_PORTS as DATABASE_PORTS,
    MAX_DATABASES as MAX_DATABASES,
    DatabaseEngine as DatabaseEngine,
    DatabaseEntry as DatabaseEntry,
    _check_databases as _check_databases,
)
from .models_thresholds import (
    ServerRole as ServerRole,
    ThresholdLevel as ThresholdLevel,
    ThresholdOverrides as ThresholdOverrides,
)


class ServerState(str, Enum):
    """Where a machine sits in its life, which decides how it is monitored.

    A single ``enabled`` boolean could not express the difference between "this
    box is off for the weekend, do not page me" and "this box is gone, keep the
    record" - and both are ordinary things to want.

    active    scraped, and alerts fire normally.
    inactive  still scraped, so its metrics appear whenever it happens to be
              on and the dashboard shows them, but it raises no alerts at all.
              A spare that is off most of the time is not an incident, and
              neither is its disk filling up while nobody uses it.
    pending   announced itself (see agent.py) and nobody has approved it yet.
              Scraped like the others, so its metrics are already there when
              someone looks, but it raises no alerts and is set apart in the
              dashboard until a person clicks Approve. A borrowed token or a
              mistyped script must not be able to grow the alerting fleet.
    archived  gone, but remembered. Not scraped at all - it leaves the
              service-discovery document - and hidden from every list in the
              dashboard except the Archived view. The record, its addresses,
              domain and serial stay, so a decommissioned box that comes back
              is restored with one click rather than re-added from scratch,
              and its history in Prometheus stays attached to the same id.
    trashed   on its way out. Like archived - not scraped, hidden - but with
              a clock: a trashed row is deleted for good TRASH_TTL_DAYS after
              it was trashed, unless restored first. Deleting a server is a
              one-way door; this is the landing on the other side of it.
    """

    active = "active"
    inactive = "inactive"
    pending = "pending"
    archived = "archived"
    trashed = "trashed"


#: How long a trashed server waits before it is deleted for good.
TRASH_TTL_DAYS = env_float("UNIDASH_TRASH_DAYS", 7.0)


class OSKind(str, Enum):
    """Determines both the default exporter port and the metric dialect."""

    linux = "linux"
    windows = "windows"
    network = "network"


class PlatformKind(str, Enum):
    """What a machine runs *on*, when that is not its own hardware.

    Orthogonal to `os`, which picks the metric dialect: a WSL distribution is
    Linux and speaks node_exporter like any other Linux box, but it lives
    inside a Windows machine and goes away when that machine does. A virtual
    machine is the same idea for any OS - a guest on Hyper-V, VMware, KVM or
    a cloud - and joined here without touching the dialects.

    Only ever what a person (or the machine's own agent) said. The dashboard
    also recognises both kinds by itself - WSL from the kernel release, a VM
    from the firmware's DMI table - and shows what it detected for a row with
    no value here; a value here outranks detection. A container would be the
    next member.
    """

    wsl = "wsl"
    vm = "vm"


class DeviceType(str, Enum):
    """What a network device is, which decides what it is asked for.

    Only a row with os=network has one; every other row's is None. It picks
    the SNMP modules the unidash_snmp job asks the exporter for (the file_sd
    writer turns it into the `device_type` label the job relabels on - see
    prometheus.yml), and the panels the device's page shows. A network row
    nobody typed is a switch, which is what every network row was before
    there was a choice (store_migrate._migrate).

    switch    a switch
    router    a router
    firewall  a firewall
    nas       network storage
    wap       a wireless access point or its controller
    nic       a network card or out-of-band management controller with its
              own address: iLO, iDRAC, IPMI, CIMC
    ups       an uninterruptible power supply
    pdu       a power distribution unit
    sensor    an environmental sensor: temperature, humidity

    In this order everywhere a list is shown (src/lib/deviceTypes.js).
    """

    switch = "switch"
    router = "router"
    firewall = "firewall"
    nas = "nas"
    wap = "wap"
    nic = "nic"
    ups = "ups"
    pdu = "pdu"
    sensor = "sensor"


#: What a network row is when nobody said.
DEFAULT_DEVICE_TYPE = DeviceType.switch


#: The port each kind of machine is reached at, by default.
#:   Linux   -> Node Exporter, TCP 9100
#:   Windows -> Windows Exporter, TCP 9182
#:   Network -> the device's own SNMP agent, UDP 161
#:
#: A network device is the odd one out: nothing of ours runs on it, so the
#: port is not an exporter's. Prometheus scrapes snmp-exporter in the stack
#: (the unidash_snmp job) and hands it the device as the target, and the
#: exporter walks the device over SNMP - so the row's port is the one SNMP
#: answers on, passed through as `target=host:port` when it is not 161. It
#: was 9116, snmp_exporter's own port, from when the exporter was imagined
#: running beside each device; store_migrate._migrate moves rows stored with it.
#: UDP, too, so nothing that probes a row with a TCP connect (agent.py,
#: scan.py) may judge a network row by one.
DEFAULT_PORTS: dict[OSKind, int] = {
    OSKind.linux: 9100,
    OSKind.windows: 9182,
    OSKind.network: 161,
}

#: What a network row stored before DEFAULT_PORTS[network] was 161 carries.
LEGACY_NETWORK_PORT = 9116

# Hostname or IPv4 literal. Deliberately strict: this string is concatenated
# into a Prometheus target, so a stray space or comma would corrupt the
# generated file_sd document.
_ADDRESS_RE = re.compile(
    r"^(?:"
    r"(?:\d{1,3}\.){3}\d{1,3}"
    r"|"
    r"(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*"
    r")$"
)

#: How many addresses one machine may be reached at: two. A laptop has an
#: office address and a home one; a server has a management NIC and a data
#: NIC. It was eight, and a laptop that moved between networks collected one
#: per network until the list was mostly places it no longer was. When a
#: machine reports a third, the announcement replaces the stalest of the two
#: (ServerStore.record_announcement), and so does an address added by hand
#: or from a scan (ServerStore.add_or_absorb); a row stored with more is
#: trimmed to its two freshest on read (store_migrate._migrate).
MAX_ADDRESSES = 2

#: How many addresses an announcement may REPORT. More than a row may hold:
#: a laptop with Wi-Fi, Ethernet, a VPN and a Hyper-V switch reports all
#: four, and refusing the announcement would stop the machine announcing at
#: all. The row keeps two of them (record_announcement); this only bounds
#: the request.
MAX_ANNOUNCED_ADDRESSES = 16

#: What an agent version may look like: "2026.09.26", "2026.09.26-1".
AGENT_VERSION_PATTERN = r"^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$"


#: What Server derives from its other fields (`computed_field`). Strip these
#: before feeding a dump back into the model, or a stale `address` rides along
#: beside the `addresses` it was computed from.
COMPUTED_FIELDS = frozenset({"address", "expires_at", "dormant_addresses", "effective_thresholds"})


def _check_one_address(v: str) -> str:
    v = v.strip()
    if not _ADDRESS_RE.match(v):
        raise ValueError(f"{v!r} must be an IPv4 address or hostname")
    if all(part.isdigit() for part in v.split(".")) and v.count(".") == 3:
        if any(int(part) > 255 for part in v.split(".")):
            raise ValueError(f"{v!r} is not a valid IPv4 address")
    return v


def _clean_addresses(values: list[str], limit: int = MAX_ADDRESSES) -> list[str]:
    """Validate, trim and de-duplicate, keeping the order given.

    Order matters: the first address is the *primary* - what the dashboard
    shows when the machine is unreachable at every address, and what a client
    that only knows one address (`address`) gets back.
    """
    seen: set[str] = set()
    out: list[str] = []
    for raw in values:
        v = _check_one_address(raw)
        if v in seen:
            continue
        seen.add(v)
        out.append(v)
    if not out:
        raise ValueError("at least one address is required")
    if len(out) > limit:
        raise ValueError(
            f"at most {limit} addresses per server" if limit == MAX_ADDRESSES
            else f"at most {limit} addresses per announcement"
        )
    return out


class ServerBase(BaseModel):
    """One machine, reachable at one or more addresses.

    Identity is the row, not the address. A machine that moves between
    networks - a laptop on the office LAN by day and home Wi-Fi by night, a
    host with two NICs - is one server with several addresses, and every one
    of them is scraped under the same `server_id`. That label, not the
    `instance` Prometheus derives from the address, is what the dashboard and
    the alert rules identify a machine by, so its history and its alerts
    follow it from one address to the next.

    `address` is still accepted on input as shorthand for a single-entry
    `addresses` list, and is returned as the primary address, so a client that
    only knows about one address keeps working.
    """

    name: str = Field(min_length=1, max_length=64)
    addresses: list[str] = Field(
        min_length=1,
        max_length=MAX_ADDRESSES,
        description="IPs or hostnames this machine answers at; the first is primary",
    )
    os: OSKind
    # What a network device is (DeviceType); None for every other row, and
    # never None for a network one - _network_rules below sees to both.
    device_type: Optional[DeviceType] = None
    port: Optional[int] = Field(default=None, ge=1, le=65535)
    state: ServerState = ServerState.active
    # Which domain this machine belongs to, by domain id, or None for
    # unassigned. A plain string rather than a relation: the API checks the id
    # exists on write, and a dangling reference degrades to "unassigned"
    # rather than breaking the row - see the note in domains.py. Always None
    # for a network device: domains are the servers' side of the house, and
    # the network side is seen whole by the accounts that see it.
    domain: Optional[str] = Field(default=None, max_length=64)
    # What the machine calls itself when it announces (agent.py): the BIOS
    # serial number, which survives reinstalls and network moves alike. Set
    # by the first announcement that matches this row, or by hand. None for
    # a row that has only ever been added from the dashboard.
    serial: Optional[str] = Field(default=None, max_length=128)
    # What the machine's exporter says its own name is - CIPL1235, the asset
    # tag. Remembered rather than read live, which is the whole point: a
    # machine that moves leaves its old row silent, and a silent row reports
    # no hostname to be recognised by. Written by reconcile.py from what is
    # scraped, so nobody types it; None until the row has been scraped once.
    #
    # Not an identity on its own - a WSL distribution reports its Windows
    # host's name, so rows with platform=wsl are excluded everywhere this is
    # used for matching.
    hostname: Optional[str] = Field(default=None, max_length=253)
    # When each address was last reported by the machine itself. Only
    # announced addresses have an entry; one added by hand has none and is
    # never pruned. What lets a laptop's stale DHCP leases fall off the list
    # without anyone tidying up.
    address_seen: dict[str, datetime] = Field(default_factory=dict)
    # When the row went into the trash; the purge counts from here. Set by
    # the route that moves it there, cleared when it is restored.
    trashed_at: Optional[datetime] = None
    # WSL or a VM, or None for a machine on its own hardware. Set by the
    # machine's own announcement (WSL can tell), or by an admin from the
    # detail page's "Runs on"; the dashboard reads the kernel and the firmware
    # for a row with neither. See PlatformKind.
    platform: Optional[PlatformKind] = None
    # The id of the server this one runs inside - the Windows laptop a WSL
    # distribution lives in. Like `domain`, a plain id checked on write; a
    # dangling reference reads as "no host". Set by an announcement that
    # carries the host's serial (Windows interop can read it from inside
    # WSL), or by hand from the detail page. The file_sd writer turns it into
    # the `host_server_id` label the ServerDown inhibit rule keys on.
    host_id: Optional[str] = Field(default=None, max_length=64)
    # What the machine is for, and so which line its CPU, memory and disk are
    # held to (thresholds.py). Set by a person from the dashboard; a row
    # nobody has classified is general, and so is every network device.
    role: ServerRole = ServerRole.general
    # This machine's own lines for any of its metrics, overriding its role's.
    # None, the usual case, is "the role's lines for everything".
    thresholds: Optional[ThresholdOverrides] = None
    # Which version of the UniDash agent last announced for this machine
    # (agent/VERSION, built into the binary), and when. None for a machine whose
    # agent predates versions, or that has no agent at all. Written by the
    # announcement only; the dashboard compares it with the version the API
    # ships (agent.bundled_agents) to say whether an update is available.
    agent_version: Optional[str] = Field(default=None, max_length=32)
    agent_seen: Optional[datetime] = None
    # An admin asked for this machine's agent to update itself. The next
    # announcement that reports another version is answered with the shipped
    # manifest's version and hash (AnnounceResult.update); the one that
    # reports the shipped version clears this. See agent.py.
    agent_update_requested: bool = False
    # The last thing the agent said about its update: downloading, installing,
    # verifying, ok or failed, with the version and when. Written by the
    # announcement only; the Agents tab reads it (api/admin_panel.py agents).
    agent_update: Optional[AgentUpdateReport] = None
    # When an announcement last carried the update offer back to this agent:
    # from then it is the agent's random spread, not its next check-in, that
    # the Agents tab waits on. Cleared with agent_update_requested.
    agent_update_offered: Optional[datetime] = None
    # When this machine's agent last announced as an outside watcher - the
    # agent that checks, from outside the stack, whether UniDash answers, and
    # tells Cliq when it does not (agent/README.md, --watch-webhook).
    # Published as unidash_outside_watcher_seen_timestamp_seconds, so a
    # watcher that has gone quiet is noticed (OutsideWatcherSilent).
    watcher_seen: Optional[datetime] = None
    # The database servers this machine runs, each watched by its own
    # exporter (see DatabaseEngine). Empty for most machines. The file_sd
    # writer turns the postgres and mysql entries into targets of their own,
    # in a second document (store._write_targets); SQL Server needs none.
    databases: list[DatabaseEntry] = Field(default_factory=list, max_length=MAX_DATABASES)

    @model_validator(mode="before")
    @classmethod
    def _address_shorthand(cls, data):
        """Accept `address` as a one-item `addresses`.

        Stored rows from before addresses were a list carry `address` only,
        and so does the Add-server form. When both are present `addresses`
        wins: `address` is then just the primary echoed back by a previous
        read, and must not overwrite the list it was derived from.
        """
        if isinstance(data, dict):
            data = dict(data)
            single = data.pop("address", None)
            if not data.get("addresses") and single is not None:
                data["addresses"] = [single]
        return data

    @field_validator("name")
    @classmethod
    def _clean_name(cls, v: str) -> str:
        """Strip it, and refuse what is left if there is nothing left.

        `min_length=1` runs before this and passes a single space, which this
        then stripped to "". The request model was therefore valid with an
        empty name, and the route's own `Server(**row)` - which applies the
        same min_length to the cleaned value - raised ValidationError outside
        any handler: a 500 from a one-character body. Announce already did it
        this way (see `_strip` below); this did not.
        """
        return clean_text(v, field="name")

    @field_validator("addresses")
    @classmethod
    def _check_addresses(cls, v: list[str]) -> list[str]:
        return _clean_addresses(v)

    @field_validator("serial", "host_id")
    @classmethod
    def _clean_serial(cls, v: Optional[str]) -> Optional[str]:
        v = (v or "").strip()
        return v or None

    @field_validator("databases")
    @classmethod
    def _check_databases(cls, v: list[DatabaseEntry]) -> list[DatabaseEntry]:
        return _check_databases(v)

    @model_validator(mode="after")
    def _default_port(self):
        if self.port is None:
            self.port = DEFAULT_PORTS[self.os]
        # A seen-time for an address that is no longer listed is just noise.
        self.address_seen = {a: t for a, t in self.address_seen.items() if a in self.addresses}
        # The trash clock is set exactly while the row is trashed, and it is
        # this server's clock. Kept here, where every path that builds a row
        # passes - a PATCH, an announcement re-validating, a merge - rather
        # than in the one route that happens to move rows into the trash;
        # a trashed row with no stamp would never leave the trash.
        if self.state == ServerState.trashed:
            if self.trashed_at is None:
                self.trashed_at = datetime.now(timezone.utc)
        else:
            self.trashed_at = None
        return self

    @model_validator(mode="after")
    def _role_rules(self):
        """A network device's role is fixed, and an override of nothing is none.

        Normalised here rather than refused, because every path that builds a
        row passes through it - a row read back from disk, an announcement, a
        merge, a PATCH that turns a Linux row into a network one - and none of
        them should fail over a role. The routes refuse an explicit request
        for a network device's role before it gets this far.
        """
        if self.os == OSKind.network:
            self.role = ServerRole.general
        if self.thresholds is not None and not any(
            getattr(self.thresholds, metric) for metric in _thresholds.METRICS
        ):
            self.thresholds = None
        return self

    @model_validator(mode="after")
    def _network_rules(self):
        """A network device has a type and no domain; nothing else has a type.

        Normalised rather than refused, like the role above and for the same
        reason: a row read back from disk, a merge, or a PATCH that turns a
        Windows row into a switch all pass through here, and none of them
        should fail over it. The routes refuse an explicit domain for a
        network device, or a type for a server, before it gets this far.
        """
        if self.os == OSKind.network:
            if self.device_type is None:
                self.device_type = DEFAULT_DEVICE_TYPE
            self.domain = None
        else:
            self.device_type = None
        return self

    @computed_field  # type: ignore[prop-decorator]
    @property
    def effective_thresholds(self) -> dict[str, dict[str, float]]:
        """The lines this machine is actually judged against: its role's,
        replaced metric by metric by its own. Computed, never stored - a
        change to a role's defaults reaches every row of it at once."""
        own = self.thresholds.model_dump() if self.thresholds is not None else None
        return _thresholds.effective(self.role.value, own)

    @computed_field  # type: ignore[prop-decorator]
    @property
    def address(self) -> Optional[str]:
        """The primary address - the first in the list, or None if there is none.

        The Optional is load-bearing. `addresses` has a minimum length on the
        way IN, so a row cannot be created without one, and this used to index
        the list on the assumption that it never could be empty. It can: a row
        whose addresses have been redacted for an anonymous caller has none,
        and the bare index turned that into an IndexError raised from inside
        pydantic's serializer - a 500 with a stack trace that named neither the
        route nor the reason.
        """
        return self.addresses[0] if self.addresses else None

    @property
    def scrape_addresses(self) -> list[str]:
        """The addresses Prometheus is told to scrape right now.

        Every hand-added address, plus the ones the machine named in its
        latest announcement. An announced address it has since stopped naming
        - the office lease while the laptop is at home - stays on the row
        until the prune (ServerStore.record_announcement) but is not scraped.
        From a remote API such an address can only read as down; from an API
        on the machine itself, every address it has ever held stays reachable
        over loopback, and scraping them all had one exporter walking every
        process and service on the box two and three times a scrape.

        The addresses of one announcement are stamped with the same instant,
        which is how the latest set is told from the rest without another
        field. A row with no stamps at all was added by hand and is scraped
        at every address, as it always was.
        """
        if not self.address_seen:
            return list(self.addresses)
        latest = max(self.address_seen.values())
        current = {a for a, t in self.address_seen.items() if t == latest}
        return [a for a in self.addresses if a not in self.address_seen or a in current]

    @computed_field  # type: ignore[prop-decorator]
    @property
    def dormant_addresses(self) -> list[str]:
        """Announced addresses the machine has stopped naming: kept, not scraped."""
        scraped = set(self.scrape_addresses)
        return [a for a in self.addresses if a not in scraped]

    @computed_field  # type: ignore[prop-decorator]
    @property
    def expires_at(self) -> Optional[datetime]:
        """When a trashed row is deleted for good; None unless it is trashed."""
        if self.state != ServerState.trashed or self.trashed_at is None:
            return None
        return self.trashed_at + timedelta(days=TRASH_TTL_DAYS)


def mssql_mismatch(os: OSKind, databases: list[DatabaseEntry]) -> Optional[str]:
    """Why these databases cannot be on a machine of this OS, or None.

    SQL Server's figures come from windows_exporter, so on a Linux row an
    mssql entry would promise a panel that never fills. Checked on create
    and by the PATCH route - not on Server itself, where a stored row that
    somehow broke the rule would make the whole inventory unreadable.
    """
    if os != OSKind.windows and any(d.engine == DatabaseEngine.mssql for d in databases):
        return "SQL Server is read from the Windows agent, so it can only be listed on a Windows machine"
    return None


class ServerCreate(ServerBase):
    @model_validator(mode="before")
    @classmethod
    def _network_role_is_fixed(cls, data):
        """Refuse, rather than quietly drop, a role asked for a network device.
        Before the base class's normalising runs, which would otherwise turn
        the request into a general row without a word."""
        if isinstance(data, dict) and data.get("os") == OSKind.network.value:
            if data.get("role") not in (None, "", ServerRole.general.value):
                raise ValueError("a network device's role is fixed; leave it general")
        return data

    @model_validator(mode="after")
    def _network_rules(self):
        """Not normalised here: the create route refuses, with a 400 that
        says why, the domain or type the base class would quietly drop -
        and it can only see them if they are still on the request. The
        Server the route builds from it normalises as every row does."""
        return self

    @model_validator(mode="after")
    def _mssql_on_windows(self):
        why = mssql_mismatch(self.os, self.databases)
        if why:
            raise ValueError(why)
        return self


class ServerUpdate(BaseModel):
    """Every field optional — this is a PATCH."""

    name: Optional[str] = Field(default=None, min_length=1, max_length=64)
    # `addresses` replaces the whole list; `address` replaces only the primary
    # and keeps the rest, which is what an older client that edits one field
    # means by it. Sending both is refused by the route as ambiguous.
    address: Optional[str] = None
    addresses: Optional[list[str]] = Field(default=None, min_length=1, max_length=MAX_ADDRESSES)
    os: Optional[OSKind] = None
    # A network device's type. null is "no change": a network row always has
    # one, and a server has none to set - the route refuses one for it.
    device_type: Optional[DeviceType] = None
    port: Optional[int] = Field(default=None, ge=1, le=65535)
    state: Optional[ServerState] = None
    # PATCH cannot express "clear this" with an omitted field, so an empty
    # string is accepted and normalised to None by the route: that is how the
    # dashboard's "No domain" option unassigns a server.
    domain: Optional[str] = Field(default=None, max_length=64)
    # Same convention: "" clears. `platform` takes the PlatformKind values or
    # "" for "its own hardware"; `host_id` another server's id or "".
    platform: Optional[Literal["", "wsl", "vm"]] = None
    host_id: Optional[str] = Field(default=None, max_length=64)
    # A role, or null for general. `thresholds` replaces the row's overrides
    # whole - the editor always sends every metric it shows - and "" or null
    # clears them, back to the role's lines.
    role: Optional[ServerRole] = None
    thresholds: Optional[ThresholdOverrides | Literal[""]] = None
    # Ask this machine's agent to update itself on its next announcement, or
    # withdraw the request. The version itself is never set from here: it is
    # always the one the API ships.
    agent_update_requested: Optional[bool] = None
    # Replaces the whole list, like `addresses`; [] removes every database.
    databases: Optional[list[DatabaseEntry]] = Field(default=None, max_length=MAX_DATABASES)

    @field_validator("databases")
    @classmethod
    def _check_databases(cls, v: Optional[list[DatabaseEntry]]) -> Optional[list[DatabaseEntry]]:
        return None if v is None else _check_databases(v)

    @field_validator("name")
    @classmethod
    def _clean_name(cls, v):
        """Same rule as ServerCreate: a name of spaces is not a name.

        PATCH reaches the same `Server(**row)` on the way out, so without this
        it has the same 500 the create route had.
        """
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("must not be blank")
        # And the create route's control-character rule: a NUL got through
        # here and then failed inside the route, building the Server, as a 500.
        return clean_text(cleaned, field="name")

    @field_validator("address")
    @classmethod
    def _check_address(cls, v: Optional[str]) -> Optional[str]:
        return None if v is None else _check_one_address(v)

    @field_validator("addresses")
    @classmethod
    def _check_addresses(cls, v: Optional[list[str]]) -> Optional[list[str]]:
        return None if v is None else _clean_addresses(v)


class ServerMerge(BaseModel):
    """Fold another inventory row into this one - see the merge route."""

    source: str = Field(min_length=1, max_length=64, description="id of the row to absorb")


class AgentUpdateReport(BaseModel):
    """Where an agent's self-update stands, as the agent reports it in each
    announcement (agent/update.go reportUpdate) and the Agents tab shows it."""

    version: str = Field(max_length=32, pattern=AGENT_VERSION_PATTERN)
    status: Literal["downloading", "installing", "verifying", "ok", "failed"]
    detail: Optional[str] = Field(default=None, max_length=200)
    at: Optional[datetime] = None


class Announcement(BaseModel):
    """What a monitored machine says about itself - see agent.py.

    Sent by the announce script on the host every minute or so. The serial is
    the identity; everything else is what the machine currently looks like.
    """

    serial: str = Field(min_length=1, max_length=128)
    hostname: str = Field(min_length=1, max_length=253)
    os: OSKind
    addresses: list[str] = Field(min_length=1, max_length=MAX_ANNOUNCED_ADDRESSES)
    port: Optional[int] = Field(default=None, ge=1, le=65535)
    # A WSL distribution says so, and - when Windows interop lets it ask -
    # sends the BIOS serial of the Windows machine it runs inside, which is
    # exactly what that machine's own agent announces itself as. The store
    # resolves it to a row and links the two (Server.host_id).
    platform: Optional[PlatformKind] = None
    host_serial: Optional[str] = Field(default=None, max_length=128)
    # The agent's own AGENT_VERSION. Absent from agents that predate it,
    # which therefore cannot be offered an update either. Held to the
    # characters a version is written in: it is shown on the dashboard and
    # compared with the bundled one, and nothing else belongs in it.
    agent_version: Optional[str] = Field(default=None, max_length=32, pattern=AGENT_VERSION_PATTERN)
    # True when this machine is configured as an outside watcher, False when
    # it is not; absent from agents that predate the watcher, which leaves
    # whatever the row already says alone.
    watcher: Optional[bool] = None
    # Where the agent's self-update stands; absent from agents that predate it.
    update: Optional[AgentUpdateReport] = None

    @field_validator("serial", "hostname")
    @classmethod
    def _strip(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("must not be blank")
        return v

    @field_validator("host_serial")
    @classmethod
    def _strip_optional(cls, v: Optional[str]) -> Optional[str]:
        v = (v or "").strip()
        return v or None

    @field_validator("addresses")
    @classmethod
    def _check_addresses(cls, v: list[str]) -> list[str]:
        return [_check_announced_address(a) for a in _clean_addresses(v, MAX_ANNOUNCED_ADDRESSES)]


def _check_announced_address(v: str) -> str:
    """An announced address must be an IPv4 literal that could be a scrape target.

    Stricter than what the dashboard accepts, because nobody is looking: a
    hand-added hostname is an operator's decision, an announced one is
    whatever a script on a machine that holds the token chose to send. It
    is used as a target for a TCP probe from this API and then as a
    Prometheus target, so it has to be a literal address (no name to
    resolve to something else later), and not one that points back at the
    API host (loopback), at nothing (unspecified), at everyone (multicast)
    or at link-local space (169.254.0.0/16 - where cloud metadata services
    answer, which scan.py refuses for the same reason). IPv6 is refused because the inventory's address model
    only carries IPv4 and hostnames today; a literal the row could not
    store would fail deep in the store as a 500 instead of here as a 422.
    """
    try:
        ip = ipaddress.ip_address(v)
    except ValueError:
        # `from None`: ipaddress' own message names the parser, not the field,
        # and chaining it onto a 422 shows the caller a traceback about a
        # library they did not call.
        raise ValueError(
            f"{v!r}: an announced address must be an IP literal, not a hostname"
        ) from None
    if not isinstance(ip, ipaddress.IPv4Address):
        raise ValueError(f"{v!r}: only IPv4 addresses can be announced")
    if ip.is_loopback or ip.is_multicast or ip.is_unspecified or ip.is_link_local:
        raise ValueError(f"{v!r} cannot be a scrape target")
    return v


class AgentUpdate(BaseModel):
    """The agent script this API ships for one OS: what an agent updates to."""

    version: str
    sha256: str
    # Seconds the agent spreads its start over, at random (agent.update_spread):
    # short when a few machines were asked, ten minutes for a fleet. Agents
    # before 2026.11.02.6 ignore it and always wait up to ten minutes.
    spread: int = 600


class AnnounceResult(BaseModel):
    """What happened to an announcement, for the agent's log line."""

    server: "Server"
    created: bool
    adopted: bool
    added: list[str]
    pruned: list[str]
    #: How many of the announced addresses the API could not reach - a count,
    #: not the list. Returning which ones answered made the route a port
    #: scanner for anyone holding the token.
    unreachable: int = 0
    #: This machine's own agent key, when the agent should start holding one
    #: (agentkeys.py). Absent once the agent has presented it back.
    agent_key: Optional[str] = None
    #: Set when an admin asked this machine's agent to update and it is not
    #: running the version the API ships: the agent fetches that script from
    #: /api/agent/script/{os}, checks it against this hash, and replaces
    #: itself (agent.py, "Self-update").
    update: Optional[AgentUpdate] = None

    @field_validator("unreachable", mode="before")
    @classmethod
    def _count(cls, v):
        return len(v) if isinstance(v, (list, tuple)) else v


class Server(ServerBase):
    id: str = Field(default_factory=lambda: uuid4().hex[:12])
    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))

    @property
    def targets(self) -> list[str]:
        """Every `host:port` Prometheus scrapes for this machine.

        One per scrape address (see scrape_addresses - dormant ones are left
        out). Each becomes its own `instance` label, but all of them carry
        this row's `server_id`, which is how the dashboard tells they are one
        machine.
        """
        return [f"{a}:{self.port}" for a in self.scrape_addresses]

    def has_target(self, address: str, port: int) -> bool:
        return port == self.port and address in self.addresses

    @property
    def scraped(self) -> bool:
        """Whether this machine belongs in Prometheus' service discovery.

        Every machine but an archived or trashed one: inactive and pending
        machines are still scraped so their metrics are there when they are
        on, and what their state changes is whether alert rules look at
        them, which they decide from the `server_state` label. An archived or
        trashed machine is out of the fleet - scraping it would only produce
        a target that reads down.
        """
        return self.state not in (ServerState.archived, ServerState.trashed)


AnnounceResult.model_rebuild()
