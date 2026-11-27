"""main.py routes callable without a client: health, version, session, announce."""

from __future__ import annotations

import unittest
from unittest import mock

from fastapi import HTTPException, Response

from tests import _env
from tests._helpers import fresh_store, make_request

from app import agent, auth, main, notify
from app.api import session as session_api
from app.api import system
from app.models import Announcement, OSKind, Server


class HealthTests(unittest.TestCase):
    def test_ok_when_targets_writable(self):
        response = Response()
        with mock.patch.object(system, "_targets_writable", return_value=True), \
             mock.patch.object(main.prom, "ready", return_value=True):
            body = system.health(response)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(body["status"], "ok")
        self.assertTrue(body["targets_writable"])
        self.assertEqual(body["prometheus"], "ready")
        self.assertIsInstance(body["servers"], int)

    def test_503_when_targets_dir_unwritable(self):
        response = Response()
        with mock.patch.object(system, "_targets_writable", return_value=False), \
             mock.patch.object(main.prom, "ready", return_value=False):
            body = system.health(response)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(body["status"], "degraded")
        self.assertEqual(body["prometheus"], "unreachable")

    def test_prometheus_down_is_reported_not_fatal(self):
        response = Response()
        with mock.patch.object(system, "_targets_writable", return_value=True):
            body = system.health(response)  # PROM_URL points at a closed port
        self.assertEqual(response.status_code, 200)
        self.assertEqual(body["prometheus"], "unreachable")

    def test_version(self):
        self.assertEqual(system.version(), {"version": main.app.version})
        self.assertTrue(main.app.version)


class SessionTests(unittest.TestCase):
    def test_session_shape(self):
        body = session_api.session("alice")
        self.assertEqual(body["user"], "alice")
        self.assertTrue(body["authenticated"])
        self.assertTrue(body["auth_required"])
        self.assertFalse(body["writes_open"])
        self.assertEqual(body["idle_timeout"], 600)

    def test_login_sets_cookie(self):
        auth._failures.clear()
        response = Response()
        body = session_api.login(auth.Credentials(username="alice", password="wonderland"), make_request(), response)
        self.assertEqual(body, {"authenticated": True, "user": "alice"})
        self.assertIn("unidash_session=", response.headers["set-cookie"])

    def test_login_failure_counts_and_is_401(self):
        auth._failures.clear()
        with self.assertRaises(HTTPException) as ctx:
            session_api.login(auth.Credentials(username="alice", password="nope"), make_request(client="192.0.2.50"), Response())
        self.assertEqual(ctx.exception.status_code, 401)
        self.assertEqual(len(auth._failures["192.0.2.50"]), 1)
        self.assertEqual(len(auth._failures["user:alice"]), 1)
        auth._failures.clear()

    def test_login_is_throttled_per_account(self):
        """The route passes the username: an account that hit its limit from
        one address is refused from every other, even with the right password."""
        auth._failures.clear()
        for _ in range(auth.MAX_FAILURES):
            with self.assertRaises(HTTPException):
                session_api.login(auth.Credentials(username="alice", password="nope"),
                                  make_request(client="192.0.2.60"), Response())
        with self.assertRaises(HTTPException) as ctx:
            session_api.login(auth.Credentials(username="alice", password="wonderland"),
                              make_request(client="192.0.2.61"), Response())
        self.assertEqual(ctx.exception.status_code, 429)
        auth._failures.clear()


class AnnounceRouteTests(unittest.TestCase):
    """The route resolves the row first, then probes on that row's port."""

    def setUp(self):
        auth._failures.clear()
        self.st = fresh_store()

    def _announce(self, ann, token=_env.ENROLL_TOKEN, client="10.9.9.9"):
        header = f"Bearer {token}" if token is not None else None
        return agent.announce(ann, make_request(client=client), header, self.st)

    def test_probe_uses_existing_rows_port(self):
        self.st.add(Server(name="custom", addresses=["10.0.0.1"], os=OSKind.linux, port=9200, serial="SN-1"))
        ann = Announcement(serial="SN-1", hostname="custom", os=OSKind.linux, addresses=["10.0.0.1", "10.0.0.2"], port=9100)
        with mock.patch.object(agent, "check_reachability", return_value=(["10.0.0.2"], [])) as probe:
            result = self._announce(ann)
        probe.assert_called_once_with(["10.0.0.2"], 9200)  # 10.0.0.1 is on the row already
        self.assertEqual(result.server.port, 9200)
        self.assertEqual(result.added, ["10.0.0.2"])

    def test_probe_uses_announced_or_default_port_for_new_machine(self):
        ann = Announcement(serial="NEW", hostname="n", os=OSKind.windows, addresses=["10.0.0.7"])
        with mock.patch.object(agent, "check_reachability", return_value=(["10.0.0.7"], [])) as probe:
            result = self._announce(ann)
        probe.assert_called_once_with(["10.0.0.7"], 9182)
        self.assertTrue(result.created)
        ann2 = Announcement(serial="NEW2", hostname="n2", os=OSKind.linux, addresses=["10.0.0.8"], port=9999)
        with mock.patch.object(agent, "check_reachability", return_value=([], ["10.0.0.8"])) as probe:
            result = self._announce(ann2)
        probe.assert_called_once_with(["10.0.0.8"], 9999)
        self.assertEqual(result.server.addresses, ["10.0.0.8"], "unreachable primary still recorded")

    def test_a_network_device_is_not_judged_by_a_tcp_connect(self):
        """SNMP is UDP: a TCP connect to 161 fails on every device that answers
        SNMP, and would have kept each of its addresses off the row."""
        self.st.add(Server(name="core-sw1", addresses=["10.0.0.20"], os=OSKind.network, serial="SW-1"))
        ann = Announcement(serial="SW-1", hostname="core-sw1", os=OSKind.network, addresses=["10.0.0.20", "10.0.0.21"])
        with mock.patch.object(agent, "check_reachability") as probe:
            result = self._announce(ann)
        probe.assert_not_called()
        self.assertEqual(result.server.port, 161)
        self.assertEqual(result.added, ["10.0.0.21"])
        self.assertEqual(result.unreachable, 0)

    def test_all_addresses_taken_is_409(self):
        self.st.add(Server(name="taken", addresses=["10.0.0.1"], os=OSKind.linux, serial="OTHER"))
        ann = Announcement(serial="CLONE", hostname="c", os=OSKind.linux, addresses=["10.0.0.1"])
        with mock.patch.object(agent, "check_reachability", return_value=(["10.0.0.1"], [])):
            with self.assertRaises(HTTPException) as ctx:
                self._announce(ann)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(len(self.st.list()), 1)

    def test_bad_token_is_401_and_throttled(self):
        ann = Announcement(serial="X", hostname="x", os=OSKind.linux, addresses=["10.0.0.1"])
        with mock.patch.object(agent, "check_reachability") as probe:
            for _ in range(auth.MAX_FAILURES):
                with self.assertRaises(HTTPException) as ctx:
                    self._announce(ann, token="wrong", client="10.8.8.8")
                self.assertEqual(ctx.exception.status_code, 401)
            with self.assertRaises(HTTPException) as ctx:
                self._announce(ann, client="10.8.8.8")
            self.assertEqual(ctx.exception.status_code, 429)
        probe.assert_not_called()
        self.assertEqual(self.st.list(), [])


class NotifyTokenTests(unittest.TestCase):
    def test_webhook_token_failures_are_counted(self):
        auth._failures.clear()
        with self.assertRaises(HTTPException) as ctx:
            notify._require_token(make_request(client="10.7.7.7"), "Bearer nope")
        self.assertEqual(ctx.exception.status_code, 401)
        # Counted on the webhook's own counter - see auth._bearer_key.
        self.assertEqual(len(auth._failures["bearer:webhook|10.7.7.7"]), 1)
        notify._require_token(make_request(client="10.7.7.7"), f"Bearer {_env.WEBHOOK_TOKEN}")
        auth._failures.clear()


class StartupCheckTests(unittest.TestCase):
    """The checks read the ENVIRONMENT, not each module's parsed copy.

    That is the point of app/settings.py: it reports what the deployment was
    told, which is the thing an operator can act on. These used to patch
    `agent.ENROLL_TOKEN` - the value after parsing - and so could not have
    caught a variable that was set in the wrong file or misspelled.
    """

    def test_short_tokens_and_missing_secret_warn(self):
        with mock.patch.dict(
            "os.environ",
            {"UNIDASH_SECRET_KEY": "", "UNIDASH_ENROLL_TOKEN": "short"},
        ), self.assertLogs("unidash", level="WARNING") as logs:
            main._startup_checks()
        text = "\n".join(logs.output)
        self.assertIn("UNIDASH_ENROLL_TOKEN", text)
        self.assertIn("only 5 characters", text)
        self.assertIn("UNIDASH_SECRET_KEY", text)

    def test_cookie_secure_unset_is_mentioned(self):
        env = dict(__import__("os").environ)
        env.pop("UNIDASH_COOKIE_SECURE", None)
        with mock.patch.dict("os.environ", env, clear=True), self.assertLogs("unidash", level="WARNING") as logs:
            main._startup_checks()
        self.assertTrue(any("X-Forwarded-Proto" in line for line in logs.output))

    def test_a_misspelled_variable_is_caught(self):
        """The failure the registry exists for: a setting nobody reads."""
        with mock.patch.dict("os.environ", {"UNIDASH_SECRET_KY": "oops"}):
            with self.assertLogs("unidash", level="WARNING") as logs:
                main._startup_checks()
        self.assertTrue(any("UNIDASH_SECRET_KY" in line for line in logs.output))


if __name__ == "__main__":
    unittest.main()
