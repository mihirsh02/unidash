"""The stores are built at start-up, not at import (app/api/deps.py).

ServerStore's constructor creates the data directory and rewrites Prometheus'
file_sd document, and it used to run the moment anything imported app.main.
These pin the stand-in that defers it: nothing is built by an import, the
first use or startup() builds it once, and a patch on `main.store` still lands
on the real store and comes off again - which the rest of the suite relies on.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests import _env

from app import main
from app.api import deps
from app.store import ServerStore

BACKEND = Path(__file__).resolve().parents[1]


class _Thing:
    def __init__(self):
        self.value = 1

    def hello(self):
        return "hello"


class DeferredTests(unittest.TestCase):
    def test_built_once_on_first_use(self):
        made = []
        d = deps._Deferred(lambda: made.append(1) or _Thing())
        self.assertEqual(made, [], "not built by being declared")
        self.assertEqual(d.hello(), "hello")
        self.assertEqual(d.value, 1)
        self.assertEqual(made, [1], "built once")

    def test_attribute_writes_and_deletes_reach_the_real_object(self):
        d = deps._Deferred(_Thing)
        d.value = 5
        self.assertEqual(d._deferred_build().value, 5)
        del d.value
        self.assertFalse(hasattr(d._deferred_build(), "value"))

    def test_a_patch_lands_on_the_real_object_and_comes_off(self):
        d = deps._Deferred(_Thing)
        with mock.patch.object(d, "hello", return_value="patched"):
            self.assertEqual(d.hello(), "patched")
            self.assertEqual(d._deferred_build().hello(), "patched")
        self.assertEqual(d.hello(), "hello")
        self.assertNotIn("hello", vars(d._deferred_build()), "nothing left behind")
        with mock.patch.object(d, "value", 9):
            self.assertEqual(d.value, 9)
        self.assertEqual(d.value, 1, "an instance attribute is put back, not deleted")

    def test_main_store_is_the_route_store(self):
        self.assertIs(main.store, deps.store)
        self.assertIs(deps.get_store(), main.store)
        self.assertIsInstance(main.store._deferred_build(), ServerStore)


class NothingAtImportTests(unittest.TestCase):
    def test_importing_the_app_builds_nothing_and_startup_does(self):
        data = Path(tempfile.mkdtemp(prefix="unidash-import-", dir=_env.TMP))
        targets = data / "targets" / "servers.json"
        script = (
            "import json\n"
            "from pathlib import Path\n"
            "from app import main\n"
            f"targets = Path({str(targets)!r})\n"
            "before = {'built': main.store._deferred_built, 'targets': targets.exists()}\n"
            "main.build_stores()\n"
            "after = {'built': main.store._deferred_built, 'targets': targets.exists()}\n"
            "print(json.dumps({'before': before, 'after': after}))\n"
        )
        env = dict(os.environ)
        env.update({"UNIDASH_DATA_DIR": str(data), "UNIDASH_TARGETS_FILE": str(targets)})
        done = subprocess.run(  # noqa: S603 - our own interpreter, our own script
            [sys.executable, "-c", script], cwd=BACKEND, env=env,
            capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        result = json.loads(done.stdout.strip().splitlines()[-1])
        self.assertEqual(result["before"], {"built": False, "targets": False})
        self.assertEqual(result["after"], {"built": True, "targets": True})


if __name__ == "__main__":
    unittest.main()
