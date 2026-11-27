"""The audit log's filters, as the dashboard's viewer uses them.

GET /api/audit took `action` and `actor` from the start. The viewer
(src/components/AuditLogDialog.jsx) also asks for a time range - the last day,
week or month - and for a whole family of actions ("every account change"),
and it fills its action filter from `actions`, the names the log holds.
"""

from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from tests import _env

from app import ratelimit
from app.db import db
from app.main import app


def signed_in() -> TestClient:
    client = TestClient(app, base_url="http://testserver")
    response = client.post("/api/auth/login", json={"username": "alice", "password": "wonderland"})
    assert response.status_code == 200, response.text
    return client


def write(action: str, *, actor: str, days_ago: float, subject: str = "thing") -> None:
    at = datetime.now(timezone.utc) - timedelta(days=days_ago)
    db.execute(
        "INSERT INTO audit_log (at, actor, action, subject, detail) VALUES (%s, %s, %s, %s, %s)",
        (at, actor, action, subject, '{"k": 1}'),
    )


class AuditFilterTests(unittest.TestCase):
    def setUp(self):
        ratelimit.reset()
        self.client = signed_in()
        db.execute("TRUNCATE audit_log RESTART IDENTITY")
        self.addCleanup(_env.reset_database)
        write("viewer.one", actor="carol", days_ago=0.01)
        write("viewer.two", actor="carol", days_ago=3)
        write("viewer_x.three", actor="dave", days_ago=20)
        write("other", actor="dave", days_ago=45)

    def get(self, query: str) -> dict:
        r = self.client.get(f"/api/audit?{query}")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_since_keeps_the_rows_at_or_after_it(self):
        day = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
        week = (datetime.now(timezone.utc) - timedelta(days=7)).isoformat()
        self.assertEqual([e["action"] for e in self.get(f"since={day.replace('+', '%2B')}")["entries"]], ["viewer.one"])
        body = self.get(f"since={week.replace('+', '%2B')}")
        self.assertEqual(body["total"], 2)
        self.assertEqual([e["action"] for e in body["entries"]], ["viewer.one", "viewer.two"])

    def test_a_since_with_no_zone_is_utc(self):
        naive = (datetime.now(timezone.utc) - timedelta(days=30)).replace(tzinfo=None).isoformat()
        self.assertEqual(self.get(f"since={naive}")["total"], 3)

    def test_since_combines_with_the_other_filters(self):
        month = (datetime.now(timezone.utc) - timedelta(days=30)).isoformat().replace("+", "%2B")
        self.assertEqual(self.get(f"since={month}&actor=dave")["total"], 1)

    def test_a_since_that_is_not_a_time_is_refused(self):
        self.assertEqual(self.client.get("/api/audit?since=yesterday").status_code, 422)

    def test_a_trailing_star_is_a_family_of_actions(self):
        body = self.get("action=viewer.*")
        self.assertEqual([e["action"] for e in body["entries"]], ["viewer.one", "viewer.two"])
        # The underscore is a character, not LIKE's any-one-character.
        self.assertEqual([e["action"] for e in self.get("action=viewer_*")["entries"]], ["viewer_x.three"])
        self.assertEqual(self.get("action=viewer%25*")["total"], 0)

    def test_several_actions_comma_separated_are_any_of_them(self):
        """The viewer's categories: a family and an exact name together."""
        body = self.get("action=viewer_x.*,other")
        self.assertEqual([e["action"] for e in body["entries"]], ["viewer_x.three", "other"])
        # Empty entries are ignored rather than matching nothing.
        self.assertEqual(self.get("action=viewer.one,,")["total"], 1)
        # And the filter still combines with the others (AND, not OR).
        self.assertEqual(self.get("action=viewer.*,other&actor=dave")["total"], 1)

    def test_without_a_star_it_is_still_an_exact_match(self):
        self.assertEqual(self.get("action=viewer")["total"], 0)
        self.assertEqual(self.get("action=viewer.one")["total"], 1)

    def test_it_lists_every_action_the_log_holds_whatever_the_filter(self):
        expected = ["other", "viewer.one", "viewer.two", "viewer_x.three"]
        self.assertEqual(self.get("")["actions"], expected)
        self.assertEqual(self.get("actor=nobody")["actions"], expected)

    def test_paging_walks_the_same_rows_newest_first(self):
        first = self.get("limit=2&offset=0")
        second = self.get("limit=2&offset=2")
        self.assertEqual(first["total"], 4)
        self.assertEqual([e["action"] for e in first["entries"] + second["entries"]],
                         ["viewer.one", "viewer.two", "viewer_x.three", "other"])
        self.assertEqual(first["entries"][0]["detail"], {"k": 1})


if __name__ == "__main__":
    unittest.main()
