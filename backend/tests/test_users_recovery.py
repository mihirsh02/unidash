"""The account store's other half: renaming, degraded reads, and recovery.

test_users.py covers the store while everything works. This covers what
happens when it does not, and those paths are the ones nobody exercises by
hand until the day they need them:

* **Reading through the mirror.** With Postgres down the API has to keep
  serving, and the accounts it serves come from a JSON copy. A mirror written
  by an older build, or edited by somebody, must still read.
* **Restoring from the mirror.** The mirror is the only copy of the accounts
  if the cluster is lost, and a backup nothing can restore from is not a
  backup. It is also one-way and conditional - a mirror that could overwrite a
  live table would be a second source of truth with no locking - so both
  halves of that rule are asserted, not just the working one.
* **Renaming.** The one write that can collide with an existing account, where
  the wrong answer is not an error but a silent merge of two people.

Each of these was written for an incident. The grants-in-a-second-pass detail
in `restore_from_mirror` exists because a grant can only name a domain that
exists, and the domains are restored after the accounts.
"""

from __future__ import annotations

import io
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from tests import _env

from app import users as users_module
from app.db import USERS_MIRROR, db
from app.domains import DomainCreate, DomainStore
from app.users import (
    ROLE_ADMIN,
    ROLE_DOMAIN_ADMIN,
    ROLE_VIEWER,
    UserStore,
    _coerce,
    _when,
    warn_about_env_credentials,
)


def empty_tables() -> None:
    db.execute("TRUNCATE users, domains, user_domains, audit_log RESTART IDENTITY CASCADE")


def fresh() -> UserStore:
    store = UserStore()
    store._cache.clear()
    return store


def write_mirror(users: dict) -> None:
    """Put a mirror on disk in the shape `_mirror` writes."""
    USERS_MIRROR.path.parent.mkdir(parents=True, exist_ok=True)
    USERS_MIRROR.path.write_text(
        json.dumps({"_comment": "test", "users": users}, indent=2), encoding="utf-8"
    )


def tmp_file(name: str, body: str) -> Path:
    path = Path(tempfile.mkdtemp(prefix="unidash-legacy-", dir=_env.TMP)) / name
    path.write_text(body, encoding="utf-8")
    return path


class CoerceTests(unittest.TestCase):
    """One entry from a mirror or a legacy file, turned into a record.

    Everything here is hostile input in the sense that matters: it was written
    by an older build or edited by a person, and the process reading it is the
    one keeping the dashboard alive while the database is down. It may not
    raise.
    """

    def test_a_bare_string_is_the_oldest_shape_and_means_admin(self):
        # users.json once mapped a username straight to a password hash.
        record = _coerce("root", "plain:hunter2")
        self.assertEqual(record.password, "plain:hunter2")
        self.assertEqual(record.role, ROLE_ADMIN)
        self.assertEqual(record.domains, [])

    def test_a_full_entry_round_trips(self):
        record = _coerce("alice", {"password": "h", "role": ROLE_VIEWER, "domains": ["prod"]})
        self.assertEqual(record.role, ROLE_VIEWER)
        self.assertEqual(record.domains, ["prod"])

    def test_something_that_is_neither_reads_as_a_powerless_account(self):
        # A list, a number, null. It must not become an admin by accident,
        # and it has no password, so nothing can sign in as it either.
        for junk in ([], 7, None):
            record = _coerce("odd", junk)
            self.assertEqual(record.role, ROLE_VIEWER, junk)
            self.assertEqual(record.password, "", junk)

    def test_an_unknown_role_falls_back_to_admin_for_a_dict_entry(self):
        # Deliberate: a dict with a role this build does not know came from a
        # NEWER build, and downgrading it silently would lock its owner out.
        self.assertEqual(_coerce("a", {"password": "h", "role": "wizard"}).role, ROLE_ADMIN)

    def test_domains_that_are_not_a_list_are_dropped_rather_than_guessed(self):
        self.assertEqual(_coerce("a", {"password": "h", "domains": "prod"}).domains, [])

    def test_domain_entries_are_coerced_to_strings(self):
        self.assertEqual(_coerce("a", {"password": "h", "domains": [1, "b"]}).domains, ["1", "b"])


class WhenTests(unittest.TestCase):
    """The dates are decoration; the grants are not. Neither is worth failing
    a degraded-mode read over."""

    def test_a_real_timestamp_parses(self):
        self.assertEqual(_when("2026-01-02T03:04:05+00:00").year, 2026)

    def test_absent_reads_as_none(self):
        self.assertIsNone(_when(None))
        self.assertIsNone(_when(""))

    def test_nonsense_reads_as_none_rather_than_raising(self):
        # A mirror written before these fields existed simply has no key; a
        # hand-edited one can have anything.
        self.assertIsNone(_when("last tuesday"))


class DegradedReadTests(unittest.TestCase):
    """Postgres is down. The API still has to say who its users are."""

    def setUp(self):
        empty_tables()
        self.addCleanup(_env.reset_database)
        self.store = fresh()

    def test_a_failed_reread_after_a_write_leaves_the_mirror_alone(self):
        """The refresh used to read through the mirror fallback, so a hiccup
        right after a commit rewrote the mirror from its own stale copy."""
        self.store.upsert("root", hashed="h1", role=ROLE_ADMIN)
        before = USERS_MIRROR.read({})
        self.assertIn("root", before["users"])
        with mock.patch.object(type(db), "query", side_effect=Exception("connection reset")):
            self.store._after_write()
        self.assertEqual(USERS_MIRROR.read({}), before)

    def test_accounts_come_from_the_mirror_when_the_query_fails(self):
        write_mirror({
            "alice": {"password": "plain:wonderland", "role": ROLE_VIEWER, "domains": ["prod"]},
            "root": "plain:legacy",
        })
        store = fresh()
        with mock.patch.object(type(db), "query", side_effect=Exception("connection reset")):
            records = store.records()
        self.assertEqual(sorted(records), ["alice", "root"])
        self.assertEqual(records["alice"].domains, ["prod"])
        self.assertEqual(records["root"].role, ROLE_ADMIN)

    def test_the_dates_survive_the_fall_back(self):
        """Otherwise degraded mode reports every account as brand new and
        every password as never changed - both untrue, both alarming."""
        write_mirror({"alice": {
            "password": "h", "role": ROLE_VIEWER, "domains": [],
            "created_at": "2026-01-02T03:04:05+00:00",
            "password_changed_at": "2026-02-03T04:05:06+00:00",
        }})
        store = fresh()
        with mock.patch.object(type(db), "query", side_effect=Exception("down")):
            record = store.records()["alice"]
        self.assertEqual(record.created_at.year, 2026)
        self.assertEqual(record.password_changed_at.month, 2)

    def test_an_unreadable_mirror_reads_as_no_accounts_not_a_crash(self):
        USERS_MIRROR.path.write_text("{ this is not json", encoding="utf-8")
        store = fresh()
        with mock.patch.object(type(db), "query", side_effect=Exception("down")):
            self.assertEqual(store.records(), {})

    def test_a_mirror_whose_users_key_is_wrong_reads_as_no_accounts(self):
        USERS_MIRROR.path.write_text(json.dumps({"users": ["alice"]}), encoding="utf-8")
        store = fresh()
        with mock.patch.object(type(db), "query", side_effect=Exception("down")):
            self.assertEqual(store.records(), {})


class RenameTests(unittest.TestCase):
    def setUp(self):
        empty_tables()
        self.addCleanup(_env.reset_database)
        self.domains = DomainStore()
        self.domains._cache.clear()
        self.domains.add(DomainCreate(name="Prod"))
        self.store = fresh()
        self.store.upsert("alice", hashed="h", role=ROLE_VIEWER, domains=["prod"])

    def test_the_account_and_its_grants_follow_the_new_name(self):
        self.assertTrue(self.store.rename("alice", "alicia", actor="root"))
        self.assertIsNone(self.store.record("alice"))
        moved = self.store.record("alicia")
        self.assertEqual(moved.password, "h")
        self.assertEqual(moved.domains, ["prod"])

    def test_renaming_something_that_is_not_there_is_false_not_an_error(self):
        self.assertFalse(self.store.rename("nobody", "somebody"))

    def test_a_collision_is_refused_rather_than_merging_two_people(self):
        self.store.upsert("bob", hashed="h2", role=ROLE_ADMIN)
        with self.assertRaises(ValueError):
            self.store.rename("alice", "bob")
        # Both accounts are still there, and bob still has his own password.
        self.assertEqual(self.store.record("bob").password, "h2")
        self.assertIsNotNone(self.store.record("alice"))

    def test_renaming_to_the_same_name_is_a_no_op_that_succeeds(self):
        self.assertTrue(self.store.rename("alice", "alice"))
        self.assertEqual(self.store.record("alice").password, "h")

    def test_the_rename_is_audited_with_both_names(self):
        self.store.rename("alice", "alicia", actor="root")
        rows = db.query("SELECT actor, subject FROM audit_log WHERE action = 'user.renamed'")
        self.assertEqual(rows, [("root", "alice -> alicia")])


class RehashTests(unittest.TestCase):
    """An old hash upgraded in place when its owner signs in."""

    def setUp(self):
        empty_tables()
        self.addCleanup(_env.reset_database)
        self.store = fresh()
        self.store.upsert("alice", hashed="pbkdf2:old", role=ROLE_ADMIN)

    def test_the_hash_is_replaced_and_recorded_as_an_upgrade(self):
        self.assertTrue(self.store.rehash_password("alice", "argon2:new"))
        self.assertEqual(self.store.record("alice").password, "argon2:new")
        actions = [a for (a,) in db.query("SELECT action FROM audit_log")]
        self.assertIn("user.hash_upgraded", actions)

    def test_it_does_not_claim_the_password_changed(self):
        """The owner did not change it; the algorithm behind it did. An audit
        reader who sees 'password changed' has been told something untrue."""
        before = self.store.record("alice").password_changed_at
        self.store.rehash_password("alice", "argon2:new")
        self.assertEqual(self.store.record("alice").password_changed_at, before)
        actions = [a for (a,) in db.query("SELECT action FROM audit_log")]
        self.assertNotIn("user.password_changed", actions)

    def test_an_account_with_no_row_is_not_upgradable_rather_than_an_error(self):
        self.assertFalse(self.store.rehash_password("nobody", "argon2:new"))

    def test_a_database_failure_is_false_not_a_failed_sign_in(self):
        # This runs inside a successful login. An exception here would turn a
        # correct password into a 500.
        with mock.patch.object(type(db), "query", side_effect=Exception("down")):
            self.assertFalse(self.store.rehash_password("alice", "argon2:new"))


class LegacyImportTests(unittest.TestCase):
    """The pre-database users.json, imported once."""

    def setUp(self):
        empty_tables()
        self.addCleanup(_env.reset_database)
        self.domains = DomainStore()
        self.domains._cache.clear()

    def test_accounts_and_their_grants_are_imported(self):
        self.domains.add(DomainCreate(name="Prod"))
        path = tmp_file("users.json", json.dumps({"users": {
            "root": "plain:old",
            "alice": {"password": "h", "role": ROLE_VIEWER, "domains": ["prod"]},
        }}))
        store = UserStore(legacy_path=path)
        self.assertEqual(store.import_legacy(), 2)
        self.assertEqual(store.record("root").role, ROLE_ADMIN)
        self.assertEqual(store.record("alice").domains, ["prod"])

    def test_a_grant_to_a_domain_that_no_longer_exists_does_not_lose_the_account(self):
        """The foreign key would refuse the whole insert for it, so grants are
        applied in a second pass and the unknown one is simply dropped."""
        self.domains.add(DomainCreate(name="Prod"))
        path = tmp_file("users.json", json.dumps({"users": {
            "alice": {"password": "h", "role": ROLE_VIEWER, "domains": ["prod", "gone"]},
        }}))
        store = UserStore(legacy_path=path)
        self.assertEqual(store.import_legacy(), 1)
        self.assertEqual(store.record("alice").domains, ["prod"])

    def test_it_never_overwrites_a_table_that_already_has_accounts(self):
        path = tmp_file("users.json", json.dumps({"users": {"root": "plain:old"}}))
        store = UserStore(legacy_path=path)
        store.upsert("existing", hashed="h", role=ROLE_ADMIN)
        self.assertEqual(store.import_legacy(), 0)
        self.assertIsNone(store.record("root"))

    def test_an_account_with_no_password_is_skipped(self):
        # Importing it would create an account nothing can sign in as, which
        # is a row somebody later has to work out the purpose of.
        path = tmp_file("users.json", json.dumps({"users": {"ghost": {"role": ROLE_ADMIN}}}))
        self.assertEqual(UserStore(legacy_path=path).import_legacy(), 0)

    def test_no_file_and_no_path_are_both_nothing_to_do(self):
        self.assertEqual(UserStore().import_legacy(), 0)
        self.assertEqual(UserStore(legacy_path=_env.TMP / "absent.json").import_legacy(), 0)

    def test_an_unreadable_file_is_logged_and_skipped_not_fatal(self):
        # This runs at startup. A corrupt legacy file must not stop the API.
        path = tmp_file("users.json", "{ not json")
        with self.assertLogs("unidash.users", level="WARNING"):
            self.assertEqual(UserStore(legacy_path=path).import_legacy(), 0)

    def test_a_file_with_nothing_importable_in_it_is_zero(self):
        for body in ("[]", '{"users": []}', '{"users": {}}', '{}'):
            path = tmp_file("users.json", body)
            self.assertEqual(UserStore(legacy_path=path).import_legacy(), 0, body)


class MirrorRestoreTests(unittest.TestCase):
    """Recovering an install whose database was replaced."""

    def setUp(self):
        empty_tables()
        self.addCleanup(_env.reset_database)
        self.domains = DomainStore()
        self.domains._cache.clear()

    def test_the_accounts_come_back_into_an_empty_table(self):
        write_mirror({
            "root": {"password": "plain:hunter2", "role": ROLE_ADMIN, "domains": []},
            "alice": {"password": "h", "role": ROLE_DOMAIN_ADMIN, "domains": ["prod"]},
        })
        store = fresh()
        with self.assertLogs("unidash.users", level="WARNING"):
            self.assertEqual(store.restore_from_mirror(), 2)
        self.assertEqual(store.record("root").password, "plain:hunter2")
        self.assertEqual(store.record("alice").role, ROLE_DOMAIN_ADMIN)

    def test_grants_are_left_for_the_second_pass(self):
        """A grant can only name a domain that exists, and the domains are
        restored after the accounts."""
        write_mirror({"alice": {"password": "h", "role": ROLE_VIEWER, "domains": ["prod"]}})
        store = fresh()
        store.restore_from_mirror()
        self.assertEqual(store.record("alice").domains, [], "restored before the domain existed")

        self.domains.add(DomainCreate(name="Prod"))
        self.assertEqual(store.restore_grants_from_mirror(), 1)
        self.assertEqual(store.record("alice").domains, ["prod"])

    def test_the_second_pass_survives_the_restore_rewriting_the_mirror(self):
        """The regression this pair was losing grants to.

        Restoring an account is a write, every write rewrites the mirror from
        the table, and the table has no grants in it yet - so the file the
        second pass reads has been emptied of the one thing it is looking for
        by the first pass. A recovered install came back with every
        domain_admin and viewer seeing nothing, and nothing said so.
        """
        self.domains.add(DomainCreate(name="Prod"))
        write_mirror({"alice": {"password": "h", "role": ROLE_VIEWER, "domains": ["prod"]}})
        store = fresh()
        store.restore_from_mirror()

        on_disk = json.loads(USERS_MIRROR.path.read_text(encoding="utf-8"))
        self.assertEqual(on_disk["users"]["alice"]["domains"], [],
                         "the trap itself: the file no longer holds the grant")

        self.assertEqual(store.restore_grants_from_mirror(), 1)
        self.assertEqual(store.record("alice").domains, ["prod"])

    def test_the_second_pass_still_reads_the_file_when_it_did_not_follow_a_restore(self):
        # A store that never ran a restore has no remembered copy, and the
        # file is then the only thing there is.
        self.domains.add(DomainCreate(name="Prod"))
        store = fresh()
        store.upsert("alice", hashed="h", role=ROLE_VIEWER)
        write_mirror({"alice": {"password": "h", "role": ROLE_VIEWER, "domains": ["prod"]}})
        self.assertEqual(fresh().restore_grants_from_mirror(), 1)
        self.assertEqual(store.record("alice").domains, ["prod"])

    def test_the_second_pass_drops_a_grant_whose_domain_never_came_back(self):
        write_mirror({"alice": {"password": "h", "role": ROLE_VIEWER, "domains": ["gone"]}})
        store = fresh()
        store.restore_from_mirror()
        self.assertEqual(store.restore_grants_from_mirror(), 0)
        self.assertEqual(store.record("alice").domains, [])

    def test_the_second_pass_does_not_touch_an_account_that_already_has_grants(self):
        # Somebody may have re-granted by hand between the two passes, and the
        # mirror is the older copy of the two.
        self.domains.add(DomainCreate(name="Prod"))
        self.domains.add(DomainCreate(name="Lab"))
        write_mirror({"alice": {"password": "h", "role": ROLE_VIEWER, "domains": ["prod"]}})
        store = fresh()
        store.restore_from_mirror()
        store.upsert("alice", role=ROLE_VIEWER, domains=["lab"])
        self.assertEqual(store.restore_grants_from_mirror(), 0)
        self.assertEqual(store.record("alice").domains, ["lab"])

    def test_the_second_pass_ignores_an_account_that_is_not_in_the_table(self):
        self.domains.add(DomainCreate(name="Prod"))
        write_mirror({"ghost": {"password": "h", "role": ROLE_VIEWER, "domains": ["prod"]}})
        store = fresh()
        self.assertEqual(store.restore_grants_from_mirror(), 0)

    def test_it_refuses_to_run_against_a_table_that_has_anything_in_it(self):
        """One direction, one condition. A mirror that could overwrite a live
        table is a second database with no locking."""
        write_mirror({"root": {"password": "plain:from-mirror", "role": ROLE_ADMIN}})
        store = fresh()
        store.upsert("root", hashed="plain:live", role=ROLE_ADMIN)
        self.assertEqual(store.restore_from_mirror(), 0)
        self.assertEqual(store.record("root").password, "plain:live")

    def test_an_absent_or_empty_mirror_restores_nothing(self):
        for body in (None, "{}", '{"users": {}}', '{"users": "nonsense"}'):
            empty_tables()
            if body is None:
                USERS_MIRROR.path.unlink(missing_ok=True)
            else:
                USERS_MIRROR.path.write_text(body, encoding="utf-8")
            self.assertEqual(fresh().restore_from_mirror(), 0, body)

    def test_an_entry_with_no_password_is_skipped(self):
        write_mirror({"ghost": {"role": ROLE_ADMIN}, "root": {"password": "h", "role": ROLE_ADMIN}})
        store = fresh()
        with self.assertLogs("unidash.users", level="WARNING"):
            self.assertEqual(store.restore_from_mirror(), 1)
        self.assertIsNone(store.record("ghost"))

    def test_the_restore_is_audited(self):
        write_mirror({"root": {"password": "h", "role": ROLE_ADMIN}})
        with self.assertLogs("unidash.users", level="WARNING"):
            fresh().restore_from_mirror()
        actions = [a for (a,) in db.query("SELECT action FROM audit_log")]
        self.assertIn("users.restored_from_mirror", actions)


class StaleEnvironmentTests(unittest.TestCase):
    """UNIDASH_USERS and friends are no longer read.

    A variable that looks like it is configuring a password and silently is
    not is worse than one that is absent, so the log has to say so.
    """

    def test_each_stale_variable_is_named(self):
        with mock.patch.dict("os.environ", {"UNIDASH_USERS": "root:x",
                                            "UNIDASH_ADMIN_PASSWORD": "hunter2"}):
            with self.assertLogs("unidash.users", level="WARNING") as caught:
                warn_about_env_credentials()
        message = caught.output[0]
        self.assertIn("UNIDASH_USERS", message)
        self.assertIn("UNIDASH_ADMIN_PASSWORD", message)
        self.assertIn("are set but IGNORED", message)
        self.assertIn("create-admin", message, "the warning has to say what to do instead")

    def test_one_variable_reads_as_singular(self):
        with mock.patch.dict("os.environ", {"UNIDASH_ADMIN_USER": "root"}):
            with self.assertLogs("unidash.users", level="WARNING") as caught:
                warn_about_env_credentials()
        self.assertIn("is set but IGNORED", caught.output[0])

    def test_a_clean_environment_says_nothing(self):
        env = {n: "" for n in ("UNIDASH_USERS", "UNIDASH_ADMIN_USER", "UNIDASH_ADMIN_PASSWORD")}
        with mock.patch.dict("os.environ", env):
            with mock.patch.object(users_module.log, "warning") as warn:
                warn_about_env_credentials()
        warn.assert_not_called()


class CreateAdminCommandTests(unittest.TestCase):
    """`python -m app.users create-admin` - the lock-out escape hatch.

    The only way back in when the last admin's password is gone, so its
    refusals have to be exact: it creates, it never overwrites, and it does
    not accept a password the login screen would later reject.
    """

    def setUp(self):
        empty_tables()
        self.addCleanup(_env.reset_database)

    def run_cli(self, argv, passwords=()):
        answers = list(passwords)
        err = io.StringIO()
        out = io.StringIO()
        with mock.patch("sys.argv", argv), \
             mock.patch("getpass.getpass", side_effect=answers or Exception("not asked")), \
             mock.patch("sys.stderr", err), \
             mock.patch("sys.stdout", out):
            code = users_module._cli()
        return code, out.getvalue() + err.getvalue()

    def test_it_creates_an_admin(self):
        code, output = self.run_cli(["app.users", "create-admin", "root"],
                                    ["longenoughpassword", "longenoughpassword"])
        self.assertEqual(code, 0)
        self.assertIn("created", output)
        record = fresh().record("root")
        self.assertEqual(record.role, ROLE_ADMIN)
        self.assertNotIn("longenoughpassword", record.password, "stored in the clear")

    def test_no_arguments_prints_the_usage(self):
        code, output = self.run_cli(["app.users"])
        self.assertEqual(code, 2)
        self.assertIn("usage:", output)

    def test_an_unknown_subcommand_prints_the_usage(self):
        self.assertEqual(self.run_cli(["app.users", "delete-admin", "root"])[0], 2)

    def test_a_username_with_a_separator_in_it_is_refused(self):
        # '|' and ':' are the separators the old UNIDASH_USERS format used;
        # a name containing one is a name that cannot round-trip.
        for name in ("a|b", "a:b", "   "):
            code, output = self.run_cli(["app.users", "create-admin", name])
            self.assertEqual(code, 2, name)
            self.assertIn("may not be empty", output)

    def test_it_refuses_to_overwrite_an_existing_account(self):
        fresh().upsert("root", hashed="plain:live", role=ROLE_ADMIN)
        code, output = self.run_cli(["app.users", "create-admin", "root"])
        self.assertEqual(code, 1)
        self.assertIn("already exists", output)
        self.assertEqual(fresh().record("root").password, "plain:live")

    def test_a_short_password_is_refused_here_too(self):
        """Otherwise the escape hatch makes an account the login screen's own
        rules would not have allowed."""
        code, output = self.run_cli(["app.users", "create-admin", "root"], ["short", "short"])
        self.assertEqual(code, 2)
        self.assertIn("at least", output)
        self.assertIsNone(fresh().record("root"))

    def test_a_mistyped_confirmation_creates_nothing(self):
        code, output = self.run_cli(["app.users", "create-admin", "root"],
                                    ["longenoughpassword", "longenoughpasswrod"])
        self.assertEqual(code, 2)
        self.assertIn("did not match", output)
        self.assertIsNone(fresh().record("root"))

    def test_an_unreachable_database_says_so_rather_than_asking_for_a_password(self):
        with mock.patch.object(type(db), "ensure_schema", return_value=False):
            code, output = self.run_cli(["app.users", "create-admin", "root"])
        self.assertEqual(code, 1)
        self.assertIn("cannot reach the database", output)


class PublicShapeTests(unittest.TestCase):
    def test_created_at_is_serialised_and_password_changed_at_is_not(self):
        """Managing somebody does not come with a reading of how long they
        have left their password alone; that rides on their own session."""
        record = _coerce("alice", {"password": "h", "role": ROLE_VIEWER, "domains": ["prod"]})
        record.created_at = datetime(2026, 1, 2, tzinfo=timezone.utc)
        public = record.public()
        self.assertEqual(public["created_at"], "2026-01-02T00:00:00+00:00")
        self.assertNotIn("password_changed_at", public)
        self.assertNotIn("password", public)

    def test_a_record_with_no_created_at_serialises_as_null(self):
        self.assertIsNone(_coerce("a", "h").public()["created_at"])

    def test_the_three_roles_answer_the_three_permission_questions(self):
        admin = _coerce("a", {"password": "h", "role": ROLE_ADMIN})
        domain_admin = _coerce("b", {"password": "h", "role": ROLE_DOMAIN_ADMIN})
        viewer = _coerce("c", {"password": "h", "role": ROLE_VIEWER})

        self.assertEqual([r.is_admin for r in (admin, domain_admin, viewer)],
                         [True, False, False])
        self.assertEqual([r.is_domain_admin for r in (admin, domain_admin, viewer)],
                         [False, True, False])
        # can_write means "may change SOME servers", which is the narrower
        # permission that exists so is_admin was not widened to cover it.
        self.assertEqual([r.can_write for r in (admin, domain_admin, viewer)],
                         [True, True, False])


if __name__ == "__main__":
    unittest.main()
