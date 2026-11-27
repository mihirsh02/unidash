"""The one text rule.

`clean_text` is exercised indirectly too - every model validator calls it,
and the fuzz sweep in test_validation.py throws NUL bytes at the routes.
"""

from __future__ import annotations

import unittest

from tests import _env  # noqa: F401

from app.text import clean_text


class SingleLineTests(unittest.TestCase):
    def test_surrounding_whitespace_goes(self):
        self.assertEqual(clean_text("  Prod  "), "Prod")

    def test_blank_is_refused_by_name(self):
        with self.assertRaises(ValueError) as caught:
            clean_text("   ", field="name")
        self.assertIn("name", str(caught.exception))

    def test_a_nul_byte_is_named_in_the_message(self):
        # The one control character that is a crash rather than a nuisance:
        # psycopg raises DataError below every route, so it has to be refused
        # here or it surfaces as a 500 from a two-character name.
        with self.assertRaises(ValueError) as caught:
            clean_text("a\x00b")
        self.assertIn("NUL", str(caught.exception))

    def test_other_control_characters_are_reported_in_hex(self):
        with self.assertRaises(ValueError) as caught:
            clean_text("a\x07b")
        self.assertIn("0x07", str(caught.exception))

    def test_a_newline_is_not_allowed_in_a_single_line_field(self):
        with self.assertRaises(ValueError):
            clean_text("first\nsecond")

    def test_each_offender_is_named_once_and_in_order(self):
        with self.assertRaises(ValueError) as caught:
            clean_text("\x07a\x01b\x07")
        self.assertIn("0x01, 0x07", str(caught.exception))

    def test_ordinary_unicode_is_left_alone(self):
        # Category Cc is control characters, not "not ASCII". An accented
        # name is a name.
        self.assertEqual(clean_text("Zürich-Prod ☑"), "Zürich-Prod ☑")


if __name__ == "__main__":
    unittest.main()
