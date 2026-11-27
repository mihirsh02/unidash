"""tools/coverage_floor.py: floors that only rise, and stop at the target."""

from __future__ import annotations

import importlib.util
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("coverage_floor", ROOT / "tools" / "coverage_floor.py")
coverage_floor = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(coverage_floor)


class FloorTests(unittest.TestCase):
    def setUp(self):
        self.totals = Path(tempfile.mkdtemp())

    def measured(self, **areas):
        for area, value in areas.items():
            (self.totals / f"{area}.txt").write_text(f"{value}\n", encoding="utf-8")

    def test_a_total_under_its_floor_fails(self):
        self.measured(api=92.4)
        ok, lines, ups = coverage_floor.check({"target": 95, "api": 92.5}, self.totals)
        self.assertFalse(ok)
        self.assertIn("BELOW FLOOR", lines[0])
        self.assertEqual(ups, [])

    def test_a_risen_total_offers_the_floor_a_tenth_down(self):
        self.measured(api=93.27)
        ok, _, ups = coverage_floor.check({"target": 95, "api": 92.5}, self.totals)
        self.assertTrue(ok)
        self.assertEqual(ups, ["api=93.2"])

    def test_the_floor_stops_at_the_target(self):
        self.measured(api=99.1)
        ok, lines, ups = coverage_floor.check({"target": 95, "api": 94.0}, self.totals)
        self.assertTrue(ok)
        self.assertIn("at target", lines[0])
        self.assertEqual(ups, ["api=95"])
        self.assertEqual(coverage_floor.raised(95, 99.1, 95), 95)

    def test_a_floor_is_never_lowered(self):
        self.assertEqual(coverage_floor.raised(93.0, 91.0, 95), 93.0)

    def test_a_missing_total_fails_rather_than_passing_unmeasured(self):
        ok, lines, _ = coverage_floor.check({"target": 95, "frontend": 90}, self.totals)
        self.assertFalse(ok)
        self.assertIn("missing", lines[0])


if __name__ == "__main__":
    unittest.main()
