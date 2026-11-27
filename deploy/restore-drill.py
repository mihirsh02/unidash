"""Prove the latest backup restores - into a scratch database, on a schedule.

`backup.py --verify-only` proves a dump *parses*. This proves it *restores*:
the newest run is loaded into a throwaway database, the tables and the schema
version are checked, the row counts are compared with the live database, and
the scratch database is dropped again. One line is appended to a log either
way, so a drill that stops running is as visible as one that fails.

    python deploy/restore-drill.py                      # newest run, report, exit 0/1
    python deploy/restore-drill.py --backup <run dir>   # a particular run
    python deploy/restore-drill.py --keep-scratch       # leave the database to look at

Creating a database is the one thing the application's own role cannot do -
in the compose stack the API connects as a role that owns the `unidash`
database and nothing more - so the drill connects as the cluster superuser,
from the environment:

    UNIDASH_SUPERUSER_URL  postgresql://postgres:...@postgres:5432/postgres
    UNIDASH_DB_SUPERUSER   or: a file with a DATABASE_URL= line, if set

Without either the drill says so and exits 2, which is "not run" rather than
"failed": a missing credential is an operator's to fix, and it must not read
in the log as a backup that would not restore.

Scheduling is the caller's job: deploy/scheduler.py runs this weekly in the
compose stack, and `docker compose run --rm drill` runs it by hand. Nothing
here registers anything.

Standard library plus psycopg, which the API already depends on. Runs on the
same interpreter as the service.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

# backup.py is a sibling script, not a package. Its helpers - where the tools
# are, where the credentials are, how a URL is redacted - are exactly the ones
# this needs, and copying them is how the two would drift.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import backup

#: Every table the application creates (backend/app/db.py, SCHEMA), with the
#: schema version that added it. A restore missing one its own schema version
#: should have is a restore of something else; one from before a table
#: existed is not missing it. Written out rather than read from db.py - the
#: drill runs where the API's package may not import (a checkout without its
#: dependencies, the settings of another install) - and kept equal to it by
#: test_restore_drill.
TABLE_SINCE = {
    "schema_version": 1, "domains": 1, "users": 1, "user_domains": 1, "settings": 1, "audit_log": 1,
    "alert_acks": 7, "maintenance_windows": 7,
    "servers": 9, "agent_keys": 9, "enrolment_codes": 9, "app_state": 9,
    "alert_events": 10, "alert_events_seen": 10,
    "device_events": 11,
    "availability_daily": 13, "availability_days": 13,
    "ops_requests": 14,
    "cliq_channels": 17,
    "activity_events": 20,
}
TABLES = tuple(TABLE_SINCE)

#: The row counts worth comparing with the live database. Not audit_log: it
#: grows between the backup and the drill by design, and is pruned by
#: retention. Not settings, for the same reason in miniature.
COMPARED = ("users", "domains", "user_domains")

NOT_RUN = 2


def superuser_url() -> Optional[str]:
    """The superuser URL from the environment, else from the file UNIDASH_DB_SUPERUSER names."""
    return backup.url_from_env("UNIDASH_SUPERUSER_URL", "UNIDASH_DB_SUPERUSER")


def newest_backup(root: Path) -> Optional[Path]:
    """The most recent run backup.py finished."""
    runs = backup.verified_runs(root)
    return runs[0] if runs else None


def with_database(url: str, database: str) -> str:
    """The same server, a different database name."""
    head, _, _ = url.rpartition("/")
    return f"{head}/{database}"


def counts(url: str, tables: tuple[str, ...]) -> dict[str, int]:
    """Each table's row count - the tables that exist. One that does not is
    left out, not an error, so the caller can say which are missing: a count
    of a missing table used to raise UndefinedTable before the check that
    names it could run."""
    import psycopg
    from psycopg import sql

    out = {}
    with psycopg.connect(url, connect_timeout=5) as conn:
        with conn.cursor() as cur:
            for table in tables:
                cur.execute("SELECT to_regclass(%s)", (f"public.{table}",))
                row = cur.fetchone()
                if not row or row[0] is None:
                    continue
                # A placeholder cannot carry a table name; sql.Identifier
                # quotes it as one, whatever it holds.
                cur.execute(sql.SQL("SELECT count(*) FROM {}").format(sql.Identifier(table)))
                out[table] = cur.fetchone()[0]
    return out


def schema_version(url: str) -> Optional[int]:
    import psycopg

    with psycopg.connect(url, connect_timeout=5) as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT max(version) FROM schema_version")
            row = cur.fetchone()
    return row[0] if row else None


# The three steps every scratch restore takes, shared with the monthly
# rehearsal (restore-rehearsal.py), which imports this file: one way of making,
# filling and dropping a throwaway database, so the two cannot drift.

def create_scratch(su: str, prefix: str = "unidash_restore_") -> str:
    """A new, empty database on the superuser's cluster. Returns its name."""
    import psycopg
    from psycopg import sql

    name = prefix + datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    # CREATE DATABASE cannot run inside a transaction, hence autocommit.
    with psycopg.connect(su, autocommit=True, connect_timeout=5) as conn:
        conn.execute(sql.SQL("CREATE DATABASE {} ENCODING 'UTF8'").format(sql.Identifier(name)))
    return name


def restore_into(pg_restore: str, url: str, dump: Path) -> subprocess.CompletedProcess:
    """pg_restore `dump` into the (scratch) database at `url`."""
    # Justified noqa below: a resolved executable, fixed flags, our own paths and
    # a URL from our own credentials file. No shell. The superuser's password
    # goes in the environment, not on the command line (backup.libpq_target).
    target_url, env = backup.libpq_target(url)
    return subprocess.run(  # noqa: S603
        [pg_restore, "--no-owner", "--no-privileges", "--exit-on-error",
         "--dbname", target_url, str(dump)],
        capture_output=True, text=True, env=env,
    )


def drop_scratch(su: str, name: str) -> None:
    """Gone, even with a connection still open to it (FORCE)."""
    import psycopg
    from psycopg import sql

    with psycopg.connect(su, autocommit=True, connect_timeout=5) as conn:
        conn.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(name)))


def drill(run: Path, keep: bool, quiet: bool) -> dict:
    """Restore `run` into a fresh database and describe what came back."""
    import psycopg

    result: dict = {
        "at": datetime.now(timezone.utc).isoformat(),
        "backup": run.name,
        "ok": False,
        "checks": [],
    }
    manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
    if not manifest.get("database"):
        result["reason"] = "this run has no database dump (JSON only)"
        return result
    dump = run / "database.dump"

    su = superuser_url()
    if not su:
        result["reason"] = "no superuser credentials: set UNIDASH_SUPERUSER_URL (or UNIDASH_DB_SUPERUSER to a file)"
        result["not_run"] = True
        return result
    pg_restore = backup.find_tool("pg_restore")
    if not pg_restore:
        result["reason"] = "pg_restore not found - install the PostgreSQL client tools"
        result["not_run"] = True
        return result

    scratch = create_scratch(su)
    backup.log(f"drill {run.name} -> {scratch}", quiet)
    scratch_url = with_database(su, scratch)

    try:
        completed = restore_into(pg_restore, scratch_url, dump)
        if completed.returncode != 0:
            result["reason"] = f"pg_restore failed: {completed.stderr.strip()[:400]}"
            return result
        result["checks"].append("pg_restore completed")

        got = counts(scratch_url, TABLES)
        if "schema_version" not in got:
            result["reason"] = "tables missing after restore: schema_version"
            return result
        version = schema_version(scratch_url)
        result["schema_version"] = version
        if not version:
            result["reason"] = "no schema_version row came back"
            return result
        # Every table the restored schema version has, whatever this build's.
        wanted = [t for t, since in TABLE_SINCE.items() if since <= version]
        missing = [t for t in wanted if t not in got]
        if missing:
            result["reason"] = f"tables missing after restore: {', '.join(missing)}"
            return result
        result["restored"] = got
        result["checks"].append(f"all {len(wanted)} tables present")
        result["checks"].append(f"schema v{version}")

        if got["users"] == 0:
            result["reason"] = "the restored users table is empty - a backup of a fresh install, or a bad dump"
            return result

        # Orphaned grants would mean the foreign keys did not come back.
        with psycopg.connect(scratch_url, connect_timeout=5) as conn:
            orphans = conn.execute(
                "SELECT count(*) FROM user_domains ud "
                "LEFT JOIN users u ON u.username = ud.username "
                "LEFT JOIN domains d ON d.id = ud.domain_id "
                "WHERE u.username IS NULL OR d.id IS NULL"
            ).fetchone()[0]
        if orphans:
            result["reason"] = f"{orphans} grant(s) point at a user or domain that did not come back"
            return result
        result["checks"].append("no orphaned grants")

        # Against the live database, when reachable. Differences are reported,
        # not failed: the backup is a point in time and the live tables move.
        live_url = backup.database_url()
        if live_url:
            try:
                live = counts(live_url, COMPARED)
                result["live"] = live
                drift = {t: (got[t], live[t]) for t in COMPARED if got[t] != live[t]}
                result["checks"].append(
                    "row counts match the live database" if not drift
                    else "row counts differ from live (expected if anything changed since): "
                    + ", ".join(f"{t} {a}->{b}" for t, (a, b) in drift.items())
                )
            except Exception as err:  # live being down is not a failed drill
                result["checks"].append(f"live database not compared: {err}")

        result["ok"] = True
        return result
    finally:
        if keep:
            result["scratch"] = scratch
            backup.log(f"  kept      {scratch}", quiet)
        else:
            # A drop that fails is recorded beside the verdict, not raised
            # over it: the drill's answer is about the backup, and an
            # exception here used to replace it with one about the cleanup.
            try:
                drop_scratch(su, scratch)
                backup.log(f"  dropped   {scratch}", quiet)
            except Exception as err:
                result["cleanup_error"] = f"{scratch} was not dropped: {backup.redact(str(err))}"
                print(f"restore drill: {result['cleanup_error']}", file=sys.stderr)


def append_log(path: Path, result: dict) -> None:
    """One JSON line per drill, appended. Never raises: the drill's verdict
    is the exit status, and a full disk must not turn a pass into a crash."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(result, default=str) + "\n")
    except OSError as err:
        print(f"could not write {path}: {err}", file=sys.stderr)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--backups", default=str(backup.BACKUP_DIR), help="where backup.py writes")
    parser.add_argument("--backup", metavar="DIR", help="one run to drill; default the newest")
    parser.add_argument("--keep-scratch", action="store_true", help="do not drop the scratch database")
    parser.add_argument("--log", default=None, help="where the JSON-lines log goes; default <backups>/restore-drills.log")
    parser.add_argument("--quiet", action="store_true", help="only report the verdict")
    args = parser.parse_args()

    root = Path(args.backups)
    run = Path(args.backup) if args.backup else newest_backup(root)
    log_path = Path(args.log) if args.log else root / "restore-drills.log"
    if run is None or not (run / "manifest.json").is_file():
        result = {"at": datetime.now(timezone.utc).isoformat(), "ok": False, "not_run": True,
                  "reason": f"no backup run with a manifest under {root}"}
        append_log(log_path, result)
        print(result["reason"], file=sys.stderr)
        return NOT_RUN

    try:
        # The whole run first, with the settings key the scheduler holds when
        # one is set: an archive that no longer opens - the key was changed
        # after it was made - fails here, weeks before anybody needs it.
        backup.verify_only(run, quiet=True)
        result = drill(run, args.keep_scratch, args.quiet)
    except SystemExit as err:  # backup.py reports a bad run this way
        result = {"at": datetime.now(timezone.utc).isoformat(), "backup": run.name,
                  "ok": False, "reason": f"the run does not verify: {err}"}
    except Exception as err:  # the verdict must be logged whatever went wrong
        # backup.redact, not a re.sub written inline here: inside an f-string
        # the raw replacement r'://\\1:***@' kept both backslashes, so every
        # logged URL read `postgresql://\1:***@...` - the password hidden,
        # but the user name lost with it.
        result = {"at": datetime.now(timezone.utc).isoformat(), "backup": run.name,
                  "ok": False, "reason": f"{type(err).__name__}: {backup.redact(str(err))}"}
    append_log(log_path, result)

    if result.get("ok"):
        for check in result["checks"]:
            backup.log(f"  ok        {check}", args.quiet)
        backup.log(f"  restored  {result['backup']} restores cleanly", args.quiet)
        return 0
    print(f"restore drill: {result.get('reason', 'failed')}", file=sys.stderr)
    return NOT_RUN if result.get("not_run") else 1


if __name__ == "__main__":
    sys.exit(main())
