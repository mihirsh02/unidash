"""The admin panel's requests, from the side that answers them.

The API writes a row in ops_requests for each thing the admin panel asks
(backend/app/api/admin_panel.py); two workers answer them, each its own kinds:
the backup scheduler (deploy/scheduler.py - back up, delete a run, delete the
failed runs) and the control service (deploy/control.py - restart a service,
delete old images, clear the build cache). Both did the same four things with
the table, each in its own copy, and the copies had begun to differ - one
answered on a fresh connection and retried, the other on the connection the
request came on, once. This is the one copy:

* **One connection per worker**, kept open and made again only when it
  breaks, rather than a new connection every poll: a poll every five seconds
  was 17,000 connections a day per worker, each one a backend fork and an
  authentication in the Postgres log.
* **claim()** takes the oldest unclaimed row of the worker's kinds and stamps
  it started, in one statement - SKIP LOCKED, so two workers can never take
  the same row.
* **finish()** writes the outcome on a fresh connection, and keeps trying for
  a while when the database is not there: a restart of postgres from the
  panel drops the connection the request came on, and a backup can outlast
  a connection. An
  answer that never lands leaves the row started and unfinished, which the
  next point cleans up.
* **reclaim_interrupted()** closes every row of the worker's kinds that was
  started and never finished, as "interrupted: <service> restarted". Such a
  row is a worker that died, was redeployed or lost its answer half-way; it
  is not coming back to it, and while the row stayed open the panel said
  "already on its way" to every new request for the same thing. It runs once
  per process, before the first claim - by construction, at a moment when
  this worker has nothing in hand.

Standard library plus psycopg, imported when first used, like the rest of
deploy/.
"""

from __future__ import annotations

import sys
import threading
import time
from pathlib import Path
from typing import Callable, Optional

HERE = Path(__file__).resolve().parent

#: How long finish() keeps trying to write an answer: as long as a restarted
#: service is given to come back (control.HEALTHY_WITHIN_SECONDS).
FINISH_WITHIN_SECONDS = 120
FINISH_RETRY_SECONDS = 3

#: Kept on the one connection so a database that vanished without closing it
#: (a host gone, a network cut) is noticed in about a minute rather than when
#: the kernel gives up on the socket - the API's own settings (app/db.py
#: KEEPALIVES), for the same reason.
KEEPALIVES = {
    "keepalives": "1",
    "keepalives_idle": "30",
    "keepalives_interval": "10",
    "keepalives_count": "3",
    "tcp_user_timeout": "30000",
}

_CLAIM = (
    "UPDATE ops_requests SET started_at = now() WHERE id = ("
    "SELECT id FROM ops_requests WHERE started_at IS NULL AND kind = ANY(%s) "
    "ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED"
    ") RETURNING id, kind, target, requested_by"
)
_FINISH = "UPDATE ops_requests SET finished_at = now(), ok = %s, result = %s WHERE id = %s"
_RECLAIM = (
    "UPDATE ops_requests SET finished_at = now(), ok = false, result = %s "
    "WHERE kind = ANY(%s) AND started_at IS NOT NULL AND finished_at IS NULL "
    "RETURNING id, kind, target"
)
_PRUNE = "DELETE FROM ops_requests WHERE requested_at < now() - make_interval(days => %s)"


def database_url() -> Optional[str]:
    """backup.py's: UNIDASH_DATABASE_URL, else the file UNIDASH_DB_CREDENTIALS names."""
    if str(HERE) not in sys.path:
        sys.path.insert(0, str(HERE))
    import backup

    return backup.database_url()


class Requests:
    """One worker's view of ops_requests: its kinds, its connection.

    `emit` is the worker's JSON-line logger; `stop` its stop event, which
    cuts finish()'s retries short on shutdown. `url` says where the database
    is, read on every connect, so a test - or a settings change picked up by
    a restart - is seen.
    """

    def __init__(self, kinds: tuple[str, ...], service: str, *,
                 emit: Callable[..., None] = lambda **_fields: None,
                 stop: Optional[threading.Event] = None,
                 url: Callable[[], Optional[str]] = database_url) -> None:
        self.kinds = tuple(kinds)
        self.service = service
        self.emit = emit
        self.stop = stop or threading.Event()
        self.url = url
        self._conn = None
        self._reclaimed = False

    # -- the connection ------------------------------------------------------

    def connect(self):
        """The worker's connection, made again if it has broken. None without a URL."""
        conn = self._conn
        if conn is not None and not conn.closed and not conn.broken:
            return conn
        self.drop()
        url = self.url()
        if not url:
            return None
        import psycopg

        self._conn = psycopg.connect(url, connect_timeout=5, autocommit=True, **KEEPALIVES)
        return self._conn

    def drop(self) -> None:
        """Forget the connection, closing it if it is still open."""
        conn, self._conn = self._conn, None
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: S110 - it is being thrown away either way
                pass

    def execute(self, sql: str, params: tuple = ()):
        """One statement on the worker's connection; the cursor, to fetch from.

        A connection that fails is dropped, so the next call makes a new one,
        and the error is raised: the caller decides whether to try again.
        """
        conn = self.connect()
        if conn is None:
            raise RuntimeError("no UNIDASH_DATABASE_URL - the admin panel's requests are in Postgres")
        try:
            return conn.execute(sql, params)
        except Exception:
            if conn.closed or conn.broken:
                self.drop()
            raise

    # -- the requests --------------------------------------------------------

    def reclaim_interrupted(self) -> int:
        """Close the rows this worker started and never finished. Returns how many."""
        rows = self.execute(_RECLAIM, (f"interrupted: {self.service} restarted", list(self.kinds))).fetchall()
        self._reclaimed = True
        for req_id, kind, target in rows:
            self.emit(event="request-interrupted", id=req_id, kind=kind, target=target)
        return len(rows)

    def claim(self) -> Optional[tuple]:
        """(id, kind, target, requested_by) of the oldest waiting request, now
        started; None when there is none, or no database is configured."""
        if self.connect() is None:
            return None
        if not self._reclaimed:
            self.reclaim_interrupted()
        return self.execute(_CLAIM, (list(self.kinds),)).fetchone()

    def finish(self, req_id: int, ok: bool, result: str,
               within: float = FINISH_WITHIN_SECONDS) -> bool:
        """Write a request's outcome, trying again for `within` seconds. True once written.

        Always on a fresh connection: the one the request was claimed on has
        sat idle through the whole request - an hour of backup, or the
        restart of postgres itself - and one that died without saying so
        would only be found out by a write that hangs until the keepalives
        give up. An answer is rare; one connection more for it is nothing.
        """
        self.drop()
        deadline = time.monotonic() + within
        while True:
            try:
                self.execute(_FINISH, (ok, result[:500], req_id))
                return True
            except Exception as err:
                # A fresh connection next time: this one may be the one a
                # restart of postgres just cut.
                self.drop()
                if time.monotonic() > deadline or self.stop.is_set():
                    self.emit(event="answer-lost", id=req_id, error=str(err))
                    return False
                self.stop.wait(FINISH_RETRY_SECONDS)

    def prune(self, days: int) -> None:
        """Delete requests older than `days`, every kind: the table is kept a month."""
        self.execute(_PRUNE, (days,))
