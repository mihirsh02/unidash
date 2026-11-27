"""Authentication for the inventory's write path.

Why this exists: adding or deleting a server here rewrites Prometheus'
service-discovery document. An open write path therefore lets anyone who can
reach the dashboard start or stop monitoring machines, which is a bigger hole
than it looks — a deleted target stops alerting silently.

The package is split by concern, and this module is only the front door:

* ``hashing``       argon2id hashing, PBKDF2 hashes still accepted and upgraded
* ``credentials``   checking a password against an account, and changing one
* ``configuration`` the account store, the signing key, and the three switches
* ``sessions``      the signed cookie: minting, reading, renewing, revoking
* ``throttle``      the growing delay after failed authentication
* ``gates``         the Principal, what it may see and change, and the gates

Every name any of them defines is re-exported here, so ``from app import auth``
and ``auth.X`` work exactly as they did when all of this was one file, and no
caller had to change for the split. Moved, not rewritten: the behaviour of
every function is what it was.

Two kinds of name do not simply copy across, and each is handled once:

* ``config`` lives HERE, not in a submodule, and the submodules read it back
  through ``configuration.current()`` on every call. It is the one piece of
  shared state that callers replace - ``mock.patch.object(auth, "config", ...)``
  - and a copy bound into a submodule at import would never see that.
* The tunables (``MAX_TRACKED`` and friends) are re-exported for reading. A
  test that needs a different value patches the module that uses it,
  ``auth.throttle``, since a patch on the re-exported copy changes nothing.

Accounts live in PostgreSQL. The first admin comes from the dashboard's
one-time setup screen, or, from the backend folder:

    python -m app.users create-admin <username>
"""

from __future__ import annotations

from . import configuration, credentials, gates, hashing, sessions, throttle
from .configuration import (
    USERS_FILE,
    AuthConfig,
    _load_secret,
    describe,
    load_config,
    restore_accounts,
)
from .credentials import (
    _DUMMY_HASH,
    MIN_PASSWORD_LENGTH,
    Credentials,
    PasswordChange,
    _upgrade_hash,
    authenticate,
    change_password,
)
from .gates import (
    Principal,
    _gate,
    _no_accounts_yet,
    bearer_token,
    current_principal,
    may_change,
    may_change_server,
    principal_for,
    require_admin,
    require_bearer,
    require_inventory_write,
    require_principal,
    require_read,
    require_servers_admin,
    require_signed_in,
    require_user_admin,
    require_write,
    sees_server,
    side_of,
    username_of,
    visible_to,
)
from .hashing import (
    _HASHING,
    ARGON2_MEMORY_KIB,
    ARGON2_PARALLELISM,
    ARGON2_PREFIX,
    ARGON2_TIME_COST,
    HASH_PREFIX,
    PBKDF2_ITERATIONS,
    _hasher,
    _verify_pbkdf2,
    hash_password,
    needs_rehash,
    verify_password,
)
from .sessions import (
    _FORBIDDEN_IN_USERNAME,
    BACKGROUND_HEADER,
    COOKIE_NAME,
    HELD_FILE,
    MAX_REVOKED,
    SESSION_MAX_AGE_SECONDS,
    SESSION_TTL_SECONDS,
    _password_epoch,
    _revoked,
    _sign,
    clear_session_cookie,
    current_user,
    flush_revocations,
    issue_token,
    load_held_signouts,
    locally_revoked,
    pending_revocations,
    read_token,
    read_token_details,
    request_is_https,
    revoke_locally,
    set_session_cookie,
)
from .throttle import (
    ADDRESS_MAX_FAILURES,
    FAILURE_WINDOW_SECONDS,
    MAX_FAILURES,
    MAX_TRACKED,
    THROTTLE_BASE_DELAY,
    THROTTLE_MAX_DELAY,
    _account_key,
    _bearer_key,
    _client_key,
    _evict,
    _failures,
    _failures_lock,
    _recent,
    _throttle_keys,
    _wait_needed,
    check_not_throttled,
    clear_failures,
    record_failure,
    throttle_delay,
)

#: The live configuration. Built at import, still, for two reasons: every
#: route module and test reads ``auth.config`` as a plain module attribute,
#: and ``mock.patch.object(auth, "config", ...)`` needs one to exist to
#: replace. What changed is that building it no longer reaches the database -
#: the schema check, the restore from the mirror and the "auth enabled" line
#: are ``app.main.startup``'s now (see configuration.py) - so importing this
#: package, for a hash or for a test, has no effect outside the process.
config: AuthConfig = load_config()

__all__ = [
    # submodules
    "configuration", "credentials", "gates", "hashing", "sessions", "throttle",
    # configuration
    "USERS_FILE", "AuthConfig", "_load_secret", "config", "describe", "load_config",
    "restore_accounts",
    # credentials
    "_DUMMY_HASH", "MIN_PASSWORD_LENGTH", "Credentials", "PasswordChange", "_upgrade_hash",
    "authenticate", "change_password",
    # gates
    "Principal", "_gate", "_no_accounts_yet", "bearer_token", "current_principal", "may_change",
    "may_change_server", "principal_for", "sees_server", "side_of",
    "require_admin", "require_bearer", "require_inventory_write",
    "require_principal", "require_read", "require_servers_admin", "require_signed_in", "require_user_admin",
    "require_write",
    "username_of",
    "visible_to",
    # hashing
    "_HASHING", "ARGON2_MEMORY_KIB", "ARGON2_PARALLELISM", "ARGON2_PREFIX", "ARGON2_TIME_COST",
    "HASH_PREFIX", "PBKDF2_ITERATIONS", "_hasher", "_verify_pbkdf2", "hash_password",
    "needs_rehash", "verify_password",
    # sessions
    "_FORBIDDEN_IN_USERNAME", "BACKGROUND_HEADER", "COOKIE_NAME", "MAX_REVOKED",
    "SESSION_MAX_AGE_SECONDS", "SESSION_TTL_SECONDS", "_password_epoch", "_revoked", "_sign",
    "HELD_FILE", "clear_session_cookie", "current_user", "flush_revocations", "issue_token",
    "load_held_signouts",
    "locally_revoked", "pending_revocations", "read_token", "read_token_details",
    "request_is_https", "revoke_locally", "set_session_cookie",
    # throttle
    "ADDRESS_MAX_FAILURES", "FAILURE_WINDOW_SECONDS", "MAX_FAILURES", "MAX_TRACKED",
    "THROTTLE_BASE_DELAY", "THROTTLE_MAX_DELAY", "_account_key", "_bearer_key", "_client_key",
    "_evict", "_failures", "_failures_lock", "_recent", "_throttle_keys", "_wait_needed",
    "check_not_throttled", "clear_failures", "record_failure", "throttle_delay",
]
