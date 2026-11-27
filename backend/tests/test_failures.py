"""What happens when the disk, the file or the database refuses.

These are the paths nobody exercises by using the product, which is exactly
why they are the ones that fail when it matters: the first time a volume fills
up should not be the first time the code that handles a full volume runs.

The rule being enforced throughout is that a failed write leaves the previous
state intact. Not "returns an error" - *leaves the previous state intact*. An
inventory that is half-written, or a file_sd document that no longer matches
the inventory, is worse than a request that failed, because the request that
failed is visible and the mismatch is not.

Run against a temporary directory and the test database, never the real store.
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests import _env
from tests._helpers import fresh_store, stored_rows

from app.db import db
from app.models import OSKind, Server
from app.store import InventoryUnavailable, ServerStore, UnreadableDocument


def _server(name: str, address: str) -> Server:
    return Server(name=name, addresses=[address], os=OSKind.linux, port=9100)


class DiskFullTests(unittest.TestCase):
    """OSError on write - a full volume, a revoked permission, a lost mount."""

    def setUp(self):
        self.store = fresh_store()
        self.store.add(_server("before", "10.0.0.1"))

    def test_a_failed_inventory_write_leaves_the_previous_inventory(self):
        original = self.store.list()
        with mock.patch("app.store.atomic_write", side_effect=OSError("No space left on device")):
            with self.assertRaises(OSError):
                self.store.add(_server("during", "10.0.0.2"))
        self.assertEqual([s.name for s in self.store.list()], [s.name for s in original])

    def test_a_failed_inventory_write_leaves_the_targets_file_matching(self):
        """file_sd is written first, so a failed inventory write has to put it
        back - otherwise Prometheus scrapes a server the inventory does not
        have."""
        before = Path(self.store.targets_file).read_text(encoding="utf-8")
        with mock.patch("app.store.atomic_write", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.store.add(_server("ghost", "10.0.0.3"))
        after = Path(self.store.targets_file).read_text(encoding="utf-8")
        self.assertEqual(json.loads(before), json.loads(after),
                         "the targets file was left describing a server the inventory lost")

    def test_a_read_only_store_does_not_corrupt_what_is_there(self):
        good = stored_rows()
        with mock.patch("app.store.atomic_write", side_effect=PermissionError("Access is denied")):
            with self.assertRaises(PermissionError):
                self.store.add(_server("denied", "10.0.0.4"))
        self.assertEqual(stored_rows(), good)

    def test_a_failed_database_write_puts_the_targets_file_back(self):
        """file_sd is written first, so a table write that fails has to put it
        back - otherwise Prometheus scrapes a server the inventory does not
        have."""
        before = Path(self.store.targets_file).read_text(encoding="utf-8")
        with mock.patch.object(db, "transaction", side_effect=RuntimeError("the write failed")):
            with self.assertRaises(RuntimeError):
                self.store.add(_server("ghost", "10.0.0.3"))
        after = Path(self.store.targets_file).read_text(encoding="utf-8")
        self.assertEqual(json.loads(before), json.loads(after))
        self.assertEqual([r["name"] for r in stored_rows()], ["before"])


class OldFileTests(unittest.TestCase):
    """The old servers.json, on its way into an empty table.

    A damaged one must REFUSE, not read as empty: reading it as "no servers"
    would leave the new table empty and the old file deleted, turning a
    recoverable disk problem into permanent data loss. What the refusal must
    not be is inscrutable: the API turns it into a 503 that names the
    problem instead of a bare 500.
    """

    def setUp(self):
        db.execute("TRUNCATE servers")
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.path = self.root / "servers.json"

    def build(self) -> ServerStore:
        return ServerStore(self.path, self.root / "targets" / "servers.json")

    def test_no_old_file_is_an_empty_inventory(self):
        """Absent is not corrupt: a new install has no file and that is normal."""
        self.assertEqual(self.build().list(), [])

    def test_the_old_file_is_imported_once_and_then_deleted(self):
        self.path.write_text(json.dumps([
            {"id": "a1", "name": "alpha", "addresses": ["10.0.0.1"], "os": "linux", "port": 9100},
            {"id": "b2", "name": "bravo", "addresses": ["10.0.0.2"], "os": "windows", "port": 9182},
        ]), encoding="utf-8")
        st = self.build()
        self.assertEqual([s.name for s in st.list()], ["alpha", "bravo"])
        self.assertFalse(self.path.exists(), "imported, so deleted")
        self.assertEqual([r["id"] for r in stored_rows()], ["a1", "b2"])
        targets = json.loads((self.root / "targets" / "servers.json").read_text(encoding="utf-8"))
        self.assertEqual(sorted(t for group in targets for t in group["targets"]),
                         ["10.0.0.1:9100", "10.0.0.2:9182"], "file_sd written from the imported fleet")
        audit = db.query("SELECT detail FROM audit_log WHERE action = 'servers.restored' ORDER BY id DESC LIMIT 1")
        self.assertEqual(audit[0][0], {"source": "servers.json", "count": 2})

    def test_the_mirror_wins_over_the_old_file(self):
        """The mirror is rewritten on every change; the old file never is."""
        self.path.write_text(json.dumps([
            {"id": "old", "name": "stale", "addresses": ["10.0.0.1"], "os": "linux"}]), encoding="utf-8")
        (self.root / "servers.mirror.json").write_text(json.dumps({"servers": [
            {"id": "new", "name": "fresh", "addresses": ["10.0.0.5"], "os": "linux"}]}), encoding="utf-8")
        self.assertEqual([s.name for s in self.build().list()], ["fresh"])

    def test_an_old_file_beside_a_table_with_rows_is_left_alone(self):
        self.build().add(_server("real", "10.0.0.9"))
        self.path.write_text("[]", encoding="utf-8")
        self.assertEqual([s.name for s in self.build().list()], ["real"])
        self.assertTrue(self.path.exists())

    def test_a_truncated_file_refuses_rather_than_reading_empty(self):
        self.path.write_text('[{"name": "hal', encoding="utf-8")
        with self.assertRaises(json.JSONDecodeError):
            self.build()
        self.assertEqual(self.path.read_text(encoding="utf-8"), '[{"name": "hal', "never deleted")

    def test_an_empty_file_refuses_rather_than_reading_empty(self):
        self.path.write_text("", encoding="utf-8")
        with self.assertRaises(json.JSONDecodeError):
            self.build()

class CorruptInventoryReportTests(unittest.TestCase):
    """What the API says when the inventory cannot be read."""

    def test_the_api_reports_a_corrupt_inventory_instead_of_a_bare_500(self):
        """A probe has to be able to tell this from a dead service."""
        from fastapi.testclient import TestClient

        from app import ratelimit
        from app.main import app

        ratelimit.reset()
        client = TestClient(app, base_url="http://testserver", raise_server_exceptions=False)
        # What store.read_json raises for a corrupt file on disk. A bare
        # JSONDecodeError is no longer taken to mean local data - see
        # UpstreamJSONTests below.
        boom = UnreadableDocument(Path("servers.json"), json.JSONDecodeError("Expecting value", "", 0))
        with mock.patch("app.main.store.list", side_effect=boom):
            health = client.get("/api/health")
            listing = client.get("/api/servers")

        self.assertEqual(health.status_code, 503, "health should say unavailable")
        body = health.json()
        self.assertFalse(body["inventory_readable"])
        self.assertIsNotNone(body["inventory_error"])
        self.assertEqual(body["status"], "degraded")
        # ...and the rest of the reading survives, so the operator still learns
        # whether the database and Prometheus are fine.
        self.assertIn("database", body)
        # `system` used to be checked here. It is no longer returned to an
        # anonymous caller (app/redact.py: it is this host's hardware), so the
        # "rest of the reading survives" claim is made against fields that are
        # still public - which is what the test was ever about.
        self.assertIn("prometheus", body)
        self.assertIn("targets_writable", body)

        self.assertEqual(listing.status_code, 503, "a corrupt store is not a 500")
        self.assertIn("unreadable", listing.json()["detail"])


class UpstreamJSONTests(unittest.TestCase):
    """A bare JSONDecodeError is not local data. Every document on this disk
    is read through store.read_json, which raises UnreadableDocument; anything
    else that failed to parse came from another service."""

    def test_it_is_a_502_that_does_not_say_restore_from_backup(self):
        from fastapi.testclient import TestClient

        from app import ratelimit
        from app.main import app

        ratelimit.reset()
        client = TestClient(app, base_url="http://testserver", raise_server_exceptions=False)
        with mock.patch("app.main.store.list", side_effect=json.JSONDecodeError("Expecting value", "<html>", 0)):
            r = client.get("/api/servers")
        self.assertEqual(r.status_code, 502)
        self.assertNotIn("backup", r.json()["detail"])
        self.assertIn("not affected", r.json()["detail"])

    def test_a_corrupt_file_is_raised_as_an_unreadable_document(self):
        db.execute("TRUNCATE servers")
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        (root / "servers.json").write_text("{broken", encoding="utf-8")
        with self.assertRaises(UnreadableDocument) as caught:
            ServerStore(root / "servers.json", root / "targets" / "servers.json")
        self.assertIsInstance(caught.exception, json.JSONDecodeError)
        self.assertEqual(caught.exception.path, root / "servers.json")


class InventoryDegradedTests(unittest.TestCase):
    """PostgreSQL down: the fleet reads from the mirror, and changes are refused."""

    def setUp(self):
        self.store = fresh_store()
        self.store.add(_server("kept", "10.0.0.1"))

    def test_reads_come_from_the_mirror_and_writes_are_refused(self):
        down = mock.patch.object(db, "query", side_effect=RuntimeError("connection refused"))
        with down, mock.patch.object(db, "available", return_value=False):
            self.assertEqual([s.name for s in self.store.list()], ["kept"])
            with self.assertRaises(InventoryUnavailable):
                self.store.add(_server("later", "10.0.0.2"))
        self.assertEqual([r["name"] for r in stored_rows()], ["kept"])

    def test_the_api_answers_a_refused_change_with_a_503(self):
        import asyncio

        from app.main import _inventory_unavailable

        r = asyncio.run(_inventory_unavailable(None, InventoryUnavailable("the database is unreachable")))
        self.assertEqual(r.status_code, 503)
        self.assertIn("database is unreachable", json.loads(r.body)["detail"])


class DatabaseDownTests(unittest.TestCase):
    """The database is allowed to be unreachable; the app is not allowed to
    fall over when it is."""

    def test_available_is_false_rather_than_raising(self):
        from app.db import db

        with mock.patch.object(type(db), "connection", side_effect=Exception("no route to host")):
            self.assertFalse(db.available())

    def test_stats_are_empty_rather_than_raising(self):
        from app.db import db

        with mock.patch.object(type(db), "query", side_effect=Exception("connection reset")):
            self.assertEqual(db.stats(), {})

    def test_health_still_answers_when_the_database_is_down(self):
        """A probe has to get an answer, especially when something is wrong."""
        from fastapi.testclient import TestClient

        from app import ratelimit
        from app.main import app

        ratelimit.reset()
        with mock.patch("app.main.db.available", return_value=False):
            r = TestClient(app, base_url="http://testserver").get("/api/health")
        self.assertIn(r.status_code, (200, 503))
        body = r.json()
        self.assertFalse(body["database"]["reachable"])
        self.assertIn(
            "targets_writable", body, "the rest of the reading vanished with the database"
        )


if __name__ == "__main__":
    unittest.main()
