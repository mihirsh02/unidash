"""The settings registry must not drift from the code that reads the settings.

app/settings.py describes every environment variable the service understands,
and nothing enforces that by construction - each module still reads its own.
So it is enforced here: walk the source for UNIDASH_* and fail if the registry
and the code disagree in either direction.

Without this the registry rots into a lie, and a lie about configuration is
worse than no registry at all: the unknown-variable check would start flagging
real settings as typos.
"""

from __future__ import annotations

import os
import re
import unittest
from pathlib import Path

from tests import _env  # noqa: F401

from app import settings

APP_DIR = Path(__file__).resolve().parent.parent / "app"

#: Read by the env-file loader itself, before the registry can exist.
EXEMPT = set()


def _names_in_source(*dirs: Path) -> set[str]:
    found: set[str] = set()
    for d in dirs:
        if not d.is_dir():
            continue
        for path in d.rglob("*.py"):
            if "__pycache__" in path.parts:
                continue
            text = path.read_text(encoding="utf-8")
            for m in re.finditer(r'"(UNIDASH_[A-Z0-9_]+)"', text):
                found.add(m.group(1))
    return found


class RegistryTests(unittest.TestCase):
    def test_every_setting_in_the_code_is_registered(self):
        in_code = _names_in_source(APP_DIR) - EXEMPT
        # app/settings.py names them all itself; do not count that as usage.
        registered = set(settings.BY_NAME)
        missing = sorted(in_code - registered)
        self.assertEqual(
            missing, [], f"read by the code but not in app/settings.py: {missing}"
        )

    def test_every_registered_setting_is_read_somewhere(self):
        in_code = _names_in_source(APP_DIR)
        stale = sorted(n for n in settings.BY_NAME if n not in in_code)
        self.assertEqual(
            stale, [], f"in app/settings.py but nothing reads them: {stale}"
        )

    def test_no_duplicate_names(self):
        names = [s.name for s in settings.REGISTRY]
        self.assertEqual(len(names), len(set(names)))

    def test_every_setting_has_help(self):
        for s in settings.REGISTRY:
            self.assertTrue(s.help.strip(), s.name)


class TunableTests(unittest.TestCase):
    """The timeouts and delays that were module constants are settings now,
    registered with the value the constant had - so an install that sets
    nothing runs exactly as before."""

    TUNABLES = {
        "UNIDASH_DB_STATEMENT_TIMEOUT_MS": ("app.db", "STATEMENT_TIMEOUT_MS", 5000),
        "UNIDASH_DB_LOCK_TIMEOUT_MS": ("app.db", "LOCK_TIMEOUT_MS", 2000),
        "UNIDASH_THROTTLE_BASE_DELAY": ("app.auth.throttle", "THROTTLE_BASE_DELAY", 2.0),
        "UNIDASH_THROTTLE_MAX_DELAY": ("app.auth.throttle", "THROTTLE_MAX_DELAY", 60.0),
        "UNIDASH_RECOVERY_CHECK_SECONDS": ("app.main", "RECOVERY_CHECK_SECONDS", 5.0),
    }

    def test_each_is_registered_with_the_old_constant_as_its_default(self):
        import importlib

        for name, (module, attr, old) in self.TUNABLES.items():
            with self.subTest(name=name):
                setting = settings.BY_NAME[name]
                self.assertEqual(float(setting.default), old)
                self.assertEqual(getattr(importlib.import_module(module), attr), old)
        self.assertEqual(settings.BY_NAME["UNIDASH_PROM_BATCH_DEADLINE"].default, "10.0")

    def test_each_is_read_from_the_environment(self):
        import subprocess
        import sys

        env = dict(os.environ)
        env.update({"UNIDASH_DB_STATEMENT_TIMEOUT_MS": "1234", "UNIDASH_DB_LOCK_TIMEOUT_MS": "567",
                    "UNIDASH_THROTTLE_BASE_DELAY": "0.5", "UNIDASH_THROTTLE_MAX_DELAY": "9"})
        script = (
            "from app import db\n"
            "from app.auth import throttle\n"
            "print(db.STATEMENT_TIMEOUT_MS, db.LOCK_TIMEOUT_MS, throttle.THROTTLE_BASE_DELAY,"
            " throttle.THROTTLE_MAX_DELAY, db.Database('postgresql://u:p@h/d').connect_params()['options'])\n"
        )
        done = subprocess.run(  # noqa: S603 - our own interpreter, our own script
            [sys.executable, "-c", script], cwd=APP_DIR.parent, env=env,
            capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        out = done.stdout.strip().splitlines()[-1]
        self.assertTrue(out.startswith("1234 567 0.5 9.0 "), out)
        self.assertIn("statement_timeout=1234", out)
        self.assertIn("lock_timeout=567", out)


class RedactionTests(unittest.TestCase):
    def test_a_secret_never_appears_in_full(self):
        s = settings.BY_NAME["UNIDASH_SECRET_KEY"]
        value = "super-secret-value-nobody-should-see"
        shown = settings.redact(s, value)
        self.assertNotIn(value, shown)
        self.assertIn("ends ", shown)

    def test_a_short_secret_reveals_nothing(self):
        s = settings.BY_NAME["UNIDASH_SECRET_KEY"]
        self.assertEqual(settings.redact(s, "abc"), "<set>")

    def test_a_non_secret_is_shown_as_is(self):
        s = settings.BY_NAME["UNIDASH_PROM_URL"]
        self.assertEqual(settings.redact(s, "http://x:9090"), "http://x:9090")


class ProblemTests(unittest.TestCase):
    def setUp(self):
        self._saved = dict(os.environ)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._saved)

    def test_a_typo_is_reported(self):
        os.environ["UNIDASH_SECRET_KY"] = "x"
        names = [p.name for p in settings.problems()]
        self.assertIn("UNIDASH_SECRET_KY", names)

    def test_a_wildcard_cors_origin_is_an_error(self):
        os.environ["UNIDASH_CORS_ORIGINS"] = "*"
        bad = [p for p in settings.problems() if p.name == "UNIDASH_CORS_ORIGINS"]
        self.assertEqual([p.level for p in bad], ["error"])

    def test_a_short_token_is_reported(self):
        os.environ["UNIDASH_ENROLL_TOKEN"] = "short"
        bad = [p for p in settings.problems() if p.name == "UNIDASH_ENROLL_TOKEN"]
        self.assertTrue(bad)

    def test_a_bad_log_level_is_reported(self):
        os.environ["UNIDASH_LOG_LEVEL"] = "chatty"
        bad = [p for p in settings.problems() if p.name == "UNIDASH_LOG_LEVEL"]
        self.assertTrue(bad)

    def test_anonymous_writes_with_users_is_reported(self):
        os.environ["UNIDASH_ALLOW_ANONYMOUS_WRITES"] = "1"
        bad = [
            p for p in settings.problems(users_configured=True)
            if p.name == "UNIDASH_ALLOW_ANONYMOUS_WRITES"
        ]
        self.assertTrue(bad)

    def test_a_clean_configuration_has_no_errors(self):
        for name in list(os.environ):
            if name.startswith("UNIDASH_"):
                del os.environ[name]
        self.assertEqual([p for p in settings.problems() if p.level == "error"], [])


if __name__ == "__main__":
    unittest.main()
