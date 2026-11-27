"""Per-machine agent keys: what stops one token holder from impersonating another machine.

Announcements used to be authorised by the shared enrolment token alone and
matched to a row by serial number (agent.py, ServerStore.match). A serial is
printed on a sticker on the chassis, and the token is the same on every
machine - so anyone holding it could announce another machine's serial with
their own exporter's address and have Prometheus scrape them in its place,
hiding that machine's alerts or inventing new ones.

Now each machine also has a key of its own:

* **Issued on first contact.** The key for a row is derived, not stored:
  HMAC(secret, row id, generation). The API can therefore hand an agent the
  same key on every announce until the agent sends it back, without keeping
  the plaintext anywhere and without a write per announce.
* **Bound when the agent presents it.** The first announce that carries the
  right key stores its hash; from then on an announce for that row without
  that key is refused. Until then keyless announces are accepted, so an agent
  that predates keys keeps working - it just is not protected yet.
* **Reset by an admin** (a reinstalled agent that lost its key): the
  generation moves on, the binding is dropped, and the next announce is issued
  a new key.

* **Enough on its own.** Since one-time enrolment codes (enrolment.py), the
  key is also what admits an enrolled agent's announcement at all (`holds`):
  the code gets a machine in once, and the agent sends only its key after.

Kept in its own table (agent_keys) rather than on the Server rows, so no
route that returns a server can ever leak it, and so losing it fails open in
the least harmful way: every machine simply binds again on its next announce -
its key is derived, so it still matches. Except a machine whose key had been
reset (the generation is lost with the row) or whose key was derived from
another UNIDASH_SECRET_KEY; those are refused, and are re-enrolled with a code.

It was a file, agent_keys.json, until schema v9 (2026-09-27); the first use
imports it into the empty table and deletes it (db.TableDocument). While the
database is down an announcement cannot be checked, and is answered 503 -
nothing would record it anyway: the inventory is in the database too.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
from pathlib import Path
from typing import Literal, Optional

from .db import TableDocument, db, unavailable

Verdict = Literal["bound", "unbound", "refused"]


def _digest(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


class AgentKeys(TableDocument):
    IMPORTED = "agent_keys.imported"

    def __init__(self, path: Path, secret: bytes) -> None:
        super().__init__(path)
        self._secret = secret

    def _read(self) -> dict:
        rows = db.query("SELECT server_id, generation, bound_hash FROM agent_keys")
        return {sid: {"gen": gen, "bound": bound} for sid, gen, bound in rows}

    def _write(self, cur, data: dict) -> None:
        cur.execute("DELETE FROM agent_keys")
        for sid, entry in data.items():
            if isinstance(entry, dict):
                cur.execute(
                    "INSERT INTO agent_keys (server_id, generation, bound_hash) VALUES (%s, %s, %s)",
                    (sid, int(entry.get("gen") or 0), entry.get("bound") or None),
                )

    def _current(self, server_id: str) -> dict:
        """This row's entry as the table holds it now - that row alone: an
        announcement asks several times, and the whole table each time grew
        with the fleet."""
        try:
            self._import_legacy()
            rows = db.query("SELECT generation, bound_hash FROM agent_keys WHERE server_id = %s", (server_id,))
        except Exception as err:
            raise unavailable(err, "AgentKeys cannot be read") from err
        return {"gen": rows[0][0], "bound": rows[0][1]} if rows else {"gen": 0, "bound": None}

    def _upsert(self, sql: str, params: tuple) -> None:
        try:
            self._import_legacy()
            db.execute(sql, params)
        except Exception as err:
            raise unavailable(err, "AgentKeys cannot be written") from err

    # -- the key ------------------------------------------------------------
    def key_for(self, server_id: str) -> str:
        """The key the row's agent should hold now (derived; never stored)."""
        gen = int(self._current(server_id).get("gen") or 0)
        mac = hmac.new(self._secret, f"unidash-agent-key:{server_id}:{gen}".encode(), hashlib.sha256)
        return base64.urlsafe_b64encode(mac.digest()).decode("ascii").rstrip("=")

    def check(self, server_id: str, presented: Optional[str]) -> Verdict:
        """Whether an announce for this row may proceed, before anything is written."""
        bound = self._current(server_id).get("bound")
        if not bound:
            return "unbound"
        if presented and hmac.compare_digest(_digest(presented), bound):
            return "bound"
        return "refused"

    def holds(self, server_id: str, presented: Optional[str]) -> bool:
        """Is `presented` this row's key - enough, on its own, to announce as it?

        The bound hash when there is one; for a row whose agent has not bound
        yet, the key it was issued (derived, so compared against key_for).
        This is what lets an enrolled agent announce with no enrolment code or
        token at all: the code got it in once, the key does the rest.
        """
        if not presented:
            return False
        bound = self._current(server_id).get("bound")
        if bound:
            return hmac.compare_digest(_digest(presented), bound)
        # As bytes: compare_digest refuses a str with non-ASCII in it, and a
        # header is whatever the caller sent.
        return hmac.compare_digest(presented.encode("utf-8"), self.key_for(server_id).encode("ascii"))

    def settle(self, server_id: str, presented: Optional[str]) -> Optional[str]:
        """After a successful announce: bind a presented key, or say which to issue.

        Returns the key to send back to the agent, or None when it already
        holds the right one.
        """
        expected = self.key_for(server_id)
        if self._current(server_id).get("bound"):
            return None
        if presented and hmac.compare_digest(presented.encode("utf-8"), expected.encode("ascii")):
            # One row, and only if still unbound: two announcements racing to
            # bind cannot overwrite a binding the other just made.
            self._upsert(
                "INSERT INTO agent_keys (server_id, generation, bound_hash) VALUES (%s, 0, %s)"
                " ON CONFLICT (server_id) DO UPDATE SET bound_hash = EXCLUDED.bound_hash"
                " WHERE agent_keys.bound_hash IS NULL",
                (server_id, _digest(presented)),
            )
            return None
        return expected

    def reset(self, server_id: str) -> None:
        """Forget the binding and move to the next generation of key."""
        self._upsert(
            "INSERT INTO agent_keys (server_id, generation, bound_hash) VALUES (%s, 1, NULL)"
            " ON CONFLICT (server_id) DO UPDATE SET generation = agent_keys.generation + 1, bound_hash = NULL",
            (server_id,),
        )
