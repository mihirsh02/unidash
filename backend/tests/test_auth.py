"""Authentication: hashing, tokens, throttling, gates, cookies, user loading."""

from __future__ import annotations

import os
import time
import unittest
from unittest import mock

from fastapi import HTTPException, Response

from tests import _env  # noqa: F401
from tests._helpers import FakeUserStore, make_request

from app import auth


def _pbkdf2(password: str, iterations: int = 1000) -> str:
    """A hash in the format used before argon2id, for the upgrade tests.

    Written here rather than kept as a code path in app/auth: nothing in
    the application produces these any more, only reads them.
    """
    import hashlib
    import secrets

    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return f"pbkdf2_sha256${iterations}${salt.hex()}${digest.hex()}"


class HashTests(unittest.TestCase):
    def test_hash_and_verify_including_non_ascii(self):
        for pw in ("correct horse", "pässwörd-ñ-日本語", ""):
            stored = auth.hash_password(pw)
            self.assertTrue(stored.startswith("$argon2id$"), stored[:20])
            self.assertTrue(auth.verify_password(pw, stored), pw)
            self.assertFalse(auth.verify_password(pw + "x", stored), pw)

    def test_same_password_hashes_differently(self):
        """Each hash carries its own salt, so two are never equal."""
        self.assertNotEqual(auth.hash_password("same"), auth.hash_password("same"))

    def test_legacy_pbkdf2_still_verifies(self):
        """An operator who upgraded must not be locked out of their own box."""
        for pw in ("correct horse", "pässwörd-ñ-日本語", ""):
            stored = _pbkdf2(pw)
            self.assertTrue(auth.verify_password(pw, stored), pw)
            self.assertFalse(auth.verify_password(pw + "x", stored), pw)

    def test_needs_rehash(self):
        self.assertTrue(auth.needs_rehash(_pbkdf2("x")))
        self.assertFalse(auth.needs_rehash(auth.hash_password("x")))
        # A plaintext entry is a deliberate local-checkout convenience; there
        # is nothing to upgrade it to that would still be one.
        self.assertFalse(auth.needs_rehash("plain:x"))

    def test_a_stored_plain_text_password_is_refused(self):
        """Accepting it would make the stored value itself the password."""
        with self.assertLogs("unidash.auth", level="ERROR"):
            self.assertFalse(auth.verify_password("séc", "plain:séc"))

    def test_garbage_hash_is_false_not_error(self):
        self.assertFalse(auth.verify_password("x", "not-a-hash"))
        self.assertFalse(auth.verify_password("x", "pbkdf2_sha256$abc$zz$zz"))
        self.assertFalse(auth.verify_password("x", "other$1$00$00"))
        self.assertFalse(auth.verify_password("x", "$argon2id$not-really"))


class TokenTests(unittest.TestCase):
    def test_issue_and_read(self):
        token = auth.issue_token("alice")
        self.assertEqual(auth.read_token(token), "alice")

    def test_tampered_or_garbage(self):
        token = auth.issue_token("alice")
        encoded, sig = token.rsplit(".", 1)
        self.assertIsNone(auth.read_token(encoded + "." + sig[::-1]))
        self.assertIsNone(auth.read_token("garbage"))
        self.assertIsNone(auth.read_token(""))
        self.assertIsNone(auth.read_token("!!!.sig"))

    def test_expiry(self):
        self.assertIsNone(auth.read_token(auth.issue_token("alice", ttl=-1)))
        self.assertEqual(auth.read_token(auth.issue_token("alice", ttl=5)), "alice")

    def test_a_session_ends_at_its_maximum_age_however_busy_it_is(self):
        """The idle window slides on every request; the start time does not."""
        old_start = int(time.time()) - auth.SESSION_MAX_AGE_SECONDS - 5
        self.assertIsNone(auth.read_token(auth.issue_token("alice", issued_at=old_start)))
        recent = int(time.time()) - 60
        self.assertEqual(auth.read_token_details(auth.issue_token("alice", issued_at=recent)), ("alice", recent))

    def test_renewal_keeps_the_start_time(self):
        start = int(time.time()) - 300
        response = Response()
        user = auth.current_user(make_request(), response, auth.issue_token("alice", issued_at=start))
        self.assertEqual(user, "alice")
        renewed = response.headers["set-cookie"].split("unidash_session=", 1)[1].split(";", 1)[0]
        self.assertEqual(auth.read_token_details(renewed)[1], start)

    def test_a_token_from_before_start_times_still_works_once_upgraded(self):
        import base64

        payload = f"alice|{int(time.time()) + 60}|{auth._password_epoch('alice')}"
        encoded = base64.urlsafe_b64encode(payload.encode()).decode().rstrip("=")
        legacy = f"{encoded}.{auth._sign(payload)}"
        self.assertEqual(auth.read_token(legacy), "alice")

    def test_unknown_user_token_is_rejected(self):
        # Signed correctly, but for a user that does not exist.
        self.assertIsNone(auth.read_token(auth.issue_token("mallory")))

    def test_password_change_revokes_existing_tokens(self):
        token = auth.issue_token("bob")
        self.assertEqual(auth.read_token(token), "bob")
        auth.config.store.set_password("bob", auth.hash_password("new-builder"))
        try:
            self.assertIsNone(auth.read_token(token), "old-epoch token must stop verifying")
            self.assertEqual(auth.read_token(auth.issue_token("bob")), "bob")
        finally:
            auth.config.store.set_password("bob", auth.hash_password("builder"))


class ThrottleTests(unittest.TestCase):
    def setUp(self):
        auth._failures.clear()

    def test_window(self):
        req = make_request(client="192.0.2.7")
        for _ in range(auth.MAX_FAILURES - 1):
            auth.record_failure(req)
        auth.check_not_throttled(req)  # one short of the limit
        auth.record_failure(req)
        with self.assertRaises(HTTPException) as ctx:
            auth.check_not_throttled(req)
        self.assertEqual(ctx.exception.status_code, 429)
        # Another address is unaffected.
        auth.check_not_throttled(make_request(client="192.0.2.8"))
        # Age every failure past the window: the address is clear and its
        # entry is dropped from the table.
        old = time.time() - auth.FAILURE_WINDOW_SECONDS - 1
        auth._failures["192.0.2.7"] = [old] * auth.MAX_FAILURES
        auth.check_not_throttled(req)
        self.assertNotIn("192.0.2.7", auth._failures)

    def test_clear(self):
        req = make_request(client="192.0.2.9")
        auth.record_failure(req)
        auth.clear_failures(req)
        self.assertNotIn("192.0.2.9", auth._failures)


class AccountThrottleTests(unittest.TestCase):
    """Sign-in is limited per account; many people can share one address.

    Behind Docker Desktop every visitor arrives from the gateway. Counting per
    address there meant ten typos by anyone locked out the whole office, and
    anyone's successful sign-in reset the counter an attacker was working
    against.
    """

    SHARED = "172.28.0.1"

    def setUp(self):
        auth._failures.clear()

    def tearDown(self):
        auth._failures.clear()

    def _fail(self, username, times, client=SHARED):
        for _ in range(times):
            auth.record_failure(make_request(client=client), username)

    def _check(self, username, client=SHARED):
        auth.check_not_throttled(make_request(client=client), username)

    def test_one_account_locked_does_not_lock_its_neighbours(self):
        self._fail("alice", auth.MAX_FAILURES)
        with self.assertRaises(HTTPException) as ctx:
            self._check("alice")
        self.assertEqual(ctx.exception.status_code, 429)
        self._check("bob")  # same address, other account: not refused

    def test_a_colleagues_success_does_not_reset_anothers_count(self):
        self._fail("alice", auth.MAX_FAILURES)
        auth.clear_failures(make_request(client=self.SHARED), "bob")
        with self.assertRaises(HTTPException):
            self._check("alice")

    def test_the_accounts_own_success_clears_only_it(self):
        self._fail("alice", auth.MAX_FAILURES - 1)
        auth.clear_failures(make_request(client=self.SHARED), "alice")
        self.assertNotIn("user:alice", auth._failures)
        # ...and leaves the address counter to expire on its own.
        self.assertIn(self.SHARED, auth._failures)

    def test_the_account_is_limited_whichever_address_it_is_tried_from(self):
        for n in range(auth.MAX_FAILURES):
            self._fail("alice", 1, client=f"192.0.2.{n}")
        with self.assertRaises(HTTPException):
            self._check("alice", client="192.0.2.200")

    def test_names_are_case_folded(self):
        self._fail("Alice", auth.MAX_FAILURES)
        with self.assertRaises(HTTPException):
            self._check("alice")

    def test_the_address_still_has_a_looser_ceiling(self):
        """Spraying one password across many names is still bounded."""
        for n in range(auth.ADDRESS_MAX_FAILURES):
            self._fail(f"user{n}", 1)
        with self.assertRaises(HTTPException):
            self._check("somebody-new")
        self._check("somebody-new", client="192.0.2.99")  # another address is fine

    def test_token_routes_keep_the_strict_per_address_limit(self):
        req = make_request(client="198.51.100.9")
        for _ in range(auth.MAX_FAILURES):
            auth.record_failure(req)
        with self.assertRaises(HTTPException):
            auth.check_not_throttled(req)

    def test_the_table_is_bounded(self):
        stale = time.time() - auth.FAILURE_WINDOW_SECONDS - 1
        for n in range(auth.MAX_TRACKED):
            auth._failures[f"user:ghost{n}"] = [stale]
        self._fail("alice", 1)
        self.assertLess(len(auth._failures), 10)


class BearerTests(unittest.TestCase):
    def setUp(self):
        auth._failures.clear()

    def _check(self, header, expected="tok-0123456789abcdef", client="198.51.100.1"):
        auth.require_bearer(make_request(client=client), header, expected, setting="X", what="thing")

    def test_good_token(self):
        self._check("Bearer tok-0123456789abcdef")
        self._check("bearer tok-0123456789abcdef ")

    def test_non_ascii_token_is_401_not_500(self):
        with self.assertRaises(HTTPException) as ctx:
            self._check("Bearer tök-ñ")
        self.assertEqual(ctx.exception.status_code, 401)

    def test_missing_or_wrong_is_401_and_counted(self):
        for header in (None, "", "Basic abc", "Bearer wrong"):
            with self.assertRaises(HTTPException) as ctx:
                self._check(header)
            self.assertEqual(ctx.exception.status_code, 401)
        # On this route's own counter, not the address's: failures on one
        # bearer route must not delay another from the same gateway address.
        self.assertEqual(len(auth._failures["bearer:thing|198.51.100.1"]), 4)
        self.assertNotIn("198.51.100.1", auth._failures)

    def test_failures_throttle_further_attempts(self):
        for _ in range(auth.MAX_FAILURES):
            with self.assertRaises(HTTPException):
                self._check("Bearer wrong", client="198.51.100.2")
        with self.assertRaises(HTTPException) as ctx:
            self._check("Bearer tok-0123456789abcdef", client="198.51.100.2")
        self.assertEqual(ctx.exception.status_code, 429, "even the right token is refused while throttled")

    def test_unset_secret_is_503_and_not_counted(self):
        with self.assertRaises(HTTPException) as ctx:
            self._check("Bearer anything", expected="", client="198.51.100.3")
        self.assertEqual(ctx.exception.status_code, 503)
        self.assertNotIn("bearer:thing|198.51.100.3", auth._failures)


class ReadsDefaultTests(unittest.TestCase):
    def test_reads_need_a_session_unless_the_setting_turns_it_off(self):
        """The owner's decision: nothing is visible without an account. An
        install that says nothing gets that, not the redacted anonymous view."""
        with mock.patch.dict(os.environ):
            os.environ.pop("UNIDASH_PROTECT_READS", None)
            self.assertTrue(auth.load_config().protect_reads)
            os.environ["UNIDASH_PROTECT_READS"] = "0"
            self.assertFalse(auth.load_config().protect_reads)


class GateTests(unittest.TestCase):
    def _config(self, users: dict[str, str], **overrides) -> auth.AuthConfig:
        store = FakeUserStore(users)
        kwargs = dict(store=store, secret=b"k", protect_reads=False, cookie_secure=False, allow_anonymous_writes=False)
        kwargs.update(overrides)
        return auth.AuthConfig(**kwargs)

    def test_require_write_with_users(self):
        self.assertEqual(auth.require_write("alice"), "alice")
        with self.assertRaises(HTTPException) as ctx:
            auth.require_write(None)
        self.assertEqual(ctx.exception.status_code, 401)

    def test_a_session_for_an_account_that_is_gone_passes_no_gate(self):
        """principal_for returns None for a user deleted after their token was
        checked. That None used to read as anonymous-writes mode, and passed."""
        cfg = self._config({"x": "plain:y"})
        with mock.patch.object(auth, "config", cfg):
            for gate in (auth.require_admin, auth.require_user_admin, auth.require_inventory_write):
                with self.subTest(gate=gate.__name__), self.assertRaises(HTTPException) as ctx:
                    gate("deleted-meanwhile")
                self.assertEqual(ctx.exception.status_code, 401)

    def test_no_users_refuses_writes_with_503_by_default(self):
        cfg = self._config({})
        self.assertFalse(cfg.enabled)
        self.assertFalse(cfg.writes_open)
        with mock.patch.object(auth, "config", cfg):
            with self.assertRaises(HTTPException) as ctx:
                auth.require_write(None)
            self.assertEqual(ctx.exception.status_code, 503)
            # The message points at the setup flow now - there is no
            # environment variable that configures an account any more.
            self.assertIn("create-admin", ctx.exception.detail)

    def test_no_users_with_opt_in_opens_writes(self):
        cfg = self._config({}, allow_anonymous_writes=True)
        self.assertTrue(cfg.writes_open)
        with mock.patch.object(auth, "config", cfg):
            self.assertIsNone(auth.require_write(None))

    def test_users_configured_means_writes_not_open_even_with_flag(self):
        cfg = self._config({"x": "plain:y"}, allow_anonymous_writes=True)
        self.assertFalse(cfg.writes_open)

    def test_require_read(self):
        self.assertIsNone(auth.require_read(None))
        cfg = self._config({"x": "plain:y"}, protect_reads=True)
        with mock.patch.object(auth, "config", cfg):
            with self.assertRaises(HTTPException) as ctx:
                auth.require_read(None)
            self.assertEqual(ctx.exception.status_code, 401)
            self.assertEqual(auth.require_read("x"), "x")


class CookieTests(unittest.TestCase):
    def _cookie(self, request) -> str:
        response = Response()
        auth.set_session_cookie(request, response, "tok")
        return response.headers["set-cookie"].lower()

    def test_plain_http_no_secure(self):
        cookie = self._cookie(make_request())
        self.assertIn("httponly", cookie)
        self.assertIn("samesite=lax", cookie)
        self.assertNotIn("secure", cookie)

    def test_https_scheme_sets_secure(self):
        self.assertIn("; secure", self._cookie(make_request(scheme="https")))

    def test_forwarded_proto_sets_secure(self):
        self.assertIn("; secure", self._cookie(make_request(headers={"X-Forwarded-Proto": "https"})))
        self.assertIn("; secure", self._cookie(make_request(headers={"X-Forwarded-Proto": "HTTPS, http"})))
        self.assertNotIn("secure", self._cookie(make_request(headers={"X-Forwarded-Proto": "http"})))

    def test_forced_by_config(self):
        with mock.patch.object(auth.config, "cookie_secure", True):
            self.assertIn("; secure", self._cookie(make_request()))

    def test_current_user_renews_cookie(self):
        response = Response()
        user = auth.current_user(make_request(), response, auth.issue_token("alice"))
        self.assertEqual(user, "alice")
        self.assertIn("unidash_session=", response.headers["set-cookie"])
        self.assertIsNone(auth.current_user(make_request(), Response(), None))
        self.assertIsNone(auth.current_user(make_request(), Response(), "bad"))


class LoadUsersTests(unittest.TestCase):
    def test_authenticate(self):
        self.assertEqual(auth.authenticate(auth.Credentials(username="alice", password="wonderland")), "alice")
        self.assertIsNone(auth.authenticate(auth.Credentials(username="alice", password="nope")))
        self.assertIsNone(auth.authenticate(auth.Credentials(username="nobody", password="x")))


class ChangePasswordTests(unittest.TestCase):
    def test_change_and_refusals(self):
        with self.assertRaises(HTTPException) as ctx:
            auth.change_password("alice", "wrong", "new-password-1")
        self.assertEqual(ctx.exception.status_code, 401)
        with self.assertRaises(HTTPException) as ctx:
            auth.change_password("alice", "wonderland", "wonderland")
        self.assertEqual(ctx.exception.status_code, 400)
        auth.change_password("alice", "wonderland", "through-the-glass")
        try:
            self.assertEqual(auth.authenticate(auth.Credentials(username="alice", password="through-the-glass")), "alice")
        finally:
            auth.config.store.set_password("alice", auth.hash_password("wonderland"))


if __name__ == "__main__":
    unittest.main()
