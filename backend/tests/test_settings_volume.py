"""The settings volume's tool and launcher (deploy/compose/settings.py, with_settings.py).

Everything the running stack needs from its host now lives in a Docker volume,
because a deleted host folder once took Cliq alerts down under a running stack.
These pin the parts that must not drift: secrets created once and never
replaced, the derived values kept consistent, and settings read literally.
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

COMPOSE = Path(__file__).resolve().parents[2] / "deploy" / "compose"


def load(name):
    spec = importlib.util.spec_from_file_location(name, COMPOSE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class SettingsToolTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.tool = load("settings")
        self.tool.ROOT = self.root

    def run_tool(self, *argv, stdin=""):
        with mock.patch.object(sys, "stdin", __import__("io").StringIO(stdin)):
            return self.tool.main(list(argv))

    def test_init_creates_every_secret_once_and_never_replaces_them(self):
        self.run_tool("init")
        first = {p: (self.root / p).read_text() for p in (
            "postgres/superuser_password", "postgres/app_password",
            "prometheus/metrics_token", "alertmanager/webhook_token")}
        key = self.tool.read_env("api/api.env")["UNIDASH_SECRET_KEY"]
        self.assertTrue(all(len(v.strip()) >= 32 for v in first.values()))
        self.run_tool("init")
        self.assertEqual(first, {p: (self.root / p).read_text() for p in first})
        self.assertEqual(self.tool.read_env("api/api.env")["UNIDASH_SECRET_KEY"], key)
        self.assertEqual((self.root / "postgres/superuser").read_text().strip(), "postgres")

    def test_the_derived_values_agree_with_their_sources(self):
        self.run_tool("init")
        api = self.tool.read_env("api/api.env")
        ops = self.tool.read_env("ops/ops.env")
        token = (self.root / "alertmanager/webhook_token").read_text().strip()
        self.assertEqual(api["UNIDASH_WEBHOOK_TOKEN"], token, "the API must check the token Alertmanager sends")
        app = (self.root / "postgres/app_password").read_text().strip()
        self.assertIn(f"unidash_app:{app}@postgres:5432/unidash", api["UNIDASH_DATABASE_URL"])
        self.assertEqual(ops["UNIDASH_DATABASE_URL"], api["UNIDASH_DATABASE_URL"])
        self.assertIn("@postgres:5432/postgres", ops["UNIDASH_SUPERUSER_URL"])
        # The events receiver listens to the network: it is given the app
        # role's database URL and not one other secret.
        self.assertEqual(self.tool.read_env("events/events.env"),
                         {"UNIDASH_DATABASE_URL": api["UNIDASH_DATABASE_URL"]})
        self.run_tool("rotate", "webhook-token")
        self.assertEqual(self.tool.read_env("api/api.env")["UNIDASH_WEBHOOK_TOKEN"],
                         (self.root / "alertmanager/webhook_token").read_text().strip())

    def test_a_password_with_url_characters_is_encoded(self):
        self.run_tool("import", stdin=json.dumps({"files": {"postgres/app_password": "p@ss:w/rd?#"}}))
        url = self.tool.read_env("api/api.env")["UNIDASH_DATABASE_URL"]
        self.assertIn("p%40ss%3Aw%2Frd%3F%23@postgres", url)

    def test_import_keeps_an_existing_install_and_fills_in_the_rest(self):
        self.run_tool("import", stdin=json.dumps({
            "files": {"postgres/superuser": "unidash", "alertmanager/webhook_token": "kept-token"},
            "env": {"api": {"UNIDASH_RATE_LIMIT": "0"}, "web": {"UNIDASH_ALSO_SERVE": "172.23.4.109"}},
        }))
        self.assertEqual((self.root / "postgres/superuser").read_text().strip(), "unidash")
        api = self.tool.read_env("api/api.env")
        self.assertEqual(api["UNIDASH_WEBHOOK_TOKEN"], "kept-token")
        self.assertEqual(api["UNIDASH_RATE_LIMIT"], "0")
        self.assertTrue((self.root / "prometheus/metrics_token").read_text().strip(), "the missing one was made")
        web = self.tool.read_env("web/web.env")
        self.assertEqual(web["UNIDASH_ALSO_SERVE"], "172.23.4.109")
        self.assertEqual(web["UNIDASH_HOSTNAME"], "unidash.crimsoni.com")

    def test_set_refuses_a_line_break_and_a_bad_name(self):
        self.run_tool("init")
        with self.assertRaises(SystemExit):
            self.run_tool("set", "api", "UNIDASH_X", "one\ntwo")
        with self.assertRaises(SystemExit):
            self.run_tool("set", "api", "lower-case", "x")

    def test_a_path_outside_the_volume_is_refused(self):
        with self.assertRaises(SystemExit):
            self.run_tool("put", "../escape", stdin="x")

    def test_show_masks_every_secret(self):
        self.run_tool("init")
        with mock.patch("builtins.print") as printed:
            self.run_tool("show")
        text = "\n".join(str(c.args[0]) for c in printed.call_args_list if c.args)
        secret = self.tool.read_env("api/api.env")["UNIDASH_SECRET_KEY"]
        self.assertNotIn(secret, text)
        self.assertIn("UNIDASH_SECRET_KEY=<set>", text)

    def test_the_enroll_token_is_off_until_created_and_revealed_alone(self):
        self.run_tool("init")
        self.assertNotIn("UNIDASH_ENROLL_TOKEN", self.tool.read_env("api/api.env"),
                         "a new install does not accept announcements until asked")
        self.run_tool("rotate", "enroll-token")
        token = self.tool.read_env("api/api.env")["UNIDASH_ENROLL_TOKEN"]
        self.assertGreaterEqual(len(token), 32)
        out = __import__("io").StringIO()
        with mock.patch.object(sys, "stdout", out):
            self.run_tool("reveal", "api", "UNIDASH_ENROLL_TOKEN")
        self.assertEqual(out.getvalue(), token, "exactly the value, nothing around it, for piping")
        with self.assertRaises(SystemExit):
            self.run_tool("reveal", "api", "UNIDASH_NOT_SET")

    def test_a_new_install_states_its_time_zone_and_an_existing_one_is_kept(self):
        self.run_tool("init")
        self.assertEqual(self.tool.read_env("ops/ops.env")["TZ"], "Asia/Kolkata")
        self.assertEqual(self.tool.read_env("api/api.env")["TZ"], "Asia/Kolkata",
                         "the API's digest and monthly report read their days in the same zone")
        self.run_tool("set", "ops", "TZ", "UTC")
        self.run_tool("set", "api", "TZ", "Europe/London")
        self.run_tool("init")
        self.assertEqual(self.tool.read_env("ops/ops.env")["TZ"], "UTC")
        self.assertEqual(self.tool.read_env("api/api.env")["TZ"], "Europe/London")

    def test_the_backup_key_is_made_on_request_masked_and_kept_across_init(self):
        self.run_tool("init")
        self.assertNotIn("UNIDASH_BACKUP_KEY", self.tool.read_env("ops/ops.env"),
                         "encryption is opt-in: a key nobody has copied elsewhere is a trap")
        with mock.patch("builtins.print") as printed:
            self.run_tool("rotate", "backup-key")
        key = self.tool.read_env("ops/ops.env")["UNIDASH_BACKUP_KEY"]
        self.assertGreaterEqual(len(key), 32)
        advice = " ".join(str(c.args[0]) for c in printed.call_args_list if c.args)
        self.assertIn("reveal ops UNIDASH_BACKUP_KEY", advice)
        self.assertNotIn(key, advice, "the key is revealed on purpose, never as a side effect")
        self.run_tool("init")
        self.assertEqual(self.tool.read_env("ops/ops.env")["UNIDASH_BACKUP_KEY"], key)
        self.assertIn("UNIDASH_DATABASE_URL", self.tool.read_env("ops/ops.env"), "sync still ran")
        with mock.patch("builtins.print") as printed:
            self.run_tool("show")
        text = "\n".join(str(c.args[0]) for c in printed.call_args_list if c.args)
        self.assertNotIn(key, text)
        self.assertIn("UNIDASH_BACKUP_KEY=<set>", text)

    def test_the_snmp_credentials_are_made_once_and_a_replacement_is_kept(self):
        self.run_tool("init")
        made = (self.root / "snmp/auths.yml").read_text(encoding="utf-8")
        # The auth the unidash_snmp scrape presents, as v2c "public" to start.
        self.assertIn("auths:\n  unidash:\n    version: 2\n    community: public\n", made)
        mine = "auths:\n  unidash:\n    version: 2\n    community: s3cret\n"
        self.run_tool("put", "snmp/auths.yml", stdin=mine)
        self.run_tool("init")
        self.assertEqual((self.root / "snmp/auths.yml").read_text(encoding="utf-8"), mine)
        # Listed, never printed: a community is a password.
        out = __import__("io").StringIO()
        with mock.patch.object(sys, "stdout", out):
            self.run_tool("show")
        self.assertIn("snmp/auths.yml: <", out.getvalue())
        self.assertNotIn("s3cret", out.getvalue())

    @unittest.skipIf(os.name == "nt", "file modes are not meaningful on Windows")
    def test_the_snmp_credentials_are_readable_by_the_exporters_user(self):
        # snmp-exporter runs as nobody, not as the uid this tool writes as.
        self.run_tool("init")
        self.assertEqual((self.root / "snmp/auths.yml").stat().st_mode & 0o777, 0o644)

    def test_the_mode_is_that_of_where_the_file_lands_not_how_it_was_typed(self):
        """`put ./snmp/auths.yml` reached snmp/auths.yml but was moded as the
        string typed, which does not start with "snmp/": 0600, unreadable by
        snmp-exporter. The mode asked for is checked, so this runs on Windows."""
        for typed in ("snmp/auths.yml", "./snmp/auths.yml", "/snmp/auths.yml", "snmp//auths.yml"):
            with self.subTest(typed=typed), mock.patch.object(self.tool.os, "chmod") as chmod:
                self.tool.write(typed, "auths: {}\n")
                self.assertEqual(chmod.call_args.args[1], 0o644)
        with mock.patch.object(self.tool.os, "chmod") as chmod:
            self.tool.write("./web/tls/unidash.key", "KEY\n")
            self.assertEqual(chmod.call_args.args[1], 0o600, "a key, wherever it is, stays private")

    @unittest.skipIf(os.name == "nt", "file modes are not meaningful on Windows")
    def test_the_private_key_is_never_world_readable(self):
        self.run_tool("put", "web/tls/unidash.key", stdin="-----BEGIN PRIVATE KEY-----\n")
        self.assertEqual((self.root / "web/tls/unidash.key").stat().st_mode & 0o777, 0o600)


class LauncherTests(unittest.TestCase):
    def test_values_are_read_literally_and_compose_wins(self):
        launcher = load("with_settings")
        path = Path(tempfile.mkdtemp()) / "api.env"
        path.write_text("# comment\nUNIDASH_CLIQ_WEBHOOK_URL=https://x/y?a=1&b=$HOME\nUNIDASH_PROM_URL=http://evil\n",
                        encoding="utf-8")
        with mock.patch.dict(os.environ, {"UNIDASH_PROM_URL": "http://prometheus:9090"}, clear=False):
            os.environ.pop("UNIDASH_CLIQ_WEBHOOK_URL", None)
            launcher.load(str(path))
            self.assertEqual(os.environ["UNIDASH_CLIQ_WEBHOOK_URL"], "https://x/y?a=1&b=$HOME")
            self.assertEqual(os.environ["UNIDASH_PROM_URL"], "http://prometheus:9090")
            os.environ.pop("UNIDASH_CLIQ_WEBHOOK_URL", None)

    def test_a_missing_settings_file_stops_the_service_loudly(self):
        launcher = load("with_settings")
        with self.assertRaises(SystemExit) as ctx:
            launcher.load(str(Path(tempfile.mkdtemp()) / "absent.env"))
        self.assertEqual(ctx.exception.code, 78)


if __name__ == "__main__":
    unittest.main()
