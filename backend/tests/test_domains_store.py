"""The domain store: slugs, edits, degraded reads and recovery.

Domains are tested from the outside in several places - test_users.py leans on
them for grants, test_domain_admin.py for visibility, test_consistency.py for
the delete-and-unassign dance. What none of them touch is the store's own
recovery half, which matters for the same reason the accounts' does: the
mirror is the only copy of the domain list if the cluster is lost, and a
domain that does not come back takes every grant to it with it.

The slug is here too. It is the primary key and it is derived from a display
name a person typed, so the derivation is load-bearing: two names that slug
the same are one domain, and a name that slugs to nothing would collide with
the next such name.
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests import _env

from app.db import DOMAINS_MIRROR, db
from app.domains import Domain, DomainCreate, DomainStore, slugify


def empty_tables() -> None:
    db.execute("TRUNCATE users, domains, user_domains, audit_log RESTART IDENTITY CASCADE")


def fresh() -> DomainStore:
    store = DomainStore()
    store._cache.clear()
    return store


def write_mirror(domains: list) -> None:
    DOMAINS_MIRROR.path.parent.mkdir(parents=True, exist_ok=True)
    DOMAINS_MIRROR.path.write_text(
        json.dumps({"_comment": "test", "domains": domains}, indent=2), encoding="utf-8"
    )


def row(domain_id="prod", name="Prod", description=None) -> dict:
    return {"id": domain_id, "name": name, "description": description,
            "created_at": "2026-01-02T03:04:05+00:00"}


def tmp_file(body: str) -> Path:
    path = Path(tempfile.mkdtemp(prefix="unidash-legacy-", dir=_env.TMP)) / "domains.json"
    path.write_text(body, encoding="utf-8")
    return path


class SlugTests(unittest.TestCase):
    def test_a_display_name_becomes_a_stable_id(self):
        self.assertEqual(slugify("Production DB"), "production-db")

    def test_case_and_surrounding_space_do_not_change_it(self):
        self.assertEqual(slugify("  PROD  "), "prod")

    def test_punctuation_runs_collapse_to_one_separator(self):
        self.assertEqual(slugify("Prod // DB (eu)"), "prod-db-eu")

    def test_it_never_starts_or_ends_with_a_separator(self):
        self.assertEqual(slugify("--Prod--"), "prod")

    def test_a_name_with_no_alphanumerics_gets_a_unique_fallback(self):
        """An empty id would be the same id for every such name, so the
        second emoji domain would read as the first one already existing."""
        slug = slugify("🙂")
        self.assertTrue(slug.startswith("domain-"))
        self.assertGreater(len(slug), len("domain-"))

    def test_two_names_that_slug_the_same_are_the_same_domain(self):
        # They would be indistinguishable in a label and in a filter, so the
        # primary key treats them as one rather than letting both exist.
        self.assertEqual(slugify("Prod DB"), slugify("prod-db"))


class EditTests(unittest.TestCase):
    def setUp(self):
        empty_tables()
        self.addCleanup(_env.reset_database)
        self.store = fresh()
        self.domain = self.store.add(DomainCreate(name="Prod", description="the live one"))

    def test_the_name_and_description_can_be_changed(self):
        changed = Domain(**{**self.domain.model_dump(), "name": "Production",
                            "description": "renamed"})
        self.store.replace(changed, actor="root")
        stored = self.store.get("prod")
        self.assertEqual(stored.name, "Production")
        self.assertEqual(stored.description, "renamed")

    def test_the_id_does_not_follow_the_name(self):
        """Grants point at the id. Re-slugging a rename would silently revoke
        every one of them."""
        changed = Domain(**{**self.domain.model_dump(), "name": "Production"})
        self.store.replace(changed)
        self.assertEqual(self.store.get("prod").id, "prod")
        self.assertIsNone(self.store.get("production"))

    def test_the_edit_is_audited_with_the_new_name(self):
        changed = Domain(**{**self.domain.model_dump(), "name": "Production"})
        self.store.replace(changed, actor="root")
        rows = db.query(
            "SELECT actor, subject, detail FROM audit_log WHERE action = 'domain.updated'"
        )
        self.assertEqual(rows[0][0], "root")
        self.assertEqual(rows[0][1], "prod")
        self.assertEqual(rows[0][2]["name"], "Production")

    def test_a_description_can_be_cleared(self):
        changed = Domain(**{**self.domain.model_dump(), "description": None})
        self.store.replace(changed)
        self.assertIsNone(self.store.get("prod").description)

    def test_a_duplicate_name_is_refused_on_the_slug_not_the_spelling(self):
        with self.assertRaises(ValueError):
            self.store.add(DomainCreate(name="  prod  "))

    def test_a_blank_name_is_refused_at_the_edge(self):
        # Refused rather than coerced to None, so it fails as a 422 and not as
        # a misleading 409 or a 500 deep inside the store.
        with self.assertRaises(ValueError):
            DomainCreate(name="   ")

    def test_deleting_something_that_is_not_there_is_false(self):
        self.assertFalse(self.store.delete("nope"))


class DegradedReadTests(unittest.TestCase):
    """Postgres is down. The dashboard still has to be able to draw a filter."""

    def setUp(self):
        empty_tables()
        self.addCleanup(_env.reset_database)

    def test_the_list_comes_from_the_mirror(self):
        write_mirror([row("lab", "Lab"), row("prod", "Prod")])
        store = fresh()
        with mock.patch.object(type(db), "query", side_effect=Exception("connection reset")):
            listed = store.list()
        self.assertEqual([d.id for d in listed], ["lab", "prod"])

    def test_the_mirror_is_sorted_the_way_the_query_would_have_been(self):
        # ORDER BY lower(name). A list that reorders itself when the database
        # goes down looks like the domains changed.
        write_mirror([row("zulu", "Zulu"), row("alpha", "alpha"), row("mike", "Mike")])
        store = fresh()
        with mock.patch.object(type(db), "query", side_effect=Exception("down")):
            self.assertEqual([d.id for d in store.list()], ["alpha", "mike", "zulu"])

    def test_one_unreadable_row_does_not_take_the_list_down_with_it(self):
        write_mirror([row("prod", "Prod"), {"id": "broken"}, row("lab", "Lab")])
        store = fresh()
        with mock.patch.object(type(db), "query", side_effect=Exception("down")):
            self.assertEqual([d.id for d in store.list()], ["lab", "prod"])

    def test_a_bare_list_mirror_is_read_as_well_as_the_wrapped_shape(self):
        # An older build wrote the list itself rather than {"domains": [...]}.
        DOMAINS_MIRROR.path.write_text(json.dumps([row()]), encoding="utf-8")
        store = fresh()
        with mock.patch.object(type(db), "query", side_effect=Exception("down")):
            self.assertEqual([d.id for d in store.list()], ["prod"])

    def test_a_mirror_that_is_neither_shape_reads_as_empty(self):
        DOMAINS_MIRROR.path.write_text(json.dumps({"domains": "nonsense"}), encoding="utf-8")
        store = fresh()
        with mock.patch.object(type(db), "query", side_effect=Exception("down")):
            self.assertEqual(store.list(), [])

    def test_an_unreadable_mirror_reads_as_empty(self):
        DOMAINS_MIRROR.path.write_text("{ not json", encoding="utf-8")
        store = fresh()
        with mock.patch.object(type(db), "query", side_effect=Exception("down")):
            self.assertEqual(store.list(), [])


class MirrorRestoreTests(unittest.TestCase):
    def setUp(self):
        empty_tables()
        self.addCleanup(_env.reset_database)

    def test_the_domains_come_back_into_an_empty_table(self):
        write_mirror([row("prod", "Prod", "the live one"), row("lab", "Lab")])
        store = fresh()
        with self.assertLogs("unidash.domains", level="WARNING"):
            self.assertEqual(store.restore_from_mirror(), 2)
        self.assertEqual(sorted(store.ids()), ["lab", "prod"])
        self.assertEqual(store.get("prod").description, "the live one")

    def test_the_original_creation_date_is_kept(self):
        """A restored domain that claims to have been created during the
        recovery has lost the one fact the audit trail hangs off."""
        write_mirror([row()])
        store = fresh()
        with self.assertLogs("unidash.domains", level="WARNING"):
            store.restore_from_mirror()
        self.assertEqual(store.get("prod").created_at.year, 2026)

    def test_it_refuses_to_run_against_a_table_that_has_anything_in_it(self):
        write_mirror([row("prod", "From the mirror")])
        store = fresh()
        store.add(DomainCreate(name="Prod"))
        self.assertEqual(store.restore_from_mirror(), 0)
        self.assertEqual(store.get("prod").name, "Prod")

    def test_an_absent_or_empty_mirror_restores_nothing(self):
        for body in (None, "[]", "{}", '{"domains": []}', '{"domains": "nonsense"}'):
            empty_tables()
            if body is None:
                DOMAINS_MIRROR.path.unlink(missing_ok=True)
            else:
                DOMAINS_MIRROR.path.write_text(body, encoding="utf-8")
            self.assertEqual(fresh().restore_from_mirror(), 0, body)

    def test_an_unreadable_row_is_logged_and_the_rest_still_come_back(self):
        write_mirror([row("prod", "Prod"), {"no": "id"}])
        store = fresh()
        with self.assertLogs("unidash.domains", level="ERROR"):
            self.assertEqual(store.restore_from_mirror(), 1)
        self.assertEqual(store.ids(), {"prod"})

    def test_the_restore_is_audited(self):
        write_mirror([row()])
        with self.assertLogs("unidash.domains", level="WARNING"):
            fresh().restore_from_mirror()
        actions = [a for (a,) in db.query("SELECT action FROM audit_log")]
        self.assertIn("domains.restored_from_mirror", actions)


class LegacyImportTests(unittest.TestCase):
    def setUp(self):
        empty_tables()
        self.addCleanup(_env.reset_database)

    def test_the_pre_database_file_is_imported(self):
        path = tmp_file(json.dumps([row("prod", "Prod"), row("lab", "Lab")]))
        store = DomainStore(legacy_path=path)
        store._cache.clear()
        self.assertEqual(store.import_legacy(), 2)
        self.assertEqual(sorted(store.ids()), ["lab", "prod"])

    def test_it_never_overwrites_a_table_that_already_has_domains(self):
        """The mirror is written on every change, so it is always at least as
        new as the legacy file. Importing first would leave the table
        non-empty and the fresher copy would never be read - which once
        restored one domain out of four."""
        path = tmp_file(json.dumps([row("prod", "From the legacy file")]))
        store = DomainStore(legacy_path=path)
        store._cache.clear()
        store.add(DomainCreate(name="Prod"))
        self.assertEqual(store.import_legacy(), 0)
        self.assertEqual(store.get("prod").name, "Prod")

    def test_no_path_and_a_missing_file_are_both_nothing_to_do(self):
        self.assertEqual(fresh().import_legacy(), 0)
        store = DomainStore(legacy_path=_env.TMP / "absent.json")
        store._cache.clear()
        self.assertEqual(store.import_legacy(), 0)

    def test_an_unreadable_file_is_logged_and_skipped_not_fatal(self):
        # This runs at startup; a corrupt legacy file must not stop the API.
        store = DomainStore(legacy_path=tmp_file("{ not json"))
        store._cache.clear()
        with self.assertLogs("unidash.domains", level="WARNING"):
            self.assertEqual(store.import_legacy(), 0)

    def test_a_file_that_is_not_a_list_of_rows_imports_nothing(self):
        for body in ("{}", "[]", '"prod"'):
            store = DomainStore(legacy_path=tmp_file(body))
            store._cache.clear()
            self.assertEqual(store.import_legacy(), 0, body)

    def test_an_unreadable_row_is_logged_and_the_rest_still_import(self):
        store = DomainStore(legacy_path=tmp_file(json.dumps([row(), {"no": "id"}])))
        store._cache.clear()
        with self.assertLogs("unidash.domains", level="ERROR"):
            self.assertEqual(store.import_legacy(), 1)

    def test_the_import_is_audited(self):
        store = DomainStore(legacy_path=tmp_file(json.dumps([row()])))
        store._cache.clear()
        store.import_legacy()
        actions = [a for (a,) in db.query("SELECT action FROM audit_log")]
        self.assertIn("domains.imported", actions)


if __name__ == "__main__":
    unittest.main()
