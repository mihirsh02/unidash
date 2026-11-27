"""Queries confined to the caller's servers on the way in (app/promscope.py).

The bypass this exists for: a viewer limited to one domain relabelled every
machine's series with one of their own server ids, and the old result filter
- which trusted that label - let them all through.
"""

from __future__ import annotations

import json
import os
import unittest
from pathlib import Path

from tests import _env

from app import promscope
from app.promscope import NOTHING, ScopeError, Scoper, UpstreamError, check, inject, matcher_value

M = 'server_id=~"a|b"'
FIXTURE = Path(__file__).parent / "fixtures" / "dashboard_queries.json"


class InjectTests(unittest.TestCase):
    def rewrite(self, expr):
        return inject(expr, "a|b")

    def test_a_bare_metric_gets_braces(self):
        self.assertEqual(self.rewrite("up"), "up{" + M + "}")

    def test_existing_matchers_are_kept_and_joined(self):
        self.assertEqual(self.rewrite('up{job="x"}'), 'up{' + M + ',job="x"}')

    def test_empty_braces_and_nameless_selectors(self):
        self.assertEqual(self.rewrite("up{}"), "up{" + M + "}")
        self.assertEqual(self.rewrite('{__name__=~".+"}'), "{" + M + ',__name__=~".+"}')

    def test_functions_and_aggregations_are_not_metrics(self):
        self.assertEqual(
            self.rewrite("sum by (server_id) (rate(cpu[5m]))"),
            "sum by (server_id) (rate(cpu{" + M + "}[5m]))",
        )
        self.assertEqual(self.rewrite("sum(up) by (job)"), "sum(up{" + M + "}) by (job)")

    def test_label_lists_are_not_metrics(self):
        out = self.rewrite("a / on(server_id) group_left(server_name) b")
        self.assertEqual(out, "a{" + M + "} / on(server_id) group_left(server_name) b{" + M + "}")
        self.assertEqual(self.rewrite("sum without (instance) (up)"), "sum without (instance) (up{" + M + "})")

    def test_strings_comments_and_keywords_are_left_alone(self):
        out = self.rewrite('label_replace(up, "dst", "$1", "src", "(.*)") # up{x="y"}')
        self.assertEqual(out, 'label_replace(up{' + M + '}, "dst", "$1", "src", "(.*)") # up{x="y"}')
        self.assertEqual(self.rewrite('up{a="}"}'), 'up{' + M + ',a="}"}')
        self.assertEqual(self.rewrite("up > bool 1 and on() vector(1)"), "up{" + M + "} > bool 1 and on() vector(1)")
        self.assertEqual(self.rewrite("x offset 5m"), "x{" + M + "} offset 5m")
        self.assertEqual(self.rewrite("x @ end()"), "x{" + M + "} @ end()")

    def test_numbers_are_not_metrics(self):
        self.assertEqual(self.rewrite("up * 1e+3 + 0x1F - Inf"), "up{" + M + "} * 1e+3 + 0x1F - Inf")

    def test_ranges_and_subqueries_are_copied(self):
        self.assertEqual(self.rewrite("max_over_time(up[1h:5m])"), "max_over_time(up{" + M + "}[1h:5m])")

    def test_broken_queries_are_refused_not_guessed(self):
        for bad in ('up{job="x"', 'up{job="x}', "rate(up[5m)"):
            with self.subTest(bad=bad), self.assertRaises(ScopeError):
                self.rewrite(bad)


class MatcherTests(unittest.TestCase):
    def test_ids_are_sorted_and_joined(self):
        self.assertEqual(matcher_value({"b2", "a1"}), "a1|b2")

    def test_no_servers_matches_nothing_not_everything(self):
        """`=~""` would match every series WITHOUT the label."""
        self.assertEqual(matcher_value(set()), NOTHING)

    def test_an_id_that_could_break_the_regex_is_refused(self):
        with self.assertRaises(ScopeError):
            matcher_value({'x"|.*'})


class CheckTests(unittest.TestCase):
    def sel(self, *matchers, kind="vectorSelector"):
        return {"type": kind, "matchers": [dict(zip(("name", "type", "value"), m, strict=True)) for m in matchers]}

    def test_every_selector_must_carry_the_matcher(self):
        good = self.sel(("server_id", "=~", "a|b"), ("__name__", "=", "up"))
        check({"type": "binaryExpr", "lhs": good, "rhs": self.sel(("server_id", "=~", "a|b"), kind="matrixSelector")}, "a|b")
        with self.assertRaises(ScopeError):
            check({"type": "binaryExpr", "lhs": good, "rhs": self.sel(("__name__", "=", "up"))}, "a|b")

    def test_a_different_matcher_on_the_same_label_does_not_count(self):
        with self.assertRaises(ScopeError):
            check(self.sel(("server_id", "=~", ".*")), "a|b")
        with self.assertRaises(ScopeError):
            check(self.sel(("server_id", "=", "a|b")), "a|b")


class ScoperTests(unittest.TestCase):
    def test_a_rewrite_is_parsed_once_then_remembered(self):
        seen = []

        def parse(expr):
            seen.append(expr)
            return _env.fake_prom_parse(expr)

        s = Scoper(parse)
        self.assertEqual(s.confine("up", {"a"}), 'up{server_id=~"a"}')
        s.confine("up", {"a"})
        self.assertEqual(len(seen), 1)

    def test_a_refusal_is_remembered_but_an_unreachable_prometheus_is_not(self):
        calls = []

        def unreachable(expr):
            calls.append(expr)
            # The parser raises UpstreamError for every transient failure; the
            # cache used to recognise one by its message prefix alone.
            raise UpstreamError("cannot reach Prometheus: down")

        s = Scoper(unreachable)
        for _ in range(2):
            with self.assertRaises(ScopeError):
                s.confine("up", {"a"})
        self.assertEqual(len(calls), 2, "a transient failure must not be cached")

    def test_signed_out_callers_may_not_copy_a_machine_naming_label(self):
        s = Scoper(_env.fake_prom_parse)
        with self.assertRaises(ScopeError):
            s.refuse_relabelling('label_replace(up, "a", "$1", "instance", "(.*)")', {"instance"})
        # The dashboard's own relabelling copies from "" and `device`.
        q = 'label_replace(temp, "kind", "cpu", "", "")'
        self.assertEqual(s.refuse_relabelling(q, {"instance"}), q)


@unittest.skipUnless(os.environ.get("UNIDASH_TEST_PROM_URL"), "set UNIDASH_TEST_PROM_URL to run against a real Prometheus parser")
class RealParserTests(unittest.TestCase):
    """Against Prometheus' own parser: every query the dashboard sends must
    still be accepted after confinement, and the known bypasses confined."""

    def setUp(self):
        self.scoper = Scoper(promscope.prometheus_parser(os.environ["UNIDASH_TEST_PROM_URL"].rstrip("/")))

    def test_every_dashboard_query_survives_confinement(self):
        refused = []
        for q in json.loads(FIXTURE.read_text(encoding="utf-8")):
            try:
                self.scoper.confine(q, {"a2c14319e7d0", "868aaf7614b3"})
            except ScopeError as err:
                refused.append((q[:120], str(err)))
        self.assertEqual(refused, [])

    def test_the_relabelling_bypass_is_confined(self):
        out = self.scoper.confine('label_replace(node_uname_info, "server_id", "mine", "", "")', {"mine"})
        self.assertIn('node_uname_info{server_id=~"mine"}', out)


if __name__ == "__main__":
    unittest.main()
