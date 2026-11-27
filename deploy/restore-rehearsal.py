"""Prove UniDash itself comes back from a backup - monthly, beside the live stack.

The weekly drill (restore-drill.py) proves the newest dump restores into a
database. That is not the same as UniDash coming back: the settings have to
open, the inventory has to load, the API has to start on the restored
database and serve what was there. This rehearses exactly that, from the
newest verified run, without touching anything live:

1. the run verifies, with the settings key the scheduler holds;
2. its settings snapshot is restored into a temporary directory (decrypted
   and checked against the manifest when it is encrypted) - restore.py's own
   restore_settings - and its inventory into another (restore_data);
3. its database is restored into a scratch database, the drill's way
   (create_scratch, restore_into), and the accounts in it are read;
4. an API is started IN A CHILD PROCESS on those three: the restored
   api/api.env as its environment, with everything that points somewhere
   replaced - the data directory, the targets file and the database URL are
   the restored ones, Prometheus, Alertmanager and the Cliq webhook are
   nowhere, reads are open - so nothing it does can reach the live stack or
   the chat. The child imports app.main, runs its lifespan (schema check,
   restores, the file_sd document) and asks it for /api/servers through the
   ASGI interface directly. (Not Starlette's TestClient: that needs httpx,
   which is not in the image, and this must run where the backups are.)
   the API reached the database and its schema is the version
   this code expects; /api/servers lists exactly the server ids in the
   dump's servers table (or, for a run from before schema v9, its
   servers.json); the accounts the API reads are exactly the usernames in
   the dump; and the file_sd document was written and parses.

The scratch database is dropped and the temporary directories removed on
every way out, pass or fail (--keep leaves both, and says where).

    python deploy/restore-rehearsal.py                      # newest run, exit 0/1/2
    python deploy/restore-rehearsal.py --backup <run dir>   # a particular run
    python deploy/restore-rehearsal.py --keep               # leave them to look at

Needs what the drill needs - the superuser URL (UNIDASH_SUPERUSER_URL or the
file UNIDASH_DB_SUPERUSER names) and pg_restore - and, for a run whose
settings are encrypted, UNIDASH_BACKUP_KEY. Exit 0 passed, 1 failed, 2 not
run (no backup, no credential, no key: the operator's to fix, and not a
backup that failed to restore). One JSON line per rehearsal is appended to
<backups>/restore-rehearsals.log; deploy/scheduler.py runs it on the first
Sunday of each month and records the outcome in its status file.

Standard library plus psycopg, like the drill.
"""

from __future__ import annotations

import argparse
import asyncio
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

# backup.py, restore.py and restore-drill.py are sibling scripts, not a
# package; their helpers are exactly the ones this needs.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import backup
import restore

HERE = Path(__file__).resolve().parent
#: The API's code: /srv/backend in the image, backend/ in a checkout.
BACKEND = HERE.parent / "backend"


def _load_drill():
    """restore-drill.py, whose name is not an importable module name."""
    spec = importlib.util.spec_from_file_location("restore_drill", HERE / "restore-drill.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


drill = _load_drill()

NOT_RUN = drill.NOT_RUN

#: The child API gets as long as this to start and answer. It takes a few
#: seconds; two minutes means it is stuck, which is a failed rehearsal.
CHILD_TIMEOUT_SECONDS = 120

#: Where the child's Prometheus and Alertmanager are: nowhere that answers.
NOWHERE = "http://0.0.0.0:1"

#: All the child inherits from this process: enough to run Python, nothing
#: that points anywhere. Its UNIDASH_* settings come from the restored
#: api/api.env and the overrides in child_env.
INHERITED = ("PATH", "HOME", "LANG", "LC_ALL", "TZ", "PYTHONUNBUFFERED",
             "PYTHONDONTWRITEBYTECODE", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR")

#: The prefix of the last line the child prints: its report.
REPORT = "REHEARSAL-REPORT "


def read_env_file(path: Path) -> dict[str, str]:
    """KEY=VALUE lines, literally, by the rules with_settings.py applies:
    no quoting, no expansion, comments and blank lines skipped."""
    out: dict[str, str] = {}
    if not path.is_file():
        return out
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        out[key.strip()] = value
    return out


def child_env(settings_dir: Path, data_dir: Path, targets: Path, database_url: str) -> dict[str, str]:
    """The restored API settings, with every pointer replaced.

    Any restored setting naming a file, a directory or a URL is dropped
    before the overrides go on, not just the ones known today: a setting
    added next year that points at something live must not make the
    rehearsal touch it.
    """
    env = {key: os.environ[key] for key in INHERITED if key in os.environ}
    env.update({key: value for key, value in read_env_file(settings_dir / "api" / "api.env").items()
                if not key.endswith(("_FILE", "_URL", "_DIR", "_PATH"))})
    env.update({
        "UNIDASH_DATABASE_URL": database_url,
        # Paths that do not exist, so no fallback file is ever read.
        "UNIDASH_DB_CREDENTIALS": str(data_dir / "no-such-credentials"),
        "UNIDASH_ENV_FILE": str(data_dir / "no-such.env"),
        "UNIDASH_DATA_DIR": str(data_dir),
        "UNIDASH_TARGETS_FILE": str(targets),
        "UNIDASH_PROM_URL": NOWHERE,
        "UNIDASH_ALERTMANAGER_URL": NOWHERE,
        "UNIDASH_CLIQ_WEBHOOK_URL": "",
        "UNIDASH_SETTINGS": "",
        # /api/servers is asked anonymously: nobody's password is known here.
        "UNIDASH_PROTECT_READS": "0",
        "UNIDASH_LOG_LEVEL": "ERROR",
        "PYTHONDONTWRITEBYTECODE": "1",
    })
    return env


def dump_server_ids(url: str) -> Optional[set[str]]:
    """The server ids in the restored dump's servers table, or None without one."""
    import psycopg

    with psycopg.connect(url, connect_timeout=5) as conn:
        if conn.execute("SELECT to_regclass('public.servers')").fetchone()[0] is None:
            return None
        return {row[0] for row in conn.execute("SELECT id FROM servers").fetchall()}


def inventory_ids(run: Path) -> Optional[set[str]]:
    """The server ids in the run's servers.json (a run from before schema v9),
    or None when it has none."""
    path = run / "data" / "servers.json"
    if not path.is_file():
        return None
    rows = json.loads(path.read_text(encoding="utf-8"))
    return {str(row["id"]) for row in rows if isinstance(row, dict) and "id" in row}


def dump_usernames(url: str) -> list[str]:
    import psycopg

    with psycopg.connect(url, connect_timeout=5) as conn:
        rows = conn.execute("SELECT username FROM users ORDER BY username").fetchall()
    return [row[0] for row in rows]


def run_child(env: dict[str, str], timeout: float = CHILD_TIMEOUT_SECONDS) -> dict:
    """This file with --api-check, in the environment above. Returns its report."""
    # Justified noqa below: our own interpreter running this very file with a
    # fixed flag. No shell.
    done = subprocess.run(  # noqa: S603
        [sys.executable, str(Path(__file__).resolve()), "--api-check"],
        env=env, cwd=str(BACKEND), capture_output=True, text=True, timeout=timeout,
    )
    for line in reversed(done.stdout.splitlines()):
        if line.startswith(REPORT):
            return json.loads(line[len(REPORT):])
    tail = (done.stderr or done.stdout).strip().splitlines()[-3:]
    raise RuntimeError(f"the API did not start (exit {done.returncode}): {' | '.join(tail)[:400]}")


def rehearse(run: Path, keep: bool, quiet: bool, key: Optional[str]) -> dict:
    """Restore `run` beside the live stack, start an API on it, check what it serves."""
    result: dict = {"at": datetime.now(timezone.utc).isoformat(), "backup": run.name,
                    "ok": False, "checks": []}
    manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
    if not manifest.get("database"):
        result["reason"] = "this run has no database dump (JSON only)"
        return result
    if not manifest.get("settings"):
        result["reason"] = "this run has no settings snapshot - it cannot bring UniDash back on its own"
        return result
    if manifest.get("settings_encrypted") and not key:
        result.update(not_run=True, reason="the run's settings are encrypted and there is no "
                      "UNIDASH_BACKUP_KEY to open them")
        return result
    su = drill.superuser_url()
    if not su:
        result.update(not_run=True, reason="no superuser credentials: set UNIDASH_SUPERUSER_URL "
                      "(or UNIDASH_DB_SUPERUSER to a file)")
        return result
    pg_restore = backup.find_tool("pg_restore")
    if not pg_restore:
        result.update(not_run=True, reason="pg_restore not found - install the PostgreSQL client tools")
        return result
    # Private (0700), and in the scheduler's tmpfs: the settings are every secret.
    work = Path(tempfile.mkdtemp(prefix="unidash-rehearsal-"))
    scratch = None
    try:
        settings_dir, data_dir = work / "settings", work / "data"
        restored = restore.restore_settings(run, settings_dir, key)
        result["checks"].append(f"settings restored ({len(restored)} files)")
        restore.restore_data(run, data_dir)

        scratch = drill.create_scratch(su, prefix="unidash_rehearsal_")
        backup.log(f"rehearsal {run.name} -> {scratch}, {work}", quiet)
        scratch_url = drill.with_database(su, scratch)
        completed = drill.restore_into(pg_restore, scratch_url, run / "database.dump")
        if completed.returncode != 0:
            result["reason"] = f"pg_restore failed: {completed.stderr.strip()[:400]}"
            return result
        accounts = dump_usernames(scratch_url)
        result["checks"].append(f"database restored ({len(accounts)} accounts)")
        # The inventory is in the dump since schema v9; a run from before it
        # has it in servers.json, which the API imports into the empty table.
        # `is None`, not `or`: an empty servers table is an empty inventory,
        # which /api/servers must then list as empty - not "no table".
        expected_ids = dump_server_ids(scratch_url)
        if expected_ids is None:
            expected_ids = inventory_ids(run)
        if expected_ids is None:
            result["reason"] = "this run has no inventory: no servers table in the dump and no servers.json"
            return result
        result["checks"].append(f"inventory restored ({len(expected_ids)} servers)")

        targets = work / "targets" / "servers.json"
        report = run_child(child_env(settings_dir, data_dir, targets, scratch_url))
        result["api"] = report

        if not report.get("database_reachable"):
            result["reason"] = f"the API could not reach the restored database: {report.get('database_error')}"
            return result
        if report.get("schema_version") != report.get("schema_expected"):
            result["reason"] = (f"the restored schema is v{report.get('schema_version')}; "
                                f"this API expects v{report.get('schema_expected')}")
            return result
        result["checks"].append(f"the API started on schema v{report['schema_version']}")

        if report.get("servers_status") != 200:
            result["reason"] = f"/api/servers answered {report.get('servers_status')}"
            return result
        served = set(report.get("server_ids") or [])
        if served != expected_ids:
            missing, extra = sorted(expected_ids - served), sorted(served - expected_ids)
            result["reason"] = ("/api/servers does not list the backup's inventory: "
                                f"missing {missing[:5]}, unexpected {extra[:5]}")
            return result
        result["checks"].append(f"/api/servers lists the {len(served)} servers of the backup")

        if report.get("usernames") != accounts:
            result["reason"] = (f"the API reads accounts {report.get('usernames')}, "
                                f"the dump holds {accounts}")
            return result
        result["checks"].append(f"the accounts are the dump's ({len(accounts)})")

        if not report.get("targets_written"):
            result["reason"] = f"the file_sd document was not written: {report.get('targets_error')}"
            return result
        result["checks"].append(f"the file_sd document was written ({report['targets_groups']} target groups)")
        result["ok"] = True
        return result
    finally:
        if keep:
            result["kept"] = {"scratch": scratch, "directory": str(work)}
            backup.log(f"  kept      {scratch} and {work}", quiet)
        else:
            # The restored settings are every secret the stack has: they go
            # whatever the drop does (the inner finally), and a drop that
            # fails is recorded beside the verdict rather than raised over it.
            try:
                if scratch:
                    drill.drop_scratch(su, scratch)
                    backup.log(f"  dropped   {scratch}", quiet)
            except Exception as err:
                result["cleanup_error"] = f"{scratch} was not dropped: {backup.redact(str(err))}"
                print(f"restore rehearsal: {result['cleanup_error']}", file=sys.stderr)
            finally:
                shutil.rmtree(work, ignore_errors=True)


# --- the child: an API on the restored copy ----------------------------------

async def _asgi_get(app, path: str) -> tuple[int, bytes]:
    """One GET through the ASGI interface, the way a server would send it."""
    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1",
        "method": "GET", "scheme": "http", "path": path, "raw_path": path.encode(),
        "query_string": b"", "root_path": "", "headers": [(b"host", b"localhost")],
        "client": ("127.0.0.1", 50000), "server": ("localhost", 80),
    }
    delivered = False

    async def receive():
        nonlocal delivered
        if not delivered:
            delivered = True
            return {"type": "http.request", "body": b"", "more_body": False}
        # Nothing more is coming, and no disconnect either: the app is
        # cancelled out of this wait once it has answered.
        await asyncio.Event().wait()

    status = 0
    body: list[bytes] = []

    async def send(message):
        nonlocal status
        if message["type"] == "http.response.start":
            status = message["status"]
        elif message["type"] == "http.response.body":
            body.append(message.get("body", b""))

    await app(scope, receive, send)
    return status, b"".join(body)


def api_check() -> dict:
    """In the child: start the API on the environment it was given, and report."""
    sys.path.insert(0, str(BACKEND))
    from app import main
    from app.db import SCHEMA_VERSION, db

    report: dict = {"schema_expected": SCHEMA_VERSION}

    async def run() -> None:
        async with main.app.router.lifespan_context(main.app):
            reachable, _latency = db.ping()
            report["database_reachable"] = reachable
            report["database_error"] = None if reachable else backup.redact(str(db.last_error))
            if reachable:
                report["schema_version"] = db.query("SELECT max(version) FROM schema_version")[0][0]
                report["usernames"] = [row[0] for row in db.query("SELECT username FROM users ORDER BY username")]
            status, body = await _asgi_get(main.app, "/api/servers")
            report["servers_status"] = status
            if status == 200:
                report["server_ids"] = sorted(str(row["id"]) for row in json.loads(body))

    asyncio.run(run())
    targets = Path(os.environ["UNIDASH_TARGETS_FILE"])
    try:
        groups = json.loads(targets.read_text(encoding="utf-8"))
        report["targets_written"] = isinstance(groups, list)
        report["targets_groups"] = len(groups) if isinstance(groups, list) else 0
        report["targets_error"] = None if isinstance(groups, list) else "not a list"
    except (OSError, ValueError) as err:
        report["targets_written"], report["targets_error"] = False, str(err)
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--backups", default=str(backup.BACKUP_DIR), help="where backup.py writes")
    parser.add_argument("--backup", metavar="DIR", help="one run to rehearse; default the newest")
    parser.add_argument("--keep", action="store_true",
                        help="leave the scratch database and the restored files")
    parser.add_argument("--log", default=None,
                        help="the JSON-lines log; default <backups>/restore-rehearsals.log")
    parser.add_argument("--quiet", action="store_true", help="only report the verdict")
    parser.add_argument("--api-check", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()

    if args.api_check:
        print(REPORT + json.dumps(api_check(), default=str), flush=True)
        return 0

    root = Path(args.backups)
    run = Path(args.backup) if args.backup else drill.newest_backup(root) if root.is_dir() else None
    log_path = Path(args.log) if args.log else root / "restore-rehearsals.log"
    if run is None or not (run / "manifest.json").is_file():
        result = {"at": datetime.now(timezone.utc).isoformat(), "ok": False, "not_run": True,
                  "reason": f"no backup run with a manifest under {root}"}
        drill.append_log(log_path, result)
        print(f"restore rehearsal: {result['reason']}", file=sys.stderr)
        return NOT_RUN

    try:
        key = backup.backup_key()
        # The history is the drill's to check; this one needs the rest.
        backup.verify_only(run, quiet=True, key=key, history=False)
        result = rehearse(run, args.keep, args.quiet, key)
    except SystemExit as err:  # backup.py and restore.py report a bad run this way
        result = {"at": datetime.now(timezone.utc).isoformat(), "backup": run.name,
                  "ok": False, "reason": f"the run does not verify: {err}"}
    except Exception as err:  # the verdict must be logged whatever went wrong
        result = {"at": datetime.now(timezone.utc).isoformat(), "backup": run.name,
                  "ok": False, "reason": f"{type(err).__name__}: {backup.redact(str(err))}"}
    drill.append_log(log_path, result)

    if result.get("ok"):
        for check in result["checks"]:
            backup.log(f"  ok        {check}", args.quiet)
        backup.log(f"  rehearsed {result['backup']}: UniDash comes back from it", args.quiet)
        return 0
    print(f"restore rehearsal: {result.get('reason', 'failed')}", file=sys.stderr)
    return NOT_RUN if result.get("not_run") else 1


if __name__ == "__main__":
    sys.exit(main())
