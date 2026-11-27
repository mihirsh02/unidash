"""Domains: the groups servers are filed under, and grants are made against."""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException, status

from .. import auth
from ..auth import Principal, current_principal, require_read, require_write
from ..db import db
from ..domains import Domain, DomainCreate, DomainStore, DomainUpdate
from ..store import ServerStore
from .deps import get_domains, get_store

router = APIRouter()
log = logging.getLogger("unidash")


@router.get("/api/domains", response_model=list[Domain])
def list_domains(
    ds: DomainStore = Depends(get_domains),
    principal: Principal | None = Depends(current_principal),
    _: str | None = Depends(require_read),
):
    """Every domain for an admin; only the granted ones for a viewer.

    The list drives the domain filter in the top bar, so leaving it whole
    would let a viewer read the names of domains they cannot see into.
    "Admin" here is whoever sees every server: the super admin, the Server
    admin, and an account granted every server. A network account - the
    Network admin too - is shown none.

    Creating, renaming and deleting one (below) is `require_write`: the super
    admin or the Server admin. Domains are the servers side's, and the Server
    admin holds that side whole - including the grants a delete revokes,
    which are all on accounts of its side.
    """
    domains = ds.list()
    if principal is None or principal.sees_every_domain:
        return domains
    return [d for d in domains if d.id in principal.scope()]


@router.post("/api/domains", response_model=Domain, status_code=status.HTTP_201_CREATED)
def create_domain(
    payload: DomainCreate,
    ds: DomainStore = Depends(get_domains),
    actor: str | None = Depends(require_write),
):
    try:
        return ds.add(payload, actor=actor)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc


@router.patch("/api/domains/{domain_id}", response_model=Domain)
def update_domain(
    domain_id: str,
    payload: DomainUpdate,
    ds: DomainStore = Depends(get_domains),
    actor: str | None = Depends(require_write),
):
    existing = ds.get(domain_id)
    if not existing:
        raise HTTPException(status_code=404, detail="domain not found")
    # The id is deliberately not re-slugged from the new name: servers point at
    # it, and Prometheus has been labelling series with it. Renaming changes
    # what it is called, not what it is.
    changes = payload.model_dump(exclude_unset=True)
    return ds.replace(Domain(**{**existing.model_dump(), **changes}), actor=actor)


def _grant_holders(domain_id: str) -> int:
    """How many accounts hold a grant to this domain, before it is deleted."""
    try:
        rows = db.query("SELECT count(*) FROM user_domains WHERE domain_id = %s", (domain_id,))
        return int(rows[0][0]) if rows else 0
    except Exception:
        return 0


@router.delete("/api/domains/{domain_id}")
def delete_domain(
    domain_id: str,
    ds: DomainStore = Depends(get_domains),
    st: ServerStore = Depends(get_store),
    actor: str | None = Depends(require_write),
):
    """Delete a domain and unassign its servers.

    Returns the number of servers that were unassigned so the dashboard can
    say what happened, rather than leaving the operator to spot it.
    """
    if not ds.get(domain_id):
        raise HTTPException(status_code=404, detail="domain not found")
    # Grants to this domain go with it: user_domains has a foreign key onto
    # domains with ON DELETE CASCADE, so the revocation happens in the same
    # statement rather than in a second pass that could fail on its own.
    granted = _grant_holders(domain_id)

    # The database FIRST, the inventory second, and that ordering is the whole
    # design. These are two stores that cannot share a transaction, so one of
    # them goes first, and the only question is which failure you would rather
    # be left with.
    #
    #   database first:  an interruption leaves servers pointing at a domain
    #                    that is gone. Visible as a stale `domain=` label on a
    #                    Prometheus target, and swept up automatically - see
    #                    _sweep_domains_forever in main.py.
    #   inventory first: an interruption leaves the servers cleared and the
    #                    domain alive, and NOTHING anywhere records which
    #                    servers were in it. That is not an inconsistency,
    #                    it is data loss.
    #
    # A try/except only covers the database raising. It cannot cover the
    # process being killed between the two writes, which is why the ordering
    # matters more than any handler wrapped around it.
    ds.delete(domain_id, actor=actor)
    try:
        unassigned = st.clear_domain(domain_id)
    except Exception:
        # The domain is already gone, so this is a stale label rather than a
        # failed delete. Report what happened and let the sweep finish it.
        log.warning(
            "domain %s was deleted but its servers could not be cleared; "
            "the sweep will unassign them",
            domain_id,
            exc_info=True,
        )
        unassigned = []
    # The cascade changed user_domains without going through the user store,
    # so its cache and its mirror have to be told.
    auth.config.store.refresh_mirror()
    return {
        "deleted": domain_id,
        "unassigned": len(unassigned),
        "revoked_from_users": granted,
    }
