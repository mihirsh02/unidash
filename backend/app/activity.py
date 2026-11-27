"""Who signed in to a server, when, from where, and what they ran: the activity_events table.

The host agent (unidash-agent, agent/) reads the machine's own record of it -
the Windows Security and PowerShell logs, the journal or auth log and a
shell hook on Linux - and posts what it
found once a minute to POST /api/agent/servers/{id}/activity (api/activity.py,
which says who may write and read it). This module is the table: writing a
batch, reading it back for the server page's Activity panel, and moving what
is past the retention window out of the database into archives an admin can
download.

Why viewers do not read it
--------------------------
A command line is whatever someone typed, and people type passwords into
command lines (`mysql -p...`, `curl -u`). The rest of the dashboard is safe to
show a domain's viewers because redact.py knows every field it shows; nobody
can know what is in free text, so it is for admins and the server's
moderators only - whoever may change the row (api/activity.py).

Retention and the archive
-------------------------
Thirty days in the database, the owner's rule for anything that accumulates,
held there like device_events': UNIDASH_ACTIVITY_RETENTION_DAYS may shorten
it, never lengthen it or switch it off. Unlike device events, older rows are
not simply deleted - a sign-in record is what someone asks for months after
the fact - but written out first, one gzip JSON-lines file per server per UTC
day under DATA_DIR/activity-archive/<server_id>/<YYYY-MM-DD>.jsonl.gz, and
only the rows that reached a file (written and fsynced) are deleted. A day
archived twice - a second pass, a row that came in late - never overwrites:
the next part is <date>.<n>.jsonl.gz. The archive is not pruned here; how long
it is kept is the operator's call, and its size is shown in the admin panel.

Like device_events.py it imports nothing of the API's (no FastAPI, no auth).
"""

from __future__ import annotations

import gzip
import json
import logging
import os
import re
import threading
from datetime import datetime, timedelta, timezone
from itertools import groupby
from pathlib import Path
from typing import Any, Optional

from . import DATA_DIR, env_int
from .db import db
from .device_events import clean, retention_days

log = logging.getLogger("unidash.activity")

#: What the agent may report. The table's CHECK says the same.
KINDS = ("login", "logout", "failed_login", "command", "elevation", "session_disconnect", "session_reconnect")

RETENTION_DAYS = retention_days(env_int("UNIDASH_ACTIVITY_RETENTION_DAYS", 30))

#: Where the archives go. In the stack, /archive: the host's
#: /opt/unidash-archived-data (UNIDASH_ARCHIVE_HOST_DIR, docker-compose.yml),
#: a plain folder outside Docker's volumes. Elsewhere, beside the data.
ARCHIVE_DIR = Path(os.getenv("UNIDASH_ACTIVITY_ARCHIVE_DIR") or DATA_DIR / "activity-archive")

#: What a server id and an archive file name may look like, for the download
#: route: nothing that can climb out of ARCHIVE_DIR, and only what
#: write_archive writes.
SERVER_ID = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$")
ARCHIVE_FILE = re.compile(r"^(\d{4}-\d{2}-\d{2})(?:\.(\d{1,6}))?\.jsonl\.gz$")

#: Rows per archive pass, read into memory and written out before the delete.
ARCHIVE_BATCH = 5000

#: The free-text caps, the same ones the agent route's model enforces.
CAPS = {"user": 128, "source": 128, "method": 32, "session": 64, "detail": 4000, "key": 128}

#: Any number, so two API workers do not archive the same rows into two parts.
_ARCHIVE_LOCK = 0x41435456  # "ACTV"


def _text(value: Any, limit: int) -> Optional[str]:
    """A field the agent sent, cleaned like a device's text; empty is NULL."""
    if value is None:
        return None
    return clean(value, limit) or None


def insert(server_id: str, events: list[dict]) -> int:
    """Write one agent batch. Returns how many rows are new.

    Each event is a dict with the agent's names (at, kind, user, source,
    method, session, detail, key). A key already stored for this server is
    skipped, not an error: the agent resends a batch whose reply it never saw.
    One statement, so a batch is all or none.
    """
    if not events:
        return 0
    cols: list[list[Any]] = [[] for _ in range(8)]
    for e in events:
        row = (
            e["at"], e["kind"],
            _text(e.get("user"), CAPS["user"]), _text(e.get("source"), CAPS["source"]),
            _text(e.get("method"), CAPS["method"]), _text(e.get("session"), CAPS["session"]),
            _text(e.get("detail"), CAPS["detail"]), _text(e.get("key"), CAPS["key"]),
        )
        for col, value in zip(cols, row, strict=True):
            col.append(value)
    rows = db.query(
        "INSERT INTO activity_events (server_id, at, kind, user_name, source, method, session, detail, dedupe) "
        "SELECT %s::text, * FROM unnest(%s::timestamptz[], %s::text[], %s::text[], %s::text[], %s::text[], "
        "%s::text[], %s::text[], %s::text[]) "
        "ON CONFLICT DO NOTHING RETURNING 1",
        (server_id, *cols),
    )
    return len(rows)


def _row(rid, at, kind, user, source, method, session, detail) -> dict:
    return {
        "id": rid,
        "at": at.isoformat() if hasattr(at, "isoformat") else str(at),
        "kind": kind,
        "user": user,
        "source": source,
        "method": method,
        "session": session,
        "detail": detail,
    }


def recent(
    server_id: str,
    *,
    kinds: Optional[list[str]] = None,
    user: Optional[str] = None,
    before: Optional[datetime] = None,
    since: Optional[datetime] = None,
    limit: int = 200,
) -> list[dict]:
    """This server's activity, newest first; `before` pages back from the last row shown."""
    sql = (
        "SELECT id, at, kind, user_name, source, method, session, detail FROM activity_events "
        "WHERE server_id = %s"
    )
    params: list[Any] = [server_id]
    if kinds:
        sql += " AND kind = ANY(%s)"
        params.append(list(kinds))
    if user:
        sql += " AND user_name = %s"
        params.append(user)
    if before is not None:
        sql += " AND at < %s"
        params.append(before)
    if since is not None:
        sql += " AND at >= %s"
        params.append(since)
    sql += " ORDER BY at DESC, id DESC LIMIT %s"
    params.append(int(limit))
    return [_row(*r) for r in db.query(sql, tuple(params))]


def summary(server_id: str) -> dict:
    """The panel's header: counts by kind over 24 hours, and who is signed in now.

    Signed in now: a session whose latest login or logout in the retention
    window is a login. A session the agent never saw end (the machine was
    switched off) stays open until it falls out of the window, which is the
    honest answer - nothing said it ended.
    """
    counts = {k: 0 for k in KINDS}
    for kind, n in db.query(
        "SELECT kind, count(*) FROM activity_events "
        "WHERE server_id = %s AND at >= now() - interval '24 hours' GROUP BY kind",
        (server_id,),
    ):
        counts[kind] = int(n)
    rows = db.query(
        "SELECT * FROM ("
        " SELECT DISTINCT ON (session) id, at, kind, user_name, source, method, session, detail"
        " FROM activity_events"
        " WHERE server_id = %s AND session IS NOT NULL AND kind IN ('login', 'logout')"
        " AND at >= now() - make_interval(days => %s)"
        " ORDER BY session, at DESC, id DESC"
        ") latest WHERE kind = 'login' ORDER BY at DESC LIMIT 100",
        (server_id, RETENTION_DAYS),
    )
    return {"counts_24h": counts, "open_sessions": [_row(*r) for r in rows]}


def signed_in(server_ids: list[str]) -> list[dict]:
    """The open sessions (as `summary` reckons them) across `server_ids`, by server then newest first."""
    if not server_ids:
        return []
    rows = db.query(
        "SELECT * FROM ("
        " SELECT DISTINCT ON (server_id, session) server_id, id, at, kind, user_name, source, method, session, detail"
        " FROM activity_events"
        " WHERE server_id = ANY(%s) AND session IS NOT NULL AND kind IN ('login', 'logout')"
        " AND at >= now() - make_interval(days => %s)"
        " ORDER BY server_id, session, at DESC, id DESC"
        ") latest WHERE kind = 'login' ORDER BY server_id, at DESC LIMIT 500",
        (list(server_ids), RETENTION_DAYS),
    )
    return [{"server_id": r[0], **_row(*r[1:])} for r in rows]


# ---------------------------------------------------------------------------
# The archive
# ---------------------------------------------------------------------------


def _free_name(folder: Path, day: str) -> Path:
    """<day>.jsonl.gz, or the first <day>.<n>.jsonl.gz not taken."""
    path = folder / f"{day}.jsonl.gz"
    n = 1
    while path.exists():
        path = folder / f"{day}.{n}.jsonl.gz"
        n += 1
    return path


def _fsync_dir(folder: Path) -> None:
    # So the new file's name survives a power cut too. Not possible on
    # Windows, where a test may run this; the file's own fsync still holds.
    try:
        fd = os.open(folder, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def write_archive(root: Path, server_id: str, day: str, rows: list[dict]) -> Path:
    """One server's rows for one UTC day, as a new gzip JSON-lines file. Fsynced."""
    folder = root / server_id
    folder.mkdir(parents=True, exist_ok=True)
    path = _free_name(folder, day)
    # "xb": never over a file another pass wrote between the look and here.
    with open(path, "xb") as raw:
        with gzip.GzipFile(fileobj=raw, mode="wb") as gz:
            for r in rows:
                gz.write((json.dumps(r, ensure_ascii=False, default=str) + "\n").encode("utf-8"))
        raw.flush()
        os.fsync(raw.fileno())
    _fsync_dir(folder)
    return path


def archive_once(days: int = RETENTION_DAYS, root: Optional[Path] = None) -> int:
    """Move rows older than `days` (held to 1..30) into the archive. Returns how many moved.

    In passes of ARCHIVE_BATCH: read the rows, write and fsync their files
    with no database lock held (the API shares one connection), then delete
    exactly the ids written in a short statement of its own. A failure
    writing a file deletes nothing; a failure after the files are written
    leaves the rows for tomorrow, which archives them again into a new part -
    a duplicate in the archive, never a loss. Rows whose server id is no safe
    file name (SERVER_ID) are not selected, so they cannot stall the rest.
    Another worker already archiving (a session advisory lock): this one
    does nothing.
    """
    root = Path(root or ARCHIVE_DIR)
    if not db.query("SELECT pg_try_advisory_lock(%s)", (_ARCHIVE_LOCK,))[0][0]:
        return 0
    moved = 0
    try:
        while True:
            rows = db.query(
                "SELECT id, server_id, at, kind, user_name, source, method, session, detail, dedupe, received_at "
                "FROM activity_events WHERE at < now() - make_interval(days => %s) "
                "AND server_id ~ %s ORDER BY server_id, at, id LIMIT %s",
                (retention_days(int(days)), SERVER_ID.pattern, ARCHIVE_BATCH),
            )
            if not rows:
                return moved
            written: list[int] = []
            for (server_id, day), group in groupby(
                rows, key=lambda r: (r[1], r[2].astimezone(timezone.utc).date().isoformat())
            ):
                group = list(group)
                write_archive(root, server_id, day, [
                    {"id": r[0], "at": r[2], "kind": r[3], "user": r[4], "source": r[5], "method": r[6],
                     "session": r[7], "detail": r[8], "key": r[9], "received_at": r[10]}
                    for r in group
                ])
                written.extend(r[0] for r in group)
            db.execute("DELETE FROM activity_events WHERE id = ANY(%s)", (written,))
            moved += len(written)
            if len(rows) < ARCHIVE_BATCH:
                return moved
    finally:
        try:
            db.query("SELECT pg_advisory_unlock(%s)", (_ARCHIVE_LOCK,))
        except Exception:
            # The connection went, and the session lock with it.
            log.debug("activity archive: unlock failed", exc_info=True)


def archive_writable(root: Optional[Path] = None) -> bool:
    """Can the archive be written? A root-owned bind mount cannot, and archiving stops."""
    root = Path(root or ARCHIVE_DIR)
    try:
        root.mkdir(parents=True, exist_ok=True)
    except OSError:
        return False
    return os.access(root, os.W_OK | os.X_OK)


def archive_forever(stop: threading.Event) -> None:
    """archive_once at startup and then daily, on the audit prune's pattern (main.py)."""
    if not archive_writable():
        log.error("activity archive: %s is not writable by this process; nothing past %d days "
                  "will be archived (or removed from the database) until it is", ARCHIVE_DIR, RETENTION_DAYS)
    while not stop.is_set():
        try:
            if db.available():
                moved = archive_once()
                if moved:
                    log.info("activity: %d row(s) older than %d days archived to %s",
                             moved, RETENTION_DAYS, ARCHIVE_DIR)
                    db.audit("activity.archived", actor="retention", subject=None,
                             rows=moved, retention_days=RETENTION_DAYS)
        except Exception:
            log.warning("the activity archive failed; it will try again tomorrow", exc_info=True)
        stop.wait(86400)


#: A month as the download route takes it: YYYY-MM, nothing else.
MONTH = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")


def archives(root: Optional[Path] = None) -> list[dict]:
    """Every archive file: server, file name, its day, its size, its path. Newest day first."""
    out = []
    root = Path(root or ARCHIVE_DIR)
    if not root.is_dir():
        return out
    for folder in root.iterdir():
        if not folder.is_dir() or not SERVER_ID.match(folder.name):
            continue
        for f in folder.iterdir():
            m = ARCHIVE_FILE.match(f.name)
            if m and f.is_file() and not f.is_symlink():
                out.append({"server_id": folder.name, "file": f.name, "date": m.group(1),
                            "bytes": f.stat().st_size, "path": f})
    out.sort(key=lambda a: (a["date"], a["server_id"], a["file"]), reverse=True)
    return out


def months(root: Optional[Path] = None) -> list[dict]:
    """The archive by month: [{month, servers, files, bytes}], newest first."""
    by: dict[str, dict] = {}
    for a in archives(root):
        m = by.setdefault(a["date"][:7], {"month": a["date"][:7], "servers": set(), "files": 0, "bytes": 0})
        m["servers"].add(a["server_id"])
        m["files"] += 1
        m["bytes"] += a["bytes"]
    return [{**m, "servers": len(m["servers"])} for m in sorted(by.values(), key=lambda m: m["month"], reverse=True)]


def month_files(month: str, root: Optional[Path] = None) -> list[dict]:
    """Every archive file of one month (YYYY-MM); empty for anything else."""
    if not MONTH.match(month):
        return []
    return [a for a in archives(root) if a["date"].startswith(month + "-")]


def cutoff_ok(at: datetime, now: Optional[datetime] = None) -> bool:
    """Is `at` worth storing: within 31 days back and a day ahead?

    Older would be archived on the next pass anyway, and a clock a day fast is
    wrong enough that the row would sit on top of the panel for a day.
    """
    now = now or datetime.now(timezone.utc)
    return now - timedelta(days=31) <= at <= now + timedelta(days=1)
