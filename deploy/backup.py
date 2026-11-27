"""Back up everything UniDash cannot rebuild, and prove the backup is readable.

Two halves, because UniDash's storage is two halves:

* **PostgreSQL** holds all of UniDash's own data: the inventory, accounts,
  domains, grants, settings, the audit log, acknowledgements, maintenance
  windows and the agents' keys (since schema v9, 2026-09-27, the inventory
  and the keys too - they were JSON files). `pg_dump` in custom format,
  which `pg_restore` can read selectively. The enrolment codes' rows are
  left out (`--exclude-table-data`): a code lives an hour and a restored one
  must not let a machine in.
* **The JSON documents** are the read-only mirrors of the database - what
  the API reads while PostgreSQL is down, and what makes a database-less
  restore possible - and, on an install that has not started v9 yet, the old
  `servers.json` and `agent_keys.json`.

And, in the compose stack, a third thing that is not data but is just as
hard to rebuild: **the settings volume** - database passwords, the session
key, the webhook and metrics tokens, the certificate and its private key,
and the host-specific settings (deploy/compose/settings.py). Without it a
restored database cannot even be opened: its password is in there. So each
run copies it too (`settings/`, files 0600, directories 0700) with a SHA-256
per file in the manifest, checked again by --verify-only.

**The history.** A run restored without it brings the fleet back with every
chart empty and every silence gone, so each run also carries, when the stack
provides them:

* **Prometheus's TSDB**, as `prometheus.tar.gz`. A running TSDB cannot be
  copied file by file - blocks are compacted and deleted under the copy - so
  the backup asks Prometheus's admin API for a snapshot
  (`POST /api/v1/admin/tsdb/snapshot?skip_head=false`: hard links to every
  block, plus the in-memory head written out as one more), reads it through
  a read-only mount of the promdata volume (UNIDASH_PROM_DATA_DIR), and
  archives it. The archive is verified as it is made - it must list, and
  every block's meta.json must parse - and again by --verify-only. Prometheus
  removes the snapshot itself later (deploy/compose/prometheus-entry.sh: the
  files are its user's, which this one cannot delete). The TSDB is by far
  the biggest thing in a run (hundreds of MB against a dump of a few), so
  only the newest `--keep-tsdb` (3) archives are kept; older runs keep
  everything else, and their manifest says the archive was pruned.
* **Alertmanager's state**: its `silences` and `nflog` files, from a
  read-only mount of its data volume (UNIDASH_ALERTMANAGER_DATA_DIR), each
  with a SHA-256. Alertmanager replaces them by rename, so a copy is always a
  whole file.

Neither decides the exit status. The database dump is the irreplaceable
part; charts and silences are worth having but not worth a failed backup, so
an unreachable Prometheus is reported - on stderr, as `"ok": false` with the
reason in the manifest's `prometheus` entry, and by the scheduler as
`last_tsdb_ok` (BackupHistoryMissing) - and the run is still good.

That makes a backup a secret. Anyone who can read the backups volume, or
the share it is copied to, can sign cookies and read the database. Keep the
share as private as the server itself - or, better, **encrypt the settings**:

With UNIDASH_BACKUP_KEY set (an ops setting; `settings rotate backup-key`
makes one), the settings are not written as files at all but as one archive,
`settings.enc`, encrypted and authenticated with that key; the manifest still
lists every file with its SHA-256, and --verify-only decrypts the archive and
checks each one. A wrong key or a changed byte fails verification rather than
restoring garbage. The key must ALSO be kept somewhere that is not the backups
and not this host - a password manager - because the one situation that needs
it (a lost settings volume) is the one in which the copy in ops/ops.env is
gone too.

Why this construction and not a library: nothing in the image or the lock
does authenticated encryption (`cryptography` is not a dependency, and adding
a compiled package for a few kilobytes a night is poor value), while the
standard library has everything a sound, conventional scheme needs. The key
is stretched with scrypt (salted, per archive) into two independent keys;
the data is XORed with HMAC-SHA256 in counter mode (a PRF used as a stream
cipher, random 128-bit nonce), and the header and ciphertext are then
authenticated with HMAC-SHA256 under the second key - encrypt-then-MAC, the
tag checked before a single byte is decrypted. Any Python 3.9+ can read it
back with this script (--decrypt-settings), so recovery needs nothing that
is not already in the repository.

Each run writes one timestamped directory and a `manifest.json` describing what
went into it. The manifest is written LAST, only once everything has been
verified, so "has a manifest" and "is a good backup" are the same test - the
restore drill and restore.py both rely on that.

**A backup nothing can restore from is not a backup**, so every dump is
verified before the run is called a success: `pg_restore --list` has to parse
it and report a sensible number of objects, and each JSON file has to parse.
An unverifiable run exits non-zero and keeps what it wrote, so there is
something to look at - for `--failed-days`, after which it is deleted.

**Retention is a week.** A run is kept while it is one of the newest `--keep`
(7) verified runs AND no older than `--max-age-days` (7) - the owner's limit
(2026-10-29; it was three months of grandfather-father-son, and six nights
before that). The limit is the promise; the count shapes what is inside it.
It never removes the newest verified run, however old: a host that was off
for a season must still have its last good backup when it comes back. The
longer shape is still there for whoever wants it: `--keep-weekly` (0) keeps
the newest verified run of each of that many recent ISO weeks as well, and
`--keep-monthly` (0) of that many recent months; weeks and months are those
of the run's start in the local zone (`TZ`, the zone the scheduler runs by) -
its name stays the UTC start time - and count only periods that have a
verified run. `--max-age-days 0` removes the age limit.

    python deploy/backup.py                                   # into $UNIDASH_BACKUP_DIR
    python deploy/backup.py --out /backups --keep 7 --keep-weekly 0 --keep-monthly 0 --max-age-days 7 --quiet
    python deploy/backup.py --copy-to /share                  # and a copy on the share
    python deploy/backup.py --prom-data-dir /prometheus-data --alertmanager-data-dir /alertmanager-data
    python deploy/backup.py --verify-only /backups/2026-09-19T173000Z
    python deploy/backup.py --decrypt-settings /backups/<run> --out ./settings --key-file -

**The copy on the share.** The backups volume lives on the same disk as the
database it protects, so a dead disk takes both. `--copy-to` (or
UNIDASH_BACKUP_COPY_TO) names a directory - in the compose stack, a network
share the host has mounted, see deploy/compose/backup-share.yml - and each
verified run is copied there, verified again from the copy, and pruned there by
the same retention. The directory must hold a file named `.unidash-backup-share`
(create it once, on the share): an unmounted share leaves an empty mount point
behind, and that must not pass for the share. If the directory is missing,
lacks the marker or is not writable, the run still
keeps its local copy but exits 3 with a message saying so: a share that has
quietly come unmounted is exactly the failure nobody notices until the day it
is needed.

Paths come from the environment and default to where the container image puts
things (/data, /backups), so nothing here knows which host it is on:

    UNIDASH_DATA_DIR         the JSON documents              (default /data)
    UNIDASH_BACKUP_DIR       where runs are written          (default /backups)
    UNIDASH_BACKUP_COPY_TO   a second place for each run     (default: none)
    UNIDASH_DATABASE_URL     the database to dump; or
    UNIDASH_DB_CREDENTIALS   a file with a DATABASE_URL= line, if set
    UNIDASH_SETTINGS_SNAPSHOT  the settings volume, mounted read-only, to copy
                             into each run (default: none - not copied)
    UNIDASH_BACKUP_KEY       encrypt the settings in each run with this key
                             (16 characters at least; default: none - plain files)
    UNIDASH_BACKUP_KEY_FILE  ...or read the key from this file
    UNIDASH_PROM_URL         Prometheus, for the snapshot     (default: none)
    UNIDASH_PROM_DATA_DIR    its data volume, mounted read-only (default: none -
                             no TSDB in the run)
    UNIDASH_ALERTMANAGER_DATA_DIR  Alertmanager's data volume, read-only
                             (default: none - no silences in the run)

Exit status: 0 good, 1 the backup itself failed, 3 the local backup is good
but the copy to the share failed. The history (above) never changes it: a
run whose TSDB or Alertmanager part failed exits 0 when everything else is
good, and says what failed in its manifest.

Scheduling is not this script's job - deploy/scheduler.py runs it daily in the
compose stack and records the outcome where the API can report it.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import io
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone, tzinfo
from pathlib import Path
from typing import Optional
from zoneinfo import ZoneInfo

DEFAULT_KEEP = 7
DEFAULT_KEEP_WEEKLY = 0
DEFAULT_KEEP_MONTHLY = 0
#: Nothing older than this is kept (but the newest verified run always is).
#: A week, the owner's limit; see the header.
DEFAULT_MAX_AGE_DAYS = 7
DEFAULT_FAILED_DAYS = 7

#: Local backup fine, copy to the share not. Distinct from 1 so the scheduler's
#: status file - and the alert built on it - can say which half went wrong.
EXIT_COPY_FAILED = 3

DATA_DIR = Path(os.getenv("UNIDASH_DATA_DIR") or "/data")
BACKUP_DIR = Path(os.getenv("UNIDASH_BACKUP_DIR") or "/backups")
COPY_TO = os.getenv("UNIDASH_BACKUP_COPY_TO", "").strip()
SETTINGS_SNAPSHOT = os.getenv("UNIDASH_SETTINGS_SNAPSHOT", "").strip()

PROM_URL = (os.getenv("UNIDASH_PROM_URL") or "").strip().rstrip("/")
PROM_DATA = os.getenv("UNIDASH_PROM_DATA_DIR", "").strip()
ALERTMANAGER_DATA = os.getenv("UNIDASH_ALERTMANAGER_DATA_DIR", "").strip()

#: A settings volume always has this; a directory without it is the wrong one
#: (or an empty mount point), and copying it would pass for a backup of it.
SETTINGS_MARK = "api/api.env"

#: The TSDB snapshot inside a run, and how many runs keep theirs (see the
#: header: it is most of a run's size, and only the newest is ever restored).
TSDB_ARCHIVE = "prometheus.tar.gz"
DEFAULT_KEEP_TSDB = 3

#: What Prometheus calls a snapshot: `20260926T101323Z-53698d3164bb5875`.
#: Checked before it is joined to a path.
SNAPSHOT_NAME = re.compile(r"^[0-9A-Za-z][0-9A-Za-z-]*$")

#: Writing the head out takes Prometheus a few seconds on this fleet; two
#: minutes means it is stuck, and the history part gives up, not the backup.
SNAPSHOT_TIMEOUT = 120

#: A snapshot Prometheus's sweep should have removed by now
#: (deploy/compose/prometheus-entry.sh removes them after two hours).
STALE_SNAPSHOT_SECONDS = 3 * 3600

#: Alertmanager's state: silences, and the log of what it has notified (which
#: keeps a restart from re-sending every open alert to the chat).
ALERTMANAGER_DIR = "alertmanager"
ALERTMANAGER_FILES = ("silences", "nflog")

#: Files worth keeping from the data directory: the mirrors, cheap, and what
#: makes a database-less restore possible, which is the situation you are in
#: when you need them. The inventory's mirror is the one that matters most -
#: every server re-added by hand is the alternative.
#:
#: And the files an install had before schema v9, for a run taken before its
#: first v9 start: servers.json and agent_keys.json (imported into the
#: database on that start, then deleted), users.json and domains.json (from
#: before the database). Missing ones are skipped. enrolment_codes.json is
#: left out on purpose - codes live an hour and must not come back.
DATA_FILES = ("servers.mirror.json", "users.mirror.json", "domains.mirror.json",
              "maintenance.mirror.json",
              "servers.json", "agent_keys.json", "users.json", "domains.json")

#: A run directory is named by its UTC start time, so names sort by age.
RUN_NAME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{6}Z$")
STAMP_FORMAT = "%Y-%m-%dT%H%M%SZ"

#: Must exist at the top of a --copy-to directory (see check_writable).
SHARE_MARKER = ".unidash-backup-share"

#: The encrypted settings archive inside a run, and what it starts with.
SETTINGS_ARCHIVE = "settings.enc"
ARCHIVE_MAGIC = b"UNIDASH-SETTINGS-1\n"

#: A shorter key is a password somebody chose, not a key; scrypt slows a guess
#: down, it does not make "unidash2026" safe.
MIN_KEY_LENGTH = 16

#: scrypt cost: 2**15 x 8 is ~32 MiB and a few tenths of a second, once per
#: backup and once per verification. Stored in each archive's header, so it
#: can be raised later without making old archives unreadable.
SCRYPT_LOG2_N = 15
SCRYPT_R = 8
SCRYPT_P = 1


class CopyFailed(Exception):
    """The share copy failed; the local run is intact."""


class HistoryFailed(Exception):
    """The TSDB or Alertmanager part failed; the rest of the run is not affected."""


def log(message: str, quiet: bool = False) -> None:
    if not quiet:
        print(message, flush=True)


def url_from_env(var: str, file_var: str) -> Optional[str]:
    """$var, else the DATABASE_URL= line of the file $file_var names. None when neither.

    Shared with restore-drill.py (its superuser URL), which imports this file.
    """
    from_env = os.getenv(var, "").strip()
    if from_env:
        return from_env
    named = os.getenv(file_var, "").strip()
    if not named or not Path(named).is_file():
        return None
    for line in Path(named).read_text(encoding="utf-8").splitlines():
        key, _, value = line.partition("=")
        if key.strip() == "DATABASE_URL" and value.strip():
            return value.strip()
    return None


def database_url() -> Optional[str]:
    """The URL from the environment, else from the file UNIDASH_DB_CREDENTIALS names."""
    return url_from_env("UNIDASH_DATABASE_URL", "UNIDASH_DB_CREDENTIALS")


def find_tool(name: str) -> Optional[str]:
    """`pg_dump` / `pg_restore` from PATH, which is where the image puts them."""
    return shutil.which(name)


def redact(url: str) -> str:
    return re.sub(r"://([^:]+):[^@]+@", r"://\1:***@", url)


def libpq_target(url: str) -> tuple[str, dict[str, str]]:
    """`url` without its password, and the environment for a pg_* tool with it.

    A password in the URL on pg_dump's or pg_restore's command line is there
    for any process on the host to read (/proc/<pid>/cmdline, `ps`) for as
    long as the tool runs; the environment of a process is readable only by
    its own user. So the tools get the URL with the password taken out and
    the password as PGPASSWORD, which libpq reads when the URL has none.
    Shared with restore.py and restore-drill.py, which import this file.

    A URL without a password, or a conninfo string that is not a URL, is
    passed on as it is.
    """
    env = dict(os.environ)
    scheme, sep, rest = url.partition("://")
    netloc, slash, tail = rest.partition("/")
    userinfo, at, host = netloc.rpartition("@")
    user, colon, password = userinfo.partition(":")
    if scheme not in ("postgresql", "postgres") or not sep or not at or not colon:
        return url, env
    env["PGPASSWORD"] = urllib.parse.unquote(password)
    return f"{scheme}://{user}@{host}{slash}{tail}", env


def dump_database(url: str, target: Path, quiet: bool) -> dict:
    """pg_dump in custom format. Returns a manifest fragment."""
    pg_dump = find_tool("pg_dump")
    if not pg_dump:
        raise SystemExit("pg_dump not found - install the PostgreSQL client tools")

    out = target / "database.dump"
    log(f"  database  {redact(url)}", quiet)
    # Justified noqa below: `pg_dump` is the path find_tool resolved from PATH,
    # never from a caller; the arguments are a fixed list, our own output path,
    # and the URL from our own environment. No shell is involved, so nothing
    # here is interpolated into a command. The password goes in the
    # environment, not on the command line (libpq_target).
    target_url, env = libpq_target(url)
    completed = subprocess.run(  # noqa: S603
        [pg_dump, "--format=custom", "--no-owner", "--no-privileges",
         # The table comes back empty: see the header.
         "--exclude-table-data=enrolment_codes",
         "--file", str(out), target_url],
        capture_output=True,
        text=True,
        env=env,
    )
    if completed.returncode != 0:
        raise SystemExit(f"pg_dump failed: {completed.stderr.strip()[:400]}")
    return {"file": out.name, "bytes": out.stat().st_size}


def verify_database(target: Path, quiet: bool) -> int:
    """`pg_restore --list` must parse it. Returns the object count."""
    dump = target / "database.dump"
    if not dump.is_file():
        raise SystemExit("no database.dump to verify")
    pg_restore = find_tool("pg_restore")
    if not pg_restore:
        raise SystemExit("pg_restore not found - cannot verify the dump")
    # Justified noqa below: same as pg_dump above - a resolved executable, a fixed
    # flag, and a path this script wrote. No shell.
    completed = subprocess.run(  # noqa: S603
        [pg_restore, "--list", str(dump)], capture_output=True, text=True
    )
    if completed.returncode != 0:
        raise SystemExit(f"the dump is unreadable: {completed.stderr.strip()[:400]}")
    objects = [
        line for line in completed.stdout.splitlines()
        if line.strip() and not line.startswith(";")
    ]
    if not objects:
        raise SystemExit("the dump parses but contains nothing")
    log(f"  verified  {len(objects)} objects in the dump", quiet)
    return len(objects)


def copy_data(source: Path, target: Path, quiet: bool) -> list[dict]:
    """The JSON documents, each parsed before it is called backed up."""
    files = []
    target.mkdir(parents=True, exist_ok=True)
    for name in DATA_FILES:
        src = source / name
        if not src.is_file():
            continue
        try:
            json.loads(src.read_text(encoding="utf-8"))
        except Exception as err:
            raise SystemExit(
                f"{name} is not readable JSON, refusing to call it backed up: {err}"
            ) from err
        shutil.copy2(src, target / name)
        size = src.stat().st_size
        files.append({"file": name, "bytes": size})
        log(f"  data      {name} ({size} bytes)", quiet)
    if not files:
        raise SystemExit(f"no data files found in {source} - is the path right?")
    return files


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(65536), b""):
            digest.update(block)
    return digest.hexdigest()


def copy_settings(source: Path, target: Path, quiet: bool) -> list[dict]:
    """The settings volume, file by file, private to the backup's owner."""
    sources = _settings_sources(source)
    files = []
    target.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(target, 0o700)
    for rel, src in sources:
        dest = target / rel
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        shutil.copyfile(src, dest)
        os.chmod(dest, 0o600)
        files.append({"file": rel, "bytes": dest.stat().st_size, "sha256": _sha256(dest)})
    log(f"  settings  {len(files)} files", quiet)
    return files


def backup_key(key_file: Optional[str] = None) -> Optional[str]:
    """The settings key: from `key_file` ("-" is stdin), else UNIDASH_BACKUP_KEY,
    else the file UNIDASH_BACKUP_KEY_FILE names. None when there is none."""
    if key_file:
        raw = sys.stdin.read() if key_file == "-" else Path(key_file).read_text(encoding="utf-8")
    else:
        raw = os.getenv("UNIDASH_BACKUP_KEY", "")
        named = os.getenv("UNIDASH_BACKUP_KEY_FILE", "").strip()
        if not raw.strip() and named:
            raw = Path(named).read_text(encoding="utf-8")
    key = raw.strip()
    if not key:
        return None
    if len(key) < MIN_KEY_LENGTH:
        raise SystemExit(f"the backup key is {len(key)} characters; use at least {MIN_KEY_LENGTH} "
                         "(`settings rotate backup-key` makes one)")
    return key


def _derive(key: str, salt: bytes, log2_n: int, r: int, p: int) -> tuple[bytes, bytes]:
    material = hashlib.scrypt(key.encode("utf-8"), salt=salt, n=2 ** log2_n, r=r, p=p,
                              maxmem=256 * 1024 * 1024, dklen=64)
    return material[:32], material[32:]


def _keystream_xor(enc_key: bytes, nonce: bytes, data: bytes) -> bytes:
    """XOR with HMAC-SHA256(enc_key, nonce || counter), 32 bytes per block."""
    out = bytearray()
    for counter, start in enumerate(range(0, len(data), 32)):
        chunk = data[start:start + 32]
        block = hmac.new(enc_key, nonce + counter.to_bytes(8, "big"), hashlib.sha256).digest()
        mixed = int.from_bytes(chunk, "big") ^ int.from_bytes(block[:len(chunk)], "big")
        out += mixed.to_bytes(len(chunk), "big")
    return bytes(out)


def encrypt(plaintext: bytes, key: str) -> bytes:
    """magic | log2(N) r p | salt(16) | nonce(16) | ciphertext | tag(32)."""
    salt, nonce = os.urandom(16), os.urandom(16)
    header = ARCHIVE_MAGIC + struct.pack(">BBB", SCRYPT_LOG2_N, SCRYPT_R, SCRYPT_P) + salt + nonce
    enc_key, mac_key = _derive(key, salt, SCRYPT_LOG2_N, SCRYPT_R, SCRYPT_P)
    body = _keystream_xor(enc_key, nonce, plaintext)
    return header + body + hmac.new(mac_key, header + body, hashlib.sha256).digest()


def decrypt(blob: bytes, key: str) -> bytes:
    params = len(ARCHIVE_MAGIC)
    head = params + 3 + 32
    if not blob.startswith(ARCHIVE_MAGIC) or len(blob) < head + 32:
        raise SystemExit(f"{SETTINGS_ARCHIVE} is not an archive this script wrote")
    log2_n, r, p = struct.unpack(">BBB", blob[params:params + 3])
    if not (10 <= log2_n <= 20 and 1 <= r <= 32 and 1 <= p <= 16):
        raise SystemExit(f"{SETTINGS_ARCHIVE} has implausible key-stretching parameters")
    salt = blob[params + 3:params + 19]
    nonce = blob[params + 19:head]
    header, body, tag = blob[:head], blob[head:-32], blob[-32:]
    enc_key, mac_key = _derive(key, salt, log2_n, r, p)
    # The tag first, and in constant time: nothing is decrypted, let alone
    # restored, from an archive that is damaged or was made with another key.
    if not hmac.compare_digest(tag, hmac.new(mac_key, header + body, hashlib.sha256).digest()):
        raise SystemExit(f"{SETTINGS_ARCHIVE} does not open with this key - a different "
                         "UNIDASH_BACKUP_KEY was in use when it was made, or the file is damaged")
    return _keystream_xor(enc_key, nonce, body)


def _safe_member(name: str) -> bool:
    parts = Path(name).parts
    return bool(parts) and not name.startswith(("/", "\\")) and ".." not in parts and ":" not in name


def settings_from_archive(run: Path, key: str) -> dict[str, bytes]:
    """Every file in a run's encrypted archive, by relative path, in memory.

    Read member by member and never extracted with tarfile's own helpers: a
    name climbing out of the target is refused here, whatever wrote it.
    """
    blob = (run / SETTINGS_ARCHIVE).read_bytes()
    files: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(decrypt(blob, key)), mode="r:") as tar:
        for member in tar.getmembers():
            if not member.isfile() or not _safe_member(member.name):
                raise SystemExit(f"{SETTINGS_ARCHIVE} holds an unexpected entry: {member.name!r}")
            handle = tar.extractfile(member)
            files[member.name] = handle.read() if handle else b""
    return files


def _settings_sources(source: Path) -> list[tuple[str, Path]]:
    if not (source / SETTINGS_MARK).is_file():
        raise SystemExit(
            f"{source} has no {SETTINGS_MARK} - it is not the settings volume, "
            "refusing to call the settings backed up"
        )
    return [(src.relative_to(source).as_posix(), src)
            for src in sorted(p for p in source.rglob("*") if p.is_file())
            # settings.py's half-written file, never the real one
            if not src.name.endswith(".tmp")]


def encrypt_settings(source: Path, run: Path, key: str, quiet: bool) -> list[dict]:
    """The settings volume as one encrypted archive, run/settings.enc (0600)."""
    buffer = io.BytesIO()
    files = []
    with tarfile.open(fileobj=buffer, mode="w:") as tar:
        for rel, src in _settings_sources(source):
            data = src.read_bytes()
            info = tarfile.TarInfo(rel)
            info.size, info.mode, info.mtime = len(data), 0o600, int(time.time())
            tar.addfile(info, io.BytesIO(data))
            files.append({"file": rel, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
    out = run / SETTINGS_ARCHIVE
    out.write_bytes(encrypt(buffer.getvalue(), key))
    os.chmod(out, 0o600)
    log(f"  settings  {len(files)} files, encrypted ({SETTINGS_ARCHIVE})", quiet)
    return files


def store_settings(source: Path, run: Path, quiet: bool, key: Optional[str]) -> tuple[list[dict], bool]:
    """The settings into `run`: encrypted when there is a key. Returns (entries, encrypted)."""
    if key:
        return encrypt_settings(source, run, key, quiet), True
    return copy_settings(source, run / "settings", quiet), False


def verify_settings(target: Path, entries: list[dict], quiet: bool,
                    encrypted: bool = False, key: Optional[str] = None,
                    need_key: bool = False) -> None:
    if encrypted:
        if not (target / SETTINGS_ARCHIVE).is_file():
            raise SystemExit(f"{SETTINGS_ARCHIVE} is missing from the backup")
        if not key:
            if need_key:
                raise SystemExit("the settings in this run are encrypted - give the key "
                                 "(UNIDASH_BACKUP_KEY, or --key-file)")
            log(f"  skipped   settings ({len(entries)} files, encrypted; no key to check them with)", quiet)
            return
        files = settings_from_archive(target, key)
        for entry in entries:
            data = files.get(entry["file"])
            if data is None:
                raise SystemExit(f"settings/{entry['file']} is missing from {SETTINGS_ARCHIVE}")
            if hashlib.sha256(data).hexdigest() != entry["sha256"]:
                raise SystemExit(f"settings/{entry['file']} does not match its checksum")
        log(f"  ok        settings ({len(entries)} files, decrypted and checked)", quiet)
        return
    for entry in entries:
        path = target / "settings" / entry["file"]
        if not path.is_file():
            raise SystemExit(f"settings/{entry['file']} is missing from the backup")
        if _sha256(path) != entry["sha256"]:
            raise SystemExit(f"settings/{entry['file']} does not match its checksum")
    if entries:
        log(f"  ok        settings ({len(entries)} files)", quiet)


# --- the history: Prometheus's TSDB and Alertmanager's state -----------------

def request_snapshot(prom_url: str, timeout: float = SNAPSHOT_TIMEOUT) -> str:
    """Ask Prometheus for a TSDB snapshot, head included. Returns its name."""
    url = f"{prom_url}/api/v1/admin/tsdb/snapshot?skip_head=false"
    request = urllib.request.Request(url, data=b"", method="POST")  # noqa: S310 - our own Prometheus
    try:
        with urllib.request.urlopen(request, timeout=timeout) as resp:  # noqa: S310 - our own Prometheus
            body = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", "replace").strip()[:200]
        err.close()
        hint = (" - is Prometheus started with --web.enable-admin-api?"
                if "admin APIs disabled" in detail else "")
        raise HistoryFailed(f"Prometheus refused the snapshot (HTTP {err.code}): {detail}{hint}") from None
    except (urllib.error.URLError, OSError, ValueError) as err:
        reason = getattr(err, "reason", None) or err
        raise HistoryFailed(f"Prometheus at {prom_url} did not answer the snapshot request: {reason}") from None
    data = body.get("data") if isinstance(body, dict) else None
    name = data.get("name") if isinstance(data, dict) else None
    if body.get("status") != "success" or not isinstance(name, str) or not SNAPSHOT_NAME.match(name):
        raise HistoryFailed(f"Prometheus answered the snapshot request with {str(body)[:200]}")
    return name


def archive_tsdb(snapshot: Path, out: Path) -> None:
    """The snapshot directory as a gzip'd tar, block directories at the top.

    Compression level 1: chunks are already compressed (Prometheus's own
    encoding), so a higher level buys little for a lot of the scheduler's
    half a CPU; the index files are what shrink. Only directories and
    regular files go in - a snapshot holds nothing else, and anything else
    is not ours to put back.
    """
    with tarfile.open(out, "w:gz", compresslevel=1) as tar:
        for path in sorted(snapshot.rglob("*")):
            if path.is_symlink() or not (path.is_dir() or path.is_file()):
                raise HistoryFailed(f"unexpected entry in the snapshot: {path}")
            tar.add(path, arcname=path.relative_to(snapshot).as_posix(), recursive=False)
    os.chmod(out, 0o644)


def tsdb_blocks(archive: Path) -> int:
    """Check a TSDB archive: every member a plain file or directory with a
    safe name, and every block's meta.json parsing as a block's. Returns the
    number of blocks. Reads the whole archive, so gzip's checksum is checked too.
    """
    blocks = 0
    try:
        with tarfile.open(archive, "r:gz") as tar:
            for member in tar:
                if not (member.isfile() or member.isdir()) or not _safe_member(member.name):
                    raise SystemExit(f"{archive.name} holds an unexpected entry: {member.name!r}")
                parts = Path(member.name).parts
                if member.isfile() and len(parts) == 2 and parts[1] == "meta.json":
                    handle = tar.extractfile(member)
                    try:
                        meta = json.loads(handle.read().decode("utf-8")) if handle else None
                    except ValueError:
                        meta = None
                    if not isinstance(meta, dict) or meta.get("ulid") != parts[0]:
                        raise SystemExit(f"{archive.name}: {member.name} is not a block's meta.json")
                    blocks += 1
    except (OSError, EOFError, tarfile.TarError, ValueError) as err:
        raise SystemExit(f"{archive.name} is unreadable: {err}") from None
    return blocks


def stale_snapshots(data_dir: Path, now: Optional[float] = None) -> int:
    """Snapshots older than Prometheus's sweep allows: a sign it has stopped."""
    root = data_dir / "snapshots"
    if not root.is_dir():
        return 0
    cutoff = (now if now is not None else time.time()) - STALE_SNAPSHOT_SECONDS
    return sum(1 for p in root.iterdir() if p.is_dir() and p.stat().st_mtime < cutoff)


def backup_prometheus(prom_url: str, data_dir: Path, run: Path, quiet: bool) -> dict:
    """The TSDB into `run`, verified. Never raises: returns the manifest entry,
    `ok` false with the reason when any step failed."""
    out = run / TSDB_ARCHIVE
    try:
        if not prom_url:
            raise HistoryFailed("UNIDASH_PROM_URL is not set - nowhere to ask for a snapshot")
        if not data_dir.is_dir():
            raise HistoryFailed(f"{data_dir} is not there - is the promdata volume mounted?")
        name = request_snapshot(prom_url)
        snapshot = data_dir / "snapshots" / name
        if not snapshot.is_dir():
            raise HistoryFailed(f"Prometheus made snapshot {name}, but {snapshot} is not there - "
                                f"is {data_dir} really its data volume?")
        archive_tsdb(snapshot, out)
        entry = {"ok": True, "file": TSDB_ARCHIVE, "snapshot": name, "bytes": out.stat().st_size}
        entry["blocks"] = tsdb_blocks(out)
        log(f"  history   Prometheus: {entry['blocks']} blocks, {entry['bytes']} bytes ({TSDB_ARCHIVE})", quiet)
    except (HistoryFailed, SystemExit, OSError, tarfile.TarError) as err:
        out.unlink(missing_ok=True)
        entry = {"ok": False, "file": None, "error": str(err)[:400]}
        print(f"backup: Prometheus's history is NOT in this run (the rest is unaffected): {err}",
              file=sys.stderr, flush=True)
    try:
        left = stale_snapshots(data_dir)
    except OSError:
        left = 0
    if left:
        entry["stale_snapshots"] = left
        print(f"backup: {left} old TSDB snapshot(s) are still in {data_dir / 'snapshots'} - "
              "Prometheus's sweep (deploy/compose/prometheus-entry.sh) is not removing them",
              file=sys.stderr, flush=True)
    return entry


def copy_alertmanager(source: Path, run: Path, quiet: bool) -> dict:
    """Alertmanager's silences and notification log into `run`. Never raises.

    A fresh Alertmanager has written neither yet; that is a run with nothing
    to keep, not a failure. 0644, like the originals: they hold silence
    comments and alert fingerprints, not secrets, and restore-history reads
    them as Alertmanager's own user.
    """
    try:
        if not source.is_dir():
            raise HistoryFailed(f"{source} is not there - is the amdata volume mounted?")
        target = run / ALERTMANAGER_DIR
        target.mkdir(exist_ok=True)
        files = []
        for name in ALERTMANAGER_FILES:
            src = source / name
            if not src.is_file():
                continue
            shutil.copyfile(src, target / name)
            os.chmod(target / name, 0o644)
            files.append({"file": name, "bytes": (target / name).stat().st_size,
                          "sha256": _sha256(target / name)})
        log(f"  history   Alertmanager: {', '.join(f['file'] for f in files) or 'nothing written yet'}", quiet)
        return {"ok": True, "files": files}
    except (HistoryFailed, OSError) as err:
        shutil.rmtree(run / ALERTMANAGER_DIR, ignore_errors=True)
        print(f"backup: Alertmanager's silences are NOT in this run (the rest is unaffected): {err}",
              file=sys.stderr, flush=True)
        return {"ok": False, "files": [], "error": str(err)[:400]}


def verify_history(target: Path, manifest: dict, quiet: bool) -> None:
    """The history a finished run's manifest promises is there and readable.

    A part that failed when the run was made promises nothing and is only
    reported; an archive pruned by retention likewise.
    """
    prom = manifest.get("prometheus")
    if isinstance(prom, dict):
        if not prom.get("ok"):
            log(f"  skipped   Prometheus history (not in this run: {prom.get('error', '?')})", quiet)
        elif prom.get("pruned"):
            log(f"  skipped   Prometheus history (pruned {prom['pruned']}, only the newest runs keep it)", quiet)
        else:
            archive = target / str(prom.get("file") or TSDB_ARCHIVE)
            if not archive.is_file():
                raise SystemExit(f"{archive.name} is missing from the backup")
            blocks = tsdb_blocks(archive)
            if isinstance(prom.get("blocks"), int) and blocks != prom["blocks"]:
                raise SystemExit(f"{archive.name} has {blocks} blocks; the manifest says {prom['blocks']}")
            log(f"  ok        Prometheus history ({blocks} blocks)", quiet)
    am = manifest.get("alertmanager")
    if isinstance(am, dict):
        if not am.get("ok"):
            log(f"  skipped   Alertmanager state (not in this run: {am.get('error', '?')})", quiet)
            return
        for entry in am.get("files") or []:
            path = target / ALERTMANAGER_DIR / entry["file"]
            if not path.is_file():
                raise SystemExit(f"{ALERTMANAGER_DIR}/{entry['file']} is missing from the backup")
            if _sha256(path) != entry["sha256"]:
                raise SystemExit(f"{ALERTMANAGER_DIR}/{entry['file']} does not match its checksum")
        log(f"  ok        Alertmanager state ({len(am.get('files') or [])} files)", quiet)


def write_manifest(run: Path, manifest: dict) -> None:
    """Beside the old one and renamed over it: a reader never sees half."""
    tmp = run / "manifest.json.tmp"
    tmp.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    os.replace(tmp, run / "manifest.json")


def prune_history(root: Path, keep_tsdb: int, quiet: bool) -> list[str]:
    """Remove the TSDB archive from every verified run but the newest
    `keep_tsdb` that still have one, and say so in their manifests.

    Counted over runs that HAVE an archive, not over runs: after three nights
    of Prometheus being down, the last good archive is still the newest one,
    and must not be pruned for being four runs old.
    """
    kept = 0
    removed = []
    for run in verified_runs(root):
        try:
            manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        prom = manifest.get("prometheus")
        if not (isinstance(prom, dict) and prom.get("ok") and not prom.get("pruned")):
            continue
        archive = run / str(prom.get("file") or TSDB_ARCHIVE)
        if kept < keep_tsdb:
            kept += 1
            continue
        archive.unlink(missing_ok=True)
        prom["pruned"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        write_manifest(run, manifest)
        removed.append(run.name)
        log(f"  pruned    {run.name}/{TSDB_ARCHIVE} (only the newest {keep_tsdb} keep the TSDB)", quiet)
    return removed


def is_verified(run: Path) -> bool:
    """A run this script finished: manifest present and saying so."""
    manifest = run / "manifest.json"
    if not manifest.is_file():
        return False
    try:
        return bool(json.loads(manifest.read_text(encoding="utf-8")).get("verified"))
    except (OSError, ValueError):
        return False


def verified_runs(root: Path) -> list[Path]:
    """Every run under `root` this script finished, newest first (names sort by age).

    Shared with restore.py and restore-drill.py, which import this file.
    """
    return sorted((p for p in root.iterdir()
                   if p.is_dir() and RUN_NAME.match(p.name) and is_verified(p)),
                  reverse=True)


def run_started(run: Path) -> datetime:
    """When a run began: from its name, else (a hand-made directory) its mtime."""
    try:
        return datetime.strptime(run.name, STAMP_FORMAT).replace(tzinfo=timezone.utc)
    except ValueError:
        return datetime.fromtimestamp(run.stat().st_mtime, timezone.utc)


def local_zone() -> tzinfo:
    """The zone weeks and months are read in: TZ as an IANA name, else the
    system's. A name this image cannot resolve is UTC here, which is what
    retention used before it read a zone at all - a backup is not refused
    over it (the scheduler, which runs this, refuses to start on one)."""
    name = (os.getenv("TZ") or "").strip().lstrip(":")
    if not name:
        return datetime.now().astimezone().tzinfo or timezone.utc
    try:
        return ZoneInfo(name)
    except (KeyError, ValueError, OSError):
        return timezone.utc


def retained(good: list[Path], keep: int, keep_weekly: int = DEFAULT_KEEP_WEEKLY,
             keep_monthly: int = DEFAULT_KEEP_MONTHLY,
             max_age_days: int = DEFAULT_MAX_AGE_DAYS,
             now: Optional[datetime] = None, zone: Optional[tzinfo] = None) -> set[str]:
    """The names of the verified runs the retention keeps. `good` is newest first.

    The newest `keep`; then, walking from the newest, the first run met in each
    new ISO week until `keep_weekly` weeks have been counted, and the same for
    calendar months - weeks and months of `zone`'s calendar (local_zone), see
    the header. The first run met in a period is its newest, because the
    walk is newest first. The three sets overlap - this week's newest run is
    also a daily one - so the total is less than the sum. Then anything older
    than `max_age_days` goes (0: no limit), except the newest run of all.
    """
    zone = zone or local_zone()
    kept = {run.name for run in good[:keep]}
    for count, period in ((keep_weekly, lambda at: at.isocalendar()[:2]),
                          (keep_monthly, lambda at: (at.year, at.month))):
        seen: set = set()
        for run in good:
            key = period(run_started(run).astimezone(zone))
            if key in seen:
                continue
            if len(seen) >= count:
                break
            seen.add(key)
            kept.add(run.name)
    if max_age_days > 0 and good:
        cutoff = (now or datetime.now(timezone.utc)) - timedelta(days=max_age_days)
        kept = {run.name for run in good if run.name in kept and run_started(run) >= cutoff}
        kept.add(good[0].name)
    return kept


def prune(root: Path, keep: int, failed_days: int, quiet: bool,
          current: Optional[str] = None, keep_weekly: int = DEFAULT_KEEP_WEEKLY,
          keep_monthly: int = DEFAULT_KEEP_MONTHLY,
          keep_tsdb: int = DEFAULT_KEEP_TSDB,
          max_age_days: int = DEFAULT_MAX_AGE_DAYS) -> list[str]:
    """Keep the VERIFIED runs `retained` names; drop failed ones older than `failed_days`.
    Then keep the TSDB archive in only the newest `keep_tsdb` of those left
    (prune_history).

    Only verified runs count toward any of the three. Counting every directory
    meant a week of failures pushed the last good backups out of the window,
    and left a directory of broken runs that the restore drill then had
    nothing to drill against - the exact moment a good backup matters most. A
    failed run is kept for a few days so there is something to diagnose, then
    removed so the volume does not fill with them.
    """
    runs = sorted((p for p in root.iterdir() if p.is_dir() and RUN_NAME.match(p.name)),
                  reverse=True)
    removed = []
    good = [r for r in runs if is_verified(r)]
    kept = retained(good, keep, keep_weekly, keep_monthly, max_age_days)
    for old in good:
        if old.name in kept or old.name == current:
            continue
        shutil.rmtree(old, ignore_errors=True)
        removed.append(old.name)
        log(f"  pruned    {old.name}", quiet)
    cutoff = datetime.now(timezone.utc) - timedelta(days=failed_days)
    for run in runs:
        if run.name == current or is_verified(run):
            continue
        if run_started(run) < cutoff:
            shutil.rmtree(run, ignore_errors=True)
            removed.append(run.name)
            log(f"  pruned    {run.name} (failed run, older than {failed_days} days)", quiet)
    # A copy interrupted half-way leaves its temporary directory behind.
    for tmp in root.glob(".incoming-*"):
        if tmp.is_dir() and run_started(tmp) < cutoff:
            shutil.rmtree(tmp, ignore_errors=True)
    prune_history(root, keep_tsdb, quiet)
    return removed


def check_writable(directory: Path) -> None:
    """Refuse loudly if `directory` is not somewhere a run can be written.

    The marker file is what tells a mounted share from the empty directory it
    is mounted on. When the share drops, the mount point is still there, still
    writable, and on the host's own disk - so without the marker a backup
    would "succeed" onto the very disk the copy exists to survive.
    """
    if not directory.is_dir():
        raise CopyFailed(
            f"{directory} does not exist - is the share mounted on the host, and "
            "is UNIDASH_BACKUP_SHARE in .env pointing at the mount point?"
        )
    if not (directory / SHARE_MARKER).is_file():
        raise CopyFailed(
            f"{directory} has no {SHARE_MARKER} file, so it is not the share - most "
            "likely the share is not mounted and this is the bare mount point. Mount "
            f"it, and if it really is the share, create the marker once: touch {SHARE_MARKER}"
        )
    try:
        with tempfile.NamedTemporaryFile(dir=directory, prefix=".write-test-"):
            pass
    except OSError as err:
        raise CopyFailed(
            f"{directory} is not writable by uid {getattr(os, 'getuid', lambda: '?')()}: "
            f"{err.strerror or err}. "
            "Check the share's permissions and mount options."
        ) from err


def copy_run(run: Path, dest_root: Path, keep: int, failed_days: int, quiet: bool,
             key: Optional[str] = None, keep_weekly: int = DEFAULT_KEEP_WEEKLY,
             keep_monthly: int = DEFAULT_KEEP_MONTHLY,
             keep_tsdb: int = DEFAULT_KEEP_TSDB,
             max_age_days: int = DEFAULT_MAX_AGE_DAYS) -> str:
    """Copy a verified run to `dest_root`, verify the copy, prune there. Returns its path.

    Copied into a hidden temporary directory and renamed into place, so a copy
    that dies half-way (the share drops, the disk fills) never looks like a
    run - the drill and restore.py only ever see complete ones.
    """
    check_writable(dest_root)
    final = dest_root / run.name
    if final.exists():
        raise CopyFailed(f"{final} already exists - refusing to overwrite a backup")
    staging = dest_root / f".incoming-{run.name}"
    shutil.rmtree(staging, ignore_errors=True)
    try:
        # copyfile, not copy2: a CIFS or NFS share commonly refuses the
        # chmod/utime copy2 attempts afterwards, and the permissions of a
        # backup file are the share's business, not ours.
        shutil.copytree(run, staging, copy_function=shutil.copyfile)
        verify_only(staging, quiet=True, key=key)
        staging.rename(final)
    except (OSError, SystemExit) as err:
        shutil.rmtree(staging, ignore_errors=True)
        raise CopyFailed(f"copying {run.name} to {dest_root} failed: {err}") from err
    log(f"  copied    {run.name} -> {final} (verified)", quiet)
    # The same retention as the local volume: the share is the copy that
    # survives the disk, so it must reach back just as far.
    prune(dest_root, keep, failed_days, quiet, keep_weekly=keep_weekly,
          keep_monthly=keep_monthly, keep_tsdb=keep_tsdb, max_age_days=max_age_days)
    return str(final)


def run_backup(out: Path, keep: int, quiet: bool, data_dir: Path,
               copy_to: Optional[Path] = None, failed_days: int = DEFAULT_FAILED_DAYS,
               settings_dir: Optional[Path] = None, key: Optional[str] = None,
               keep_weekly: int = DEFAULT_KEEP_WEEKLY,
               keep_monthly: int = DEFAULT_KEEP_MONTHLY,
               prom_data: Optional[Path] = None, prom_url: str = "",
               alertmanager_data: Optional[Path] = None,
               keep_tsdb: int = DEFAULT_KEEP_TSDB,
               max_age_days: int = DEFAULT_MAX_AGE_DAYS) -> int:
    # Before anything is dumped: a share that is not there is worth knowing
    # about now, but it is not a reason to skip the local backup.
    share_problem: Optional[str] = None
    if copy_to is not None:
        try:
            check_writable(copy_to)
        except CopyFailed as err:
            share_problem = str(err)

    # Names are to the second; two runs in the same second (a manual one
    # beside the scheduled one) wait for the next rather than colliding.
    while True:
        stamp = datetime.now(timezone.utc).strftime(STAMP_FORMAT)
        target = out / stamp
        try:
            target.mkdir(parents=True, exist_ok=False)
            break
        except FileExistsError:
            time.sleep(1)
    log(f"backup {stamp} -> {target}", quiet)

    manifest: dict = {
        "created": datetime.now(timezone.utc).isoformat(),
        "host": os.environ.get("HOSTNAME", ""),
        "data": [],
        "database": None,
        "settings": [],
        "settings_encrypted": False,
        # None: not asked for (no data directory given). Otherwise the
        # outcome, `ok` true or false - see "The history" above.
        "prometheus": None,
        "alertmanager": None,
        "verified": False,
    }

    url = database_url()
    if url:
        manifest["database"] = dump_database(url, target, quiet)
    else:
        log("  database  no URL configured - JSON only", quiet)

    manifest["data"] = copy_data(data_dir, target / "data", quiet)
    if settings_dir is not None:
        manifest["settings"], manifest["settings_encrypted"] = store_settings(
            settings_dir, target, quiet, key)

    if url:
        manifest["objects_in_dump"] = verify_database(target, quiet)
    # With the key: a run whose archive does not open is not a backup.
    verify_settings(target, manifest["settings"], quiet,
                    encrypted=manifest["settings_encrypted"], key=key, need_key=True)
    # Last, once the irreplaceable part is known good, and never fatal.
    if prom_data is not None:
        manifest["prometheus"] = backup_prometheus(prom_url, prom_data, target, quiet)
    if alertmanager_data is not None:
        manifest["alertmanager"] = copy_alertmanager(alertmanager_data, target, quiet)
    manifest["verified"] = True

    write_manifest(target, manifest)
    prune(out, keep, failed_days, quiet, current=stamp, keep_weekly=keep_weekly,
          keep_monthly=keep_monthly, keep_tsdb=keep_tsdb, max_age_days=max_age_days)
    total = sum(p.stat().st_size for p in target.rglob("*") if p.is_file())
    log(f"  done      {total} bytes in {target.name}", quiet)

    if copy_to is not None:
        if share_problem is None:
            try:
                copy_run(target, copy_to, keep, failed_days, quiet, key=key,
                         keep_weekly=keep_weekly, keep_monthly=keep_monthly,
                         keep_tsdb=keep_tsdb, max_age_days=max_age_days)
            except CopyFailed as err:
                share_problem = str(err)
        if share_problem:
            print(f"backup: the local run {stamp} is good, but the copy to the share "
                  f"FAILED: {share_problem}", file=sys.stderr, flush=True)
            return EXIT_COPY_FAILED
    return 0


def verify_only(target: Path, quiet: bool, key: Optional[str] = None,
                need_key: bool = False, history: bool = True) -> int:
    """Check a finished run. Encrypted settings are decrypted and checked when
    `key` is given (or UNIDASH_BACKUP_KEY is set); without one they are only
    looked for, unless `need_key` - a restore of the settings - says otherwise.

    `history` False skips the TSDB archive and Alertmanager's files: a
    restore of the database must not wait on decompressing the TSDB, nor be
    refused because the archive beside the dump is damaged. Everything else -
    the drill, the share copy, --verify-only - checks them."""
    log(f"verifying {target}", quiet)
    if key is None:
        key = backup_key()
    manifest_path = target / "manifest.json"
    if not manifest_path.is_file():
        raise SystemExit("no manifest.json - this is not a backup this script finished")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("database"):
        verify_database(target, quiet)
    for entry in manifest.get("data", []):
        path = target / "data" / entry["file"]
        if not path.is_file():
            raise SystemExit(f"{entry['file']} is missing from the backup")
        json.loads(path.read_text(encoding="utf-8"))
        log(f"  ok        {entry['file']}", quiet)
    verify_settings(target, manifest.get("settings") or [], quiet,
                    encrypted=bool(manifest.get("settings_encrypted")), key=key, need_key=need_key)
    if history:
        verify_history(target, manifest, quiet)
    log("  verified", quiet)
    return 0


def _inside(path: Path, root: Path) -> bool:
    path, root = path.resolve(), root.resolve()
    return path == root or root in path.parents


def decrypt_settings_to(run: Path, out: Path, key: Optional[str]) -> int:
    """By hand: a run's encrypted settings as files, 0600, for a person to use.

    Never onto the backups volume: `--out` used to default to it, so the one
    command that takes the encryption off wrote every secret in clear beside
    the runs it was protecting - and onto the share with the next copy. The
    target has to be named, and outside both the backups directory and the
    directory the run is in.
    """
    if not key:
        raise SystemExit("no key: set UNIDASH_BACKUP_KEY or pass --key-file")
    for root in (BACKUP_DIR, run.parent):
        if _inside(out, root):
            raise SystemExit(f"refusing to write decrypted settings into {out}: it is inside the backups "
                             f"({root}), where they would sit in clear beside the runs - pick a directory elsewhere")
    files = settings_from_archive(run, key)
    for rel, data in sorted(files.items()):
        dest = out / rel
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        dest.write_bytes(data)
        os.chmod(dest, 0o600)
    print(f"{len(files)} files written under {out} - they are every secret the stack has")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", default=None,
                        help=f"where runs are written (default {BACKUP_DIR}); with --decrypt-settings, "
                             "where the files go - required, and never inside the backups")
    parser.add_argument("--data-dir", default=str(DATA_DIR), help="the JSON store directory")
    parser.add_argument("--keep", type=int, default=DEFAULT_KEEP,
                        help="newest verified runs to keep, here and on the share")
    parser.add_argument("--keep-weekly", type=int, default=DEFAULT_KEEP_WEEKLY,
                        help="also keep the newest verified run of this many recent ISO weeks")
    parser.add_argument("--keep-monthly", type=int, default=DEFAULT_KEEP_MONTHLY,
                        help="also keep the newest verified run of this many recent months")
    parser.add_argument("--max-age-days", type=int, default=DEFAULT_MAX_AGE_DAYS,
                        help="delete verified runs older than this (never the newest); 0: no limit")
    parser.add_argument("--failed-days", type=int, default=DEFAULT_FAILED_DAYS,
                        help="delete failed runs older than this many days")
    parser.add_argument("--copy-to", metavar="DIR", default=COPY_TO or None,
                        help="also copy each verified run here (UNIDASH_BACKUP_COPY_TO)")
    parser.add_argument("--settings-dir", metavar="DIR", default=SETTINGS_SNAPSHOT or None,
                        help="the settings volume to copy in (UNIDASH_SETTINGS_SNAPSHOT)")
    parser.add_argument("--prom-url", default=PROM_URL,
                        help="Prometheus, asked for the TSDB snapshot (UNIDASH_PROM_URL)")
    parser.add_argument("--prom-data-dir", metavar="DIR", default=PROM_DATA or None,
                        help="Prometheus's data volume, read-only (UNIDASH_PROM_DATA_DIR)")
    parser.add_argument("--alertmanager-data-dir", metavar="DIR", default=ALERTMANAGER_DATA or None,
                        help="Alertmanager's data volume, read-only (UNIDASH_ALERTMANAGER_DATA_DIR)")
    parser.add_argument("--keep-tsdb", type=int, default=DEFAULT_KEEP_TSDB,
                        help="newest runs that keep their TSDB archive")
    parser.add_argument("--quiet", action="store_true", help="only report failures")
    parser.add_argument("--verify-only", metavar="DIR", help="check an existing run and exit")
    parser.add_argument("--decrypt-settings", metavar="DIR",
                        help="write the settings of the run DIR, decrypted, into --out, and exit")
    parser.add_argument("--key-file", metavar="FILE",
                        help='read the settings key from FILE ("-" for stdin) instead of '
                             "UNIDASH_BACKUP_KEY")
    args = parser.parse_args()

    key = backup_key(args.key_file)
    if args.decrypt_settings:
        if not args.out:
            parser.error("--decrypt-settings needs --out DIR: somewhere outside the backups")
        return decrypt_settings_to(Path(args.decrypt_settings), Path(args.out), key)
    if args.verify_only:
        return verify_only(Path(args.verify_only), args.quiet, key=key)
    if args.keep < 1:
        parser.error("--keep must be at least 1")
    if args.keep_weekly < 0 or args.keep_monthly < 0 or args.max_age_days < 0:
        parser.error("--keep-weekly, --keep-monthly and --max-age-days cannot be negative")
    if args.keep_tsdb < 1:
        parser.error("--keep-tsdb must be at least 1")

    out = Path(args.out or BACKUP_DIR)
    out.mkdir(parents=True, exist_ok=True)
    copy_to = Path(args.copy_to) if args.copy_to else None
    return run_backup(out, args.keep, args.quiet, Path(args.data_dir),
                      copy_to=copy_to, failed_days=args.failed_days,
                      settings_dir=Path(args.settings_dir) if args.settings_dir else None,
                      key=key, keep_weekly=args.keep_weekly, keep_monthly=args.keep_monthly,
                      prom_data=Path(args.prom_data_dir) if args.prom_data_dir else None,
                      prom_url=(args.prom_url or "").rstrip("/"),
                      alertmanager_data=Path(args.alertmanager_data_dir) if args.alertmanager_data_dir else None,
                      keep_tsdb=args.keep_tsdb, max_age_days=args.max_age_days)


if __name__ == "__main__":
    sys.exit(main())
