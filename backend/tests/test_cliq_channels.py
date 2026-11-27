"""The admin panel's Cliq notifications (app/cliq_channels.py): channels and
bots, the default, and the relay posting to every one of them
(app/notify.py channel_urls, report_urls, deliver).

Cliq is never contacted: notify._post is replaced, and what the suite checks
is which URLs it was given and what happened when one of them failed.
"""

from __future__ import annotations

import unittest
import urllib.error
from unittest import mock

from fastapi.testclient import TestClient

from tests import _env

from app import auth, cliq_channels, digest, monthly, notify, ratelimit
from app.db import db
from app.main import app

HOOK_A = "https://cliq.zoho.com/company/123/api/v2/channelsbyname/ops/message?zapikey=secret-a"
HOOK_B = "https://cliq.zoho.in/company/123/api/v2/channelsbyname/noc/message?zapikey=secret-b"
BOT = "https://cliq.zoho.com/company/123/api/v2/bots/unidash/incoming?zapikey=secret-bot"
PASSWORD = "Cliq-Channel-Pass7!"


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


class CliqChannelTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        db.execute("TRUNCATE cliq_channels RESTART IDENTITY")
        # And after: a target left behind would receive every later test's
        # messages, and the digest's and the monthly report's suites count
        # on there being none.
        self.addCleanup(db.execute, "TRUNCATE cliq_channels RESTART IDENTITY")
        self.admin = self._sign_in("alice", "wonderland")

    def _sign_in(self, username, password) -> TestClient:
        c = client()
        r = c.post("/api/auth/login", json={"username": username, "password": password})
        self.assertEqual(r.status_code, 200, r.text)
        return c

    def _add(self, name, url, expect=201, kind="channel"):
        r = self.admin.post("/api/admin/cliq-channels", json={"name": name, "url": url, "kind": kind})
        self.assertEqual(r.status_code, expect, r.text)
        return r.json() if expect == 201 else r

    def _list(self):
        return self.admin.get("/api/admin/cliq-channels").json()

    def test_a_channel_is_listed_with_its_key_masked_and_audited(self):
        made = self._add("Ops", HOOK_A)
        self.assertEqual((made["name"], made["kind"], made["default"]), ("Ops", "channel", False))
        self.assertNotIn("secret-a", made["link"])
        self.assertIn("channelsbyname/ops", made["link"], "the channel's name stays readable")
        listed = self._list()
        self.assertEqual([c["id"] for c in listed["channels"]], [made["id"]])
        self.assertNotIn("secret-a", listed["channels"][0]["link"])
        self.assertEqual(listed["setting"], bool(notify.CLIQ_URL))
        rows = db.query("SELECT action, subject FROM audit_log WHERE action = 'cliq.channel_added' ORDER BY id DESC LIMIT 1")
        self.assertEqual(rows, [("cliq.channel_added", "Ops")])

    def test_a_bot_is_its_own_kind_and_the_sections_do_not_take_each_others_links(self):
        bot = self._add("Everyone", BOT, kind="bot")
        self.assertEqual(bot["kind"], "bot")
        self.assertIn("bots/unidash", bot["link"])
        self.assertNotIn("secret-bot", bot["link"])
        self._add("Wrong section", BOT, expect=422, kind="channel")
        self._add("Wrong section", HOOK_A, expect=422, kind="bot")
        r = self.admin.post("/api/admin/cliq-channels", json={"name": "x", "url": HOOK_A, "kind": "pager"})
        self.assertEqual(r.status_code, 422)

    def test_only_a_zoho_https_webhook_link_is_accepted(self):
        for bad in ("http://cliq.zoho.com/company/1/api/v2/channelsbyname/x/message",
                    "https://example.com/hook", "https://cliq.zoho.com/", "https://zoho.com.evil.net/x"):
            with self.subTest(bad=bad):
                self._add("Bad", bad, expect=422)
        self._add("", HOOK_A, expect=422)
        self._add("Twice", HOOK_A)
        self._add("Twice again", HOOK_A, expect=409)

    def test_a_side_admin_and_a_viewer_are_refused(self):
        made = self.admin.post("/api/users", json={"username": "cliq-side", "password": PASSWORD,
                                                    "role": "side_admin", "side": "network"})
        self.assertEqual(made.status_code, 201, made.text)
        self.addCleanup(self.admin.delete, "/api/users/cliq-side")
        side = self._sign_in("cliq-side", PASSWORD)
        self.assertEqual(side.get("/api/admin/cliq-channels").status_code, 403)
        self.assertEqual(side.post("/api/admin/cliq-channels", json={"name": "x", "url": HOOK_A}).status_code, 403)
        self.assertEqual(client().get("/api/admin/cliq-channels").status_code, 401)

    def test_rename_and_default_one_at_a_time(self):
        ops = self._add("Ops", HOOK_A)
        noc = self._add("NOC", HOOK_B)
        r = self.admin.patch(f"/api/admin/cliq-channels/{ops['id']}", json={"name": "Operations"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["name"], "Operations")
        self.assertEqual(self.admin.patch(f"/api/admin/cliq-channels/{ops['id']}", json={}).status_code, 422)
        self.assertEqual(self.admin.patch("/api/admin/cliq-channels/999", json={"name": "x"}).status_code, 404)

        self.assertTrue(self.admin.patch(f"/api/admin/cliq-channels/{ops['id']}", json={"default": True}).json()["default"])
        self.assertTrue(self.admin.patch(f"/api/admin/cliq-channels/{noc['id']}", json={"default": True}).json()["default"])
        by_id = {c["id"]: c for c in self._list()["channels"]}
        self.assertFalse(by_id[ops["id"]]["default"], "making NOC the default took it off Operations")
        self.assertTrue(by_id[noc["id"]]["default"])
        self.assertFalse(self.admin.patch(f"/api/admin/cliq-channels/{noc['id']}", json={"default": False}).json()["default"])
        self.assertEqual([c["default"] for c in self._list()["channels"]], [False, False])
        actions = [r[0] for r in db.query("SELECT action FROM audit_log WHERE action LIKE 'cliq.channel\_%%' ORDER BY id")]
        self.assertEqual(actions[-4:], ["cliq.channel_renamed", "cliq.channel_default", "cliq.channel_default",
                                        "cliq.channel_default_cleared"])

    def test_alerts_go_everywhere_and_reports_to_the_default_when_there_is_one(self):
        ops = self._add("Ops", HOOK_A)
        self._add("NOC", HOOK_B)
        self._add("Everyone", BOT, kind="bot")
        with mock.patch.object(notify, "CLIQ_URL", HOOK_A):
            self.assertEqual(notify.channel_urls(), [HOOK_A, HOOK_B, BOT], "the setting first, the same link once")
        with mock.patch.object(notify, "CLIQ_URL", ""):
            self.assertEqual(notify.report_urls(), [HOOK_A, HOOK_B, BOT], "no default: every target")
            self.admin.patch(f"/api/admin/cliq-channels/{ops['id']}", json={"default": True})
            self.assertEqual(notify.report_urls(), [HOOK_A], "a default: that one alone")
            self.assertEqual(notify.channel_urls(), [HOOK_A, HOOK_B, BOT], "alerts still go everywhere")
            with mock.patch.object(notify, "_post", return_value=200) as post:
                self.assertEqual(digest.post_to_cliq({"text": "card"}, "plain", "weekly digest"), {"delivered": True, "status": 200})
            self.assertEqual([c.args[0] for c in post.call_args_list], [HOOK_A])
            with mock.patch.object(notify, "_post", return_value=204) as post:
                sent = notify.deliver({"text": "card"}, "plain", "alert")
            self.assertEqual(sent, {"delivered": True, "status": 204, "channels": 3, "failed": 0})
            self.assertEqual([c.args[0] for c in post.call_args_list], [HOOK_A, HOOK_B, BOT])

    def test_one_dead_channel_does_not_stop_the_others_but_all_dead_is_a_failure(self):
        self._add("Ops", HOOK_A)
        self._add("NOC", HOOK_B)
        gone = urllib.error.URLError("no route")
        with mock.patch.object(notify, "CLIQ_URL", ""), \
             mock.patch.object(notify, "_post", side_effect=[gone, 200]) as post:
            sent = notify.deliver({"text": "card"}, "plain", "alert")
        self.assertEqual((sent["channels"], sent["failed"], post.call_count), (1, 1, 2))
        with mock.patch.object(notify, "CLIQ_URL", ""), \
             mock.patch.object(notify, "_post", side_effect=gone):
            with self.assertRaises(urllib.error.URLError):
                notify.deliver({"text": "card"}, "plain", "alert")
            with self.assertRaises(digest.DigestError):
                digest.post_to_cliq({"text": "card"}, "plain", "weekly digest")

    def test_the_alert_route_answers_502_only_when_no_channel_took_it(self):
        self._add("Ops", HOOK_A)
        group = {"status": "firing", "alerts": [{"labels": {"alertname": "HighMemory", "severity": "warning"}}]}
        headers = {"Authorization": f"Bearer {_env.WEBHOOK_TOKEN}"}
        with mock.patch.object(notify, "CLIQ_URL", ""), mock.patch.object(notify, "_post", return_value=204):
            r = client().post("/api/notify/cliq", json=group, headers=headers)
        self.assertEqual(r.status_code, 202, r.text)
        self.assertTrue(r.json()["delivered"])
        with mock.patch.object(notify, "CLIQ_URL", ""), \
             mock.patch.object(notify, "_post", side_effect=urllib.error.URLError("no route")):
            r = client().post("/api/notify/cliq", json=group, headers=headers)
        self.assertEqual(r.status_code, 502, r.text)

    def test_a_target_receives_only_the_notifications_it_chose(self):
        ops = self._add("Ops", HOOK_A)
        noc = self._add("NOC", HOOK_B)
        self.assertEqual(ops["topics"], list(cliq_channels.TOPICS), "a new target takes everything")
        r = self.admin.patch(f"/api/admin/cliq-channels/{noc['id']}", json={"topics": ["resolved", "critical"]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["topics"], ["critical", "resolved"])
        self.assertEqual(self.admin.patch(f"/api/admin/cliq-channels/{noc['id']}", json={"topics": ["page"]}).status_code, 422)

        def sent_to(status, severity):
            group = {"status": status, "commonLabels": {"severity": severity},
                     "alerts": [{"labels": {"alertname": "HighMemory", "severity": severity}}]}
            with mock.patch.object(notify, "CLIQ_URL", ""), mock.patch.object(notify, "DRY_RUN", False), \
                 mock.patch.object(notify, "_post", return_value=204) as post:
                r = client().post("/api/notify/cliq", json=group, headers={"Authorization": f"Bearer {_env.WEBHOOK_TOKEN}"})
            self.assertEqual(r.status_code, 202, r.text)
            return [c.args[0] for c in post.call_args_list]

        self.assertEqual(sent_to("firing", "critical"), [HOOK_A, HOOK_B])
        self.assertEqual(sent_to("firing", "warning"), [HOOK_A])
        self.assertEqual(sent_to("resolved", "critical"), [HOOK_A, HOOK_B])
        with mock.patch.object(notify, "CLIQ_URL", ""):
            self.assertEqual(notify.channel_urls("notes"), [HOOK_A])
            self.assertEqual(notify.channel_urls("warning", "resolved"), [HOOK_A])

    def test_no_channel_anywhere_is_not_sent_rather_than_an_error(self):
        with mock.patch.object(notify, "CLIQ_URL", ""), mock.patch.object(notify, "_post") as post:
            self.assertEqual(notify.channel_urls(), [])
            self.assertEqual(notify.report_urls(), [])
            self.assertIsNone(notify.post_note("hello"))
            self.assertEqual(digest.post_to_cliq({}, "plain", "weekly digest")["reason"], "no-url")
        post.assert_not_called()

    def test_a_target_can_be_tested_sent_a_report_and_removed(self):
        made = self._add("Ops", HOOK_A)
        with mock.patch.object(notify, "DRY_RUN", False), mock.patch.object(notify, "_post", return_value=204) as post:
            r = self.admin.post(f"/api/admin/cliq-channels/{made['id']}/test")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(post.call_args.args[0], HOOK_A)
        self.assertIn("alice", post.call_args.args[1]["text"])
        with mock.patch.object(notify, "DRY_RUN", False), \
             mock.patch.object(notify, "_post", side_effect=urllib.error.HTTPError(HOOK_A, 401, "no", {}, None)):
            self.assertEqual(self.admin.post(f"/api/admin/cliq-channels/{made['id']}/test").status_code, 502)

        # The two reports, to this one target, whatever the default is - and
        # they do not count as the week's or the month's.
        self._add("NOC", HOOK_B)
        data = {"rows": {}, "names": {}}
        with mock.patch.object(notify, "DRY_RUN", False), mock.patch.object(notify, "CLIQ_URL", ""), \
             mock.patch.object(digest, "gather", return_value=data), \
             mock.patch.object(digest, "build_digest_card", return_value={"text": "week"}), \
             mock.patch.object(digest, "format_digest", return_value="week"), \
             mock.patch.object(notify, "_post", return_value=200) as post:
            r = self.admin.post(f"/api/admin/cliq-channels/{made['id']}/digest")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"delivered": True, "status": 200})
        self.assertEqual([c.args[0] for c in post.call_args_list], [HOOK_A], "that target and no other")
        with mock.patch.object(notify, "DRY_RUN", False), mock.patch.object(notify, "CLIQ_URL", ""), \
             mock.patch.object(monthly, "gather", return_value=data), \
             mock.patch.object(monthly, "build_card", return_value={"text": "month"}), \
             mock.patch.object(monthly, "format_report", return_value="month"), \
             mock.patch.object(notify, "_post", return_value=200) as post:
            r = self.admin.post(f"/api/admin/cliq-channels/{made['id']}/monthly")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([c.args[0] for c in post.call_args_list], [HOOK_A])
        with mock.patch.object(digest, "gather", side_effect=digest.DigestError("Prometheus is away")):
            self.assertEqual(self.admin.post(f"/api/admin/cliq-channels/{made['id']}/digest").status_code, 502)
        actions = [r[0] for r in db.query("SELECT action FROM audit_log WHERE action LIKE 'cliq.%%pushed' ORDER BY id")]
        self.assertEqual(actions[-2:], ["cliq.weekly_pushed", "cliq.monthly_pushed"])

        self.assertEqual(self.admin.delete(f"/api/admin/cliq-channels/{made['id']}").status_code, 204)
        self.assertEqual(self.admin.delete(f"/api/admin/cliq-channels/{made['id']}").status_code, 404)
        self.assertEqual([c["name"] for c in self._list()["channels"]], ["NOC"])
        with mock.patch.object(notify, "CLIQ_URL", ""):
            self.assertEqual(notify.channel_urls(), [HOOK_B], "removed means the next message does not go there")

    def test_the_v17_table_gains_v18s_columns(self):
        """An install on v17 has the table without kind and is_default; the
        migration adds them, existing rows read as channels, none default."""
        with db.transaction() as cur:
            cur.execute("DROP INDEX IF EXISTS cliq_channels_one_default")
            cur.execute("ALTER TABLE cliq_channels DROP COLUMN IF EXISTS kind")
            cur.execute("ALTER TABLE cliq_channels DROP COLUMN IF EXISTS is_default")
            cur.execute("INSERT INTO cliq_channels (name, url) VALUES ('old', %s)", (HOOK_A,))
            cur.execute("DELETE FROM schema_version")
            cur.execute("INSERT INTO schema_version (version) VALUES (17)")
        self.assertTrue(db.ensure_schema())
        rows = db.query("SELECT kind, is_default FROM cliq_channels")
        self.assertEqual(rows, [("channel", False)])
        self.assertEqual(cliq_channels.masked(HOOK_A),
                         "cliq.zoho.com/company/123/api/v2/channelsbyname/ops/message?zapikey=••••")


if __name__ == "__main__":
    unittest.main()
