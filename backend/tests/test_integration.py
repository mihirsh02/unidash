"""The API over HTTP, end to end.

Every other test module calls functions. These drive the assembled
application - routing, dependency injection, middleware, session cookies,
serialisation and the database, in the order a browser hits them - which is
the layer where things break that unit tests cannot see: a dependency wired to
the wrong gate, a middleware that eats a response, a model that serialises
differently than it validates.

A real journey rather than a route-by-route sweep: sign in, add a server, see
it, change it, trash it, sign out, and confirm every step is refused to
somebody who should not be able to take it.
"""

from __future__ import annotations

import unittest

from fastapi.testclient import TestClient

from tests import _env

from app import ratelimit
from app.main import app


def client() -> TestClient:
    """A client whose cookies persist across calls, like a browser's."""
    return TestClient(app, base_url="http://testserver")


def sign_in(c: TestClient, user: str = "alice", password: str = "wonderland"):
    return c.post("/api/auth/login", json={"username": user, "password": password})


class HealthTests(unittest.TestCase):
    def test_health_is_open_and_says_whether_things_work(self):
        """A probe has to reach it before anyone signs in."""
        r = client().get("/api/health")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        for key in ("status", "version", "servers", "targets_writable", "database"):
            self.assertIn(key, body)
        self.assertIn("latency_ms", body["database"])

    def test_health_does_not_hand_out_this_hosts_hardware(self):
        """`system` is the API host's CPU, memory, disk and core count.

        That is a specification of a real machine, and answering "is the
        dashboard up" does not need it. An anonymous probe gets the verdict;
        the hardware behind it needs a session.
        """
        anonymous = client().get("/api/health").json()
        self.assertNotIn("system", anonymous)
        self.assertNotIn("process", anonymous)

    def test_a_signed_in_caller_still_gets_the_full_health(self):
        c = client()
        self.assertEqual(sign_in(c).status_code, 200)
        body = c.get("/api/health").json()
        self.assertIn("system", body)
        self.assertIn("process", body)

    def test_version_is_open(self):
        self.assertEqual(client().get("/api/version").status_code, 200)


class AuthJourneyTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        self.c = client()

    def test_sign_in_sets_a_session_and_sign_out_clears_it(self):
        self.assertIsNone(self.c.get("/api/auth/session").json().get("user"))

        r = sign_in(self.c)
        self.assertEqual(r.status_code, 200)
        self.assertIn("unidash_session", r.cookies)

        session = self.c.get("/api/auth/session").json()
        self.assertEqual(session["user"], "alice")

        self.c.post("/api/auth/logout")
        self.assertIsNone(self.c.get("/api/auth/session").json().get("user"))

    def test_a_wrong_password_is_refused(self):
        self.assertEqual(sign_in(self.c, password="nope").status_code, 401)

    def test_the_session_cookie_is_httponly(self):
        """An XSS bug must not be able to read the session."""
        r = sign_in(self.c)
        cookie = r.headers.get("set-cookie", "")
        self.assertIn("HttpOnly", cookie)
        # Starlette lower-cases the attribute value; the browser does not care.
        self.assertIn("samesite=lax", cookie.lower())
        self.assertIn("path=/", cookie.lower())

    def test_signing_out_clears_the_cookie_with_the_flags_it_was_set_with(self):
        """The clear used to be a bare delete_cookie: same name and path, but
        no HttpOnly and no Secure. Deletion matches on name/domain/path so it
        worked, which is why nothing caught it - but it hands the browser an
        empty, script-readable cookie under the session's own name, and an
        asymmetry between set and clear stops being cosmetic as soon as either
        side grows a `domain` or a `__Host-` prefix."""
        sign_in(self.c)
        cookie = self.c.post("/api/auth/logout").headers.get("set-cookie", "").lower()
        self.assertIn("httponly", cookie)
        self.assertIn("samesite=lax", cookie)
        self.assertIn("path=/", cookie)
        self.assertIn("max-age=0", cookie)

    def test_the_cookie_is_marked_secure_over_https(self):
        """Behind nginx the request arrives as plain HTTP with
        X-Forwarded-Proto: https, and uvicorn rewrites the scheme from it. The
        production install does not set UNIDASH_COOKIE_SECURE, so this
        inference is the only thing putting Secure on the real cookie."""
        over_tls = TestClient(app, base_url="https://testserver")
        cookie = sign_in(over_tls).headers.get("set-cookie", "").lower()
        self.assertIn("secure", cookie)
        logout = over_tls.post("/api/auth/logout").headers.get("set-cookie", "").lower()
        self.assertIn("secure", logout, "the clear dropped Secure the set had")

    def test_the_cookie_is_not_marked_secure_over_plain_http(self):
        # A plain-HTTP checkout on localhost still has to get a usable cookie,
        # or development breaks for a flag that cannot help there anyway.
        cookie = sign_in(self.c).headers.get("set-cookie", "").lower()
        self.assertNotIn("secure", cookie)


class InventoryJourneyTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        self.c = client()
        sign_in(self.c)

    def tearDown(self):
        for s in self.c.get("/api/servers").json():
            if s.get("name", "").startswith("itest-"):
                self.c.delete(f"/api/servers/{s['id']}?purge=true")

    def test_add_read_update_and_trash(self):
        created = self.c.post(
            "/api/servers",
            json={"name": "itest-one", "addresses": ["10.9.9.9"], "os": "linux", "port": 9100},
        )
        self.assertEqual(created.status_code, 201, created.text)
        server_id = created.json()["id"]

        listed = self.c.get("/api/servers").json()
        self.assertIn("itest-one", [s["name"] for s in listed])

        renamed = self.c.patch(f"/api/servers/{server_id}", json={"name": "itest-two"})
        self.assertEqual(renamed.status_code, 200, renamed.text)
        self.assertEqual(renamed.json()["name"], "itest-two")

        trashed = self.c.delete(f"/api/servers/{server_id}")
        self.assertIn(trashed.status_code, (200, 204), trashed.text)

    def test_writes_are_refused_without_a_session(self):
        anon = client()
        r = anon.post(
            "/api/servers",
            json={"name": "itest-anon", "addresses": ["10.9.9.8"], "os": "linux"},
        )
        self.assertIn(r.status_code, (401, 403), r.text)

    def test_a_malformed_body_is_422_not_500(self):
        """Validation must reject, not crash - the difference between a bad
        request and an outage."""
        for body in (
            {},
            {"name": "", "addresses": [], "os": "linux"},
            {"name": "x", "addresses": ["10.0.0.1"], "os": "solaris"},
            {"name": "x" * 500, "addresses": ["10.0.0.1"], "os": "linux"},
            {"name": "x", "addresses": ["10.0.0.1"], "os": "linux", "port": 0},
            {"name": "x", "addresses": ["10.0.0.1"], "os": "linux", "port": 99999},
            {"name": "x", "addresses": ["10.0.0.1"], "os": "linux", "port": "nine"},
        ):
            r = self.c.post("/api/servers", json=body)
            self.assertIn(r.status_code, (400, 422), f"{body} -> {r.status_code} {r.text[:120]}")

    def test_an_unknown_id_is_404_not_500(self):
        """There is no GET-by-id route; PATCH is how a client reaches one."""
        r = self.c.patch("/api/servers/no-such-server", json={"name": "x"})
        self.assertEqual(r.status_code, 404, r.text)


class AdminRouteTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        self.c = client()
        sign_in(self.c)

    def test_the_audit_log_is_readable_and_records_what_happened(self):
        """It was written for months and could not be read back."""
        before = self.c.get("/api/audit?limit=1").json()["total"]
        created = self.c.post(
            "/api/users",
            json={
                "username": "audited",
                "password": "A-Good-Password7!",
                "role": "viewer",
                "all_domains": True,
            },
        )
        self.assertEqual(created.status_code, 201, created.text)
        try:
            body = self.c.get("/api/audit?limit=5").json()
            self.assertGreater(body["total"], before)
            self.assertIn("audited", [e["subject"] for e in body["entries"]])
            # Newest first, so the change just made is at the top.
            self.assertEqual(body["entries"][0]["subject"], "audited")
        finally:
            self.c.delete("/api/users/audited")

    def test_the_audit_log_can_be_filtered(self):
        filtered = self.c.get("/api/audit?action=no-such-action-exists").json()
        self.assertEqual(filtered["total"], 0)
        self.assertEqual(filtered["entries"], [])

    def test_admin_only_routes_refuse_anonymous(self):
        anon = client()
        for path in ("/api/performance", "/api/database", "/api/config", "/api/users", "/api/audit"):
            r = anon.get(path)
            self.assertIn(r.status_code, (401, 403), f"{path} -> {r.status_code}")

    def test_admin_routes_answer_for_an_admin(self):
        for path in ("/api/performance", "/api/database", "/api/config"):
            r = self.c.get(path)
            self.assertEqual(r.status_code, 200, f"{path} -> {r.text[:120]}")

    def test_config_never_returns_a_secret_in_full(self):
        body = self.c.get("/api/config").json()
        blob = str(body)
        self.assertNotIn(_env.SECRET_KEY, blob)
        self.assertNotIn(_env.ENROLL_TOKEN, blob)
        self.assertNotIn(_env.WEBHOOK_TOKEN, blob)


class MetricsTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()

    def test_metrics_refuses_a_non_loopback_stranger(self):
        anon = client()
        r = anon.get("/api/metrics", headers={"X-Forwarded-For": "203.0.113.9"})
        self.assertIn(r.status_code, (401, 403))

    def test_metrics_answers_an_admin_in_prometheus_format(self):
        c = client()
        sign_in(c)
        r = c.get("/api/metrics")
        self.assertEqual(r.status_code, 200)
        self.assertIn("# HELP", r.text)


if __name__ == "__main__":
    unittest.main()
