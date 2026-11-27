"""One-time enrolment codes (app/enrolment.py) and what the announce route does with them.

The shared enrolment token admitted any machine, for ever, and it was written
into an installer that gets copied around. These pin what replaced it: a code
per machine that is spent by the one announcement it enrols, expires, can be
revoked, and never lets a machine take over another's bound row - and the
enrolled agent that then announces on its key alone, with no bearer at all.
"""

from __future__ import annotations

import json
import unittest
from datetime import timedelta
from unittest import mock

from fastapi import HTTPException
from fastapi.testclient import TestClient

from tests import _env
from tests._helpers import fresh_store, make_request, fresh_agent_keys, fresh_enrolment_codes

from app import agent, auth, enrolment, ratelimit
from app.db import db
from app.enrolment import CodeCreate, EnrolmentCodes
from app.main import app
from app.models import Announcement, OSKind, Server


def _codes() -> EnrolmentCodes:
    return fresh_enrolment_codes()


def _stored() -> str:
    """The enrolment_codes table, as text, to look for a code in."""
    return repr(db.query("SELECT * FROM enrolment_codes"))


def _later(**delta):
    """A stand-in for enrolment._now, `delta` from the real now."""
    real = enrolment._now
    return lambda: real() + timedelta(**delta)


class EnrolmentCodeTests(unittest.TestCase):
    def setUp(self):
        self.codes = _codes()

    def test_the_code_is_returned_once_and_only_its_hash_is_kept(self):
        issued = self.codes.create(ttl_minutes=30, note="lab-7")
        self.assertGreaterEqual(len(issued.code), 32)
        self.assertEqual(issued.note, "lab-7")
        self.assertEqual(issued.expires_at - issued.created_at, timedelta(minutes=30))
        stored = _stored()
        self.assertNotIn(issued.code, stored)
        self.assertIn(enrolment._digest(issued.code), stored)
        listed = self.codes.list()
        self.assertEqual([c.id for c in listed], [issued.id])
        self.assertNotIn("code", listed[0].model_dump(), "the list never carries the code")
        self.assertEqual(listed[0].state, "active")

    def test_the_old_file_is_imported_once_and_deleted(self):
        codes = _codes()
        issued = self.codes.create()  # made, then the table emptied below
        entry = {"hash": enrolment._digest(issued.code), "note": "old", "created_at": issued.created_at.isoformat(),
                 "expires_at": issued.expires_at.isoformat(), "used_at": None, "used_by": None, "revoked_at": None}
        db.execute("TRUNCATE enrolment_codes")
        codes.path.write_text(json.dumps({"c0ffee": entry}), encoding="utf-8")
        self.assertEqual(codes.state_of(issued.code), "active")
        self.assertFalse(codes.path.exists())

    def test_listed_newest_first(self):
        first = self.codes.create(note="first")
        with mock.patch.object(enrolment, "_now", _later(seconds=5)):
            second = self.codes.create(note="second")
            self.assertEqual([c.id for c in self.codes.list()], [second.id, first.id])

    def test_a_code_is_spent_by_one_use(self):
        issued = self.codes.create()
        cid = self.codes.claim(issued.code)
        self.assertEqual(cid, issued.id)
        self.codes.spend(cid, "row-1")
        self.assertIsNone(self.codes.claim(issued.code), "a second use is refused")
        info = self.codes.list()[0]
        self.assertEqual((info.state, info.used_by), ("used", "row-1"))
        self.assertIsNotNone(info.used_at)

    def test_two_announcements_cannot_race_on_one_code(self):
        issued = self.codes.create()
        self.assertIsNotNone(self.codes.claim(issued.code))
        self.assertIsNone(self.codes.claim(issued.code), "held by the first announcement")
        self.codes.release(issued.id)
        self.assertEqual(self.codes.claim(issued.code), issued.id, "free again after a failure")

    def test_a_code_expires(self):
        issued = self.codes.create(ttl_minutes=1)
        with mock.patch.object(enrolment, "_now", _later(minutes=2)):
            self.assertIsNone(self.codes.claim(issued.code))
            self.assertEqual(self.codes.state_of(issued.code), "expired")
            self.assertEqual(self.codes.list()[0].state, "expired")

    def test_revoke(self):
        issued = self.codes.create()
        self.assertEqual(self.codes.revoke(issued.id).state, "revoked")
        self.assertIsNone(self.codes.claim(issued.code))
        self.assertEqual(self.codes.revoke(issued.id).state, "revoked", "twice is harmless")
        self.assertIsNone(self.codes.revoke("no-such-id"))

    def test_revoking_a_spent_code_keeps_it_used(self):
        issued = self.codes.create()
        self.codes.spend(self.codes.claim(issued.code), "row-9")
        self.assertEqual(self.codes.revoke(issued.id).state, "used")

    def test_codes_a_week_past_expiry_are_pruned(self):
        old = self.codes.create(ttl_minutes=1)
        with mock.patch.object(enrolment, "_now", _later(days=6)):
            self.assertEqual([c.id for c in self.codes.list()], [old.id], "still listed within the week")
        with mock.patch.object(enrolment, "_now", _later(days=7, minutes=2)):
            fresh = self.codes.create()
            self.assertEqual([c.id for c in self.codes.list()], [fresh.id])
        self.assertNotIn(old.id, _stored())

    def test_an_unknown_code_is_nothing(self):
        self.assertIsNone(self.codes.claim("not-a-code"))
        self.assertIsNone(self.codes.state_of("not-a-code"))

    def test_the_request_bounds(self):
        CodeCreate(ttl_minutes=1)
        CodeCreate(ttl_minutes=1440, note="x" * 120)
        for bad in ({"ttl_minutes": 0}, {"ttl_minutes": 1441}, {"note": "x" * 121}):
            with self.assertRaises(ValueError):
                CodeCreate(**bad)


class AnnounceWithCodesTests(unittest.TestCase):
    """The route, called directly, with its own key and code files."""

    def setUp(self):
        auth._failures.clear()
        self.st = fresh_store()
        self.keys = fresh_agent_keys()
        self.codes = _codes()
        for patcher in (
            mock.patch.object(agent, "agent_keys", return_value=self.keys),
            mock.patch.object(agent, "enrolment_codes", return_value=self.codes),
            mock.patch.object(agent, "check_reachability", side_effect=lambda a, p: (list(a), [])),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(auth._failures.clear)

    def announce(self, ann, bearer=None, key=None, client="10.9.9.9"):
        headers = {"X-UniDash-Agent-Key": key} if key else {}
        authorization = f"Bearer {bearer}" if bearer else None
        return agent.announce(ann, make_request(client=client, headers=headers), authorization, self.st)

    def refused(self, *args, **kwargs) -> HTTPException:
        with self.assertRaises(HTTPException) as ctx:
            self.announce(*args, **kwargs)
        return ctx.exception

    def test_a_code_enrols_a_new_machine_as_pending_and_is_spent(self):
        code = self.codes.create(note="new box")
        ann = Announcement(serial="SN-NEW", hostname="new", os=OSKind.linux, addresses=["10.1.0.1"])
        result = self.announce(ann, bearer=code.code)
        self.assertTrue(result.created)
        self.assertEqual(result.server.state, "pending")
        self.assertEqual(result.agent_key, self.keys.key_for(result.server.id))
        info = self.codes.list()[0]
        self.assertEqual((info.state, info.used_by), ("used", result.server.id))
        audited = db.query("SELECT subject FROM audit_log WHERE action = 'agent.code_used' "
                           "ORDER BY id DESC LIMIT 1")
        self.assertEqual(audited[0][0], result.server.id)

        # The same code again - another machine, or the same one - is refused.
        again = Announcement(serial="SN-OTHER", hostname="other", os=OSKind.linux, addresses=["10.1.0.2"])
        err = self.refused(again, bearer=code.code)
        self.assertEqual(err.status_code, 401)
        self.assertIn("already been used", err.detail)
        self.assertEqual(len(self.st.list()), 1)

    def test_the_enrolled_agent_then_announces_on_its_key_alone(self):
        code = self.codes.create()
        ann = Announcement(serial="SN-K", hostname="k", os=OSKind.linux, addresses=["10.1.1.1"])
        key = self.announce(ann, bearer=code.code).agent_key
        with mock.patch.object(agent, "ENROLL_TOKEN", ""):
            self.assertIsNone(self.announce(ann, key=key).agent_key, "no bearer; the key binds")
            moved = Announcement(serial="SN-K", hostname="k", os=OSKind.linux,
                                 addresses=["10.1.1.1", "10.1.1.2"])
            self.assertIn("10.1.1.2", self.announce(moved, key=key).added, "and keeps announcing")

    def test_a_wrong_key_alone_is_refused_and_not_counted(self):
        self.st.add(Server(name="box", addresses=["10.1.2.1"], os=OSKind.linux, serial="SN-B"))
        ann = Announcement(serial="SN-B", hostname="box", os=OSKind.linux, addresses=["10.1.2.1"])
        for _ in range(auth.MAX_FAILURES + 3):
            err = self.refused(ann, key="not-the-key", client="10.8.1.1")
            self.assertEqual(err.status_code, 401, "never 429: a key cannot be guessed at")
        self.assertIn("enrolment code", err.detail)
        # And the address is not held back for the agents that do hold keys.
        good = self.keys.key_for(self.st.list()[0].id)
        self.assertEqual(self.announce(ann, key=good, client="10.8.1.1").server.name, "box")

    def test_no_credentials_at_all_is_refused(self):
        ann = Announcement(serial="SN-N", hostname="n", os=OSKind.linux, addresses=["10.1.3.1"])
        with mock.patch.object(agent, "ENROLL_TOKEN", ""):
            err = self.refused(ann)
        self.assertEqual(err.status_code, 401)
        self.assertEqual(self.st.list(), [])

    def test_a_code_cannot_take_over_a_bound_row(self):
        self.st.add(Server(name="real", addresses=["10.1.4.1"], os=OSKind.linux, serial="SN-R"))
        ann = Announcement(serial="SN-R", hostname="real", os=OSKind.linux, addresses=["10.1.4.1"])
        key = self.announce(ann, bearer=_env.ENROLL_TOKEN).agent_key
        self.announce(ann, key=key)  # bound now
        code = self.codes.create()
        forged = Announcement(serial="SN-R", hostname="real", os=OSKind.linux, addresses=["10.1.4.66"])
        err = self.refused(forged, bearer=code.code, client="10.1.4.66")
        self.assertEqual(err.status_code, 403)
        self.assertEqual(self.st.list()[0].addresses, ["10.1.4.1"], "nothing was changed")
        self.assertEqual(self.codes.list()[0].state, "active", "a refused announcement spends nothing")
        # With the right key as well, it is simply that machine announcing.
        self.assertEqual(self.announce(ann, bearer=code.code, key=key).server.name, "real")

    def test_a_code_enrols_an_unbound_row_that_is_already_there(self):
        self.st.add(Server(name="hand-added", addresses=["10.1.5.1"], os=OSKind.linux, serial="SN-H"))
        code = self.codes.create()
        ann = Announcement(serial="SN-H", hostname="h", os=OSKind.linux, addresses=["10.1.5.1"])
        result = self.announce(ann, bearer=code.code)
        self.assertFalse(result.created)
        self.assertTrue(result.agent_key)
        self.assertEqual(self.codes.list()[0].used_by, result.server.id)

    def test_a_failed_announcement_leaves_the_code_usable(self):
        self.st.add(Server(name="taken", addresses=["10.1.6.1"], os=OSKind.linux, serial="OTHER"))
        code = self.codes.create()
        clone = Announcement(serial="CLONE", hostname="c", os=OSKind.linux, addresses=["10.1.6.1"])
        self.assertEqual(self.refused(clone, bearer=code.code).status_code, 409)
        self.assertEqual(self.codes.list()[0].state, "active")
        fixed = Announcement(serial="CLONE", hostname="c", os=OSKind.linux, addresses=["10.1.6.2"])
        self.assertTrue(self.announce(fixed, bearer=code.code).created)

    def test_expired_and_revoked_codes_say_so(self):
        expired = self.codes.create(ttl_minutes=1)
        revoked = self.codes.create()
        self.codes.revoke(revoked.id)
        ann = Announcement(serial="SN-E", hostname="e", os=OSKind.linux, addresses=["10.1.7.1"])
        with mock.patch.object(enrolment, "_now", _later(minutes=2)):
            self.assertIn("expired", self.refused(ann, bearer=expired.code).detail)
        self.assertIn("revoked", self.refused(ann, bearer=revoked.code).detail)

    def test_the_legacy_token_still_works_while_it_is_set(self):
        ann = Announcement(serial="SN-L", hostname="l", os=OSKind.linux, addresses=["10.1.8.1"])
        self.assertTrue(self.announce(ann, bearer=_env.ENROLL_TOKEN).created)
        self.assertEqual(self.codes.list(), [])

    def test_without_the_shared_token_codes_still_enrol(self):
        code = self.codes.create()
        ann = Announcement(serial="SN-T", hostname="t", os=OSKind.linux, addresses=["10.1.9.1"])
        with mock.patch.object(agent, "ENROLL_TOKEN", ""):
            err = self.refused(ann, bearer=_env.ENROLL_TOKEN)
            self.assertEqual(err.status_code, 401, "an unset token is no longer a 503")
            self.assertTrue(self.announce(ann, bearer=code.code).created)

    def test_bad_codes_are_throttled(self):
        ann = Announcement(serial="SN-X", hostname="x", os=OSKind.linux, addresses=["10.1.10.1"])
        code = self.codes.create()
        for _ in range(auth.MAX_FAILURES):
            self.assertEqual(self.refused(ann, bearer="guess", client="10.8.2.2").status_code, 401)
        err = self.refused(ann, bearer=code.code, client="10.8.2.2")
        self.assertEqual(err.status_code, 429, "refused before even a real code is looked at")
        self.assertEqual(self.codes.list()[0].state, "active")
        self.assertEqual(self.st.list(), [])


class EnrolmentCodeRouteTests(unittest.TestCase):
    """The admin API over HTTP: the contract the dashboard is built against."""

    def setUp(self):
        ratelimit.reset()
        auth._failures.clear()
        self.codes = _codes()
        patcher = mock.patch.object(agent, "enrolment_codes", return_value=self.codes)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.c = TestClient(app, base_url="http://testserver")
        r = self.c.post("/api/auth/login", json={"username": "alice", "password": "wonderland"})
        self.assertEqual(r.status_code, 200, r.text)

    def test_create_list_revoke(self):
        r = self.c.post("/api/agent/enrolment-codes", json={"ttl_minutes": 90, "note": "rack 4"})
        self.assertEqual(r.status_code, 201, r.text)
        body = r.json()
        self.assertEqual(set(body), {"id", "code", "note", "created_at", "expires_at"})
        self.assertEqual(body["note"], "rack 4")

        r = self.c.get("/api/agent/enrolment-codes")
        self.assertEqual(r.status_code, 200)
        (row,) = r.json()
        self.assertEqual(set(row), {"id", "note", "created_at", "expires_at", "used_at", "used_by", "state"})
        self.assertEqual((row["id"], row["state"], row["used_by"]), (body["id"], "active", None))
        self.assertNotIn(body["code"], r.text)

        self.assertEqual(self.c.delete(f"/api/agent/enrolment-codes/{body['id']}").status_code, 204)
        self.assertEqual(self.c.get("/api/agent/enrolment-codes").json()[0]["state"], "revoked")
        self.assertEqual(self.c.delete("/api/agent/enrolment-codes/nope").status_code, 404)

        actions = [r[0] for r in db.query(
            "SELECT action FROM audit_log WHERE subject = %s ORDER BY id", (body["id"],))]
        self.assertEqual(actions, ["agent.code_created", "agent.code_revoked"])
        self.assertNotIn(body["code"], str(db.query(
            "SELECT detail FROM audit_log WHERE subject = %s", (body["id"],))))

    def test_defaults_and_bounds(self):
        r = self.c.post("/api/agent/enrolment-codes", json={})
        self.assertEqual(r.status_code, 201)
        body = r.json()
        self.assertEqual(body["note"], "")
        for bad in ({"ttl_minutes": 0}, {"ttl_minutes": 1441}, {"note": "x" * 121}):
            self.assertEqual(self.c.post("/api/agent/enrolment-codes", json=bad).status_code, 422, bad)

    def test_admins_only(self):
        anon = TestClient(app, base_url="http://testserver")
        self.assertEqual(anon.get("/api/agent/enrolment-codes").status_code, 401)
        self.assertEqual(anon.post("/api/agent/enrolment-codes", json={}).status_code, 401)
        self.assertEqual(anon.delete("/api/agent/enrolment-codes/x").status_code, 401)

    def test_a_code_from_the_api_enrols_over_http(self):
        code = self.c.post("/api/agent/enrolment-codes", json={}).json()["code"]
        keys = fresh_agent_keys()
        st = fresh_store()
        agent_client = TestClient(app, base_url="http://testserver")
        with mock.patch.object(agent, "agent_keys", return_value=keys), \
             mock.patch.object(agent, "_store", st), \
             mock.patch.object(agent, "check_reachability", side_effect=lambda a, p: (list(a), [])):
            r = agent_client.post(
                "/api/agent/announce",
                json={"serial": "SN-HTTP", "hostname": "h", "os": "linux", "addresses": ["10.2.0.1"]},
                headers={"Authorization": f"Bearer {code}"},
            )
            self.assertEqual(r.status_code, 200, r.text)
            self.assertTrue(r.json()["agent_key"])
            r2 = agent_client.post(
                "/api/agent/announce",
                json={"serial": "SN-HTTP", "hostname": "h", "os": "linux", "addresses": ["10.2.0.1"]},
                headers={"X-UniDash-Agent-Key": r.json()["agent_key"]},
            )
            self.assertEqual(r2.status_code, 200, r2.text)


if __name__ == "__main__":
    unittest.main()
