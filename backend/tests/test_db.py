"""The database layer's own behaviour, mostly when things are wrong.

The rest of the suite uses `db` as a working database. This is about the
machinery around it, which only shows itself when the cluster is not there:

* **The circuit breaker.** Without it, a database that is down costs a full
  connect timeout on every call - and the dashboard makes several per page,
  so an outage turns a fast "degraded" banner into a page that hangs. With it,
  the cost is one timeout every RETRY_AFTER seconds and everything in between
  fails instantly.
* **The mirror, and its one spare generation.** The `.bak` is not
  belt-and-braces. A startup import once ran against a table that was empty
  because the cluster underneath had been replaced, wrote one domain into it,
  and rewrote the mirror from that table - overwriting the copy that held
  four. At that moment the mirror was the only record of three of them.
* **The audit row that must never fail a change.** An audit failure that took
  the change down with it would mean a database with a full log and no
  changes; the opposite - a change with a missing row - is logged loudly
  instead, because a silently missing audit row is worse than a noisy one.
"""

from __future__ import annotations

import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from tests import _env

from app import db as db_module
from app.db import Cached, Database, Mirror, db


def tmp_dir() -> Path:
    return Path(tempfile.mkdtemp(prefix="unidash-db-", dir=_env.TMP))


class ConfigurationTests(unittest.TestCase):
    def test_no_url_is_an_unconfigured_database_that_answers_rather_than_raises(self):
        """An install with no database runs on the JSON stores. Every entry
        point has to say "nothing here", not fail."""
        nowhere = Database(None)
        self.assertFalse(nowhere.configured)
        self.assertFalse(nowhere.available())
        self.assertEqual(nowhere.stats(), {})
        self.assertFalse(nowhere.ensure_schema())

    def test_an_unconfigured_database_logs_what_that_means_for_the_install(self):
        with self.assertLogs("unidash.db", level="INFO") as caught:
            Database(None).ensure_schema()
        self.assertIn("JSON", caught.output[0])

    def test_the_url_is_read_from_the_environment_before_the_credentials_file(self):
        # The suite depends on this: UNIDASH_DATABASE_URL is how it is pointed
        # at unidash_test instead of the installed database.
        with mock.patch.dict("os.environ", {"UNIDASH_DATABASE_URL": "postgresql://x/y"}):
            self.assertEqual(db_module.database_url(), "postgresql://x/y")

    def test_a_missing_credentials_file_is_no_url_rather_than_an_error(self):
        with mock.patch.object(db_module, "CREDENTIALS_FILE", tmp_dir() / "absent"):
            self.assertIsNone(db_module._url_from_credentials())

    def test_the_credentials_file_is_read_when_the_environment_is_silent(self):
        path = tmp_dir() / "creds"
        path.write_text("PGPASSWORD=secret\nDATABASE_URL=postgresql://u:p@h:5433/unidash\n",
                        encoding="ascii")
        with mock.patch.object(db_module, "CREDENTIALS_FILE", path):
            self.assertEqual(db_module._url_from_credentials(),
                             "postgresql://u:p@h:5433/unidash")

    def test_a_credentials_file_without_the_key_is_no_url(self):
        path = tmp_dir() / "creds"
        path.write_text("PGPASSWORD=secret\nDATABASE_URL=\n", encoding="ascii")
        with mock.patch.object(db_module, "CREDENTIALS_FILE", path):
            self.assertIsNone(db_module._url_from_credentials())


class CircuitBreakerTests(unittest.TestCase):
    """A port nothing listens on, so a connection fails immediately."""

    def setUp(self):
        self.down = Database(_env.DEAD_DATABASE_URL)

    def test_the_first_failure_is_remembered_and_reported(self):
        import psycopg

        with self.assertRaises(psycopg.OperationalError):
            self.down.connection()
        self.assertTrue(self.down.last_error, "nothing to show the operator")

    def test_the_second_call_fails_without_trying_to_connect_again(self):
        """A database that is down costs one timeout every RETRY_AFTER
        seconds, not one per call - and a page makes several."""
        import psycopg

        with self.assertRaises(psycopg.OperationalError):
            self.down.connection()
        with mock.patch.object(self.down, "_connect") as connect:
            with self.assertRaises(psycopg.OperationalError):
                self.down.connection()
        connect.assert_not_called()

    def test_the_breaker_opens_for_a_bounded_time_not_forever(self):
        import psycopg

        with self.assertRaises(psycopg.OperationalError):
            self.down.connection()
        self.assertGreater(self.down._down_until, 0.0)

        # Once the window passes, the next call tries again rather than
        # leaving the API degraded until it is restarted.
        self.down._down_until = 0.0
        with mock.patch.object(self.down, "_connect", side_effect=Exception("still down")):
            with self.assertRaises(psycopg.OperationalError):
                self.down.connection()

    def test_a_successful_connection_closes_the_breaker_and_clears_the_error(self):
        working = Database(db.url)
        working._down_until = float("inf")
        working.last_error = "a stale failure"
        # The breaker only short-circuits while there is no connection; a
        # reconnection has to clear both, or the API stays degraded forever.
        working._down_until = 0.0
        working.connection()
        self.assertIsNone(working.last_error)
        self.assertEqual(working._down_until, 0.0)
        working._conn.close()

    def test_a_transaction_that_cannot_connect_releases_the_lock(self):
        """Production hang: the transaction took the lock, then failed to get
        a connection, and never released it. Every later call on any other
        thread waited forever - the whole API, until a restart, even after
        Postgres came back."""
        import psycopg

        with self.assertRaises(psycopg.OperationalError):
            with self.down.transaction():
                pass
        done = threading.Event()
        threading.Thread(target=lambda: (self.down.available(), done.set()), daemon=True).start()
        self.assertTrue(done.wait(5), "another thread is still blocked on the database lock")

    def test_a_commit_that_fails_releases_the_lock_and_drops_the_connection(self):
        """A connection that dies mid-transaction: commit raises, and so may
        resetting autocommit on it. Neither may keep the lock."""
        broken = Database(db.url)
        conn = mock.MagicMock()
        conn.closed = False
        conn.commit.side_effect = Exception("server closed the connection")
        type(conn).autocommit = mock.PropertyMock(side_effect=[None, Exception("connection is closed")])
        broken._conn = conn
        with self.assertRaises(Exception):
            with broken.transaction():
                pass
        done = threading.Event()
        threading.Thread(target=lambda: (broken._lock.acquire(), broken._lock.release(), done.set()),
                         daemon=True).start()
        self.assertTrue(done.wait(5), "the lock was kept after a failed commit")
        self.assertIsNone(broken._conn, "a connection that failed to commit must be replaced")

    def test_available_is_false_rather_than_raising_when_it_cannot_connect(self):
        self.assertFalse(self.down.available())

    def test_ensure_schema_is_false_and_says_why_rather_than_raising(self):
        with self.assertLogs("unidash.db", level="ERROR") as caught:
            self.assertFalse(self.down.ensure_schema())
        self.assertIn("read-only from the mirror", caught.output[0])
        self.assertTrue(self.down.last_error)

    def test_a_closed_connection_is_replaced_on_the_next_call(self):
        working = Database(db.url)
        first = working.connection()
        first.close()
        second = working.connection()
        self.assertIsNot(second, first)
        self.assertFalse(second.closed)
        second.close()


class MigrationTests(unittest.TestCase):
    """An install from before v4/v5, upgraded by a start of this version.

    The migrations used to run on every start so their effect was always
    visible; they are gated by schema_version now, and this is what shows
    they still do what they say."""

    def _columns(self, cur) -> set[str]:
        cur.execute("SELECT column_name FROM information_schema.columns WHERE table_name = 'users'")
        return {r[0] for r in cur.fetchall()}

    def test_an_old_schema_is_brought_up_to_date(self):
        old = Database(db.url)
        with old.connection().cursor() as cur:
            cur.execute("ALTER TABLE users DROP COLUMN IF EXISTS all_domains")
            cur.execute("ALTER TABLE users DROP COLUMN IF EXISTS password_changed_at")
            cur.execute("DELETE FROM schema_version")
            cur.execute("INSERT INTO schema_version (version) VALUES (3)")
            self.assertNotIn("all_domains", self._columns(cur))

        self.assertTrue(Database(db.url).ensure_schema())

        with old.connection().cursor() as cur:
            self.assertTrue({"all_domains", "password_changed_at"} <= self._columns(cur))
            cur.execute("SELECT max(version) FROM schema_version")
            self.assertEqual(cur.fetchone()[0], db_module.SCHEMA_VERSION)
        old._conn.close()

    def test_v16_closes_duplicate_open_requests_and_builds_its_index(self):
        """A v15 install may hold two open rows for the same thing (the race
        v16 closes); the index could not be built over them, so they go first."""
        old = Database(db.url)
        with old.connection().cursor() as cur:
            cur.execute("DROP INDEX IF EXISTS ops_requests_one_open")
            cur.execute("TRUNCATE ops_requests RESTART IDENTITY")
            cur.execute("INSERT INTO ops_requests (kind, requested_by) VALUES ('backup', 'a'), ('backup', 'b'), "
                        "('restart', 'a'), ('restart', 'b')")
            cur.execute("UPDATE ops_requests SET target = 'api' WHERE kind = 'restart'")
            cur.execute("DELETE FROM schema_version")
            cur.execute("INSERT INTO schema_version (version) VALUES (15)")

        self.assertTrue(Database(db.url).ensure_schema())

        with old.connection().cursor() as cur:
            cur.execute("SELECT id, finished_at IS NULL FROM ops_requests ORDER BY id")
            self.assertEqual(cur.fetchall(), [(1, True), (2, False), (3, True), (4, False)], "the oldest of each stays")
            cur.execute("SELECT to_regclass('ops_requests_one_open') IS NOT NULL")
            self.assertTrue(cur.fetchone()[0])
            cur.execute("SELECT max(version) FROM schema_version")
            self.assertEqual(cur.fetchone()[0], db_module.SCHEMA_VERSION)
            cur.execute("TRUNCATE ops_requests RESTART IDENTITY")
        old._conn.close()

    def test_v20_adds_activity_events_with_its_dedupe_index(self):
        old = Database(db.url)
        with old.connection().cursor() as cur:
            cur.execute("DROP TABLE IF EXISTS activity_events")
            cur.execute("DELETE FROM schema_version")
            cur.execute("INSERT INTO schema_version (version) VALUES (19)")

        self.assertTrue(Database(db.url).ensure_schema())

        with old.connection().cursor() as cur:
            cur.execute("SELECT to_regclass('activity_events_dedupe_idx') IS NOT NULL")
            self.assertTrue(cur.fetchone()[0])
            cur.execute("SELECT max(version) FROM schema_version")
            self.assertEqual(cur.fetchone()[0], db_module.SCHEMA_VERSION)
        old._conn.close()

    def test_v22_adds_the_open_sessions_index(self):
        old = Database(db.url)
        with old.connection().cursor() as cur:
            cur.execute("DROP INDEX IF EXISTS activity_events_sessions_idx")
            cur.execute("DELETE FROM schema_version")
            cur.execute("INSERT INTO schema_version (version) VALUES (21)")

        self.assertTrue(Database(db.url).ensure_schema())

        with old.connection().cursor() as cur:
            cur.execute("SELECT to_regclass('activity_events_sessions_idx') IS NOT NULL")
            self.assertTrue(cur.fetchone()[0])
            cur.execute("SELECT max(version) FROM schema_version")
            self.assertEqual(cur.fetchone()[0], db_module.SCHEMA_VERSION)
        old._conn.close()

    def test_a_current_schema_is_not_migrated_again(self):
        current = Database(db.url)
        self.assertTrue(current.ensure_schema())
        with mock.patch.object(db_module, "MIGRATIONS", "SELECT 1/0"):
            self.assertTrue(Database(db.url).ensure_schema(), "migrations ran although nothing was behind")
        current._conn.close()

    def test_a_database_down_at_start_gets_its_schema_when_it_comes_back(self):
        """ensure_schema ran once, at import. If Postgres was down then, it
        never ran for the life of the process."""
        late = Database(_env.DEAD_DATABASE_URL)
        with self.assertLogs("unidash.db", level="ERROR"):
            self.assertFalse(late.ensure_schema())
        late.url = db.url
        late._down_until = 0.0
        self.assertTrue(late.available())
        self.assertTrue(late._schema_done)
        late._conn.close()

    def test_there_is_no_default_credentials_file(self):
        """It used to fall back to a fixed file - on a developer's
        machine, that meant the production database."""
        with mock.patch.object(db_module, "CREDENTIALS_FILE", None):
            self.assertIsNone(db_module._url_from_credentials())


class StatsTests(unittest.TestCase):
    """What the admin panel shows about the database itself."""

    def test_the_reading_has_the_fields_the_panel_draws(self):
        stats = db.stats()
        for key in ("version", "size_bytes", "uptime_seconds", "rows"):
            self.assertIn(key, stats)
        self.assertTrue(stats["version"])
        self.assertGreater(stats["size_bytes"], 0)

    def test_every_table_is_counted(self):
        counts = db.stats()["rows"]
        for name in ("users", "domains", "user_domains", "settings", "audit_log"):
            self.assertIn(name, counts)
            self.assertGreaterEqual(counts[name], 0)

    def test_the_counts_follow_the_data(self):
        before = db.stats()["rows"]["audit_log"]
        db.audit("test.counted", actor="tests", subject=None)
        self.assertEqual(db.stats()["rows"]["audit_log"], before + 1)

    def test_a_table_this_build_does_not_have_yet_does_not_take_the_rest_down(self):
        real = db.query

        def missing(sql, params=()):
            text = sql if isinstance(sql, str) else sql.as_string(None)
            if 'count(*) FROM "settings"' in text:
                raise Exception('relation "settings" does not exist')
            return real(sql, params)

        with mock.patch.object(type(db), "query", side_effect=missing):
            counts = db.stats()["rows"]
        self.assertNotIn("settings", counts)
        self.assertIn("users", counts, "one missing table emptied the whole reading")

    def test_a_query_that_returns_nothing_is_an_empty_reading(self):
        with mock.patch.object(type(db), "query", return_value=[]):
            self.assertEqual(db.stats(), {})

    def test_it_is_empty_rather_than_raising_when_the_database_is_down(self):
        # The caller reports reachability separately; a panel that shows
        # "unreachable" plus a stack trace says the same thing twice.
        with mock.patch.object(type(db), "query", side_effect=Exception("connection reset")):
            self.assertEqual(db.stats(), {})


class AuditTests(unittest.TestCase):
    def tearDown(self):
        _env.reset_database()

    def test_a_row_is_written_with_its_detail(self):
        db.audit("test.done", actor="root", subject="thing", why="because")
        rows = db.query(
            "SELECT actor, subject, detail FROM audit_log WHERE action = 'test.done'"
        )
        self.assertEqual(rows[0][0], "root")
        self.assertEqual(rows[0][1], "thing")
        self.assertEqual(rows[0][2]["why"], "because")

    def test_no_detail_is_an_empty_object_not_null(self):
        db.audit("test.bare", actor=None)
        rows = db.query("SELECT detail FROM audit_log WHERE action = 'test.bare'")
        self.assertEqual(rows[0][0], {})

    def test_a_failure_to_write_it_is_loud_but_does_not_raise(self):
        """An audit failure must not fail the change it is recording - but a
        silently missing audit row is worse than a noisy one."""
        with mock.patch.object(type(db), "execute", side_effect=Exception("disk full")):
            with self.assertLogs("unidash.db", level="ERROR") as caught:
                db.audit("test.doomed", actor="root", subject="thing")
        self.assertIn("test.doomed", caught.output[0])


class MirrorTests(unittest.TestCase):
    def setUp(self):
        self.path = tmp_dir() / "nested" / "thing.mirror.json"
        self.mirror = Mirror(self.path)
        self.bak = self.path.with_suffix(self.path.suffix + ".bak")

    def test_the_directory_is_created_for_it(self):
        self.assertTrue(self.path.parent.is_dir())

    def test_a_payload_round_trips(self):
        self.mirror.write({"domains": [{"id": "prod"}]})
        self.assertEqual(self.mirror.read(None), {"domains": [{"id": "prod"}]})

    def test_the_first_write_leaves_no_spare_generation(self):
        self.mirror.write({"n": 1})
        self.assertFalse(self.bak.exists(), "there was nothing to keep")

    def test_the_previous_generation_is_kept_beside_the_new_one(self):
        self.mirror.write({"n": 1})
        self.mirror.write({"n": 2})
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")), {"n": 2})
        self.assertEqual(json.loads(self.bak.read_text(encoding="utf-8")), {"n": 1})

    def test_only_one_generation_is_kept(self):
        # A safety net for the write that just happened, not an archive.
        for n in range(1, 5):
            self.mirror.write({"n": n})
        self.assertEqual(json.loads(self.bak.read_text(encoding="utf-8")), {"n": 3})

    def test_a_write_that_changes_nothing_does_not_burn_the_spare(self):
        """Otherwise a restart, which rewrites the mirror from an unchanged
        table, would quietly replace the copy the .bak exists to protect."""
        self.mirror.write({"n": 1})
        self.mirror.write({"n": 2})
        self.mirror.write({"n": 2})
        self.assertEqual(json.loads(self.bak.read_text(encoding="utf-8")), {"n": 1})

    def test_reading_something_that_is_not_there_gives_the_fallback(self):
        self.assertEqual(self.mirror.read({"empty": True}), {"empty": True})

    def test_reading_something_unreadable_gives_the_fallback(self):
        self.path.write_text("{ not json", encoding="utf-8")
        self.assertEqual(self.mirror.read([]), [])

    def test_an_unserialisable_value_is_written_as_its_repr_rather_than_refused(self):
        # default=str, so nothing a store can hold stops the mirror being
        # written. It is written after a successful commit, and failing here
        # would turn a change that already happened into an error.
        self.mirror.write({"odd": object()})
        self.assertIn("object", self.mirror.read({})["odd"])

    def test_a_write_that_cannot_reach_the_disk_is_logged_not_raised(self):
        self.mirror.write({"n": 1})
        with mock.patch("app.store.atomic_write", side_effect=OSError("disk full")):
            with self.assertLogs("unidash.db", level="ERROR") as caught:
                self.mirror.write({"n": 2})
        self.assertIn(self.path.name, caught.output[0])
        self.assertEqual(self.mirror.read(None), {"n": 1}, "the good copy was destroyed")

    def test_an_unreadable_previous_generation_does_not_stop_the_write(self):
        # The .bak is a nicety; the mirror itself is not.
        self.mirror.write({"n": 1})
        with mock.patch.object(Path, "read_bytes", side_effect=OSError("locked")):
            self.mirror.write({"n": 2})
        self.assertEqual(self.mirror.read(None), {"n": 2})

    def test_dates_are_written_rather_than_refused(self):
        from datetime import datetime, timezone

        self.mirror.write({"at": datetime(2026, 1, 2, tzinfo=timezone.utc)})
        self.assertIn("2026-01-02", self.mirror.read({})["at"])


class CachedTests(unittest.TestCase):
    """The read-through cache the stores sit on."""

    def test_the_loader_runs_once_within_the_ttl(self):
        calls = []
        cache = Cached(ttl=60)
        for _ in range(3):
            cache.get(lambda: calls.append(1) or "value")
        self.assertEqual(len(calls), 1)

    def test_clearing_it_makes_the_next_read_load_again(self):
        calls = []
        cache = Cached(ttl=60)
        cache.get(lambda: calls.append(1) or "value")
        cache.clear()
        cache.get(lambda: calls.append(1) or "value")
        self.assertEqual(len(calls), 2)

    def test_a_load_that_began_before_a_write_is_not_cached(self):
        """The load read the old rows, a write cleared the cache, and the
        load then stored its old rows over the clear."""
        cache = Cached(ttl=60)

        def stale_load():
            cache.clear()  # a write lands while this load is running
            return "old rows"

        self.assertEqual(cache.get(stale_load), "old rows")
        self.assertEqual(cache.get(lambda: "new rows"), "new rows")

    def test_a_zero_ttl_never_serves_a_stale_value(self):
        # What the test environment uses, so a write in one store is visible
        # to the next read in another without an explicit invalidation.
        calls = []
        cache = Cached(ttl=0)
        for _ in range(3):
            cache.get(lambda: calls.append(1) or "value")
        self.assertEqual(len(calls), 3)

    def test_a_loader_that_returns_nothing_is_not_cached_as_a_hit(self):
        # None is the "empty" sentinel, so an empty result is re-loaded
        # rather than being mistaken for a cold cache forever.
        calls = []
        cache = Cached(ttl=60)
        for _ in range(2):
            cache.get(lambda: calls.append(1) or None)
        self.assertEqual(len(calls), 2)


if __name__ == "__main__":
    unittest.main()
