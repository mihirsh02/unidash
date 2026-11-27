"""PATCH name validation matches create: control characters are a 422, not a 500.

The create models ran names through text.clean_text; the update models did
not, so a NUL in a rename passed validation and failed later, inside the route,
when the full model was built.
"""

from __future__ import annotations

import unittest

from pydantic import ValidationError

from tests import _env  # noqa: F401

from app.domains import DomainUpdate
from app.models import ServerUpdate


class UpdateNameTests(unittest.TestCase):
    def test_a_nul_in_a_server_rename_is_refused_at_the_edge(self):
        with self.assertRaises(ValidationError):
            ServerUpdate(name="web\x00one")

    def test_a_nul_in_a_domain_rename_is_refused_at_the_edge(self):
        with self.assertRaises(ValidationError):
            DomainUpdate(name="lab\x00")

    def test_ordinary_renames_still_pass_and_are_trimmed(self):
        self.assertEqual(ServerUpdate(name="  web-01 ").name, "web-01")
        self.assertEqual(DomainUpdate(name=" Lab ").name, "Lab")
        self.assertIsNone(ServerUpdate().name)
        self.assertIsNone(DomainUpdate().name)

    def test_blank_is_still_refused_with_the_same_message(self):
        with self.assertRaises(ValidationError) as ctx:
            ServerUpdate(name="   ")
        self.assertIn("must not be blank", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
