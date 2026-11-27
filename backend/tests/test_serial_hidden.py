"""The BIOS serial never leaves the API: every route that answers with a
Server excludes it, and the model still carries it internally."""

from __future__ import annotations

import unittest

from fastapi.routing import APIRoute

from tests import _env  # noqa: F401

from app import agent
from app.api import servers as servers_api
from app.models import AnnounceResult, OSKind, Server


def _routes():
    # FastAPI 0.141 keeps an included router behind a wrapper whose routes
    # are not listed on the app, so each route is read off its own router:
    # the announce route off agent's, the servers routes off api/servers.py's
    # (they moved there from main.py, and main now only includes them).
    return [
        r for r in [*servers_api.router.routes, *agent.router.routes] if isinstance(r, APIRoute)
    ]


def _mentions_server(annotation) -> bool:
    """Does a response_model annotation contain Server (directly or as list[Server])?"""
    if annotation is Server:
        return True
    return Server in getattr(annotation, "__args__", ())


class SerialHiddenTests(unittest.TestCase):
    def test_every_server_route_excludes_serial(self):
        found = 0
        for route in _routes():
            model = route.response_model
            if model is None:
                continue
            if model is Server:
                found += 1
                self.assertIn("serial", route.response_model_exclude or set(), f"{route.path} would return serials")
            elif _mentions_server(model):
                # list[Server]: pydantic applies a bare key set to list indices,
                # so the exclusion has to be spelled per item.
                found += 1
                self.assertEqual(
                    route.response_model_exclude, {"__all__": {"serial"}}, f"{route.path} would return serials"
                )
            if model is AnnounceResult:
                found += 1
                self.assertEqual(
                    route.response_model_exclude, {"server": {"serial"}}, f"{route.path} would return serials"
                )
        self.assertGreaterEqual(found, 5, "expected the servers routes and the announce route")

    def test_model_keeps_serial_for_the_store(self):
        # The exclusion is a response concern only: the row itself, which the
        # store persists and matches announcements against, keeps the serial.
        s = Server(name="a", addresses=["10.0.0.1"], os=OSKind.linux, serial="ABC")
        self.assertEqual(s.model_dump()["serial"], "ABC")

    def test_hidden_is_exactly_the_serial(self):
        self.assertEqual(servers_api.HIDDEN, {"serial"})


if __name__ == "__main__":
    unittest.main()
