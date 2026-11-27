"""The settings volume inside each backup (deploy/backup.py, deploy/restore.py).

Without the settings volume a restored database cannot be opened - its
password is in there - so every run carries it. These pin that it is copied
privately, verified by checksum, refused when the directory is not really the
settings volume, and put back only when asked.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests import _env  # noqa: F401

DEPLOY = Path(__file__).resolve().parents[2] / "deploy"


def load(name):
    if str(DEPLOY) not in sys.path:
        sys.path.insert(0, str(DEPLOY))
    spec = importlib.util.spec_from_file_location(name, DEPLOY / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def make_settings(root: Path) -> Path:
    (root / "api").mkdir(parents=True)
    (root / "api/api.env").write_text("UNIDASH_SECRET_KEY=k\n", encoding="utf-8")
    (root / "postgres").mkdir()
    (root / "postgres/app_password").write_text("pw\n", encoding="utf-8")
    (root / "web/tls").mkdir(parents=True)
    (root / "web/tls/unidash.key").write_text("KEY\n", encoding="utf-8")
    (root / "api/api.env.tmp").write_text("half-written\n", encoding="utf-8")
    return root


class BackupSettingsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.backup = load("backup")
        self.data = self.tmp / "data"
        self.data.mkdir()
        (self.data / "servers.json").write_text("[]", encoding="utf-8")
        self.settings = make_settings(self.tmp / "settings")
        self.out = self.tmp / "backups"
        self.out.mkdir()

    def run_backup(self, **kw):
        with mock.patch.object(self.backup, "database_url", return_value=None):
            return self.backup.run_backup(self.out, 3, True, self.data, **kw)

    def only_run(self) -> Path:
        (run,) = [p for p in self.out.iterdir() if p.is_dir()]
        return run

    def test_every_settings_file_is_in_the_run_with_its_checksum(self):
        self.assertEqual(self.run_backup(settings_dir=self.settings), 0)
        run = self.only_run()
        manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
        files = {e["file"] for e in manifest["settings"]}
        self.assertEqual(files, {"api/api.env", "postgres/app_password", "web/tls/unidash.key"})
        self.assertNotIn("api/api.env.tmp", files, "a half-written file is not a setting")
        self.assertTrue(all(len(e["sha256"]) == 64 for e in manifest["settings"]))
        self.assertEqual((run / "settings/web/tls/unidash.key").read_text(encoding="utf-8"), "KEY\n")
        self.assertEqual(self.backup.verify_only(run, quiet=True), 0)

    @unittest.skipIf(os.name == "nt", "file modes are not meaningful on Windows")
    def test_the_copy_is_private(self):
        self.run_backup(settings_dir=self.settings)
        run = self.only_run()
        self.assertEqual((run / "settings").stat().st_mode & 0o777, 0o700)
        self.assertEqual((run / "settings/postgres/app_password").stat().st_mode & 0o777, 0o600)

    def test_a_changed_file_fails_verification(self):
        self.run_backup(settings_dir=self.settings)
        run = self.only_run()
        (run / "settings/api/api.env").write_text("UNIDASH_SECRET_KEY=tampered\n", encoding="utf-8")
        with self.assertRaises(SystemExit) as ctx:
            self.backup.verify_only(run, quiet=True)
        self.assertIn("checksum", str(ctx.exception))

    def test_a_directory_that_is_not_the_settings_volume_is_refused(self):
        empty = self.tmp / "empty-mount-point"
        empty.mkdir()
        with self.assertRaises(SystemExit):
            self.run_backup(settings_dir=empty)

    def test_without_a_settings_dir_the_run_is_as_before(self):
        self.assertEqual(self.run_backup(), 0)
        manifest = json.loads((self.only_run() / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["settings"], [])


class RestoreSettingsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.backup = load("backup")
        self.restore = load("restore")
        data = self.tmp / "data"
        data.mkdir()
        (data / "servers.json").write_text("[]", encoding="utf-8")
        self.out = self.tmp / "backups"
        self.out.mkdir()
        with mock.patch.object(self.backup, "database_url", return_value=None):
            self.backup.run_backup(self.out, 3, True, data,
                                   settings_dir=make_settings(self.tmp / "old-settings"))
        self.run_dir = next(p for p in self.out.iterdir() if p.is_dir())
        self.data = data

    def restore_main(self, *argv):
        # --backups always: the snapshot goes there, and the default (/backups)
        # is a real directory on the machine running the tests.
        argv = ("--backups", str(self.out), "--no-snapshot", *argv)
        with mock.patch.object(sys, "argv", ["restore.py", *argv]), \
             mock.patch.object(self.restore.backup, "database_url", return_value=None):
            return self.restore.main()

    def test_settings_come_back_only_when_asked(self):
        target = self.tmp / "new-settings"
        target.mkdir()
        self.restore_main("--backup", str(self.run_dir), "--data-dir", str(self.data),
                          "--settings-dir", str(target), "--api-url", "", "--confirm")
        self.assertFalse((target / "api/api.env").exists(), "a plain restore leaves settings alone")
        self.restore_main("--backup", str(self.run_dir), "--data-dir", str(self.data),
                          "--settings-dir", str(target), "--api-url", "", "--with-settings",
                          "--confirm")
        self.assertEqual((target / "postgres/app_password").read_text(encoding="utf-8"), "pw\n")
        self.assertEqual((target / "web/tls/unidash.key").read_text(encoding="utf-8"), "KEY\n")

    def test_restored_settings_get_the_settings_tools_modes(self):
        """restore.py kept its own list of world-readable directories, without
        snmp/: a restored snmp/auths.yml came back 0600 and snmp-exporter
        (nobody) could not read it. The mode asked for is checked, so this
        runs on Windows too."""
        settings = make_settings(self.tmp / "with-snmp")
        (settings / "snmp").mkdir()
        (settings / "snmp/auths.yml").write_text("auths: {}\n", encoding="utf-8")
        out = self.tmp / "backups-snmp"
        out.mkdir()
        with mock.patch.object(self.backup, "database_url", return_value=None):
            self.backup.run_backup(out, 3, True, self.data, settings_dir=settings)
        run = next(p for p in out.iterdir() if p.is_dir())
        target = self.tmp / "restored"
        with mock.patch.object(self.restore.os, "chmod") as chmod:
            self.restore.restore_settings(run, target)
        modes = {Path(c.args[0]).name.removesuffix(".restoring"): c.args[1] for c in chmod.call_args_list}
        self.assertEqual(modes["auths.yml"], 0o644)
        self.assertEqual(modes["app_password"], 0o644, "postgres/ is read by the postgres container")
        self.assertEqual(modes["unidash.key"], 0o600)
        self.assertEqual(modes["api.env"], 0o600)

    def test_a_manifest_naming_a_file_outside_its_place_is_refused(self):
        manifest_path = self.run_dir / "manifest.json"
        original = manifest_path.read_text(encoding="utf-8")
        self.addCleanup(manifest_path.write_text, original, encoding="utf-8")
        for part, bad in (("settings", "../../escaped"), ("settings", "/etc/passwd"),
                          ("data", "../servers.json"), ("data", "anything.json")):
            with self.subTest(part=part, bad=bad):
                manifest = json.loads(original)
                manifest[part] = [{"file": bad, "bytes": 1, "sha256": "0" * 64}]
                manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
                with self.assertRaises(SystemExit):
                    self.restore.check_paths(manifest)
                with self.assertRaises(SystemExit):
                    (self.restore.restore_settings if part == "settings" else self.restore.restore_data)(
                        self.run_dir, self.tmp / "target")
        self.assertFalse((self.tmp / "escaped").exists())
        manifest = json.loads(original)
        manifest["alertmanager"] = {"ok": True, "files": [{"file": "../silences"}]}
        with self.assertRaises(SystemExit):
            self.restore.check_paths(manifest)
        self.restore.check_paths(json.loads(original))  # what backup.py writes passes

    def test_a_run_without_settings_is_refused_for_a_settings_restore(self):
        manifest_path = self.run_dir / "manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["settings"] = []
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        code = self.restore_main("--backup", str(self.run_dir), "--data-dir", str(self.data),
                                 "--settings-dir", str(self.tmp), "--api-url", "",
                                 "--with-settings", "--confirm")
        self.assertEqual(code, self.restore.REFUSED)


KEY = "correct-horse-battery-staple-2026"


class EncryptedSettingsTests(unittest.TestCase):
    """UNIDASH_BACKUP_KEY: the settings as one authenticated, encrypted archive."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.backup = load("backup")
        self.restore = load("restore")
        # Cheap key stretching for the tests; the real cost is in the header,
        # so this also proves the parameters are read from each archive.
        self.backup.SCRYPT_LOG2_N = 10
        self.restore.backup.SCRYPT_LOG2_N = 10
        self.data = self.tmp / "data"
        self.data.mkdir()
        (self.data / "servers.json").write_text("[]", encoding="utf-8")
        self.settings = make_settings(self.tmp / "settings")
        self.out = self.tmp / "backups"
        self.out.mkdir()
        with mock.patch.object(self.backup, "database_url", return_value=None):
            self.assertEqual(self.backup.run_backup(self.out, 3, True, self.data,
                                                    settings_dir=self.settings, key=KEY), 0)
        self.run_dir = next(p for p in self.out.iterdir() if p.is_dir())
        self.manifest = json.loads((self.run_dir / "manifest.json").read_text(encoding="utf-8"))

    def test_no_plain_settings_are_written(self):
        self.assertTrue(self.manifest["settings_encrypted"])
        self.assertFalse((self.run_dir / "settings").exists(), "no plain copy beside the archive")
        blob = (self.run_dir / "settings.enc").read_bytes()
        self.assertTrue(blob.startswith(b"UNIDASH-SETTINGS-1\n"))
        for secret in (b"UNIDASH_SECRET_KEY", b"KEY\n", b"pw\n"):
            self.assertNotIn(secret, blob)
        self.assertEqual({e["file"] for e in self.manifest["settings"]},
                         {"api/api.env", "postgres/app_password", "web/tls/unidash.key"})

    def test_verification_decrypts_and_checks_every_file(self):
        self.assertEqual(self.backup.verify_only(self.run_dir, quiet=True, key=KEY), 0)
        files = self.backup.settings_from_archive(self.run_dir, KEY)
        # Byte for byte what the volume holds (write_text on Windows wrote CRLF).
        self.assertEqual(files["web/tls/unidash.key"],
                         (self.settings / "web/tls/unidash.key").read_bytes())

    def test_the_wrong_key_fails_and_so_does_a_changed_byte(self):
        with self.assertRaises(SystemExit) as ctx:
            self.backup.verify_only(self.run_dir, quiet=True, key="another-key-of-enough-length")
        self.assertIn("does not open with this key", str(ctx.exception))
        path = self.run_dir / "settings.enc"
        blob = bytearray(path.read_bytes())
        blob[len(blob) // 2] ^= 0x01
        path.write_bytes(bytes(blob))
        with self.assertRaises(SystemExit):
            self.backup.verify_only(self.run_dir, quiet=True, key=KEY)

    def test_a_manifest_that_disagrees_with_the_archive_fails(self):
        self.manifest["settings"][0]["sha256"] = "0" * 64
        (self.run_dir / "manifest.json").write_text(json.dumps(self.manifest), encoding="utf-8")
        with self.assertRaises(SystemExit) as ctx:
            self.backup.verify_only(self.run_dir, quiet=True, key=KEY)
        self.assertIn("checksum", str(ctx.exception))

    def test_without_a_key_verification_skips_the_settings_unless_they_are_needed(self):
        with mock.patch.dict(os.environ, {"UNIDASH_BACKUP_KEY": ""}):
            self.assertEqual(self.backup.verify_only(self.run_dir, quiet=True), 0)
            with self.assertRaises(SystemExit):
                self.backup.verify_only(self.run_dir, quiet=True, need_key=True)

    def test_a_short_key_is_refused(self):
        with mock.patch.dict(os.environ, {"UNIDASH_BACKUP_KEY": "short"}):
            with self.assertRaises(SystemExit):
                self.backup.backup_key()
        keyfile = self.tmp / "key.txt"
        keyfile.write_text(KEY + "\n", encoding="utf-8")
        self.assertEqual(self.backup.backup_key(str(keyfile)), KEY)

    def test_an_archive_entry_that_climbs_out_is_refused(self):
        import io
        import tarfile

        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w:") as tar:
            info = tarfile.TarInfo("../escape")
            info.size = 1
            tar.addfile(info, io.BytesIO(b"x"))
        (self.run_dir / "settings.enc").write_bytes(self.backup.encrypt(buffer.getvalue(), KEY))
        with self.assertRaises(SystemExit) as ctx:
            self.backup.settings_from_archive(self.run_dir, KEY)
        self.assertIn("unexpected entry", str(ctx.exception))

    def restore_main(self, *argv, stdin=""):
        argv = ("--backups", str(self.out), *argv)
        with mock.patch.object(sys, "argv", ["restore.py", *argv]), \
             mock.patch.object(sys, "stdin", __import__("io").StringIO(stdin)), \
             mock.patch.dict(os.environ, {"UNIDASH_BACKUP_KEY": ""}), \
             mock.patch.object(self.restore.backup, "database_url", return_value=None):
            return self.restore.main()

    def test_a_settings_restore_needs_the_key_and_then_puts_every_file_back(self):
        target = self.tmp / "new-settings"
        target.mkdir()
        common = ("--backup", str(self.run_dir), "--data-dir", str(self.data),
                  "--settings-dir", str(target), "--api-url", "", "--with-settings", "--no-snapshot")
        self.assertEqual(self.restore_main(*common, "--confirm"), self.restore.REFUSED)
        self.assertFalse((target / "api/api.env").exists(), "nothing written without the key")
        self.assertEqual(self.restore_main(*common, "--key-file", "-", "--confirm",
                                           stdin="wrong-key-but-long-enough\n"), self.restore.REFUSED)
        self.assertEqual(self.restore_main(*common, "--key-file", "-", "--confirm", stdin=KEY + "\n"), 0)
        self.assertEqual((target / "postgres/app_password").read_text(encoding="utf-8"), "pw\n")
        self.assertEqual((target / "web/tls/unidash.key").read_text(encoding="utf-8"), "KEY\n")

    def test_a_database_restore_does_not_need_the_key(self):
        code = self.restore_main("--backup", str(self.run_dir), "--data-dir", str(self.data),
                                 "--api-url", "", "--no-snapshot", "--confirm")
        self.assertEqual(code, 0)

    def test_the_pre_restore_snapshot_of_the_settings_is_encrypted_too(self):
        target = make_settings(self.tmp / "live-settings")
        keyfile = self.tmp / "key.txt"
        keyfile.write_text(KEY, encoding="utf-8")
        code = self.restore_main("--backup", str(self.run_dir), "--data-dir", str(self.data),
                                 "--settings-dir", str(target), "--api-url", "", "--with-settings",
                                 "--key-file", str(keyfile), "--confirm")
        self.assertEqual(code, 0)
        (snap,) = [p for p in self.out.iterdir() if p.name.startswith("pre-restore-")]
        self.assertTrue((snap / "settings.enc").is_file())
        self.assertFalse((snap / "settings").exists())
        # What was live before the restore, not what the run held.
        live = make_settings(self.tmp / "reference")
        self.assertEqual(self.backup.settings_from_archive(snap, KEY)["web/tls/unidash.key"],
                         (live / "web/tls/unidash.key").read_bytes())

    def test_decrypting_by_hand_writes_the_files(self):
        out = self.tmp / "recovered"
        with mock.patch("builtins.print"):
            self.assertEqual(self.backup.decrypt_settings_to(self.run_dir, out, KEY), 0)
        self.assertEqual((out / "api/api.env").read_text(encoding="utf-8"), "UNIDASH_SECRET_KEY=k\n")
        with self.assertRaises(SystemExit):
            self.backup.decrypt_settings_to(self.run_dir, out, None)

    def test_decrypted_settings_never_land_among_the_backups(self):
        """--out used to default to the backups directory: every secret, in
        clear, beside the runs (and on the share with the next copy)."""
        with mock.patch.object(self.backup, "BACKUP_DIR", self.tmp / "elsewhere"):
            for inside in (self.out, self.out / "clear", self.run_dir / "settings-clear"):
                with self.subTest(out=inside), self.assertRaises(SystemExit) as refused:
                    self.backup.decrypt_settings_to(self.run_dir, inside, KEY)
                self.assertIn("inside the backups", str(refused.exception))
        with mock.patch.object(self.backup, "BACKUP_DIR", self.tmp):
            with self.assertRaises(SystemExit):
                self.backup.decrypt_settings_to(self.run_dir, self.tmp / "anything", KEY)
        self.assertFalse((self.out / "clear").exists() or (self.run_dir / "settings-clear").exists(),
                         "nothing was written")
        argv = ["backup.py", "--decrypt-settings", str(self.run_dir)]
        with mock.patch.object(sys, "argv", argv), mock.patch.dict(os.environ, {"UNIDASH_BACKUP_KEY": KEY}), \
             mock.patch("sys.stderr"), self.assertRaises(SystemExit) as usage:
            self.backup.main()
        self.assertEqual(usage.exception.code, 2, "no --out is a usage error, not the backups directory")

    def test_the_share_copy_is_verified_with_the_key(self):
        share = self.tmp / "share"
        share.mkdir()
        (share / self.backup.SHARE_MARKER).write_text("", encoding="utf-8")
        self.backup.copy_run(self.run_dir, share, 3, 7, True, key=KEY)
        self.assertTrue((share / self.run_dir.name / "settings.enc").is_file())
        other = self.tmp / "share2"
        other.mkdir()
        (other / self.backup.SHARE_MARKER).write_text("", encoding="utf-8")
        with self.assertRaises(self.backup.CopyFailed):
            self.backup.copy_run(self.run_dir, other, 3, 7, True, key="not-the-key-at-all-sorry")


if __name__ == "__main__":
    unittest.main()
