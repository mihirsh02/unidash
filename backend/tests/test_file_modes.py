"""Who can read what the API writes.

The targets file must be readable by Prometheus, which in a container runs as
a different user from the API. Every other document this service writes - the
inventory, the account mirror with its password hashes - must stay owner-only.
Both were true on Windows by accident (no POSIX modes to get wrong); the first
run of the container stack showed the first was false everywhere else.

The mode checks need POSIX permissions and are skipped on Windows. The
pass-through test runs everywhere, so the suite on this workstation still
catches a writer that stops asking for the right mode.
"""

from __future__ import annotations

import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests import _env  # noqa: F401
from tests._helpers import fresh_store

from app import store as store_mod
from app import store_docs
from app.models import OSKind, Server

POSIX = os.name == "posix"


def _mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


class TargetsModeTests(unittest.TestCase):
    def test_the_targets_writer_asks_for_a_world_readable_file(self):
        """Runs on every OS: the writer must request TARGETS_MODE."""
        st = fresh_store()
        calls = []
        real = store_mod.atomic_write

        def spy(path, content, mode=None):
            calls.append((Path(path).resolve(), mode))
            return real(path, content, mode=mode)

        with mock.patch.object(store_mod, "atomic_write", side_effect=spy):
            st.add(Server(name="mode-probe", addresses=["10.98.0.1"], os=OSKind.linux))
        # Full paths, not names: the inventory and the targets file are BOTH
        # called servers.json, one directory apart.
        # Prometheus reads two documents here: the fleet's and the database
        # exporters' (databases.json), both world-readable for that reason.
        read_by_prometheus = {st.targets_file.resolve(), st.databases_file.resolve()}
        for target in read_by_prometheus:
            targets = [m for path, m in calls if path == target]
            self.assertEqual(targets, [store_mod.TARGETS_MODE], calls)
        # And the inventory itself did NOT ask to be widened.
        others = [m for path, m in calls if path not in read_by_prometheus]
        self.assertTrue(others, "expected the inventory to be written too")
        self.assertTrue(all(m is None for m in others), calls)

    @unittest.skipUnless(POSIX, "POSIX file modes")
    def test_the_targets_file_is_readable_by_others(self):
        st = fresh_store()
        st.add(Server(name="mode-probe", addresses=["10.98.0.2"], os=OSKind.linux))
        self.assertEqual(_mode(st.targets_file), 0o644)

    @unittest.skipUnless(POSIX, "POSIX file modes")
    def test_everything_else_stays_owner_only(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "secret.json"
            store_mod.atomic_write(path, "{}")
            self.assertEqual(_mode(path), 0o600)

    def test_a_mode_is_applied_before_the_rename(self):
        """The file must never sit at its final path with the wrong mode."""
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "t.json"
            order = []
            real_chmod, real_replace = os.chmod, os.replace
            with mock.patch.object(store_docs.os, "chmod",
                                   side_effect=lambda p, m: (order.append("chmod"), real_chmod(p, m))[1]), \
                 mock.patch.object(store_docs.os, "replace",
                                   side_effect=lambda a, b: (order.append("replace"), real_replace(a, b))[1]):
                store_mod.atomic_write(path, "[]", mode=0o644)
            self.assertEqual(order, ["chmod", "replace"])
            self.assertEqual(path.read_text(encoding="utf-8"), "[]")


if __name__ == "__main__":
    unittest.main()
