"""Accounts, roles and domain grants, against the PostgreSQL store."""

from __future__ import annotations

import unittest

from tests import _env

from app.auth import Principal, visible_to
from app.db import db
from app.domains import DomainCreate, DomainStore
from app.users import ROLE_ADMIN, ROLE_VIEWER, UserStore


def clean() -> tuple[UserStore, DomainStore]:
    """Empty tables and fresh stores. CASCADE because grants point at both."""
    db.execute("TRUNCATE users, domains, user_domains, audit_log RESTART IDENTITY CASCADE")
    users, domains = UserStore(), DomainStore()
    users._cache.clear()
    domains._cache.clear()
    return users, domains


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.users, self.domains = clean()
        self.domains.add(DomainCreate(name="Prod"))
        self.domains.add(DomainCreate(name="Lab"))

    def tearDown(self):
        _env.reset_database()

    def test_upsert_round_trips_role_and_domains(self):
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, domains=["prod", "lab"])
        record = self.users.record("alice")
        self.assertEqual(record.role, ROLE_VIEWER)
        self.assertEqual(sorted(record.domains), ["lab", "prod"])
        self.assertFalse(record.is_admin)

    def test_upsert_only_touches_the_fields_it_is_given(self):
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, domains=["prod"])
        self.users.upsert("alice", role=ROLE_VIEWER, domains=["lab"])
        self.assertEqual(self.users.record("alice").password, "h")
        self.users.upsert("alice", hashed="h2")
        self.assertEqual(self.users.record("alice").domains, ["lab"])

    def test_a_new_user_without_a_password_is_refused(self):
        with self.assertRaises(ValueError):
            self.users.upsert("nobody", role=ROLE_VIEWER)

    def test_set_password_keeps_the_role_and_the_grants(self):
        # A viewer changing their own password must not become an admin.
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, domains=["prod"])
        self.users.set_password("alice", "h2")
        record = self.users.record("alice")
        self.assertEqual(record.password, "h2")
        self.assertEqual(record.role, ROLE_VIEWER)
        self.assertEqual(record.domains, ["prod"])

    def test_promoting_to_admin_drops_the_grants(self):
        # An admin is not limited to a list, so it must not keep one - a stored
        # grant would silently come back if the account were demoted later.
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, domains=["prod"])
        self.users.upsert("alice", role=ROLE_ADMIN)
        self.assertEqual(self.users.record("alice").domains, [])

    def test_all_returns_plain_hashes_for_auth(self):
        self.users.upsert("alice", hashed="h1", role=ROLE_VIEWER, domains=["prod"])
        self.users.upsert("root", hashed="h2", role=ROLE_ADMIN)
        self.assertEqual(self.users.all(), {"alice": "h1", "root": "h2"})

    def test_public_hides_the_password_and_empties_an_admin_scope(self):
        self.users.upsert("root", hashed="secret", role=ROLE_ADMIN)
        public = self.users.record("root").public()
        self.assertNotIn("password", public)
        self.assertEqual(public["domains"], [])

    def test_delete(self):
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, domains=["prod"])
        self.assertTrue(self.users.delete("alice"))
        self.assertIsNone(self.users.record("alice"))
        self.assertFalse(self.users.delete("alice"))

    def test_deleting_a_user_removes_their_grants(self):
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, domains=["prod"])
        self.users.delete("alice")
        rows = db.query("SELECT count(*) FROM user_domains WHERE username = 'alice'")
        self.assertEqual(rows[0][0], 0)

    def test_admins_lists_only_admins(self):
        self.users.upsert("root", hashed="h", role=ROLE_ADMIN)
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, domains=["prod"])
        self.assertEqual(self.users.admins(), ["root"])

    def test_is_empty_drives_the_setup_screen(self):
        self.assertTrue(self.users.is_empty())
        self.users.upsert("root", hashed="h", role=ROLE_ADMIN)
        self.assertFalse(self.users.is_empty())

    def test_deleting_a_domain_revokes_it_from_every_account(self):
        # The foreign key does this, not application code. It is the integrity
        # the two JSON files could not have between them.
        self.users.upsert("a", hashed="h", role=ROLE_VIEWER, domains=["prod", "lab"])
        self.users.upsert("b", hashed="h", role=ROLE_VIEWER, domains=["lab"])
        self.domains.delete("lab")
        self.assertEqual(self.users.record("a").domains, ["prod"])
        self.assertEqual(self.users.record("b").domains, [])

    def test_a_grant_to_an_unknown_domain_is_refused(self):
        # Also the foreign key: a grant can only name a domain that exists.
        with self.assertRaises(Exception):
            self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, domains=["nope"])


class AuditTests(unittest.TestCase):
    def setUp(self):
        self.users, self.domains = clean()

    def tearDown(self):
        _env.reset_database()

    def _actions(self) -> list[tuple]:
        return db.query("SELECT action, actor, subject FROM audit_log ORDER BY id")

    def test_every_account_change_is_recorded_with_who_did_it(self):
        self.users.upsert("alice", hashed="h", role=ROLE_ADMIN, actor="root")
        self.users.upsert("alice", role=ROLE_ADMIN, actor="root")
        self.users.delete("alice", actor="root")
        self.assertEqual(
            self._actions(),
            [
                ("user.created", "root", "alice"),
                ("user.updated", "root", "alice"),
                ("user.deleted", "root", "alice"),
            ],
        )

    def test_the_grant_itself_is_in_the_detail(self):
        self.domains.add(DomainCreate(name="Prod"), actor="root")
        self.users.upsert("alice", hashed="h", role=ROLE_VIEWER, domains=["prod"], actor="root")
        rows = db.query("SELECT detail FROM audit_log WHERE action = 'user.created'")
        self.assertEqual(rows[0][0]["domains"], ["prod"])
        self.assertEqual(rows[0][0]["role"], ROLE_VIEWER)

    def test_domain_changes_are_recorded_too(self):
        self.domains.add(DomainCreate(name="Prod"), actor="root")
        self.domains.delete("prod", actor="root")
        self.assertEqual(
            [a for a, _, _ in self._actions()], ["domain.created", "domain.deleted"]
        )


class VisibilityTests(unittest.TestCase):
    """`visible_to` is the single rule the whole inventory filter rests on."""

    admin = Principal(username="root", role=ROLE_ADMIN, domains=())
    viewer = Principal(username="alice", role=ROLE_VIEWER, domains=("prod",))

    def test_an_admin_sees_everything_including_unassigned(self):
        self.assertTrue(visible_to(self.admin, "prod"))
        self.assertTrue(visible_to(self.admin, "lab"))
        self.assertTrue(visible_to(self.admin, None))
        self.assertIsNone(self.admin.scope())

    def test_a_viewer_sees_only_granted_domains(self):
        self.assertTrue(visible_to(self.viewer, "prod"))
        self.assertFalse(visible_to(self.viewer, "lab"))
        self.assertEqual(self.viewer.scope(), {"prod"})

    def test_an_unassigned_server_is_hidden_from_a_viewer(self):
        # The safer reading of "only the assigned domain servers": a machine
        # that has just been discovered and not yet filed must not appear to
        # everyone before somebody decides where it belongs.
        self.assertFalse(visible_to(self.viewer, None))
        self.assertFalse(visible_to(self.viewer, ""))

    def test_a_viewer_with_no_grants_sees_nothing(self):
        nobody = Principal(username="n", role=ROLE_VIEWER, domains=())
        self.assertFalse(visible_to(nobody, "prod"))
        self.assertFalse(visible_to(nobody, None))
        self.assertEqual(nobody.scope(), set())

    def test_anonymous_is_not_narrowed_here(self):
        # None means "no principal", which happens only when auth is off or
        # reads are open; require_read decides that, not this function.
        self.assertTrue(visible_to(None, "anything"))


if __name__ == "__main__":
    unittest.main()
