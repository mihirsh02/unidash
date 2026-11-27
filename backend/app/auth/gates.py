"""Who is asking, and what they may see and do: the Principal and the gates.

* **Reads need a session too, by default.** Once accounts exist, a signed-out
  visitor sees the sign-in page and nothing else - the owner's decision, after
  a review showed that redacting an anonymous view is a list of labels to get
  around. ``UNIDASH_PROTECT_READS=0`` reopens the redacted anonymous view for
  an install that wants a wall display without an account.

* **Auth turns itself on when users exist - and with no users, writes are
  refused.** A checkout with nothing configured answers every write with 503
  and a message naming the two ways out: configure a user, or set
  ``UNIDASH_ALLOW_ANONYMOUS_WRITES=1`` to say, explicitly, that this instance
  is a local one and open writes are intended.

Every gate takes a username and returns a username or a Principal, so each can
be called directly in a test as well as through dependency injection.
"""

from __future__ import annotations

import secrets
from dataclasses import dataclass
from typing import Callable, Optional

from fastapi import Depends, HTTPException, Request, status

from ..users import (
    ROLE_ADMIN,
    ROLE_DOMAIN_ADMIN,
    ROLE_SIDE_ADMIN,
    SIDE_ALL,
    SIDE_BOTH,
    SIDE_NETWORK,
    SIDE_SERVERS,
    UserRecord,
)
from .configuration import current as _config
from .sessions import current_user
from .throttle import check_not_throttled, record_failure


@dataclass(frozen=True)
class Principal:
    """Who is making the request, and what they are allowed to see.

    `domains` is meaningful only for a viewer. An admin's scope is "all", and
    that is expressed as `None` from `scope()` rather than as a list that
    happens to contain everything - a list would silently narrow the moment a
    new domain was created.

    A side admin is not `scope() is None` either, and that is the point of it:
    None opens both sides, and a side admin has one. On the servers side it
    holds every server by role, so it is built with `all_domains` set - every
    check that asks "granted every server?" then answers for it exactly as it
    answers for an account granted every server, and the checks that ask
    about its side (`admin_of`) are the only new ones.
    """

    username: str
    role: str
    domains: tuple[str, ...]
    #: Granted every server: every domain, present and future, and the
    #: machines nobody has filed in one yet. Not the same as being an admin:
    #: this widens what the account can SEE (and, for a domain moderator, change)
    #: to the whole fleet, and nothing else - not the accounts, not the domain
    #: list, not the admin routes. It exists for exactly the account that
    #: should watch everything and touch none of that.
    all_domains: bool = False
    #: Which half of the inventory: SIDE_SERVERS, SIDE_NETWORK, or SIDE_ALL
    #: for an admin (principal_for). A Principal built by hand without one is
    #: a servers account, which is what every account was before sides.
    side: str = SIDE_SERVERS

    def __post_init__(self) -> None:
        # A side admin's reach is its side, by role, whatever it was built
        # with: every server on the servers side (so `all_domains`), and no
        # domain at all on the network side. Settled here rather than only in
        # `principal_for`, so a Principal built by hand - in a test, or by the
        # next caller that builds one - cannot come out narrower or wider.
        if self.role == ROLE_SIDE_ADMIN:
            object.__setattr__(self, "domains", ())
            object.__setattr__(self, "all_domains", self.side == SIDE_SERVERS)

    @property
    def is_admin(self) -> bool:
        """Global admin: both sides. A side or domain moderator is not one - see users.py."""
        return self.role == ROLE_ADMIN

    @property
    def is_side_admin(self) -> bool:
        """A Server admin or a Network admin: everything on `side`, nothing off it."""
        return self.role == ROLE_SIDE_ADMIN

    def admin_of(self, side: str) -> bool:
        """Is this the admin of `side` - the super admin, or that side's admin?

        The question every check that used to say "is admin" asks now when
        what it guards belongs to one side: the domain list (servers), a
        domain's maintenance window (servers), enrolment codes (servers), an
        agent key (the row's side). Whatever belongs to neither side - the
        audit log, the stack's settings, Prometheus itself - stays `is_admin`.
        """
        return self.is_admin or (self.is_side_admin and self.side == side)

    @property
    def manages_accounts(self) -> bool:
        """May manage SOME accounts: `accounts._may_manage` decides which.

        The super admin; a side admin, for the accounts of its side below it;
        a domain moderator, for the viewers inside its domains.
        """
        return self.is_admin or self.is_side_admin or (self.is_domain_admin and not self.on_network)

    @property
    def on_network(self) -> bool:
        """A network account: every network device, and nothing else."""
        return not self.is_admin and self.side == SIDE_NETWORK

    @property
    def reach(self) -> str:
        """The side as the API reports it: SIDE_ALL for an admin."""
        return SIDE_ALL if self.is_admin else self.side

    @property
    def sees_every_domain(self) -> bool:
        """Is every server in scope, filed or not?

        True for an admin by role, for the Server admin by role (which
        `__post_init__` expresses as `all_domains`), and for anyone granted
        every server. Not the same as `scope() is None`, which is reserved
        for the admin - the routes that test for None also open the accounts
        and the admin pages, which this grant does not. Never for a network
        account, which holds no domain at all.
        """
        return self.is_admin or (self.all_domains and not self.on_network)

    @property
    def is_domain_admin(self) -> bool:
        return self.role == ROLE_DOMAIN_ADMIN

    @property
    def can_write(self) -> bool:
        """May change some servers. `may_change` decides which."""
        return self.role in (ROLE_ADMIN, ROLE_SIDE_ADMIN, ROLE_DOMAIN_ADMIN)

    def scope(self) -> Optional[set[str]]:
        """Domain ids this principal may see, or None meaning every domain.

        `None` is only ever the GLOBAL admin. A domain moderator gets a set, the
        same as a viewer: those two differ in what they may DO to what they can
        see, never in what they can see.
        """
        return None if self.is_admin else set(self.domains)


def username_of(principal: Optional[Principal]) -> Optional[str]:
    """Who to name in the audit log: the principal's username, or None."""
    return principal.username if principal else None


def principal_for(username: Optional[str]) -> Optional[Principal]:
    """Look a username up into a Principal, or None if it is not a user."""
    if not username:
        return None
    record: UserRecord | None = _config().store.record(username)
    if record is None:
        return None
    return Principal(
        username=record.username,
        role=record.role,
        domains=tuple(record.domains),
        all_domains=bool(record.all_domains),
        side=record.reach,
    )


def current_principal(user: Optional[str] = Depends(current_user)) -> Optional[Principal]:
    """The signed-in principal, or None. Never raises - reads may be anonymous."""
    return principal_for(user)


def require_signed_in(user: Optional[str] = Depends(current_user)) -> Optional[str]:
    """Any authenticated user, whatever their role.

    For the things a viewer must still be able to do for themselves - change
    their own password, export a report for a machine they can already see.
    Takes and returns a username, like the other gates, so it can be called
    directly in a test rather than only through dependency injection.
    """
    if _no_accounts_yet():
        return None
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Sign in to continue")
    return user


def require_principal(user: Optional[str] = Depends(current_user)) -> Optional[Principal]:
    """Any signed-in account, as its Principal - for the reads scoped to it.

    `require_signed_in` plus `current_principal` is not the same thing: the
    second returns None for a session whose account has just been deleted,
    and on a route that reads None as the anonymous-writes mode's "sees
    everything" that was a deleted account seeing the whole fleet. Here None
    means only that mode (no accounts, and open writes set on purpose); a
    missing or orphaned session is 401, as at every other gate.
    """
    return _gate(
        user,
        allowed=lambda _p: True,
        signed_out="Sign in to continue",
        forbidden="",
    )


def _no_accounts_yet() -> bool:
    """True in the explicit anonymous-writes mode; 503 with no accounts otherwise.

    False - carry on and check the session - once any account exists.
    """
    config = _config()
    if config.enabled:
        return False
    if config.allow_anonymous_writes:
        return True
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail=(
            "This server has no accounts yet. Open the dashboard to create the first admin, or run `python -m app.users create-admin <username>`."
        ),
    )


def _gate(
    user: Optional[str],
    *,
    allowed: Callable[[Principal], bool],
    signed_out: str,
    forbidden: str,
) -> Optional[Principal]:
    """The one shape every role gate has, so the gates cannot drift apart.

    No accounts: 503, or None in anonymous-writes mode. No session: 401 with
    `signed_out`. A session whose account is gone: 401 - None here used to
    mean the same as the anonymous-writes mode and passed every gate, so an
    unknown user is refused instead. The wrong role: 403 with `forbidden`,
    because signing in again will not help. Otherwise the Principal.
    """
    if _no_accounts_yet():
        return None
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=signed_out)
    principal = principal_for(user)
    if principal is None:
        # A valid session whose account is gone - deleted between the token
        # check and this lookup.
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="This session's account no longer exists. Sign in again.",
        )
    if not allowed(principal):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=forbidden)
    return principal


def require_admin(user: Optional[str] = Depends(current_user)) -> Optional[Principal]:
    """Gate for what is the super admin's alone: what belongs to neither side.

    The audit log, the stack's settings and health pages, the digest's
    send-now, the client-error log. None of it is about one side's machines,
    so a side admin - the admin of half of them - is refused it as a domain
    admin and a viewer are. A 403 rather than a 401, because signing in again
    will not help - the account simply does not have the role.
    """
    return _gate(
        user,
        allowed=lambda p: p.is_admin,
        signed_out="Sign in to change the inventory",
        forbidden="This account can view its domains but cannot change anything",
    )


def require_servers_admin(user: Optional[str] = Depends(current_user)) -> Optional[Principal]:
    """Gate for what belongs to the servers side as a whole: the super admin
    or the Server admin.

    The domain list, a network scan for exporters, enrolment codes for server
    agents. None of these is "change this server", so none can be scoped to
    a domain and none is given to a domain moderator - but each belongs wholly to
    the servers side, which is exactly the Server admin's reach, and nothing
    in it reaches a network device (see each route for how that is made to
    hold). A Network admin is refused: its side has no domains, no exporters
    to scan for and no agents.
    """
    return _gate(
        user,
        allowed=lambda p: p.admin_of(SIDE_SERVERS),
        signed_out="Sign in to change the inventory",
        forbidden="Only a super admin or a Server admin can do this",
    )


def require_write(user: Optional[str] = Depends(current_user)) -> Optional[str]:
    """Gate for the fleet-wide actions on the servers side: scanning a
    network, the domain list. `require_servers_admin`, as a username.

    Global-admin-only until the Server admin existed, and still never a
    domain moderator's: a network scan reaches addresses that belong to no domain
    yet, and the domain list is what every grant is made against. Neither
    can be scoped to a domain. Both can be scoped to the servers side, and
    the Server admin holds all of it.
    """
    return username_of(require_servers_admin(user))


def require_user_admin(
    user: Optional[str] = Depends(current_user),
) -> Optional[Principal]:
    """Gate for the account routes: a super admin, a side admin, or an admin
    of some domain.

    Passing this says the caller manages SOME accounts. Which ones is the
    route's question, answered by `accounts._may_manage` - a domain moderator
    reaches only the viewers inside its own domains, a side admin the
    accounts of its side below it, and a super admin reaches everyone.
    Exactly the same two-halves shape as the inventory gate, and for the same
    reason: a gate that also decided scope would have to know about every
    route, and a route that also decided the role would drift.

    A network viewer manages nobody, and nor would a network domain moderator if
    one were left (schema v12 turned them all into Network admins, and the
    database refuses a new one): a domain moderator's reach is the viewers in its
    domains, and a network account has no domains.
    """
    return _gate(
        user,
        allowed=lambda p: p.manages_accounts,
        signed_out="Sign in to manage accounts",
        forbidden="This account cannot manage other accounts",
    )


def require_inventory_write(
    user: Optional[str] = Depends(current_user),
) -> Optional[Principal]:
    """Gate for changing a SERVER: the global admin, or an admin of some domain.

    Returns the Principal rather than a username, because passing this gate is
    only half the decision. It establishes that the caller may change
    *something*; the route must still ask `may_change` whether it may change
    *this one*. Every server route that takes an id does so.

    That second half is not optional. Until this role existed, no write route
    checked its target at all - which was correct for exactly as long as every
    write was global-admin-only, and would have become a hole the moment it
    was not. `tests/test_security.py` asserts each of them now.
    """
    return _gate(
        user,
        allowed=lambda p: p.can_write,
        signed_out="Sign in to change the inventory",
        forbidden="This account can view its domains but cannot change anything",
    )


def visible_to(principal: Optional[Principal], domain_id: Optional[str]) -> bool:
    """May this principal see into the DOMAIN `domain_id`?

    The domain half of the question only - for a domain's own maintenance
    windows, say. Whether it may see a SERVER is `sees_server`, which asks
    this and the side as well; a route holding a row asks that, never this
    with the row's domain, or a servers account granted every server would
    see every network device too.

    An UNASSIGNED server (domain None) is admin-only. That is the safer
    reading of "they can only view the assigned domain servers": a machine
    that has just been discovered and not yet filed should not appear to
    everyone until somebody decides where it belongs. "Admin" there includes
    the Server admin, whose whole reach is the servers side, and anyone
    granted every server.

    A network account holds no domain, so it sees into none.
    """
    if principal is None or principal.is_admin:
        return True
    if principal.on_network:
        return False
    if principal.sees_every_domain:
        return True
    if not domain_id:
        return False
    return domain_id in principal.domains


def side_of(server) -> str:
    """Which side an inventory row is on: SIDE_NETWORK for a network device.

    Read from the row's `os`, an OSKind or its string, so a plain dict of
    what a request is about to write can be asked about too.
    """
    kind = getattr(server, "os", None) if not isinstance(server, dict) else server.get("os")
    return SIDE_NETWORK if getattr(kind, "value", kind) == "network" else SIDE_SERVERS


def _domain_of(server) -> Optional[str]:
    return server.get("domain") if isinstance(server, dict) else getattr(server, "domain", None)


def sees_server(principal: Optional[Principal], server) -> bool:
    """May this principal see this inventory row? The rule every read rests on.

    Two halves. The side first: a servers account never sees a network
    device - not even one granted every server - and a network account sees
    nothing else. Then, for a servers account, the domain (`visible_to`). A
    network account sees every network device: they are not filed in
    domains, so there is nothing narrower to hold it to. A viewer of both
    sides (SIDE_BOTH) is each of those on its side of the row.
    """
    if principal is None or principal.is_admin:
        return True
    row_side = side_of(server)
    if principal.side not in (row_side, SIDE_BOTH):
        return False
    if row_side == SIDE_NETWORK:
        return True
    return visible_to(principal, _domain_of(server))


def may_change_server(principal: Optional[Principal], server) -> bool:
    """May this principal CHANGE this inventory row? `sees_server`'s write half.

    A Network admin changes every network device and nothing else; a network
    viewer changes nothing. A servers account is `may_change` on the row's
    domain, and never touches a network device - the Server admin included,
    which `may_change` lets change every server, filed or not.
    """
    if principal is None or principal.is_admin:
        return True
    if not principal.can_write or side_of(server) != principal.side:
        return False
    if principal.on_network:
        return True
    return may_change(principal, _domain_of(server))


def may_change(principal: Optional[Principal], domain_id: Optional[str]) -> bool:
    """May this principal CHANGE a server filed under `domain_id`?

    The domain half only, like `visible_to`: a route holding a row asks
    `may_change_server`.

    Seeing and changing are the same question of scope but not the same
    question of role - a viewer sees its domains and changes nothing in them -
    so this is a separate function rather than a flag on `visible_to`. A route
    that reached for the read test to authorise a write would then be making an
    obvious mistake rather than a subtle one.

    An unfiled server (domain None) is nobody's to change but the global
    admin's, for the same reason it is nobody's to see: until someone decides
    where a newly discovered machine belongs, it belongs to the whole fleet.
    """
    if principal is None:
        return True  # anonymous-writes mode; see require_inventory_write
    if principal.is_admin:
        return True
    if not principal.can_write or principal.on_network:
        return False
    # Every server includes the unfiled ones: an account scoped to the whole
    # fleet is exactly who "until someone decides where it belongs" means.
    # The Server admin is one by role (`sees_every_domain`).
    if principal.sees_every_domain:
        return True
    return bool(domain_id) and domain_id in principal.domains


def require_read(user: Optional[str] = Depends(current_user)) -> Optional[str]:
    """Gate for reads - on by default; UNIDASH_PROTECT_READS=0 turns it off."""
    config = _config()
    if not config.enabled or not config.protect_reads:
        return user
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="Sign in to view the inventory"
        )
    return user


def bearer_token(authorization: Optional[str]) -> str:
    """The token in `Authorization: Bearer <token>`, or "" for anything else."""
    if authorization and authorization.lower().startswith("bearer "):
        return authorization[7:].strip()
    return ""


def require_bearer(
    request: Request, authorization: Optional[str], expected: str, *, setting: str, what: str
) -> None:
    """Admit a request only if it carries `expected` as a bearer token.

    For the routes other software calls - Alertmanager's webhook, the hosts'
    announcements - which cannot sign in and carry a shared secret instead.
    compare_digest keeps the check constant-time; an unset secret refuses
    everything rather than admitting everything, so a deployment cannot leave
    one of these open by forgetting a variable.

    A wrong token counts against the caller's address on a counter for this
    route alone (`what`), and an address that must wait is refused before the
    token is even looked at. Without that, a token is the one credential here
    that could be guessed at without limit. Per route, because every client
    arrives from one gateway address: failures on the webhook must not delay
    the agents' announcements, or the other way round. A missing setting
    (503) is the server's fault and is not counted.
    """
    if not expected:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"{setting} is not set; refusing to accept {what}",
        )
    check_not_throttled(request, route=what)
    supplied = bearer_token(authorization)
    if not supplied or not secrets.compare_digest(
        supplied.encode("utf-8"), expected.encode("utf-8")
    ):
        record_failure(request, route=what)
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=f"bad {what} token")
