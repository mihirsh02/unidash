"""restore.py's refusals and the database half of a restore (deploy/restore.py),
with pg_restore and the API's health check stood in for."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

from tests import _env
from tests import test_backup_history as history
from tests import test_backup_settings as settings_tests
from tests.test_backup_settings import load

URL = "postgresql://unidash:pw@db:5432/unidash"


class RestoreMainTests(unittest.TestCase):
    setUp = settings_tests.RestoreSettingsTests.setUp

    def main(self, *argv, url=None, up=False):
        printed = []
        argv = ("--backups", str(self.out), "--data-dir", str(self.data), "--api-url", "", *argv)
        with mock.patch.object(sys, "argv", ["restore.py", *argv]), \
                mock.patch.object(self.restore.backup, "database_url", return_value=url), \
                mock.patch.object(self.restore, "api_is_up", return_value=up), \
                mock.patch("builtins.print", side_effect=lambda *a, **k: printed.append(" ".join(map(str, a)))):
            code = self.restore.main()
        return code, "\n".join(printed)

    def with_database(self):
        manifest = json.loads((self.run_dir / "manifest.json").read_text(encoding="utf-8"))
        manifest["database"] = True
        manifest["objects_in_dump"] = 42
        (self.run_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

    def test_list_prints_every_verified_run_and_fails_when_there_is_none(self):
        code, out = self.main("--list")
        self.assertEqual((code, out), (0, str(self.run_dir)))
        empty = self.tmp / "empty"
        empty.mkdir()
        code, out = self.main("--list", "--backups", str(empty))
        self.assertEqual(code, 1)
        self.assertIn("no verified runs", out)
        self.assertEqual(self.restore.runs(self.tmp / "missing"), [])

    def test_latest_with_no_runs_is_refused_and_no_run_named_is_an_error(self):
        empty = self.tmp / "empty"
        empty.mkdir()
        code, _ = self.main("--latest", "--backups", str(empty))
        self.assertEqual(code, self.restore.REFUSED)
        with mock.patch("sys.stderr"), self.assertRaises(SystemExit):
            self.main()

    def test_latest_restores_the_newest_run_and_snapshots_what_was_there(self):
        (self.data / "servers.json").write_text('[{"today": 1}]', encoding="utf-8")
        code, out = self.main("--latest", "--confirm")
        self.assertEqual(code, 0, out)
        self.assertEqual((self.data / "servers.json").read_text(encoding="utf-8"), "[]")
        (snap,) = self.out.glob("pre-restore-*")
        self.assertEqual((snap / "data" / "servers.json").read_text(encoding="utf-8"), '[{"today": 1}]')

    def test_a_history_restore_of_something_that_is_not_a_run_is_refused(self):
        code, out = self.main("--backup", str(self.tmp), "--prometheus")
        self.assertEqual(code, self.restore.REFUSED)
        self.assertIn("no manifest.json", out)

    def test_an_unreadable_key_file_is_refused(self):
        code, out = self.main("--backup", str(self.run_dir), "--key-file", str(self.tmp / "nope"))
        self.assertEqual(code, self.restore.REFUSED)
        self.assertIn("the backup key", out)

    def test_a_run_that_does_not_verify_is_refused(self):
        with mock.patch.object(self.restore.backup, "verify_only", side_effect=SystemExit("checksum differs")):
            code, out = self.main("--backup", str(self.run_dir), "--confirm")
        self.assertEqual(code, self.restore.REFUSED)
        self.assertIn("does not verify", out)

    def test_it_refuses_while_the_api_answers(self):
        code, out = self.main("--backup", str(self.run_dir), "--confirm", up=True)
        self.assertEqual(code, self.restore.REFUSED)
        self.assertIn("the API still answers", out)

    def test_a_run_with_a_dump_needs_a_database_url(self):
        self.with_database()
        with mock.patch.object(self.restore.backup, "verify_only"):
            code, out = self.main("--backup", str(self.run_dir), "--confirm")
        self.assertEqual(code, self.restore.REFUSED)
        self.assertIn("no UNIDASH_DATABASE_URL - cannot restore", out)
        self.assertIn("UNIDASH_DATABASE_URL is not set", out)

    def test_a_settings_restore_needs_the_volume_mounted(self):
        code, out = self.main("--backup", str(self.run_dir), "--with-settings", "--confirm",
                              "--settings-dir", str(self.tmp / "absent"))
        self.assertEqual(code, self.restore.REFUSED)
        self.assertIn("mount the settings volume", out)

    def test_the_database_is_dumped_first_then_restored_with_pg_restore(self):
        self.with_database()
        with mock.patch.object(self.restore.backup, "verify_only"), \
                mock.patch.object(self.restore.backup, "dump_database") as dump, \
                mock.patch.object(self.restore, "restore_database") as restore_db:
            code, out = self.main("--backup", str(self.run_dir), "--confirm", "--database-only", url=URL)
        self.assertEqual(code, 0, out)
        self.assertIn("with the 42 objects in database.dump", out)
        self.assertIn("database restored", out)
        self.assertEqual(dump.call_args.args[0], URL)
        restore_db.assert_called_once_with(self.run_dir, URL)

    def test_a_run_without_a_dump_plans_to_skip_the_database(self):
        lines = self.restore.plan(self.run_dir, self.data, URL, True, False)
        self.assertIn("this run has no dump", lines[1])


class RestoreDatabaseTests(unittest.TestCase):
    def setUp(self):
        self.restore = load("restore")
        self.run = Path(tempfile.mkdtemp(dir=_env.TMP))

    def test_pg_restore_replaces_everything_in_one_transaction_with_the_password_in_the_environment(self):
        done = subprocess.CompletedProcess([], 0, "", "")
        with mock.patch.object(self.restore.backup, "find_tool", return_value="pg_restore"), \
                mock.patch.object(self.restore.subprocess, "run", return_value=done) as run:
            self.restore.restore_database(self.run, URL)
        argv = run.call_args.args[0]
        self.assertEqual(argv[0], "pg_restore")
        for flag in ("--clean", "--single-transaction", "--exit-on-error", "--no-owner"):
            self.assertIn(flag, argv)
        self.assertEqual(argv[-1], str(self.run / "database.dump"))
        self.assertNotIn("pw", " ".join(argv))
        self.assertEqual(run.call_args.kwargs["env"]["PGPASSWORD"], "pw")

    def test_a_failed_pg_restore_or_none_installed_is_refused(self):
        failed = subprocess.CompletedProcess([], 1, "", "ERROR: relation exists\n")
        with mock.patch.object(self.restore.backup, "find_tool", return_value="pg_restore"), \
                mock.patch.object(self.restore.subprocess, "run", return_value=failed):
            with self.assertRaisesRegex(SystemExit, "nothing was changed: ERROR: relation exists"):
                self.restore.restore_database(self.run, URL)
        with mock.patch.object(self.restore.backup, "find_tool", return_value=None):
            with self.assertRaisesRegex(SystemExit, "pg_restore not found"):
                self.restore.restore_database(self.run, URL)


class ApiIsUpTests(unittest.TestCase):
    def setUp(self):
        self.restore = load("restore")

    def test_any_http_answer_counts_and_no_answer_does_not(self):
        urlopen = "urllib.request.urlopen"
        self.assertFalse(self.restore.api_is_up(""))
        with mock.patch(urlopen):
            self.assertTrue(self.restore.api_is_up("http://api/health"))
        with mock.patch(urlopen, side_effect=urllib.error.HTTPError("u", 503, "busy", {}, None)):
            self.assertTrue(self.restore.api_is_up("http://api/health"))
        with mock.patch(urlopen, side_effect=urllib.error.URLError("refused")):
            self.assertFalse(self.restore.api_is_up("http://api/health"))


class RestoreHistoryEdgeTests(history.HistoryTestCase):
    def setUp(self):
        super().setUp()
        self.restore = load("restore")
        self.run_backup()
        (self.run,) = self.runs()
        self.live_prom = self.tmp / "live-prom"
        (self.live_prom / "wal").mkdir(parents=True)
        (self.live_prom / "lock").write_bytes(b"")
        self.live_am = self.tmp / "live-am"
        self.live_am.mkdir()

    main = history.RestoreHistoryTests.main

    def test_a_manifest_naming_another_tsdb_archive_is_refused(self):
        manifest = self.manifest(self.run)
        manifest["prometheus"]["file"] = "../elsewhere.tar.gz"
        self.backup.write_manifest(self.run, manifest)
        code, out = self.main("--prometheus", "--confirm")
        self.assertEqual(code, self.restore.REFUSED)
        self.assertIn("other than prometheus.tar.gz", out)

    def test_a_data_volume_that_is_not_mounted_is_refused(self):
        code, out = self.main("--alertmanager", "--confirm", "--alertmanager-data-dir", str(self.tmp / "absent"))
        self.assertEqual(code, self.restore.REFUSED)
        self.assertIn("mount the alertmanager data volume", out)

    def test_a_held_lock_refuses_the_prometheus_restore(self):
        with mock.patch.object(self.restore, "tsdb_locked", return_value=True):
            code, out = self.main("--prometheus", "--confirm")
        self.assertEqual(code, self.restore.REFUSED)
        self.assertIn("lock is held", out)
        self.assertTrue((self.live_prom / "wal").is_dir())

    def test_an_empty_volume_is_restored_without_a_pre_restore_copy(self):
        for p in list(self.live_prom.iterdir()):
            (p.rmdir if p.is_dir() else p.unlink)()
        code, out = self.main("--prometheus", "--confirm")
        self.assertEqual(code, 0, out)
        self.assertNotIn("old TSDB", out)
        self.assertEqual([p for p in self.live_prom.iterdir() if p.name.startswith("pre-restore-")], [])

    def test_an_extraction_that_fails_half_way_says_where_the_old_tsdb_is(self):
        with mock.patch.object(self.restore.tarfile, "open", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(SystemExit, "disk full.*untouched in .*pre-restore-"):
                self.restore.restore_prometheus(self.run, {"file": "prometheus.tar.gz"}, self.live_prom, "t")

    def test_without_a_lock_file_the_tsdb_is_not_held(self):
        (self.live_prom / "lock").unlink()
        self.assertFalse(self.restore.tsdb_locked(self.live_prom))


if __name__ == "__main__":
    unittest.main()
