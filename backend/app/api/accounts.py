"""Accounts, roles and grants - and who may manage whom.

Four roles, and the whole of the difference between them:

  admin         the super admin: sees every server and every network device
                and changes anything, including these accounts, the domain
                list, the machines nobody has filed, and the admin pages
  side_admin    the admin of ONE side, shown as "Server admin" or "Network
                admin": everything the super admin may do to that side's
                rows, the domain list if its side has one, and the accounts
                of its side below it - never a super admin, another side
                admin, or anything on the other side
  domain_admin  sees AND changes the servers in the domains it was granted,
                and nothing else - not other domains, not the unfiled
                machines, not the domain list; manages the viewers inside
                its own domains
  viewer        sees the servers in its domains and changes nothing except
                its own password

Either scoped role may instead be granted EVERY server (`all_domains`): the
whole fleet, present and future, unfiled machines included - without the
domain list or the admin routes.

And every account below an admin has a side (users.py). Everything above is
the servers side. A network account is a Network admin or a viewer, with no
domains: it sees (and as an admin changes) every network device, so a grant
sent for one is refused rather than stored, and a domain moderator there is
refused outright - a domain moderator is a list of domains. Who makes whom:

  super admin     anyone, on either side
  Server admin    Domain moderators and Viewers on the servers side
  Network admin   Viewers on the network side
  Domain moderator    Viewers inside its own domains

Only a super admin makes, changes or deletes a super admin or a side admin.

The middle role is enforced in two halves that must both hold: the gate
(`require_inventory_write`) says the caller may change something, and
`_guard_domain` on each server route (servers.py) says whether it may change
THIS. Here the same shape governs the accounts: `require_user_admin` says the
caller may manage accounts, and `_may_manage` says whether it may manage this
one.

WHAT THIS DOES NOT COVER, said plainly: Prometheus and Alertmanager are
proxied by nginx at /prom and /alertmanager, beside this API rather than
through it. Those two paths are gated to super admins by nginx's auth_request
(session.verify_admin); the roles here govern the inventory, and therefore
everything the dashboard draws.
"""

from __future__ import annotations

import re
import threading
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field, field_validator

from .. import auth, passwords
from ..auth import Principal, require_user_admin, username_of
from ..domains import DomainStore
from ..text import clean_text
from ..users import (
    MANAGED_BY_SIDE_ADMIN,
    ROLE_ADMIN,
    ROLE_SIDE_ADMIN,
    ROLE_VIEWER,
    ROLES,
    ROLES_ON_SIDE,
    SIDE_ALL,
    SIDE_BOTH,
    SIDE_NETWORK,
    SIDE_SERVERS,
    SIDES,
    AccountExists,
    role_label,
)
from .deps import get_domains

router = APIRouter()


class UserCreate(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=auth.MIN_PASSWORD_LENGTH, max_length=passwords.MAX_LENGTH)
    role: str = ROLE_VIEWER
    domains: list[str] = []
    #: Every server, present and future, instead of the list. The two are
    #: exclusive: with this set the list is ignored, and the record keeps none.
    all_domains: bool = False
    #: "servers" (the default, and what every account was before sides) or
    #: "network". Ignored for an admin, like `domains`: an admin is on both.
    side: Optional[str] = Field(default=None, max_length=16)

    @field_validator("password")
    @classmethod
    def _policy(cls, v: str) -> str:
        return passwords.check(v)

    @field_validator("username")
    @classmethod
    def _clean_username(cls, v: str) -> str:
        # A NUL byte here reached PostgreSQL, which refuses it from inside the
        # query - so any signed-in admin could 500 this route with a
        # two-character username.
        return clean_text(v, field="username")


class UserUpdate(BaseModel):
    #: A new name for the account. Renaming moves this table's primary key, so
    #: the grants follow through ON UPDATE CASCADE (db.py, schema v3) and every
    #: session the account had stops resolving - the token carries the name.
    username: Optional[str] = Field(default=None, min_length=1, max_length=64)
    password: Optional[str] = Field(
        default=None, min_length=auth.MIN_PASSWORD_LENGTH, max_length=passwords.MAX_LENGTH
    )
    role: Optional[str] = None
    domains: Optional[list[str]] = None
    all_domains: Optional[bool] = None
    #: Move the account to the other side. Moving to network drops its
    #: domains; moving to servers needs a grant, as creating one there does.
    side: Optional[str] = Field(default=None, max_length=16)

    @field_validator("password")
    @classmethod
    def _policy(cls, v):
        # Optional: "no new password" is None and must stay None rather than
        # being run through a rule that would reject the empty case.
        return v if v is None else passwords.check(v)


def _check_username(name: str) -> str:
    name = name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="A username is required")
    bad = [c for c in auth._FORBIDDEN_IN_USERNAME if c in name]
    if bad:
        raise HTTPException(
            status_code=422,
            detail=f"A username may not contain {' or '.join(repr(c) for c in bad)}",
        )
    # Every account is named firstname.lastname. Case is folded so "Mihir.Sharma"
    # and "mihir.sharma" cannot become two accounts. Accounts made before this
    # rule still sign in; only creating or renaming one is held to it.
    name = name.lower()
    if not _USERNAME_SHAPE.fullmatch(name):
        raise HTTPException(
            status_code=422,
            detail="A username must be firstname.lastname, e.g. john.smith",
        )
    return name


#: Letters, with a hyphen allowed inside either part (anne-marie.smith).
_USERNAME_SHAPE = re.compile(r"[a-z]+(?:-[a-z]+)*\.[a-z]+(?:-[a-z]+)*")


def _check_role(role: str) -> str:
    if role not in ROLES:
        raise HTTPException(status_code=422, detail=f"role must be one of {', '.join(ROLES)}")
    return role


def _check_side(side: Optional[str], role: str) -> str:
    """The side to store: SIDE_SERVERS when none is named, and for an admin.

    "all" is what an admin is reported as, so it is accepted back for one and
    refused for anyone else - an account below an admin is on one side.
    """
    if side is None or (role == ROLE_ADMIN and side in (*SIDES, SIDE_ALL)):
        return SIDE_SERVERS
    if side not in SIDES:
        raise HTTPException(status_code=422, detail="side must be servers, network or both")
    return side


def _check_role_on_side(role: str, side: str) -> None:
    """Refuse a role its side does not have: a domain moderator on the network side.

    422, like an unknown role: this is not a matter of who is asking - the
    super admin is refused it too - but of an account that cannot exist. A
    domain moderator is a list of domains, the network side has none, and that
    side's admin is the Network admin (`side_admin`). The database refuses it
    as well (schema v12), and this is what says so in words rather than as a
    500 from a constraint.
    """
    if role != ROLE_ADMIN and role not in ROLES_ON_SIDE[side]:
        if side == SIDE_BOTH:
            raise HTTPException(status_code=422, detail="Only a viewer can be on both sides.")
        raise HTTPException(
            status_code=422,
            detail="A network account is a Network admin or a Viewer; domain moderators are for servers.",
        )


def _refuse_network_grants(domains: Optional[list[str]], all_domains: Optional[bool]) -> None:
    """A network account has no domains. Say so, rather than dropping the grant.

    400, not a silent drop: a caller that sent domains for a network account
    believes it is limiting the account to them, and it is not - it sees
    every network device whatever it was sent.
    """
    if domains or all_domains:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="A network account has no domains: it sees every network device. "
            "Send no domains and no all_domains for it.",
        )


def _check_domains(domains: list[str], ds: DomainStore) -> list[str]:
    known = ds.ids()
    unknown = [d for d in domains if d not in known]
    if unknown:
        raise HTTPException(status_code=422, detail=f"unknown domain(s): {', '.join(unknown)}")
    return list(dict.fromkeys(domains))


def _guard_grants(role: str, domains: list[str], all_domains: bool) -> list[str]:
    """A scoped account with no domains is an account that can do nothing.

    It is not dangerous - it can reach no server - but it is indistinguishable
    from a working account until someone tries to use it, which is the kind of
    thing people spend an afternoon on. Refusing it at the point it is created
    costs one error message and saves that afternoon.

    This used to be the rule for a domain moderator only: a viewer with no domain
    was allowed, as a deliberate super-admin act that made an account seeing
    nothing until somebody filed it somewhere. Nobody used it for that; they
    hit it by forgetting the boxes. So it is refused for every scoped role now,
    and "every server" is the way to make an account that sees everything.

    Not a side admin's: like the super admin it is not scoped by a grant, and
    it keeps none (users.py) - its reach is its side.
    """
    if role in (ROLE_ADMIN, ROLE_SIDE_ADMIN):
        return []
    if not domains and not all_domains:
        raise HTTPException(
            status_code=422,
            detail="Choose at least one domain, or every server, or the account can reach nothing.",
        )
    # Every server is not a list, and the two cannot be held at once: the
    # record keeps no list under the flag (users.py), so a list sent with it
    # would vanish silently. Dropped here instead, on purpose and in the open.
    return [] if all_domains else domains


def _may_manage(actor: Principal | None, target) -> bool:
    """May `actor` change this existing account?

    A super admin reaches everyone. A side admin reaches the accounts of its
    own side below it - on the servers side the domain moderators and viewers,
    whatever they hold, since it holds every server; on the network side the
    viewers - and never a super admin, another side admin (itself included:
    its own password is /api/auth/password's), or an account on the other
    side. A domain moderator reaches VIEWERS, and only those whose grants sit
    entirely inside its own - a viewer shared with another domain is not this
    domain moderator's to re-point or delete.
    """
    if actor is None:
        return True  # anonymous-writes mode; see require_user_admin
    if actor.is_admin:
        return True
    if actor.is_side_admin:
        return (
            getattr(target, "side", SIDE_SERVERS) == actor.side
            and getattr(target, "role", None) in MANAGED_BY_SIDE_ADMIN[actor.side]
        )
    if not actor.is_domain_admin or actor.on_network:
        return False
    if getattr(target, "role", None) != ROLE_VIEWER:
        return False
    # Network accounts are a super admin's. A domain moderator's reach is the
    # viewers in its domains, and a network viewer is in none.
    if getattr(target, "side", SIDE_SERVERS) != SIDE_SERVERS:
        return False
    # A viewer granted everything is only within reach of a domain moderator
    # granted everything - anyone narrower would be managing an account that
    # sees more than they do.
    if getattr(target, "all_domains", False):
        return bool(actor.all_domains)
    held = set(getattr(target, "domains", []) or [])
    if not held:
        return False
    return actor.all_domains or held <= set(actor.domains)


def _guard_manages(actor: Principal | None, target, doing: str) -> None:
    """404 for an account this caller cannot see, 403 for one it merely cannot change.

    The split matters: answering 403 for every refusal would tell a domain
    admin that a username exists, which is a list of accounts it is not
    supposed to have.
    """
    if _may_manage(actor, target):
        return
    if actor is not None and actor.is_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"You may not {doing} this account",
        )
    raise HTTPException(status_code=404, detail="user not found")


def _guard_creates(
    actor: Principal | None,
    role: str,
    domains: list[str],
    all_domains: bool = False,
    side: str = SIDE_SERVERS,
) -> None:
    """May `actor` create an account with this role and these grants?

    A domain moderator creates viewers, inside its own domains. One that holds
    every server may hand on every server; one that holds a list may hand on
    only from that list, and never "everything" - which would be a viewer it
    could not then manage, and a grant wider than its own. A network account
    of any role is a super admin's or the Network admin's to make.

    A side admin creates on its own side the roles below it (users.
    MANAGED_BY_SIDE_ADMIN), with any grant there is: the Server admin holds
    every server, so every domain and "every server" are its to hand on,
    and the network side has no grant to hand on. A super admin or a side
    admin is the super admin's alone to make - otherwise a side admin could
    make its peer, or an account above itself, and the ladder the owner drew
    would have a way up it.
    """
    if actor is None or actor.is_admin:
        return
    if actor.is_side_admin:
        mine = role_label(ROLE_SIDE_ADMIN, actor.side)
        if side != actor.side:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"A {mine} makes accounts on the {actor.side} side only.",
            )
        if role not in MANAGED_BY_SIDE_ADMIN[actor.side]:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only a super admin can make a super admin, a Server admin or a Network admin.",
            )
        return
    if not actor.is_domain_admin or actor.on_network:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="This account cannot create accounts"
        )
    if side != SIDE_SERVERS:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only a super admin or a Network admin can make a network account.",
        )
    if role != ROLE_VIEWER:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="A domain moderator can only create viewers.",
        )
    if all_domains:
        if actor.all_domains:
            return
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only an account that holds every server can grant every server.",
        )
    wanted = set(domains)
    if not wanted:
        raise HTTPException(status_code=422, detail="Choose at least one domain.")
    if actor.all_domains:
        return
    outside = sorted(wanted - set(actor.domains))
    if outside:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"You do not hold {', '.join(outside)}",
        )


#: One account change at a time. The last-admin guard reads the admin list
#: and the write happens after it; two admins demoting each other at the
#: same moment could each see the other still there and both succeed,
#: leaving no admin at all. The API runs one worker on purpose, so a process
#: lock makes check-then-write one step.
_ACCOUNT_CHANGES = threading.Lock()


def _guard_last_admin(username: str, *, becoming_viewer: bool) -> None:
    """Refuse the change that would leave nobody able to make changes.

    Deleting or demoting the only admin locks the installation into a state
    no one can undo from the dashboard - the fix would be running
    `python -m app.users create-admin` on the server.
    """
    admins = auth.config.store.admins()
    if username in admins and len(admins) == 1 and becoming_viewer:
        raise HTTPException(
            status_code=409,
            detail="This is the only admin. Promote another account first, or nobody can manage this install.",
        )


@router.get("/api/users")
def list_users(actor: Principal | None = Depends(require_user_admin)):
    """The accounts this caller manages, without password hashes.

    A super admin sees every account. A domain moderator sees the viewers inside
    its own domains and nothing else - not other domain moderators, not the super
    admins, and not a viewer granted more than it holds. Filtered here rather
    than in the dashboard: a list that arrives and is then hidden has still
    arrived.
    """
    store = auth.config.store
    rows = sorted(store.records().values(), key=lambda r: r.username)
    if actor is not None and not actor.is_admin:
        rows = [r for r in rows if _may_manage(actor, r) or r.username == actor.username]
    return [rec.public() for rec in rows]


@router.post("/api/users", status_code=status.HTTP_201_CREATED)
def create_user(
    payload: UserCreate,
    ds: DomainStore = Depends(get_domains),
    _: Principal | None = Depends(require_user_admin),
):
    name = _check_username(payload.username)
    role = _check_role(payload.role)
    # A side admin that names no side means its own: it has only the one to
    # make accounts on, and "servers" by default would refuse a Network admin
    # its own viewer for leaving out the obvious.
    asked = payload.side
    if asked is None and _ is not None and _.is_side_admin:
        asked = _.side
    side = _check_side(asked, role)
    _check_role_on_side(role, side)
    if auth.config.store.record(name):
        raise HTTPException(status_code=409, detail=f"{name} already exists")
    if side == SIDE_NETWORK:
        _refuse_network_grants(payload.domains, payload.all_domains)
        every, domains = False, []
    elif role in (ROLE_ADMIN, ROLE_SIDE_ADMIN):
        # Reach by role: whatever grant was sent is not kept (users.py), as it
        # never was for an admin.
        every, domains = False, []
    else:
        every = bool(payload.all_domains)
        domains = _guard_grants(role, _check_domains(payload.domains, ds), every)
    # Checked after the domains are validated, so "you do not hold that domain"
    # cannot be confused with "that domain does not exist".
    _guard_creates(_, role, domains, every, side)
    # Hashed before the lock: argon2 is the slow part, and holding the lock
    # through it would queue every other account change behind it.
    hashed = auth.hash_password(payload.password)
    # Insert-only, under the account-changes lock. The check above answers
    # the common case quickly; this is what makes two simultaneous creates of
    # one name a 201 and a 409, rather than two 201s with the second one's
    # password quietly replacing the first's.
    with _ACCOUNT_CHANGES:
        try:
            record = auth.config.store.upsert(
                name,
                hashed=hashed,
                role=role,
                domains=domains,
                all_domains=every,
                side=side,
                actor=username_of(_),
                create_only=True,
            )
        except AccountExists as exc:
            raise HTTPException(status_code=409, detail=f"{name} already exists") from exc
    return record.public()


@router.patch("/api/users/{username}")
def update_user(
    username: str,
    payload: UserUpdate,
    ds: DomainStore = Depends(get_domains),
    actor: Principal | None = Depends(require_user_admin),
):
    """Change a name, a role, the granted domains, or set a new password.

    An admin setting someone else's password does NOT need to know the old
    one - that is the point of an administrative reset. Changing your own
    still goes through /api/auth/password, which does.

    A domain moderator reaches only the viewers inside its own domains, and may
    not change a role: promoting is how a scoped account would escape its
    scope, so it belongs to a super admin. Nor a side, for the same reason.
    A side admin reaches the accounts of its side below it, and may move one
    between those roles - never up to its own or the super admin's, and
    never to the other side.

    Moving an account to the network side drops its domains - a network
    account has none - and moving it to servers needs a grant, exactly as
    creating one there does. Either move signs the account out everywhere,
    as a change of role does: the open tab is drawing the other half.
    """
    with _ACCOUNT_CHANGES:
        return _update_user(username, payload, ds, actor)


def _update_user(username: str, payload: UserUpdate, ds: DomainStore, actor: Principal | None) -> dict:
    store = auth.config.store
    existing = store.record(username)
    if not existing:
        raise HTTPException(status_code=404, detail="user not found")
    _guard_manages(actor, existing, "change")

    # A rename that cannot happen is refused BEFORE anything is saved. It
    # used to be tried last, after the role and password were already
    # written, so the caller was told "conflict" about a change that had
    # half happened.
    new_name = payload.username.strip() if payload.username else ""
    if new_name and new_name != username:
        new_name = _check_username(new_name)
        if store.record(new_name):
            raise HTTPException(status_code=409, detail=f"{new_name} already exists")

    role = _check_role(payload.role) if payload.role is not None else existing.role
    # A side admin may move an account between the roles below it on its own
    # side - a Server admin making its viewer a domain moderator, say - because it
    # could delete the one and create the other anyway. `_may_manage` has
    # already said the account is one of those, and `_guard_creates` below
    # says whether the result is. A domain moderator may not: promoting is how a
    # scoped account would escape its scope.
    if role != existing.role and actor is not None and not actor.is_admin and not actor.is_side_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only a super admin or a side admin can change a role.",
        )
    _guard_last_admin(username, becoming_viewer=role != ROLE_ADMIN)

    if payload.side is not None:
        side = _check_side(payload.side, role)
    else:
        side = SIDE_SERVERS if role == ROLE_ADMIN else existing.side
    if role != ROLE_ADMIN and side != existing.side and actor is not None and not actor.is_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only a super admin can move an account to the other side.",
        )
    _check_role_on_side(role, side)

    if role == ROLE_ADMIN:
        domains, every = [], False
    elif side == SIDE_NETWORK:
        _refuse_network_grants(payload.domains, payload.all_domains)
        domains, every = [], False
    elif role == ROLE_SIDE_ADMIN:
        # The Server admin holds every server by role and keeps no grant.
        domains, every = [], False
    else:
        every = payload.all_domains if payload.all_domains is not None else existing.all_domains
        if payload.domains is not None:
            domains = _check_domains(payload.domains, ds)
        elif payload.all_domains is not None:
            # Switching the flag is a decision about the whole grant. Off, the
            # old list does not come back - it was cleared when the flag went
            # on (users.py) - so the caller must say which domains they mean.
            domains = []
        else:
            domains = list(existing.domains)
    # Checked after the branch, so promoting someone to domain moderator without
    # also granting them a domain is refused just as creating one that way is.
    # A network account needs no grant; its side is its reach.
    if side != SIDE_NETWORK:
        domains = _guard_grants(role, domains, every)
    # And the result must still be an account this caller could have created:
    # without this a domain moderator could move its viewer into somebody else's
    # domain, or strip its last one and leave an account only a super admin
    # was supposed to be able to make.
    if actor is not None and not actor.is_admin:
        _guard_creates(actor, role, domains, every, side)

    hashed = auth.hash_password(payload.password) if payload.password else None
    record = store.upsert(
        username,
        hashed=hashed,
        role=role,
        domains=domains,
        all_domains=every,
        side=side,
        actor=username_of(actor),
    )

    renamed = False
    if new_name and new_name != username:
        try:
            store.rename(username, new_name, actor=username_of(actor))
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        renamed = True
        record = store.record(new_name) or record

    # Each of these ends every session the account had, for different
    # reasons: a password change re-fingerprints the token epoch, a role or
    # side change bumps the session generation (UserStore.upsert), and a
    # rename moves the name the token carries. Said explicitly rather than
    # left for the person who gets signed out to work out.
    return {
        **record.public(),
        "sessions_ended": bool(payload.password) or renamed or role != existing.role
        or record.reach != existing.reach,
        "renamed": renamed,
    }


@router.delete("/api/users/{username}", status_code=status.HTTP_204_NO_CONTENT)
def delete_user(username: str, actor: Principal | None = Depends(require_user_admin)):
    if actor and actor.username == username:
        raise HTTPException(status_code=409, detail="You cannot delete the account you are signed in as")
    with _ACCOUNT_CHANGES:
        existing = auth.config.store.record(username)
        if not existing:
            raise HTTPException(status_code=404, detail="user not found")
        _guard_manages(actor, existing, "delete")
        _guard_last_admin(username, becoming_viewer=True)
        if not auth.config.store.delete(username, actor=username_of(actor)):
            raise HTTPException(status_code=404, detail="user not found")
