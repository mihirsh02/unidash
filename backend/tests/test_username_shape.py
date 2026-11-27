"""Accounts are named firstname.lastname, on create, rename and first setup."""

from __future__ import annotations

import unittest

from fastapi import HTTPException

from tests import REAL_USERNAME_SHAPE, _env  # noqa: F401
from app.api import accounts


class UsernameShapeTest(unittest.TestCase):
    def setUp(self):
        relaxed = accounts._USERNAME_SHAPE
        accounts._USERNAME_SHAPE = REAL_USERNAME_SHAPE
        self.addCleanup(setattr, accounts, "_USERNAME_SHAPE", relaxed)

    def test_firstname_dot_lastname_is_accepted_and_folded_to_lower_case(self):
        self.assertEqual(accounts._check_username("john.smith"), "john.smith")
        self.assertEqual(accounts._check_username(" Mihir.Sharma "), "mihir.sharma")
        self.assertEqual(accounts._check_username("anne-marie.smith"), "anne-marie.smith")

    def test_any_other_shape_is_refused(self):
        for bad in ("alice", "john.", ".smith", "john.smith.jr", "john_smith",
                    "john smith", "john.sm1th", "-john.smith", "john..smith", "jöhn.smith"):
            with self.subTest(bad=bad), self.assertRaises(HTTPException) as caught:
                accounts._check_username(bad)
            self.assertEqual(caught.exception.status_code, 422)
            self.assertIn("firstname.lastname", caught.exception.detail)


if __name__ == "__main__":
    unittest.main()
