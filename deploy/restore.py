"""Put a backup back: the database AND the JSON documents, from one run.

backup.py writes a run; restore-drill.py proves a run restores into a scratch
database. This is the one that overwrites the live system, so it does nothing
at all unless told to twice over:

    python deploy/restore.py --list                          # what is there to restore
    python deploy/restore.py --latest                        # the plan, and nothing else
    python deploy/restore.py --backup /backups/<run>         # the plan for one run
    python deploy/restore.py --backup /backups/<run> --confirm   # do it

Without --confirm (or with --dry-run, which wins) it verifies the run and
prints exactly what it would replace. With --confirm it:

1. verifies the run again (backup.py --verify-only: the dump parses, every
   JSON file parses) - a restore that dies half-way is worse than none;
2. refuses if the API is still answering, because the API caches the
   inventory and writes its mirror back after every change, over the one
   being restored. Stop it first (OPERATIONS.md);
3. snapshots what is there now into <backups>/pre-restore-<time>/, so the
   restore itself can be undone - the version you are replacing may be
   newer than you think;
4. restores the database with `pg_restore --clean --if-exists` in a single
   transaction, as the application's role, so the tables come back owned by
   the role that uses them. All or nothing: an error leaves the database as
   it was;
5. replaces the mirrors in the data directory, each written beside the
   original and renamed over it, so no reader sees half a file - and
   removes the data files the run does not have, so the directory is the
   run's. That is what brings back the inventory of a run from before
   schema v9: its servers.json is restored, the newer mirror beside it is
   removed, and the API imports the file into the (restored, empty) table
   on its next start (ServerStore.restore).

The API rewrites Prometheus' targets file from the inventory when it starts,
so nothing else needs putting back.

--database-only and --data-only narrow it to one half.

**The settings volume** (passwords, keys, the certificate) is in each run too,
but is only put back with --with-settings, because it is the one restore that
can lock you out: the passwords in it must match the database cluster they
open. Use it when the settings volume itself was lost, into a freshly created
volume, with the cluster restored from the same run; never to "roll back" a
password on a cluster that is still running. What is there now is kept in the
pre-restore snapshot, like everything else.

When the run's settings are encrypted (UNIDASH_BACKUP_KEY was set when it was
taken), --with-settings needs that key: from UNIDASH_BACKUP_KEY in ops/ops.env
if the settings volume still has it, and otherwise - the usual case, since a
lost settings volume is why you are here - from the copy you keep elsewhere,
on stdin:

    docker compose run --rm -T --no-deps restore --latest --with-settings \
      --data-only --api-url "" --key-file - --confirm < backup-key.txt

The archive is decrypted and every file checked against the manifest before
anything is written; a wrong key changes nothing.

**The history** - Prometheus's TSDB and Alertmanager's silences, when the run
has them (backup.py, "The history") - is put back by --prometheus and
--alertmanager, on their own: those files belong to Prometheus's and
Alertmanager's user (nobody, 65534), so this runs AS that user, in the
compose service `restore-history`, which mounts both data volumes and not the
database or the inventory. Both services must be STOPPED first - a running
Prometheus holds its TSDB open and would overwrite or delete what is put
under it - and each is checked: it must not answer on its health URL, and
Prometheus's lock file must be free. What is there now is moved aside into
pre-restore-<time>/ inside its own volume (Prometheus ignores a directory
that is not a block), then the run's copy is put in its place:

    docker compose stop prometheus alertmanager
    docker compose run --rm restore-history --latest --prometheus --alertmanager      # the plan
    docker compose run --rm restore-history --latest --prometheus --alertmanager --confirm
    docker compose start prometheus alertmanager

A restored TSDB has no write-ahead log, so the last few minutes before the
snapshot are in it and nothing after; Prometheus starts from there, and its
retention trims what has grown too old.

In the compose stack:

    docker compose stop api scheduler
    docker compose run --rm restore --latest              # read the plan
    docker compose run --rm restore --latest --confirm
    docker compose start api scheduler

Environment, the same names backup.py reads: UNIDASH_DATABASE_URL (or a file
named by UNIDASH_DB_CREDENTIALS), UNIDASH_DATA_DIR (default /data),
UNIDASH_BACKUP_DIR (default /backups); for the history UNIDASH_PROM_DATA_DIR
(default /prometheus), UNIDASH_ALERTMANAGER_DATA_DIR (default /alertmanager),
UNIDASH_PROM_URL and UNIDASH_ALERTMANAGER_URL.

Exit status: 0 done (or planned), 1 failed, 2 refused (no --confirm is not a
refusal; a running API, Prometheus or Alertmanager, or an unusable run is).
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tarfile
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

# backup.py is a sibling script, not a package; its helpers are exactly the
# ones this needs, and copying them is how the two would drift.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import backup

HERE = Path(__file__).resolve().parent

REFUSED = 2

#: How a running API is recognised. The service name inside compose; override
#: with --api-url when running elsewhere, or pass --api-url "" to skip.
DEFAULT_API_URL = "http://api:8000/api/health"

#: The same for the history's two services; "" skips each check.
DEFAULT_PROM_URL = (os.getenv("UNIDASH_PROM_URL") or "http://prometheus:9090").rstrip("/")
DEFAULT_ALERTMANAGER_URL = (os.getenv("UNIDASH_ALERTMANAGER_URL") or "http://alertmanager:9093").rstrip("/")


def runs(root: Path) -> list[Path]:
    """Every run backup.py finished, newest first."""
    return backup.verified_runs(root) if root.is_dir() else []


def _settings_tool():
    """deploy/compose/settings.py, whose modes a restored settings file gets -
    loaded from its file (it is a script, and `settings` is too common a
    module name to import by)."""
    spec = importlib.util.spec_from_file_location("unidash_settings_tool", HERE / "compose" / "settings.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def check_paths(manifest: dict) -> None:
    """Refuse a manifest that names a file outside where its kind belongs.

    Every destination below is joined from a name in the manifest, and a run
    is a directory anybody with the backups volume can edit: a settings entry
    of `../../etc/x` or a data entry of `/srv/...` would be written wherever
    it pointed, as the restoring user. So a settings name must be a plain
    relative path (backup._safe_member, the rule the archive's members
    already follow), and a data or Alertmanager name one of the files
    backup.py takes (DATA_FILES, ALERTMANAGER_FILES) - nothing else was ever
    written there. Raises SystemExit, backup.py's way of refusing a run.
    """
    for entry in manifest.get("settings") or []:
        name = str(entry.get("file") or "")
        if not backup._safe_member(name):
            raise SystemExit(f"the manifest names a settings file {name!r} outside the settings volume")
    for entry in manifest.get("data") or []:
        if entry.get("file") not in backup.DATA_FILES:
            raise SystemExit(f"the manifest names a data file {entry.get('file')!r} that backup.py never takes")
    am = manifest.get("alertmanager")
    for entry in (am.get("files") or []) if isinstance(am, dict) else []:
        if entry.get("file") not in backup.ALERTMANAGER_FILES:
            raise SystemExit(f"the manifest names an Alertmanager file {entry.get('file')!r} "
                             "that backup.py never takes")
    prom = manifest.get("prometheus")
    if isinstance(prom, dict) and prom.get("file") not in (None, backup.TSDB_ARCHIVE):
        raise SystemExit(f"the manifest names a TSDB archive {prom.get('file')!r} other than {backup.TSDB_ARCHIVE}")


def api_is_up(url: str) -> bool:
    """True if something answers at `url`. Any HTTP answer counts - a 503 is
    still an API holding the inventory in memory."""
    if not url:
        return False
    try:
        with urllib.request.urlopen(url, timeout=3):  # noqa: S310 - an operator-given health URL
            return True
    except urllib.error.HTTPError:
        return True
    except (urllib.error.URLError, OSError):
        return False


def plan(run: Path, data_dir: Path, url: Optional[str], do_db: bool, do_data: bool) -> list[str]:
    manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
    lines = [f"backup   {run}  (made {manifest.get('created', '?')} on {manifest.get('host') or '?'})"]
    if do_db:
        if not manifest.get("database"):
            lines.append("database this run has no dump (it was taken without a database) - skipped")
        elif not url:
            lines.append("database no UNIDASH_DATABASE_URL - cannot restore the database")
        else:
            lines.append(f"database replace every table in {backup.redact(url)} "
                         f"with the {manifest.get('objects_in_dump', '?')} objects in database.dump")
    if do_data:
        for entry in manifest.get("data", []):
            current = data_dir / entry["file"]
            now = f"{current.stat().st_size} bytes now" if current.is_file() else "absent now"
            lines.append(f"data     {current}  <- {entry['bytes']} bytes ({now})")
    return lines


def snapshot(backups: Path, data_dir: Path, url: Optional[str], do_db: bool, do_data: bool) -> Path:
    """What is there now, so the restore can itself be undone.

    Named pre-restore-*, which backup.py's prune and the drill never match, so
    it is neither rotated away nor mistaken for a scheduled backup. Delete it
    by hand once the restore has been checked. No JSON validation here: the
    current files may be damaged, which may be why you are restoring.
    """
    stamp = datetime.now(timezone.utc).strftime(backup.STAMP_FORMAT)
    target = backups / f"pre-restore-{stamp}"
    target.mkdir(parents=True)
    if do_db and url:
        backup.dump_database(url, target, quiet=True)
    if do_data:
        (target / "data").mkdir()
        for name in backup.DATA_FILES:
            if (data_dir / name).is_file():
                shutil.copyfile(data_dir / name, target / "data" / name)
    return target


def restore_database(run: Path, url: str) -> None:
    pg_restore = backup.find_tool("pg_restore")
    if not pg_restore:
        raise SystemExit("pg_restore not found on PATH - install the PostgreSQL client tools")
    # --no-owner: objects belong to whoever restores them, which is the
    # application role, whatever role owned them where the dump was taken.
    # --single-transaction: an error rolls the whole thing back.
    # Justified noqa below: a resolved executable, fixed flags, a path this
    # script checked and a URL from our own environment. No shell. The
    # password goes in the environment, not on the command line
    # (backup.libpq_target).
    target_url, env = backup.libpq_target(url)
    completed = subprocess.run(  # noqa: S603
        [pg_restore, "--clean", "--if-exists", "--no-owner", "--no-privileges",
         "--single-transaction", "--exit-on-error", "--dbname", target_url,
         str(run / "database.dump")],
        capture_output=True, text=True, env=env,
    )
    if completed.returncode != 0:
        raise SystemExit(f"pg_restore failed, nothing was changed: {completed.stderr.strip()[:600]}")


def restore_settings(run: Path, settings_dir: Path, key: Optional[str] = None) -> list[str]:
    """Each file from the run's settings, written beside its target and renamed over it.

    From settings/ in a plain run; from the decrypted archive in an encrypted
    one, which is opened (and its tag checked) before the first file is written.
    """
    manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
    check_paths(manifest)
    archive = backup.settings_from_archive(run, key) if manifest.get("settings_encrypted") else None
    # The modes settings.py gives them (its _mode, not a copy of its list):
    # readable by the other containers where they must be, private
    # otherwise, and a key never world-readable. A copy here once lacked
    # snmp/, so a restored snmp/auths.yml came back 0600 and snmp-exporter,
    # which runs as nobody, could no longer read its credentials.
    mode = _settings_tool()._mode
    done = []
    for entry in manifest.get("settings") or []:
        dest = settings_dir / entry["file"]
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(dest.name + ".restoring")
        if archive is not None:
            tmp.write_bytes(archive[entry["file"]])
        else:
            shutil.copyfile(run / "settings" / entry["file"], tmp)
        os.chmod(tmp, mode(Path(entry["file"]).as_posix()))
        os.replace(tmp, dest)
        done.append(entry["file"])
    return done


def restore_data(run: Path, data_dir: Path) -> list[str]:
    """The run's data files into `data_dir`; the ones it does not have, out of it.

    Out, because a mirror newer than the run would otherwise be read in its
    place - the API fills an empty table from the mirror before any old
    file (ServerStore.restore), so a restored servers.json beside today's
    servers.mirror.json would bring back today, not the backup. The snapshot
    (step 3) kept a copy of everything removed here.
    """
    manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
    check_paths(manifest)
    data_dir.mkdir(parents=True, exist_ok=True)
    done = []
    for entry in manifest.get("data", []):
        src = run / "data" / entry["file"]
        dest = data_dir / entry["file"]
        tmp = dest.with_name(dest.name + ".restoring")
        shutil.copyfile(src, tmp)
        os.replace(tmp, dest)
        done.append(entry["file"])
    for name in backup.DATA_FILES:
        if name not in done:
            (data_dir / name).unlink(missing_ok=True)
    return done


def tsdb_locked(data_dir: Path) -> bool:
    """True while a Prometheus has its TSDB open: it holds an exclusive flock
    on <data>/lock for as long as it runs. Seen across containers, since both
    open the same file on the same kernel. False where flock does not exist."""
    lock = data_dir / "lock"
    if not lock.is_file():
        return False
    try:
        import fcntl
    except ImportError:  # Windows: there is no Prometheus sharing this volume
        return False
    with lock.open("rb") as fh:
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        fcntl.flock(fh, fcntl.LOCK_UN)
    return False


def move_aside(data_dir: Path, stamp: str) -> Optional[Path]:
    """Everything in `data_dir` into data_dir/pre-restore-<stamp>/, so the
    restore can be undone. Earlier pre-restore-* directories stay where they
    are. None when there was nothing to move."""
    entries = [p for p in data_dir.iterdir()
               if not p.name.startswith("pre-restore-") and p.name != "lost+found"]
    if not entries:
        return None
    aside = data_dir / f"pre-restore-{stamp}"
    aside.mkdir()
    for entry in entries:
        os.replace(entry, aside / entry.name)
    return aside


def restore_prometheus(run: Path, entry: dict, data_dir: Path, stamp: str) -> Optional[Path]:
    """The run's TSDB archive into `data_dir`. Returns where the old data went.

    Extracted with tarfile's "data" filter on top of backup.tsdb_blocks'
    checks: plain files and directories under `data_dir`, nothing else.
    """
    archive = run / str(entry.get("file") or backup.TSDB_ARCHIVE)
    aside = move_aside(data_dir, stamp)
    try:
        with tarfile.open(archive, "r:gz") as tar:
            tar.extractall(data_dir, filter="data")
    except (OSError, tarfile.TarError) as err:
        raise SystemExit(f"extracting {archive} failed half-way ({err}); the TSDB that was there "
                         f"is untouched in {aside} - move its contents back before starting Prometheus") from None
    return aside


def restore_alertmanager(run: Path, entry: dict, data_dir: Path, stamp: str) -> tuple[Optional[Path], list[str]]:
    """The run's silences and notification log into `data_dir`."""
    aside = None
    names = [f["file"] for f in entry.get("files") or []]
    present = [data_dir / name for name in backup.ALERTMANAGER_FILES if (data_dir / name).is_file()]
    if present:
        aside = data_dir / f"pre-restore-{stamp}"
        aside.mkdir()
        for path in present:
            os.replace(path, aside / path.name)
    for name in names:
        tmp = data_dir / f"{name}.restoring"
        shutil.copyfile(run / backup.ALERTMANAGER_DIR / name, tmp)
        os.chmod(tmp, 0o644)
        os.replace(tmp, data_dir / name)
    return aside, names


def restore_history(run: Path, args) -> int:
    """--prometheus / --alertmanager: plan, check the services are stopped, restore."""
    manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
    try:
        check_paths(manifest)
    except SystemExit as err:
        print(f"refusing: {run}: {err}", file=sys.stderr)
        return REFUSED
    wanted = {}
    for part, asked in (("prometheus", args.prometheus), ("alertmanager", args.alertmanager)):
        if not asked:
            continue
        entry = manifest.get(part)
        if not isinstance(entry, dict):
            print(f"refusing: {run} has no {part} history (taken before it was backed up, "
                  "or without its data volume)", file=sys.stderr)
            return REFUSED
        if not entry.get("ok"):
            print(f"refusing: the {part} part of {run} failed when it was taken: "
                  f"{entry.get('error', '?')}", file=sys.stderr)
            return REFUSED
        if entry.get("pruned"):
            print(f"refusing: {run} no longer has its TSDB (pruned {entry['pruned']}; only the "
                  "newest runs keep it) - pick a newer run", file=sys.stderr)
            return REFUSED
        wanted[part] = entry
    try:
        backup.verify_history(run, wanted, quiet=True)
    except SystemExit as err:
        print(f"refusing: the history in {run} does not verify: {err}", file=sys.stderr)
        return REFUSED

    prom_dir, am_dir = Path(args.prom_data_dir), Path(args.alertmanager_data_dir)
    print(f"backup   {run}  (made {manifest.get('created', '?')})")
    if "prometheus" in wanted:
        entry = wanted["prometheus"]
        print(f"prometheus   {prom_dir}  <- {entry.get('blocks', '?')} blocks, {entry.get('bytes', '?')} bytes; "
              "what is there now moves to pre-restore-<time>/ beside it")
    if "alertmanager" in wanted:
        names = [f["file"] for f in wanted["alertmanager"].get("files") or []]
        print(f"alertmanager {am_dir}  <- {', '.join(names) or 'nothing (the run has no silences)'}")
    if args.dry_run or not args.confirm:
        print("\nnothing changed - stop prometheus and alertmanager, then re-run with --confirm")
        return 0

    for part, url, directory in (("prometheus", args.prom_url, prom_dir),
                                 ("alertmanager", args.alertmanager_url, am_dir)):
        if part not in wanted:
            continue
        if not directory.is_dir():
            print(f"refusing: {directory} is not there - mount the {part} data volume writable",
                  file=sys.stderr)
            return REFUSED
        if url and api_is_up(f"{url}/-/healthy"):
            print(f"\nrefusing: {part} still answers at {url}. It would overwrite what is put back. "
                  f"Stop it first (docker compose stop {part}), or pass --{part.replace('prometheus', 'prom')}-url '' "
                  "if you know better.", file=sys.stderr)
            return REFUSED
        if part == "prometheus" and tsdb_locked(directory):
            print(f"\nrefusing: {directory}/lock is held - a Prometheus still has this TSDB open. "
                  "Stop it first (docker compose stop prometheus).", file=sys.stderr)
            return REFUSED

    stamp = datetime.now(timezone.utc).strftime(backup.STAMP_FORMAT)
    if "prometheus" in wanted:
        aside = restore_prometheus(run, wanted["prometheus"], prom_dir, stamp)
        print(f"prometheus   restored{f'; the old TSDB is in {aside} - delete it once the charts are checked' if aside else ''}")
    if "alertmanager" in wanted:
        aside, names = restore_alertmanager(run, wanted["alertmanager"], am_dir, stamp)
        print(f"alertmanager {', '.join(names) or 'nothing'} restored"
              f"{f'; the old files are in {aside}' if aside else ''}")
    print("\ndone - docker compose start prometheus alertmanager")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    which = parser.add_mutually_exclusive_group()
    which.add_argument("--backup", metavar="DIR", help="the run to restore")
    which.add_argument("--latest", action="store_true", help="the newest verified run")
    which.add_argument("--list", action="store_true", help="list restorable runs and exit")
    parser.add_argument("--backups", default=str(backup.BACKUP_DIR),
                        help="where runs live (for --latest, --list and the snapshot)")
    parser.add_argument("--data-dir", default=str(backup.DATA_DIR), help="the JSON store directory")
    half = parser.add_mutually_exclusive_group()
    half.add_argument("--database-only", action="store_true", help="leave the JSON documents alone")
    half.add_argument("--data-only", action="store_true", help="leave the database alone")
    parser.add_argument("--with-settings", action="store_true",
                        help="also put back the settings volume (see the notes above first)")
    parser.add_argument("--settings-dir",
                        default=os.getenv("UNIDASH_SETTINGS_ROOT", "/settings"),
                        help="where the settings volume is mounted, writable (--with-settings)")
    parser.add_argument("--confirm", action="store_true", help="actually overwrite the live system")
    parser.add_argument("--dry-run", action="store_true", help="plan only, even with --confirm")
    parser.add_argument("--no-snapshot", action="store_true",
                        help="skip the pre-restore copy of what is there now")
    parser.add_argument("--key-file", metavar="FILE",
                        help='the settings key, from FILE ("-" for stdin), for a run whose '
                             "settings are encrypted; default UNIDASH_BACKUP_KEY")
    parser.add_argument("--api-url", default=DEFAULT_API_URL,
                        help='health URL of the API that must be stopped first ("" to skip the check)')
    history = parser.add_argument_group(
        "the history (the restore-history service, as Prometheus's and Alertmanager's user)")
    history.add_argument("--prometheus", action="store_true",
                         help="put the run's TSDB back (Prometheus stopped); nothing else is restored")
    history.add_argument("--alertmanager", action="store_true",
                         help="put the run's silences and notification log back (Alertmanager stopped)")
    history.add_argument("--prom-data-dir", default=os.getenv("UNIDASH_PROM_DATA_DIR") or "/prometheus",
                         help="Prometheus's data volume, writable")
    history.add_argument("--alertmanager-data-dir",
                         default=os.getenv("UNIDASH_ALERTMANAGER_DATA_DIR") or "/alertmanager",
                         help="Alertmanager's data volume, writable")
    history.add_argument("--prom-url", default=DEFAULT_PROM_URL,
                         help='Prometheus, which must not answer ("" to skip the check)')
    history.add_argument("--alertmanager-url", default=DEFAULT_ALERTMANAGER_URL,
                         help='Alertmanager, which must not answer ("" to skip the check)')
    args = parser.parse_args()
    if (args.prometheus or args.alertmanager) and (
            args.with_settings or args.database_only or args.data_only):
        parser.error("--prometheus and --alertmanager restore the history alone; the database, "
                     "inventory and settings are the `restore` service's")

    root = Path(args.backups)
    if args.list:
        found = runs(root)
        for run in found:
            print(run)
        if not found:
            print(f"no verified runs under {root}", file=sys.stderr)
        return 0 if found else 1

    if args.latest:
        found = runs(root)
        if not found:
            print(f"no verified runs under {root}", file=sys.stderr)
            return REFUSED
        run = found[0]
    elif args.backup:
        run = Path(args.backup)
    else:
        parser.error("say which run: --backup DIR or --latest (or --list)")

    if args.prometheus or args.alertmanager:
        if not (run / "manifest.json").is_file():
            print(f"refusing: {run} is not a backup run (no manifest.json)", file=sys.stderr)
            return REFUSED
        return restore_history(run, args)

    do_db = not args.data_only
    do_data = not args.database_only
    data_dir = Path(args.data_dir)
    url = backup.database_url()
    try:
        key = backup.backup_key(args.key_file)
    except (OSError, SystemExit) as err:
        print(f"refusing: the backup key: {err}", file=sys.stderr)
        return REFUSED

    try:
        # A settings restore must be able to open the archive; any other
        # restore checks it when a key is at hand and otherwise leaves it be,
        # so a database restore never depends on the settings key.
        # Not the history: a database restore must neither wait on nor be
        # refused over the TSDB archive beside the dump.
        backup.verify_only(run, quiet=True, key=key, need_key=args.with_settings, history=False)
        # Before anything is planned or snapshotted, let alone written.
        check_paths(json.loads((run / "manifest.json").read_text(encoding="utf-8")))
    except SystemExit as err:
        print(f"refusing: {run} does not verify: {err}", file=sys.stderr)
        return REFUSED

    manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
    for line in plan(run, data_dir, url, do_db, do_data):
        print(line)
    settings_dir = Path(args.settings_dir)
    if args.with_settings:
        kept_files = manifest.get("settings") or []
        if not kept_files:
            print(f"refusing: {run} has no settings in it (taken before they were backed up)",
                  file=sys.stderr)
            return REFUSED
        print(f"settings {settings_dir}  <- {len(kept_files)} files"
              + (" (encrypted; the key opens them)" if manifest.get("settings_encrypted") else ""))
    if args.dry_run or not args.confirm:
        print("\nnothing changed - re-run with --confirm to do this")
        return 0

    if api_is_up(args.api_url):
        print(f"\nrefusing: the API still answers at {args.api_url}. It would write its "
              "in-memory inventory back over the restored one. Stop it first "
              "(docker compose stop api scheduler), or pass --api-url '' if you know better.",
              file=sys.stderr)
        return REFUSED

    db_wanted = do_db and bool(manifest.get("database"))
    if db_wanted and not url:
        print("refusing: the run has a database dump but UNIDASH_DATABASE_URL is not set",
              file=sys.stderr)
        return REFUSED

    if args.with_settings and not settings_dir.is_dir():
        print(f"refusing: {settings_dir} is not there - mount the settings volume writable",
              file=sys.stderr)
        return REFUSED

    if not args.no_snapshot:
        kept = snapshot(root, data_dir, url, db_wanted, do_data)
        if args.with_settings and (settings_dir / backup.SETTINGS_MARK).is_file():
            # Encrypted with the same key when there is one: the snapshot is as
            # much a secret as the backup.
            snap_files, snap_encrypted = backup.store_settings(settings_dir, kept, True, key)
            (kept / "settings.json").write_text(json.dumps(
                {"settings": snap_files, "settings_encrypted": snap_encrypted}, indent=2), encoding="utf-8")
        print(f"snapshot {kept}  (what was there before; delete once the restore is checked)")

    if db_wanted:
        restore_database(run, url)
        print("database restored")
    if do_data:
        for name in restore_data(run, data_dir):
            print(f"data     {name} restored")
    if args.with_settings:
        print(f"settings {len(restore_settings(run, settings_dir, key))} files restored - "
              "restart every service to pick them up")
    print("\ndone - start the API again; it rewrites the Prometheus targets from the restored inventory")
    return 0


if __name__ == "__main__":
    sys.exit(main())
