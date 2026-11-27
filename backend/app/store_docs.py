"""Reading and writing the service's JSON documents on disk.

What every store here is built on: `read_json`, which rides out a file
being swapped in underneath it and refuses a corrupt one rather than reading
it as empty, and `atomic_write`, which never leaves a half-written file at
the final path. Plus the modes they write with.

Moved out of store.py, which re-exports every name here.
"""

from __future__ import annotations

import json
import os
import tempfile
import time
from pathlib import Path

#: How long `read_json` keeps retrying a PermissionError before giving up.
#: Short: the window it covers is one os.replace, which is microseconds.
_READ_ATTEMPTS = 10
_READ_BACKOFF = 0.02


class UnreadableDocument(json.JSONDecodeError):
    """A JSON document on THIS disk that does not parse.

    A subclass, so everything that catches JSONDecodeError still does. It
    exists so main.py can tell a corrupt inventory - a 503 that says restore
    from backup - from any other text that failed to parse, such as a proxy's
    HTML where Prometheus' answer should be, which is not local data at all.
    """

    def __init__(self, path: Path, err: json.JSONDecodeError):
        super().__init__(f"{path.name}: {err.msg}", err.doc, err.pos)
        self.path = path


def read_json(path: Path, default):
    """Load a JSON document, or `default` if the file is missing.

    Shared by every store. The retry is the read-side twin of the one in
    `atomic_write`: on Windows, opening a file while another thread's
    os.replace is swapping it in raises PermissionError (WinError 5) for the
    duration of the rename. Without the retry an announcement arriving at the
    exact moment the dashboard saves an edit reads the inventory as a 500.

    A malformed document is deliberately allowed to raise JSONDecodeError.
    Treating corrupt persistence as an empty document would allow the next
    mutation to overwrite the real inventory with an empty one.
    """
    delay = _READ_BACKOFF
    for attempt in range(_READ_ATTEMPTS):
        try:
            text = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return default
        except PermissionError:
            if attempt == _READ_ATTEMPTS - 1:
                raise
            time.sleep(delay)
            delay = min(delay * 1.5, 0.2)
            continue
        try:
            return json.loads(text)
        except json.JSONDecodeError as err:
            raise UnreadableDocument(path, err) from err
    return default  # unreachable; the loop returns or raises


#: os.replace retry schedule. Prometheus re-reads the targets file on its own
#: timer, so a collision is brief; ~1.5s of retries covers it with room to
#: spare while still failing fast enough to surface a genuine problem.
_REPLACE_ATTEMPTS = 12
_REPLACE_BACKOFF = 0.05
_REPLACE_BACKOFF_MAX = 0.3


#: The file_sd document is read by Prometheus, which in a container runs as a
#: different user from this API. Everything else written here - the inventory,
#: and the account mirror with its password hashes - is this service's own and
#: keeps the owner-only mode `mkstemp` creates.
TARGETS_MODE = 0o644


def atomic_write(path: Path, content: str, mode: int | None = None) -> None:
    """Write via a temp file in the same directory, then os.replace.

    `mode`, when given, is applied before the rename, so the file never exists
    at its final path with the wrong permissions. Without it the result keeps
    mkstemp's 0600 - which was invisible on Windows and, on Linux, left
    Prometheus unable to read the targets file at all: "Add server" wrote a
    target nothing could scrape, and the only trace was a permission-denied
    line in Prometheus' log every two seconds. Found by running the container
    stack (docker-compose.yml), which is the first place the two processes
    ran as different users.

    Same directory matters: os.replace is only atomic within a filesystem.

    The retry loop is for Windows. POSIX lets you rename over a file another
    process holds open; Windows raises PermissionError (WinError 5) instead,
    and Prometheus opens this very file every refresh_interval. Without the
    retry, adding or removing a server fails outright whenever the two happen
    to coincide — which, at a 10s refresh, is often.
    """
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        if mode is not None:
            # On Windows chmod only toggles the read-only bit, and every mode
            # passed here is writable by the owner, so this is a no-op there.
            os.chmod(tmp, mode)

        delay = _REPLACE_BACKOFF
        for attempt in range(_REPLACE_ATTEMPTS):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:
                if attempt == _REPLACE_ATTEMPTS - 1:
                    raise
                time.sleep(delay)
                delay = min(delay * 1.5, _REPLACE_BACKOFF_MAX)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


#: The mode of every file only this service reads: the agent keys, the
#: enrolment codes, the held sign-outs.
PRIVATE_MODE = 0o600


def write_private_json(path: Path, data: dict) -> None:
    """Write one of the service's own small JSON documents: 0600, keys sorted."""
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write(path, json.dumps(data, indent=2, sort_keys=True), mode=PRIVATE_MODE)
