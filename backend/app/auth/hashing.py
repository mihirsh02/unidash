"""Password hashing: argon2id for everything new, PBKDF2 still accepted.

Passwords are **argon2id** (`argon2-cffi`). PBKDF2-HMAC-SHA256 hashes written
by earlier versions are still accepted, and are re-hashed to argon2id the next
time their owner signs in - see ``needs_rehash``. Argon2id is memory-hard,
which is the property PBKDF2 lacks: a GPU farm that can try PBKDF2 candidates
by the billion has to find 64 MiB per candidate here.

Nothing in this module knows about accounts, sessions or requests - it turns a
password into a hash and checks one against the other - so it is the one part
of ``app.auth`` that needs no configuration and no database.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import threading

import argon2

from .. import env_int

log = logging.getLogger("unidash.auth")

#: How many password checks may run at once. Each argon2id verification
#: holds UNIDASH_ARGON2_MEMORY_KIB (64 MiB by default) for its duration, and
#: the login throttle only counts failures after they finish - so a burst of
#: simultaneous sign-ins could otherwise ask for gigabytes at once.
_HASHING = threading.BoundedSemaphore(env_int("UNIDASH_ARGON2_CONCURRENCY", 4))
PBKDF2_ITERATIONS = 600_000
HASH_PREFIX = "pbkdf2_sha256"
ARGON2_PREFIX = "$argon2"

#: OWASP's second recommended argon2id profile: 64 MiB, 3 passes, 4 lanes.
#: Memory is the point - it is what a GPU cannot parallelise cheaply - and
#: 64 MiB per sign-in is nothing on a box already running Prometheus, while
#: being ruinous to an attacker trying candidates in bulk.
ARGON2_MEMORY_KIB = env_int("UNIDASH_ARGON2_MEMORY_KIB", 65536)
ARGON2_TIME_COST = env_int("UNIDASH_ARGON2_TIME_COST", 3)
ARGON2_PARALLELISM = env_int("UNIDASH_ARGON2_PARALLELISM", 4)

_hasher = argon2.PasswordHasher(
    time_cost=ARGON2_TIME_COST,
    memory_cost=ARGON2_MEMORY_KIB,
    parallelism=ARGON2_PARALLELISM,
)


def hash_password(password: str) -> str:
    """An argon2id hash, safe to store in an env var or a database column.

    The `$argon2id$v=19$m=...,t=...,p=...$salt$hash` format carries its own
    parameters, so raising the cost later does not invalidate what is already
    stored: ``verify_password`` reads each hash's own settings, and
    ``needs_rehash`` notices the ones written under the old ones.
    """
    with _HASHING:
        return _hasher.hash(password)


def _verify_pbkdf2(password: str, stored: str) -> bool:
    """A hash written before argon2id. Still accepted, then upgraded on login."""
    try:
        prefix, iterations, salt_hex, digest_hex = stored.split("$")
        if prefix != HASH_PREFIX:
            return False
        digest = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), int(iterations)
        )
    except (ValueError, TypeError):
        log.error("unparseable password hash; refusing the login")
        return False
    return hmac.compare_digest(digest.hex(), digest_hex)


def needs_rehash(stored: str) -> bool:
    """True if this hash should be replaced next time the password is known.

    Two cases: a PBKDF2 hash from before argon2id, and an argon2id hash
    written under a weaker cost than the one configured now. Only a successful
    sign-in can act on it - the plaintext exists nowhere else - so this is
    called from the login path and nowhere else.
    """
    if stored.startswith("plain:"):
        return False
    if not stored.startswith(ARGON2_PREFIX):
        return True
    try:
        return _hasher.check_needs_rehash(stored)
    except Exception:
        return False


def verify_password(password: str, stored: str) -> bool:
    """Constant-time check of a password against a stored hash.

    A stored ``plain:<password>`` is REFUSED. It was once a local-checkout
    convenience for passwords set in an environment variable; accounts live
    in PostgreSQL now and are always stored hashed, so a plain value there is
    either a leftover or something written behind the application's back -
    and accepting it would make the stored value itself the password.

    Comparisons are on bytes: ``compare_digest`` on ``str`` raises TypeError
    for anything non-ASCII, which would turn a stray accented character in a
    password into a 500.
    """
    if stored.startswith("plain:"):
        log.error("an account has a plain-text password stored; refusing it - set a new password")
        return False

    if stored.startswith(ARGON2_PREFIX):
        try:
            with _HASHING:
                return _hasher.verify(stored, password)
        except argon2.exceptions.VerifyMismatchError:
            return False
        except argon2.exceptions.InvalidHashError:
            log.error("unparseable password hash; refusing the login")
            return False
        except argon2.exceptions.VerificationError:
            # Corrupt, or hashed with parameters this build cannot satisfy
            # (a memory cost larger than the process can allocate).
            log.error("could not verify a password hash; refusing the login")
            return False

    return _verify_pbkdf2(password, stored)
