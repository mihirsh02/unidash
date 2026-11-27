"""UniDash backend tests. Run from the repo root with

    python -m unittest discover -s backend/tests -t backend -v

Standard library only: pytest is not installed, and fastapi.testclient needs
an httpx the environment does not have, so routes are exercised by calling
the endpoint functions with hand-built Request/Response objects.
"""

from . import _env  # noqa: F401 - configures the environment before any app import

# Accounts are named firstname.lastname (accounts._check_username), but most
# fixtures predate that and are named "alice" or "dom-viewer". Those tests are
# about roles and scope, not names, so the shape is relaxed here and held to
# in test_username_shape.py, which puts the real one back.
import re

from app.api import accounts

REAL_USERNAME_SHAPE = accounts._USERNAME_SHAPE
accounts._USERNAME_SHAPE = re.compile(r".+", re.DOTALL)
