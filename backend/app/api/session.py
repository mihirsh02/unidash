"""Signing in and out, and the two checks nginx makes before it proxies.

Also the one route that cannot require a session: /api/auth/setup, which
creates the first admin on an install that has none. Its guard is that the
caller is on this machine - see `_setup_caller_allowed`.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Cookie, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field, field_validator

from .. import auth, env_bool, passwords
from .. import observability as obs
from ..auth import Credentials, PasswordChange, current_user, require_signed_in
from ..db import db
from ..users import ROLE_ADMIN, SIDE_ALL

router = APIRouter()
log = logging.getLogger("unidash")

#: Setup is reachable from this machine only, unless this is turned on. See
#: `_setup_caller_allowed`; main.py warns at startup while it is on and the
#: users table is empty.
SETUP_ALLOW_REMOTE = env_bool("UNIDASH_SETUP_ALLOW_REMOTE", False)

_LOOPBACK = ("127.0.0.1", "::1", "localhost")


@router.get("/api/auth/verify")
def verify(user: str | None = Depends(current_user)):
    """204 if this request carries a session, 401 if it does not.

    Exists for nginx, not for the dashboard. Prometheus and Alertmanager are
    proxied at /prom and /alertmanager BESIDE this API rather than through it,
    so everything the rest of this package does about who may see an address
    was irrelevant to anyone who typed /prom/api/v1/query?query=up - every
    series Prometheus holds carries its `instance` label, which is host:port.

    `auth_request` in nginx turns that into a subrequest here before it will
    proxy anything, so those two paths now need the same cookie the dashboard
    does. It is deliberately the cheapest thing in the package: nginx calls it
    on every single request to either path, so it reads the cookie and
    returns, with no database access and no body.

    Note what this does NOT do: it checks that you are signed in, not what you
    are allowed to see. That is why the two proxy paths use verify_admin below
    rather than this; this one is kept for anything that only needs to know a
    session exists.
    """
    if not auth.config.enabled:
        # No accounts exist, so there is nobody to be signed in as and nothing
        # to protect. Refusing here would make the dashboard unusable on a
        # fresh install before the first admin is created.
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Sign in")
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/api/auth/verify-admin")
def verify_admin(user: str | None = Depends(current_user)):
    """204 for a global admin, 403 for anyone else. For nginx, not the dashboard.

    Prometheus and Alertmanager are proxied at /prom and /alertmanager BESIDE
    this API, so none of the scoping in prom.py applied to anyone who typed
    /prom/api/v1/query?query=up - and every series Prometheus holds carries
    `instance`, which is host:port. Measured on the live install: a viewer
    holding one domain got 2 series from /api/prom/query and 9, with every
    machine's address, from the raw proxy beside it.

    Restricted to global admins rather than scoped per caller, because there is
    nothing to scope: these paths hand back whatever Prometheus says, and a
    global admin may see all of it anyway. The dashboard never calls either
    path - every panel goes through /api/prom/*, which filters - so nothing in
    the product loses anything. What is lost is a human typing a raw PromQL URL
    while signed in as a viewer, which is exactly the hole.

    As cheap as verify: nginx calls it on every request to either path, so it
    reads the cookie, looks the role up in the user store's cache, and returns
    with no body.
    """
    if not auth.config.enabled:
        # No accounts exist, so there is nobody to be an admin and nothing to
        # protect - the same reasoning verify uses.
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    principal = auth.principal_for(user)
    if principal is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Sign in")
    if not principal.is_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Prometheus and Alertmanager are open to super admins only",
        )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _own_password_changed(username: str | None) -> str | None:
    """When this caller last changed their own password, or None for never.

    Read from the store rather than off the Principal, which carries only the
    name, role and domains - reaching for a `record` attribute it does not have
    would have returned None for everybody and looked like "nobody has ever
    changed their password" rather than like a bug.
    """
    record = auth.config.store.record(username) if username else None
    changed = record.password_changed_at if record else None
    return changed.isoformat() if changed else None


@router.get("/api/auth/session")
def session(user: str | None = Depends(current_user)):
    """Who is signed in, and whether signing in is required at all.

    The dashboard asks this on load so it can show a sign-in affordance only
    where one is needed: with no users configured there is nothing to sign in
    to, and a login button would be a lie.
    """
    principal = auth.principal_for(user)
    return {
        "authenticated": user is not None,
        "user": user,
        # The dashboard hides what this account cannot use - the write
        # controls, the user manager, the PromQL explorer - from the role it
        # is told here. Hiding is a courtesy, not the enforcement: every one
        # of those is gated on the server as well.
        "role": principal.role if principal else None,
        "is_admin": bool(principal and principal.is_admin),
        # Separate from is_admin on purpose. A domain moderator writes but is not
        # an admin, and collapsing the two into one flag is exactly how it
        # would end up being shown the user manager.
        "can_write": bool(principal and principal.can_write),
        "is_domain_admin": bool(principal and principal.is_domain_admin),
        # The Server admin or the Network admin - `side` says which. Its own
        # flag, like is_domain_admin, so a dashboard that reads is_admin for
        # the audit log and the stack's settings keeps them super-admin-only.
        "is_side_admin": bool(principal and principal.is_side_admin),
        "domains": list(principal.domains) if principal and not principal.is_admin else [],
        # Granted every server - or holding it by role, as the Server admin
        # does. The dashboard's grant picker reads this: an account that
        # holds everything is offered everything to hand on, and may hand on
        # "everything" itself.
        "all_domains": bool(principal and principal.all_domains and not principal.is_admin),
        # Which half of the inventory: "servers", "network", or "all" for an
        # admin - and for nobody signed in, whom the API does not narrow by
        # side (a signed-out view is redacted instead). The dashboard's side
        # switch reads it: an account on one side is kept on that side.
        "side": principal.reach if principal else SIDE_ALL,
        # When THIS caller last changed their own password, for the
        # change-password screen. None means never - the account still has the
        # password it was created with - and the screen shows nothing at all
        # rather than inventing a date from `updated_at`, which moves on a role
        # change and a rename.
        #
        # Here rather than on /api/users because it is nobody else's business:
        # managing an account should not come with a reading of how long its
        # owner has left their password alone.
        "password_changed_at": _own_password_changed(user),
        "auth_required": auth.config.enabled,
        # No accounts exist yet and the database is reachable, so the
        # dashboard shows its one-time setup screen. False for ever after the
        # first admin exists - it is not a door that can be reopened.
        "setup_required": auth.config.setup_required,
        # Accounts are being read from the JSON mirror because Postgres is
        # unreachable. Everything is read-only until it comes back, and the
        # dashboard says so rather than failing writes one at a time.
        "degraded": auth.config.degraded,
        # True only in the explicit dev mode (no users, anonymous writes
        # allowed). With no users and no flag, writes answer 503, and the
        # dashboard can say so instead of offering a sign-in that cannot work.
        "writes_open": auth.config.writes_open,
        "protect_reads": auth.config.protect_reads,
        # The idle window, so the dashboard can say how long a quiet session
        # has left rather than guessing at the server's configuration.
        "idle_timeout": auth.SESSION_TTL_SECONDS,
    }


@router.post("/api/auth/login")
def login(credentials: Credentials, request: Request, response: Response):
    if not auth.config.enabled:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail="No users are configured on this server",
        )

    auth.check_not_throttled(request, credentials.username)

    user = auth.authenticate(credentials)
    if not user:
        auth.record_failure(request, credentials.username)
        # Who was tried, from where. The name as typed, cut short: it is the
        # attacker's input, and a megabyte of it is not worth storing.
        db.audit("login.failed", actor=None, subject=credentials.username.strip()[:64],
                 client=auth._client_key(request))
        # One message for both a wrong user and a wrong password: saying which
        # was wrong tells an attacker which usernames exist.
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="Incorrect username or password"
        )

    auth.clear_failures(request, credentials.username)
    auth.set_session_cookie(request, response, auth.issue_token(user))
    db.audit("login", actor=user, subject=user, client=auth._client_key(request))
    return {"authenticated": True, "user": user}


@router.post("/api/auth/logout")
def logout(
    request: Request,
    response: Response,
    session: str | None = Cookie(default=None, alias=auth.COOKIE_NAME),
):
    """Sign out - everywhere, not just in this browser.

    The cookie is cleared as it always was, and the account's session
    generation is bumped (UserStore.end_sessions), so every other copy of a
    token for it - another tab, another machine, a cookie lifted from a log -
    stops verifying too. Clearing the cookie alone ended nothing on the
    server: the token was still good for anyone holding it.

    If the database is down the generation cannot move. The sign-out is then
    held in this process instead (auth.revoke_locally): every copy of the
    account's tokens stops verifying at once, and the generation is bumped
    when the database answers again (main.recover_once). The answer says
    which happened - `deferred` is true while the sign-out lives only in
    memory, which a restart before the database returns would lose. It used
    to say `sessions_ended: false` and leave every other copy signed in.
    """
    # Read, not through current_user: that would renew the cookie on the
    # same response this is about to clear.
    user = auth.read_token(session) if session else None
    ended = deferred = False
    if user:
        try:
            ended = auth.config.store.end_sessions(user, actor=user, why="logout")
        except Exception as err:
            log.warning("sign-out for %s could not reach the database: %s", user, err)
            auth.revoke_locally(user)
            ended = deferred = True
    auth.clear_session_cookie(request, response)
    return {"authenticated": False, "user": None, "sessions_ended": ended, "deferred": deferred}


@router.post("/api/auth/password")
def change_password(
    payload: PasswordChange,
    request: Request,
    response: Response,
    user: str | None = Depends(require_signed_in),
):
    """Change your own password, proving you know the current one.

    Rate-limited with the same counter as sign-in: this endpoint takes a
    password and says whether it was right, which is a login by another name.

    Every existing session is invalidated by the change (the token carries a
    fingerprint of the password hash), so a browser left signed in elsewhere is
    signed out. This browser gets a fresh cookie, because being logged out of
    the page where you just changed your password is a confusing reward.
    """
    if not user:
        # Anonymous-writes mode: there are no users, so no password to change.
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail="No users are configured on this server",
        )

    auth.check_not_throttled(request, user)
    try:
        auth.change_password(user, payload.current_password, payload.new_password)
    except HTTPException as err:
        if err.status_code == status.HTTP_401_UNAUTHORIZED:
            auth.record_failure(request, user)
        raise

    auth.clear_failures(request, user)
    auth.set_session_cookie(request, response, auth.issue_token(user))
    return {"changed": True, "user": user, "other_sessions_ended": True}


# ---------------------------------------------------------------------------
# The first admin
# ---------------------------------------------------------------------------


class FirstAdmin(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=auth.MIN_PASSWORD_LENGTH, max_length=passwords.MAX_LENGTH)

    @field_validator("password")
    @classmethod
    def _policy(cls, v: str) -> str:
        # The first admin is the one account nobody can reset for you.
        return passwords.check(v)


def _setup_caller_allowed(request: Request) -> bool:
    """Is this caller allowed to claim the first account?

    On an install with no accounts yet, /api/auth/setup is the one endpoint
    that cannot require a session - there is nobody to be. Its only guard was
    that the users table is empty, which is a condition about the SERVER, not
    about the caller: on a fresh deployment, whoever reached it first became
    the administrator. That is a race against everyone on the network, and it
    is won by whoever is paying attention.

    So the caller must also be on this machine. Setting up from the console of
    the box you just installed on costs nothing; doing it from a laptop across
    the network is the case worth refusing.

    `request.client.host` is the real client because the service runs behind
    `--proxy-headers --forwarded-allow-ips 127.0.0.1` - a browser on this host
    reads as 127.0.0.1 even through nginx, and one on another machine reads as
    its own address. Without those flags every request would look local, which
    is why docker-compose.yml sets them as required rather than optional.

    UNIDASH_SETUP_ALLOW_REMOTE reopens it for a deployment where nobody can
    reach the host itself. It is announced at startup while the table is still
    empty, because that combination is the whole risk in one line.
    """
    if SETUP_ALLOW_REMOTE:
        return True
    host = obs.client_key(request)
    # An origin that could not be established is not this machine. Without
    # this, a chained X-Forwarded-For claiming 127.0.0.1 walked straight
    # through the gate.
    if host == obs.UNTRUSTED_CLIENT:
        return False
    return host in _LOOPBACK


@router.post("/api/auth/setup", status_code=status.HTTP_201_CREATED)
def create_first_admin(payload: FirstAdmin, request: Request, response: Response):
    """Create the first admin, once, while no account exists.

    There is no built-in username or password any more, so this is how an
    install gets its first account. Two things guard it: the users table being
    EMPTY, and the caller being on this machine (see `_setup_caller_allowed`).
    The moment an account exists this answers 409 for ever, so it is not a door
    that can be reopened by deleting your own account - and the API refuses to
    delete the last admin anyway.

    Signs the new admin straight in, because being bounced to a login form
    immediately after choosing a password is a pointless extra step.
    """
    if not db.available():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"The database is unreachable, so no account can be created: {db.last_error}",
        )
    if not _setup_caller_allowed(request):
        log.warning(
            "refused a first-admin setup attempt from %s",
            request.client.host if request.client else "an unknown address",
        )
        # Deliberately not 403-with-an-explanation: the same answer as an
        # install that is already set up, so a stranger cannot use this
        # endpoint to discover that a fresh deployment is sitting here
        # waiting to be claimed.
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This server already has accounts. Sign in, or ask an admin to add you.",
        )

    from .accounts import _check_username

    name = _check_username(payload.username)
    # Create-only, and atomic: see UserStore.claim_first_admin. The previous
    # check-then-upsert let two simultaneous callers both succeed, with the
    # second silently replacing the first one's password.
    claimed = auth.config.store.claim_first_admin(
        name, hashed=auth.hash_password(payload.password), actor="setup"
    )
    if not claimed:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This server already has accounts. Sign in, or ask an admin to add you.",
        )
    auth.set_session_cookie(request, response, auth.issue_token(name))
    return {"username": name, "role": ROLE_ADMIN, "signed_in": True}
