"""The smaller operational tools: the restore drill's verdicts, and naming a build.

The drill's real work - restoring into a scratch database - needs a cluster
and is what the smoke test exercises. What is pinned here is what decides its
verdict before that: no backup is "not run" (exit 2), and a run whose
settings no longer open with the key in use is a failure, logged, weeks
before anybody needs that backup.
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from tests import _env  # noqa: F401

ROOT = Path(__file__).resolve().parents[2]


def load(path: Path, name: str):
    if str(path.parent) not in sys.path:
        sys.path.insert(0, str(path.parent))
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class DrillVerdictTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.drill = load(ROOT / "deploy" / "restore-drill.py", "restore_drill")
        self.backups = self.tmp / "backups"
        self.backups.mkdir()

    def main(self, env=None):
        argv = ["restore-drill.py", "--backups", str(self.backups), "--quiet"]
        with mock.patch.object(sys, "argv", argv), mock.patch.dict(os.environ, env or {}):
            return self.drill.main()

    def log_lines(self):
        return [json.loads(line) for line in
                (self.backups / "restore-drills.log").read_text(encoding="utf-8").splitlines()]

    def test_no_backup_is_not_run_and_says_so(self):
        with mock.patch("builtins.print"):
            self.assertEqual(self.main(), self.drill.NOT_RUN)
        self.assertTrue(self.log_lines()[-1]["not_run"])

    def test_a_run_whose_settings_do_not_open_fails_the_drill(self):
        backup = self.drill.backup
        backup.SCRYPT_LOG2_N = 10
        data = self.tmp / "data"
        data.mkdir()
        (data / "servers.json").write_text("[]", encoding="utf-8")
        settings = self.tmp / "settings"
        (settings / "api").mkdir(parents=True)
        (settings / "api/api.env").write_text("UNIDASH_SECRET_KEY=k\n", encoding="utf-8")
        with mock.patch.object(backup, "database_url", return_value=None):
            backup.run_backup(self.backups, 3, True, data, settings_dir=settings,
                              key="the-key-the-run-was-made-with")
        with mock.patch("builtins.print"):
            code = self.main({"UNIDASH_BACKUP_KEY": "a-key-changed-since-then"})
        self.assertEqual(code, 1)
        verdict = self.log_lines()[-1]
        self.assertFalse(verdict["ok"])
        self.assertIn("does not verify", verdict["reason"])


class ReleaseNameTests(unittest.TestCase):
    def setUp(self):
        self.release = load(ROOT / "tools" / "release.py", "release")

    def test_the_version_is_date_and_short_sha_and_says_when_dirty(self):
        def fake_git(*args):
            return {"rev-parse": "0123456789abcdef0123456789abcdef01234567",
                    "status": ""}[args[0]]

        with mock.patch.object(self.release, "git", side_effect=fake_git):
            got = self.release.build_identity(datetime(2026, 9, 24, tzinfo=timezone.utc))
        self.assertEqual(got["UNIDASH_VERSION"], "2026.09.24-0123456")
        self.assertEqual(got["UNIDASH_REVISION"], "0123456789abcdef0123456789abcdef01234567")

        def dirty_git(*args):
            return " M README.md" if args[0] == "status" else fake_git(*args)

        with mock.patch.object(self.release, "git", side_effect=dirty_git):
            got = self.release.build_identity(datetime(2026, 9, 24, tzinfo=timezone.utc))
        self.assertTrue(got["UNIDASH_VERSION"].endswith("-dirty"))

    def test_write_env_replaces_in_place_and_keeps_everything_else(self):
        env = Path(tempfile.mkdtemp()) / ".env"
        env.write_text("# ports\nUNIDASH_HTTPS_PORT=443\n# UNIDASH_VERSION=latest\n", encoding="utf-8")
        self.release.write_env(env, {"UNIDASH_VERSION": "2026.09.24-abc1234", "UNIDASH_REVISION": "abc"})
        self.assertEqual(env.read_text(encoding="utf-8").splitlines(), [
            "# ports", "UNIDASH_HTTPS_PORT=443", "UNIDASH_VERSION=2026.09.24-abc1234", "UNIDASH_REVISION=abc"])


class FakeDocker:
    """The docker CLI as release.py uses it, over a table of images.

    `images` maps "repo:tag" to (image id, revision label). Every call is
    kept, so a test can say that nothing but reads happened.
    """

    def __init__(self, images: dict[str, tuple[str, str]], up_code: int = 0):
        self.images = images
        self.up_code = up_code
        self.calls: list[list[str]] = []

    def run(self, cmd, **_kwargs):
        import subprocess

        args = list(cmd[1:])
        self.calls.append(args)
        if args[:2] == ["image", "ls"]:
            lines = [f"{ref.split(':')[0]}\t{ref.split(':')[1]}\t{image_id[:12]}"
                     for ref, (image_id, _) in self.images.items()]
            lines.append("postgres\t18-alpine\tffffffffffff")   # not ours: ignored
            return subprocess.CompletedProcess(cmd, 0, "\n".join(lines) + "\n", "")
        if args[:2] == ["image", "inspect"]:
            refs = args[4:]
            if ".Id" in args[3]:
                by_id = {image_id: revision for image_id, revision in self.images.values()}
                out = "".join(f"sha256:{full}\t{rev or '<no value>'}\n" for short in refs
                              for full, rev in by_id.items() if full.startswith(short))
                return subprocess.CompletedProcess(cmd, 0, out, "")
            (ref,) = refs
            if ref not in self.images:
                return subprocess.CompletedProcess(cmd, 1, "", f"Error: No such image: {ref}")
            return subprocess.CompletedProcess(cmd, 0, (self.images[ref][1] or "<no value>") + "\n", "")
        if args[:2] == ["compose", "up"] or args[:2] == ["compose", "--env-file"]:
            return subprocess.CompletedProcess(cmd, self.up_code, "started\n", "")
        raise AssertionError(f"unexpected docker call: {args}")


#: Every image the stack builds, as tools/release.py IMAGES names them.
ALL_IMAGES = ("unidash-api", "unidash-web", "unidash-prometheus", "unidash-alertmanager", "unidash-postgres",
              "unidash-snmp-exporter")


def build(tag: str, revision: str, only=ALL_IMAGES, seed: str = "a") -> dict[str, tuple[str, str]]:
    return {f"{image}:{tag}": (f"{seed}{i}{revision}".ljust(64, "0"), revision) for i, image in enumerate(only)}


class RollbackTests(unittest.TestCase):
    OLD, NEW = "2026.09.24-708856b", "2026.09.26-6a6e22f"
    OLD_SHA = "708856b" + "1" * 33

    def setUp(self):
        self.release = load(ROOT / "tools" / "release.py", "release_rollback")
        self.env = Path(tempfile.mkdtemp()) / ".env"
        self.env.write_text(f"UNIDASH_HTTPS_PORT=443\nUNIDASH_VERSION={self.NEW}\nUNIDASH_REVISION=6a6e22f\n",
                            encoding="utf-8")
        images = {**build(self.OLD, self.OLD_SHA, seed="b"), **build(self.NEW, "6a6e22f" + "2" * 33, seed="c"),
                  # A tag that lost its web image to an `image rm`.
                  **build("2026.09.20-deadbee", "deadbee", only=ALL_IMAGES[:1] + ALL_IMAGES[2:], seed="d")}
        self.docker = FakeDocker(images)

    def main(self, *argv):
        out = io.StringIO()
        err = io.StringIO()
        with mock.patch.object(self.release.shutil, "which", return_value="docker"), \
             mock.patch.object(self.release.subprocess, "run", side_effect=self.docker.run), \
             mock.patch.object(sys, "stdout", out), mock.patch.object(sys, "stderr", err):
            code = self.release.main([*argv, "--env", str(self.env)])
        return code, out.getvalue(), err.getvalue()

    def env_values(self):
        return dict(line.split("=", 1) for line in self.env.read_text(encoding="utf-8").splitlines() if "=" in line)

    def test_rollback_points_env_at_the_tag_and_prints_the_command(self):
        code, out, _ = self.main("--rollback", self.OLD)
        self.assertEqual(code, 0)
        values = self.env_values()
        self.assertEqual(values["UNIDASH_VERSION"], self.OLD)
        self.assertEqual(values["UNIDASH_REVISION"], self.OLD_SHA, "from the image's own label")
        self.assertEqual(values["UNIDASH_HTTPS_PORT"], "443", "every other line kept")
        self.assertIn("up -d --no-build --wait", out)
        self.assertIn("--env-file", out, "a non-default env file is named in the command")
        self.assertFalse([c for c in self.docker.calls if c[0] == "compose"], "nothing ran without --apply")
        inspected = {c[-1] for c in self.docker.calls if c[:2] == ["image", "inspect"]}
        self.assertEqual(inspected, {f"{image}:{self.OLD}" for image in ALL_IMAGES}, "every image checked")

    def test_a_tag_missing_any_image_is_refused_and_env_left_alone(self):
        before = self.env.read_text(encoding="utf-8")
        code, _, err = self.main("--rollback", "2026.09.20-deadbee")
        self.assertEqual(code, 2)
        self.assertIn("unidash-web:2026.09.20-deadbee", err)
        self.assertEqual(self.env.read_text(encoding="utf-8"), before)

        code, _, err = self.main("--rollback", "2020.01.01-0000000")
        self.assertEqual(code, 2)
        self.assertIn("are not on this host", err)

    def test_a_tag_that_is_not_a_tag_never_reaches_docker(self):
        code, _, err = self.main("--rollback", "latest; rm -rf /")
        self.assertEqual(code, 2)
        self.assertEqual(self.docker.calls, [])

    def test_apply_runs_compose_and_passes_its_exit_status_on(self):
        code, out, _ = self.main("--rollback", self.OLD, "--apply")
        self.assertEqual(code, 0)
        (up,) = [c for c in self.docker.calls if c[0] == "compose"]
        self.assertEqual(up, ["compose", "--env-file", str(self.env), "up", "-d", "--no-build", "--wait"])
        self.docker.up_code = 1
        code, _, _ = self.main("--rollback", self.OLD, "--apply")
        self.assertEqual(code, 1)

    def test_apply_without_rollback_is_an_error(self):
        with mock.patch.object(sys, "stderr", io.StringIO()):
            with self.assertRaises(SystemExit):
                self.release.main(["--apply"])

    def test_list_shows_each_tag_its_revision_and_which_env_names(self):
        code, out, _ = self.main("--list")
        self.assertEqual(code, 0)
        lines = out.splitlines()
        self.assertEqual([line.split()[0] for line in lines],
                         [self.NEW, self.OLD, "2026.09.20-deadbee"], "newest first")
        self.assertIn("<- .env", lines[0])
        self.assertIn("708856b11111", lines[1])
        self.assertIn("complete", lines[1])
        self.assertIn("INCOMPLETE, no web", lines[2])
        self.assertEqual(sum(1 for c in self.docker.calls if c[:2] == ["image", "inspect"]), 1,
                         "one inspect for every image, not one per tag")

    def test_list_says_when_env_names_a_build_that_is_gone(self):
        self.env.write_text("UNIDASH_VERSION=2025.01.01-gone000\n", encoding="utf-8")
        _, out, _ = self.main("--list")
        self.assertIn("names 2025.01.01-gone000, which is not on this host", out)


if __name__ == "__main__":
    unittest.main()
