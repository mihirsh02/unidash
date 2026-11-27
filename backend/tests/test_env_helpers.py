"""Configuration parsing: typed env helpers and the .env.local reader."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from tests import _env

import app


class EnvHelperTests(unittest.TestCase):
    def setUp(self):
        self._saved = dict(os.environ)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._saved)

    def test_env_int_default_and_value(self):
        os.environ.pop("UNIDASH_T_INT", None)
        self.assertEqual(app.env_int("UNIDASH_T_INT", 7), 7)
        os.environ["UNIDASH_T_INT"] = " 42 "
        self.assertEqual(app.env_int("UNIDASH_T_INT", 7), 42)
        os.environ["UNIDASH_T_INT"] = ""
        self.assertEqual(app.env_int("UNIDASH_T_INT", 7), 7)

    def test_env_int_bad_value_is_system_exit_with_one_line(self):
        os.environ["UNIDASH_T_INT"] = "abc"
        with self.assertRaises(SystemExit) as ctx:
            app.env_int("UNIDASH_T_INT", 1)
        self.assertEqual(str(ctx.exception), "UNIDASH_T_INT must be a whole number, got 'abc'")

    def test_env_float(self):
        os.environ["UNIDASH_T_F"] = "1.5"
        self.assertEqual(app.env_float("UNIDASH_T_F", 0.0), 1.5)
        os.environ["UNIDASH_T_F"] = "nope"
        with self.assertRaises(SystemExit):
            app.env_float("UNIDASH_T_F", 0.0)
        os.environ["UNIDASH_T_F"] = "nan"
        with self.assertRaises(SystemExit):
            app.env_float("UNIDASH_T_F", 0.0)

    def test_env_bool(self):
        os.environ.pop("UNIDASH_T_B", None)
        self.assertFalse(app.env_bool("UNIDASH_T_B"))
        self.assertTrue(app.env_bool("UNIDASH_T_B", True))
        for truthy in ("1", "true", "YES", " On "):
            os.environ["UNIDASH_T_B"] = truthy
            self.assertTrue(app.env_bool("UNIDASH_T_B"), truthy)
        for falsy in ("0", "false", "no", "off", ""):
            os.environ["UNIDASH_T_B"] = falsy
            self.assertFalse(app.env_bool("UNIDASH_T_B", True), repr(falsy))
        os.environ["UNIDASH_T_B"] = "ture"
        with self.assertRaises(SystemExit) as ctx:
            app.env_bool("UNIDASH_T_B")
        self.assertIn("UNIDASH_T_B", str(ctx.exception))


class EnvFileTests(unittest.TestCase):
    def setUp(self):
        self._saved = dict(os.environ)
        for key in list(os.environ):
            if key.startswith("T_ENVFILE_"):
                del os.environ[key]

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._saved)

    def _load(self, text: str) -> None:
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False, dir=_env.TMP, encoding="utf-8") as fh:
            fh.write(text)
        app._load_env_file(Path(fh.name))

    def test_parsing(self):
        os.environ["T_ENVFILE_PRESET"] = "from-shell"
        self._load(
            "# a comment\n"
            "\n"
            "T_ENVFILE_PLAIN=value\n"
            "export T_ENVFILE_EXPORTED=exported\n"
            "T_ENVFILE_DQ=\"pbkdf2$600000$ab # not a comment\"\n"
            "T_ENVFILE_SQ='single quoted'\n"
            "T_ENVFILE_MISMATCH=\"keep'\n"
            "T_ENVFILE_COMMENTED=600  # ten minutes\n"
            "T_ENVFILE_HASH=a#b\n"
            "T_ENVFILE_PRESET=from-file\n"
            "T_ENVFILE_EQUALS=a=b=c\n"
            "not a key value line\n"
        )
        self.assertEqual(os.environ["T_ENVFILE_PLAIN"], "value")
        self.assertEqual(os.environ["T_ENVFILE_EXPORTED"], "exported")
        self.assertEqual(os.environ["T_ENVFILE_DQ"], "pbkdf2$600000$ab # not a comment")
        self.assertEqual(os.environ["T_ENVFILE_SQ"], "single quoted")
        self.assertEqual(os.environ["T_ENVFILE_MISMATCH"], "\"keep'")
        self.assertEqual(os.environ["T_ENVFILE_COMMENTED"], "600")
        self.assertEqual(os.environ["T_ENVFILE_HASH"], "a#b")
        self.assertEqual(os.environ["T_ENVFILE_PRESET"], "from-shell", "the process environment wins")
        self.assertEqual(os.environ["T_ENVFILE_EQUALS"], "a=b=c")

    def test_missing_file_is_fine(self):
        app._load_env_file(_env.TMP / "does-not-exist.env")


if __name__ == "__main__":
    unittest.main()
