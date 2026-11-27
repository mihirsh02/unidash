"""The weekly digest: one Cliq card on a Monday morning about the week gone.

An alert says what is wrong now, and says nothing once it has resolved. What
nobody is told is what the week was like: which machines dropped out and for
how long, which rules kept firing, which disk is creeping towards full, which
host has had security fixes waiting for a fortnight. Each is a question the
dashboard can answer, but only for somebody who opens it and asks. This asks
for them, once a week, and posts the answers where the alerts already go.

What goes in, all from Prometheus and all over the last seven days:

  Downtime          servers that were unreachable at some point, with their
                    availability and how long they were down - from the
                    recorded unidash_up_by_server (alert.rules.yml), the same
                    series the dashboard's Availability figures read
  Noisiest alerts   the rules that fired most often, counted as separate
                    episodes (a rule that fires, resolves and fires again is
                    twice), with how long they were firing in all
  Disks filling     every volume that will fill within 30 days at the last
                    six hours' rate - the DiskFillingUp rules' forecast, with
                    a longer horizon than their 4-day alarm
  Security updates  pending security fixes per host: apt's security count on
                    Linux, updates Microsoft gave a severity on Windows (it
                    rates only security updates)

When: UNIDASH_DIGEST_DAY (default mon) at UNIDASH_DIGEST_TIME (default 09:00)
in the zone `TZ` names - an IANA name such as Asia/Kolkata, set for the API as
it is for the scheduler; without one, the container's own clock, which is
UTC. UNIDASH_DIGEST=0 turns it off.

Once a week, whatever happens to the process. The slot last sent is recorded
in the database (app_state, key "digest"; it was digest.json in the data
directory until schema v9, imported on first use and deleted), and a restart
finds it there and sends nothing. While the database cannot be read nothing
is sent: not knowing whether this week's went is not a reason to send it
again. A slot sent when the database then cannot be written is kept in
memory, so this process does not send it twice either.
A digest missed because the API was not running at the time is sent when it
comes back, within a day of the slot; later than that the week is skipped
rather than posted on a Thursday as if it were Monday's. A digest that cannot
be gathered (Prometheus not answering) is not sent at all: "a quiet week"
built from no answers would be a lie. It is tried again every 15 minutes
inside that day.

By hand: POST /api/digest/send (admins; "Weekly digest" in the overviews'
round action button, src/components/FleetActions.jsx) or
`python -m app.digest --now`. Neither counts as
the week's digest, so Monday's still goes.
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import os
import threading
import urllib.error
from datetime import datetime, timedelta, timezone, tzinfo
from datetime import time as clock
from typing import Any, Callable, Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, status

from . import DATA_DIR, env_bool, env_str, prom
from . import notify
from .auth import Principal, require_admin, username_of
from .db import db

log = logging.getLogger("unidash.digest")

router = APIRouter()

DAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")

ENABLED = env_bool("UNIDASH_DIGEST", True)
DAY = env_str("UNIDASH_DIGEST_DAY", "mon") or "mon"
TIME = env_str("UNIDASH_DIGEST_TIME", "09:00") or "09:00"

STATE_FILE = DATA_DIR / "digest.json"

#: How long after its slot a missed digest is still worth sending.
CATCH_UP = timedelta(hours=24)
#: How soon a digest that could not be gathered or delivered is tried again.
RETRY_SECONDS = 15 * 60
#: Let Prometheus settle after a restart of the whole stack before asking it
#: about a week.
STARTUP_DELAY = 60.0

WINDOW = "7d"
WINDOW_SECONDS = 7 * 86400
#: unidash_up_by_server is recorded every 30s (the unidash-fleet group), so
#: each 0 sample is thirty seconds of downtime.
UP_STEP_SECONDS = 30
#: "Will fill within" for the digest, against the DiskFillingUp rules' 4.
FILL_HORIZON_DAYS = 30
#: Rows in one section of the card; the rest are counted. Cliq draws a long
#: card as a wall, and a digest is read in the time it takes to scroll past.
MAX_LISTED = 8
MAX_ALERTS = 5

# The DiskFillingUp rules' forecast (alert.rules.yml) - free bytes over the
# rate they are falling at, in days - with the digest's horizon, folded to one
# row per volume however many addresses the machine is scraped at.
_LINUX_FS = 'fstype!~"tmpfs|overlay|squashfs|ramfs|rootfs|9p|drvfs|nfs.*|cifs|smb.*|fuse.*|autofs"'
_WINDOWS_VOLUMES = 'volume!~"HarddiskVolume.*"'

QUERIES = {
    # Per server, over the week: samples recorded, and how many said up.
    "samples": f"sum by (server_id, server_name) (count_over_time(unidash_up_by_server[{WINDOW}]))",
    "up": f"sum by (server_id, server_name) (sum_over_time(unidash_up_by_server[{WINDOW}]))",
    # An episode is a minute in which a rule is firing and was not a minute
    # before. Watchdog fires for ever by design and would top every week.
    "episodes": (
        'sum by (alertname) (count_over_time((ALERTS{alertstate="firing", alertname!="Watchdog"}'
        f' unless ALERTS{{alertstate="firing"}} offset 1m)[{WINDOW}:1m]))'
    ),
    "firing_minutes": (
        f'sum by (alertname) (count_over_time(ALERTS{{alertstate="firing", alertname!="Watchdog"}}[{WINDOW}:1m]))'
    ),
    "filling": (
        f"min by (server_id, server_name, mountpoint) ("
        f"(node_filesystem_avail_bytes{{{_LINUX_FS}}} / -deriv(node_filesystem_avail_bytes{{{_LINUX_FS}}}[6h]))"
        f" / 86400 > 0 < {FILL_HORIZON_DAYS} and on (server_id) unidash_active)"
        f" or min by (server_id, server_name, volume) ("
        f"(windows_logical_disk_free_bytes{{{_WINDOWS_VOLUMES}}} / -deriv(windows_logical_disk_free_bytes{{{_WINDOWS_VOLUMES}}}[6h]))"
        f" / 86400 > 0 < {FILL_HORIZON_DAYS} and on (server_id) unidash_active)"
    ),
    # The Updates panel's figures (src/metrics.js updatesSecurity, and the
    # rows Microsoft rated), counted once per machine however many addresses
    # answer for it.
    "security": (
        "max by (server_id, server_name) (sum by (server_id, server_name, instance) ("
        "apt_security_upgrades_pending or yum_security_upgrades_pending)) > 0"
        " and on (server_id) unidash_active"
        ' or count by (server_id, server_name) (max without (instance) (windows_update_pending_info{severity!=""}))'
        " and on (server_id) unidash_active"
    ),
}


class DigestError(RuntimeError):
    """The digest could not be gathered or delivered; the message is safe to show."""


# --- When --------------------------------------------------------------------


def schedule(day: Optional[str] = None, at: Optional[str] = None) -> tuple[int, int, int]:
    """(weekday, hour, minute) from the two settings. ValueError names the bad one."""
    day = DAY if day is None else day
    at = TIME if at is None else at
    weekday = (day or "").strip().lower()[:3]
    if weekday not in DAYS:
        raise ValueError(f"UNIDASH_DIGEST_DAY={day!r} is not one of {', '.join(DAYS)}")
    try:
        hour, minute = (int(part) for part in (at or "").strip().split(":"))
        if not (0 <= hour < 24 and 0 <= minute < 60):
            raise ValueError
    except ValueError:
        raise ValueError(f"UNIDASH_DIGEST_TIME={at!r} is not a time of day as HH:MM") from None
    return DAYS.index(weekday), hour, minute


def local_zone() -> tzinfo:
    """The zone the schedule is read in: TZ as an IANA name, else the system's.

    A real zone, as the backup scheduler uses, so 09:00 stays 09:00 across a
    daylight-saving change. A TZ this image cannot resolve is logged and the
    digest (and the monthly report, which reads its days in the same zone)
    runs on UTC - the API is not stopped over a chat message.
    """
    name = (os.getenv("TZ") or "").strip().lstrip(":")
    if not name:
        return datetime.now().astimezone().tzinfo or timezone.utc
    try:
        return ZoneInfo(name)
    except (KeyError, ValueError, OSError):
        # Once per name, not once per call: this is asked every 15 minutes
        # by two timers and on every monthly-report request, and the same
        # warning each time buries everything else in the log.
        if name not in _WARNED_ZONES:
            _WARNED_ZONES.add(name)
            log.warning("TZ=%r is not a time zone this image knows; the digest and monthly report run on UTC", name)
        return timezone.utc


#: The TZ names local_zone has already warned about.
_WARNED_ZONES: set[str] = set()


def last_slot(now: datetime, weekday: int, hour: int, minute: int) -> datetime:
    """The latest scheduled moment at or before `now`, on `now`'s wall clock.

    Built from the calendar date, and compared as instants: two datetimes that
    share a tzinfo compare by wall time, which is an hour wrong once a year.
    """
    day = now.date() - timedelta(days=(now.weekday() - weekday) % 7)
    at = datetime.combine(day, clock(hour, minute), tzinfo=now.tzinfo)
    if at.timestamp() > now.timestamp():
        at = datetime.combine(day - timedelta(days=7), clock(hour, minute), tzinfo=now.tzinfo)
    return at


def next_slot(now: datetime, weekday: int, hour: int, minute: int) -> datetime:
    """The first scheduled moment strictly after `now`."""
    last = last_slot(now, weekday, hour, minute)
    return datetime.combine(last.date() + timedelta(days=7), clock(hour, minute), tzinfo=now.tzinfo)


def due(state: dict, slot: datetime, now: datetime, catch_up: Optional[timedelta] = None) -> bool:
    """Whether the digest for `slot` still has to go: not sent, and not too late.

    `catch_up` is how late is still worth it, CATCH_UP unless said - the
    monthly report (monthly.py) asks the same question of its own slots.
    """
    sent = state.get("slot")
    if isinstance(sent, (int, float)) and sent >= slot.timestamp():
        return False
    return timedelta(0) <= now - slot < (CATCH_UP if catch_up is None else catch_up)


#: What this process last sent, whatever the database managed to record.
_sent_here: dict = {}


def _newest(*states: dict) -> dict:
    """The state with the latest slot."""
    def slot(s: dict) -> float:
        value = s.get("slot")
        return float(value) if isinstance(value, (int, float)) else float("-inf")
    return max(states, key=slot)


def _import_state_file() -> Optional[dict]:
    """The old digest.json, once, into the table; deleted after. None without one."""
    if not STATE_FILE.exists():
        return None
    from .store import read_json

    try:
        data = read_json(STATE_FILE, {})
    except (OSError, ValueError) as err:
        log.warning("%s could not be read (%s); not imported", STATE_FILE, err)
        data = {}
    data = data if isinstance(data, dict) else {}
    if data:
        _write_state(data)
    STATE_FILE.unlink(missing_ok=True)
    return data


def write_app_state(key: str, state: dict) -> None:
    """One slot record into app_state under `key`. Raises what the database raises."""
    db.execute(
        "INSERT INTO app_state (key, value, updated_at) VALUES (%s, %s::jsonb, now()) "
        "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
        (key, json.dumps(state)),
    )


def _write_state(state: dict) -> None:
    write_app_state("digest", state)


def read_slot_state(key: str, sent_here: dict, what: str,
                    legacy: Optional[Callable[[], Optional[dict]]] = None) -> Optional[dict]:
    """The last slot sent under `key`, or None when the database cannot say.

    The once-per-slot rule, in one place for every scheduled post - this
    digest, and the monthly report (monthly.py), each under its own key and
    with its own `sent_here`: the database's record, or what this process
    sent when that is later; and nothing at all while the database cannot be
    read. `legacy` supplies a record from before the table, when there is no
    row yet.
    """
    if not db.configured:
        return dict(sent_here)
    try:
        rows = db.query("SELECT value FROM app_state WHERE key = %s", (key,))
        stored = rows[0][0] if rows else (legacy() if legacy else None)
    except Exception as err:
        log.warning("%s's last slot cannot be read (%s); not sending until it can", what, err)
        return None
    stored = stored if isinstance(stored, dict) else {}
    return _newest(stored, sent_here) if sent_here else stored


def record_slot_state(state: dict, sent_here: dict, write: Callable[[dict], None], what: str) -> None:
    """Remember a slot as sent: in `sent_here` first, then through `write`.

    In memory whatever the database then says, so a slot this process sent is
    not sent by it again when the write fails.
    """
    sent_here.clear()
    sent_here.update(state)
    if not db.configured:
        return
    try:
        write(state)
    except Exception as err:
        # Remembered above, so this process does not send it again.
        log.warning("%s was sent but its slot could not be recorded: %s", what, err)


def load_state() -> Optional[dict]:
    """The last slot sent, or None when the database cannot say.

    None, not "never sent": a digest sent twice because the database was
    down for the one check that mattered is the thing this guards against.
    """
    return read_slot_state("digest", _sent_here, "the digest", _import_state_file)


def save_state(state: dict) -> None:
    # _write_state looked up at the call, so a test's patch on it is the one used.
    record_slot_state(state, _sent_here, lambda s: _write_state(s), "the digest")


# --- What --------------------------------------------------------------------


def _rows(body: Any, what: str) -> list[dict]:
    if not isinstance(body, dict) or body.get("status") != "success":
        error = body.get("error") if isinstance(body, dict) else None
        raise DigestError(f"Prometheus could not answer the {what} question: {error or 'no answer'}")
    out = []
    for row in (body.get("data") or {}).get("result") or []:
        try:
            value = float(row["value"][1])
        except (KeyError, IndexError, TypeError, ValueError):
            continue
        if math.isfinite(value):
            out.append({"labels": row.get("metric") or {}, "value": value})
    return out


def _names() -> dict[str, str]:
    """Inventory names by id: a server renamed during the week is one row under
    its name of today. Best effort - the series' own label stands in."""
    try:
        from .api.deps import store

        return {s.id: s.name for s in store.list()}
    except Exception:
        log.debug("digest: no inventory names", exc_info=True)
        return {}


def gather(query: Callable[..., dict] = prom.query, *, end: Optional[float] = None,
           link: Optional[str] = None) -> dict:
    """Everything the card says, as plain data. Raises DigestError."""
    end = datetime.now(timezone.utc).timestamp() if end is None else end
    rows = {key: _rows(query(expr, end), key) for key, expr in QUERIES.items()}
    names = _names()

    def name_of(labels: dict) -> str:
        sid = labels.get("server_id") or ""
        return names.get(sid) or labels.get("server_name") or sid or "?"

    # A rename inside the week splits a server into two series; they are the
    # same machine at different times, so their samples add.
    samples: dict[str, float] = {}
    up: dict[str, float] = {}
    label_of: dict[str, dict] = {}
    for key, target in (("samples", samples), ("up", up)):
        for row in rows[key]:
            sid = row["labels"].get("server_id")
            if not sid:
                continue
            target[sid] = target.get(sid, 0.0) + row["value"]
            label_of.setdefault(sid, row["labels"])
    down = []
    for sid, count in samples.items():
        missing = count - up.get(sid, 0.0)
        if count > 0 and missing > 0:
            down.append({
                "id": sid,
                "name": name_of(label_of[sid]),
                "seconds": int(round(missing * UP_STEP_SECONDS)),
                "percent": 100.0 * up.get(sid, 0.0) / count,
            })
    down.sort(key=lambda d: (-d["seconds"], d["name"]))

    minutes = {r["labels"].get("alertname"): r["value"] for r in rows["firing_minutes"]}
    alerts = [
        {"name": r["labels"].get("alertname") or "?", "episodes": int(r["value"]),
         "minutes": int(minutes.get(r["labels"].get("alertname"), 0))}
        for r in rows["episodes"] if r["value"] >= 1
    ]
    alerts.sort(key=lambda a: (-a["episodes"], -a["minutes"], a["name"]))

    disks = [
        {"server": name_of(r["labels"]), "disk": r["labels"].get("mountpoint") or r["labels"].get("volume") or "",
         "days": r["value"]}
        for r in rows["filling"]
    ]
    disks.sort(key=lambda d: (d["days"], d["server"], d["disk"]))

    security = [{"server": name_of(r["labels"]), "count": int(r["value"])} for r in rows["security"] if r["value"] >= 1]
    security.sort(key=lambda s: (-s["count"], s["server"]))

    return {
        "start": end - WINDOW_SECONDS,
        "end": end,
        "servers": sum(1 for count in samples.values() if count > 0),
        "down": down,
        "alerts": alerts,
        "disks": disks,
        "security": security,
        "link": link,
    }


def dashboard_url() -> Optional[str]:
    """The dashboard's address, from Prometheus' own: it runs at <dashboard>/prom/
    (docker-compose.yml, --web.external-url), so the dashboard is one level up -
    the way the alert relay reads it from Alertmanager's. None when Prometheus
    does not say, and the card then goes without buttons."""
    body = prom._get_json(f"{prom.PROM_URL}/api/v1/status/flags")
    url = str(((body or {}).get("data") or {}).get("web.external-url") or "").rstrip("/")
    if not url.startswith(("https://", "http://")):
        return None
    if url.endswith("/prom"):
        url = url[: -len("/prom")]
    return url or None


# --- The card ----------------------------------------------------------------


def availability_text(percent: float) -> str:
    """"99.4%" - cut, not rounded, so a server that was down is never "100%"."""
    if percent >= 100:
        return "100%"
    return f"{math.floor(percent * 10) / 10:.1f}%"


def _range(data: dict, zone: Optional[tzinfo]) -> str:
    start = datetime.fromtimestamp(data["start"], zone or timezone.utc)
    end = datetime.fromtimestamp(data["end"], zone or timezone.utc)
    return f"{start.day} {start:%b} – {end.day} {end:%b}"


def _times(n: int) -> str:
    return "once" if n == 1 else "twice" if n == 2 else f"{n} times"


def _summary(data: dict) -> str:
    n, down = data["servers"], len(data["down"])
    if not n:
        parts = ["No availability has been recorded for the last 7 days yet."]
    elif down:
        parts = [f"{down} of {n} server{'s' if n != 1 else ''} {'were' if down != 1 else 'was'} "
                 f"unreachable at some point in the last 7 days."]
    else:
        parts = [f"All {n} server{'s' if n != 1 else ''} answered throughout the last 7 days."]
    fired = sum(a["episodes"] for a in data["alerts"])
    parts.append(f"Alerts fired {_times(fired)}." if fired else "No alert fired.")
    if data["disks"]:
        parts.append(f"{len(data['disks'])} disk{'s' if len(data['disks']) != 1 else ''} will fill within {FILL_HORIZON_DAYS} days.")
    if data["security"]:
        total = sum(s["count"] for s in data["security"])
        parts.append(f"{total} security update{'s' if total != 1 else ''} waiting.")
    return " ".join(parts)


def _overflow(rows: list, shown: int) -> list[dict[str, str]]:
    rest = len(rows) - shown
    return [{"…": f"and {rest} more"}] if rest > 0 else []


def build_digest_card(data: dict, zone: Optional[tzinfo] = None) -> dict[str, Any]:
    """The week as one Cliq card, in the shapes build_card already uses.

    Labelled fields for anything with a figure beside a name, a list for the
    alerts, each section only when it has something in it, and at most
    MAX_LISTED rows a section with the rest counted. No table: Cliq stretches
    a card holding one to the width of the chat (see notify.build_card).
    """
    slides: list[dict[str, Any]] = []
    if data["down"]:
        listed = data["down"][:MAX_LISTED]
        slides.append({
            "type": "label",
            "title": "Downtime",
            "data": [{d["name"]: f"{availability_text(d['percent'])} · down {notify._span(d['seconds'])}"}
                     for d in listed] + _overflow(data["down"], len(listed)),
        })
    if data["alerts"]:
        listed = data["alerts"][:MAX_ALERTS]
        slides.append({
            "type": "list",
            "title": "Noisiest alerts",
            "data": [f"*{notify._human(a['name'])}* · {_times(a['episodes'])}"
                     + (f" · {notify._span(a['minutes'] * 60)} firing" if a["minutes"] else "")
                     for a in listed],
        })
    if data["disks"]:
        listed = data["disks"][:MAX_LISTED]
        slides.append({
            "type": "label",
            "title": f"Filling within {FILL_HORIZON_DAYS} days",
            "data": [{f"{d['server']} {d['disk']}".strip(): f"full in ~{max(1, round(d['days']))} days"}
                     for d in listed] + _overflow(data["disks"], len(listed)),
        })
    if data["security"]:
        listed = data["security"][:MAX_LISTED]
        slides.append({
            "type": "label",
            "title": "Security updates",
            "data": [{s["server"]: f"{s['count']} pending"} for s in listed] + _overflow(data["security"], len(listed)),
        })
    slides.append({"type": "text", "title": "", "data": "_Last 7 days · UniDash weekly digest_"})

    card: dict[str, Any] = {
        "text": _summary(data),
        "bot": notify._bot(),
        "card": {"title": f"\U0001F4CB Weekly digest · {_range(data, zone)}", "theme": "modern-inline"},
        "slides": slides,
    }
    base = data.get("link")
    if base:
        card["buttons"] = [
            notify._button("Open UniDash", f"{base}/"),
            notify._button("Availability", f"{base}/#/availability"),
        ]
    return card


def format_digest(data: dict, zone: Optional[tzinfo] = None) -> str:
    """The same week as plain text, for when Cliq refuses the card."""
    lines = [f"*Weekly digest · {_range(data, zone)}*", _summary(data)]
    for d in data["down"][:MAX_LISTED]:
        lines.append(f"• {d['name']}: {availability_text(d['percent'])}, down {notify._span(d['seconds'])}")
    for a in data["alerts"][:MAX_ALERTS]:
        lines.append(f"• {notify._human(a['name'])} fired {_times(a['episodes'])}")
    for d in data["disks"][:MAX_LISTED]:
        lines.append(f"• {d['server']} {d['disk']} full in ~{max(1, round(d['days']))} days")
    for s in data["security"][:MAX_LISTED]:
        lines.append(f"• {s['server']}: {s['count']} security updates pending")
    if data.get("link"):
        lines.append(f"{data['link']}/")
    return "\n".join(lines)


# --- Sending -----------------------------------------------------------------


def post_to_cliq(card: dict[str, Any], message: str, what: str, urls: Optional[list[str]] = None) -> dict[str, Any]:
    """Post a card, as the alert relay posts one. Raises DigestError.

    The relay's rules, word for word: a dry run or a missing webhook logs the
    message instead; a 400 is Cliq refusing the card's shape, and the same
    post goes again as plain text; anything else is a failure, counted where
    UniDashNotificationsFailing looks - the channel is the same one. `what`
    names the post in the log: "weekly digest", "monthly report".
    """
    # A report goes to the default target when the panel has one, else to
    # every channel (notify.report_urls) - or to the one target a row's
    # "send now" asked for.
    targets = notify.report_urls() if urls is None else urls
    if notify.DRY_RUN or not targets:
        reason = "dry-run" if notify.DRY_RUN else "no-url"
        log.warning("%s (not sent: %s)\n%s", what, reason, message)
        return {"delivered": False, "reason": reason, "message": message, "card": card}
    try:
        sent = notify.deliver(card, message, what, targets)
    except (urllib.error.URLError, TimeoutError) as err:
        raise DigestError(f"Cliq delivery failed: {err}") from err
    log.info("%s delivered (%s)", what, sent["status"])
    return {"delivered": True, "status": sent["status"]}


def deliver(data: dict, zone: Optional[tzinfo] = None) -> dict[str, Any]:
    """Post the week's card, by post_to_cliq's rules. Raises DigestError."""
    return post_to_cliq(build_digest_card(data, zone), format_digest(data, zone), "weekly digest")


def run_once(now: Optional[datetime] = None, *, query: Callable[..., dict] = prom.query,
             send: Callable[..., dict] = deliver) -> bool:
    """One look at the clock: send this week's digest if it is due. True if it went.

    The slot is recorded only once the digest has been delivered or logged,
    so a failure is tried again rather than marked done.
    """
    weekday, hour, minute = schedule()
    zone = local_zone()
    now = now or datetime.now(zone)
    slot = last_slot(now, weekday, hour, minute)
    state = load_state()
    if state is None or not due(state, slot, now):
        return False
    data = gather(query, end=now.timestamp(), link=dashboard_url())
    send(data, now.tzinfo)
    save_state({"slot": slot.timestamp(), "sent_at": now.timestamp()})
    log.info("weekly digest for %s sent", slot.isoformat())
    return True


def forever(stop: threading.Event) -> None:
    """main.py's timer: wake at each slot (and hourly, for a clock that jumped), send when due."""
    if not ENABLED:
        log.info("weekly digest off (UNIDASH_DIGEST=0)")
        return
    try:
        weekday, hour, minute = schedule()
    except ValueError as err:
        log.error("weekly digest off: %s", err)
        return
    if stop.wait(STARTUP_DELAY):
        return
    while not stop.is_set():
        wait = 3600.0
        try:
            run_once()
            now = datetime.now(local_zone())
            wait = min(wait, max(1.0, next_slot(now, weekday, hour, minute).timestamp() - now.timestamp()))
        except Exception:
            log.warning("the weekly digest could not be sent; it will try again", exc_info=True)
            wait = RETRY_SECONDS
        stop.wait(wait)


# --- By hand -----------------------------------------------------------------


@router.post("/api/digest/send")
def send_now(principal: Principal | None = Depends(require_admin)):
    """Send a digest of the last 7 days now. Admins only: it posts to the
    team's channel as UniDash, and the channel is not a viewer's to fill.
    Does not count as the week's digest."""
    try:
        data = gather(link=dashboard_url())
        result = deliver(data, local_zone())
    except DigestError as err:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(err)) from err
    db.audit("digest.sent", actor=username_of(principal), subject=None,
             delivered=bool(result.get("delivered")), reason=result.get("reason"))
    return {key: value for key, value in result.items() if key in ("delivered", "reason", "status")}


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m app.digest", description="The weekly Cliq digest.")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--now", action="store_true", help="gather and send a digest of the last 7 days now")
    group.add_argument("--print", action="store_true", help="gather it and print the card, sending nothing")
    args = parser.parse_args(argv)
    try:
        data = gather(link=dashboard_url())
        if args.print:
            print(json.dumps(build_digest_card(data, local_zone()), indent=2, ensure_ascii=False))
            return 0
        result = deliver(data, local_zone())
    except DigestError as err:
        print(f"digest: {err}")
        return 1
    print("delivered" if result.get("delivered") else f"not sent: {result.get('reason')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
