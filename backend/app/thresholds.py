"""The line each server's CPU, memory and disk are judged against.

Every host used to be held to one fixed line: memory above 80% for five
minutes was HighMemory, whatever the machine was for. A database server uses
most of its memory on purpose - SQL Server takes nearly all of the machine's
by default, Oracle's SGA is sized the same way - so under the fixed line a
SQL Server box fired HighMemoryWindows permanently, and an alert that always
fires teaches people to ignore alerts. File and backup servers run their
disks full for the same reason.

So a server has a `role` (models.ServerRole), each role has its own defaults
below, and a row may override any metric for itself (Server.thresholds). What
a row is actually judged against is `effective()`: the role's defaults,
replaced metric by metric by the row's own. The API publishes that for every
scraped row as `unidash_threshold{server_id, metric, level}` (observability
.ThresholdCollector), the alert rules compare against the series, and the
dashboard colours by the same figures from the row's `effective_thresholds` -
one source, so a card cannot turn red at a line the alert does not use.

`warn` is the line the alert rules fire at (HighCPU*, HighMemory*, DiskFull*
- exactly the constants they used before, for a general server); `crit` is
where the dashboard's colour goes from amber to red. Percentages only: a rule
cannot take its `for` duration from a series, so a role cannot ask for a
longer wait, only a different line.

The choices:

  general   cpu 80/95, memory 80/95, disk 85/95. The old fixed lines,
            unchanged, so a row nobody has classified behaves as it always did.
  database  cpu 85/95: a query engine runs hot in bursts by design, and a
            nightly index rebuild at 82% is not an incident.
            memory 95/98: the engine's cache IS the memory - a database server
            that is not using most of its RAM is wasting it - so the line is
            where the operating system itself starts to be squeezed, not where
            the cache has grown to its configured size.
            disk 85/95: data files grow and a full disk stops writes, so the
            general line stands.
  file      disk 92/97: a file or backup server is sized to be filled, and
            85% on a 20 TB share is terabytes of room. Still short of 100,
            where the writes fail.
            memory 85/95: the page cache holds recently served files, which
            reads as used memory on Linux and as standby on Windows.
            cpu 80/95: the general line - a file server busy on CPU is unusual.
  web       cpu 85/95: a web front is CPU-bound under load, and a busy hour
            that sits at 82% is the machine doing its job.
            memory and disk: the general lines.

A network device has no role to choose (its `os` says what it is) and keeps
the general line, which only matters to it once its CPU is read at all.

Mirrored in src/lib/thresholds.js for the editor's placeholders;
tests/test_thresholds.py fails if the two tables drift apart.
"""

from __future__ import annotations

from typing import Mapping, Optional

#: The metrics a threshold can be set for, in the order they are shown.
METRICS = ("cpu", "memory", "disk")

#: The two lines of each metric.
LEVELS = ("warn", "crit")

#: role -> metric -> {warn, crit}, in percent.
DEFAULTS: dict[str, dict[str, dict[str, float]]] = {
    "general": {
        "cpu": {"warn": 80, "crit": 95},
        "memory": {"warn": 80, "crit": 95},
        "disk": {"warn": 85, "crit": 95},
    },
    "database": {
        "cpu": {"warn": 85, "crit": 95},
        "memory": {"warn": 95, "crit": 98},
        "disk": {"warn": 85, "crit": 95},
    },
    "file": {
        "cpu": {"warn": 80, "crit": 95},
        "memory": {"warn": 85, "crit": 95},
        "disk": {"warn": 92, "crit": 97},
    },
    "web": {
        "cpu": {"warn": 85, "crit": 95},
        "memory": {"warn": 80, "crit": 95},
        "disk": {"warn": 85, "crit": 95},
    },
}


def defaults_for(role: Optional[str]) -> dict[str, dict[str, float]]:
    """The role's own lines, as a fresh copy. An unknown role reads as general."""
    table = DEFAULTS.get(role or "general", DEFAULTS["general"])
    return {metric: dict(levels) for metric, levels in table.items()}


def effective(
    role: Optional[str], overrides: Optional[Mapping[str, Optional[Mapping[str, float]]]] = None
) -> dict[str, dict[str, float]]:
    """The role's defaults, replaced metric by metric by the row's overrides.

    Whole metrics, not single levels: an override carries both its warn and
    its crit (models.ThresholdLevel), so a later change of role can never
    leave one of a pair below the other.
    """
    out = defaults_for(role)
    for metric, levels in (overrides or {}).items():
        if metric in out and levels:
            out[metric] = {level: float(levels[level]) for level in LEVELS}
    return out
