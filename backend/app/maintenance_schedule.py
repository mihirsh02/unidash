"""When a maintenance window is open: its occurrences, in UTC.

The recurrence half of maintenance.py (see "Recurrence" there): a one-off
window is open from its start to its end; a weekly one at a weekday and a
local time in its own zone, for its duration. Pure functions of a window and
a moment, plus the time helpers they and the rest of maintenance.py share.
Moved out of maintenance.py, which re-exports every name here.
"""

from __future__ import annotations

import logging
import os
from datetime import datetime, time, timedelta, timezone
from typing import Any, Optional
from zoneinfo import ZoneInfo

# The same logger as the rest of maintenance, so its one warning reads as it
# always has.
log = logging.getLogger("unidash.maintenance")


WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")


def ops_zone() -> ZoneInfo:
    """The API's own zone: TZ as an IANA name, else UTC.

    The API's TZ setting (settings.py writes TZ=Asia/Kolkata on a new
    install, in api.env and ops.env alike). Unlike the scheduler this does not refuse to start on a name it
    cannot resolve - the API has more to do than this - but says so, and
    falls back to UTC.
    """
    name = (os.getenv("TZ") or "").strip().lstrip(":") or "UTC"
    try:
        return ZoneInfo(name)
    except (KeyError, ValueError, OSError):
        # Once per name, as digest.local_zone does: this is asked for every
        # window on every pass.
        if name not in _WARNED_ZONES:
            _WARNED_ZONES.add(name)
            log.warning("TZ=%r is not a time zone name this image knows; maintenance uses UTC", name)
        return ZoneInfo("UTC")


#: The TZ names ops_zone has already warned about.
_WARNED_ZONES: set[str] = set()


def _zone(name: Optional[str]) -> ZoneInfo:
    try:
        return ZoneInfo(name) if name else ops_zone()
    except (KeyError, ValueError, OSError):
        return ops_zone()


def _utc(at: datetime) -> datetime:
    return at.astimezone(timezone.utc)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(at: Optional[datetime]) -> Optional[str]:
    return _utc(at).isoformat() if isinstance(at, datetime) else None


def _parse(value: Any) -> Optional[datetime]:
    if isinstance(value, datetime):
        return value
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


# ---------------------------------------------------------------------------
# When a window is open
# ---------------------------------------------------------------------------


def _weekly_starts(w: dict, around: datetime) -> list[datetime]:
    """The starts of a weekly window's occurrences near `around`, in UTC.

    From a week before to two weeks after, which covers "the one open now"
    (an occurrence is shorter than a week) and "the next one". Only those at
    or after the series' first occurrence and, when it has an end, before it.
    """
    zone = _zone(w.get("timezone"))
    hour, minute = (int(p) for p in str(w.get("local_time") or "00:00").split(":", 1))
    weekday = int(w.get("weekday") or 0)
    local_day = around.astimezone(zone).date()
    first, until = w["starts_at"], w.get("ends_at")
    out = []
    for offset in range(-7, 15):
        day = local_day + timedelta(days=offset)
        if day.weekday() != weekday:
            continue
        start = _utc(datetime.combine(day, time(hour, minute), tzinfo=zone))
        if start < first or (until is not None and start >= until):
            continue
        out.append(start)
    return out


def _span(w: dict, start: datetime) -> tuple[datetime, datetime]:
    end = start + timedelta(minutes=int(w["duration_minutes"]))
    until = w.get("ends_at")
    return start, (min(end, until) if until is not None else end)


def occurrence(w: dict, now: Optional[datetime] = None) -> Optional[tuple[datetime, datetime]]:
    """The occurrence open at `now`, as (start, end) in UTC, or None."""
    now = now or _now()
    if w.get("recurrence") != "weekly":
        start, end = w["starts_at"], w.get("ends_at")
        return (start, end) if end is not None and start <= now < end else None
    for start in _weekly_starts(w, now):
        start, end = _span(w, start)
        if start <= now < end:
            return start, end
    return None


def next_occurrence(w: dict, now: Optional[datetime] = None) -> Optional[tuple[datetime, datetime]]:
    """The next occurrence that starts after `now`, or None if there is none."""
    now = now or _now()
    if w.get("recurrence") != "weekly":
        start = w["starts_at"]
        return (start, w["ends_at"]) if start > now and w.get("ends_at") is not None else None
    for start in _weekly_starts(w, now):
        if start > now:
            return _span(w, start)
    return None


def state_of(w: dict, now: Optional[datetime] = None) -> str:
    """'active', 'upcoming' or 'over'."""
    if occurrence(w, now):
        return "active"
    return "upcoming" if next_occurrence(w, now) else "over"
