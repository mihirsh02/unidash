"""Prometheus's TSDB and Alertmanager's state in every backup, and back again.

A run restored without them brings the fleet back with every chart empty and
every silence gone. What is pinned here: the snapshot is asked for the way
Prometheus's admin API wants it; the archive is made from the snapshot and
checked (it lists, and every block's meta.json parses); a Prometheus that
does not answer costs the run its history and nothing else; the manifest and
--verify-only say which; only the newest runs keep the (large) TSDB archive;
and restore.py puts both back - refusing while either service still runs.

No Prometheus: the HTTP call is stood in for, and a snapshot is a directory
laid out the way Prometheus lays one out.
"""

from __future__ import annotations

import io
import json
import os
import sys
import tarfile
import tempfile
import time
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

from tests import _env
from tests.test_backup_settings import load

ULIDS = ("01M3EK92P18ZN3MZBFVBW4GPA7", "01M3EK3T2DGTBHHXDARVQ5P0DM")
SNAPSHOT = "20260926T101323Z-53698d3164bb5875"


def make_block(root: Path, ulid: str) -> None:
    """One TSDB block as Prometheus writes it: meta.json, index, tombstones, chunks/."""
    block = root / ulid
    (block / "chunks").mkdir(parents=True)
    (block / "meta.json").write_text(json.dumps({"ulid": ulid, "minTime": 0, "maxTime": 1, "version": 1}),
                                     encoding="utf-8")
    (block / "index").write_bytes(b"\x00" * 512)
    (block / "tombstones").write_bytes(b"\x00" * 9)
    (block / "chunks" / "000001").write_bytes(os.urandom(2048))


class Answer:
    """urlopen's answer, as a context manager."""

    def __init__(self, body: dict):
        self.body = json.dumps(body).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def read(self):
        return self.body


class HistoryTestCase(unittest.TestCase):
    def setUp(self):
        self.backup = load("backup")
        self.tmp = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.data = self.tmp / "data"
        self.data.mkdir()
        (self.data / "servers.json").write_text("[]", encoding="utf-8")
        self.out = self.tmp / "backups"
        self.out.mkdir()
        # Prometheus's data volume, with the snapshot it makes when asked.
        self.prom = self.tmp / "promdata"
        for ulid in ULIDS:
            make_block(self.prom / "snapshots" / SNAPSHOT, ulid)
        # Alertmanager's.
        self.am = self.tmp / "amdata"
        self.am.mkdir()
        (self.am / "silences").write_bytes(b"silence-protobuf")
        (self.am / "nflog").write_bytes(b"nflog-protobuf")

    def run_backup(self, snapshot=SNAPSHOT, **kw):
        failing = kw.pop("snapshot_error", None)
        side = self.backup.HistoryFailed(failing) if failing else None
        with mock.patch.object(self.backup, "database_url", return_value=None), \
             mock.patch.object(self.backup, "request_snapshot", return_value=snapshot, side_effect=side), \
             mock.patch("builtins.print"):
            return self.backup.run_backup(self.out, 3, True, self.data, prom_data=self.prom,
                                          prom_url="http://prometheus:9090",
                                          alertmanager_data=self.am,
                                          max_age_days=kw.pop("max_age_days", 0), **kw)

    def runs(self):
        return sorted(p for p in self.out.iterdir() if p.is_dir())

    def manifest(self, run: Path) -> dict:
        return json.loads((run / "manifest.json").read_text(encoding="utf-8"))


class SnapshotRequestTests(HistoryTestCase):
    def test_it_posts_to_the_admin_api_with_the_head_included(self):
        seen = {}

        def urlopen(request, timeout):
            seen.update(url=request.full_url, method=request.get_method(), timeout=timeout)
            return Answer({"status": "success", "data": {"name": SNAPSHOT}})

        with mock.patch.object(self.backup.urllib.request, "urlopen", side_effect=urlopen):
            self.assertEqual(self.backup.request_snapshot("http://prometheus:9090"), SNAPSHOT)
        self.assertEqual(seen["url"], "http://prometheus:9090/api/v1/admin/tsdb/snapshot?skip_head=false")
        self.assertEqual(seen["method"], "POST")
        self.assertEqual(seen["timeout"], self.backup.SNAPSHOT_TIMEOUT)

    def test_an_admin_api_that_is_off_says_which_flag_turns_it_on(self):
        refused = urllib.error.HTTPError(
            "http://prometheus:9090/api/v1/admin/tsdb/snapshot", 503, "Service Unavailable", {},
            io.BytesIO(b'{"status":"error","errorType":"unavailable","error":"admin APIs disabled"}'))
        with mock.patch.object(self.backup.urllib.request, "urlopen", side_effect=refused):
            with self.assertRaises(self.backup.HistoryFailed) as caught:
                self.backup.request_snapshot("http://prometheus:9090")
        self.assertIn("HTTP 503", str(caught.exception))
        self.assertIn("--web.enable-admin-api", str(caught.exception))

    def test_a_prometheus_that_does_not_answer_is_named(self):
        down = urllib.error.URLError(ConnectionRefusedError(111, "Connection refused"))
        with mock.patch.object(self.backup.urllib.request, "urlopen", side_effect=down):
            with self.assertRaises(self.backup.HistoryFailed) as caught:
                self.backup.request_snapshot("http://prometheus:9090")
        self.assertIn("did not answer", str(caught.exception))

    def test_a_name_that_could_leave_the_snapshots_directory_is_refused(self):
        for body in ({"status": "success", "data": {"name": "../../etc"}},
                     {"status": "error", "error": "boom"},
                     {"status": "success", "data": {}}):
            with self.subTest(body=body), \
                 mock.patch.object(self.backup.urllib.request, "urlopen", return_value=Answer(body)):
                with self.assertRaises(self.backup.HistoryFailed):
                    self.backup.request_snapshot("http://prometheus:9090")


class TsdbInTheRunTests(HistoryTestCase):
    def test_the_snapshot_is_archived_verified_and_recorded(self):
        self.assertEqual(self.run_backup(), 0)
        (run,) = self.runs()
        entry = self.manifest(run)["prometheus"]
        self.assertTrue(entry["ok"])
        self.assertEqual((entry["file"], entry["snapshot"], entry["blocks"]),
                         ("prometheus.tar.gz", SNAPSHOT, 2))
        archive = run / "prometheus.tar.gz"
        self.assertEqual(entry["bytes"], archive.stat().st_size)
        with tarfile.open(archive, "r:gz") as tar:
            names = set(tar.getnames())
        # Blocks at the top, exactly as they sit in the snapshot directory.
        self.assertIn(f"{ULIDS[0]}/meta.json", names)
        self.assertIn(f"{ULIDS[1]}/chunks/000001", names)
        self.assertFalse([n for n in names if n.startswith(("/", "snapshots"))])
        self.assertTrue(self.manifest(run)["verified"])
        self.assertEqual(self.backup.verify_only(run, quiet=True), 0)

    def test_a_prometheus_that_is_down_costs_the_history_and_nothing_else(self):
        code = self.run_backup(snapshot_error="Prometheus at http://prometheus:9090 did not answer")
        self.assertEqual(code, 0, "the database is what must not wait on Prometheus")
        (run,) = self.runs()
        manifest = self.manifest(run)
        self.assertTrue(manifest["verified"])
        self.assertEqual(manifest["prometheus"]["ok"], False)
        self.assertIn("did not answer", manifest["prometheus"]["error"])
        self.assertFalse((run / "prometheus.tar.gz").exists())
        self.assertTrue(manifest["alertmanager"]["ok"], "each part stands alone")
        self.assertEqual(self.backup.verify_only(run, quiet=True), 0)

    def test_a_snapshot_that_is_not_in_the_volume_is_a_failed_part(self):
        self.run_backup(snapshot="20260926T000000Z-0000000000000000")
        entry = self.manifest(self.runs()[0])["prometheus"]
        self.assertFalse(entry["ok"])
        self.assertIn("really its data volume", entry["error"])

    def test_an_unreadable_block_fails_the_part_and_leaves_no_archive(self):
        (self.prom / "snapshots" / SNAPSHOT / ULIDS[0] / "meta.json").write_text("{not json", encoding="utf-8")
        self.assertEqual(self.run_backup(), 0)
        run = self.runs()[0]
        entry = self.manifest(run)["prometheus"]
        self.assertFalse(entry["ok"])
        self.assertIn("meta.json", entry["error"])
        self.assertFalse((run / "prometheus.tar.gz").exists())

    def test_no_data_directory_means_no_history_asked_for(self):
        with mock.patch.object(self.backup, "database_url", return_value=None):
            self.assertEqual(self.backup.run_backup(self.out, 3, True, self.data), 0)
        manifest = self.manifest(self.runs()[0])
        self.assertIsNone(manifest["prometheus"])
        self.assertIsNone(manifest["alertmanager"])

    def test_verify_only_catches_a_damaged_archive_unless_told_to_skip_the_history(self):
        self.run_backup()
        run = self.runs()[0]
        archive = run / "prometheus.tar.gz"
        archive.write_bytes(archive.read_bytes()[: archive.stat().st_size // 2])
        with self.assertRaises(SystemExit) as caught:
            self.backup.verify_only(run, quiet=True)
        self.assertIn("unreadable", str(caught.exception))
        self.assertEqual(self.backup.verify_only(run, quiet=True, history=False), 0,
                         "a database restore must not be refused over the TSDB beside it")

    def test_an_archive_with_fewer_blocks_than_recorded_does_not_verify(self):
        self.run_backup()
        run = self.runs()[0]
        manifest = self.manifest(run)
        manifest["prometheus"]["blocks"] = 5
        self.backup.write_manifest(run, manifest)
        with self.assertRaises(SystemExit):
            self.backup.verify_only(run, quiet=True)

    def test_a_member_that_climbs_out_or_links_is_refused(self):
        bad = self.tmp / "bad.tar.gz"
        with tarfile.open(bad, "w:gz") as tar:
            info = tarfile.TarInfo("../outside")
            info.size = 1
            tar.addfile(info, io.BytesIO(b"x"))
        with self.assertRaises(SystemExit):
            self.backup.tsdb_blocks(bad)
        with tarfile.open(bad, "w:gz") as tar:
            link = tarfile.TarInfo(f"{ULIDS[0]}/index")
            link.type, link.linkname = tarfile.SYMTYPE, "/etc/passwd"
            tar.addfile(link)
        with self.assertRaises(SystemExit):
            self.backup.tsdb_blocks(bad)

    def test_old_snapshots_left_behind_are_reported(self):
        old = self.prom / "snapshots" / "20260901T000000Z-aaaaaaaaaaaaaaaa"
        old.mkdir()
        os.utime(old, (time.time() - 5 * 3600, time.time() - 5 * 3600))
        self.run_backup()
        self.assertEqual(self.manifest(self.runs()[0])["prometheus"]["stale_snapshots"], 1)
        self.assertEqual(self.backup.stale_snapshots(self.tmp / "nowhere"), 0)


class AlertmanagerInTheRunTests(HistoryTestCase):
    def test_silences_and_the_notification_log_are_copied_with_checksums(self):
        self.run_backup()
        run = self.runs()[0]
        entry = self.manifest(run)["alertmanager"]
        self.assertTrue(entry["ok"])
        self.assertEqual([f["file"] for f in entry["files"]], ["silences", "nflog"])
        self.assertEqual((run / "alertmanager" / "silences").read_bytes(), b"silence-protobuf")
        self.assertTrue(all(len(f["sha256"]) == 64 for f in entry["files"]))

        (run / "alertmanager" / "nflog").write_bytes(b"changed")
        with self.assertRaises(SystemExit) as caught:
            self.backup.verify_only(run, quiet=True)
        self.assertIn("nflog", str(caught.exception))

    def test_a_fresh_alertmanager_has_nothing_to_keep_and_that_is_fine(self):
        for name in ("silences", "nflog"):
            (self.am / name).unlink()
        self.run_backup()
        entry = self.manifest(self.runs()[0])["alertmanager"]
        self.assertEqual((entry["ok"], entry["files"]), (True, []))

    def test_a_volume_that_is_not_mounted_is_a_failed_part(self):
        self.am = self.tmp / "not-mounted"
        self.assertEqual(self.run_backup(), 0)
        entry = self.manifest(self.runs()[0])["alertmanager"]
        self.assertFalse(entry["ok"])
        self.assertIn("amdata volume", entry["error"])


class TsdbRetentionTests(HistoryTestCase):
    def make_run(self, name: str, ok: bool = True) -> Path:
        run = self.out / name
        run.mkdir()
        entry = {"ok": ok, "file": "prometheus.tar.gz" if ok else None, "bytes": 3, "blocks": 0}
        if ok:
            with tarfile.open(run / "prometheus.tar.gz", "w:gz"):
                pass
        self.backup.write_manifest(run, {"verified": True, "database": None, "data": [],
                                         "prometheus": entry, "alertmanager": None})
        return run

    def test_only_the_newest_archives_are_kept_and_the_manifests_say_so(self):
        names = [f"2026-09-{day:02d}T023000Z" for day in range(20, 26)]
        for name in names:
            self.make_run(name)
        with mock.patch("builtins.print"):
            removed = self.backup.prune_history(self.out, 3, quiet=True)
        self.assertEqual(sorted(removed), names[:3])
        for name in names[:3]:
            run = self.out / name
            self.assertFalse((run / "prometheus.tar.gz").exists())
            self.assertIn("pruned", self.manifest(run)["prometheus"])
            self.assertEqual(self.backup.verify_only(run, quiet=True), 0, "a pruned archive is not a damaged run")
        for name in names[3:]:
            self.assertTrue((self.out / name / "prometheus.tar.gz").exists())

    def test_runs_whose_tsdb_failed_do_not_count_toward_the_newest(self):
        self.make_run("2026-09-20T023000Z")
        for day in (21, 22, 23):
            self.make_run(f"2026-09-{day}T023000Z", ok=False)
        with mock.patch("builtins.print"):
            self.assertEqual(self.backup.prune_history(self.out, 1, quiet=True), [])
        self.assertTrue((self.out / "2026-09-20T023000Z" / "prometheus.tar.gz").exists(),
                        "three nights of Prometheus down must not prune the last good archive")

    def test_a_backup_prunes_with_the_rest_of_the_retention(self):
        for day in (20, 21, 22):
            self.make_run(f"2026-09-{day}T023000Z")
        self.run_backup(keep_tsdb=2)
        kept = [r.name for r in self.runs() if (r / "prometheus.tar.gz").exists()]
        self.assertEqual(len(kept), 2)
        self.assertEqual(kept[-1], self.runs()[-1].name, "the run just made keeps its archive")


class RestoreHistoryTests(HistoryTestCase):
    def setUp(self):
        super().setUp()
        self.restore = load("restore")
        self.run_backup()
        (self.run,) = self.runs()
        # The live volumes, as they are when the restore starts.
        self.live_prom = self.tmp / "live-prom"
        (self.live_prom / "wal").mkdir(parents=True)
        (self.live_prom / "lock").write_bytes(b"")
        self.live_am = self.tmp / "live-am"
        self.live_am.mkdir()
        (self.live_am / "silences").write_bytes(b"today's silences")

    def main(self, *extra, up=False):
        argv = ["restore.py", "--backup", str(self.run), "--prom-data-dir", str(self.live_prom),
                "--alertmanager-data-dir", str(self.live_am), *extra]
        printed = []
        with mock.patch.object(sys, "argv", argv), \
             mock.patch.object(self.restore, "api_is_up", return_value=up) as asked, \
             mock.patch("builtins.print", side_effect=lambda *a, **k: printed.append(" ".join(map(str, a)))):
            code = self.restore.main()
        self.asked = asked
        return code, "\n".join(printed)

    def test_without_confirm_it_plans_and_changes_nothing(self):
        code, out = self.main("--prometheus", "--alertmanager")
        self.assertEqual(code, 0)
        self.assertIn("2 blocks", out)
        self.assertIn("silences, nflog", out)
        self.assertIn("nothing changed", out)
        self.assertTrue((self.live_prom / "wal").is_dir())
        self.assertEqual((self.live_am / "silences").read_bytes(), b"today's silences")

    def test_it_refuses_while_either_service_answers(self):
        code, out = self.main("--prometheus", "--alertmanager", "--confirm",
                              "--prom-url", "http://prometheus:9090", up=True)
        self.assertEqual(code, self.restore.REFUSED)
        self.assertIn("still answers", out)
        self.assertEqual(self.asked.call_args.args[0], "http://prometheus:9090/-/healthy")
        self.assertTrue((self.live_prom / "wal").is_dir(), "nothing moved")

    def test_it_puts_both_back_and_keeps_what_was_there(self):
        code, out = self.main("--prometheus", "--alertmanager", "--confirm")
        self.assertEqual(code, 0, out)
        for ulid in ULIDS:
            meta = json.loads((self.live_prom / ulid / "meta.json").read_text(encoding="utf-8"))
            self.assertEqual(meta["ulid"], ulid)
        (aside,) = [p for p in self.live_prom.iterdir() if p.name.startswith("pre-restore-")]
        self.assertTrue((aside / "wal").is_dir(), "the old TSDB is kept to undo the restore")
        self.assertFalse((self.live_prom / "wal").exists(), "a restored TSDB starts without a WAL")
        self.assertEqual((self.live_am / "silences").read_bytes(), b"silence-protobuf")
        self.assertEqual((self.live_am / "nflog").read_bytes(), b"nflog-protobuf")
        (am_aside,) = [p for p in self.live_am.iterdir() if p.name.startswith("pre-restore-")]
        self.assertEqual((am_aside / "silences").read_bytes(), b"today's silences")

    def test_a_run_without_the_part_or_with_it_pruned_is_refused(self):
        manifest = self.manifest(self.run)
        manifest["prometheus"] = {"ok": False, "file": None, "error": "did not answer"}
        self.backup.write_manifest(self.run, manifest)
        code, _ = self.main("--prometheus", "--confirm")
        self.assertEqual(code, self.restore.REFUSED)

        manifest["prometheus"] = {"ok": True, "file": "prometheus.tar.gz", "pruned": "2026-09-26T00:00:00+00:00"}
        self.backup.write_manifest(self.run, manifest)
        code, _ = self.main("--prometheus", "--confirm")
        self.assertEqual(code, self.restore.REFUSED)

        manifest["alertmanager"] = None
        self.backup.write_manifest(self.run, manifest)
        code, _ = self.main("--alertmanager", "--confirm")
        self.assertEqual(code, self.restore.REFUSED)

    def test_a_damaged_archive_is_refused_before_anything_moves(self):
        archive = self.run / "prometheus.tar.gz"
        archive.write_bytes(archive.read_bytes()[:100])
        code, _ = self.main("--prometheus", "--confirm")
        self.assertEqual(code, self.restore.REFUSED)
        self.assertTrue((self.live_prom / "wal").is_dir())

    def test_the_history_is_restored_alone(self):
        with mock.patch.object(sys, "argv", ["restore.py", "--latest", "--prometheus", "--database-only"]), \
             mock.patch("sys.stderr"):
            with self.assertRaises(SystemExit):
                self.restore.main()

    @unittest.skipUnless(hasattr(os, "fork"), "flock across processes is a POSIX matter")
    def test_a_held_tsdb_lock_means_prometheus_still_runs(self):
        import fcntl

        self.assertFalse(self.restore.tsdb_locked(self.live_prom))
        with (self.live_prom / "lock").open("rb") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            pid = os.fork()
            if pid == 0:  # another process, as Prometheus is
                os._exit(0 if self.restore.tsdb_locked(self.live_prom) else 1)
            _, status = os.waitpid(pid, 0)
        self.assertEqual(os.waitstatus_to_exitcode(status), 0)


if __name__ == "__main__":
    unittest.main()
