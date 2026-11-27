"""The monthly restore rehearsal (deploy/restore-rehearsal.py).

The drill proves the dump restores; the rehearsal proves UniDash comes back:
settings, inventory and database restored beside the live ones and an API
started on them in a child process. Pinned here:

* the child's environment is the restored api.env with every pointer
  replaced - it can reach neither the live database, nor Prometheus, nor the
  chat - whatever the restored file names;
* each check fails the rehearsal with a reason that says which, and the
  scratch database and the restored files are removed on every way out;
* a missing credential or key is "not run" (exit 2), not a failure;
* the child really does start the API and read it back: one test runs it
  for real, against the suite's own test database.
"""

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
from tests.test_backup_settings import make_settings
from tests.test_deploy_tools import ROOT, load

SERVERS = [{"id": "srv-1", "name": "web", "address": "10.0.0.1", "port": 9100, "os": "linux"},
           {"id": "srv-2", "name": "db", "address": "10.0.0.2", "port": 9100, "os": "linux"}]
ACCOUNTS = ["alice", "bob"]


def good_report(**overrides) -> dict:
    report = {"schema_expected": 6, "schema_version": 6, "database_reachable": True, "database_error": None,
              "usernames": list(ACCOUNTS), "servers_status": 200, "server_ids": ["srv-1", "srv-2"],
              "targets_written": True, "targets_groups": 2, "targets_error": None}
    report.update(overrides)
    return report


class RehearsalTestCase(unittest.TestCase):
    def setUp(self):
        self.r = load(ROOT / "deploy" / "restore-rehearsal.py", "restore_rehearsal")
        self.backup = self.r.backup
        self.backup.SCRYPT_LOG2_N = 10
        self.tmp = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.backups = self.tmp / "backups"
        self.backups.mkdir()

    def make_run(self, key=None, servers=SERVERS) -> Path:
        data = self.tmp / "data"
        data.mkdir(exist_ok=True)
        (data / "servers.json").write_text(json.dumps(servers), encoding="utf-8")
        settings = self.tmp / "settings"
        if not settings.exists():
            make_settings(settings)
            (settings / "api/api.env").write_text(
                "UNIDASH_SECRET_KEY=restored-key\n"
                "UNIDASH_DATABASE_URL=postgresql://app:live@postgres:5432/unidash\n"
                "UNIDASH_CLIQ_WEBHOOK_URL=https://cliq.example/hook?token=x&y=z\n"
                "UNIDASH_METRICS_TOKEN_FILE=/run/unidash/prometheus/metrics_token\n"
                "UNIDASH_SOMETHING_DIR=/live/place\n"
                "UNIDASH_PROTECT_READS=1\n", encoding="utf-8")
        with mock.patch.object(self.backup, "database_url", return_value=None):
            self.backup.run_backup(self.backups, 3, True, data, settings_dir=settings, key=key)
        (run,) = self.backup.verified_runs(self.backups)[:1]
        # A dump, as far as the manifest is concerned; pg_restore is stood in for.
        manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
        manifest["database"] = {"file": "database.dump", "bytes": 5}
        (run / "database.dump").write_bytes(b"PGDMP")
        self.backup.write_manifest(run, manifest)
        return run

    def rehearse(self, run, *, report=None, child_error=None, restore_code=0, su="postgresql://su:pw@db:5432/postgres",
                 key=None, accounts=ACCOUNTS, keep=False, pg_restore="pg_restore", dump_ids=None, drop_error=None):
        self.dropped, self.created, self.envs = [], [], []

        def create(url, prefix):
            self.created.append((url, prefix))
            return prefix + "20260926120000"

        def drop(url, name):
            if drop_error:
                raise drop_error
            self.dropped.append(name)

        def child(env, timeout=None):
            self.envs.append(env)
            if child_error:
                raise child_error
            return report if report is not None else good_report()

        completed = subprocess.CompletedProcess([], restore_code, "", "pg_restore: error: bad archive")
        with mock.patch.dict(os.environ, {"UNIDASH_SUPERUSER_URL": su or "", "UNIDASH_DB_SUPERUSER": ""}), \
             mock.patch.object(self.r.drill, "create_scratch", side_effect=create), \
             mock.patch.object(self.r.drill, "restore_into", return_value=completed) as restored, \
             mock.patch.object(self.r.drill, "drop_scratch", side_effect=drop), \
             mock.patch.object(self.r.backup, "find_tool", return_value=pg_restore), \
             mock.patch.object(self.r, "dump_usernames", return_value=list(accounts)), \
             mock.patch.object(self.r, "dump_server_ids", return_value=dump_ids), \
             mock.patch.object(self.r, "run_child", side_effect=child):
            result = self.r.rehearse(run, keep, True, key)
        self.restored = restored
        return result


class ChildEnvironmentTests(RehearsalTestCase):
    def test_every_pointer_in_the_restored_settings_is_replaced(self):
        settings = self.tmp / "s"
        (settings / "api").mkdir(parents=True)
        (settings / "api" / "api.env").write_text(
            "# comment\nUNIDASH_SECRET_KEY=restored-key\n"
            "UNIDASH_DATABASE_URL=postgresql://app:live@postgres:5432/unidash\n"
            "UNIDASH_CLIQ_WEBHOOK_URL=https://cliq.example/hook?a=b&c=d\n"
            "UNIDASH_OPS_STATUS_FILE=/ops/status.json\nUNIDASH_BACKUP_DIR=/backups\n"
            "UNIDASH_PROTECT_READS=1\nUNIDASH_RATE_LIMIT=0\n", encoding="utf-8")
        with mock.patch.dict(os.environ, {"UNIDASH_DATABASE_URL": "postgresql://app:live@postgres/unidash",
                                          "UNIDASH_SUPERUSER_URL": "postgresql://su:pw@postgres/postgres"}):
            env = self.r.child_env(settings, self.tmp / "d", self.tmp / "t" / "servers.json",
                                   "postgresql://su:pw@db/unidash_rehearsal_1")
        self.assertEqual(env["UNIDASH_SECRET_KEY"], "restored-key", "the restored settings are the point")
        self.assertEqual(env["UNIDASH_RATE_LIMIT"], "0")
        self.assertEqual(env["UNIDASH_DATABASE_URL"], "postgresql://su:pw@db/unidash_rehearsal_1")
        self.assertEqual(env["UNIDASH_DATA_DIR"], str(self.tmp / "d"))
        self.assertEqual(env["UNIDASH_TARGETS_FILE"], str(self.tmp / "t" / "servers.json"))
        self.assertEqual(env["UNIDASH_CLIQ_WEBHOOK_URL"], "", "a rehearsal must never post to the chat")
        self.assertEqual(env["UNIDASH_PROM_URL"], self.r.NOWHERE)
        self.assertEqual(env["UNIDASH_ALERTMANAGER_URL"], self.r.NOWHERE)
        self.assertEqual(env["UNIDASH_PROTECT_READS"], "0")
        self.assertNotIn("UNIDASH_OPS_STATUS_FILE", env)
        self.assertNotIn("UNIDASH_BACKUP_DIR", env)
        self.assertNotIn("UNIDASH_SUPERUSER_URL", env, "nothing UNIDASH_* is inherited from the scheduler")

    def test_the_env_file_is_read_literally(self):
        path = self.tmp / "api.env"
        path.write_text("A=b=c\n  # skip\nB=\"quoted\"\nnot a line\n", encoding="utf-8")
        self.assertEqual(self.r.read_env_file(path), {"A": "b=c", "B": '"quoted"'})
        self.assertEqual(self.r.read_env_file(self.tmp / "missing"), {})


class RehearsalVerdictTests(RehearsalTestCase):
    def test_a_run_from_schema_v9_is_checked_against_its_dump(self):
        # The inventory is in the dump; the run's data holds only mirrors.
        run = self.make_run()
        manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
        manifest["data"] = [e for e in manifest["data"] if e["file"] != "servers.json"]
        self.backup.write_manifest(run, manifest)
        (run / "data" / "servers.json").unlink()
        result = self.rehearse(run, dump_ids={"srv-1", "srv-2"})
        self.assertTrue(result["ok"], result)
        self.assertIn("inventory restored (2 servers)", result["checks"])
        result = self.rehearse(run, dump_ids=None)
        self.assertFalse(result["ok"])
        self.assertIn("no inventory", result["reason"])

    def test_a_whole_rehearsal_passes_and_leaves_nothing_behind(self):
        run = self.make_run()
        result = self.rehearse(run)
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.created[0][1], "unidash_rehearsal_")
        self.assertEqual(self.dropped, ["unidash_rehearsal_20260926120000"])
        args = self.restored.call_args.args
        self.assertEqual(args[1], "postgresql://su:pw@db:5432/unidash_rehearsal_20260926120000")
        self.assertEqual(args[2], run / "database.dump")
        env = self.envs[0]
        work = Path(env["UNIDASH_DATA_DIR"]).parent
        self.assertFalse(work.exists(), "the restored settings are every secret; they must not linger")
        self.assertEqual(env["UNIDASH_SECRET_KEY"], "restored-key")
        self.assertIn("/api/servers lists the 2 servers of the backup", result["checks"])
        self.assertIn("the accounts are the dump's (2)", result["checks"])

    def test_an_empty_servers_table_is_an_empty_inventory_not_no_table(self):
        """`dump_ids or servers.json` read an empty table as "no table" and
        held the API to the run's old servers.json instead."""
        run = self.make_run()
        result = self.rehearse(run, dump_ids=set(), report=good_report(server_ids=[]))
        self.assertTrue(result["ok"], result)
        self.assertIn("inventory restored (0 servers)", result["checks"])
        self.assertFalse(self.rehearse(run, dump_ids=set())["ok"], "an API listing servers the dump lacks fails")

    def test_a_drop_that_fails_leaves_the_verdict_and_takes_the_settings_anyway(self):
        run = self.make_run()
        with mock.patch("builtins.print"):
            result = self.rehearse(run, drop_error=OSError("postgresql://su:pw@db:5432/postgres is gone"))
        self.assertTrue(result["ok"], "the verdict is about the backup")
        self.assertIn("was not dropped", result["cleanup_error"])
        self.assertNotIn(":pw@", result["cleanup_error"])
        work = Path(self.envs[0]["UNIDASH_DATA_DIR"]).parent
        self.assertFalse(work.exists(), "the decrypted settings go whatever the drop did")

    def test_encrypted_settings_are_opened_with_the_key(self):
        run = self.make_run(key="the-backup-key-0123456789")
        self.assertTrue(self.rehearse(run, key="the-backup-key-0123456789")["ok"])
        result = self.rehearse(run, key=None)
        self.assertTrue(result["not_run"])
        self.assertIn("encrypted", result["reason"])

    def test_each_failed_check_fails_it_with_a_reason_and_still_cleans_up(self):
        cases = {
            "could not reach the restored database": dict(report=good_report(database_reachable=False,
                                                                             database_error="refused")),
            "this API expects v6": dict(report=good_report(schema_version=5)),
            "/api/servers answered 503": dict(report=good_report(servers_status=503)),
            "missing ['srv-2']": dict(report=good_report(server_ids=["srv-1"])),
            "unexpected ['srv-9']": dict(report=good_report(server_ids=["srv-1", "srv-2", "srv-9"])),
            "the dump holds ['alice', 'bob']": dict(report=good_report(usernames=["alice"])),
            "file_sd document was not written": dict(report=good_report(targets_written=False,
                                                                        targets_error="no such file")),
            "pg_restore failed": dict(restore_code=1),
        }
        run = self.make_run()
        for reason, case in cases.items():
            with self.subTest(reason=reason):
                result = self.rehearse(run, **case)
                self.assertFalse(result["ok"])
                self.assertIn(reason, result["reason"])
                self.assertEqual(len(self.dropped), 1, "the scratch database is dropped on a failure too")

    def test_an_api_that_will_not_start_is_dropped_all_the_same(self):
        run = self.make_run()
        with self.assertRaises(RuntimeError):
            self.rehearse(run, child_error=RuntimeError("the API did not start (exit 1): ImportError"))
        self.assertEqual(len(self.dropped), 1)

    def test_what_the_operator_must_fix_is_not_run(self):
        run = self.make_run()
        for kwargs, words in ((dict(su=None), "UNIDASH_SUPERUSER_URL"), (dict(pg_restore=None), "pg_restore")):
            with self.subTest(words=words):
                result = self.rehearse(run, **kwargs)
                self.assertTrue(result["not_run"])
                self.assertIn(words, result["reason"])
                self.assertEqual(self.created, [], "nothing was created")

    def test_a_run_without_settings_cannot_bring_unidash_back(self):
        run = self.make_run()
        manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
        manifest["settings"] = []
        self.backup.write_manifest(run, manifest)
        result = self.rehearse(run)
        self.assertFalse(result["ok"])
        self.assertNotIn("not_run", result)
        self.assertIn("no settings snapshot", result["reason"])

    def test_keep_leaves_both_and_names_them(self):
        run = self.make_run()
        result = self.rehearse(run, keep=True)
        self.assertEqual(self.dropped, [])
        self.assertEqual(result["kept"]["scratch"], "unidash_rehearsal_20260926120000")
        self.assertTrue(Path(result["kept"]["directory"]).is_dir())


class MainTests(RehearsalTestCase):
    def main(self, *extra):
        argv = ["restore-rehearsal.py", "--backups", str(self.backups), "--quiet", *extra]
        with mock.patch.object(sys, "argv", argv), mock.patch("builtins.print"), \
             mock.patch.object(self.backup, "verify_only", return_value=0) as verified:
            code = self.r.main()
        self.verified = verified
        return code

    def test_the_run_is_verified_first_but_not_its_history(self):
        self.make_run()
        with mock.patch.object(self.r, "rehearse", return_value={"ok": True, "backup": "x", "checks": []}):
            self.assertEqual(self.main(), 0)
        self.assertIs(self.verified.call_args.kwargs["history"], False)

    def test_a_run_that_does_not_verify_fails_and_says_so(self):
        self.make_run()
        argv = ["restore-rehearsal.py", "--backups", str(self.backups), "--quiet"]
        with mock.patch.object(sys, "argv", argv), mock.patch("builtins.print"), \
             mock.patch.object(self.backup, "verify_only", side_effect=SystemExit("the dump is unreadable")):
            self.assertEqual(self.r.main(), 1)
        self.assertIn("does not verify: the dump is unreadable", self.verdicts()[-1]["reason"])

    def verdicts(self):
        return [json.loads(line) for line in
                (self.backups / "restore-rehearsals.log").read_text(encoding="utf-8").splitlines()]

    def test_no_backup_is_not_run_and_logged(self):
        self.assertEqual(self.main(), self.r.NOT_RUN)
        self.assertTrue(self.verdicts()[-1]["not_run"])

    def test_a_pass_and_a_failure_are_logged_with_their_exit_codes(self):
        self.make_run()
        with mock.patch.object(self.r, "rehearse", return_value={"ok": True, "backup": "x", "checks": []}):
            self.assertEqual(self.main(), 0)
        with mock.patch.object(self.r, "rehearse", return_value={"ok": False, "reason": "the accounts differ"}):
            self.assertEqual(self.main(), 1)
        self.assertEqual([v["ok"] for v in self.verdicts()], [True, False])
        self.assertEqual(self.verdicts()[-1]["reason"], "the accounts differ")

    def test_a_crash_is_logged_with_the_password_hidden(self):
        self.make_run()
        boom = RuntimeError("could not connect to postgresql://postgres:hunter2@db:5432/postgres")
        with mock.patch.object(self.r, "rehearse", side_effect=boom):
            self.assertEqual(self.main(), 1)
        reason = self.verdicts()[-1]["reason"]
        self.assertIn("postgres:***@db", reason)
        self.assertNotIn("hunter2", reason)


class ChildApiTests(RehearsalTestCase):
    """The child for real: the API started on a restored copy, asked for its
    servers through ASGI, its accounts and schema read back. Against the
    suite's own test database, which is what a scratch restore would be."""

    def test_the_child_starts_the_api_and_reports_what_it_serves(self):
        settings = self.tmp / "restored-settings"
        (settings / "api").mkdir(parents=True)
        (settings / "api" / "api.env").write_text(
            f"UNIDASH_SECRET_KEY={_env.SECRET_KEY}\nUNIDASH_ARGON2_MEMORY_KIB=8192\n", encoding="utf-8")
        data = self.tmp / "restored-data"
        data.mkdir()
        (data / "servers.json").write_text(json.dumps(SERVERS), encoding="utf-8")
        targets = self.tmp / "restored-targets" / "servers.json"
        env = self.r.child_env(settings, data, targets, os.environ["UNIDASH_DATABASE_URL"])
        # A run from before schema v9: its dump has no inventory, so the
        # restored table is empty and the API imports the run's servers.json.
        from app.db import db as test_db

        test_db.execute("TRUNCATE servers")

        report = self.r.run_child(env)

        from app.db import SCHEMA_VERSION, db

        self.assertTrue(report["database_reachable"], report)
        self.assertEqual(report["schema_version"], SCHEMA_VERSION)
        self.assertEqual(report["schema_expected"], SCHEMA_VERSION)
        self.assertEqual(report["servers_status"], 200)
        self.assertEqual(report["server_ids"], ["srv-1", "srv-2"])
        expected = [row[0] for row in db.query("SELECT username FROM users ORDER BY username")]
        self.assertEqual(report["usernames"], expected)
        self.assertTrue(report["targets_written"], report)
        self.assertEqual(report["targets_groups"], 2)
        self.assertTrue(targets.is_file(), "the file_sd document lands where it was told, not in the live one")

    def test_a_child_that_cannot_start_says_why(self):
        settings = self.tmp / "s"
        (settings / "api").mkdir(parents=True)
        # A restored setting the API refuses at import.
        (settings / "api" / "api.env").write_text("UNIDASH_CORS_ORIGINS=*\n", encoding="utf-8")
        env = self.r.child_env(settings, self.tmp / "d", self.tmp / "t" / "servers.json",
                               os.environ["UNIDASH_DATABASE_URL"])
        with self.assertRaises(RuntimeError) as caught:
            self.r.run_child(env)
        self.assertIn("the API did not start", str(caught.exception))
        self.assertIn("UNIDASH_CORS_ORIGINS", str(caught.exception))


class RehearsalEdgeTests(RehearsalTestCase):
    main = MainTests.main

    def test_a_run_without_a_dump_is_not_rehearsed(self):
        run = self.make_run()
        manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
        manifest["database"] = None
        self.backup.write_manifest(run, manifest)
        result = self.rehearse(run)
        self.assertFalse(result["ok"])
        self.assertIn("no database dump", result["reason"])
        self.assertEqual(self.created, [])

    def test_a_pass_logs_each_check(self):
        self.make_run()
        logged = []
        with mock.patch.object(self.r, "rehearse", return_value={"ok": True, "backup": "x", "checks": ["one"]}),                 mock.patch.object(self.backup, "log", side_effect=lambda line, quiet: logged.append(line)):
            self.assertEqual(self.main(), 0)
        self.assertIn("  ok        one", logged)

    def test_the_api_check_flag_prints_the_childs_report(self):
        with mock.patch.object(sys, "argv", ["restore-rehearsal.py", "--api-check"]),                 mock.patch.object(self.r, "api_check", return_value={"servers_status": 200}),                 mock.patch("builtins.print") as out:
            self.assertEqual(self.r.main(), 0)
        self.assertEqual(out.call_args.args[0], self.r.REPORT + '{"servers_status": 200}')

    def test_the_dumps_servers_and_accounts_are_read_from_the_database(self):
        from app.db import db

        url = os.environ["UNIDASH_DATABASE_URL"]
        expected = {row[0] for row in db.query("SELECT id FROM servers")}
        self.assertEqual(self.r.dump_server_ids(url), expected)
        self.assertEqual(self.r.dump_usernames(url),
                         [row[0] for row in db.query("SELECT username FROM users ORDER BY username")])

    def test_a_dump_without_a_servers_table_has_no_inventory_there(self):
        conn = mock.MagicMock()
        conn.__enter__.return_value.execute.return_value.fetchone.return_value = (None,)
        with mock.patch("psycopg.connect", return_value=conn):
            self.assertIsNone(self.r.dump_server_ids("postgresql://x"))
        self.assertIsNone(self.r.inventory_ids(self.tmp))


if __name__ == "__main__":
    unittest.main()
