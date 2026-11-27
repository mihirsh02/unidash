"""UniDash backend package.

Loads ``backend/.env.local`` — if it exists — before any module reads the
environment. That matters because authentication configures itself from
``os.environ`` at import time: without a file to read, whether the write path
is protected would depend on which shell happened to start uvicorn, and a
restart from an IDE or a service manager would silently turn auth off.

Real environment variables always win, so a container or a CI run can override
anything here without editing the file. The file is gitignored: it holds a
password hash and a signing key. ``UNIDASH_ENV_FILE`` points the loader at a
different file (or at nothing, which is what the tests do).

Logging is configured here too, and for the same reason: app.auth and agent.py
say what they decided at import time, so the handler has to exist before the
first submodule is imported.

This module also owns the two things every submodule reads its configuration
through: ``DATA_DIR``, where the JSON stores live by default, and the
``env_*`` helpers, which turn a mistyped setting into one readable line
instead of a traceback. Nothing here imports a submodule - the package must
finish initialising before ``app.main`` is imported on top of it.
"""

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path

#: The backend checkout: ``backend/``. Paths below are relative to it.
BACKEND_DIR = Path(__file__).resolve().parent.parent

#: Where the JSON stores (servers, domains, users) live unless a
#: ``UNIDASH_*_FILE`` variable moves one of them individually. Gitignored.
DATA_DIR = Path(os.getenv("UNIDASH_DATA_DIR") or BACKEND_DIR / "data")

ENV_FILE = Path(os.getenv("UNIDASH_ENV_FILE") or BACKEND_DIR / ".env.local")


# ---------------------------------------------------------------------------
# Typed environment access
# ---------------------------------------------------------------------------
#
# Every UNIDASH_* setting is read through one of these. A value that does not
# parse is a configuration error, and the useful response to one is a single
# line naming the variable and what it held - not a ValueError traceback out of
# the middle of an import, which is what `int(os.getenv(...))` produces.
# SystemExit is raised rather than sys.exit() called so a test can catch it.

_TRUE = {"1", "true", "yes", "on"}
_FALSE = {"0", "false", "no", "off", ""}


def _fail(name: str, expected: str, raw: str) -> None:
    raise SystemExit(f"{name} must be {expected}, got {raw!r}")


def env_str(name: str, default: str = "") -> str:
    """The variable, stripped; `default` when unset."""
    return os.getenv(name, default).strip()


def env_int(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        return int(raw.strip())
    except ValueError:
        _fail(name, "a whole number", raw)
        raise  # unreachable; keeps type checkers honest


def env_float(name: str, default: float) -> float:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = float(raw.strip())
    except ValueError:
        _fail(name, "a number", raw)
        raise
    if value != value or value in (float("inf"), float("-inf")):
        _fail(name, "a finite number", raw)
    return value


def env_bool(name: str, default: bool = False) -> bool:
    """1/true/yes/on and 0/false/no/off, case-insensitively. Unset -> default.

    Strict on purpose: `UNIDASH_AUTO_APPROVE=ture` used to read as False and
    stay that way in silence. Now it refuses to start.
    """
    raw = os.getenv(name)
    if raw is None:
        return default
    value = raw.strip().lower()
    if value in _TRUE:
        return True
    if value in _FALSE:
        return False
    _fail(name, "one of 1/0, true/false, yes/no, on/off", raw)
    raise


# ---------------------------------------------------------------------------
# .env.local
# ---------------------------------------------------------------------------


def _unquote(value: str) -> str:
    """Strip one pair of *matching* quotes, else drop a trailing ` # comment`.

    Only matching quotes count: `"abc'` is kept as written rather than losing
    a character at each end. Inside quotes nothing is interpreted - a hash
    contains `$`, and a password may contain `#`, so a quoted value is taken
    whole. Unquoted values lose an inline comment, which is the one thing
    people reliably add to a config file: `UNIDASH_SESSION_TTL=600  # 10 min`.
    """
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    # A `#` preceded by whitespace starts a comment; `a#b` is a value.
    for marker in (" #", "\t#"):
        cut = value.find(marker)
        if cut != -1:
            value = value[:cut].rstrip()
    return value


def _load_env_file(path: Path) -> None:
    """Minimal `KEY=VALUE` reader — no dependency for a dozen lines of parsing.

    Accepts an optional `export ` prefix, so a file that also works with
    `source .env.local` in a shell is fine here. Anything already in the
    environment is left alone: the process environment is authoritative.
    """
    if not path.is_file():
        return

    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export ") or line.startswith("export\t"):
            line = line[len("export") :].strip()
        key, value = line.split("=", 1)
        key = key.strip()
        if key and key not in os.environ:
            os.environ[key] = _unquote(value)


_load_env_file(ENV_FILE)

# uvicorn configures only its own loggers. Without a root handler every
# `unidash.*` INFO line - auth enabled, trash emptied, password changed,
# machine announced - is dropped, and only warnings reach stderr through
# Python's last-resort handler. A no-op if something else has configured
# logging first, so `--log-config` still wins.
logging.basicConfig(
    level=env_str("UNIDASH_LOG_LEVEL", "INFO").upper() or "INFO",
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    stream=sys.stderr,
)
