"""Accounts and roles, in PostgreSQL.

Four roles, in the owner's words: "super admin -> choose between server and
network > server and network admin respectively; server admin > domain moderator
> viewer". An ``admin`` (the super admin) sees every server and every network
device and changes anything, including these accounts. A ``side_admin`` is
the admin OF ONE SIDE - shown as "Server admin" or "Network admin" - and is
everything the super admin is on that side and nothing on the other: every
row of its side, the domain list if that side has one, and the accounts of
its side below it. A ``domain_admin`` sees and changes the servers in the
domains granted to it and nothing else - not other domains, not the machines
nobody has filed yet, and not the domain list. A ``viewer`` sees the servers
in its domains and changes nothing but its own password.

Every account below an admin also has a *side*: ``servers`` or ``network``.
A servers account is everything the paragraph above says, and never sees a
network device - not even one granted every server. A network account sees
every network device and nothing else: network devices are not filed in
domains, so there is nothing to grant it, and there is no domain moderator on
that side either - a network account is a Network admin (``side_admin``) or
a viewer. The admin is on both sides and is never asked; the API calls that
``all``.

A grant is a set of *domains*, never a set of servers, so a machine moved into
a domain is visible to that domain's people at once and nobody has to remember
to re-grant anything. That is also what makes the middle role safe to hand
out: its reach follows the domain, so it cannot quietly accumulate machines.

Where the accounts live
-----------------------
In Postgres (``users`` and ``user_domains``), not in the environment and not
in a JSON file any more. There is no built-in username or password: the first
admin is created either from the one-time setup screen the dashboard shows
while the table is empty, or with::

    python -m app.users create-admin <username>

``UNIDASH_USERS`` and ``UNIDASH_ADMIN_PASSWORD`` are no longer read. An
install that still sets them gets a warning in the log saying so, because a
variable that looks like it is configuring a password and silently is not is
worse than one that is absent.

Two things this file still carries
----------------------------------
* **A JSON mirror.** Every write lands in ``data/users.mirror.json`` as well.
  It is read only when Postgres cannot be reached, and never read back into
  it. See db.py for why a monitoring dashboard degrades rather than stops.
* **The legacy reader.** ``data/users.json`` from before the database is
  imported once, on the first start that finds the table empty. A bare hash
  (the oldest format) is read as an **admin**: reading it as a viewer would
  demote the only account an upgraded install has, leaving nobody able to
  grant it back.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Iterable, Optional

from .db import USERS_MIRROR, Cached, db

log = logging.getLogger("unidash.users")

ROLE_ADMIN = "admin"
#: The admin OF ONE SIDE: "Server admin" on the servers side, "Network admin"
#: on the network side - one stored value, and the side says which. Sees and
#: changes every row of its side (every domain and the unfiled machines, or
#: every network device), keeps the domain list if its side has one, and
#: manages the accounts of its side BELOW it: domain moderators and viewers, or
#: network viewers. Never a super admin, another side admin, or anything on
#: the other side. Like the super admin it holds no grant - its reach is its
#: side, by role - so it keeps no domains and no every-server flag.
#:
#: Deliberately not `is_admin`, for the same reason the domain moderator is not:
#: every `is_admin` check means "may do this to anything, on both sides", and
#: the other side is exactly what this role may not touch.
ROLE_SIDE_ADMIN = "side_admin"
#: An admin OF ITS DOMAINS. Sees and changes the servers filed under the
#: domains it was granted, and nothing else: not other domains, not the
#: machines nobody has filed yet, and not the accounts or the domain list
#: themselves. It is the role for whoever actually runs a team's boxes,
#: which until now meant handing them the global admin because there was
#: nothing in between.
ROLE_DOMAIN_ADMIN = "domain_admin"
ROLE_VIEWER = "viewer"

#: Advisory-lock key for claiming the first admin. Any 64-bit number will do;
#: it only has to be one no other part of this application uses.
_FIRST_ADMIN_LOCK = 0x556E694461736831
ROLES = (ROLE_ADMIN, ROLE_SIDE_ADMIN, ROLE_DOMAIN_ADMIN, ROLE_VIEWER)

#: Which half of the inventory an account below an admin belongs to. The
#: stored value is one of the first two; SIDE_ALL is what an admin is reported
#: as, and is never stored - an admin's reach comes from its role, and a stored
#: side would come back the day it was demoted, as a stored grant would.
SIDE_SERVERS = "servers"
SIDE_NETWORK = "network"
SIDE_ALL = "all"
#: A viewer of both sides: the servers of its domains (or every server), as a
#: servers viewer, and every network device, as a network viewer. Viewers only
#: (schema v21's users_both_side_check): it changes nothing on either side.
SIDE_BOTH = "both"
SIDES = (SIDE_SERVERS, SIDE_NETWORK, SIDE_BOTH)

#: The roles an account on each side can have, highest first. The network
#: side has no domain moderator: a domain moderator's whole meaning is a list of
#: domains, and a network device is filed in none. Schema v12 turned every
#: network domain moderator there was into a Network admin (db.py), and the
#: database refuses the combination from then on.
ROLES_ON_SIDE = {
    SIDE_SERVERS: (ROLE_SIDE_ADMIN, ROLE_DOMAIN_ADMIN, ROLE_VIEWER),
    SIDE_NETWORK: (ROLE_SIDE_ADMIN, ROLE_VIEWER),
    SIDE_BOTH: (ROLE_VIEWER,),
}

#: Whom a side admin manages on its own side: everything below it there.
MANAGED_BY_SIDE_ADMIN = {
    SIDE_SERVERS: (ROLE_DOMAIN_ADMIN, ROLE_VIEWER),
    SIDE_NETWORK: (ROLE_VIEWER,),
}


def role_label(role: str, side: str) -> str:
    """A role as people read it: the side admin is named for its side.

    For the log lines and error messages here; the dashboard has its own copy
    of the same four words (src/lib/accountRoles.js).
    """
    if role == ROLE_ADMIN:
        return "Super admin"
    if role == ROLE_SIDE_ADMIN:
        return "Network admin" if side == SIDE_NETWORK else "Server admin"
    if role == ROLE_DOMAIN_ADMIN:
        return "Domain moderator"
    return "Viewer"


@dataclass
class UserRecord:
    """One account: how it signs in, and what it is allowed to see."""

    username: str
    password: str
    role: str = ROLE_ADMIN
    #: Domain ids this user may see. Meaningless for an admin, who sees all.
    domains: list[str] = field(default_factory=list)
    #: Every server: every domain, present and future, and the unfiled ones -
    #: a fact about the account, not a list of what existed at the time. An account
    #: with this set keeps no `domains` list, for the same reason an admin
    #: keeps none: a stored list would come back the day the flag was cleared.
    #: Meaningless for an admin, whose scope is unlimited by role.
    all_domains: bool = False
    #: When the account was made. None when that is not known - an account
    #: read back from a mirror written before the date was kept.
    created_at: Optional[datetime] = None
    #: When the password was last CHANGED. None means never, which the
    #: change-password screen shows as nothing at all rather than as a date.
    password_changed_at: Optional[datetime] = None
    #: Bumped to end every session this account holds - see db.py, schema v6.
    #: Carried inside the session token, so a token minted before the bump
    #: stops verifying the moment it happens.
    session_generation: int = 0
    #: SIDE_SERVERS or SIDE_NETWORK. Kept as SIDE_SERVERS for an admin, for
    #: whom it means nothing - see `reach`.
    side: str = SIDE_SERVERS

    @property
    def reach(self) -> str:
        """The side as the API reports it: SIDE_ALL for an admin."""
        return SIDE_ALL if self.is_admin else self.side

    @property
    def is_admin(self) -> bool:
        """Global admin only. A domain moderator is deliberately NOT one.

        Every existing `is_admin` check means "may do this to anything", and a
        domain moderator may not - so widening this property would have silently
        handed them the user table. The narrower permission gets its own name.
        """
        return self.role == ROLE_ADMIN

    @property
    def is_side_admin(self) -> bool:
        """A Server admin or a Network admin - `side` says which."""
        return self.role == ROLE_SIDE_ADMIN

    @property
    def is_domain_admin(self) -> bool:
        return self.role == ROLE_DOMAIN_ADMIN

    @property
    def holds_no_grant(self) -> bool:
        """Reach by role, not by grant: the super admin and a side admin.

        Neither keeps a domain list or the every-server flag, for the reason
        the admin never did: a stored grant would come back the day the
        account was demoted, and nobody would remember having made it.
        """
        return self.role in (ROLE_ADMIN, ROLE_SIDE_ADMIN)

    @property
    def can_write(self) -> bool:
        """May change SOME servers. Which ones is a separate question."""
        return self.role in (ROLE_ADMIN, ROLE_SIDE_ADMIN, ROLE_DOMAIN_ADMIN)

    def public(self) -> dict:
        """The record without the password, for the API."""
        return {
            "username": self.username,
            "role": self.role,
            "domains": [] if self.holds_no_grant else list(self.domains),
            "all_domains": bool(self.all_domains) and not self.holds_no_grant,
            "side": self.reach,
            # When the account was made, for the Users list. Not
            # password_changed_at: that is shown to the account's OWN owner on
            # the change-password screen, and it rides on /api/auth/session
            # instead, so managing somebody does not come with a reading of
            # how long they have left their password alone.
            "created_at": self.created_at.isoformat() if self.created_at else None,
        }


def _when(raw) -> Optional[datetime]:
    """An ISO string from the mirror, or None if it is absent or unreadable.

    A mirror written before these fields existed simply has no key, and a
    hand-edited one can have anything; neither is worth failing a degraded-mode
    read over, because the date is decoration and the grants are not.
    """
    if not raw:
        return None
    try:
        return datetime.fromisoformat(str(raw))
    except ValueError:
        return None


def _coerce(username: str, raw) -> UserRecord:
    """One value from the legacy file or the mirror, as a UserRecord."""
    if isinstance(raw, str):
        return UserRecord(username=username, password=raw, role=ROLE_ADMIN, domains=[])
    if not isinstance(raw, dict):
        return UserRecord(username=username, password="", role=ROLE_VIEWER, domains=[])
    role = raw.get("role")
    if role not in ROLES:
        role = ROLE_ADMIN
    # A mirror written before sides existed has no key, and every account it
    # holds was a servers account then.
    side = raw.get("side") if raw.get("side") in SIDES and role != ROLE_ADMIN else SIDE_SERVERS
    if role == ROLE_DOMAIN_ADMIN and side == SIDE_NETWORK:
        # A mirror written before schema v12, when the network side's admin
        # was stored as a domain moderator. Read as what v12 made it, so degraded
        # mode draws the same account the database holds.
        role = ROLE_SIDE_ADMIN
    if side == SIDE_BOTH and role != ROLE_VIEWER:
        # Only a viewer is on both sides; a hand-edited mirror gets no wider.
        side = SIDE_SERVERS
    no_grant = role in (ROLE_ADMIN, ROLE_SIDE_ADMIN)
    # Kept as read even for a role that holds no grant, as it always was for
    # an admin: `public` shows none for one, and `upsert` stores none.
    domains = raw.get("domains")
    domains = [str(d) for d in domains] if isinstance(domains, list) and side in (SIDE_SERVERS, SIDE_BOTH) else []
    return UserRecord(
        username=username,
        password=str(raw.get("password") or ""),
        role=role,
        domains=domains,
        # `is True`, not truthiness: a mirror is JSON somebody may have edited,
        # and "false" the string would otherwise grant everything. Never on a
        # network account, whose reach is its side and not a grant, nor on
        # an account whose reach is its role.
        all_domains=raw.get("all_domains") is True and not no_grant and side in (SIDE_SERVERS, SIDE_BOTH),
        side=side,
        created_at=_when(raw.get("created_at")),
        password_changed_at=_when(raw.get("password_changed_at")),
        session_generation=_generation(raw.get("session_generation")),
    )


def _generation(raw) -> int:
    """A session generation from the mirror: a non-negative int, or 0."""
    return raw if isinstance(raw, int) and not isinstance(raw, bool) and raw > 0 else 0


def _mirrored_users() -> Optional[dict]:
    """The accounts the users mirror holds, or None if it holds no such map."""
    raw = USERS_MIRROR.read({})
    users = raw.get("users") if isinstance(raw, dict) else None
    return users if isinstance(users, dict) else None


class AccountExists(ValueError):
    """A create-only write found the name already taken."""


class UserStore:
    """The account table. Reads fall back to the mirror; writes need the database."""

    def __init__(self, legacy_path: Optional[Path] = None):
        #: Only ever read, and only once - the pre-database users.json.
        self.legacy_path = legacy_path
        self._lock = threading.RLock()
        self._cache = Cached()
        #: What the mirror said when `restore_from_mirror` read it. See that
        #: method: restoring an account rewrites the mirror from the table it
        #: was just written into, so by the time the grants are re-applied the
        #: file no longer holds them. This is the copy taken before that.
        self._restored_from: Optional[dict] = None

    # -- reads ---------------------------------------------------------------

    def _load(self) -> dict[str, UserRecord]:
        """Every account, from Postgres, or from the mirror if it is down."""
        try:
            return self._load_from_database()
        except Exception as err:
            log.warning("reading users from the mirror: %s", err)
            users = _mirrored_users() or {}
            return {name: _coerce(name, value) for name, value in users.items()}

    def _load_from_database(self) -> dict[str, UserRecord]:
        """Every account, from Postgres only. Raises if it cannot be read."""
        rows = db.query(
            """
            SELECT u.username, u.password_hash, u.role,
                   COALESCE(ARRAY_AGG(ud.domain_id ORDER BY ud.domain_id)
                            FILTER (WHERE ud.domain_id IS NOT NULL), '{}'),
                   u.created_at, u.password_changed_at, u.all_domains,
                   u.session_generation, u.side
            FROM users u
            LEFT JOIN user_domains ud ON ud.username = u.username
            GROUP BY u.username, u.password_hash, u.role,
                     u.created_at, u.password_changed_at, u.all_domains,
                     u.session_generation, u.side
            """
        )
        return {
            name: UserRecord(
                username=name,
                password=pw,
                role=role,
                domains=list(doms),
                created_at=made,
                password_changed_at=changed,
                all_domains=bool(every),
                session_generation=int(generation or 0),
                side=side if side in SIDES else SIDE_SERVERS,
            )
            for name, pw, role, doms, made, changed, every, generation, side in rows
        }

    def _current(self) -> dict[str, UserRecord]:
        """The cached map itself, for the reads below that only look up."""
        return self._cache.get(self._load)

    def records(self) -> dict[str, UserRecord]:
        """user -> UserRecord. A copy: callers may not edit the cache."""
        return dict(self._current())

    def all(self) -> dict[str, str]:
        """user -> stored password hash.

        The shape app.auth has always seen, so token signing, the password
        epoch and the "is this user still configured" check did not have to
        learn about roles or about the database.
        """
        return {name: rec.password for name, rec in self._current().items()}

    def get(self, username: str) -> str | None:
        rec = self._current().get(username)
        return rec.password if rec else None

    def record(self, username: str) -> UserRecord | None:
        return self._current().get(username)

    def admins(self) -> list[str]:
        return sorted(name for name, rec in self._current().items() if rec.is_admin)

    def is_empty(self) -> bool:
        """No accounts at all - which is what puts the dashboard into setup."""
        return not self._current()

    # -- writes --------------------------------------------------------------

    def _mirror(self, records: dict[str, UserRecord]) -> None:
        USERS_MIRROR.write(
            {
                "_comment": "Read-only mirror of the users table. Edited here, it is ignored.",
                "users": {
                    name: {
                        "password": r.password,
                        "role": r.role,
                        "domains": list(r.domains),
                        "all_domains": bool(r.all_domains),
                        # Degraded mode reads the side from here: without it a
                        # network account would come back as a servers one.
                        "side": r.side,
                        # Carried so degraded mode shows the same dates rather
                        # than quietly reporting every account as brand new and
                        # every password as never changed.
                        "created_at": r.created_at.isoformat() if r.created_at else None,
                        "password_changed_at": (
                            r.password_changed_at.isoformat() if r.password_changed_at else None
                        ),
                        # So a sign-out survives a restore from the mirror:
                        # coming back at 0 would revive every token it ended.
                        "session_generation": int(r.session_generation or 0),
                    }
                    for name, r in records.items()
                },
            }
        )

    def _after_write(self) -> None:
        """Refresh the mirror from Postgres - never from the mirror itself.

        It used to re-read through records(), which falls back to the mirror
        when the database cannot be read; a hiccup right after a commit then
        rewrote the mirror from its own stale copy, and the change just made
        vanished from degraded mode. If the database cannot be read now, the
        mirror is left as it is and the next write refreshes it.
        """
        self._cache.clear()
        try:
            fresh = self._load_from_database()
        except Exception as err:
            log.warning("users mirror not refreshed, the database could not be read: %s", err)
            return
        self._mirror(fresh)

    def refresh_mirror(self) -> None:
        """Re-read and re-mirror, for a change this store did not make itself.

        Deleting a domain revokes every grant to it through a foreign key, so
        the rows change without any call here. Without this the users mirror
        would keep showing a grant that no longer exists, and degraded mode
        would hand a viewer a domain the database had already taken away.
        """
        self._after_write()

    def set_password(self, username: str, hashed: str) -> None:
        with self._lock:
            db.execute(
                "UPDATE users SET password_hash = %s, updated_at = now(), "
                "password_changed_at = now() WHERE username = %s",
                (hashed, username),
            )
            self._after_write()
        db.audit("user.password_changed", actor=username, subject=username)
        log.info("password changed for %s", username)

    def end_sessions(self, username: str, *, actor: Optional[str] = None, why: str = "logout") -> bool:
        """End every session this account holds, everywhere. False if no row.

        The server-side half of signing out. The token is signed, not stored,
        so clearing the cookie only ever ended the session in the browser that
        asked; a copy of the cookie - another tab on another machine, or one
        lifted from a proxy log - stayed good until it expired. Bumping the
        generation the token carries makes every one of them stop verifying,
        which is also what "sign out everywhere" means.

        Needs the database like every other write. While it is down this
        raises, and the caller still clears the cookie it was asked to.
        """
        with self._lock:
            rows = db.query(
                "UPDATE users SET session_generation = session_generation + 1 "
                "WHERE username = %s RETURNING session_generation",
                (username,),
            )
            if not rows:
                return False
            self._after_write()
        db.audit("user.sessions_ended", actor=actor or username, subject=username, reason=why)
        return True

    def claim_first_admin(self, username: str, *, hashed: str, actor: str = "setup") -> bool:
        """Create the very first account, or report that someone else already did.

        Returns True if this call created it, False if the table was not empty.
        Never overwrites: "the first admin" is a thing that happens once.

        The obvious version - `if store.is_empty(): store.upsert(...)` - has two
        holes, and only one of them is obvious:

        * Between the check and the write, another request can do the same.
          Both see an empty table, both proceed.
        * `upsert` ends in ON CONFLICT DO UPDATE, so the second writer does not
          fail. It REPLACES the first one's password hash, and both requests
          answer 201 with a session. Whoever arrives second owns the account,
          and whoever arrived first is told they succeeded.

        So the check and the insert happen in one transaction, behind an
        advisory lock. The lock, not the transaction, is what makes it safe:
        under READ COMMITTED two transactions can both read an empty table and
        both insert, because neither sees the other's uncommitted row. The
        advisory lock serialises them so the second one reads the first's
        committed row and backs out. It is taken for the transaction, so it is
        released by commit or rollback with nothing to remember to unlock.
        """
        with self._lock:
            with db.transaction() as cur:
                cur.execute("SELECT pg_advisory_xact_lock(%s)", (_FIRST_ADMIN_LOCK,))
                cur.execute("SELECT 1 FROM users LIMIT 1")
                if cur.fetchone():
                    return False
                cur.execute(
                    "INSERT INTO users (username, password_hash, role) VALUES (%s, %s, %s)",
                    (username, hashed, ROLE_ADMIN),
                )
            self._after_write()
        db.audit("user.first_admin_created", actor=actor, subject=username)
        log.info("first admin %s created", username)
        return True

    def rehash_password(self, username: str, hashed: str) -> bool:
        """Replace a stored hash with a stronger one. Same password.

        Separate from set_password because the two are different events and
        the audit log should not conflate them: nobody changed their password
        here, the algorithm behind it did. A reader of the log who sees
        "password changed" for an account whose owner did nothing has been
        told something untrue.

        Returns False rather than raising when the row is not in the database,
        so the caller can treat it as "not upgradable" and move on.
        """
        try:
            with self._lock:
                rows = db.query(
                    "UPDATE users SET password_hash = %s, updated_at = now() "
                    "WHERE username = %s RETURNING username",
                    (hashed, username),
                )
                if not rows:
                    return False
                self._after_write()
        except Exception:
            log.warning("could not re-hash the password for %s", username, exc_info=True)
            return False
        db.audit("user.hash_upgraded", actor=username, subject=username)
        log.info("password hash upgraded for %s", username)
        return True

    def upsert(
        self,
        username: str,
        *,
        hashed: Optional[str] = None,
        role: Optional[str] = None,
        domains: Optional[Iterable[str]] = None,
        all_domains: Optional[bool] = None,
        side: Optional[str] = None,
        actor: Optional[str] = None,
        create_only: bool = False,
    ) -> UserRecord:
        """Create or amend a user. Only the fields given are touched.

        One transaction: the row and its grants move together, so a failure
        halfway cannot leave an account with somebody else's domains.

        `create_only` makes it an insert and nothing else: an account that
        already exists raises AccountExists instead of being amended. That is
        the account routes' create. As an upsert, two admins creating the same
        name at the same moment both passed the "already exists?" check, and
        the second one's ON CONFLICT DO UPDATE replaced the first one's
        password and grants while both were told they had made the account.
        The refusal is in the statement, so it holds whatever the caller
        checked beforehand.

        A change of role ends the account's sessions (its generation is bumped
        in the same statement): whoever holds the old cookie signed in as the
        old role, and a demotion that let an open admin tab carry on until it
        idled out would be a demotion in name only. A change of side does the
        same, for the same reason: the open tab is drawing the other half of
        the inventory.

        A network account keeps no domains and no every-server flag, whatever
        it is sent: its reach is its side. Nor does a side admin, whose reach
        is its side by role. An admin keeps SIDE_SERVERS, which means nothing
        for it and is what a later demotion starts from.

        A domain moderator on the network side is refused by the database (schema
        v12's users_role_side_check), not turned into something else here: a
        silent promotion to Network admin would hand the account the network
        viewers, and a silent demotion would take its devices away. The
        account routes refuse it with a 422 before it gets this far.
        """
        with self._lock:
            existing = None if create_only else self.record(username)
            new_role = role if role in ROLES else (existing.role if existing else ROLE_VIEWER)
            new_hash = hashed if hashed is not None else (existing.password if existing else "")
            if not new_hash:
                raise ValueError("a new user needs a password")
            new_side = (
                SIDE_SERVERS
                if new_role == ROLE_ADMIN
                else (
                    side
                    if side in SIDES
                    else (existing.side if existing else SIDE_SERVERS)
                )
            )
            # An admin's scope is unlimited by role, so the flag is always off
            # for one - kept on, it would come back as a grant of everything
            # the day the account was demoted. A side admin's is its side, by
            # role, and the same holds.
            no_grant = new_role in (ROLE_ADMIN, ROLE_SIDE_ADMIN)
            new_all = (
                False
                if no_grant or new_side == SIDE_NETWORK
                else (
                    bool(all_domains)
                    if all_domains is not None
                    else (bool(existing.all_domains) if existing else False)
                )
            )
            # An admin is not limited to a list, so it never keeps one: a
            # stored grant would come back if the account were demoted later.
            # Nor does an account granted every domain, for the same reason.
            new_domains = (
                []
                if no_grant or new_all or new_side == SIDE_NETWORK
                else (
                    [str(d) for d in domains]
                    if domains is not None
                    else (list(existing.domains) if existing else [])
                )
            )

            with db.transaction() as cur:
                if create_only:
                    cur.execute(
                        "INSERT INTO users (username, password_hash, role, all_domains, side) "
                        "VALUES (%s, %s, %s, %s, %s) ON CONFLICT (username) DO NOTHING "
                        "RETURNING username",
                        (username, new_hash, new_role, new_all, new_side),
                    )
                    if cur.fetchone() is None:
                        # Raising rolls the transaction back, so nothing of
                        # this attempt - not even the grants below - lands.
                        raise AccountExists(f"{username} already exists")
                else:
                    self._upsert_row(cur, username, new_hash, new_role, new_all, new_side,
                                     hashed is not None)
                cur.execute("DELETE FROM user_domains WHERE username = %s", (username,))
                for domain_id in dict.fromkeys(new_domains):
                    cur.execute(
                        "INSERT INTO user_domains (username, domain_id) VALUES (%s, %s) "
                        "ON CONFLICT DO NOTHING",
                        (username, domain_id),
                    )
            self._after_write()

        reach = SIDE_ALL if new_role == ROLE_ADMIN else new_side
        was = existing.reach if existing is not None else None
        db.audit(
            "user.created" if existing is None else "user.updated",
            actor=actor,
            subject=username,
            role=new_role,
            side=reach,
            # The change of side is worth finding in the log on its own: it is
            # what swaps which half of the inventory an account can see.
            **({"side_from": was} if was is not None and was != reach else {}),
            domains=new_domains,
            all_domains=new_all,
            password_changed=hashed is not None,
        )
        log.info(
            "user %s saved (role=%s, side=%s, domains=%s)",
            username,
            new_role,
            reach,
            "all" if new_all else len(new_domains),
        )
        return UserRecord(
            username=username,
            password=new_hash,
            role=new_role,
            domains=new_domains,
            all_domains=new_all,
            side=new_side,
        )

    @staticmethod
    def _upsert_row(cur, username: str, new_hash: str, new_role: str, new_all: bool,
                    new_side: str, password_given: bool) -> None:
        cur.execute(
            """
            INSERT INTO users (username, password_hash, role, all_domains, side)
            VALUES (%s, %s, %s, %s, %s)
            ON CONFLICT (username) DO UPDATE
               SET password_hash = EXCLUDED.password_hash,
                   role          = EXCLUDED.role,
                   all_domains   = EXCLUDED.all_domains,
                   side          = EXCLUDED.side,
                   updated_at    = now(),
                   -- An administrative reset IS a password change, so
                   -- it stamps - but only when a password was actually
                   -- supplied. This statement also runs for a role or
                   -- domain edit, which carries the existing hash
                   -- forward and must not claim the password moved.
                   password_changed_at = CASE
                       WHEN %s THEN now()
                       ELSE users.password_changed_at
                   END,
                   -- A new role, or a new side, ends the old one's sessions.
                   session_generation = CASE
                       WHEN users.role <> EXCLUDED.role OR users.side <> EXCLUDED.side
                       THEN users.session_generation + 1
                       ELSE users.session_generation
                   END
            """,
            (username, new_hash, new_role, new_all, new_side, password_given),
        )

    def rename(self, old: str, new: str, *, actor: Optional[str] = None) -> bool:
        """Change a username, keeping the account and its grants.

        `username` is this table's primary key, so this moves a key. The grant
        rows follow it through `ON UPDATE CASCADE` (db.py, schema v3) inside
        the same statement - doing it by hand would mean a window where the
        account exists under the new name and its domains still point at the
        old one.

        The session token carries the username, so every session this account
        had stops resolving the moment the row moves: `principal_for` looks the
        name up and finds nothing. That is the correct outcome and the caller
        is told, rather than it being left as a surprise for the person who
        gets signed out.

        Returns False if `old` does not exist. Raises ValueError if `new` is
        already taken - a collision must not silently merge two accounts.
        """
        with self._lock:
            if not self.record(old):
                return False
            if old != new and self.record(new):
                raise ValueError(f"{new} already exists")
            if old == new:
                return True
            db.execute("UPDATE users SET username = %s WHERE username = %s", (new, old))
            self._after_write()
        db.audit("user.renamed", actor=actor, subject=f"{old} -> {new}")
        log.info("user %s renamed to %s", old, new)
        return True

    def delete(self, username: str, *, actor: Optional[str] = None) -> bool:
        with self._lock:
            if not self.record(username):
                return False
            # user_domains cascades from the foreign key.
            db.execute("DELETE FROM users WHERE username = %s", (username,))
            self._after_write()
        db.audit("user.deleted", actor=actor, subject=username)
        log.info("user %s deleted", username)
        return True

    # -- migration -----------------------------------------------------------

    def import_legacy(self) -> int:
        """Import the pre-database users.json, once, if the table is empty.

        Returns how many accounts were imported. Does nothing if any account
        already exists, so it can never overwrite what is in the database.
        """
        if not self.legacy_path or not self.legacy_path.exists():
            return 0
        if not self.is_empty():
            return 0
        try:
            raw = json.loads(self.legacy_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as err:
            log.warning("could not read %s: %s", self.legacy_path, err)
            return 0
        users = raw.get("users") if isinstance(raw, dict) else None
        if not isinstance(users, dict) or not users:
            return 0

        imported = 0
        known: Optional[set[str]] = None
        for name, value in users.items():
            record = _coerce(name, value)
            if not record.password:
                continue
            try:
                # Grants are imported without the domains, then re-applied:
                # a legacy grant may name a domain that no longer exists, and
                # the foreign key would refuse the whole import for it.
                self.upsert(
                    name,
                    hashed=record.password,
                    role=record.role,
                    all_domains=record.all_domains,
                    actor="migration",
                )
                if record.domains:
                    if known is None:
                        # Once for the whole import: nothing here adds a domain.
                        known = {d for (d,) in db.query("SELECT id FROM domains")}
                    keep = [d for d in record.domains if d in known]
                    if keep:
                        self.upsert(name, role=record.role, domains=keep, actor="migration")
                imported += 1
            except Exception as err:
                log.error("could not import user %s: %s", name, err)
        if imported:
            log.info("imported %d account(s) from %s", imported, self.legacy_path.name)
            db.audit("users.imported", actor="migration", subject=None, count=imported)
        return imported

    def restore_from_mirror(self) -> int:
        """Load the JSON mirror back into an EMPTY users table.

        The mirror is normally write-only - it exists so the API can keep
        serving while Postgres is down, and reading it back routinely would
        make it a second source of truth with no locking. But it is also the
        only copy of the accounts if the cluster is lost, and a backup nothing
        can restore from is not a backup. So: one direction, one condition,
        and only when there is nothing to overwrite.

        This is what recovers an install whose database was replaced - a major
        version upgrade that leaves the old data directory behind, say.

        The mirror is remembered rather than re-read later, and that is not a
        micro-optimisation. Every account restored here is a write, every
        write rewrites the mirror from the table, and the table has no grants
        in it yet - so the second pass used to read a file this method had
        already emptied of the very thing it was looking for, and a recovered
        install came back with every domain_admin and viewer seeing nothing.
        """
        if not self.is_empty():
            return 0
        users = _mirrored_users()
        if not users:
            return 0
        self._restored_from = dict(users)
        restored = 0
        for name, value in users.items():
            record = _coerce(name, value)
            if not record.password:
                continue
            try:
                # The flag rides with the row, unlike the grants: it names no
                # domain, so it needs none to exist yet.
                self.upsert(
                    name,
                    hashed=record.password,
                    role=record.role,
                    all_domains=record.all_domains,
                    side=record.side,
                    actor="restore",
                )
                if record.session_generation:
                    # Sign-outs made before the loss stay made.
                    db.execute(
                        "UPDATE users SET session_generation = %s WHERE username = %s",
                        (record.session_generation, name),
                    )
                restored += 1
            except Exception as err:
                log.error("could not restore user %s: %s", name, err)
        # Grants are applied in a second pass: a grant can only name a domain
        # that exists, and the domains may be restored after this runs.
        if restored:
            log.warning("restored %d account(s) from the mirror", restored)
            db.audit("users.restored_from_mirror", actor="restore", subject=None, count=restored)
        return restored

    def restore_grants_from_mirror(self) -> int:
        """Re-apply the domain grants, once the domains exist again.

        Works from the copy `restore_from_mirror` took, when there is one:
        the file on disk has been rewritten from the restored table by then
        and no longer carries the grants. Falls back to the file for a call
        that did not follow a restore.
        """
        users, self._restored_from = self._restored_from, None
        if users is None:
            users = _mirrored_users()
        if not isinstance(users, dict):
            return 0
        try:
            known = {d for (d,) in db.query("SELECT id FROM domains")}
        except Exception as err:
            # Postgres is down. This runs at startup, and it used to be the one
            # restore that did not survive that: the API crashed on start and
            # Docker restart-looped it, so degraded mode - which exists for
            # exactly this outage - never got the chance. There is nothing to
            # grant into anyway; the reconnection runs this again.
            log.warning("grants not restored, the database is unavailable: %s", err)
            return 0
        applied = 0
        for name, value in users.items():
            record = _coerce(name, value)
            keep = [d for d in record.domains if d in known]
            current = self.record(name)
            if not current or not keep or current.domains:
                continue
            try:
                self.upsert(name, role=current.role, domains=keep, actor="restore")
                applied += 1
            except Exception as err:
                log.error("could not restore grants for %s: %s", name, err)
        return applied


def warn_about_env_credentials() -> None:
    """Say loudly that the old environment variables are no longer read."""
    stale = [n for n in ("UNIDASH_USERS", "UNIDASH_ADMIN_USER", "UNIDASH_ADMIN_PASSWORD")
             if os.getenv(n, "").strip()]
    if stale:
        log.warning(
            "%s %s set but IGNORED: accounts live in PostgreSQL now. "
            "Create the first admin from the dashboard's setup screen, or with "
            "`python -m app.users create-admin <username>`.",
            ", ".join(stale),
            "is" if len(stale) == 1 else "are",
        )


def _cli() -> int:
    """`python -m app.users create-admin <username>` - the lock-out escape hatch."""
    import getpass
    import sys

    from .auth import MIN_PASSWORD_LENGTH, config, hash_password, restore_accounts

    if len(sys.argv) < 3 or sys.argv[1] != "create-admin":
        print("usage: python -m app.users create-admin <username>", file=sys.stderr)
        return 2
    username = sys.argv[2].strip()
    if not username or any(c in username for c in ("|", ":")):
        print("a username may not be empty or contain '|' or ':'", file=sys.stderr)
        return 2

    if not db.ensure_schema():
        print(f"cannot reach the database: {db.last_error}", file=sys.stderr)
        return 1
    # Refill an empty table from the mirror BEFORE creating anybody. Importing
    # app.auth used to do this as a side effect; it no longer touches the
    # database at import, so it is asked for here. Without it, the escape
    # hatch run against a cluster that came back empty would create one admin
    # into the empty table - and the API's own restore, guarded on an empty
    # table, would then never bring the other accounts back.
    restore_accounts(config)

    store = UserStore()
    if store.record(username):
        print(f"{username} already exists; this command only creates.", file=sys.stderr)
        return 1

    # rstrip("\r"): piped from a Windows shell, each line arrives with a
    # carriage return that getpass keeps - and it became part of the password.
    password = getpass.getpass("password: ").rstrip("\r")
    if len(password) < MIN_PASSWORD_LENGTH:
        print(f"password must be at least {MIN_PASSWORD_LENGTH} characters", file=sys.stderr)
        return 2
    if password != getpass.getpass("again: ").rstrip("\r"):
        print("passwords did not match", file=sys.stderr)
        return 2

    store.upsert(username, hashed=hash_password(password), role=ROLE_ADMIN, actor="cli")
    print(f"admin {username} created")
    return 0


if __name__ == "__main__":
    raise SystemExit(_cli())
