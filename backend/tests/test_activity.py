"""Server activity (app/activity.py, app/api/activity.py): the agent's write, the admin's read, the archive.

These pin what the feature promises: only the row's own agent key writes, a
resent batch is not stored twice, nobody but the super admin reads a command
line, and a row past retention leaves the table only once it is on disk in an
archive that cannot be downloaded from outside its folder.
"""

from __future__ import annotations

import gzip
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from tests import _env
from tests._helpers import fresh_agent_keys
from tests.test_account_sides import SideFleet, client

from app import activity, agent
from app.db import db


def ev(at, kind="login", **kw) -> dict:
    return {"at": at, "kind": kind, **kw}


class TableTests(unittest.TestCase):
    def setUp(self):
        db.execute("TRUNCATE activity_events RESTART IDENTITY")
        self.now = datetime.now(timezone.utc)

    def test_a_resent_batch_is_not_stored_twice(self):
        batch = [ev(self.now, key="k1", user="root"), ev(self.now, "command", key="k2", detail="ls\x00 -la")]
        self.assertEqual(activity.insert("s1", batch), 2)
        self.assertEqual(activity.insert("s1", batch), 0, "the agent resent after a timeout")
        self.assertEqual(activity.insert("s2", batch), 2, "the key is per server")
        rows = activity.recent("s1")
        self.assertEqual(rows[0]["detail"] if rows[0]["kind"] == "command" else rows[1]["detail"], "ls  -la",
                         "a NUL is cleaned like a device's text")

    def test_filters_paging_and_newest_first(self):
        activity.insert("s1", [
            ev(self.now - timedelta(minutes=3), user="ann"),
            ev(self.now - timedelta(minutes=2), "failed_login", user="bob"),
            ev(self.now - timedelta(minutes=1), "command", user="ann", detail="id"),
        ])
        self.assertEqual([r["kind"] for r in activity.recent("s1")], ["command", "failed_login", "login"])
        self.assertEqual([r["kind"] for r in activity.recent("s1", kinds=["login", "command"])], ["command", "login"])
        self.assertEqual([r["user"] for r in activity.recent("s1", user="bob")], ["bob"])
        older = activity.recent("s1", before=self.now - timedelta(minutes=2))
        self.assertEqual([r["kind"] for r in older], ["login"])

    def test_the_summary_counts_a_day_and_knows_who_is_still_signed_in(self):
        activity.insert("s1", [
            ev(self.now - timedelta(hours=30), "failed_login"),
            ev(self.now - timedelta(hours=2), session="a", user="ann", source="10.0.0.9", method="ssh"),
            ev(self.now - timedelta(hours=1), session="b", user="bob"),
            ev(self.now - timedelta(minutes=5), "logout", session="b", user="bob"),
            ev(self.now - timedelta(minutes=4), "failed_login"),
        ])
        head = activity.summary("s1")
        self.assertEqual(head["counts_24h"]["failed_login"], 1, "the one from 30 hours ago is not counted")
        self.assertEqual(head["counts_24h"]["login"], 2)
        self.assertEqual([(s["user"], s["source"]) for s in head["open_sessions"]], [("ann", "10.0.0.9")])

    def test_old_rows_move_to_an_archive_and_only_then_leave_the_table(self):
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        old = datetime(2020, 1, 2, 23, 30, tzinfo=timezone.utc)
        activity.insert("s1", [ev(old, user="ann", key="x"), ev(old + timedelta(hours=1), "command", detail="ls"),
                               ev(self.now)])
        self.assertEqual(activity.archive_once(30, root), 2)
        self.assertEqual(len(activity.recent("s1")), 1, "the recent row stays")
        files = sorted(p.name for p in (root / "s1").iterdir())
        self.assertEqual(files, ["2020-01-02.jsonl.gz", "2020-01-03.jsonl.gz"], "one file per UTC day")
        line = json.loads(gzip.open(root / "s1" / "2020-01-02.jsonl.gz").read())
        self.assertEqual((line["user"], line["key"]), ("ann", "x"))
        # A late row for a day already archived goes into a new part.
        activity.insert("s1", [ev(old, user="late")])
        self.assertEqual(activity.archive_once(30, root), 1)
        self.assertTrue((root / "s1" / "2020-01-02.1.jsonl.gz").is_file())

    def test_a_failed_write_deletes_nothing(self):
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        activity.insert("s1", [ev(datetime(2020, 1, 2, tzinfo=timezone.utc))])
        with mock.patch.object(activity, "write_archive", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                activity.archive_once(30, root)
        self.assertEqual(db.query("SELECT count(*) FROM activity_events")[0][0], 1)

    def test_a_server_id_no_file_can_have_does_not_stall_the_rest(self):
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        old = datetime(2020, 1, 2, tzinfo=timezone.utc)
        activity.insert("../bad", [ev(old)])
        activity.insert("s1", [ev(old)])
        with mock.patch.object(activity, "ARCHIVE_BATCH", 1):
            self.assertEqual(activity.archive_once(30, root), 1)
        self.assertTrue((root / "s1" / "2020-01-02.jsonl.gz").is_file())
        self.assertEqual(db.query("SELECT server_id FROM activity_events"), [("../bad",)])

    def test_a_download_temp_file_beside_the_archive_is_not_listed(self):
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        activity.write_archive(root, "s1", "2020-01-02", [{"a": 1}])
        (root / ".download-x.tar").write_bytes(b"x")
        self.assertEqual([a["file"] for a in activity.archives(root)], ["2020-01-02.jsonl.gz"])

    def test_months_group_the_daily_files_and_take_only_a_month(self):
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        activity.write_archive(root, "s1", "2020-01-02", [{"a": 1}])
        activity.write_archive(root, "s2", "2020-01-30", [{"a": 1}])
        activity.write_archive(root, "s1", "2020-02-01", [{"a": 1}])
        self.assertEqual([(m["month"], m["servers"], m["files"]) for m in activity.months(root)],
                         [("2020-02", 1, 1), ("2020-01", 2, 2)])
        self.assertEqual(len(activity.month_files("2020-01", root)), 2)
        for month in ("2020-1", "2020-13", "../2020-01", "2020-01-02", ""):
            with self.subTest(month=month):
                self.assertEqual(activity.month_files(month, root), [])


class RouteTests(SideFleet):
    def setUp(self):
        super().setUp()
        db.execute("TRUNCATE activity_events RESTART IDENTITY")
        self.keys = fresh_agent_keys()
        patcher = mock.patch.object(agent, "agent_keys", return_value=self.keys)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.now = datetime.now(timezone.utc)

    def post(self, server_id, events, key=None):
        key = self.keys.key_for(server_id) if key is None else key
        return client().post(f"/api/agent/servers/{server_id}/activity", json={"events": events},
                             headers={"X-UniDash-Agent-Key": key})

    def test_only_the_row_s_own_key_writes(self):
        batch = [{"at": self.now.isoformat(), "kind": "login", "user": "ann", "key": "e1"}]
        self.assertEqual(self.post(self.linux_one, batch, key="wrong").status_code, 401)
        self.assertEqual(self.post(self.linux_one, batch, key=self.keys.key_for(self.linux_two)).status_code, 401)
        self.assertEqual(self.post(self.linux_one, batch).json(), {"stored": 1})
        self.assertEqual(self.post(self.linux_one, batch).json(), {"stored": 0}, "resent: not stored twice")

    def test_stale_future_and_oversized_events(self):
        batch = [{"at": (self.now - timedelta(days=40)).isoformat(), "kind": "login"},
                 {"at": (self.now + timedelta(days=2)).isoformat(), "kind": "login"}]
        self.assertEqual(self.post(self.linux_one, batch).json(), {"stored": 0})
        self.assertEqual(self.post(self.linux_one, [{"at": self.now.isoformat(), "kind": "reboot"}]).status_code, 422)
        self.assertEqual(self.post(self.linux_one, [{"at": self.now.isoformat(), "kind": "command",
                                                     "detail": "x" * 4001}]).status_code, 422)

    def test_a_deleted_row_is_404(self):
        self.assertEqual(self.post("no-such-server", []).status_code, 404)

    def test_whoever_may_change_the_server_reads_it_and_nobody_else(self):
        self.post(self.linux_one, [{"at": self.now.isoformat(), "kind": "command", "detail": "mysql -psecret"}])
        url = f"/api/servers/{self.linux_one}/activity"
        body = self.admin.get(url).json()
        self.assertEqual(body["events"][0]["detail"], "mysql -psecret")
        self.assertEqual(body["counts_24h"]["command"], 1)
        # A server admin may change the row, so may read what was run on it.
        self.assertEqual(self.account("srv-admin-all").get(url).status_code, 200)
        answer = self.account("srv-viewer").get(url)
        self.assertEqual(answer.status_code, 403)
        self.assertNotIn("secret", answer.text)
        self.assertEqual(client().get(url).status_code, 401)
        self.assertEqual(self.admin.get(url, params={"kind": "reboot"}).status_code, 422)
        self.assertEqual(self.admin.get("/api/servers/no-such-server/activity").status_code, 404)

    def test_signed_in_now_lists_the_open_sessions_of_the_servers_one_may_change(self):
        at = self.now.isoformat()
        self.post(self.linux_one, [{"at": at, "kind": "login", "user": "ann", "session": "1", "source": "10.0.0.9", "method": "ssh"},
                                   {"at": at, "kind": "login", "user": "bob", "session": "2"},
                                   {"at": at, "kind": "logout", "user": "bob", "session": "2"}])
        self.post(self.linux_two, [{"at": at, "kind": "login", "user": "cy", "session": "3"}])
        url = "/api/activity/signed-in"
        body = self.admin.get(url).json()
        self.assertEqual([(s["server_id"], s["user"]) for s in body["sessions"]],
                         sorted([(self.linux_one, "ann"), (self.linux_two, "cy")]))
        ann = next(s for s in body["sessions"] if s["user"] == "ann")
        self.assertEqual(ann["server_name"], f"sd-l1-{self.tag}")
        self.assertEqual(ann["source"], "10.0.0.9")
        # A domain admin of domain one sees its server only; a viewer nothing.
        self.assertEqual([s["user"] for s in self.account("srv-admin").get(url).json()["sessions"]], ["ann"])
        self.assertEqual(self.account("srv-viewer").get(url).status_code, 403)
        self.assertEqual(client().get(url).status_code, 401)

    def test_archives_are_listed_and_downloaded_by_month_by_the_admin_only(self):
        import io
        import tarfile
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        activity.write_archive(root, self.linux_one, "2020-01-02", [{"user": "ann"}])
        with mock.patch.object(activity, "ARCHIVE_DIR", root):
            listed = self.admin.get("/api/admin/activity-archives/months").json()
            self.assertEqual(listed, [{"month": "2020-01", "servers": 1, "files": 1, "bytes": listed[0]["bytes"]}])
            got = self.admin.get("/api/admin/activity-archives/month/2020-01")
            self.assertEqual(got.status_code, 200)
            self.assertIn("attachment", got.headers["content-disposition"])
            with tarfile.open(fileobj=io.BytesIO(got.content)) as tar:
                self.assertTrue(tar.getnames()[0].endswith(f"{self.linux_one}/2020-01-02.jsonl.gz"))
            self.assertEqual(self.account("srv-admin-all").get("/api/admin/activity-archives/months").status_code, 403)
            self.assertEqual(self.admin.get("/api/admin/activity-archives/month/2020-02").status_code, 404)
            self.assertEqual(self.admin.get("/api/admin/activity-archives/month/2020-1").status_code, 422)


if __name__ == "__main__":
    unittest.main()
