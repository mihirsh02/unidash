"""The monthly availability report: one Cliq card on the 1st about the month gone.

The weekly digest (digest.py) covers a week, and a week is what the people
who run the machines think in. Management asks per month: how available was
the fleet in August, which domain had the bad month, which machines let it
down, how long was it down in all and how many times. Each of those is a
figure the Availability view already has for a rolling 7 or 30 days, but
never for a calendar month, and never written down anywhere it can be quoted
from. This writes it down - once a month in the channel, and whenever asked
as a workbook (the dashboard's "Monthly report",
src/lib/workbook/monthlyReport.js).

What goes in, all from the recorded unidash_up_by_server (alert.rules.yml,
the unidash-fleet group) - the series the Availability view and the digest
read, one sample per active machine every 30 seconds, 1 when it answered at
any address and 0 when it answered at none:

  Availability   samples that said up / samples recorded, for the fleet, per
                 domain and per machine - servers by domain; network devices,
                 which have no domain, by kind of device (switches, routers,
                 ...) in the order src/lib/deviceTypes.js lists them
  Downtime       the samples that said down, times 30 seconds
  Outages        how many separate times a machine went from answering to
                 not: resets() over the month, which counts every fall in the
                 series' value - on a series that is only ever 1 or 0, every
                 1 -> 0. A machine already down when the month began has
                 that outage counted in the month it started, not again.
  Worst          the machines with any downtime, lowest availability first -
                 active ones only: a machine parked now (inactive, or gone
                 from the inventory) keeps its figures in its group and is
                 nobody's problem, as everywhere on the overview

The month is the calendar month in the zone `TZ` names, the zone the digest
reads its schedule in (digest.local_zone): August in Asia/Kolkata runs from
1 August 00:00 IST to 1 September 00:00 IST, whatever the container's clock
says. A month is 28, 29, 30 or 31 days, and in a zone with daylight saving
one of its days is 23 or 25 hours; the bounds are wall-clock midnights, so
the window is whatever that makes it.

What the figures do NOT count is what the Availability view says it does not:
time a machine was inactive or archived (the rule records nothing for it),
and time nothing has a record of. Prometheus keeps 30 days (PROM_RETENTION,
the owner's month), so on the 1st it no longer holds the first day or so of
a 31-day month. What does is the daily summary: every finished day, the same
three figures are written per machine to availability_daily (record_days,
hourly, from startup - which first fills in every day Prometheus still
holds), kept 32 days; the report adds up the recorded days from the 1st on
and asks Prometheus only for the time after the last of them. Outages are
counted within each day, so a fall exactly across midnight is not counted.
`recorded_seconds` says how much of the month there is a record for, and the
card and the workbook say so when it is noticeably less than the month.

When: UNIDASH_MONTHLY_REPORT_DAY (default 1) at UNIDASH_MONTHLY_REPORT_TIME
(default 09:00), in that zone, covering the calendar month before the one the
day is in. Days 1 to 28 only, so every month has the day.
UNIDASH_MONTHLY_REPORT=0 turns it off.

Once a month, whatever happens to the process: the digest's rule, exactly and
through the same code (digest.read_slot_state / record_slot_state), under its
own key - app_state "monthly_report". A restart finds the month's slot there
and sends nothing; while the database cannot be read nothing is sent, since
not knowing whether this month's went is not a reason to send it again; a
slot sent when the database then cannot be written is kept in memory, so this
process does not send it twice either. Missed because the API was not
running: sent when it comes back within a day of the slot, else skipped. Not
gatherable (Prometheus not answering): not sent, and tried again every 15
minutes inside that day.

By hand: POST /api/reports/monthly/send (admins; the monthly report in the
overviews' round action button, src/components/FleetActions.jsx), for the
previous month or `?month=YYYY-MM`,
or `python -m app.monthly --now [--month YYYY-MM]`. Neither counts as the
month's report, so the 1st's still goes.

As data: GET /api/reports/monthly?month=YYYY-MM, for anyone signed in,
narrowed to the machines the caller may see - the inventory's own rule
(auth.sees_server), so a viewer of one domain gets that domain's machines and
a network account the network devices, and nothing else. The queries are this
module's own, never the caller's, and every row is filtered on the way back,
so there is no PromQL for anyone to forge a label with.
"""

from __future__ import annotations

import argparse
import json
import logging
import threading
from datetime import date, datetime, timedelta, timezone, tzinfo
from typing import Any, Callable, Iterable, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status

from . import digest, env_bool, env_str, notify, prom
from .auth import Principal, current_principal, require_admin, require_signed_in, sees_server, side_of, username_of
from .db import db
from .digest import DigestError, _overflow, availability_text

log = logging.getLogger("unidash.monthly")

router = APIRouter()

ENABLED = env_bool("UNIDASH_MONTHLY_REPORT", True)
DAY = env_str("UNIDASH_MONTHLY_REPORT_DAY", "1") or "1"
TIME = env_str("UNIDASH_MONTHLY_REPORT_TIME", "09:00") or "09:00"

#: Its own row in app_state, beside the digest's.
STATE_KEY = "monthly_report"

#: The digest's timings, for the digest's reasons (see digest.py): a report
#: missed by more than a day is skipped, one that failed is tried again in a
#: quarter of an hour, and Prometheus gets a minute to settle after a restart.
CATCH_UP = digest.CATCH_UP
RETRY_SECONDS = digest.RETRY_SECONDS
STARTUP_DELAY = digest.STARTUP_DELAY

#: One 0 sample of unidash_up_by_server is this much downtime.
UP_STEP_SECONDS = digest.UP_STEP_SECONDS
#: Rows in one section of the card; the rest are counted (digest.MAX_LISTED).
MAX_LISTED = digest.MAX_LISTED
#: Machines in the report's "worst" list. The card shows MAX_LISTED of them.
MAX_WORST = 10
#: Under this share of the month on record, the card and the workbook say how
#: much there is - the Availability view's 98% (src/lib/availability.js).
COVERED_ENOUGH = 0.98

#: The kinds of network device, in the order src/lib/deviceTypes.js lists
#: them, with its plural names. models.DeviceType holds the same keys.
DEVICE_KINDS = (
    ("switch", "Switches"),
    ("router", "Routers"),
    ("firewall", "Firewalls"),
    ("nas", "NAS"),
    ("wap", "Access points"),
    ("nic", "NICs"),
    ("ups", "UPSs"),
    ("pdu", "PDUs"),
    ("sensor", "Environmental sensors"),
)
#: What a network row nobody typed is (models.DEFAULT_DEVICE_TYPE).
DEFAULT_KIND = "switch"

#: How far back a month may be asked for. Prometheus has nothing older than
#: its retention, so this only stops a nonsense year from being a question.
OLDEST_YEAR = 2020

MONTHS = ("January", "February", "March", "April", "May", "June", "July",
          "August", "September", "October", "November", "December")


# --- When --------------------------------------------------------------------


def schedule(day: Optional[str] = None, at: Optional[str] = None) -> tuple[int, int, int]:
    """(day of month, hour, minute) from the two settings. ValueError names the bad one."""
    day = DAY if day is None else day
    at = TIME if at is None else at
    try:
        dom = int(str(day).strip())
        if not 1 <= dom <= 28:
            raise ValueError
    except ValueError:
        raise ValueError(f"UNIDASH_MONTHLY_REPORT_DAY={day!r} is not a day of the month from 1 to 28") from None
    try:
        hour, minute = (int(part) for part in (at or "").strip().split(":"))
        if not (0 <= hour < 24 and 0 <= minute < 60):
            raise ValueError
    except ValueError:
        raise ValueError(f"UNIDASH_MONTHLY_REPORT_TIME={at!r} is not a time of day as HH:MM") from None
    return dom, hour, minute


def _shift(year: int, month: int, by: int) -> tuple[int, int]:
    """The month `by` months after (year, month); negative for before."""
    index = year * 12 + (month - 1) + by
    return index // 12, index % 12 + 1


def previous_month(now: datetime) -> tuple[int, int]:
    """The calendar month before the one `now` is in, on `now`'s wall clock."""
    return _shift(now.year, now.month, -1)


def month_bounds(year: int, month: int, zone: tzinfo) -> tuple[datetime, datetime]:
    """Midnight on the 1st of the month and of the next, in `zone`.

    Wall-clock midnights, so the window is the month as a calendar on that
    wall has it: 31 days in August, 28 in a February, and an hour short or
    long in the month a daylight-saving change falls in.
    """
    ny, nm = _shift(year, month, 1)
    return datetime(year, month, 1, tzinfo=zone), datetime(ny, nm, 1, tzinfo=zone)


def month_key(year: int, month: int) -> str:
    return f"{year:04d}-{month:02d}"


def month_label(year: int, month: int) -> str:
    """"August 2026"."""
    return f"{MONTHS[month - 1]} {year}"


def parse_month(value: str) -> tuple[int, int]:
    """(year, month) from "YYYY-MM". ValueError says what is wrong with it."""
    text = (value or "").strip()
    try:
        year_text, month_text = text.split("-")
        if len(year_text) != 4 or len(month_text) != 2:
            raise ValueError
        year, month = int(year_text), int(month_text)
    except ValueError:
        raise ValueError(f"month={value!r} is not a month as YYYY-MM") from None
    if not 1 <= month <= 12:
        raise ValueError(f"month={value!r} is not a month as YYYY-MM")
    if year < OLDEST_YEAR:
        raise ValueError(f"month={value!r} is before {OLDEST_YEAR}; there is no record that old")
    return year, month


def last_slot(now: datetime, day: int, hour: int, minute: int) -> datetime:
    """The latest scheduled moment at or before `now`, on `now`'s wall clock.

    This month's day at the time, or last month's when that is still to come.
    Compared as instants, as digest.last_slot does and for the same reason.
    """
    at = datetime(now.year, now.month, day, hour, minute, tzinfo=now.tzinfo)
    if at.timestamp() > now.timestamp():
        year, month = previous_month(now)
        at = datetime(year, month, day, hour, minute, tzinfo=now.tzinfo)
    return at


def next_slot(now: datetime, day: int, hour: int, minute: int) -> datetime:
    """The first scheduled moment strictly after `now`."""
    last = last_slot(now, day, hour, minute)
    year, month = _shift(last.year, last.month, 1)
    return datetime(year, month, day, hour, minute, tzinfo=now.tzinfo)


#: What this process last sent, whatever the database managed to record.
_sent_here: dict = {}


def _write_state(state: dict) -> None:
    digest.write_app_state(STATE_KEY, state)


def load_state() -> Optional[dict]:
    """The last slot sent, or None when the database cannot say - digest.load_state's rule."""
    return digest.read_slot_state(STATE_KEY, _sent_here, "the monthly report")


def save_state(state: dict) -> None:
    # _write_state looked up at the call, so a test's patch on it is the one used.
    digest.record_slot_state(state, _sent_here, lambda s: _write_state(s), "the monthly report")


# --- What --------------------------------------------------------------------


def queries(seconds: int) -> dict[str, str]:
    """The three questions, over the `seconds` before the moment they are asked at.

    Per series rather than per server: a machine renamed during the month is
    two series, which gather() adds back into one. `os` rides along so a
    machine that has left the inventory can still be put on its side.
    """
    window = f"{max(1, int(seconds))}s"
    by = "sum by (server_id, server_name, os)"
    return {
        "samples": f"{by} (count_over_time(unidash_up_by_server[{window}]))",
        "up": f"{by} (sum_over_time(unidash_up_by_server[{window}]))",
        "outages": f"{by} (resets(unidash_up_by_server[{window}]))",
    }


# --- The daily summary ---------------------------------------------------------

#: How long a day's summary is kept: the longest month, and the day after it,
#: which is when the report is sent. Past that it is purged, like everything.
DAILY_KEEP_DAYS = 32

#: How far back a missing day is filled in from Prometheus: the days it still
#: holds whole (it keeps 30).
RECORD_BACK_DAYS = 29

#: How often the recorder looks for a finished day to write.
RECORD_EVERY_SECONDS = 3600.0

_SUMMED = ("samples", "up", "outages")


def day_bounds(day: date, zone: tzinfo) -> tuple[datetime, datetime]:
    """A day's wall-clock midnights in `zone`: 23, 24 or 25 hours."""
    start = datetime(day.year, day.month, day.day, tzinfo=zone)
    after = day + timedelta(days=1)
    return start, datetime(after.year, after.month, after.day, tzinfo=zone)


def _recorded_days(first: date, last: date) -> set[date]:
    rows = db.query("SELECT day FROM availability_days WHERE day BETWEEN %s AND %s", (first, last))
    return {r[0] for r in rows}


def record_days(now: Optional[datetime] = None, *, query: Optional[Callable[..., dict]] = None) -> int:
    """Write every finished day not yet recorded, back to RECORD_BACK_DAYS. Returns how many.

    Oldest first, and it stops at the first day Prometheus cannot answer
    for: the next pass, an hour on, starts from there. Then the summary past
    DAILY_KEEP_DAYS is purged.
    """
    query = query or prom.query
    zone = digest.local_zone()
    now = (now or datetime.now(zone)).astimezone(zone)
    today = now.date()
    first = today - timedelta(days=RECORD_BACK_DAYS)
    done = _recorded_days(first, today)
    written = 0
    day = first
    while day < today:
        if day not in done:
            start, end = day_bounds(day, zone)
            found = {key: digest._rows(query(expr, end.timestamp()), key)
                     for key, expr in queries(int(round(end.timestamp() - start.timestamp()))).items()}
            figures: dict[tuple, dict[str, float]] = {}
            for key in _SUMMED:
                for row in found[key]:
                    labels = row["labels"]
                    sid = labels.get("server_id")
                    if not sid:
                        continue
                    slot = figures.setdefault((sid, labels.get("server_name") or "", labels.get("os") or ""),
                                              {k: 0.0 for k in _SUMMED})
                    slot[key] += row["value"]
            with db.transaction() as cur:
                cur.execute("DELETE FROM availability_daily WHERE day = %s", (day,))
                for (sid, name, os_), f in figures.items():
                    cur.execute(
                        "INSERT INTO availability_daily (day, server_id, server_name, os, samples, up, outages) "
                        "VALUES (%s, %s, %s, %s, %s, %s, %s)",
                        (day, sid, name, os_, f["samples"], f["up"], f["outages"]),
                    )
                cur.execute("INSERT INTO availability_days (day) VALUES (%s) ON CONFLICT (day) DO NOTHING", (day,))
            written += 1
        day += timedelta(days=1)
    cutoff = today - timedelta(days=DAILY_KEEP_DAYS)
    db.execute("DELETE FROM availability_daily WHERE day < %s", (cutoff,))
    db.execute("DELETE FROM availability_days WHERE day < %s", (cutoff,))
    if written:
        log.info("availability: %d day(s) summed and recorded", written)
    return written


def record_forever(stop: threading.Event) -> None:
    """main.py's timer: the day's summary, hourly, from startup."""
    if stop.wait(STARTUP_DELAY):
        return
    while not stop.is_set():
        try:
            if db.available():
                record_days()
        except Exception:
            log.warning("the daily availability summary could not be written; it will try again", exc_info=True)
        stop.wait(RECORD_EVERY_SECONDS)


def _daily_rows(start: datetime, until: float, zone: tzinfo) -> tuple[dict[str, list[dict]], float]:
    """The recorded days from `start` on, unbroken, as query rows; and where they end.

    Only whole days before `until`, and only while each next day is there: a
    gap is Prometheus's to fill, from the end of the last day before it.
    Nothing, and `start`, while the database cannot be read.
    """
    out: dict[str, list[dict]] = {key: [] for key in _SUMMED}
    cursor = start.timestamp()
    try:
        last = datetime.fromtimestamp(until, zone).date()
        days = _recorded_days(start.date(), last)
        rows = db.query(
            "SELECT day, server_id, server_name, os, samples, up, outages FROM availability_daily "
            "WHERE day >= %s AND day <= %s",
            (start.date(), last),
        )
    except Exception:
        log.debug("monthly report: no daily summary", exc_info=True)
        return out, cursor
    by_day: dict[date, list] = {}
    for row in rows:
        by_day.setdefault(row[0], []).append(row)
    day = start.date()
    while True:
        day_start, day_end = day_bounds(day, zone)
        if day not in days or day_end.timestamp() > until:
            break
        for _, sid, name, os_, samples, up, outages in by_day.get(day, []):
            labels = {"server_id": sid, "server_name": name, "os": os_}
            out["samples"].append({"labels": labels, "value": samples})
            out["up"].append({"labels": labels, "value": up})
            out["outages"].append({"labels": labels, "value": outages})
        cursor = day_end.timestamp()
        day += timedelta(days=1)
    return out, cursor


def _inventory(strict: bool) -> tuple[list, dict[str, str]]:
    """The inventory's rows and the domains' names by id.

    `strict` for a caller whose report is narrowed by it: an inventory that
    cannot be read then fails the request, rather than answering with an
    empty month. The card (unnarrowed) makes do with the series' own labels.
    """
    try:
        from .api.deps import domain_store, store

        return store.list(), {d.id: d.name for d in domain_store.list()}
    except Exception:
        if strict:
            raise
        log.debug("monthly report: no inventory", exc_info=True)
        return [], {}


def _value(obj: Any, name: str) -> Any:
    value = getattr(obj, name, None)
    return getattr(value, "value", value)


def _totals(rows: list[dict]) -> dict[str, Any]:
    """Several machines as one: their samples added, as rollUp does in the browser."""
    samples = sum(r["samples"] for r in rows)
    up = sum(r["up"] for r in rows)
    return {
        "count": len(rows),
        "samples": samples,
        "up": up,
        "percent": (100.0 * up / samples) if samples > 0 else None,
        "down_seconds": int(round((samples - up) * UP_STEP_SECONDS)),
        "outages": sum(r["outages"] for r in rows),
        # Machines that were down at some point, parked ones aside - the
        # worst list's rule (_side).
        "unreachable": sum(1 for r in rows if r["down_seconds"] > 0 and _state_rank(r["state"]) < 2),
    }


def _state_rank(state: str) -> int:
    """src/lib/fleet.js SERVER_STATES.rank: the fleet proper first, then what is parked."""
    return {"active": 0, "pending": 1, "inactive": 2, "archived": 3, "trashed": 4}.get(state, 5)


def _worst_first(row: dict) -> tuple:
    return (_state_rank(row["state"]), row["percent"], row["name"].lower())


def _side(rows: list[dict], groups: list[tuple[str, str]]) -> dict[str, Any]:
    """One side of the report: its total, its groups in the order given, its worst.

    `groups` is (key, name) in the order to list them; a group with no
    machine is left out, and machines under a key not in it go last.
    """
    by_key: dict[str, list[dict]] = {}
    for row in rows:
        by_key.setdefault(row["group"], []).append(row)
    known = [key for key, _ in groups]
    names = dict(groups)
    out = []
    for key in known + sorted(k for k in by_key if k not in names):
        members = by_key.get(key)
        if not members:
            continue
        members.sort(key=_worst_first)
        out.append({"key": key, "name": names.get(key, key), "total": _totals(members), "servers": members})
    # A machine parked now (inactive, archived, gone from the inventory) is
    # nobody's problem, as everywhere on the overview: its figures stay in
    # its group, at the bottom, and it is not named among the worst.
    worst = sorted((r for r in rows if r["down_seconds"] > 0 and _state_rank(r["state"]) < 2),
                   key=lambda r: (r["percent"], -r["down_seconds"], r["name"].lower()))
    return {"total": _totals(rows), "groups": out, "worst": worst[:MAX_WORST]}


def gather(year: int, month: int, *, query: Optional[Callable[..., dict]] = None,
           visible: Optional[Callable[[Any], bool]] = None, sides: Iterable[str] = ("servers", "network"),
           now: Optional[datetime] = None, zone: Optional[tzinfo] = None,
           link: Optional[str] = None) -> dict[str, Any]:
    """The month as plain data. Raises DigestError (Prometheus) or ValueError (a month to come).

    `visible` narrows it to the inventory rows it accepts (auth.sees_server
    for a caller); None is everything, including machines that have since
    left the inventory. `sides` are the halves the caller is on: "servers"
    (grouped by domain) and "network" (by kind of device). A month still
    going is reported up to `now`, and says so.
    """
    # prom.query looked up at the call, so the routes can be tested with it patched.
    query = query or prom.query
    zone = zone or digest.local_zone()
    now = now or datetime.now(zone)
    start, end = month_bounds(year, month, zone)
    if start.timestamp() >= now.timestamp():
        raise ValueError(f"{month_label(year, month)} has not started yet")
    until = min(end.timestamp(), now.timestamp())
    # The recorded days first (record_days), then Prometheus for whatever of
    # the month comes after the last of them: on the 1st that is nothing, and
    # the month is whole even though Prometheus no longer holds its first day.
    rows, cursor = _daily_rows(start, until, zone)
    if until - cursor >= 1:
        for key, expr in queries(int(round(until - cursor))).items():
            rows[key] = rows[key] + digest._rows(query(expr, until), key)

    servers, domain_names = _inventory(strict=visible is not None)
    inventory = {s.id: s for s in servers}

    # A rename inside the month splits a server into two series; they are the
    # same machine at different times, so their figures add.
    figures: dict[str, dict[str, float]] = {}
    label_of: dict[str, dict] = {}
    for key in ("samples", "up", "outages"):
        for row in rows[key]:
            sid = row["labels"].get("server_id")
            if not sid:
                continue
            slot = figures.setdefault(sid, {"samples": 0.0, "up": 0.0, "outages": 0.0})
            slot[key] += row["value"]
            label_of.setdefault(sid, row["labels"])

    wanted = set(sides)
    by_side: dict[str, list[dict]] = {"servers": [], "network": []}
    for sid, f in figures.items():
        if f["samples"] <= 0:
            continue
        server = inventory.get(sid)
        if visible is not None and (server is None or not visible(server)):
            continue
        labels = label_of[sid]
        side = side_of(server) if server is not None else ("network" if labels.get("os") == "network" else "servers")
        if side not in wanted:
            continue
        up = min(max(f["up"], 0.0), f["samples"])
        if side == "network":
            kind = (_value(server, "device_type") if server is not None else None) or DEFAULT_KIND
            group = kind
        else:
            domain = _value(server, "domain") if server is not None else None
            group = domain if domain and domain in domain_names else ""
        by_side[side].append({
            "id": sid,
            "name": (server.name if server is not None else None) or labels.get("server_name") or sid,
            "group": group,
            "state": (_value(server, "state") if server is not None else None) or "removed",
            "samples": f["samples"],
            "up": up,
            "percent": 100.0 * up / f["samples"],
            "down_seconds": int(round((f["samples"] - up) * UP_STEP_SECONDS)),
            "covered_seconds": int(round(f["samples"] * UP_STEP_SECONDS)),
            "outages": int(round(f["outages"])),
        })

    domain_groups = sorted(domain_names.items(), key=lambda kv: kv[1].lower()) + [("", "No domain")]
    report: dict[str, Any] = {
        "month": month_key(year, month),
        "label": month_label(year, month),
        "zone": str(zone),
        "start": start.timestamp(),
        "end": end.timestamp(),
        "until": until,
        "complete": until >= end.timestamp(),
        "seconds": int(round(end.timestamp() - start.timestamp())),
        "generated_at": now.timestamp(),
        "recorded_seconds": max((r["covered_seconds"] for side in by_side.values() for r in side), default=0),
        "servers": _side(by_side["servers"], domain_groups) if "servers" in wanted else None,
        "network": _side(by_side["network"], list(DEVICE_KINDS)) if "network" in wanted else None,
    }
    if link:
        report["link"] = link
    return report


def sides_for(principal: Optional[Principal]) -> tuple[str, ...]:
    """The halves of the inventory a caller is on: both for an admin (or nobody)."""
    if principal is None or principal.is_admin or principal.side == "both":
        return ("servers", "network")
    return ("network",) if principal.on_network else ("servers",)


def visible_for(principal: Optional[Principal]) -> Optional[Callable[[Any], bool]]:
    """The row filter for a caller, or None for no limit - prom.allowed_ids' rule."""
    if principal is None or principal.scope() is None:
        return None
    return lambda server: sees_server(principal, server)


# --- The card ----------------------------------------------------------------


def _outages(n: int) -> str:
    return f"{n} outage{'s' if n != 1 else ''}"


def _down(seconds: int) -> str:
    return f"down {notify._span(seconds)}" if seconds > 0 else "never down"


def _figure(total: dict) -> str:
    """"99.8% · down 3h 12m · 4 outages"."""
    if total.get("percent") is None:
        return "no record"
    parts = [availability_text(total["percent"]), _down(total["down_seconds"])]
    if total.get("outages"):
        parts.append(_outages(total["outages"]))
    return " · ".join(parts)


def _days(seconds: float) -> str:
    return notify._span(int(seconds)) if seconds % 86400 else f"{int(seconds // 86400)} days"


def coverage_text(data: dict) -> str:
    """"Prometheus holds 29d 14h of the month's 31 days." - or '' when it holds (nearly) all of it."""
    span = data["until"] - data["start"]
    if span <= 0 or data["recorded_seconds"] >= span * COVERED_ENOUGH:
        return ""
    return (f"Prometheus holds {notify._span(data['recorded_seconds'])} of the month's "
            f"{_days(span)}; the rest is before its retention or was not recorded.")


def _summary(data: dict) -> str:
    servers, network = data.get("servers"), data.get("network")
    parts = []
    if servers and servers["total"]["count"]:
        t = servers["total"]
        n = t["count"]
        parts.append(f"Fleet availability {availability_text(t['percent'])} across {n} server{'s' if n != 1 else ''} "
                     f"in {data['label']}.")
        if t["unreachable"]:
            u = t["unreachable"]
            parts.append(f"{u} {'were' if u != 1 else 'was'} unreachable at some point, "
                         f"down {notify._span(t['down_seconds'])} in all over {_outages(t['outages'])}.")
        else:
            parts.append("Every server answered throughout.")
    if network and network["total"]["count"]:
        t = network["total"]
        n = t["count"]
        parts.append(f"Network: {availability_text(t['percent'])} across {n} device{'s' if n != 1 else ''}"
                     + (f", {_outages(t['outages'])}." if t["outages"] else "."))
    if not parts:
        parts.append(f"No availability was recorded in {data['label']}.")
    if not data.get("complete"):
        parts.append("The month is not over yet.")
    covered = coverage_text(data)
    if covered:
        parts.append(covered)
    return " ".join(parts)


def _span_text(data: dict, zone: Optional[tzinfo]) -> str:
    """"1 Aug – 31 Aug"."""
    zone = zone or timezone.utc
    start = datetime.fromtimestamp(data["start"], zone)
    last = datetime.fromtimestamp(data["until"] - 1, zone)
    return f"{start.day} {start:%b} – {last.day} {last:%b}"


def build_card(data: dict, zone: Optional[tzinfo] = None) -> dict[str, Any]:
    """The month as one Cliq card, in the shapes the digest's card uses.

    Domains first - which part of the fleet had the bad month - then the
    machines that let it down, then the network by kind of device. Labelled
    fields, each section only when it has something in it, at most
    MAX_LISTED rows with the rest counted.
    """
    slides: list[dict[str, Any]] = []
    servers, network = data.get("servers"), data.get("network")
    if servers and servers["groups"]:
        listed = servers["groups"][:MAX_LISTED]
        slides.append({
            "type": "label",
            "title": "By domain",
            "data": [{g["name"]: _figure(g["total"])} for g in listed] + _overflow(servers["groups"], len(listed)),
        })
    if servers and servers["worst"]:
        listed = servers["worst"][:MAX_LISTED]
        slides.append({
            "type": "label",
            "title": "Least available",
            "data": [{r["name"]: _figure(r)} for r in listed]
                    + _overflow(servers["worst"], len(listed)),
        })
    if network and network["groups"]:
        listed = network["groups"][:MAX_LISTED]
        slides.append({
            "type": "label",
            "title": "Network devices",
            "data": [{g["name"]: _figure(g["total"])} for g in listed] + _overflow(network["groups"], len(listed)),
        })
    slides.append({"type": "text", "title": "",
                   "data": f"_{data['label']} · {data['zone']} · UniDash monthly report_"})
    card: dict[str, Any] = {
        "text": _summary(data),
        "bot": notify._bot(),
        "card": {"title": f"\U0001F4C5 Monthly availability · {data['label']} ({_span_text(data, zone)})",
                 "theme": "modern-inline"},
        "slides": slides,
    }
    base = data.get("link")
    if base:
        card["buttons"] = [
            notify._button("Open UniDash", f"{base}/"),
            notify._button("Availability", f"{base}/#/availability"),
        ]
    return card


def format_report(data: dict, zone: Optional[tzinfo] = None) -> str:
    """The same month as plain text, for when Cliq refuses the card."""
    lines = [f"*Monthly availability · {data['label']} ({_span_text(data, zone)})*", _summary(data)]
    servers, network = data.get("servers"), data.get("network")
    for g in (servers or {}).get("groups", [])[:MAX_LISTED]:
        lines.append(f"• {g['name']}: {_figure(g['total'])}")
    for r in (servers or {}).get("worst", [])[:MAX_LISTED]:
        lines.append(f"• {r['name']}: {_figure(r)}")
    for g in (network or {}).get("groups", [])[:MAX_LISTED]:
        lines.append(f"• {g['name']}: {_figure(g['total'])}")
    if data.get("link"):
        lines.append(f"{data['link']}/")
    return "\n".join(lines)


# --- Sending -----------------------------------------------------------------


def deliver(data: dict, zone: Optional[tzinfo] = None) -> dict[str, Any]:
    """Post the month's card, by the digest's delivery rules (digest.post_to_cliq)."""
    return digest.post_to_cliq(build_card(data, zone), format_report(data, zone), "monthly report")


def run_once(now: Optional[datetime] = None, *, query: Optional[Callable[..., dict]] = None,
             send: Callable[..., dict] = deliver) -> bool:
    """One look at the clock: send last month's report if it is due. True if it went.

    The slot is recorded only once the report has been delivered or logged,
    so a failure is tried again rather than marked done.
    """
    day, hour, minute = schedule()
    zone = digest.local_zone()
    # On the zone's wall clock whatever `now` came in: the 1st is the 1st in
    # TZ, not in the container's UTC.
    now = (now or datetime.now(zone)).astimezone(zone)
    slot = last_slot(now, day, hour, minute)
    state = load_state()
    if state is None or not digest.due(state, slot, now, CATCH_UP):
        return False
    year, month = previous_month(slot)
    data = gather(year, month, query=query, now=now, zone=now.tzinfo, link=digest.dashboard_url())
    send(data, now.tzinfo)
    save_state({"slot": slot.timestamp(), "month": month_key(year, month), "sent_at": now.timestamp()})
    log.info("monthly report for %s sent", month_key(year, month))
    return True


def forever(stop: threading.Event) -> None:
    """main.py's timer: wake at each slot (and hourly, for a clock that jumped), send when due."""
    if not ENABLED:
        log.info("monthly report off (UNIDASH_MONTHLY_REPORT=0)")
        return
    try:
        day, hour, minute = schedule()
    except ValueError as err:
        log.error("monthly report off: %s", err)
        return
    if stop.wait(STARTUP_DELAY):
        return
    while not stop.is_set():
        wait = 3600.0
        try:
            run_once()
            now = datetime.now(digest.local_zone())
            wait = min(wait, max(1.0, next_slot(now, day, hour, minute).timestamp() - now.timestamp()))
        except Exception:
            log.warning("the monthly report could not be sent; it will try again", exc_info=True)
            wait = RETRY_SECONDS
        stop.wait(wait)


# --- Routes ------------------------------------------------------------------


def _month_or_400(month: Optional[str], zone: tzinfo) -> tuple[int, int]:
    if not month:
        return previous_month(datetime.now(zone))
    try:
        return parse_month(month)
    except ValueError as err:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(err)) from err


def _gather_or_error(year: int, month: int, **kwargs: Any) -> dict[str, Any]:
    try:
        return gather(year, month, **kwargs)
    except ValueError as err:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(err)) from err
    except DigestError as err:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(err)) from err


@router.get("/api/reports/monthly")
def monthly_report(
    month: Optional[str] = Query(None, description="YYYY-MM; the previous calendar month when left out"),
    _: str | None = Depends(require_signed_in),
    principal: Principal | None = Depends(current_principal),
):
    """One calendar month's availability, for the machines this caller may see.

    What the dashboard's "Monthly report" workbook is built from, and the
    same figures as the 1st's Cliq card - narrowed, where the card is not,
    to the caller's domains and side, exactly as the inventory narrows them.
    """
    zone = digest.local_zone()
    year, mon = _month_or_400(month, zone)
    try:
        data = _gather_or_error(year, mon, visible=visible_for(principal), sides=sides_for(principal), zone=zone)
    except HTTPException:
        raise
    except Exception as err:
        # The inventory could not be read, and a narrowed report without it
        # would be an empty one that looks like a quiet month.
        log.warning("monthly report: the inventory could not be read (%s)", err)
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                            detail="The inventory cannot be read right now") from err
    return data


@router.post("/api/reports/monthly/send")
def send_now(
    month: Optional[str] = Query(None, description="YYYY-MM; the previous calendar month when left out"),
    principal: Principal | None = Depends(require_admin),
):
    """Post a month's report to Cliq now. Admins only, like the digest's: it
    posts to the team's channel as UniDash. Does not count as the month's
    report, so the scheduled one still goes."""
    zone = digest.local_zone()
    year, mon = _month_or_400(month, zone)
    data = _gather_or_error(year, mon, zone=zone, link=digest.dashboard_url())
    try:
        result = deliver(data, zone)
    except DigestError as err:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(err)) from err
    db.audit("monthly_report.sent", actor=username_of(principal), subject=month_key(year, mon),
             delivered=bool(result.get("delivered")), reason=result.get("reason"))
    return {key: value for key, value in result.items() if key in ("delivered", "reason", "status")}


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m app.monthly", description="The monthly availability report.")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--now", action="store_true", help="gather and send a month's report now")
    group.add_argument("--print", action="store_true", help="gather it and print the card, sending nothing")
    parser.add_argument("--month", help="YYYY-MM; the previous calendar month when left out")
    args = parser.parse_args(argv)
    zone = digest.local_zone()
    try:
        year, month = parse_month(args.month) if args.month else previous_month(datetime.now(zone))
        data = gather(year, month, zone=zone, link=digest.dashboard_url())
        if args.print:
            print(json.dumps(build_card(data, zone), indent=2, ensure_ascii=False))
            return 0
        result = deliver(data, zone)
    except (ValueError, DigestError) as err:
        print(f"monthly report: {err}")
        return 1
    print("delivered" if result.get("delivered") else f"not sent: {result.get('reason')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
