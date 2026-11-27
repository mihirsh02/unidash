"""Talking to Prometheus and Alertmanager, against a real HTTP server.

test_prom_scope.py covers who may read what, with the fetch replaced. This
covers the fetch: what these functions do with a slow server, a refused
connection, a 400 that carries an explanation, and a 500 that does not.

Against a thread in this process serving real responses on loopback, because
the contract being tested is about urllib's behaviour - which exception a
refused connection raises, and the fact that an HTTPError still has a readable
body. A mocked urlopen asserts that this code handles what the test author
believed urllib does.

The contract itself is one sentence, and it is why none of these raise: every
one of them returns Prometheus' own envelope, `{"status": ..., "data": ...}`,
whatever happened - so the browser's normaliser needs no second code path for
a failure, and a panel can show "Prometheus is unreachable" in the same place
it would have shown a number.
"""

from __future__ import annotations

import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock
from urllib.parse import parse_qs, urlparse

from tests import _env

from app import prom

#: What the fake server should do next. A dict rather than a subclass per case
#: because BaseHTTPRequestHandler is instantiated per request.
SCRIPT: dict = {}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # the test output is not a web server log

    def do_GET(self):
        parsed = urlparse(self.path)
        SCRIPT.setdefault("seen", []).append((parsed.path, parse_qs(parsed.query)))
        status, body = SCRIPT.get("reply", (200, {"status": "success", "data": {}}))
        if callable(status):
            status, body = status(parsed)
        payload = body if isinstance(body, (bytes, str)) else json.dumps(body)
        if isinstance(payload, str):
            payload = payload.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


class ServerTestCase(unittest.TestCase):
    """A fake Prometheus on loopback, pointed at by PROM_URL."""

    def setUp(self):
        SCRIPT.clear()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        patched = mock.patch.multiple(prom, PROM_URL=self.url, ALERTMANAGER_URL=self.url)
        patched.start()
        self.addCleanup(patched.stop)
        prom._ready_cache["at"] = 0.0

    def reply(self, status, body):
        SCRIPT["reply"] = (status, body)

    def seen(self):
        return SCRIPT.get("seen", [])



#: A port on loopback that nothing is listening on: refused immediately.
def refused_url() -> str:
    import socket

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    # A released port, at an address that fails at once everywhere - see
    # _env.DEAD_HOST.
    return f"http://{_env.DEAD_HOST}:{port}"


class ReadyTests(ServerTestCase):
    def test_a_healthy_prometheus_is_ready(self):
        self.reply(200, b"Prometheus Server is Ready.")
        self.assertTrue(prom.ready(cached=False))
        self.assertEqual(self.seen()[0][0], "/-/ready")

    def test_a_prometheus_that_is_still_starting_is_not_ready(self):
        # 503 while it replays its WAL. Answering "ready" then would call a
        # dashboard with no data behind it connected.
        self.reply(503, b"Starting up...")
        self.assertFalse(prom.ready(cached=False))

    def test_an_unreachable_prometheus_is_not_ready_rather_than_an_error(self):
        with mock.patch.object(prom, "PROM_URL", refused_url()):
            self.assertFalse(prom.ready(cached=False))

    def test_a_nonsense_url_is_not_ready_rather_than_an_error(self):
        # A misconfigured UNIDASH_PROM_URL must degrade the badge, not stop
        # /api/health from answering at all.
        with mock.patch.object(prom, "PROM_URL", "not a url"):
            self.assertFalse(prom.ready(cached=False))

    def test_the_answer_is_cached_so_a_page_does_not_probe_once_per_panel(self):
        self.reply(200, b"ready")
        self.assertTrue(prom.ready())
        before = len(self.seen())
        for _ in range(5):
            prom.ready()
        self.assertEqual(len(self.seen()), before, "the cache was not used")

    def test_the_cache_can_be_bypassed(self):
        self.reply(200, b"ready")
        prom.ready()
        before = len(self.seen())
        prom.ready(cached=False)
        self.assertEqual(len(self.seen()), before + 1)


class InstantQueryTests(ServerTestCase):
    def test_a_successful_query_comes_back_as_prometheus_sent_it(self):
        envelope = {"status": "success",
                    "data": {"resultType": "vector",
                             "result": [{"metric": {"job": "node"}, "value": [1, "1"]}]}}
        self.reply(200, envelope)
        self.assertEqual(prom._one("up", None), envelope)

    def test_the_expression_and_an_evaluation_time_are_sent(self):
        self.reply(200, {"status": "success", "data": {}})
        prom._one("up{job='node'}", 1700000000.0)
        path, params = self.seen()[0]
        self.assertEqual(path, "/api/v1/query")
        self.assertEqual(params["query"], ["up{job='node'}"])
        self.assertEqual(params["time"], ["1700000000.0"])

    def test_no_time_means_now_and_the_parameter_is_left_out(self):
        self.reply(200, {"status": "success", "data": {}})
        prom._one("up", None)
        self.assertNotIn("time", self.seen()[0][1])

    def test_a_bad_query_keeps_prometheus_own_explanation(self):
        """A bare "400" does not tell an operator that they wrote `rate()`
        without a range selector. Prometheus' body does."""
        self.reply(400, {"status": "error", "errorType": "bad_data",
                         "error": "invalid parameter \"query\": unexpected end of input"})
        answer = prom._one("rate(", None)
        self.assertEqual(answer["status"], "error")
        self.assertIn("unexpected end of input", answer["error"])

    def test_an_error_page_that_is_not_json_still_becomes_an_envelope(self):
        # A reverse proxy in front of Prometheus answering with HTML, say.
        self.reply(502, b"<html><body>Bad Gateway</body></html>")
        answer = prom._one("up", None)
        self.assertEqual(answer["status"], "error")
        self.assertIn("502", answer["error"])

    def test_an_unreachable_prometheus_becomes_an_envelope_too(self):
        with mock.patch.object(prom, "PROM_URL", refused_url()):
            answer = prom._one("up", None)
        self.assertEqual(answer["status"], "error")
        self.assertIn("cannot reach Prometheus", answer["error"])

    def test_the_in_process_entry_point_gives_the_same_shape(self):
        # reconcile.py asks questions with no browser in the loop, and parses
        # the answer the same way the route's caller does.
        self.reply(200, {"status": "success", "data": {"result": []}})
        self.assertEqual(prom.query("up"), {"status": "success", "data": {"result": []}})


class ProxyTests(ServerTestCase):
    def test_a_path_and_parameters_are_passed_through(self):
        self.reply(200, {"status": "success", "data": {"result": []}})
        prom._proxy("/api/v1/query_range", {"query": "up", "start": 1, "end": 2, "step": "60s"})
        path, params = self.seen()[0]
        self.assertEqual(path, "/api/v1/query_range")
        self.assertEqual(params["step"], ["60s"])

    def test_an_http_error_keeps_the_body(self):
        self.reply(422, {"status": "error", "error": "step is too small"})
        self.assertIn("step is too small", prom._proxy("/api/v1/query_range", {})["error"])

    def test_an_http_error_with_no_json_becomes_a_status_envelope(self):
        self.reply(500, b"internal error")
        answer = prom._proxy("/api/v1/query_range", {})
        self.assertEqual(answer["status"], "error")
        self.assertIn("500", answer["error"])

    def test_an_unreachable_server_becomes_an_envelope(self):
        with mock.patch.object(prom, "PROM_URL", refused_url()):
            answer = prom._proxy("/api/v1/targets", {})
        self.assertEqual(answer["status"], "error")
        self.assertIn("cannot reach Prometheus", answer["error"])


class AlertmanagerTests(ServerTestCase):
    """The one place that is allowed to fail loudly."""

    def test_an_unreachable_alertmanager_is_a_502(self):
        """Unlike the Prometheus routes: there is no envelope to degrade
        into here, and a silent empty list would read as "no alerts" - the
        one answer that must never be wrong by accident."""
        from fastapi import HTTPException

        with mock.patch.object(prom, "ALERTMANAGER_URL", refused_url()):
            with self.assertRaises(HTTPException) as caught:
                prom.alerts(principal=None)
        self.assertEqual(caught.exception.status_code, 502)
        self.assertIn("cannot reach Alertmanager", caught.exception.detail)

    def test_the_active_silenced_and_inhibited_alerts_are_all_asked_for(self):
        self.reply(200, [])
        prom.alerts(principal=None)
        params = self.seen()[0][1]
        self.assertEqual(params["active"], ["true"])
        self.assertEqual(params["silenced"], ["true"])
        self.assertEqual(params["inhibited"], ["true"])

    def test_an_answer_that_is_not_a_list_is_passed_through_untouched(self):
        # Alertmanager answers v2 with a list; anything else is a version or
        # a proxy this code does not understand, and mangling it would hide
        # what actually came back.
        self.reply(200, {"status": "error"})
        self.assertEqual(prom.alerts(principal=None), {"status": "error"})


class DurationTests(unittest.TestCase):
    """Prometheus' own duration grammar, for the step of a range query."""

    def test_the_units_it_understands(self):
        self.assertEqual(prom.step_seconds("30s"), 30)
        self.assertEqual(prom.step_seconds("5m"), 300)
        self.assertEqual(prom.step_seconds("2h"), 7200)
        self.assertEqual(prom.step_seconds("1d"), 86400)

    def test_compound_durations_add_up(self):
        self.assertEqual(prom.step_seconds("1h30m"), 5400)

    def test_a_step_of_zero_is_refused(self):
        # It would be a division by zero in the point-count guard, and an
        # infinite series to Prometheus.
        with self.assertRaises(ValueError):
            prom.step_seconds("0s")

    def test_a_bare_number_is_seconds_the_way_prometheus_reads_it(self):
        self.assertEqual(prom.step_seconds("60"), 60.0)
        self.assertEqual(prom.step_seconds("1.5"), 1.5)

    def test_a_bare_zero_is_still_refused(self):
        # Returning it unchecked let step=0 through, and the guard that calls
        # this divides a span by it.
        for step in ("0", "-30", "0.0"):
            with self.assertRaises(ValueError):
                prom.step_seconds(step)

    def test_an_empty_step_says_one_is_required(self):
        with self.assertRaises(ValueError) as caught:
            prom.step_seconds("")
        self.assertIn("required", str(caught.exception))

    def test_case_and_surrounding_space_do_not_matter(self):
        self.assertEqual(prom.step_seconds("  5M  "), 300)

    def test_a_unit_prometheus_does_not_have_is_refused(self):
        for step in ("5x", "1 minute", "s"):
            with self.assertRaises(ValueError):
                prom.step_seconds(step)


class GuardTests(unittest.TestCase):
    """The bounds that stop one question costing the whole browser tab."""

    def assert_refused(self, call, *, contains):
        from fastapi import HTTPException

        with self.assertRaises(HTTPException) as caught:
            call()
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn(contains, caught.exception.detail)
        return caught.exception

    def test_a_sensible_range_passes(self):
        prom.guard_range(0, 3600, "60s")

    def test_a_range_longer_than_the_limit_is_refused(self):
        self.assert_refused(lambda: prom.guard_range(0, prom.MAX_RANGE_SECONDS + 1, "60s"),
                            contains="at most")

    def test_an_unparseable_step_is_a_400_and_not_a_500(self):
        self.assert_refused(lambda: prom.guard_range(0, 3600, "soon"),
                            contains="not a duration")

    def test_too_many_points_is_refused_with_what_to_do_about_it(self):
        error = self.assert_refused(lambda: prom.guard_range(0, 86400, "1s"),
                                    contains="points per series")
        self.assertIn("longer step", error.detail)

    def test_an_answer_with_too_many_series_is_refused(self):
        payload = {"data": {"result": [{"metric": {}} for _ in range(int(prom.MAX_SERIES) + 1)]}}
        self.assert_refused(lambda: prom.guard_size(payload), contains="narrow it")

    def test_an_answer_within_the_limit_passes_straight_through(self):
        payload = {"data": {"result": [{"metric": {}}]}}
        self.assertIs(prom.guard_size(payload), payload)

    def test_a_shape_with_no_result_list_is_not_second_guessed(self):
        # An error envelope has no `result`, and it has to reach the caller.
        for payload in ({"status": "error", "error": "boom"}, {"data": None}, [], None):
            self.assertIs(prom.guard_size(payload), payload)



class ScopeCacheTests(ServerTestCase):
    """Only a verdict on the QUERY is remembered. A Prometheus replaying its
    WAL answers 503 for minutes; that used to be cached as a refusal, and
    viewers saw "HTTP 503" on those queries until the API was restarted."""

    def _scoper(self):
        from app import promscope

        return promscope.Scoper(promscope.prometheus_parser(self.url))

    def test_a_503_is_not_cached(self):
        from app import promscope

        self.reply(503, b"Service Unavailable")
        scoper = self._scoper()
        for _ in range(2):
            with self.assertRaises(promscope.UpstreamError) as caught:
                scoper.confine("up", {"a"})
        self.assertIn("503", str(caught.exception))
        self.assertEqual(len(self.seen()), 2, "a transient failure was served from the cache")
        # ...and once Prometheus is back, the same query simply works.
        self.reply(200, {"status": "success", "data": {"type": "vectorSelector", "matchers": [
            {"name": "server_id", "type": "=~", "value": "a"}]}})
        self.assertEqual(scoper.confine("up", {"a"}), 'up{server_id=~"a"}')

    def test_a_503_with_a_json_body_is_not_cached_either(self):
        from app import promscope

        self.reply(503, {"status": "error", "error": "TSDB not ready"})
        scoper = self._scoper()
        for _ in range(2):
            with self.assertRaises(promscope.UpstreamError):
                scoper.confine("up", {"a"})
        self.assertEqual(len(self.seen()), 2)

    def test_a_non_json_success_is_not_cached(self):
        from app import promscope

        self.reply(200, b"<html>captive portal</html>")
        scoper = self._scoper()
        for _ in range(2):
            with self.assertRaises(promscope.UpstreamError):
                scoper.confine("up", {"a"})
        self.assertEqual(len(self.seen()), 2)

    def test_a_parse_error_is_cached(self):
        from app import promscope

        self.reply(400, {"status": "error", "errorType": "bad_data", "error": "unexpected end of input"})
        scoper = self._scoper()
        for _ in range(2):
            with self.assertRaises(promscope.ScopeError) as caught:
                scoper.confine("rate(", {"a"})
            self.assertNotIsInstance(caught.exception, promscope.UpstreamError)
        self.assertEqual(len(self.seen()), 1, "the same bad query was parsed twice")

    def test_a_400_that_is_not_prometheus_talking_is_not_cached(self):
        from app import promscope

        self.reply(400, b"<html>Bad Request</html>")
        scoper = self._scoper()
        for _ in range(2):
            with self.assertRaises(promscope.UpstreamError):
                scoper.confine("up", {"a"})
        self.assertEqual(len(self.seen()), 2)


class UpstreamNotJSONTests(ServerTestCase):
    """A proxy answering in Prometheus' place used to raise JSONDecodeError,
    which main.py reported as a corrupt inventory - "restore from backup"."""

    def _client(self):
        from fastapi.testclient import TestClient

        from app import ratelimit
        from app.main import app

        ratelimit.reset()
        return TestClient(app, base_url="http://testserver", raise_server_exceptions=False)

    def test_a_batch_member_gets_an_envelope(self):
        self.reply(200, b"<html>proxy</html>")
        answer = prom._one("up", None)
        self.assertEqual(answer["status"], "error")
        self.assertEqual(answer["errorType"], prom.BAD_GATEWAY)
        self.assertIn("not JSON", answer["error"])

    def test_the_instant_route_is_a_502_that_says_what_happened(self):
        self.reply(200, b"<html>proxy</html>")
        r = self._client().get("/api/prom/query", params={"query": "up"})
        self.assertEqual(r.status_code, 502, r.text)
        self.assertIn("not JSON", r.json()["detail"])
        self.assertNotIn("backup", r.json()["detail"])

    def test_the_range_route_too(self):
        self.reply(200, b"<html>proxy</html>")
        r = self._client().get("/api/prom/query_range",
                               params={"query": "up", "start": 0, "end": 600, "step": "60s"})
        self.assertEqual(r.status_code, 502, r.text)

    def test_the_targets_route_too(self):
        self.reply(200, b"<html>proxy</html>")
        r = self._client().get("/api/prom/targets")
        self.assertEqual(r.status_code, 502, r.text)
        self.assertIn("not JSON", r.json()["detail"])

    def test_alertmanager_too(self):
        self.reply(200, b"<html>proxy</html>")
        r = self._client().get("/api/alerts")
        self.assertEqual(r.status_code, 502, r.text)
        self.assertIn("Alertmanager", r.json()["detail"])

    def test_the_batch_route_answers_per_member(self):
        self.reply(200, b"<html>proxy</html>")
        r = self._client().post("/api/prom/batch", json={"queries": {"a": "up", "b": "up"}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual({v["errorType"] for v in r.json().values()}, {prom.BAD_GATEWAY})


class ConcurrencyTests(ServerTestCase):
    def test_the_batch_pool_is_at_least_as_big_as_the_semaphore(self):
        """Smaller, and a slow Prometheus queued batch members in the pool -
        where no slot timeout applies - instead of answering "busy"."""
        self.assertGreaterEqual(prom._pool._max_workers, prom.PROM_SLOTS)

    def _hold_every_slot(self):
        held = 0
        while prom.PROM_CONCURRENCY.acquire(blocking=False):
            held += 1

        def release():
            for _ in range(held):
                prom.PROM_CONCURRENCY.release()

        self.addCleanup(release)

    def test_alertmanager_goes_through_the_shared_slots(self):
        from fastapi import HTTPException

        self._hold_every_slot()
        with mock.patch.object(prom, "PROM_SLOT_WAIT", 0.05):
            with self.assertRaises(HTTPException) as caught:
                prom.alerts(principal=None)
        self.assertEqual(caught.exception.status_code, 503)
        self.assertIn("busy", caught.exception.detail)
        self.assertEqual(self.seen(), [], "Alertmanager was asked although no slot was free")

    def test_the_targets_route_goes_through_the_shared_slots(self):
        from fastapi import HTTPException

        self._hold_every_slot()
        with mock.patch.object(prom, "PROM_SLOT_WAIT", 0.05):
            with self.assertRaises(HTTPException) as caught:
                prom.targets(principal=None)
        self.assertEqual(caught.exception.status_code, 503)
        self.assertEqual(self.seen(), [])

    def test_a_slow_prometheus_ends_a_batch_at_its_deadline(self):
        import time

        def slow(_parsed):
            time.sleep(1.5)
            return 200, {"status": "success", "data": {"result": []}}

        SCRIPT["reply"] = (slow, None)
        # The fake server finds its callers gone when it finally answers;
        # that is the point of the test, not something to print.
        self.server.handle_error = lambda *_args: None
        batch = prom.Batch(queries={f"q{n}": "up" for n in range(prom.MAX_QUERIES)})
        from tests._helpers import make_request

        started = time.monotonic()
        with mock.patch.object(prom, "BATCH_DEADLINE", 0.3):
            answers = prom.batch(batch, make_request(), None, None)
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 1.4, "the batch waited on Prometheus past its deadline")
        self.assertEqual(len(answers), prom.MAX_QUERIES)
        self.assertEqual({a["status"] for a in answers.values()}, {"error"})

    def test_a_member_still_queued_at_the_deadline_asks_nothing(self):
        answer = prom._get_json(f"{self.url}/api/v1/query", deadline=0.0)
        self.assertEqual(answer["errorType"], "unavailable")
        self.assertEqual(self.seen(), [])

    def test_the_deadline_is_a_setting(self):
        """UNIDASH_PROM_BATCH_DEADLINE, read once at import. In a fresh
        interpreter, because re-importing prom here would swap the pool and
        the semaphore out from under every other test in the process."""
        import os
        import subprocess
        import sys
        from pathlib import Path

        backend = Path(__file__).resolve().parent.parent
        code = "from tests import _env; from app import prom; print(prom.BATCH_DEADLINE)"
        env = {**os.environ, "UNIDASH_PROM_BATCH_DEADLINE": "2.5"}
        out = subprocess.run([sys.executable, "-c", code], cwd=backend, env=env,  # noqa: S603 - our own interpreter
                             capture_output=True, text=True, timeout=120, check=True)
        self.assertEqual(out.stdout.strip().splitlines()[-1], "2.5")


class RangeBatchTests(ServerTestCase):
    """Range members in /api/prom/batch: what reaches Prometheus, and what
    comes back. Who may read what is test_prom_range_batch.py; here confine()
    is the identity, so the fake server sees the query as sent."""

    MATRIX = {"status": "success", "data": {"resultType": "matrix", "result": []}}
    VECTOR = {"status": "success", "data": {"resultType": "vector", "result": []}}

    def setUp(self):
        super().setUp()
        patched = mock.patch.object(prom, "confine", lambda expr, _principal, _ids: expr)
        patched.start()
        self.addCleanup(patched.stop)

        def by_path(parsed):
            return 200, self.MATRIX if parsed.path.endswith("query_range") else self.VECTOR

        SCRIPT["reply"] = (by_path, None)

    def _batch(self, **fields):
        from tests._helpers import make_request

        return prom.batch(prom.Batch(**fields), make_request(), None, None)

    def test_a_range_member_asks_query_range_with_its_own_window(self):
        answers = self._batch(ranges={"cpu": {"query": "up", "start": 100, "end": 700, "step": "60"}})
        self.assertEqual(answers["cpu"]["data"]["resultType"], "matrix")
        [(path, params)] = self.seen()
        self.assertEqual(path, "/api/v1/query_range")
        self.assertEqual(params["query"], ["up"])
        self.assertEqual((params["start"], params["end"], params["step"]), (["100.0"], ["700.0"], ["60"]))

    def test_instant_and_range_members_share_one_request_and_keep_their_keys(self):
        answers = self._batch(
            queries={"uptime": "up"},
            ranges={"cpu": {"query": "up", "start": 0, "end": 600, "step": "15s"}},
            time=50,
        )
        self.assertEqual(set(answers), {"uptime", "cpu"})
        self.assertEqual(answers["uptime"]["data"]["resultType"], "vector")
        self.assertEqual(answers["cpu"]["data"]["resultType"], "matrix")
        self.assertEqual(sorted(p for p, _ in self.seen()), ["/api/v1/query", "/api/v1/query_range"])

    def test_a_range_over_the_limits_is_refused_alone_and_never_asked(self):
        """The same bounds as the single route, checked before Prometheus is
        asked - and failing only its own key."""
        answers = self._batch(ranges={
            "ok": {"query": "up", "start": 0, "end": 600, "step": "15s"},
            "year": {"query": "up", "start": 0, "end": 3600 * 24 * 365, "step": "1h"},
            "dense": {"query": "up", "start": 0, "end": 3600 * 24 * 30, "step": "1s"},
            "backwards": {"query": "up", "start": 600, "end": 0, "step": "15s"},
            "nonsense": {"query": "up", "start": 0, "end": 600, "step": "soon"},
        })
        self.assertEqual(answers["ok"]["status"], "success")
        for key in ("year", "dense", "backwards", "nonsense"):
            with self.subTest(key=key):
                self.assertEqual(answers[key]["status"], "error")
                self.assertEqual(answers[key]["errorType"], "bad_data")
        self.assertEqual(len(self.seen()), 1, "a refused range still reached Prometheus")

    def test_an_answer_with_too_many_series_is_refused_for_that_member(self):
        big = {"status": "success", "data": {"resultType": "matrix", "result": [
            {"metric": {"server_id": f"s{i}"}, "values": []} for i in range(int(prom.MAX_SERIES) + 1)
        ]}}
        self.reply(200, big)
        answers = self._batch(ranges={"all": {"query": "up", "start": 0, "end": 600, "step": "15s"}})
        self.assertIn("narrow it", answers["all"]["error"])

    def test_a_non_json_answer_is_that_members_envelope_not_a_502(self):
        self.reply(200, b"<html>proxy</html>")
        answers = self._batch(ranges={"cpu": {"query": "up", "start": 0, "end": 600, "step": "15s"}})
        self.assertEqual(answers["cpu"]["errorType"], prom.BAD_GATEWAY)

    def test_every_member_is_charged_as_a_read_whichever_kind(self):
        """Twelve charts in one request cost what twelve chart requests did;
        batching must not become a way round the limit."""
        with mock.patch.object(prom.ratelimit, "charge_reads", return_value=True) as charge:
            self._batch(
                queries={"a": "up", "b": "up"},
                ranges={f"r{n}": {"query": "up", "start": 0, "end": 600, "step": "15s"} for n in range(3)},
            )
        # The middleware already counted the request itself as one.
        self.assertEqual(charge.call_args.args[1], 4)

    def test_a_batch_over_the_limit_is_refused_whole(self):
        from fastapi import HTTPException

        with mock.patch.object(prom.ratelimit, "charge_reads", return_value=False):
            with self.assertRaises(HTTPException) as caught:
                self._batch(ranges={"r": {"query": "up", "start": 0, "end": 600, "step": "15s"}})
        self.assertEqual(caught.exception.status_code, 429)
        self.assertEqual(self.seen(), [])


class BatchShapeTests(unittest.TestCase):
    """What the request body may look like."""

    def _range(self):
        return {"query": "up", "start": 0, "end": 600, "step": "15s"}

    def test_ranges_alone_are_a_batch(self):
        self.assertEqual(list(prom.Batch(ranges={"r": self._range()}).ranges), ["r"])

    def test_an_empty_batch_is_refused(self):
        from pydantic import ValidationError

        with self.assertRaises(ValidationError):
            prom.Batch()

    def test_a_key_may_not_name_an_instant_and_a_range_query(self):
        from pydantic import ValidationError

        with self.assertRaises(ValidationError):
            prom.Batch(queries={"cpu": "up"}, ranges={"cpu": self._range()})

    def test_the_limit_counts_both_kinds_together(self):
        from pydantic import ValidationError

        half = prom.MAX_QUERIES // 2
        prom.Batch(
            queries={f"q{n}": "up" for n in range(half)},
            ranges={f"r{n}": self._range() for n in range(prom.MAX_QUERIES - half)},
        )
        with self.assertRaises(ValidationError):
            prom.Batch(
                queries={f"q{n}": "up" for n in range(half + 1)},
                ranges={f"r{n}": self._range() for n in range(prom.MAX_QUERIES - half)},
            )

    def test_a_range_member_needs_all_four_parameters(self):
        from pydantic import ValidationError

        with self.assertRaises(ValidationError):
            prom.Batch(ranges={"r": {"query": "up", "start": 0, "end": 600}})


if __name__ == "__main__":
    unittest.main()
