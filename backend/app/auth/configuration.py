"""What authentication is configured with: the account store, the signing key,
and the three switches that decide how an install with or without accounts
behaves.

The live configuration is ``app.auth.config``, an attribute of the PACKAGE and
not of this module. Every caller reads it there, and the tests replace it with
``mock.patch.object(auth, "config", ...)`` - so the submodules look it up there
on every call through ``current()`` rather than binding it once at import,
which is what would make such a patch invisible to them.

Building it touches nothing outside the process: no query, no restore, no
schema check. Those are startup work, and ``app.main.startup`` does them once,
in the order the recovery notes there explain. They used to run inside
``load_config`` at import, which meant importing ``app.auth`` - for a test, for
the account CLI, for a hash - dialled the database and could rewrite a table.
"""

from __future__ import annotations

import logging
import os
import secrets
import sys
from dataclasses import dataclass
from pathlib import Path

from .. import DATA_DIR, env_bool
from ..db import db
from ..users import UserStore, warn_about_env_credentials

log = logging.getLogger("unidash.auth")

#: Where changed passwords used to live, beside the inventory in gitignored
#: data/. Only ever imported once into an empty users table now.
USERS_FILE = Path(os.getenv("UNIDASH_USERS_FILE") or DATA_DIR / "users.json")


def _load_secret() -> bytes:
    """The key that signs session cookies.

    Without ``UNIDASH_SECRET_KEY`` a random key is generated per process, which
    is secure but logs everyone out on restart — the right default, because the
    alternative is a hardcoded key that is no key at all.
    """
    configured = os.getenv("UNIDASH_SECRET_KEY", "").strip()
    if configured:
        return configured.encode("utf-8")
    log.warning(
        "UNIDASH_SECRET_KEY is not set; signing sessions with a per-process key, "
        "so restarting the API signs everyone out."
    )
    return secrets.token_bytes(32)


@dataclass
class AuthConfig:
    store: UserStore
    secret: bytes
    protect_reads: bool
    #: Force `Secure` on the cookie. Also inferred per request from the
    #: scheme / X-Forwarded-Proto, so this is for a deployment whose proxy
    #: does not send that header.
    cookie_secure: bool
    #: With no users configured, are writes open (True) or refused (False)?
    allow_anonymous_writes: bool

    @property
    def users(self) -> dict[str, str]:
        """user -> hash, read fresh so a password change takes effect at once."""
        return self.store.all()

    @property
    def enabled(self) -> bool:
        """Users exist, so there is something to sign in to."""
        return bool(self.users)

    @property
    def writes_open(self) -> bool:
        """Can anyone write without signing in? Only in the explicit dev mode."""
        return not self.enabled and self.allow_anonymous_writes

    @property
    def setup_required(self) -> bool:
        """No accounts exist yet, and the database is there to create one in.

        This is what puts the dashboard into its one-time setup screen. It goes
        false the moment the first admin exists and never comes back, so the
        screen cannot be reopened as a way in.
        """
        return not self.enabled and db.available()

    @property
    def degraded(self) -> bool:
        """Accounts are being read from the mirror because Postgres is down."""
        return db.configured and not db.available()


def load_config() -> AuthConfig:
    """Build the configuration from the environment. No database access.

    Accounts live in PostgreSQL. The environment no longer seeds anything -
    there is no built-in username or password at all - so an install with an
    empty table goes into the one-time setup flow instead.
    """
    warn_about_env_credentials()
    return AuthConfig(
        store=UserStore(legacy_path=USERS_FILE),
        secret=_load_secret(),
        protect_reads=env_bool("UNIDASH_PROTECT_READS", True),
        cookie_secure=env_bool("UNIDASH_COOKIE_SECURE"),
        allow_anonymous_writes=env_bool("UNIDASH_ALLOW_ANONYMOUS_WRITES"),
    )


def restore_accounts(config: AuthConfig) -> None:
    """Refill an EMPTY users table: the mirror first, then the legacy file.

    The mirror is rewritten on every change and the legacy file is not, so
    the mirror is the newer copy whenever both exist. Both are guarded on an
    empty table; only the order between them is a decision. Called by
    ``app.main.restore_from_mirrors`` (between the domains and the grants) and
    by the account CLI before it creates anybody.
    """
    config.store.restore_from_mirror() or config.store.import_legacy()


def describe(config: AuthConfig) -> None:
    """Say, once, whether sign-in is on and what an install without accounts does.

    Reads the users table, so it is startup work (``app.main.startup``), not
    something building the configuration does.
    """
    if config.enabled:
        log.info(
            "auth enabled for %d user(s); reads are %s",
            len(config.users),
            "protected" if config.protect_reads else "open",
        )
    elif config.allow_anonymous_writes:
        log.warning(
            "No users configured and UNIDASH_ALLOW_ANONYMOUS_WRITES is set: inventory "
            "writes are UNAUTHENTICATED. Anyone who can reach this API can add or remove "
            "Prometheus scrape targets. Intended for a local checkout only."
        )
    else:
        log.warning(
            "No accounts yet: inventory writes are REFUSED (503). Create the first admin "
            "from the dashboard's setup screen or `python -m app.users create-admin <name>`, "
            "or set UNIDASH_ALLOW_ANONYMOUS_WRITES=1 for a local checkout."
        )


def current() -> AuthConfig:
    """The live configuration: ``app.auth.config``, looked up on every call.

    See the module docstring for why it is not simply imported.
    """
    return sys.modules[__package__].config
