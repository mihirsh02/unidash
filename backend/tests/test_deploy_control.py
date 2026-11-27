"""The control service's Docker client, request handling and loop (deploy/control.py),
with the socket and the requests' queue pretended."""

from __future__ import annotations

import json
import sys
import unittest
from unittest import mock
from urllib.parse import unquote

from tests.test_admin_panel import FakeDocker
from tests.test_backup_settings import load


class FakeResponse:
    def __init__(self, status, body):
        self.status, self.body = status, body

    def read(self):
        return self.body


class FakeConnection:
    """Answers every request with the next (status, body) in `answers`."""

    answers: list = []
    sent: list = []

    def __init__(self, path, timeout):
        self.path = path

    def request(self, method, url):
        FakeConnection.sent.append((method, url))

    def getresponse(self):
        return FakeResponse(*FakeConnection.answers.pop(0))

    def close(self):
        pass


class FakeQueue:
    def __init__(self, rows=()):
        self.rows, self.finished, self.executed = list(rows), [], []

    def claim(self):
        return self.rows.pop(0) if self.rows else None

    def finish(self, req_id, ok, result):
        self.finished.append((req_id, ok, result))

    def execute(self, sql, params):
        self.executed.append(json.loads(params[0]))


class DockerClientTests(unittest.TestCase):
    def setUp(self):
        self.c = load("control")
        FakeConnection.answers, FakeConnection.sent = [], []
        patcher = mock.patch.object(self.c, "_UnixConnection", FakeConnection)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.docker = self.c.Docker("/sock")

    def test_each_call_builds_its_url_and_reads_the_json_answer(self):
        FakeConnection.answers = [(200, b'{"Id": "me"}'), (200, b"[]"), (204, b""), (200, b"[]"),
                                  (200, b"[]"), (200, b'{"BuildCache": [{"Size": 1}]}'), (200, b"")]
        self.assertEqual(self.docker.container("a b"), {"Id": "me"})
        self.assertEqual(self.docker.containers(("x=1",)), [])
        self.assertIsNone(self.docker.restart("c1", grace=5))
        self.assertEqual(self.docker.images(("x=1",)), [])
        self.assertEqual(self.docker.untag("unidash-api:qa"), [])
        self.assertEqual(self.docker.build_cache(), [{"Size": 1}])
        self.assertEqual(self.docker.prune_build_cache(), {})
        urls = [u for _m, u in FakeConnection.sent]
        self.assertEqual(urls[0], "/containers/a%20b/json")
        self.assertIn("filters=", urls[1])
        self.assertEqual(FakeConnection.sent[2], ("POST", "/containers/c1/restart?t=5"))
        self.assertEqual(FakeConnection.sent[4], ("DELETE", "/images/unidash-api%3Aqa?noprune=0"))
        self.assertIn("type=build-cache", urls[5])
        self.assertIn("all=1", unquote(urls[6]))
        self.assertNotIn("until", unquote(urls[6]), "everything no build holds, not only a day's")

    def test_an_error_answer_raises_with_dockers_message_or_the_raw_body(self):
        FakeConnection.answers = [(409, b'{"message": "image is in use"}'), (500, b"<html>boom")]
        with self.assertRaises(self.c.DockerError) as err:
            self.docker.untag("t")
        self.assertEqual(err.exception.status, 409)
        self.assertIn("image is in use", str(err.exception))
        with self.assertRaisesRegex(self.c.DockerError, "500: <html>boom"):
            self.docker.images()

    def test_the_connection_dials_the_unix_socket(self):
        fresh = load("control")
        with mock.patch.object(fresh, "socket") as sock_module:
            fresh._UnixConnection("/run/docker.sock", 7).connect()
        dialled = sock_module.socket.return_value
        dialled.settimeout.assert_called_once_with(7)
        dialled.connect.assert_called_once_with("/run/docker.sock")


class ControlLogicTests(unittest.TestCase):
    def setUp(self):
        self.c = load("control")
        self.docker = FakeDocker()

    def test_its_own_project_comes_from_its_label_and_none_is_refused(self):
        docker = mock.Mock()
        docker.container.return_value = {"Config": {"Labels": {"com.docker.compose.project": "unidash-prod"}}}
        self.assertEqual(self.c.own_project(docker), "unidash-prod")
        docker.container.return_value = {"Config": {"Labels": None}}
        with self.assertRaisesRegex(RuntimeError, "no compose project label"):
            self.c.own_project(docker)

    def test_a_restart_that_never_turns_healthy_says_so_after_the_limit(self):
        self.docker.container = lambda ident: {"State": {"Running": False, "Status": "restarting"}}
        ticks = iter(range(0, 1000, 60))
        answer = self.c.restart_service(self.docker, "unidash-prod", "api",
                                        clock=lambda: next(ticks), sleep=lambda s: None)
        self.assertEqual(answer, "restarted, but restarting after 120 s")

    def test_images_docker_refuses_to_delete_are_named_in_the_answer(self):
        def untag(tag):
            raise self.c.DockerError(409, "in use")
        self.docker.untag = untag
        answer = self.c.prune_images(self.docker, "unidash-prod")
        self.assertIn("deleted 0 old image tags, about 0 MB", answer)
        self.assertIn("Docker kept 4: unidash-api:2026.09.20-aaaaaaa (409)", answer)

    def test_requests_of_each_kind_are_done_and_failures_are_answered_not_raised(self):
        queue = FakeQueue([(1, "prune_images", None, "a"), (2, "prune_build_cache", None, "a"),
                           (3, "reboot", None, "a"), (4, "restart", "api", "a")])
        self.docker.restart = mock.Mock(side_effect=OSError("socket gone"))
        with mock.patch.object(self.c, "_requests", return_value=queue), mock.patch.object(self.c, "emit"):
            while self.c.serve_request(self.docker, "unidash-prod"):
                pass
        self.assertEqual([(i, ok) for i, ok, _r in queue.finished], [(1, True), (2, True), (3, False), (4, False)])
        self.assertIn("2.0 GB", queue.finished[1][2])
        self.assertEqual(queue.finished[2][2], "unknown request 'reboot'")
        self.assertEqual(queue.finished[3][2], "failed: socket gone")

    def test_the_inventory_reports_what_it_could_not_measure(self):
        docker = mock.Mock()
        docker.images.side_effect = OSError("no images")
        docker.build_cache.side_effect = OSError("no cache")
        self.assertEqual(self.c.inventory(docker, "p"),
                         {"project": "p", "images_error": "no images", "build_cache_error": "no cache"})
        state = self.c.inventory(self.docker, "unidash-prod")
        self.assertEqual(state["images"]["delete"], 4)
        self.assertEqual(state["build_cache"], {"bytes": 15, "unused_bytes": 10})

    def test_publish_writes_the_state_on_the_requests_connection(self):
        queue = FakeQueue()
        with mock.patch.object(self.c, "_requests", return_value=queue):
            self.c.publish({"project": "p"})
        self.assertEqual(queue.executed, [{"project": "p"}])

    def test_without_a_database_url_it_refuses_to_start(self):
        self.c._QUEUE = None
        with mock.patch.dict("os.environ", {"UNIDASH_DATABASE_URL": ""}), \
                mock.patch.object(sys, "path", [p for p in sys.path if not p.endswith("deploy")]):
            with self.assertRaisesRegex(SystemExit, "no UNIDASH_DATABASE_URL"):
                self.c._requests()


class LoopTests(unittest.TestCase):
    def setUp(self):
        self.c = load("control")
        self.events = []
        patches = [mock.patch.object(self.c, "emit", lambda **f: self.events.append(f)),
                   mock.patch.object(self.c, "BEAT_FILE", mock.Mock())]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def stop_after(self, polls):
        waits = []

        def wait(seconds):
            waits.append(seconds)
            if len(waits) >= polls:
                self.c.stop.set()
        self.c.stop = mock.Mock(wraps=self.c.threading.Event())
        self.c.stop.wait = wait
        return waits

    def test_without_docker_it_publishes_why_and_keeps_polling(self):
        docker = mock.Mock()
        docker.container.side_effect = FileNotFoundError("no socket")
        published = []
        self.stop_after(2)
        with mock.patch.object(self.c, "publish", published.append):
            self.assertEqual(self.c.loop(docker), 0)
        self.assertEqual(published[0]["error"], "cannot reach Docker: no socket")
        self.assertEqual(published[0]["keep_releases"], 3)

    def test_with_docker_it_serves_measures_and_survives_failures(self):
        docker = FakeDocker()
        docker.container = lambda ident: {"Config": {"Labels": {"com.docker.compose.project": "unidash-prod"}}}
        serve = mock.Mock(side_effect=[True, RuntimeError("db down"), False])
        self.stop_after(2)
        with mock.patch.object(self.c, "serve_request", serve), \
                mock.patch.object(self.c, "publish", side_effect=[OSError("db down"), None]):
            self.c.loop(docker)
        names = [e["event"] for e in self.events]
        self.assertEqual(names[:2], ["started", "docker"])
        self.assertIn("request-poll-failed", names)
        self.assertIn("publish-failed", names)

    def test_show_prints_the_plan_and_exits(self):
        docker = FakeDocker()
        with mock.patch.object(self.c, "Docker", return_value=docker), \
                mock.patch.object(self.c, "own_project", return_value="unidash-prod"), \
                mock.patch.object(sys, "argv", ["control.py", "--show"]), \
                mock.patch("builtins.print") as out:
            self.assertEqual(self.c.main(), 0)
        shown = json.loads(out.call_args.args[0])
        self.assertEqual(shown["build_cache"], {"bytes": 15, "unused_bytes": 10})
        self.assertEqual(len(shown["images"]["delete"]), 4)

    def test_main_runs_the_loop_and_a_signal_stops_it(self):
        handlers = {}
        with mock.patch.object(self.c, "Docker"), mock.patch.object(sys, "argv", ["control.py"]), \
                mock.patch.object(self.c.signal, "signal", lambda s, h: handlers.setdefault(s, h)), \
                mock.patch.object(self.c, "loop", return_value=0) as loop:
            self.assertEqual(self.c.main(), 0)
        loop.assert_called_once()
        handlers[self.c.signal.SIGTERM](self.c.signal.SIGTERM, None)
        self.assertTrue(self.c.stop.is_set())
        self.assertEqual(self.events[-1]["event"], "stopping")


if __name__ == "__main__":
    unittest.main()
