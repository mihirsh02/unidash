"""Run the backup daily, the restore drill weekly and the rehearsal monthly, and record how each went.

The compose stack's `scheduler` service. It exists because a backup that
depends on somebody remembering to run it is not a backup, and a cron line on
the host is one more thing that lives outside the repository, is not in the
image, and quietly stops when the host is rebuilt. This is a small loop in the
same image as the API, started with the stack and restarted with it.

    python deploy/scheduler.py                    # the loop (the service's command)
    python deploy/scheduler.py --run-now backup   # one run, recorded like a scheduled one
    python deploy/scheduler.py --run-now drill
    python deploy/scheduler.py --run-now rehearsal
    python deploy/scheduler.py --show             # the status file, pretty-printed

What it runs is what an operator would run by hand: deploy/backup.py (with
--copy-to when a share is configured), deploy/restore-drill.py and
deploy/restore-rehearsal.py, as child processes, so a crash in any of them
cannot take the loop down with it.

**Two records of every run**, for two different readers:

* one JSON line on stdout - `docker compose logs scheduler`, or whatever ships
  the container logs - with the job, the exit code, the duration and the last
  lines of its output;
* the status file (UNIDASH_OPS_STATUS_FILE, default /ops/status.json), which
  holds only the latest outcome of each job. It lives on a volume the API
  mounts read-only, so the API can publish it as metrics and Prometheus can
  alert when the last good backup is too old - which catches the scheduler
  itself dying, not just a backup failing.

Status file, written atomically (a temporary file renamed over the old one):

    {
      "version": 1,
      "heartbeat": 1758600000.0,          # the loop is alive; updated every minute
      "started": 1758500000.0,            # when this scheduler process started
      "jobs": {
        "backup": {"last_run": ..., "last_success": ... | null,
                   "last_failure": ... | null, "last_exit_code": 0,
                   "last_duration_seconds": 12.3, "next_run": ...,
                   "last_size_bytes": 5242880,        # the newest good run, whole
                   "last_database_bytes": 1048576,    # ...and its database dump
                   "previous_database_bytes": 1040000,  # the good run before it
                   "last_tsdb_ok": true,              # its Prometheus history...
                   "last_tsdb_bytes": 734003200,      # ...and that archive's size
                   "last_tsdb_error": null,           # ...or why it is missing
                   "last_alertmanager_ok": true,      # its Alertmanager state
                   "last_reason": null},              # a failure's last line
        "drill":  { the same keys, without the sizes and the history },
        "rehearsal": { likewise }
      },
      "downtime": {                       # only once a gap has been seen
        "count": 3,
        "last": {"start": ..., "end": ..., "duration_seconds": 5400,
                 "start_local": "2026-09-24 01:10 IST", "end_local": "..."},
        "recent": [ the last ten, oldest first ]
      }
    }

Every time is Unix seconds (UTC). A job that has never run is absent.

**Sizes.** After a backup whose local run is good (exit 0, or 3: only the
share copy failed) the scheduler measures that run - the whole directory, and
the database dump its manifest records - and keeps the dump size it replaces
as `previous_database_bytes`. A failed backup changes none of the three, so
they always describe the last two good runs. The API publishes them, and
BackupShrank fires when a dump comes out under half the size of the one
before: a backup that verifies can still be a backup of far less than there
was - most of the data deleted, or a dump of the wrong database - and a size
that halves overnight is the one sign of it that needs no restore to see.

**The history** (backup.py, "The history") is measured from the same run:
whether its Prometheus snapshot and Alertmanager files made it in, the
archive's size, and why not when they did not. Unlike the sizes these are
recorded after every good run, a missing history included - that is the
news. BackupHistoryMissing fires on them.

**Why a job failed** is kept as `last_reason` - the drill's and the
rehearsal's logged verdict, else the last line the job printed (any password
in a URL hidden) - and cleared by the next success, so the admin panel's
Monitoring stack tab can say why without anybody reading the log.

**When**, in local time - the `TZ` ops setting, an IANA name such as
Asia/Kolkata (settings.py writes TZ=Asia/Kolkata on a new install, so the
value in use is always visible in `settings show`):

    UNIDASH_BACKUP_TIME   HH:MM, daily                  (default 02:30)
    UNIDASH_DRILL_TIME    HH:MM, on the day below       (default 04:00)
    UNIDASH_DRILL_DAY     mon..sun                      (default sun)
    UNIDASH_REHEARSAL_TIME  HH:MM, on the day below     (default 05:00)
    UNIDASH_REHEARSAL_DAY   mon..sun: the FIRST such day of each month (default sun)
    UNIDASH_BACKUP_KEEP   newest verified runs kept     (default 7)
    UNIDASH_BACKUP_KEEP_WEEKLY   and the newest of that many recent weeks  (default 0)
    UNIDASH_BACKUP_KEEP_MONTHLY  and of that many recent months            (default 0)
    UNIDASH_BACKUP_MAX_AGE_DAYS  and none older than this, but the newest  (default 7)
    UNIDASH_BACKUP_KEEP_TSDB     newest runs that keep their TSDB archive  (default 3)
    UNIDASH_CATCHUP_DELAY seconds after start before an overdue job runs
                          (default 600; `off` never catches up)

The schedule is worked out in that zone's wall-clock time, so 02:30 stays
02:30 across a daylight-saving change rather than drifting by the hour a fixed
UTC offset would.

**Catching up.** A run missed because the host was off is made up once the
scheduler is back - but only when it is actually overdue: the last success is
older than the job's period (a day for the backup, a week for the drill, 35
days - the longest gap between two first Sundays - for the rehearsal) and
nothing has been attempted in the last hour. So an ordinary restart dumps
nothing, a laptop that was off over Sunday 04:00 still gets its drill, and a
crash-looping scheduler cannot turn into a backup every minute. It waits
UNIDASH_CATCHUP_DELAY first, for the rest of the stack to settle, and looks
again just before running: a backup somebody took by hand in the meantime
counts. The backup goes first, so the drill and the rehearsal test it.

**Noticing its own downtime.** Nothing inside the stack can send an alert
while the stack is not running, and this deployment uses no outside service
that could. What it can do is say so afterwards. The heartbeat is the proof of
life: when the scheduler finds the last one more than five minutes old - on
start, after the host was off or Docker was stopped; or on a tick, after the
host slept - it records the gap in `downtime`. The API publishes it
(unidash_downtime_*), and the UniDashWasDown alert tells the chat "UniDash was
not running from A to B", which is also the list of hours in which no other
alert could have been sent.

Standard library only. Stops cleanly on SIGTERM (docker compose stop), and
does not start a job it cannot finish: a stop request during a run waits for
the run.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta, tzinfo
from datetime import time as clock
from pathlib import Path
from typing import Callable, Optional
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
STATUS_FILE = Path(os.getenv("UNIDASH_OPS_STATUS_FILE") or "/ops/status.json")
BACKUP_DIR = os.getenv("UNIDASH_BACKUP_DIR") or "/backups"
COPY_TO = os.getenv("UNIDASH_BACKUP_COPY_TO", "").strip()
# A week of nightly runs, the owner's limit (2026-10-29; it was three months
# of grandfather-father-son). Passed on the command line: backup.py takes
# its policy from its arguments, never from the environment, so a run by
# hand does exactly what its command line says.
KEEP = os.getenv("UNIDASH_BACKUP_KEEP", "").strip() or "7"
# The weekly and monthly halves of backup.py's retention, off by default:
# set them to keep the newest run of that many recent weeks / months too.
KEEP_WEEKLY = os.getenv("UNIDASH_BACKUP_KEEP_WEEKLY", "").strip() or "0"
KEEP_MONTHLY = os.getenv("UNIDASH_BACKUP_KEEP_MONTHLY", "").strip() or "0"
MAX_AGE_DAYS = os.getenv("UNIDASH_BACKUP_MAX_AGE_DAYS", "").strip() or "7"
KEEP_TSDB = os.getenv("UNIDASH_BACKUP_KEEP_TSDB", "").strip() or "3"

DAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")

#: In this order whenever several are due together: the drill and the
#: rehearsal should test the backup that was just taken, not yesterday's.
JOBS = ("backup", "drill", "rehearsal")

#: How often the loop wakes to refresh the heartbeat and check the clock. The
#: container healthcheck calls the scheduler dead after three of these.
TICK_SECONDS = 60

#: A backup or drill that runs longer than this is killed and recorded as a
#: failure. Generous: a dump of this database takes seconds; an hour means
#: something is stuck, and a stuck job must not block every later one.
JOB_TIMEOUT_SECONDS = 3600

#: A heartbeat older than this means the scheduler - and, in practice, the
#: whole stack or the host under it - was not running. Five ticks: long enough
#: that a `docker compose restart` or a quick redeploy is not "downtime", short
#: enough that any gap in which an alert could have been lost is recorded.
DOWNTIME_GAP_SECONDS = 300

#: Downtimes kept in the status file. The metrics carry only the last one;
#: the list is for a person reading `--show`.
DOWNTIME_HISTORY = 10

#: How far behind a job may fall before it is caught up at start. The
#: rehearsal's is the longest gap between two first Sundays of a month.
PERIOD_SECONDS = {"backup": 24 * 3600, "drill": 7 * 24 * 3600, "rehearsal": 35 * 24 * 3600}

#: A job attempted this recently is not caught up, whatever its outcome: a
#: backup that fails must not be retried on every restart of a crash loop.
RETRY_GUARD_SECONDS = 3600

DEFAULT_CATCHUP_DELAY = 600

#: backup.py's exit codes that leave a good local run behind: success, and
#: EXIT_COPY_FAILED (only the copy to the share failed). The run is measured
#: after either.
LOCAL_RUN_GOOD = (0, 3)

stop = threading.Event()


def emit(**fields) -> None:
    """One JSON line on stdout: the container log is the run log."""
    fields.setdefault("at", datetime.now().astimezone().isoformat(timespec="seconds"))
    print(json.dumps(fields, default=str), flush=True)


def parse_hhmm(name: str, default: str) -> tuple[int, int]:
    raw = (os.getenv(name) or default).strip()
    try:
        hour, minute = (int(part) for part in raw.split(":"))
        if not (0 <= hour < 24 and 0 <= minute < 60):
            raise ValueError
    except ValueError:
        raise SystemExit(f"{name}={raw!r} is not a time of day as HH:MM") from None
    return hour, minute


def weekday_setting(name: str, default: str = "sun") -> int:
    raw = (os.getenv(name) or default).strip().lower()[:3]
    if raw not in DAYS:
        raise SystemExit(f"{name}={raw!r} is not one of {', '.join(DAYS)}")
    return DAYS.index(raw)


def drill_weekday() -> int:
    return weekday_setting("UNIDASH_DRILL_DAY")


def rehearsal_weekday() -> int:
    return weekday_setting("UNIDASH_REHEARSAL_DAY")


def catchup_delay() -> Optional[int]:
    """Seconds to wait before catching up, or None for never."""
    raw = (os.getenv("UNIDASH_CATCHUP_DELAY") or "").strip().lower()
    if not raw:
        return DEFAULT_CATCHUP_DELAY
    if raw in ("off", "no", "false", "never"):
        return None
    try:
        value = int(raw)
        if value < 0:
            raise ValueError
    except ValueError:
        raise SystemExit(f"UNIDASH_CATCHUP_DELAY={raw!r} is not a number of seconds or `off`") from None
    return value


def local_zone() -> tzinfo:
    """The zone the schedule is read in: TZ as an IANA name, else the system's.

    A real zone rather than `datetime.now().astimezone()`, whose tzinfo is a
    fixed offset: with that, a backup planned on the Saturday before a
    daylight-saving change ran an hour off on the Sunday after it. A TZ this
    image cannot resolve stops the scheduler, loudly - the C library would
    quietly fall back to UTC and every job would run at the wrong hour.
    """
    name = (os.getenv("TZ") or "").strip().lstrip(":")
    if not name:
        return datetime.now().astimezone().tzinfo
    try:
        return ZoneInfo(name)
    except (KeyError, ValueError, OSError) as err:
        raise SystemExit(f"TZ={name!r} is not a time zone name this image knows "
                         f"(use one like Asia/Kolkata or UTC): {err}") from None


def _at(day, hour: int, minute: int, zone: Optional[tzinfo]) -> datetime:
    return datetime.combine(day, clock(hour, minute), tzinfo=zone)


def next_daily(now: datetime, hour: int, minute: int) -> datetime:
    """The next HH:MM on the wall clock of `now`'s zone, strictly after `now`.

    Built from the calendar date rather than by adding 24 hours, and compared
    as instants (timestamp) rather than as datetimes: two datetimes sharing a
    tzinfo compare by wall time, which is wrong for an hour every autumn.
    """
    day = now.date()
    for _ in range(3):
        at = _at(day, hour, minute, now.tzinfo)
        if at.timestamp() > now.timestamp():
            return at
        day += timedelta(days=1)
    raise AssertionError("unreachable: some day within three is later than now")


def next_weekly(now: datetime, weekday: int, hour: int, minute: int) -> datetime:
    day = now.date() + timedelta(days=(weekday - now.weekday()) % 7)
    at = _at(day, hour, minute, now.tzinfo)
    if at.timestamp() > now.timestamp():
        return at
    return _at(day + timedelta(days=7), hour, minute, now.tzinfo)


def _first_weekday(year: int, month: int, weekday: int):
    first = datetime(year, month, 1).date()
    return first + timedelta(days=(weekday - first.weekday()) % 7)


def next_monthly(now: datetime, weekday: int, hour: int, minute: int) -> datetime:
    """HH:MM on the first `weekday` of this month, or of the next if that has passed."""
    year, month = now.year, now.month
    for _ in range(3):
        at = _at(_first_weekday(year, month, weekday), hour, minute, now.tzinfo)
        if at.timestamp() > now.timestamp():
            return at
        year, month = (year + 1, 1) if month == 12 else (year, month + 1)
    raise AssertionError("unreachable: next month's first weekday is later than now")


def overdue(record: Optional[dict], job: str, now: float) -> bool:
    """Whether `job` has fallen behind its period and should be caught up."""
    record = record if isinstance(record, dict) else {}
    last_run = record.get("last_run")
    if isinstance(last_run, (int, float)) and now - last_run < RETRY_GUARD_SECONDS:
        return False
    last_success = record.get("last_success")
    if not isinstance(last_success, (int, float)):
        return True
    return now - last_success > PERIOD_SECONDS[job]


def plan_start(status: dict, now: datetime, schedule: dict[str, Callable[[datetime], datetime]],
               delay: Optional[int]) -> tuple[dict[str, datetime], set[str]]:
    """When each job runs next, and which of those runs are catch-ups."""
    due = {job: schedule[job](now) for job in JOBS}
    catchup: set[str] = set()
    if delay is None:
        return due, catchup
    soon = now + timedelta(seconds=delay)
    for job in JOBS:
        if (overdue(status["jobs"].get(job), job, now.timestamp())
                and soon.timestamp() < due[job].timestamp()):
            due[job] = soon
            catchup.add(job)
    return due, catchup


def load_status() -> dict:
    try:
        status = json.loads(STATUS_FILE.read_text(encoding="utf-8"))
        if isinstance(status, dict) and isinstance(status.get("jobs"), dict):
            return status
    except (OSError, ValueError):
        pass
    return {"version": 1, "jobs": {}}


def save_status(status: dict, heartbeat: bool = True) -> None:
    """Atomically: the API may read it at any moment and must never see half.

    `heartbeat` is False for `--run-now`: a backup taken by hand while the
    loop is dead must not make the loop look alive, nor shorten the downtime
    the loop records when it comes back.
    """
    status["version"] = 1
    if heartbeat:
        status["heartbeat"] = time.time()
    try:
        STATUS_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = STATUS_FILE.with_name(STATUS_FILE.name + ".tmp")
        tmp.write_text(json.dumps(status, indent=2, sort_keys=True), encoding="utf-8")
        # Readable by the API's user whatever the umask: it holds timestamps
        # and exit codes, nothing secret.
        tmp.chmod(0o644)
        os.replace(tmp, STATUS_FILE)
    except OSError as err:
        emit(event="status-write-failed", path=str(STATUS_FILE), error=str(err))


def _local(ts: float, zone: Optional[tzinfo]) -> str:
    return datetime.fromtimestamp(ts, zone).strftime("%Y-%m-%d %H:%M %Z").strip()


def note_downtime(status: dict, now: float, zone: Optional[tzinfo]) -> Optional[dict]:
    """Record a heartbeat gap longer than DOWNTIME_GAP_SECONDS, and return it.

    The gap runs from the last heartbeat to now: the window in which nothing
    in the stack was evaluating or sending alerts, give or take one tick.
    """
    previous = status.get("heartbeat")
    if not isinstance(previous, (int, float)) or now - previous <= DOWNTIME_GAP_SECONDS:
        return None
    gap = {
        "start": previous,
        "end": now,
        "duration_seconds": round(now - previous),
        "start_local": _local(previous, zone),
        "end_local": _local(now, zone),
    }
    record = status.get("downtime") if isinstance(status.get("downtime"), dict) else {}
    recent = [g for g in record.get("recent", []) if isinstance(g, dict)]
    recent = (recent + [gap])[-DOWNTIME_HISTORY:]
    count = record.get("count") if isinstance(record.get("count"), int) else 0
    status["downtime"] = {"count": count + 1, "last": gap, "recent": recent}
    return gap


def _say_downtime(gap: dict) -> None:
    emit(event="downtime", start=gap["start_local"], end=gap["end_local"],
         duration_seconds=gap["duration_seconds"])


def beat(zone: Optional[tzinfo]) -> None:
    """The heartbeat, on a fresh copy of the file (see run_job), noting any gap first."""
    status = load_status()
    gap = note_downtime(status, time.time(), zone)
    save_status(status)
    if gap:
        _say_downtime(gap)


def command(job: str, quiet: bool) -> list[str]:
    if job == "backup":
        cmd = [sys.executable, str(HERE / "backup.py"), "--out", BACKUP_DIR, "--keep", KEEP,
               "--keep-weekly", KEEP_WEEKLY, "--keep-monthly", KEEP_MONTHLY,
               "--keep-tsdb", KEEP_TSDB, "--max-age-days", MAX_AGE_DAYS]
        if COPY_TO:
            cmd += ["--copy-to", COPY_TO]
    elif job == "drill":
        cmd = [sys.executable, str(HERE / "restore-drill.py"), "--backups", BACKUP_DIR]
    elif job == "rehearsal":
        cmd = [sys.executable, str(HERE / "restore-rehearsal.py"), "--backups", BACKUP_DIR]
    else:
        raise ValueError(job)
    return cmd + (["--quiet"] if quiet else [])


def measure_backup(since: float) -> Optional[dict]:
    """The size of the run a backup just wrote, or None if there is none to find.

    The run is the newest verified one under BACKUP_DIR that started no
    earlier than `since` - to the second, because that is what its name
    records. backup.py's own helpers decide what "verified" is, imported here
    rather than at the top so that a scheduler whose sibling script cannot be
    imported still runs every job, and merely records no size.
    """
    try:
        if str(HERE) not in sys.path:
            sys.path.insert(0, str(HERE))
        import backup

        runs = [run for run in backup.verified_runs(Path(BACKUP_DIR))
                if backup.run_started(run).timestamp() >= int(since)]
        if not runs:
            return None
        run = runs[0]
        manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
        dump = manifest.get("database") if isinstance(manifest, dict) else None
        sizes = {
            "last_size_bytes": sum(p.stat().st_size for p in run.rglob("*") if p.is_file()),
            # A run without a dump is recorded as a dump of nothing: in the
            # compose stack there is always a database, so that is a backup
            # that lost it, and BackupShrank should say so.
            "last_database_bytes": int(dump.get("bytes") or 0) if isinstance(dump, dict) else 0,
        }
        sizes.update(history_outcome(manifest))
        return sizes
    except Exception as err:  # a size is a nicety; the job's record is not
        emit(event="measure-failed", job="backup", error=str(err))
        return None


def history_outcome(manifest: dict) -> dict:
    """What a run's manifest says of its history, as status-file fields.

    Nothing for a part the run was not asked to take (no data directory
    mounted - a checkout, not the stack), so BackupHistoryMissing stays quiet
    there; `ok` false with the reason for one that failed.
    """
    out: dict = {}
    prom = manifest.get("prometheus")
    if isinstance(prom, dict):
        out["last_tsdb_ok"] = bool(prom.get("ok"))
        out["last_tsdb_bytes"] = int(prom.get("bytes") or 0) if prom.get("ok") else None
        out["last_tsdb_error"] = None if prom.get("ok") else str(prom.get("error") or "")[:300]
    am = manifest.get("alertmanager")
    if isinstance(am, dict):
        out["last_alertmanager_ok"] = bool(am.get("ok"))
        out["last_alertmanager_error"] = None if am.get("ok") else str(am.get("error") or "")[:300]
    return out


def record_sizes(record: dict, sizes: dict) -> None:
    """The new run's sizes into the job's record, the old dump size kept as previous."""
    if isinstance(record.get("last_database_bytes"), (int, float)):
        record["previous_database_bytes"] = record["last_database_bytes"]
    record.update(sizes)


#: user:password@ in a URL, as backup.redact hides it - repeated here so a
#: reason is redacted even when backup.py cannot be imported.
_CREDENTIALS = re.compile(r"://([^:/@\s]+):[^@\s]+@")


#: The drill and the rehearsal append their verdict here, reason included,
#: whether their output was captured or went to a terminal.
VERDICT_LOGS = {"drill": "restore-drills.log", "rehearsal": "restore-rehearsals.log"}


def _last_verdict(job: str) -> Optional[str]:
    name = VERDICT_LOGS.get(job)
    if not name:
        return None
    try:
        with open(Path(BACKUP_DIR) / name, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            fh.seek(max(0, fh.tell() - 8192))
            last = fh.read().decode("utf-8", "replace").strip().splitlines()[-1]
        reason = json.loads(last).get("reason")
    except (OSError, ValueError, IndexError, AttributeError):
        return None
    return str(reason) if reason else None


def failure_reason(job: str, code: int, tail: list[str]) -> Optional[str]:
    """Why a job failed, in its own words: the drill's and the rehearsal's
    logged verdict, else the last line it printed. None on success."""
    if code == 0:
        return None
    reason = _last_verdict(job) or (tail[-1].strip() if tail else None)
    return _CREDENTIALS.sub(r"://\1:***@", reason)[:300] if reason else None


def _wait(proc: subprocess.Popen, on_tick: Optional[Callable[[], None]]) -> tuple[int, str]:
    """Wait for a job, beating the heart every tick while it runs.

    Without the beat, an hour-long job would read as an hour of downtime, and
    the healthcheck would call the scheduler dead half-way through a backup.
    communicate() may be called again after a timeout without losing output.
    """
    deadline = time.monotonic() + JOB_TIMEOUT_SECONDS
    while True:
        remaining = deadline - time.monotonic()
        try:
            out, err = proc.communicate(timeout=max(0.1, min(TICK_SECONDS, remaining)))
            return proc.returncode, (out or "") + (err or "")
        except subprocess.TimeoutExpired:
            if time.monotonic() >= deadline:
                proc.kill()
                out, err = proc.communicate()
                return 124, f"killed after {JOB_TIMEOUT_SECONDS}s\n" + (out or "") + (err or "")
            if on_tick is not None:
                on_tick()


def run_job(job: str, next_run: float | None = None, interactive: bool = False,
            on_tick: Optional[Callable[[], None]] = None) -> int:
    """Run one job and record it.

    `interactive` is `--run-now` from a terminal (`docker compose run --rm
    backup` is exactly that): the job's own output goes straight to the
    terminal, where a person is watching it. From the loop it is captured and
    its last lines put in the JSON log line instead.

    The status file is re-read just before it is written, never held in
    memory across a run: `--run-now` and the loop share one file, and neither
    may overwrite the other's record with a stale copy.
    """
    started = time.time()
    capture = None if interactive else subprocess.PIPE
    try:
        # Justified noqa below: our own interpreter running our own sibling
        # scripts with a fixed argument list. No shell.
        proc = subprocess.Popen(  # noqa: S603
            command(job, quiet=not interactive), stdout=capture, stderr=capture, text=True,
        )
        code, output = _wait(proc, on_tick)
    except OSError as err:
        code = 127
        output = f"could not start: {err}"
    finished = time.time()
    sizes = measure_backup(started) if job == "backup" and code in LOCAL_RUN_GOOD else None

    status = load_status()
    record = status["jobs"].setdefault(job, {})
    record["last_run"] = started
    record["last_exit_code"] = code
    record["last_duration_seconds"] = round(finished - started, 2)
    record.setdefault("last_success", None)
    record.setdefault("last_failure", None)
    record["last_success" if code == 0 else "last_failure"] = finished
    if next_run is not None:
        record["next_run"] = next_run
    if sizes:
        record_sizes(record, sizes)
    tail = [line for line in output.strip().splitlines() if line.strip()][-8:]
    record["last_reason"] = failure_reason(job, code, tail)
    save_status(status, heartbeat=not interactive)

    emit(event="job", job=job, ok=code == 0, exit_code=code,
         duration_seconds=record["last_duration_seconds"], output=tail)
    return code


# --- Requests from the admin panel --------------------------------------------
# The admin panel (backend/app/api/admin_panel.py) cannot touch the backups
# volume - only this process writes to it - so it asks: a row in the database's
# ops_requests table, which this loop claims within REQUEST_POLL_SECONDS and
# answers in the same row (deploy/ops_requests.py, shared with the control
# service: the connection, the claim, the answer, and what a restart left
# half-done). Three things only: take a backup now, delete one
# run, delete the failed runs. The newest verified run is never deleted - it is
# what a restore needs - whoever asks. And each tick the loop writes the list
# of runs into the status file, which the panel reads.

REQUEST_POLL_SECONDS = 5
#: A restore snapshot (restore.py): what was there before a restore, kept until
#: someone deletes it - the panel is where that happens now.
SNAPSHOT_NAME = re.compile(r"^pre-restore-\d{4}-\d{2}-\d{2}T\d{6}Z$")
REQUEST_KEEP_DAYS = 30
#: The requests that are the scheduler's; the rest (restarts, images) are the
#: control service's (deploy/control.py), and left for it.
REQUEST_KINDS = ("backup", "delete_backup", "delete_failed")


def _backup_module():
    if str(HERE) not in sys.path:
        sys.path.insert(0, str(HERE))
    import backup

    return backup


def _size(path: Path) -> int:
    return sum(p.stat().st_size for p in path.rglob("*") if p.is_file())


def backup_inventory() -> list[dict]:
    """Every run and restore snapshot under BACKUP_DIR, newest first, for the panel."""
    backup = _backup_module()
    root = Path(BACKUP_DIR)
    if not root.is_dir():
        return []
    newest = next(iter(backup.verified_runs(root)), None)
    out = []
    for path in sorted((p for p in root.iterdir() if p.is_dir()), key=lambda p: p.name, reverse=True):
        kind = "run" if backup.RUN_NAME.match(path.name) else "snapshot" if SNAPSHOT_NAME.match(path.name) else None
        if kind is None:
            continue
        verified = kind == "run" and backup.is_verified(path)
        out.append({
            "name": path.name,
            "kind": kind,
            "verified": verified,
            "history": (path / backup.TSDB_ARCHIVE).is_file(),
            "bytes": _size(path),
            "newest": newest is not None and path.name == newest.name,
        })
    return out


def delete_run(name: str) -> str:
    """Delete one run or restore snapshot. Raises ValueError to refuse."""
    backup = _backup_module()
    if not (backup.RUN_NAME.match(name) or SNAPSHOT_NAME.match(name)):
        raise ValueError(f"{name!r} is not a backup run")
    root = Path(BACKUP_DIR)
    path = root / name
    if not path.is_dir():
        raise ValueError(f"there is no backup {name}")
    newest = next(iter(backup.verified_runs(root)), None)
    if newest is not None and newest.name == name:
        raise ValueError(f"{name} is the newest verified backup - the one a restore needs - and is kept")
    size = _size(path)
    shutil.rmtree(path)
    return f"deleted {name} ({size} bytes)"


def delete_failed_runs() -> str:
    backup = _backup_module()
    root = Path(BACKUP_DIR)
    gone = [p for p in root.iterdir() if p.is_dir() and backup.RUN_NAME.match(p.name) and not backup.is_verified(p)] if root.is_dir() else []
    for path in gone:
        shutil.rmtree(path, ignore_errors=True)
    return f"deleted {len(gone)} failed run(s)"


_QUEUE = None


def _requests():
    """This process's side of ops_requests (deploy/ops_requests.py): one
    connection, kept, and the rows a previous run left half-done closed
    before the first claim."""
    global _QUEUE
    if _QUEUE is None:
        if str(HERE) not in sys.path:
            sys.path.insert(0, str(HERE))
        import ops_requests

        _QUEUE = ops_requests.Requests(REQUEST_KINDS, "scheduler", emit=emit, stop=stop)
    return _QUEUE


def serve_request(zone: Optional[tzinfo] = None) -> bool:
    """Claim and do one pending request. True if there was one.

    `zone` is the loop's, for the heartbeat a backup keeps while it runs. A
    backup asked for from the panel takes as long as a nightly one, and
    without the beat the healthcheck and the panel called the scheduler down
    200 seconds into it - and past five minutes the next beat recorded the
    backup as downtime, which UniDashWasDown then told the chat.
    """
    queue = _requests()
    row = queue.claim()
    if row is None:
        return False
    req_id, kind, target, who = row
    emit(event="request", id=req_id, kind=kind, target=target, by=who)
    try:
        if kind == "backup":
            code = run_job("backup", on_tick=lambda: beat(zone))
            ok, result = code in LOCAL_RUN_GOOD, f"backup exit code {code}"
        elif kind == "delete_backup":
            ok, result = True, delete_run(target or "")
        elif kind == "delete_failed":
            ok, result = True, delete_failed_runs()
        else:
            ok, result = False, f"unknown request {kind!r}"
    except ValueError as err:
        ok, result = False, str(err)
    except Exception as err:  # the loop must survive any one request
        ok, result = False, f"failed: {err}"
    # Retried, on a fresh connection if need be: the one the request came on
    # may not have outlived an hour-long backup, and an answer that is lost
    # leaves the row open until the next start closes it as interrupted.
    queue.finish(req_id, ok, result)
    try:
        queue.prune(REQUEST_KEEP_DAYS)
    except Exception as err:  # the next request prunes it
        emit(event="request-prune-failed", error=str(err))
    emit(event="request-done", id=req_id, kind=kind, ok=ok, result=result)
    publish_inventory()
    return True


def publish_inventory() -> None:
    """The run list, into the status file the panel reads."""
    try:
        runs = backup_inventory()
    except Exception as err:
        emit(event="inventory-failed", error=str(err))
        return
    status = load_status()
    status["backups"] = {"at": time.time(), "runs": runs}
    save_status(status)


def serve_requests_for(seconds: float, zone: Optional[tzinfo] = None) -> None:
    """Between ticks: answer requests as they come, for about `seconds`."""
    until = time.monotonic() + seconds
    while not stop.is_set() and time.monotonic() < until:
        try:
            if serve_request(zone):
                continue
        except Exception as err:
            emit(event="request-poll-failed", error=str(err))
        stop.wait(min(REQUEST_POLL_SECONDS, max(0.0, until - time.monotonic())))


def loop() -> int:
    backup_at = parse_hhmm("UNIDASH_BACKUP_TIME", "02:30")
    drill_at = parse_hhmm("UNIDASH_DRILL_TIME", "04:00")
    drill_day = drill_weekday()
    rehearsal_at = parse_hhmm("UNIDASH_REHEARSAL_TIME", "05:00")
    rehearsal_day = rehearsal_weekday()
    delay = catchup_delay()
    zone = local_zone()
    schedule = {
        "backup": lambda now: next_daily(now, *backup_at),
        "drill": lambda now: next_weekly(now, drill_day, *drill_at),
        "rehearsal": lambda now: next_monthly(now, rehearsal_day, *rehearsal_at),
    }

    def on_signal(signum, _frame):
        emit(event="stopping", signal=signal.Signals(signum).name)
        stop.set()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    status = load_status()
    gap = note_downtime(status, time.time(), zone)
    status["started"] = time.time()
    due, catchup = plan_start(status, datetime.now(zone), schedule, delay)
    for job, when in due.items():
        status["jobs"].setdefault(job, {})["next_run"] = when.timestamp()
    save_status(status)
    if gap:
        _say_downtime(gap)
    emit(event="started", status_file=str(STATUS_FILE), copy_to=COPY_TO or None,
         zone=str(zone), next_backup=due["backup"].isoformat(),
         next_drill=due["drill"].isoformat(), next_rehearsal=due["rehearsal"].isoformat(),
         catching_up=sorted(catchup))

    def tick() -> None:
        beat(zone)

    while not stop.is_set():
        now = datetime.now(zone)
        for job in JOBS:
            if stop.is_set() or now.timestamp() < due[job].timestamp():
                continue
            was_catchup = job in catchup
            catchup.discard(job)
            due[job] = schedule[job](now)
            if was_catchup and not overdue(load_status()["jobs"].get(job), job, time.time()):
                # Somebody ran it by hand while we waited: nothing to catch up.
                status = load_status()
                status["jobs"].setdefault(job, {})["next_run"] = due[job].timestamp()
                save_status(status)
                emit(event="catch-up-skipped", job=job, reason="it ran after the scheduler started")
                continue
            run_job(job, next_run=due[job].timestamp(), on_tick=tick)
        tick()
        publish_inventory()
        serve_requests_for(TICK_SECONDS, zone)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--run-now", choices=JOBS,
                        help="run one job now, record it, and exit with its status")
    parser.add_argument("--show", action="store_true", help="print the status file and exit")
    args = parser.parse_args()

    if args.show:
        print(json.dumps(load_status(), indent=2, sort_keys=True))
        return 0
    if args.run_now:
        return run_job(args.run_now, interactive=True)
    return loop()


if __name__ == "__main__":
    sys.exit(main())
