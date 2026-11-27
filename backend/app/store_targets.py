"""What the two Prometheus file_sd documents say about the fleet.

targets/servers.json lists every machine Prometheus scrapes, with the labels
the dashboard and the alert rules identify it by; targets/databases.json
lists the database exporters beside them. ServerStore writes both on every
change (store.py, `_write_targets`); this module decides what is in them.
Moved out of store.py, which re-exports every name here.
"""

from __future__ import annotations

from typing import Iterable

from .models import Server


#: The second file_sd document's name, beside targets/servers.json.
DATABASE_TARGETS_NAME = "databases.json"


def targets_documents(servers: Iterable[Server]) -> tuple[list[dict], list[dict]]:
    """The fleet's file_sd document and the database exporters', for these rows.

    One entry per server rather than one entry per group: the labels differ
    per server, and Prometheus is perfectly happy with single-target
    entries. `os` is what the dashboard uses to pick the metric dialect.

    `server_state` is what lets an alert rule ignore a machine that is
    deliberately off - see ServerDown in alert.rules.yml. It is emphatically
    not called `state`: a target label of that name would collide with the
    `state` label carried by windows_service_state and
    node_systemd_unit_state, and Prometheus resolves such a clash by
    renaming the metric's own label to `exported_state`, quietly breaking
    the Services panel.

    Inactive machines stay in the document: they are still scraped, so
    their metrics are there whenever they happen to be up. It is the label
    that keeps them from paging anyone.

    `domain` rides along for the same reason `os` does - so a rule or an
    ad-hoc query can say `domain="production"` without the dashboard
    having to translate names into instances first.

    `host_server_id` is the id of the hardware a target ultimately runs
    on: the server's own id for a machine on its own hardware, its host's
    for a WSL guest (Server.host_id). Always present, so the Alertmanager
    rule that mutes a guest's ServerDown while its host's is firing can
    match the two on one label. `platform` is only present when set, for
    the same reason `domain` is, and so is `device_type` - on every network
    row, and on nothing else.

    Every scraped address of a server goes in ONE entry, so all of them
    carry the same `server_id`. Prometheus still labels each with its own
    `instance` - that is unavoidable, the instance *is* the address - but
    the shared id is what lets the dashboard and the alert rules treat a
    machine that answers on the office LAN today and home Wi-Fi tomorrow
    as the same machine with the same history.

    "Scraped" is Server.scrape_addresses, not the whole list: an address
    the machine announced once and has stopped naming stays on the row
    for the week before it is pruned, but is not a target meanwhile. It
    used to be, and on the host that runs this API - where every address
    the machine has ever held stays reachable over loopback - that had
    Prometheus scraping one exporter at two addresses every interval,
    each scrape walking every process and service on the box.
    """
    servers = list(servers)
    ids = {s.id for s in servers}
    servers = [s for s in servers if s.scraped]
    doc = [{"targets": s.targets, "labels": _target_labels(s, ids)} for s in servers]
    return doc, _database_targets(servers, ids)


def _database_targets(servers: list[Server], ids: set[str]) -> list[dict]:
    """Render the database exporters' file_sd document (databases.json).

    One target group per postgres or mysql entry, at every address the
    machine is scraped at, on the exporter's port - the machine's own
    labels, so every rule and every scoped query treats a database's
    series exactly like its host's, plus `engine` and, when the entry has
    one, `db_name`. The agent serves each database on the machine's own
    port at `/metrics?module=db&name=<name>` (agent/db.go), so the target is
    the host's and the module and name travel as `__param_*` labels, which
    Prometheus turns into the query string. The name is the entry's, or the
    engine's when it has none - what `databases[].name` in the agent's
    config must be. SQL Server has no entry here: its series come in the
    machine's own scrape.

    Written on every write, even with nothing in it. An empty list is a
    valid document; a missing file is an error in Prometheus' log every
    two seconds. Read only by the `unidash_db` job - the fleet jobs name
    servers.json explicitly, or they would scrape each exporter as a
    machine that never answers like one.
    """
    return [
        {
            "targets": [f"{a}:{s.port}" for a in s.scrape_addresses],
            "labels": {
                **_target_labels(s, ids),
                "__param_module": "db",
                "__param_name": db.name or db.engine.value,
                "engine": db.engine.value,
                **({"db_name": db.name} if db.name else {}),
            },
        }
        for s in servers
        for db in s.databases
        if db.scraped
    ]


def _target_labels(s: Server, ids: set[str]) -> dict[str, str]:
    """The labels every target of one machine carries - see targets_documents."""
    return {
        "server_id": s.id,
        "server_name": s.name,
        "os": s.os.value,
        "server_state": s.state.value,
        # Only when set: an empty label value is not the same as an absent one
        # to PromQL, and `domain=""` on every unassigned machine would make
        # `domain!=""` the only way to ask a question that should read
        # `domain="prod"`.
        **({"domain": s.domain} if s.domain else {}),
        **({"platform": s.platform.value} if s.platform else {}),
        # What a network device is: the unidash_snmp job picks the modules it
        # asks the exporter for by this label (prometheus.yml), and it rides
        # on every series the device reports. Only on network rows, which
        # always have one.
        **({"device_type": s.device_type.value} if s.device_type else {}),
        "host_server_id": s.host_id if s.host_id and s.host_id in ids else s.id,
    }
