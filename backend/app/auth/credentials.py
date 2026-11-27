"""Checking a password against an account, and changing one.

The request models the sign-in and change-password routes validate, and the
two operations behind them. Hashing itself is ``hashing.py``'s; the policy a
new password must meet is ``app.passwords``'.
"""

from __future__ import annotations

import logging
from typing import Optional

from fastapi import HTTPException, status
from pydantic import BaseModel, Field, field_validator

from .. import passwords
from .configuration import current as _config
from .hashing import hash_password, needs_rehash, verify_password

log = logging.getLogger("unidash.auth")

#: A new password must be at least this long. Low enough not to be a nuisance,
#: high enough to rule out the four-character passwords people pick under time
#: pressure. Length is the only rule: complexity rules push people towards
#: "Passw0rd!" and a note on the monitor.
#: Kept as a name because the API models and the tests refer to it, but the
#: value now comes from the policy module, so there is one number rather than
#: two that can drift apart.
MIN_PASSWORD_LENGTH = passwords.MIN_LENGTH


class Credentials(BaseModel):
    username: str
    password: str


class PasswordChange(BaseModel):
    """A change is always authenticated by the *current* password.

    Holding a live session is not enough on its own: sessions are what an
    unattended browser leaves lying around, and the whole point of a password
    change is that whoever makes it knows the password.
    """

    current_password: str
    new_password: str = Field(min_length=MIN_PASSWORD_LENGTH, max_length=passwords.MAX_LENGTH)

    @field_validator("new_password")
    @classmethod
    def _policy(cls, v: str) -> str:
        return passwords.check(v)


def change_password(username: str, current: str, new: str) -> None:
    """Verify the current password, then store a hash of the new one.

    Raises HTTPException so the endpoint stays a thin wrapper. The new password
    is rejected if it matches the old one - a change that changes nothing looks
    like it worked, which is worse than an error. The route re-issues the
    cookie afterwards (it holds the Request the cookie's Secure flag needs).
    """
    config = _config()
    stored = config.users.get(username)
    if stored is None or not verify_password(current, stored):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="Current password is incorrect"
        )
    if verify_password(new, stored):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The new password is the same as the current one",
        )
    config.store.set_password(username, hash_password(new))


#: What an unknown username is checked against, so that a wrong username and
#: a wrong password cost the same 600k iterations. Hashed once at import: at
#: full strength it is too slow to recompute per attempt, and at reduced
#: strength (as it once was) the timing difference gave usernames away.
_DUMMY_HASH = hash_password("no-such-user")


def authenticate(credentials: Credentials) -> Optional[str]:
    """The username if the password checks out, else None.

    An unknown user is compared against a dummy hash of the same strength so
    that a wrong username and a wrong password take the same time to fail.

    A correct password whose stored hash is out of date is re-hashed here and
    nowhere else. This is the only moment the plaintext exists, so it is the
    only moment an upgrade is possible; every account migrates itself the next
    time its owner signs in, with no reset email and no flag day.
    """
    stored = _config().users.get(credentials.username)
    if stored is None:
        verify_password(credentials.password, _DUMMY_HASH)
        return None
    if not verify_password(credentials.password, stored):
        return None
    if needs_rehash(stored):
        _upgrade_hash(credentials.username, credentials.password)
    return credentials.username


def _upgrade_hash(username: str, password: str) -> None:
    """Re-hash a verified password under the current parameters.

    Best-effort on purpose: the sign-in already succeeded, and a database that
    is down must not turn a good password into a failed login. It will simply
    be tried again at the next sign-in.
    """
    try:
        fresh = hash_password(password)
        _config().store.rehash_password(username, fresh)
    except Exception:
        log.warning("could not upgrade the password hash for %r", username, exc_info=True)
