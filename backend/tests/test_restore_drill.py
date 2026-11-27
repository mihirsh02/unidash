"""The restore drill's decisions, with the cluster and pg_restore stood in for.

The drill's real work - CREATE DATABASE, pg_restore, the queries against the
result - needs a PostgreSQL cluster, and the smoke test is what runs it for
real. Everything around that work is decisions, and those are what failed
silently before: which run it picks, whether a missing credential reads as
"not run" or as a backup that would not restore, which check a bad restore
fails, whether the scratch database is dropped on every path out, and what
lands in the log. Here psycopg.connect, pg_restore and the live database are
fakes, so each of those can be driven to each of its answers.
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
from tests.test_deploy_tools import ROOT, load

RUNS = ("2026-09-20T023000Z", "2026-09-21T023000Z", "2026-09-22T023000Z")


class FakeCluster:
    """psycopg.connect's stand-in: records what is run, answers from a table.

    `answers` maps a fragment of a statement's repr to what fetchone()
    returns for it, so a test states only the answers it is about. A count
    names its table as psycopg's sql module composes it -
    `count(*) FROM '), Identifier('users')` - which `user_domains` cannot
    also match. Every connection's URL is kept,
    which is how the scratch database's name is checked.
    """

    def __init__(self, answers=None, refuse=()):
        self.answers = dict(answers or {})
        self.refuse = tuple(refuse)
        self.statements: list[str] = []
        self.urls: list[str] = []

    def connect(self, url, **_kwargs):
        if any(part in url for part in self.refuse):
            raise OSError(f"connection refused for postgresql://u:secret@{url.rsplit('@', 1)[-1]}")
        self.urls.append(url)
        return _Conn(self)

    def answer(self, statement: str):
        for fragment, row in self.answers.items():
            if fragment in statement:
                return row
        return (0,)


class _Conn:
    def __init__(self, cluster: FakeCluster):
        self.cluster = cluster
        self._last = ""

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def execute(self, statement, params=None):
        self._last = repr(statement)
        self.cluster.statements.append(self._last)
        return self

    def cursor(self):
        return self

    def fetchone(self):
        return self.cluster.answer(self._last)


class DrillTestCase(unittest.TestCase):
    def setUp(self):
        self.drill = load(ROOT / "deploy" / "restore-drill.py", "restore_drill_unit")
        self.tmp = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.backups = self.tmp / "backups"
        self.backups.mkdir()

    def make_run(self, name: str, *, database: bool = True, verified: bool = True) -> Path:
        run = self.backups / name
        run.mkdir()
        manifest = {"verified": verified, "database": "database.dump" if database else None}
        (run / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        (run / "database.dump").write_bytes(b"PGDMP")
        return run

    def healthy(self, **overrides) -> FakeCluster:
        """A restore that comes back whole: every table, schema v6, one user."""
        answers = {"count(*) FROM '), Identifier('users')": (3,), "count(*) FROM '), Identifier('domains')": (2,),
                   "count(*) FROM '), Identifier('user_domains')": (4,), "max(version)": (6,),
                   "LEFT JOIN": (0,)}
        answers.update(overrides)
        return FakeCluster(answers)

    def run_drill(self, run: Path, cluster: FakeCluster, *, restore_code=0, keep=False,
                  su="postgresql://postgres:pw@db:5432/postgres", live=None, pg_restore="pg_restore"):
        completed = subprocess.CompletedProcess([], restore_code, "", "error: bad archive\n")
        env = {"UNIDASH_SUPERUSER_URL": su or "", "UNIDASH_DB_SUPERUSER": ""}
        with mock.patch("psycopg.connect", side_effect=cluster.connect), \
             mock.patch.object(self.drill.subprocess, "run", return_value=completed) as ran, \
             mock.patch.object(self.drill.backup, "find_tool", return_value=pg_restore), \
             mock.patch.object(self.drill.backup, "database_url", return_value=live), \
             mock.patch.dict(os.environ, env):
            result = self.drill.drill(run, keep, True)
        self.ran = ran
        return result

    def scratch_statements(self, verb: str) -> list[str]:
        return [s for s in getattr(self, "cluster", FakeCluster()).statements if verb in s]


class SuperuserTests(DrillTestCase):
    def test_the_environment_wins(self):
        with mock.patch.dict(os.environ, {"UNIDASH_SUPERUSER_URL": " postgresql://su@h/p "}):
            self.assertEqual(self.drill.superuser_url(), "postgresql://su@h/p")

    def test_else_the_file_it_names(self):
        creds = self.tmp / "su"
        creds.write_text("# comment\nOTHER=x\nDATABASE_URL=postgresql://su@file/p\n", encoding="utf-8")
        with mock.patch.dict(os.environ, {"UNIDASH_SUPERUSER_URL": "", "UNIDASH_DB_SUPERUSER": str(creds)}):
            self.assertEqual(self.drill.superuser_url(), "postgresql://su@file/p")

    def test_nothing_usable_is_none(self):
        empty = self.tmp / "empty"
        empty.write_text("DATABASE_URL=\n", encoding="utf-8")
        for named in ("", str(self.tmp / "missing"), str(empty)):
            with self.subTest(named=named), \
                 mock.patch.dict(os.environ, {"UNIDASH_SUPERUSER_URL": "", "UNIDASH_DB_SUPERUSER": named}):
                self.assertIsNone(self.drill.superuser_url())


class ChoosingTheRunTests(DrillTestCase):
    def test_the_newest_verified_run_by_name(self):
        for name in RUNS:
            self.make_run(name)
        self.assertEqual(self.drill.newest_backup(self.backups).name, RUNS[-1])

    def test_an_unfinished_run_and_other_folders_are_passed_over(self):
        self.make_run(RUNS[0])
        self.make_run(RUNS[1], verified=False)
        (self.backups / "9999-scratch").mkdir()
        (self.backups / "restore-drills.log").write_text("", encoding="utf-8")
        self.assertEqual(self.drill.newest_backup(self.backups).name, RUNS[0])

    def test_no_run_at_all_is_none(self):
        self.assertIsNone(self.drill.newest_backup(self.backups))

    def test_the_password_is_taken_out_of_the_url_for_the_tools(self):
        target = self.drill.backup.libpq_target
        url, env = target("postgresql://unidash_app:p%40ss%2Fw0rd@postgres:5432/unidash?sslmode=disable")
        self.assertEqual(url, "postgresql://unidash_app@postgres:5432/unidash?sslmode=disable")
        self.assertEqual(env["PGPASSWORD"], "p@ss/w0rd")
        for plain in ("postgresql://su@h/p", "host=db dbname=x", "postgresql://h:5432/p"):
            with self.subTest(url=plain):
                self.assertEqual(target(plain)[0], plain)

    def test_the_scratch_url_keeps_the_server_and_changes_the_database(self):
        self.assertEqual(self.drill.with_database("postgresql://su:pw@db:5432/postgres", "scratch"),
                         "postgresql://su:pw@db:5432/scratch")


class QueryHelperTests(DrillTestCase):
    def test_counts_asks_each_table_it_is_given(self):
        cluster = self.healthy()
        with mock.patch("psycopg.connect", side_effect=cluster.connect):
            got = self.drill.counts("postgresql://x/d", ("users", "domains"))
        self.assertEqual(got, {"users": 3, "domains": 2})

    def test_schema_version_reads_the_highest_row(self):
        cluster = self.healthy()
        with mock.patch("psycopg.connect", side_effect=cluster.connect):
            self.assertEqual(self.drill.schema_version("postgresql://x/d"), 6)
        cluster.answers["max(version)"] = None
        with mock.patch("psycopg.connect", side_effect=cluster.connect):
            self.assertIsNone(self.drill.schema_version("postgresql://x/d"))


class DrillVerdictTests(DrillTestCase):
    def test_a_whole_restore_passes_and_the_scratch_database_is_dropped(self):
        run = self.make_run(RUNS[0])
        self.cluster = self.healthy()
        result = self.run_drill(run, self.cluster)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["schema_version"], 6)
        self.assertEqual(result["restored"]["users"], 3)
        self.assertIn("no orphaned grants", result["checks"])
        created = self.scratch_statements("CREATE DATABASE")
        dropped = self.scratch_statements("DROP DATABASE")
        self.assertEqual(len(created), 1)
        self.assertEqual(len(dropped), 1)
        scratch = created[0].split("Identifier('", 1)[1].split("'", 1)[0]
        self.assertRegex(scratch, r"^unidash_restore_\d{14}$")
        self.assertIn(scratch, dropped[0])
        self.assertNotIn("scratch", result)
        # pg_restore was pointed at the scratch database and the run's dump,
        # never at the live one.
        args = self.ran.call_args.args[0]
        self.assertEqual(args[0], "pg_restore")
        self.assertEqual(args[args.index("--dbname") + 1], f"postgresql://postgres@db:5432/{scratch}")
        self.assertEqual(args[-1], str(run / "database.dump"))
        # The password in the tool's environment, never on its command line,
        # where every process on the host can read it.
        self.assertNotIn(":pw@", " ".join(args))
        self.assertEqual(self.ran.call_args.kwargs["env"]["PGPASSWORD"], "pw")

    def test_keep_scratch_leaves_the_database_and_names_it(self):
        run = self.make_run(RUNS[0])
        self.cluster = self.healthy()
        result = self.run_drill(run, self.cluster, keep=True)
        self.assertTrue(result["ok"])
        self.assertTrue(result["scratch"].startswith("unidash_restore_"))
        self.assertEqual(self.scratch_statements("DROP DATABASE"), [])

    def test_a_json_only_run_has_nothing_to_restore(self):
        run = self.make_run(RUNS[0], database=False)
        self.cluster = self.healthy()
        result = self.run_drill(run, self.cluster)
        self.assertFalse(result["ok"])
        self.assertIn("no database dump", result["reason"])
        self.assertNotIn("not_run", result)
        self.assertEqual(self.cluster.urls, [], "nothing was created for a run with no dump")

    def test_no_superuser_is_not_run_rather_than_failed(self):
        run = self.make_run(RUNS[0])
        self.cluster = self.healthy()
        result = self.run_drill(run, self.cluster, su=None)
        self.assertTrue(result["not_run"])
        self.assertIn("UNIDASH_SUPERUSER_URL", result["reason"])
        self.assertEqual(self.cluster.urls, [])

    def test_no_pg_restore_is_not_run_either(self):
        run = self.make_run(RUNS[0])
        self.cluster = self.healthy()
        result = self.run_drill(run, self.cluster, pg_restore=None)
        self.assertTrue(result["not_run"])
        self.assertIn("pg_restore not found", result["reason"])

    def test_each_failed_check_fails_the_drill_and_still_drops_the_scratch(self):
        cases = {
            "pg_restore failed": dict(restore_code=1),
            "no schema_version row": dict(answers={"max(version)": (None,)}),
            "users table is empty": dict(answers={"count(*) FROM '), Identifier('users')": (0,)}),
            "grant(s) point at": dict(answers={"LEFT JOIN": (2,)}),
        }
        run = self.make_run(RUNS[0])
        for reason, case in cases.items():
            with self.subTest(reason=reason):
                self.cluster = self.healthy(**case.get("answers", {}))
                result = self.run_drill(run, self.cluster, restore_code=case.get("restore_code", 0))
                self.assertFalse(result["ok"])
                self.assertIn(reason, result["reason"])
                self.assertEqual(len(self.scratch_statements("DROP DATABASE")), 1)

    def test_the_tables_are_every_table_the_application_creates(self):
        """TABLE_SINCE is written out, not read from db.py (see there); this
        keeps the two equal."""
        import re

        from app import db as db_module

        created = set(re.findall(r"CREATE TABLE IF NOT EXISTS (\w+)", db_module.SCHEMA))
        self.assertEqual(set(self.drill.TABLE_SINCE), created)
        self.assertTrue(all(v <= db_module.SCHEMA_VERSION for v in self.drill.TABLE_SINCE.values()))

    def test_a_table_that_is_not_there_is_named_not_crashed_on(self):
        """counts() used to raise UndefinedTable before the check that names
        the missing table could run; it asks to_regclass first now."""
        run = self.make_run(RUNS[0])
        self.cluster = self.healthy(**{"public.servers": (None,), "max(version)": (16,)})
        real_execute = _Conn.execute

        def execute(conn, statement, params=None):
            real_execute(conn, statement, params)
            if params:  # to_regclass's argument, so the fake can answer by table
                conn._last += repr(params)
            return conn

        with mock.patch.object(_Conn, "execute", execute):
            result = self.run_drill(run, self.cluster)
        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "tables missing after restore: servers")
        self.assertEqual(len(self.scratch_statements("DROP DATABASE")), 1)
        # A run from before schema v9 had no servers table to lose.
        self.cluster = self.healthy(**{"public.servers": (None,), "max(version)": (8,)})
        with mock.patch.object(_Conn, "execute", execute):
            self.assertTrue(self.run_drill(run, self.cluster)["ok"])

    def test_a_drop_that_fails_is_recorded_beside_the_verdict(self):
        run = self.make_run(RUNS[0])
        self.cluster = self.healthy()
        gone = OSError("could not connect to postgresql://postgres:pw@db:5432/postgres")
        with mock.patch.object(self.drill, "drop_scratch", side_effect=gone), mock.patch("builtins.print"):
            result = self.run_drill(run, self.cluster)
        self.assertTrue(result["ok"], result)
        self.assertIn("was not dropped", result["cleanup_error"])
        self.assertNotIn(":pw@", result["cleanup_error"])

    def test_a_restore_missing_a_table_names_it(self):
        run = self.make_run(RUNS[0])
        self.cluster = self.healthy()
        real_counts = self.drill.counts

        def short(url, tables):
            got = real_counts(url, tables)
            got.pop("audit_log", None)
            return got

        with mock.patch.object(self.drill, "counts", side_effect=short):
            result = self.run_drill(run, self.cluster)
        self.assertFalse(result["ok"])
        self.assertIn("tables missing after restore: audit_log", result["reason"])
        self.assertEqual(len(self.scratch_statements("DROP DATABASE")), 1)

    def test_live_counts_that_match_are_said_to(self):
        run = self.make_run(RUNS[0])
        self.cluster = self.healthy()
        result = self.run_drill(run, self.cluster, live="postgresql://app@live/unidash")
        self.assertTrue(result["ok"])
        self.assertEqual(result["live"], {"users": 3, "domains": 2, "user_domains": 4})
        self.assertIn("row counts match the live database", result["checks"])

    def test_live_counts_that_differ_are_reported_not_failed(self):
        run = self.make_run(RUNS[0])
        self.cluster = self.healthy()
        real_counts = self.drill.counts

        def drifted(url, tables):
            got = real_counts(url, tables)
            if "live" in url:
                got["users"] = 5
            return got

        with mock.patch.object(self.drill, "counts", side_effect=drifted):
            result = self.run_drill(run, self.cluster, live="postgresql://app@live/unidash")
        self.assertTrue(result["ok"])
        self.assertTrue(any("users 3->5" in c for c in result["checks"]), result["checks"])

    def test_a_live_database_that_is_down_is_not_a_failed_drill(self):
        run = self.make_run(RUNS[0])
        self.cluster = self.healthy()
        self.cluster.refuse = ("live",)
        result = self.run_drill(run, self.cluster, live="postgresql://app:pw@live/unidash")
        self.assertTrue(result["ok"])
        self.assertTrue(any(c.startswith("live database not compared") for c in result["checks"]))


class MainTests(DrillTestCase):
    def main(self, *extra):
        argv = ["restore-drill.py", "--backups", str(self.backups), "--quiet", *extra]
        with mock.patch.object(sys, "argv", argv), \
             mock.patch.object(self.drill.backup, "verify_only", return_value=0), \
             mock.patch("builtins.print"):
            return self.drill.main()

    def verdicts(self, path=None):
        path = path or self.backups / "restore-drills.log"
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]

    def test_a_pass_is_exit_zero_and_one_logged_line(self):
        self.make_run(RUNS[0])
        self.make_run(RUNS[1])
        ok = {"ok": True, "backup": RUNS[1], "checks": ["pg_restore completed"]}
        with mock.patch.object(self.drill, "drill", return_value=ok) as drilled:
            self.assertEqual(self.main(), 0)
        self.assertEqual(drilled.call_args.args[0].name, RUNS[1], "the newest run is the one drilled")
        self.assertEqual(self.verdicts(), [ok])

    def test_a_named_run_and_a_named_log_are_used(self):
        chosen = self.make_run(RUNS[0])
        self.make_run(RUNS[1])
        log = self.tmp / "elsewhere" / "drills.log"
        with mock.patch.object(self.drill, "drill", return_value={"ok": True, "backup": RUNS[0], "checks": []}) as drilled:
            self.assertEqual(self.main("--backup", str(chosen), "--log", str(log), "--keep-scratch"), 0)
        self.assertEqual(drilled.call_args.args, (chosen, True, True))
        self.assertTrue(self.verdicts(log)[0]["ok"])

    def test_a_failed_check_is_exit_one(self):
        self.make_run(RUNS[0])
        with mock.patch.object(self.drill, "drill", return_value={"ok": False, "reason": "bad", "checks": []}):
            self.assertEqual(self.main(), 1)
        self.assertEqual(self.verdicts()[-1]["reason"], "bad")

    def test_not_run_is_exit_two(self):
        self.make_run(RUNS[0])
        with mock.patch.object(self.drill, "drill", return_value={"ok": False, "not_run": True, "reason": "x"}):
            self.assertEqual(self.main(), self.drill.NOT_RUN)

    def test_a_crash_is_logged_as_a_failure_with_the_password_hidden(self):
        self.make_run(RUNS[0])
        boom = RuntimeError("could not connect to postgresql://postgres:hunter2@db:5432/postgres")
        with mock.patch.object(self.drill, "drill", side_effect=boom):
            self.assertEqual(self.main(), 1)
        reason = self.verdicts()[-1]["reason"]
        self.assertIn("RuntimeError", reason)
        self.assertIn("postgres:***@db", reason)
        self.assertNotIn("hunter2", reason)

    def test_a_log_that_cannot_be_written_does_not_change_the_verdict(self):
        blocked = self.tmp / "a-file"
        blocked.write_text("", encoding="utf-8")
        with mock.patch("builtins.print") as printed:
            self.drill.append_log(blocked / "sub" / "drills.log", {"ok": True})
        self.assertIn("could not write", printed.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
