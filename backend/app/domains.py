"""Domains: a name for a group of servers that the fleet's own fields cannot express.

A machine's OS, address and status are facts about the machine. Which part of
the business it serves is not — "production", "staging", "Bangalore DC",
"customer-facing" are decisions somebody makes, and no exporter can report
them. So they are stored here and attached to servers by hand.

Domains are their own records rather than a free-text field on each server, for
two reasons that only show up once there are more than a handful of machines:

* A typo makes a new group. `Production` and `production` as loose strings are
  two domains that look like one, and nobody notices until a filter quietly
  omits half the fleet.
* An empty domain is useful. Creating "DR site" before its machines exist is
  how somebody plans; a field on a server cannot hold a group that has no
  members yet.

The id is a slug of the name, so it is stable, readable in a Prometheus label,
and safe in a URL. Renaming is therefore a display-name change that leaves the
id — and every server's reference to it — untouched.
"""

from __future__ import annotations

import json
import logging
import re
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from pydantic import BaseModel, Field, field_validator

from .db import DOMAINS_MIRROR, Cached, db
from .text import clean_text

_SLUG_STRIP = re.compile(r"[^a-z0-9]+")


def slugify(name: str) -> str:
    """A stable id from a display name: 'Production DB' -> 'production-db'.

    Falls back to a timestamp for a name with no alphanumerics at all (an
    emoji, say), because an empty id would collide with the next one.
    """
    slug = _SLUG_STRIP.sub("-", name.strip().lower()).strip("-")
    return slug or f"domain-{int(datetime.now(timezone.utc).timestamp())}"


def _strip_name(v: Optional[str]) -> Optional[str]:
    """A name is trimmed and must have something left. Blank is refused rather
    than coerced to None, so it fails as a 422 at the edge instead of as a
    misleading 409 or a 500 deep inside the store."""
    if v is None:
        return None
    v = v.strip()
    if not v:
        raise ValueError("name must not be blank")
    return v


def _strip_description(v: Optional[str]) -> Optional[str]:
    if v is None:
        return None
    return v.strip() or None


log = logging.getLogger("unidash.domains")


class DomainBase(BaseModel):
    name: str = Field(min_length=1, max_length=48)
    description: Optional[str] = Field(default=None, max_length=200)

    @field_validator("name")
    @classmethod
    def _clean_name(cls, v: str) -> str:
        # clean_text first: a NUL byte here reached PostgreSQL, which refuses
        # it from inside the query - a 500 from a two-character name.
        return _strip_name(clean_text(v, field="name"))

    @field_validator("description")
    @classmethod
    def _clean_description(cls, v: Optional[str]) -> Optional[str]:
        return _strip_description(v)


class DomainCreate(DomainBase):
    pass


class DomainUpdate(BaseModel):
    """PATCH: the display name and blurb can change, the id never does."""

    name: Optional[str] = Field(default=None, min_length=1, max_length=48)
    description: Optional[str] = Field(default=None, max_length=200)

    @field_validator("name")
    @classmethod
    def _clean_name(cls, v: Optional[str]) -> Optional[str]:
        # The create rule, control characters included: a NUL passed here and
        # then failed deep in the store as a 500 instead of a 422 at the edge.
        return None if v is None else _strip_name(clean_text(v, field="name"))

    @field_validator("description")
    @classmethod
    def _clean_description(cls, v: Optional[str]) -> Optional[str]:
        return _strip_description(v)


class Domain(DomainBase):
    id: str
    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


def _from_row(r) -> Domain:
    """A Domain from `SELECT id, name, description, created_at`."""
    return Domain(id=r[0], name=r[1], description=r[2], created_at=r[3])


def mirrored_rows() -> list:
    """The rows the domains mirror holds, raw; [] if it holds no list.

    The mirror has been written as `{"domains": [...]}` and, earlier, as the
    bare list, so both are read.
    """
    raw = DOMAINS_MIRROR.read({})
    rows = raw.get("domains") if isinstance(raw, dict) else raw
    return rows if isinstance(rows, list) else []


class DomainStore:
    """The domain table, in PostgreSQL.

    Nothing derived is written here: a domain does not appear in Prometheus by
    itself. It reaches Prometheus only as the `domain` label on the servers
    that belong to it, which ServerStore writes.

    Grants live in `user_domains` with a foreign key onto this table, so
    deleting a domain revokes it from every account in the same statement.
    That used to be a hand-written `forget_domain()` across two JSON files
    that could disagree.

    Reads fall back to a JSON mirror when Postgres is unreachable, so the
    dashboard still renders its filters while the database is down; writes
    need the database and say so plainly if it is not there.
    """

    def __init__(self, legacy_path: Path | None = None):
        #: Only ever read, and only once - the pre-database domains.json.
        self.legacy_path = legacy_path
        self._lock = threading.RLock()
        self._cache = Cached()

    # -- reads ---------------------------------------------------------------

    def _load(self) -> list[Domain]:
        try:
            rows = db.query(
                "SELECT id, name, description, created_at FROM domains ORDER BY lower(name)"
            )
            return [_from_row(r) for r in rows]
        except Exception as err:
            log.warning("reading domains from the mirror: %s", err)
            out = []
            for row in mirrored_rows():
                try:
                    out.append(Domain(**row))
                # BLE001/S112: one unreadable row in the mirror must not take the
                # whole list down with it, and there is nothing to log that the
                # mirror's own contents do not already say.
                except Exception:  # noqa: S112
                    continue
            return sorted(out, key=lambda d: d.name.lower())

    def list(self) -> list[Domain]:
        return list(self._cache.get(self._load))

    def get(self, domain_id: str) -> Domain | None:
        return next((d for d in self.list() if d.id == domain_id), None)

    def ids(self) -> set[str]:
        return {d.id for d in self.list()}

    # -- writes --------------------------------------------------------------

    def _after_write(self) -> None:
        self._cache.clear()
        DOMAINS_MIRROR.write(
            {
                "_comment": "Read-only mirror of the domains table. Edited here, it is ignored.",
                "domains": [d.model_dump(mode="json") for d in self.list()],
            }
        )

    def add(self, payload: DomainCreate, *, actor: str | None = None) -> Domain:
        """Create, or raise ValueError if the name is already taken.

        Uniqueness is on the slug rather than the name, so "Prod DB" cannot be
        added alongside "prod-db" - they would be indistinguishable in a label
        and in a filter. The primary key enforces it now as well as the check.
        """
        with self._lock:
            domain_id = slugify(payload.name)
            if any(d.id == domain_id for d in self.list()):
                raise ValueError(f"a domain called {payload.name!r} already exists")
            rows = db.query(
                """
                INSERT INTO domains (id, name, description) VALUES (%s, %s, %s)
                ON CONFLICT (id) DO NOTHING
                RETURNING id, name, description, created_at
                """,
                (domain_id, payload.name, payload.description),
            )
            if not rows:
                raise ValueError(f"a domain called {payload.name!r} already exists")
            self._after_write()
        db.audit("domain.created", actor=actor, subject=domain_id, name=payload.name)
        return _from_row(rows[0])

    def replace(self, domain: Domain, *, actor: str | None = None) -> Domain:
        with self._lock:
            db.execute(
                "UPDATE domains SET name = %s, description = %s WHERE id = %s",
                (domain.name, domain.description, domain.id),
            )
            self._after_write()
        db.audit("domain.updated", actor=actor, subject=domain.id, name=domain.name)
        return domain

    def delete(self, domain_id: str, *, actor: str | None = None) -> bool:
        with self._lock:
            if not self.get(domain_id):
                return False
            # user_domains cascades from its foreign key, so every grant to
            # this domain goes with it.
            db.execute("DELETE FROM domains WHERE id = %s", (domain_id,))
            self._after_write()
        db.audit("domain.deleted", actor=actor, subject=domain_id)
        return True

    # -- migration -----------------------------------------------------------

    @staticmethod
    def _insert(rows: list, verb: str) -> int:
        """Insert each readable row that is not there yet. Returns how many went.

        One bad row is logged and skipped rather than failing the rest.
        """
        done = 0
        for row in rows:
            try:
                domain = Domain(**row)
                db.execute(
                    "INSERT INTO domains (id, name, description, created_at) "
                    "VALUES (%s, %s, %s, %s) ON CONFLICT (id) DO NOTHING",
                    (domain.id, domain.name, domain.description, domain.created_at),
                )
                done += 1
            except Exception as err:
                log.error("could not %s domain %r: %s", verb, row, err)
        return done

    def restore_from_mirror(self) -> int:
        """Load the JSON mirror back into an EMPTY domains table.

        Same one-way, one-condition rule as the user store: the mirror keeps
        the dashboard readable while Postgres is down, and this is the single
        path that reads it back - only when there is nothing to overwrite.
        """
        if self.list():
            return 0
        rows = mirrored_rows()
        if not rows:
            return 0
        restored = self._insert(rows, "restore")
        if restored:
            self._after_write()
            log.warning("restored %d domain(s) from the mirror", restored)
            db.audit("domains.restored_from_mirror", actor="restore", subject=None, count=restored)
        return restored

    def import_legacy(self) -> int:
        """Import the pre-database domains.json, once, if the table is empty."""
        if not self.legacy_path or not self.legacy_path.exists():
            return 0
        if self.list():
            return 0
        try:
            rows = json.loads(self.legacy_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as err:
            log.warning("could not read %s: %s", self.legacy_path, err)
            return 0
        if not isinstance(rows, list) or not rows:
            return 0
        imported = self._insert(rows, "import")
        if imported:
            self._after_write()
            log.info("imported %d domain(s) from %s", imported, self.legacy_path.name)
            db.audit("domains.imported", actor="migration", subject=None, count=imported)
        return imported
