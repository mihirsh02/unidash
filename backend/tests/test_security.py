"""The rules that stop somebody doing what they are not allowed to do.

These are written from the attacker's side: each one is an attempt, and the
assertion is that it fails. They overlap the auth and users tests on purpose -
those check that the mechanism works, these check that it cannot be walked
around - because the two fail differently. A permission check that is correct
and simply not applied to one route passes every unit test of the check.

Grouped by what is being attacked rather than by which module implements the
defence, because that is how a hole gets found.
"""

from __future__ import annotations

import base64
import unittest

from fastapi.testclient import TestClient

from tests import _env
from tests._helpers import make_request

from app import auth, ratelimit
from app.main import app
from app.users import ROLE_VIEWER


def client() -> TestClient:
    return TestClient(app, base_url="http://testserver")


def sign_in(c: TestClient, user="alice", password="wonderland"):
    return c.post("/api/auth/login", json={"username": user, "password": password})


class SessionForgeryTests(unittest.TestCase):
    """The cookie is signed, not stored. Everything rests on that signature."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()

    def test_an_unsigned_token_is_refused(self):
        c = client()
        c.cookies.set(
            "unidash_session",
            base64.urlsafe_b64encode(b"alice|99999999999|x").decode(),
        )
        self.assertIsNone(c.get("/api/auth/session").json().get("user"))

    def test_a_tampered_payload_is_refused(self):
        """Take a real session, rewrite the username, keep the signature."""
        c = client()
        sign_in(c)
        raw = c.cookies["unidash_session"]
        payload, _, signature = raw.partition(".")
        decoded = base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)).decode()
        forged_payload = decoded.replace("alice", "bobby", 1)
        forged = (
            base64.urlsafe_b64encode(forged_payload.encode()).decode().rstrip("=")
            + "."
            + signature
        )
        c.cookies.set("unidash_session", forged)
        self.assertNotEqual(c.get("/api/auth/session").json().get("user"), "bobby")

    def test_a_truncated_signature_is_refused(self):
        c = client()
        sign_in(c)
        raw = c.cookies["unidash_session"]
        c.cookies.set("unidash_session", raw[:-4])
        self.assertIsNone(c.get("/api/auth/session").json().get("user"))

    def test_garbage_is_refused_without_a_500(self):
        for value in ("", "....", "not-base64!!", "a.b", "x" * 5000):
            c = client()
            c.cookies.set("unidash_session", value)
            r = c.get("/api/auth/session")
            self.assertEqual(r.status_code, 200, value[:20])
            self.assertIsNone(r.json().get("user"), value[:20])


class PrivilegeTests(unittest.TestCase):
    """A viewer may look. That is the whole of it."""

    @classmethod
    def setUpClass(cls):
        admin = client()
        sign_in(admin)
        admin.post(
            "/api/users",
            json={
                "username": "peeper",
                "password": "Peeper-Password4!",
                "role": ROLE_VIEWER,
                # A viewer needs a grant now; every domain is the one that
                # needs no fixture. These tests are about the ROLE.
                "all_domains": True,
            },
        )

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.viewer = client()
        r = sign_in(self.viewer, "peeper", "Peeper-Password4!")
        self.assertEqual(r.status_code, 200, r.text)

    def test_a_viewer_cannot_write_the_inventory(self):
        r = self.viewer.post(
            "/api/servers",
            json={"name": "sec-viewer", "addresses": ["10.8.8.8"], "os": "linux"},
        )
        self.assertIn(r.status_code, (401, 403), r.text)

    def test_a_viewer_cannot_reach_the_admin_routes(self):
        for path in (
            "/api/users",
            "/api/performance",
            "/api/database",
            "/api/config",
            "/api/metrics",
        ):
            r = self.viewer.get(path)
            self.assertIn(r.status_code, (401, 403), f"{path} -> {r.status_code}")

    def test_a_viewer_cannot_create_a_user(self):
        r = self.viewer.post(
            "/api/users",
            json={"username": "climbing", "password": "x" * 12, "role": "admin"},
        )
        self.assertIn(r.status_code, (401, 403), r.text)

    def test_a_viewer_cannot_promote_themselves(self):
        r = self.viewer.patch("/api/users/peeper", json={"role": "admin"})
        self.assertIn(r.status_code, (401, 403), r.text)


class SqlInjectionTests(unittest.TestCase):
    """Every query is parameterised. These prove it where input reaches one."""

    PAYLOADS = (
        "x' OR '1'='1",
        "x'; DROP TABLE users; --",
        "admin'--",
        "x'; SELECT pg_sleep(5); --",
    )

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.c = client()
        sign_in(self.c)

    def test_a_login_payload_does_not_authenticate_or_break(self):
        for payload in self.PAYLOADS:
            c = client()
            auth._failures.clear()
            r = c.post("/api/auth/login", json={"username": payload, "password": payload})
            self.assertIn(r.status_code, (400, 401, 422), f"{payload} -> {r.status_code}")

    def test_the_users_table_survives(self):
        """After all of that, the accounts are still there."""
        r = self.c.get("/api/users")
        self.assertEqual(r.status_code, 200)
        self.assertGreaterEqual(len(r.json()), 1)

    def test_a_domain_name_payload_is_stored_or_refused_never_executed(self):
        for payload in self.PAYLOADS:
            r = self.c.post("/api/domains", json={"name": payload})
            self.assertIn(
                r.status_code, (200, 201, 400, 409, 422), f"{payload} -> {r.text[:90]}"
            )
            if r.status_code in (200, 201):
                self.c.delete("/api/domains/" + r.json()["id"])
        self.assertEqual(self.c.get("/api/users").status_code, 200)


class PathTraversalTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        self.c = client()
        sign_in(self.c)

    def test_an_id_cannot_walk_out_of_the_store(self):
        for bad in ("../../etc/passwd", "..%2f..%2fwindows%2fwin.ini", "....//....//x"):
            r = self.c.patch("/api/servers/" + bad, json={"name": "x"})
            self.assertIn(r.status_code, (400, 404, 422), f"{bad} -> {r.status_code}")


class SecretLeakTests(unittest.TestCase):
    """No response, and no error, may carry a credential."""

    SECRETS = (_env.SECRET_KEY, _env.ENROLL_TOKEN, _env.WEBHOOK_TOKEN, "wonderland")

    def setUp(self):
        ratelimit.reset()
        self.c = client()
        sign_in(self.c)

    def test_no_public_or_admin_route_returns_a_secret(self):
        for path in (
            "/api/health",
            "/api/version",
            "/api/config",
            "/api/database",
            "/api/performance",
            "/api/users",
            "/api/servers",
            "/api/domains",
        ):
            body = self.c.get(path).text
            for secret in self.SECRETS:
                self.assertNotIn(secret, body, secret[:8] + "... leaked from " + path)

    def test_a_validation_error_does_not_echo_a_password(self):
        r = self.c.post(
            "/api/users",
            json={"username": "", "password": "hunter2-hunter2", "role": "admin"},
        )
        self.assertNotIn("hunter2-hunter2", r.text)


class ThrottleTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()

    def tearDown(self):
        auth._failures.clear()

    def test_repeated_wrong_passwords_are_eventually_refused(self):
        c = client()
        statuses = [
            sign_in(c, password="wrong").status_code
            for _ in range(auth.MAX_FAILURES + 3)
        ]
        self.assertIn(429, statuses, statuses)

    def test_the_throttle_does_not_leak_whether_a_user_exists(self):
        """A wrong username and a wrong password must answer the same."""
        c = client()
        auth._failures.clear()
        unknown = c.post("/api/auth/login", json={"username": "nobody", "password": "x"})
        auth._failures.clear()
        known = c.post("/api/auth/login", json={"username": "alice", "password": "x"})
        self.assertEqual(unknown.status_code, known.status_code)
        self.assertEqual(unknown.json().get("detail"), known.json().get("detail"))


class HeaderTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()

    def test_no_framework_banner_is_advertised(self):
        r = client().get("/api/health")
        self.assertNotIn("x-powered-by", {k.lower() for k in r.headers})

    def test_a_cross_origin_request_is_not_blanket_allowed(self):
        r = client().get("/api/health", headers={"Origin": "https://evil.example"})
        self.assertNotEqual(r.headers.get("access-control-allow-origin"), "*")
        self.assertNotEqual(
            r.headers.get("access-control-allow-origin"), "https://evil.example"
        )


if __name__ == "__main__":
    unittest.main()


class ForgedForwardingHeaderTests(unittest.TestCase):
    """A client must not be able to choose which client it is.

    Everything per-client keys on one value: the login throttle, the rate
    limit, the first-admin setup gate. nginx used to forward
    `$proxy_add_x_forwarded_for`, which appends this hop to whatever arrived,
    and uvicorn trusts the leftmost entry - so `X-Forwarded-For: 127.0.0.1`
    from anywhere on the network arrived as loopback and all three believed
    it. Fixed in nginx by forwarding `$remote_addr`; this is the second lock,
    so a future change to that file cannot silently reopen it.
    """

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()

    def tearDown(self):
        auth._failures.clear()

    def _request(self, forwarded=None, host="192.168.1.50"):
        headers = {"X-Forwarded-For": forwarded} if forwarded else {}
        request = make_request(client=host, headers=headers)
        return request

    def test_a_chained_header_identifies_nobody(self):
        from app import observability as obs

        self.assertEqual(
            obs.client_key(self._request("127.0.0.1, 192.168.1.50")),
            obs.UNTRUSTED_CLIENT,
        )

    def test_every_forged_chain_shares_one_bucket(self):
        """Rotating the forged value must buy nothing."""
        from app import observability as obs

        keys = {
            obs.client_key(self._request(f"10.0.0.{n}, 192.168.1.50")) for n in range(20)
        }
        self.assertEqual(keys, {obs.UNTRUSTED_CLIENT})

    def test_a_single_entry_is_trusted(self):
        """What a correctly configured nginx sends."""
        from app import observability as obs

        self.assertEqual(obs.client_key(self._request("192.168.1.50")), "192.168.1.50")

    def test_the_setup_gate_refuses_an_unestablished_origin(self):
        from app.api.session import _setup_caller_allowed

        self.assertFalse(_setup_caller_allowed(self._request("127.0.0.1, 192.168.1.50")))
        self.assertFalse(_setup_caller_allowed(self._request(host="192.168.1.50")))
        self.assertTrue(_setup_caller_allowed(self._request(host="127.0.0.1")))

    def test_the_throttle_cannot_be_reset_by_rotating_the_header(self):
        """Ten failures used to be ten failures PER forged address."""
        for n in range(auth.MAX_FAILURES + 2):
            auth.record_failure(self._request(f"10.0.0.{n}, 192.168.1.50"))
        with self.assertRaises(Exception):
            auth.check_not_throttled(self._request("10.9.9.9, 192.168.1.50"))
