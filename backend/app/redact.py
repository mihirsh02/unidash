"""What a visitor who has not signed in is not shown.

The dashboard is readable without an account on purpose - a wall screen in a
corridor should not need someone to log in every morning, and "is anything on
fire" is a useful thing for the whole office to be able to glance at. But that
is a very different question from "what is that machine's address", and until
now the same response answered both.

What counts as sensitive here
-----------------------------
Anything that helps somebody REACH a machine, or tells them what is worth
reaching for:

* addresses, in every form the row carries them - the primary, the list, the
  dormant ones, and the map of when each was last seen
* the exporter port, which names the service as surely as the address does -
  and the ports of the database exporters a row lists, for the same reason
* the machine's own hostname, which is frequently its DNS name
* the host id, which is not an address but does say which machines are the
  same physical box
* hardware and platform detail - what it is, how big it is, what it runs on

What is NOT sensitive
---------------------
The display name, and the health that goes with it. That is the whole point of
leaving the page readable: "mihir is unreachable" is the useful sentence, and
it gives away nothing an attacker could dial.

Nor is the UniDash agent's version, whether an update was asked for, or when
the machine last watched from outside (agent_version, agent_seen,
agent_update_requested, watcher_seen). They describe our own script, whose
every version is in the repository, not the machine it runs on - and they
say nothing about how to reach it. Nor is a network device's type
(device_type): "a UPS" is what the page is organised by, and a signed-out
wall screen that could not say which box is the UPS could not say that the
UPS is on battery either.

The awkward case, stated plainly: a display name is often just the hostname
typed in by hand. UniDash cannot tell the difference between a name somebody
chose and a name that happens to match the machine's DNS record, and blanking
every name would leave a board of anonymous rows that says nothing at all. So
names are shown. If a name is itself a secret, the answer is to protect the
whole page - which is the default now (UNIDASH_PROTECT_READS) - rather than to have this module
guess.

Where this is enforced
----------------------
Here, on the way out of the API, not in the browser. A component that declines
to draw an address has still received it, and anyone who opens devtools or
curls the endpoint gets the lot. The dashboard hides these fields too, but
that is tidiness; this is the control.
"""

from __future__ import annotations

import hashlib
import re
from typing import Any, Iterable, Optional

#: Fields of a serialised `Server` blanked for an anonymous caller, and what
#: each becomes. The computed ones (`address`, `dormant_addresses`) are listed
#: explicitly rather than left to follow from `addresses`, because this runs
#: AFTER serialisation - see `blank_server` for why it has to.
SENSITIVE_SERVER_FIELDS = {
    "addresses": [],
    "address": None,
    "dormant_addresses": [],
    "address_seen": {},
    "port": None,
    "hostname": None,
    "host_id": None,
    "platform": None,
}

#: Prometheus labels that name a machine rather than describe a measurement.
#: `instance` is the obvious one (host:port); the others arrive from exporters
#: and say the same thing in their own vocabulary.
SENSITIVE_LABELS = frozenset(
    {
        "instance",
        "__address__",
        "address",
        "nodename",
        "hostname",
        "fqdn",
        "dns_name",
        "ip",
        "ipaddr",
        "serial",
        "serial_number",
        "product",
        "product_name",
        "vendor",
        "system_vendor",
        "manufacturer",
        "model",
        "board_name",
        "bios_version",
        "chassis",
        "mac_address",
        # SNMP, from a network device (deploy/compose/snmp.yml): its own name,
        # its model and software version, where it is and who runs it, what
        # an operator wrote on each port ("uplink to fw-01 10.1.1.1"), and a
        # CPU's model. The port names themselves (ifName, ifDescr) are
        # positions - Gi0/1 - and stay.
        "sysname",
        "sysdescr",
        "syslocation",
        "syscontact",
        "ifalias",
        "hrdevicedescr",
    }
)

#: Metric families that DESCRIBE a machine rather than measure it, and are
#: therefore withheld from an anonymous caller entirely.
#:
#: Stripping labels is the wrong tool for these. An "info" metric carries a
#: constant 1 and exists ONLY for its labels - `windows_cpu_info` is how you
#: learn the processor is an i7-1165G7 - so removing the labels leaves a series
#: that says nothing, and removing only the labels we thought of leaves the
#: next exporter release free to add one we did not. The series goes instead.
#:
#: The rule is a suffix rather than a list because `_info` is the Prometheus
#: convention for exactly this kind of metric, so it catches the ones no-one
#: here has seen yet: node_dmi_info, node_uname_info, windows_disk_drive_info.
#: The explicit names beside it are the descriptive metrics that do NOT follow
#: the convention - sizes and counts, which are specifications too.
SPEC_METRIC_SUFFIXES = ("_info",)

#: The same idea for the vendor MIBs a network device is read through
#: (deploy/compose/snmp.yml), whose descriptive objects follow no suffix
#: convention of their own: a serial number (pduSerialNumber,
#: upsAdvIdentSerialNumber, ...) and a UPS's identification group - model,
#: firmware, manufacturer (upsIdentModel, upsBasicIdentModel,
#: upsAdvanceIdentFirmwareRevision, ...). Each is a string the exporter
#: publishes as a constant 1 with the string as a label of the same name, so
#: the pattern is applied to label names as well as metric names: whatever
#: series the string rides on, it goes.
SPEC_NAME_PATTERN = re.compile(r"(?i)serialnumber|^ups\w*ident")
SPEC_METRIC_NAMES = frozenset(
    {
        "windows_cs_physical_memory_bytes",
        "windows_cs_logical_processors",
        "windows_cs_hostname",
        "node_memory_MemTotal_bytes",
        "node_dmi_info",
        # A network device's name and its model and software, whose value is
        # a constant 1: an info metric that does not say so in its name.
        "sysName",
        "sysDescr",
        # postgres_exporter's version series. Not an `_info` by name, but an
        # info metric by nature - a constant 1 that exists for its `version`
        # label - and a database's exact release is the same kind of fact as
        # the OS build blunt_title takes off an update's title: the one that
        # says whether it is worth attacking. (mysqld_exporter's and SQL
        # Server's are mysql_version_info and windows_mssql_instance_info,
        # which the suffix already catches.)
        "pg_static",
    }
)


#: The temperature series names its sensor, and for a drive that name is the
#: drive: "KBG50ZNS256G NVMe KIOXIA 256GB". A CPU's sensor name is not - it is
#: "CPU Core #1", which describes a position rather than a part.
#:
#: So the label cannot simply be stripped: dropping it would take the core
#: breakdown with it, and temperature is precisely what a signed-out reader is
#: meant to keep. It is replaced instead, by the `kind` the series already
#: carries, for every kind except the one whose sensor names are generic.
SENSOR_KEEPS_ITS_NAME = frozenset({"cpu"})


#: The OS build at the end of a Windows Update title:
#: "2026-09 Security Update (KB5129195) (26200.9457)". Two or more numbers
#: joined by dots, in brackets, at the very end - which is what distinguishes
#: it from the KB number in the brackets before it, and from a year or a
#: version that is part of the update's actual name.
_BUILD_IN_TITLE = re.compile(r"\s*\((\d+(?:\.\d+)+)\)\s*$")


def blunt_title(metric: dict) -> dict:
    """Take the OS build off an update's title.

    The title itself stays: "a security update is pending on mihir" is the
    useful sentence and the whole reason the panel is readable without an
    account. The build number is not part of that sentence - it says which
    patch level the machine is at, which is the one thing in the title that
    helps somebody decide whether it is worth attacking.

    This cannot be done by dropping the series, the way the `_info` families
    are: the dashboard asks for these through `max without (instance)`, and
    Prometheus drops `__name__` on an aggregation, so there is no metric name
    left to match on by the time the answer gets here.
    """
    title = metric.get("title")
    if not title:
        return metric
    trimmed = _BUILD_IN_TITLE.sub("", str(title)).strip()
    if trimmed == title or not trimmed:
        return metric
    return {**metric, "title": trimmed}


def blunt_sensor(metric: dict) -> dict:
    """Replace a sensor name that is really a part number with its kind."""
    kind = str(metric.get("kind") or "").lower()
    if not metric.get("sensor") or kind in SENSOR_KEEPS_ITS_NAME:
        return metric
    return {**metric, "sensor": kind.upper() or "Sensor"}


def describes_hardware(metric: dict) -> bool:
    """Is this series a description of a machine rather than a reading from it?

    Keyed on `__name__`, which Prometheus puts on every raw series. A computed
    expression - the percentages the fleet cards draw - has no `__name__` at
    all and is therefore never caught by this, which is what lets the rings and
    the charts keep working for a signed-out reader.
    """
    if not isinstance(metric, dict):
        return False
    name = str(metric.get("__name__") or "")
    if not name:
        return False
    return (name in SPEC_METRIC_NAMES or name.endswith(SPEC_METRIC_SUFFIXES)
            or bool(SPEC_NAME_PATTERN.search(name)))


#: Target fields that carry an address outright.
SENSITIVE_TARGET_FIELDS = frozenset(
    {"scrapeUrl", "globalUrl", "scrapePool", "discoveredLabels"}
)


def blank_server(server, exclude: set[str] | None = None) -> dict:
    """One Server, serialised, with everything reachable emptied out.

    Returns a dict rather than a Server, and that is the whole point. Blanking
    the model and handing it back did not work: FastAPI re-validates whatever a
    route returns against its `response_model`, and `Server` has an after-
    validator that fills an absent port in from the OS. So `port: None` went
    out of this function and `port: 9100` arrived in the browser - the one
    field where the redaction silently did nothing.

    Serialising here and blanking the result puts this after the last thing
    that could put a value back. The route returns it as a JSONResponse for
    the same reason.

    A copy either way: the store hands out rows that other requests share, and
    mutating one here would redact it for the admin reading the next response.
    """
    dumped = server.model_dump(mode="json", exclude=exclude or set())
    # A fresh container per row, not the one in the table above. Splatting the
    # table would give every redacted row the SAME list and dict objects, and
    # anything that later mutated one row's `addresses` would mutate all of
    # them. Nothing does today, which is exactly why it would be found late.
    blanked = {
        key: (type(value)() if isinstance(value, (list, dict)) else value)
        for key, value in SENSITIVE_SERVER_FIELDS.items()
    }
    return _without_database_ports({**dumped, **blanked})


def blank_servers(servers: Iterable, exclude: set[str] | None = None) -> list[dict]:
    return [blank_server(s, exclude) for s in servers]


def portless_server(server, exclude: set[str] | None = None) -> dict:
    """One Server for a signed-in caller who is not a global admin: everything
    but the exporter port. A dict, for the same reason as blank_server - the
    response model would fill the port back in from the OS."""
    return _without_database_ports({**server.model_dump(mode="json", exclude=exclude or set()), "port": None})


def _without_database_ports(dumped: dict) -> dict:
    """The databases a row lists, with their exporter ports taken off.

    Engine and name stay, for everyone: "the orders database on mihir is
    down" is the health sentence a signed-out wall screen exists to say, the
    way the machine's display name is. The port is the part that names the
    service to dial, and only a global admin is shown those - the rule for
    the machine's own exporter port, applied to its database exporters.
    """
    databases = dumped.get("databases")
    if not isinstance(databases, list):
        return dumped
    return {**dumped, "databases": [{**d, "port": None} if isinstance(d, dict) else d for d in databases]}


def portless_servers(servers: Iterable, exclude: set[str] | None = None) -> list[dict]:
    return [portless_server(s, exclude) for s in servers]


def alert_identity(labels: dict) -> str:
    """A stable, opaque id for one alert, from its labels BEFORE stripping.

    `instance` is often the only thing telling two alerts apart - three
    machines filling their C: drive differ by nothing else - and stripping it
    left them byte-identical. The dashboard builds an alert's identity from
    its labels, so all three collapsed into one: six alerts, four identities,
    duplicate React keys, and anything that groups by identity counting fewer
    alerts than were firing.

    A hash rather than the labels themselves, because the point of removing
    the address was that an anonymous caller does not get to see it. This
    gives them something to tell the alerts apart WITH, without giving them
    what they were told apart BY. Truncated to 16 hex characters: this is a
    key in a list, not a security boundary, and a collision only costs a
    React warning.
    """
    if not isinstance(labels, dict):
        return ""
    # Two different separators, neither of which is '='. With '=' between the
    # key and the value, {"a": "1=2"} and {"a=1": "2"} serialise identically
    # and hash the same - which the test for this caught, and which would have
    # reintroduced exactly the collision this function exists to remove.
    payload = "".join(f"{k}{labels[k]}" for k in sorted(labels))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def strip_labels(labels: dict) -> dict:
    """A label set without the labels that name a machine."""
    if not isinstance(labels, dict):
        return labels
    return {k: v for k, v in labels.items()
            if k.lower() not in SENSITIVE_LABELS and not SPEC_NAME_PATTERN.search(k)}


def blank_target(target: dict) -> dict:
    """One Prometheus target with its address removed.

    `lastError` goes too, and that costs something real - a scrape failure
    usually explains itself in that string. It is dropped because the string is
    written by Prometheus and routinely contains the URL it could not reach, so
    keeping it would hand back the address the rest of this just removed.
    """
    if not isinstance(target, dict):
        return target
    out = {
        k: v
        for k, v in target.items()
        if k not in SENSITIVE_TARGET_FIELDS and k != "lastError"
    }
    if "labels" in out:
        out["labels"] = strip_labels(out.get("labels"))
    return out


def blank_prom_result(payload: Any) -> Any:
    """A Prometheus query response with machine-naming labels removed.

    Walks the shape Prometheus actually returns - {"data": {"result": [...]}}
    with a `metric` object per series - and leaves everything else alone,
    including the numbers, which are the part an anonymous viewer is welcome
    to. Anything that is not that shape is returned untouched rather than
    guessed at.
    """
    if not isinstance(payload, dict):
        return payload
    data = payload.get("data")
    if not isinstance(data, dict):
        return payload
    result = data.get("result")
    if not isinstance(result, list):
        return payload
    cleaned = []
    for series in result:
        if isinstance(series, dict) and isinstance(series.get("metric"), dict):
            # A description of the machine is dropped outright; a reading from
            # it keeps its numbers and loses the labels that name the host.
            if describes_hardware(series["metric"]):
                continue
            cleaned.append(
                {
                    **series,
                    "metric": blunt_title(blunt_sensor(strip_labels(series["metric"]))),
                }
            )
        else:
            cleaned.append(series)
    return {**payload, "data": {**data, "result": cleaned}}


# ---------------------------------------------------------------------------
# Scoping: what a caller may see, as opposed to what anyone may see.
# ---------------------------------------------------------------------------
# `blank_*` above answers "this reader is anonymous, take the identifying parts
# out". The functions below answer a different question - "this reader is
# signed in, but only for some machines" - and the answer is to remove whole
# series rather than parts of them.
#
# Both rules can apply at once and they compose in that order: scope first,
# because there is no point blunting a label on a series that is about to be
# dropped anyway.


def _in_scope(labels: Any, allowed: frozenset[str] | set[str]) -> bool:
    """Is this label set attributable to a server the caller may see?

    A missing `server_id` is NOT given the benefit of the doubt. Every series
    the dashboard can ask for carries one - the targets file puts it on every
    target, and the query builders in src/metrics.js aggregate
    `by (server_id, ...)` precisely so it survives - so its absence means
    either a hand-written query that aggregated it away, or a metric that is
    not about a machine at all. Neither can be shown to be in scope, and a
    fleet-wide `sum()` is exactly the shape of the question this is here to
    refuse.
    """
    if not isinstance(labels, dict):
        return False
    server_id = labels.get("server_id")
    return bool(server_id) and server_id in allowed


#: Labels whose value is `host:port`. Only a global admin sees the port: which
#: exporter answers on which port is a map of the services on a machine, and
#: the owner decided nobody else needs it. The browser used to hide it, which
#: kept it off the screen but not out of the response.
PORT_LABELS = ("instance", "__address__")


def without_port(value: Any) -> Any:
    """'10.0.0.1:9100' -> '10.0.0.1', '[fe80::1]:9100' -> '[fe80::1]'. Anything else unchanged."""
    if not isinstance(value, str):
        return value
    if value.startswith("["):
        end = value.find("]")
        return value[: end + 1] if end > 0 else value
    host, sep, port = value.rpartition(":")
    return host if sep and port.isdigit() and ":" not in host else value


_HOST_PORT = re.compile(r"((?:\d{1,3}\.){3}\d{1,3}|\[[0-9A-Fa-f:]+\]|[A-Za-z0-9][A-Za-z0-9.-]*):\d{2,5}\b")


def without_ports_in_text(text: Any) -> Any:
    """'Get "http://10.0.0.1:9100/metrics": timeout' -> '... http://10.0.0.1/metrics ...'."""
    return _HOST_PORT.sub(r"\1", text) if isinstance(text, str) else text


def portless_alerts(alerts: Any) -> Any:
    """Alert dicts (Prometheus' or Alertmanager's) with ports taken off their
    labels, and generatorURL - a console link with the whole expression in
    it - dropped."""
    if not isinstance(alerts, list):
        return alerts
    return [
        {**{k: v for k, v in a.items() if k != "generatorURL"}, "labels": strip_port_labels(a.get("labels"))}
        if isinstance(a, dict) else a
        for a in alerts
    ]


def portless_targets(targets: Any) -> Any:
    """The slim targets list without ports: instance trimmed, the scrape URL
    dropped, and host:port taken out of lastError."""
    if not isinstance(targets, list):
        return targets
    return [
        {**t, "labels": strip_port_labels(t.get("labels")), "scrapeUrl": None,
         "lastError": without_ports_in_text(t.get("lastError"))}
        if isinstance(t, dict) else t
        for t in targets
    ]


def strip_port_labels(labels: Any) -> Any:
    if not isinstance(labels, dict) or not any(k in labels for k in PORT_LABELS):
        return labels
    return {k: (without_port(v) if k in PORT_LABELS else v) for k, v in labels.items()}


def scope_prom_result(
    payload: Any, allowed: Optional[frozenset[str] | set[str]], *, strip_ports: bool = False
) -> Any:
    """A query response with every out-of-scope series removed.

    Walks the same shape `blank_prom_result` does. A `scalar` or `string`
    result carries no labels at all, so there is nothing to attribute and the
    value is dropped; the resultType is preserved so the client's parsing does
    not change shape under it.

    `allowed=None` keeps every series (a caller granted every server) and only
    applies `strip_ports`, which takes the port off `instance` for anyone who
    is not a global admin.
    """
    if not isinstance(payload, dict):
        return payload
    data = payload.get("data")
    if not isinstance(data, dict):
        return payload

    if allowed is not None and data.get("resultType") in ("scalar", "string"):
        return {**payload, "data": {**data, "result": []}}

    result = data.get("result")
    if not isinstance(result, list):
        return payload
    kept = [
        series
        for series in result
        if isinstance(series, dict) and (allowed is None or _in_scope(series.get("metric"), allowed))
    ]
    if strip_ports:
        kept = [{**s, "metric": strip_port_labels(s.get("metric"))} for s in kept]
    return {**payload, "data": {**data, "result": kept}}


def scope_prom_alerts(payload: Any, allowed: frozenset[str] | set[str]) -> Any:
    """Prometheus' own alert list, trimmed to the caller's machines.

    An alert carries the labels of the series that fired it, so it carries
    `server_id` for the same reason every other series does.
    """
    if not isinstance(payload, dict):
        return payload
    data = payload.get("data")
    if not isinstance(data, dict) or not isinstance(data.get("alerts"), list):
        return payload
    kept = [
        alert
        for alert in data["alerts"]
        if isinstance(alert, dict) and _in_scope(alert.get("labels"), allowed)
    ]
    return {**payload, "data": {**data, "alerts": kept}}


def _labelled_in_scope(items: Any, allowed: frozenset[str] | set[str]) -> Any:
    """A bare list of dicts that carry `labels`, trimmed to the caller's machines."""
    if not isinstance(items, list):
        return items
    return [i for i in items if isinstance(i, dict) and _in_scope(i.get("labels"), allowed)]


def scope_alertmanager(alerts: Any, allowed: frozenset[str] | set[str]) -> Any:
    """Alertmanager's list, which is a bare array rather than an envelope."""
    return _labelled_in_scope(alerts, allowed)


def scope_targets(targets: Any, allowed: frozenset[str] | set[str]) -> Any:
    """Active scrape targets, trimmed to the caller's machines.

    This one mattered most of the six: a target carries `instance` and
    `scrapeUrl`, so an unscoped answer handed every caller the ADDRESS of every
    machine in the fleet - the exact thing redact.py exists to keep back from
    people who should not have it.
    """
    return _labelled_in_scope(targets, allowed)


def blank_health(payload: dict) -> dict:
    """Health without the API host's own hardware.

    `system` is this machine's CPU, memory, disk and core count, and `process`
    is the API's own footprint. Both are specifications of a real box, and
    neither is needed to answer "is the dashboard up", which is what an
    unauthenticated health check is for.
    """
    if not isinstance(payload, dict):
        return payload
    out = {k: v for k, v in payload.items() if k not in ("system", "process")}
    # Error text is for whoever can fix it. A database error names the host
    # and the role it tried; a store error names a path. A signed-out caller
    # learns "down" from the booleans beside them.
    if out.get("inventory_error"):
        out["inventory_error"] = "unreadable"
    if isinstance(out.get("database"), dict) and out["database"].get("error"):
        out["database"] = {**out["database"], "error": "unreachable"}
    return out
