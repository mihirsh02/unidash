"""The password policy, and the generator that has to satisfy it.

The table in CASES is shared with ``tests/password.test.js``. If you change one
copy without the other, one of the two suites fails - which is the whole point
of duplicating the rule in the browser at all.
"""

from __future__ import annotations

import unittest

from app import passwords


# (password, acceptable?, why it is in this table)
CASES = [
    ("Zq4!mWt8", True, "the minimum: eight characters, all four classes, no runs"),
    ("Tr0ub4dour&3", True, "long, mixed, no sequential run"),
    ("Nn9$vLtKrm", True, "a letter appearing twice in different cases is not a repeat run"),
    ("", False, "empty"),
    ("Aa1!", False, "too short"),
    ("alllowercase1!", False, "no upper case"),
    ("ALLUPPERCASE1!", False, "no lower case"),
    ("NoDigitsHere!!", False, "no number"),
    ("NoSpecials1234", False, "no special character, and a digit run"),
    ("Abc!2345xY", False, "'abc' walks the alphabet"),
    ("Zq4!mWt8123", False, "'123' walks the digits"),
    ("Qwe4!mWt8", False, "'qwe' walks the top keyboard row"),
    ("Asd4!mWt8", False, "'asd' walks the home row"),
    ("Zxc4!mWt8", False, "'zxc' walks the bottom row"),
    ("Cba4!mWt8", False, "backwards along the alphabet counts too"),
    ("Zq4!mWt321", False, "backwards along the digits counts too"),
    ("Aaa4!mWt8", False, "the same character three times"),
    ("asd@1234", False, "the development password this policy was written to reject"),
]


class PolicyTable(unittest.TestCase):
    def test_table(self):
        for password, acceptable, why in CASES:
            with self.subTest(password=password, why=why):
                self.assertEqual(
                    passwords.is_acceptable(password),
                    acceptable,
                    f"{password!r} should be {'accepted' if acceptable else 'refused'} "
                    f"because {why}; problems were {passwords.problems(password)}",
                )


class WhatItReports(unittest.TestCase):
    def test_every_failure_at_once(self):
        """Not just the first: fixing one thing at a time is what breeds 'Pa55word!'."""
        found = passwords.problems("abc")
        self.assertGreaterEqual(len(found), 3)
        self.assertTrue(any("at least" in p for p in found), found)
        self.assertTrue(any("upper" in p for p in found), found)
        self.assertTrue(any("special" in p for p in found), found)

    def test_check_raises_with_every_reason(self):
        with self.assertRaises(ValueError) as caught:
            passwords.check("abc")
        message = str(caught.exception)
        self.assertTrue(message.startswith("password "), message)
        self.assertIn("upper", message)

    def test_check_returns_what_it_was_given(self):
        self.assertEqual(passwords.check("Zq4!mWt8"), "Zq4!mWt8")


class Runs(unittest.TestCase):
    def test_case_insensitive(self):
        self.assertEqual(passwords.find_run("xxAbCyy"), "abc")

    def test_two_in_a_row_is_allowed(self):
        """The rule is *more than* two, so a pair must not trip it."""
        self.assertIsNone(passwords.find_run("Zq4!mWab"))
        self.assertIsNone(passwords.find_repeat("Zq4!mWtt"))

    def test_a_run_needs_three_characters_to_exist(self):
        self.assertIsNone(passwords.find_run("ab"))
        self.assertIsNone(passwords.find_run("12"))

    def test_repeat_reports_what_it_found(self):
        self.assertEqual(passwords.find_repeat("Zq4!mWttt"), "ttt")


class Normalisation(unittest.TestCase):
    def test_a_full_width_digit_counts_as_a_digit(self):
        """Judged as displayed, so it cannot pass here and fail on another box."""
        self.assertTrue("１".isdigit())
        self.assertNotIn("needs a number", passwords.problems("Abcdefg１!"))


class OneSourceOfTruth(unittest.TestCase):
    def test_the_api_advertises_the_policy_minimum(self):
        from app import auth

        self.assertEqual(auth.MIN_PASSWORD_LENGTH, passwords.MIN_LENGTH)


if __name__ == "__main__":
    unittest.main()
