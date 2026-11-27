"""Agent versions, self-update and the outside watcher (app/agent.py, "Self-update").

The API reads the agent versions on offer from the signed manifest its image carries,
records the version and the watcher role each announcement reports, answers an
agent an admin asked to update with the version on offer, serves the manifest
and the installers it lists, and publishes when each outside watcher was last heard.
"""

from __future__ import annotations


import hashlib
import tempfile
import unittest

from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from fastapi import HTTPException

from tests import _env
from tests._helpers import fresh_store, make_request, fresh_agent_keys

from app import agent, auth, redact
from app import observability as obs
from app.api import servers as servers_api
from app.models import Announcement, OSKind, Server, ServerCreate, ServerUpdate
from app.store import WATCHER_REFRESH

REPO = Path(__file__).resolve().parents[2]
WEEK = timedelta(days=7)


def ann(**kw) -> Announcement:
    base = {"serial": "SN-1", "hostname": "box", "os": "linux", "addresses": ["10.0.0.1"]}
    return Announcement(**{**base, **kw})


def shipped(root: Path, windows: str = "2026.09.26", linux: str = "2026.09.26") -> dict:
    """A stand-in agent/dist under `root`, read the way the API reads it."""
    lines = ["serial 1", "channel stable"]
    for plat, version, name in (("windows-amd64-setup", windows, f"unidash-agent-setup-{windows}-windows-amd64.exe"),
                                ("linux-amd64-deb", linux, f"unidash-agent-{linux}-linux-amd64.deb")):
        body = f"installer {name}".encode()
        folder = root / plat.split("-")[0]
        folder.mkdir(parents=True, exist_ok=True)
        (folder / name).write_bytes(body)
        lines.append(f"file unidash_agent {version} {plat} {name} {hashlib.sha256(body).hexdigest()}")
    (root / "manifest.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    (root / "manifest.txt.sig").write_bytes(b"sig")
    return agent.read_bundled(root)


class BundledAgentsTests(unittest.TestCase):
    def test_versions_come_from_the_manifest_and_the_hash_is_of_it(self):
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        found = shipped(root, linux="2026.10.01")
        self.assertEqual(found[OSKind.linux].version, "2026.10.01")
        self.assertEqual(found[OSKind.windows].version, "2026.09.26")
        self.assertEqual(found[OSKind.linux].sha256, hashlib.sha256((root / "manifest.txt").read_bytes()).hexdigest())

    def test_no_build_or_nothing_usable_offers_nothing(self):
        root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.assertEqual(agent.read_bundled(root), {})
        (root / "manifest.txt").write_text("serial 1\nfile unidash_agent bad! linux-amd64-deb x " + "0" * 64 + "\n")
        self.assertEqual(agent.read_bundled(root), {}, "a version an announcement could not carry")


class AnnouncedAgentTests(unittest.TestCase):
    """What the store keeps from an announcement's agent_version and watcher."""

    def setUp(self):
        self.st = fresh_store()

    def record(self, a, current="2026.09.26"):
        return self.st.record_announcement(a, list(a.addresses), [], auto_approve=True, prune_after=WEEK,
                                           agent_current=current)

    def test_the_version_and_when_it_was_seen_are_kept(self):
        row = self.record(ann(agent_version="2026.08.01")).server
        self.assertEqual(row.agent_version, "2026.08.01")
        self.assertIsNotNone(row.agent_seen)
        self.assertEqual(self.st.get(row.id).agent_version, "2026.08.01")
        row = self.record(ann(agent_version="2026.09.26")).server
        self.assertEqual(self.st.get(row.id).agent_version, "2026.09.26", "a changed version is written at once")

    def test_an_agent_that_reports_no_version_leaves_the_row_alone(self):
        row = self.record(ann(agent_version="2026.08.01")).server
        self.record(ann())
        self.assertEqual(self.st.get(row.id).agent_version, "2026.08.01")

    def test_the_watcher_is_stamped_and_forgotten_when_switched_off(self):
        row = self.record(ann(watcher=True)).server
        seen = self.st.get(row.id).watcher_seen
        self.assertIsNotNone(seen)
        self.record(ann())  # an older agent says nothing about it
        self.assertEqual(self.st.get(row.id).watcher_seen, seen)
        self.record(ann(watcher=False))
        self.assertIsNone(self.st.get(row.id).watcher_seen)

    def test_the_watcher_stamp_is_refreshed_every_minute_not_every_ten(self):
        row = self.record(ann(watcher=True)).server
        old = datetime.now(timezone.utc) - WATCHER_REFRESH - timedelta(seconds=5)
        self.st.replace(Server(**{**self.st.get(row.id).model_dump(exclude={"address", "expires_at", "dormant_addresses"}),
                                  "watcher_seen": old}))
        self.record(ann(watcher=True))
        self.assertGreater(self.st.get(row.id).watcher_seen, old)

    def test_reporting_the_shipped_version_settles_an_update_request(self):
        row = self.record(ann(agent_version="2026.08.01")).server
        self.st.update(row.id, lambda s: s.model_copy(update={"agent_update_requested": True}))
        self.record(ann(agent_version="2026.08.01"))
        self.assertTrue(self.st.get(row.id).agent_update_requested, "still on the old version")
        self.record(ann(agent_version="2026.09.26"))
        self.assertFalse(self.st.get(row.id).agent_update_requested)

    def test_the_spread_grows_with_how_many_machines_were_asked(self):
        def rows(n):
            return [Server(name=f"m{i}", addresses=[f"10.9.0.{i + 1}"], os=OSKind.linux,
                           agent_update_requested=True) for i in range(n)]

        self.assertEqual(agent.update_spread(rows(1)), 30)
        self.assertEqual(agent.update_spread(rows(6)), 90)
        self.assertEqual(agent.update_spread(rows(100)), 600)
        self.assertEqual(agent.update_spread([]), 30)

    def test_settling_the_request_forgets_the_offer(self):
        row = self.record(ann(agent_version="2026.08.01")).server
        stamp = datetime.now(timezone.utc)
        self.st.update(row.id, lambda s: s.model_copy(update={"agent_update_requested": True,
                                                              "agent_update_offered": stamp}))
        self.record(ann(agent_version="2026.09.26"))
        self.assertIsNone(self.st.get(row.id).agent_update_offered)

    def test_the_seen_time_is_exact_while_an_update_is_pending(self):
        row = self.record(ann(agent_version="2026.08.01")).server
        stale = datetime.now(timezone.utc) - timedelta(minutes=3)
        self.st.replace(Server(**{**self.st.get(row.id).model_dump(exclude={"address", "expires_at", "dormant_addresses"}),
                                  "agent_seen": stale}))
        self.record(ann(agent_version="2026.08.01"))
        self.assertEqual(self.st.get(row.id).agent_seen, stale, "nothing pending: the ten-minute granularity")
        self.st.update(row.id, lambda s: s.model_copy(update={"agent_update_requested": True}))
        self.record(ann(agent_version="2026.08.01"))
        self.assertGreater(self.st.get(row.id).agent_seen, stale, "an update asked for: every announcement")

    def test_the_agent_s_word_on_its_update_is_kept_on_the_row(self):
        row = self.record(ann(agent_version="2026.08.01")).server
        self.assertIsNone(self.st.get(row.id).agent_update)
        self.record(ann(agent_version="2026.08.01", update={"version": "2026.09.26", "status": "installing"}))
        kept = self.st.get(row.id).agent_update
        self.assertEqual((kept.version, kept.status, kept.detail), ("2026.09.26", "installing", None))
        self.assertIsNotNone(kept.at, "stamped on arrival when the agent gave no time")
        self.record(ann(agent_version="2026.08.01",
                        update={"version": "2026.09.26", "status": "failed", "detail": "did not stay up"}))
        self.assertEqual(self.st.get(row.id).agent_update.detail, "did not stay up")
        self.record(ann(agent_version="2026.08.01"))  # an older agent says nothing: the last word stands
        self.assertEqual(self.st.get(row.id).agent_update.status, "failed")
        with self.assertRaises(ValueError):
            ann(update={"version": "2026.09.26", "status": "exploded"})

    def test_the_new_fields_are_the_stores_and_the_agents_not_the_browsers(self):
        for field in ("agent_version", "agent_seen", "agent_update_requested", "agent_update",
                      "agent_update_offered", "watcher_seen"):
            self.assertIn(field, servers_api.SERVER_MANAGED)
        payload = ServerCreate(name="x", addresses=["10.0.0.9"], os=OSKind.linux, agent_version="9.9",
                               agent_update_requested=True)
        row = payload.model_dump(exclude=servers_api.SERVER_MANAGED)
        self.assertNotIn("agent_version", row)
        self.assertNotIn("agent_update_requested", row)

    def test_a_malformed_version_is_refused_at_the_edge(self):
        for bad in ("", "2026 09 26", 'v"1', "x" * 40, "été"):
            with self.assertRaises(ValueError):
                ann(agent_version=bad)


class UpdateDecisionTests(unittest.TestCase):
    """The announce reply's `update`: set only when asked AND not current."""

    def setUp(self):
        auth._failures.clear()
        self.st = fresh_store()
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.bundle = shipped(self.root)
        for target, value in (
            ("bundled_agents", mock.patch.object(agent, "bundled_agents", return_value=self.bundle)),
            ("agent_keys", mock.patch.object(agent, "agent_keys", return_value=fresh_agent_keys())),
            ("probe", mock.patch.object(agent, "check_reachability", side_effect=lambda a, p: (list(a), []))),
            ("audit", mock.patch.object(agent.db, "audit")),
        ):
            setattr(self, target, value.start())
            self.addCleanup(value.stop)

    def announce(self, a):
        return agent.announce(a, make_request(client="10.9.9.9"), f"Bearer {_env.ENROLL_TOKEN}", self.st)

    def ask(self, row_id):
        self.st.update(row_id, lambda s: s.model_copy(update={"agent_update_requested": True}))

    def test_nothing_is_offered_unless_an_admin_asked(self):
        result = self.announce(ann(agent_version="2026.08.01"))
        self.assertIsNone(result.update)

    def test_an_asked_for_machine_on_another_version_is_offered_the_shipped_one(self):
        row = self.announce(ann(agent_version="2026.08.01")).server
        self.ask(row.id)
        result = self.announce(ann(agent_version="2026.08.01"))
        self.assertEqual(result.update.version, "2026.09.26")
        self.assertEqual(result.update.sha256, self.bundle[OSKind.linux].sha256)

    def test_the_windows_agent_is_offered_the_windows_script(self):
        a = ann(os="windows", agent_version="2026.08.01", serial="W1", addresses=["10.0.0.7"])
        row = self.announce(a).server
        self.ask(row.id)
        self.assertEqual(self.announce(a).update.sha256, self.bundle[OSKind.windows].sha256)

    def test_the_updated_agent_is_offered_nothing_and_the_request_is_settled(self):
        row = self.announce(ann(agent_version="2026.08.01")).server
        self.ask(row.id)
        result = self.announce(ann(agent_version="2026.09.26"))
        self.assertIsNone(result.update)
        self.assertFalse(self.st.get(row.id).agent_update_requested)
        # And the change of version is on the record.
        actions = [c.args[0] for c in self.audit.call_args_list]
        self.assertIn("agent.version_changed", actions)

    def test_an_agent_without_a_version_cannot_be_offered_an_update(self):
        row = self.announce(ann()).server
        self.ask(row.id)
        self.assertIsNone(self.announce(ann()).update)

    def test_no_shipped_script_no_update(self):
        row = self.announce(ann(agent_version="2026.08.01")).server
        self.ask(row.id)
        self.bundled_agents.return_value = {}
        self.assertIsNone(self.announce(ann(agent_version="2026.08.01")).update)


class UpdateFileRouteTests(unittest.TestCase):
    """GET /api/agent/updates/...: the manifest, its signature and what it lists."""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.bundle = shipped(self.root)
        for patcher in (mock.patch.object(agent, "AGENT_UPDATES_DIR", self.root),
                        mock.patch.object(agent, "bundled_agents", return_value=self.bundle)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_the_manifest_signature_and_listed_installers_are_served(self):
        self.assertEqual(Path(agent.agent_update_manifest("manifest.txt").path), self.root / "manifest.txt")
        self.assertEqual(Path(agent.agent_update_manifest("manifest.txt.sig").path), self.root / "manifest.txt.sig")
        name = "unidash-agent-2026.09.26-linux-amd64.deb"
        self.assertEqual(Path(agent.agent_update_file(name).path), self.root / "linux" / name)

    def test_nothing_the_manifest_does_not_list_is_served(self):
        (self.root / "windows" / "stray.exe").write_bytes(b"x")
        for call, name in ((agent.agent_update_file, "stray.exe"), (agent.agent_update_file, "../manifest.txt"),
                           (agent.agent_update_manifest, "other.txt")):
            with self.assertRaises(HTTPException) as ctx:
                call(name)
            self.assertEqual(ctx.exception.status_code, 404)

    def test_the_agent_fetches_the_manifest_under_its_channel(self):
        # update.go asks <base>/stable/manifest.txt(.sig); installers stay under /files/.
        for name in ("manifest.txt", "manifest.txt.sig"):
            self.assertEqual(Path(agent.agent_update_channel_manifest("stable", name).path), self.root / name)
        for channel, name in (("beta", "manifest.txt"), ("stable", "other.txt")):
            with self.assertRaises(HTTPException) as ctx:
                agent.agent_update_channel_manifest(channel, name)
            self.assertEqual(ctx.exception.status_code, 404)
        paths = [r.path for r in agent.router.routes]
        self.assertLess(paths.index("/api/agent/updates/files/{name}"),
                        paths.index("/api/agent/updates/{channel}/{name}"))

    def test_the_dashboards_version_route_says_versions_only(self):
        versions = agent.agent_version(None)
        self.assertEqual(versions, {"windows": "2026.09.26", "linux": "2026.09.26"})


class PatchAgentUpdateTests(unittest.TestCase):
    def setUp(self):
        self.st = fresh_store()
        self.row = self.st.add(Server(name="box", addresses=["10.0.0.1"], os=OSKind.linux, agent_version="2026.08.01"))
        patcher = mock.patch.object(servers_api.db, "audit")
        self.audit = patcher.start()
        self.addCleanup(patcher.stop)

    def patch(self, **body):
        return servers_api.update_server(self.row.id, ServerUpdate(**body), self.st, None, None, None)

    def test_an_update_is_requested_and_withdrawn_and_both_are_audited(self):
        self.assertTrue(self.patch(agent_update_requested=True).agent_update_requested)
        self.assertTrue(self.st.get(self.row.id).agent_update_requested)
        self.patch(agent_update_requested=False)
        self.assertFalse(self.st.get(self.row.id).agent_update_requested)
        actions = [c.args[0] for c in self.audit.call_args_list]
        self.assertIn("agent.update_requested", actions)
        self.assertIn("agent.update_withdrawn", actions)

    def test_null_is_no_change_not_a_500(self):
        self.patch(agent_update_requested=True)
        self.patch(agent_update_requested=None)
        self.assertTrue(self.st.get(self.row.id).agent_update_requested)

    def test_the_version_itself_cannot_be_set_from_the_dashboard(self):
        self.assertNotIn("agent_version", ServerUpdate.model_fields)


class RedactionTests(unittest.TestCase):
    def test_a_signed_out_caller_still_sees_the_agent_version(self):
        row = Server(name="box", addresses=["10.0.0.1"], os=OSKind.linux, agent_version="2026.09.26",
                     watcher_seen=datetime.now(timezone.utc))
        blanked = redact.blank_server(row, exclude={"serial"})
        self.assertEqual(blanked["agent_version"], "2026.09.26")
        self.assertIsNotNone(blanked["watcher_seen"])
        self.assertEqual(blanked["addresses"], [])


class WatcherGaugeTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(setattr, obs.WATCHERS, "source", obs.WATCHERS.source)

    def test_every_watcher_is_published_with_its_name_and_nobody_else(self):
        seen = datetime(2026, 9, 26, 10, 0, tzinfo=timezone.utc)
        rows = [
            Server(id="w1", name="wlap", addresses=["10.0.0.1"], os=OSKind.windows, watcher_seen=seen),
            Server(id="n1", name="quiet", addresses=["10.0.0.2"], os=OSKind.linux),
        ]
        obs.WATCHERS.source = lambda: rows
        text = obs.render_metrics()[0].decode()
        series = [line for line in text.splitlines()
                  if line.startswith("unidash_outside_watcher_seen_timestamp_seconds{")]
        self.assertEqual(len(series), 1, series)
        labels, value = series[0].rsplit(" ", 1)
        self.assertEqual(labels, 'unidash_outside_watcher_seen_timestamp_seconds{server_id="w1",server_name="wlap"}')
        self.assertEqual(float(value), seen.timestamp())

    def test_an_unreadable_inventory_costs_the_family_not_the_scrape(self):
        def broken():
            raise ValueError("corrupt")
        obs.WATCHERS.source = broken
        text = obs.render_metrics()[0].decode()
        self.assertIn("# TYPE unidash_outside_watcher_seen_timestamp_seconds gauge", text)
        self.assertIn("unidash_database_configured", text)


if __name__ == "__main__":
    unittest.main()
