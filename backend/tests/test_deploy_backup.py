"""backup.py's database half, its refusals and its command line (deploy/backup.py),
with pg_dump and pg_restore stood in for."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests import _env
from tests.test_backup_settings import load, make_settings

URL = "postgresql://unidash:s3cret@db:5432/unidash"
LISTING = ";\n; Archive created at ...\n;\n200; 1259 16390 TABLE public servers unidash\n201; 1259 16400 TABLE public users unidash\n"


def fake_pg(argv, **kwargs):
    """pg_dump writes its --file; pg_restore --list lists two objects."""
    if "--file" in argv:
        Path(argv[argv.index("--file") + 1]).write_bytes(b"PGDMP")
        return subprocess.CompletedProcess(argv, 0, "", "")
    return subprocess.CompletedProcess(argv, 0, LISTING, "")


class BackupTestCase(unittest.TestCase):
    def setUp(self):
        self.b = load("backup")
        self.tmp = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.data = self.tmp / "data"
        self.data.mkdir()
        (self.data / "servers.json").write_text("[]", encoding="utf-8")
        self.out = self.tmp / "backups"
        self.out.mkdir()

    def backup_with_database(self, **kw):
        with mock.patch.object(self.b, "database_url", return_value=URL), \
                mock.patch.object(self.b, "find_tool", side_effect=lambda name: name), \
                mock.patch.object(self.b.subprocess, "run", side_effect=fake_pg) as run:
            code = self.b.run_backup(self.out, 3, True, self.data, **kw)
        self.calls = [c.args[0] for c in run.call_args_list]
        return code

    def run_dir(self) -> Path:
        (run,) = self.b.verified_runs(self.out)
        return run


class DatabaseDumpTests(BackupTestCase):
    def test_a_run_dumps_the_database_without_the_password_and_counts_its_objects(self):
        self.assertEqual(self.backup_with_database(), 0)
        manifest = json.loads((self.run_dir() / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["database"], {"file": "database.dump", "bytes": 5})
        self.assertEqual(manifest["objects_in_dump"], 2)
        dump = self.calls[0]
        self.assertEqual(dump[:2], ["pg_dump", "--format=custom"])
        self.assertIn("--exclude-table-data=enrolment_codes", dump)
        self.assertEqual(dump[-1], "postgresql://unidash@db:5432/unidash")
        self.assertEqual(self.calls[1][:2], ["pg_restore", "--list"])

    def test_without_pg_dump_or_with_it_failing_the_run_is_refused(self):
        with mock.patch.object(self.b, "find_tool", return_value=None):
            with self.assertRaisesRegex(SystemExit, "pg_dump not found"):
                self.b.dump_database(URL, self.tmp, True)
        failed = subprocess.CompletedProcess([], 1, "", "connection refused\n")
        with mock.patch.object(self.b, "find_tool", return_value="pg_dump"), \
                mock.patch.object(self.b.subprocess, "run", return_value=failed) as run:
            with self.assertRaisesRegex(SystemExit, "pg_dump failed: connection refused"):
                self.b.dump_database(URL, self.tmp, True)
        self.assertEqual(run.call_args.kwargs["env"]["PGPASSWORD"], "s3cret")

    def test_a_dump_that_is_missing_unreadable_or_empty_does_not_verify(self):
        with self.assertRaisesRegex(SystemExit, "no database.dump"):
            self.b.verify_database(self.tmp, True)
        (self.tmp / "database.dump").write_bytes(b"PGDMP")
        with mock.patch.object(self.b, "find_tool", return_value=None):
            with self.assertRaisesRegex(SystemExit, "pg_restore not found"):
                self.b.verify_database(self.tmp, True)
        for answer, words in ((subprocess.CompletedProcess([], 1, "", "bad magic"), "unreadable: bad magic"),
                              (subprocess.CompletedProcess([], 0, ";\n; nothing\n", ""), "contains nothing")):
            with self.subTest(words=words), mock.patch.object(self.b, "find_tool", return_value="pg_restore"), \
                    mock.patch.object(self.b.subprocess, "run", return_value=answer):
                with self.assertRaisesRegex(SystemExit, words):
                    self.b.verify_database(self.tmp, True)

    def test_verify_only_checks_the_dump_and_every_data_file(self):
        self.backup_with_database()
        run = self.run_dir()
        with mock.patch.object(self.b, "find_tool", side_effect=lambda name: name), \
                mock.patch.object(self.b.subprocess, "run", side_effect=fake_pg) as run_tool:
            self.assertEqual(self.b.verify_only(run, True, key=""), 0)
        self.assertEqual(run_tool.call_args.args[0][:2], ["pg_restore", "--list"])
        (run / "data" / "servers.json").unlink()
        with mock.patch.object(self.b, "verify_database"), \
                self.assertRaisesRegex(SystemExit, "servers.json is missing"):
            self.b.verify_only(run, True, key="")
        with self.assertRaisesRegex(SystemExit, "no manifest.json"):
            self.b.verify_only(self.tmp, True, key="")


class CredentialTests(BackupTestCase):
    def test_the_database_url_can_come_from_a_credentials_file(self):
        creds = self.tmp / "creds"
        creds.write_text("# the app's\nUSER=x\nDATABASE_URL=" + URL + "\n", encoding="utf-8")
        with mock.patch.dict(os.environ, {"UNIDASH_DATABASE_URL": "", "UNIDASH_DB_CREDENTIALS": str(creds)}):
            self.assertEqual(self.b.database_url(), URL)
        creds.write_text("USER=x\n", encoding="utf-8")
        with mock.patch.dict(os.environ, {"UNIDASH_DATABASE_URL": "", "UNIDASH_DB_CREDENTIALS": str(creds)}):
            self.assertIsNone(self.b.database_url())

    def test_the_key_can_come_from_the_file_the_environment_names(self):
        named = self.tmp / "key"
        named.write_text("a-long-enough-backup-key-2026\n", encoding="utf-8")
        with mock.patch.dict(os.environ, {"UNIDASH_BACKUP_KEY": "", "UNIDASH_BACKUP_KEY_FILE": str(named)}):
            self.assertEqual(self.b.backup_key(), "a-long-enough-backup-key-2026")

    def test_a_blob_that_is_not_an_archive_or_has_odd_parameters_is_refused(self):
        with self.assertRaisesRegex(SystemExit, "not an archive this script wrote"):
            self.b.decrypt(b"nope", "k")
        magic = self.b.ARCHIVE_MAGIC
        with self.assertRaisesRegex(SystemExit, "implausible key-stretching"):
            self.b.decrypt(magic + bytes([30, 8, 1]) + b"\x00" * 80, "k")


class SettingsVerificationTests(BackupTestCase):
    def test_missing_settings_fail_verification_encrypted_or_not(self):
        entry = {"file": "api/api.env", "sha256": "0" * 64}
        with self.assertRaisesRegex(SystemExit, "settings/api/api.env is missing from the backup"):
            self.b.verify_settings(self.tmp, [entry], True)
        with self.assertRaisesRegex(SystemExit, "is missing from the backup"):
            self.b.verify_settings(self.tmp, [entry], True, encrypted=True, key="k")
        (self.tmp / self.b.SETTINGS_ARCHIVE).write_bytes(b"x")
        with mock.patch.object(self.b, "settings_from_archive", return_value={}):
            with self.assertRaisesRegex(SystemExit, "is missing from " + self.b.SETTINGS_ARCHIVE):
                self.b.verify_settings(self.tmp, [entry], True, encrypted=True, key="k")


class ShareTests(BackupTestCase):
    def share(self) -> Path:
        share = self.tmp / "share"
        share.mkdir()
        (share / self.b.SHARE_MARKER).write_text("", encoding="utf-8")
        return share

    def test_a_share_that_is_absent_unmarked_or_read_only_is_refused(self):
        with self.assertRaisesRegex(self.b.CopyFailed, "does not exist"):
            self.b.check_writable(self.tmp / "absent")
        with self.assertRaisesRegex(self.b.CopyFailed, "is not the share"):
            self.b.check_writable(self.tmp)
        share = self.share()
        with mock.patch.object(self.b.tempfile, "NamedTemporaryFile", side_effect=PermissionError(13, "denied")):
            with self.assertRaisesRegex(self.b.CopyFailed, "is not writable by uid .*denied"):
                self.b.check_writable(share)

    def test_a_copy_that_fails_keeps_the_local_run_and_exits_with_its_own_code(self):
        share = self.share()
        with mock.patch.object(self.b, "database_url", return_value=None), \
                mock.patch.object(self.b, "copy_run", side_effect=self.b.CopyFailed("the share dropped")), \
                mock.patch("builtins.print") as out:
            code = self.b.run_backup(self.out, 3, True, self.data, copy_to=share)
        self.assertEqual(code, self.b.EXIT_COPY_FAILED)
        self.assertIn("the share dropped", out.call_args.args[0])
        self.assertEqual(len(self.b.verified_runs(self.out)), 1)

    def test_a_share_missing_at_the_start_still_gets_a_local_run(self):
        with mock.patch.object(self.b, "database_url", return_value=None),                 mock.patch.object(self.b, "copy_run") as copy, mock.patch("builtins.print") as out:
            code = self.b.run_backup(self.out, 3, True, self.data, copy_to=self.tmp / "absent")
        self.assertEqual(code, self.b.EXIT_COPY_FAILED)
        copy.assert_not_called()
        self.assertIn("does not exist", out.call_args.args[0])
        self.assertEqual(len(self.b.verified_runs(self.out)), 1)

    def test_a_run_already_on_the_share_is_never_overwritten(self):
        share = self.share()
        with mock.patch.object(self.b, "database_url", return_value=None):
            self.b.run_backup(self.out, 3, True, self.data)
        run = self.run_dir()
        (share / run.name).mkdir()
        with self.assertRaisesRegex(self.b.CopyFailed, "refusing to overwrite"):
            self.b.copy_run(run, share, 3, 30, True)


class MainTests(BackupTestCase):
    def main(self, *argv):
        with mock.patch.object(sys, "argv", ["backup.py", *argv]), \
                mock.patch.dict(os.environ, {"UNIDASH_BACKUP_KEY": "", "UNIDASH_BACKUP_KEY_FILE": ""}), \
                mock.patch.object(self.b, "database_url", return_value=None):
            return self.b.main()

    def test_main_writes_a_verified_run_and_verifies_it_on_request(self):
        settings = make_settings(self.tmp / "settings")
        self.assertEqual(self.main("--out", str(self.out), "--data-dir", str(self.data), "--quiet",
                                   "--settings-dir", str(settings)), 0)
        run = self.run_dir()
        self.assertTrue((run / "settings" / "api" / "api.env").is_file())
        self.assertEqual(self.main("--verify-only", str(run), "--quiet"), 0)

    def test_retention_below_its_floor_is_a_usage_error(self):
        for argv in (("--keep", "0"), ("--keep-tsdb", "0"), ("--keep-weekly", "-1")):
            with self.subTest(argv=argv), mock.patch("sys.stderr"), self.assertRaises(SystemExit) as caught:
                self.main("--out", str(self.out), *argv)
            self.assertEqual(caught.exception.code, 2)
        self.assertEqual(list(self.out.iterdir()), [])

    def test_decrypting_by_hand_goes_where_out_says(self):
        with mock.patch.object(self.b, "decrypt_settings_to", return_value=0) as decrypt:
            self.assertEqual(self.main("--decrypt-settings", str(self.out / "run"), "--out", str(self.tmp / "x")), 0)
        self.assertEqual(decrypt.call_args.args[:2], (self.out / "run", self.tmp / "x"))


if __name__ == "__main__":
    unittest.main()
