"""When an account was made, and when its password was last changed.

The second is the one with the sharp edges. `updated_at` was the obvious
stand-in and would have been wrong: it moves on a role change, on a grant and
on a rename, so an account whose password had never been touched would have
shown a date, and a recent one. So the question these tests actually ask is not
"is the stamp written" but "is it written for exactly the events that ARE a
password change, and for no others".

Three things deliberately do not stamp: creating an account (the first password
was set, not changed), re-hashing on login when the algorithm's parameters move
(nobody changed anything - users.rehash_password says so in its own docstring),
and editing a role, a grant or a name.
"""

from __future__ import annotations

import unittest
import uuid

from fastapi.testclient import TestClient

from tests import _env  # noqa: F401
from tests._helpers import make_request  # noqa: F401

from app import auth, ratelimit
from app.main import app
from app.users import ROLE_ADMIN, ROLE_VIEWER


FIRST = "Zq7#mvKt2"
SECOND = "Rp4$nwLu9"


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


class UserDateTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.tag = uuid.uuid4().hex[:8]
        self.name = f"dates-{self.tag}"

        self.admin = client()
        signed_in = self.admin.post(
            "/api/auth/login", json={"username": "alice", "password": "wonderland"}
        )
        self.assertEqual(signed_in.status_code, 200, signed_in.text)

        made = self.admin.post(
            "/api/users",
            json={"username": self.name, "password": FIRST, "role": ROLE_VIEWER, "all_domains": True},
        )
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, f"/api/users/{self.name}")

    # -- helpers ---------------------------------------------------------------

    def _as_user(self, password: str = FIRST, name: str | None = None) -> TestClient:
        who = client()
        signed_in = who.post(
            "/api/auth/login", json={"username": name or self.name, "password": password}
        )
        self.assertEqual(signed_in.status_code, 200, signed_in.text)
        return who

    def _changed_at(self, who: TestClient):
        return who.get("/api/auth/session").json()["password_changed_at"]

    def _listed(self, username: str) -> dict:
        rows = self.admin.get("/api/users").json()
        found = [r for r in rows if r["username"] == username]
        self.assertEqual(len(found), 1, f"{username} not in {[r['username'] for r in rows]}")
        return found[0]

    # -- created_at ------------------------------------------------------------

    def test_a_new_account_is_listed_with_the_date_it_was_made(self):
        self.assertIsNotNone(self._listed(self.name)["created_at"])

    def test_the_created_date_survives_a_rename(self):
        """The row moves under ON UPDATE CASCADE; it is not recreated."""
        before = self._listed(self.name)["created_at"]
        renamed = f"{self.name}-r"
        moved = self.admin.patch(f"/api/users/{self.name}", json={"username": renamed})
        self.assertEqual(moved.status_code, 200, moved.text)
        self.addCleanup(self.admin.delete, f"/api/users/{renamed}")
        self.assertEqual(self._listed(renamed)["created_at"], before)

    # -- password_changed_at ---------------------------------------------------

    def test_a_new_account_has_never_changed_its_password(self):
        """The password it has is the one it was given, which is not a change.
        The screen shows nothing at all for this, so it must be null and not a
        date standing in for one."""
        self.assertIsNone(self._changed_at(self._as_user()))

    def test_changing_your_own_password_stamps_it(self):
        who = self._as_user()
        done = who.post(
            "/api/auth/password", json={"current_password": FIRST, "new_password": SECOND}
        )
        self.assertEqual(done.status_code, 200, done.text)
        self.assertIsNotNone(self._changed_at(self._as_user(SECOND)))

    def test_an_administrative_reset_stamps_it_too(self):
        """Somebody else set it, but it was still changed - and the owner is
        the person who most needs to be told that it was."""
        reset = self.admin.patch(f"/api/users/{self.name}", json={"password": SECOND})
        self.assertEqual(reset.status_code, 200, reset.text)
        self.assertIsNotNone(self._changed_at(self._as_user(SECOND)))

    def test_a_role_change_does_not_stamp_it(self):
        changed = self.admin.patch(f"/api/users/{self.name}", json={"role": ROLE_ADMIN})
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertIsNone(self._changed_at(self._as_user()))

    def test_a_rename_does_not_stamp_it(self):
        renamed = f"{self.name}-r"
        moved = self.admin.patch(f"/api/users/{self.name}", json={"username": renamed})
        self.assertEqual(moved.status_code, 200, moved.text)
        self.addCleanup(self.admin.delete, f"/api/users/{renamed}")
        self.assertIsNone(self._changed_at(self._as_user(FIRST, renamed)))

    def test_an_earlier_change_is_not_undone_by_a_later_role_edit(self):
        """The CASE in the upsert has to carry the existing value forward, not
        overwrite it with NULL every time something else about the row moves."""
        who = self._as_user()
        who.post("/api/auth/password", json={"current_password": FIRST, "new_password": SECOND})
        stamped = self._changed_at(self._as_user(SECOND))
        self.assertIsNotNone(stamped)
        self.admin.patch(f"/api/users/{self.name}", json={"role": ROLE_ADMIN})
        self.assertEqual(self._changed_at(self._as_user(SECOND)), stamped)

    # -- who is told what ------------------------------------------------------

    def test_the_users_list_does_not_report_anyone_elses_password_age(self):
        """Managing an account should not come with a reading of how long its
        owner has left their password alone."""
        self.assertNotIn("password_changed_at", self._listed(self.name))


if __name__ == "__main__":
    unittest.main()
