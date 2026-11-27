"""Shared fixtures: fake requests and throwaway stores."""

from __future__ import annotations

import tempfile
from pathlib import Path

from fastapi import Request

from tests import _env

from app.domains import DomainStore
from app.store import ServerStore
from app.users import ROLE_ADMIN, UserRecord


def make_request(
    client: str = "10.0.0.5",
    headers: dict[str, str] | None = None,
    scheme: str = "http",
    path: str = "/",
) -> Request:
    """A Starlette Request from a bare ASGI scope - no client library needed."""
    raw_headers = [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()]
    scope = {
        "type": "http",
        "http_version": "1.1",
        "method": "POST",
        "scheme": scheme,
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": raw_headers,
        "client": (client, 51234),
        "server": ("testserver", 443 if scheme == "https" else 80),
    }
    return Request(scope)


def fresh_store() -> ServerStore:
    """An empty ServerStore in its own directory, on an empty servers table.

    The table is one for the whole suite, as it is one for the whole API, so
    each fresh store empties it: the inventory is a table now, not a file
    per directory.
    """
    from app.db import db

    db.execute("TRUNCATE servers")
    root = Path(tempfile.mkdtemp(prefix="unidash-store-", dir=_env.TMP))
    return ServerStore(root / "servers.json", root / "targets" / "servers.json")


def fresh_agent_keys(secret: bytes = b"secret"):
    """AgentKeys on an empty agent_keys table, its old file in a directory of its own."""
    from app.agentkeys import AgentKeys
    from app.db import db

    db.execute("TRUNCATE agent_keys")
    return AgentKeys(Path(tempfile.mkdtemp(dir=_env.TMP)) / "agent_keys.json", secret)


def fresh_enrolment_codes():
    """EnrolmentCodes on an empty enrolment_codes table."""
    from app.db import db
    from app.enrolment import EnrolmentCodes

    db.execute("TRUNCATE enrolment_codes")
    return EnrolmentCodes(Path(tempfile.mkdtemp(dir=_env.TMP)) / "enrolment_codes.json")


def stored_rows() -> list[dict]:
    """The inventory exactly as the servers table holds it, by name."""
    from app.db import db

    return [doc for (doc,) in db.query("SELECT doc FROM servers ORDER BY lower(name), id")]


def put_rows(store: ServerStore, rows: list[dict]) -> None:
    """Make the servers table hold `rows`, as typed: no model, no migration.

    What editing servers.json by hand was - an old row's shape, an aged
    stamp - for a store that reads a table. The store's cache is dropped so
    its next read sees them.
    """
    import json

    from app.db import db

    with db.transaction() as cur:
        cur.execute("DELETE FROM servers")
        for r in rows:
            cur.execute(
                "INSERT INTO servers (id, name, os, state, domain_id, doc) VALUES (%s, %s, %s, %s, %s, %s::jsonb)",
                (r["id"], r.get("name", ""), r.get("os", ""), r.get("state", "active"), r.get("domain"), json.dumps(r)),
            )
    store._invalidate()


class FakeUserStore:
    """An in-memory stand-in with UserStore's read surface.

    The gate tests are about who is let through, not about where accounts are
    kept, and building an AuthConfig around a real store would mean emptying
    the shared test database for one assertion and refilling it for the next.
    """

    def __init__(self, users: dict[str, str]):
        self._users = dict(users)

    def all(self) -> dict[str, str]:
        return dict(self._users)

    def get(self, username: str):
        return self._users.get(username)

    def record(self, username: str):
        stored = self._users.get(username)
        if stored is None:
            return None
        return UserRecord(username=username, password=stored, role=ROLE_ADMIN, domains=[])

    def records(self) -> dict:
        return {name: self.record(name) for name in self._users}

    def admins(self) -> list[str]:
        return sorted(self._users)

    def is_empty(self) -> bool:
        return not self._users

    def set_password(self, username: str, hashed: str) -> None:
        self._users[username] = hashed


def fresh_domains() -> DomainStore:
    """An empty domain table. Truncates, because the table is shared."""
    from app.db import db

    db.execute("TRUNCATE domains CASCADE")
    store = DomainStore()
    store._cache.clear()
    return store


def clear_held_signouts() -> None:
    """Forget every held sign-out, in memory and in its file.

    Clearing only the table left the file behind, and the next test to run
    app.main.startup() would read yesterday's sign-outs back in.
    """
    from app.auth import sessions

    with sessions._revoked_lock:
        sessions._revoked.clear()
    sessions.HELD_FILE.unlink(missing_ok=True)
