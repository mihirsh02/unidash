"""Test environment. Import this before any `app` module.

The backend configures itself from the environment at import time (every
module reads its UNIDASH_* settings as it loads), so the variables have to be
in place before the first `import app...` runs anywhere in the test process.
Every test module starts with `from tests import _env`, and tests/__init__.py
imports it too, so unittest discovery gets it right whatever order the
modules load in.

Everything points at one temporary directory: the JSON stores, the
Prometheus targets file, and a `.env.local` path that does not exist, so a
developer's real .env.local (with a real password hash in it) is never read.
Passwords are real argon2id hashes at a reduced cost (see _ENV), since
plain-text passwords are refused.
"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="unidash-tests-"))


def _test_database_url() -> str:
    """The TEST database: UNIDASH_TEST_DATABASE_URL, or a local default.

    It used to be derived from an install's credentials file by swapping
    the database name, which meant a developer's run pointed at the
    production cluster's server. Now it is only ever what it is told, and
    reset_database() refuses any database whose name does not end in _test.
    A Docker host gets one with:

        docker run -d --name unidash-test-pg -p 5434:5432 -e POSTGRES_DB=unidash_test \
            -e POSTGRES_USER=unidash -e POSTGRES_PASSWORD=unidash postgres:18-alpine
        UNIDASH_TEST_DATABASE_URL=postgresql://unidash:unidash@127.0.0.1:5434/unidash_test
    """
    return os.getenv("UNIDASH_TEST_DATABASE_URL") or "postgresql://unidash:unidash@127.0.0.1:5432/unidash_test"


#: Users the suite signs in as. alice is left alone; bob's password is
#: changed by the revocation test.
USERS = {"alice": "wonderland", "bob": "builder"}

#: Where nothing can ever answer, so a connection fails at once. 0.0.0.0 and
#: not a closed port on 127.0.0.1: on Linux both are refused immediately, but
#: Windows retries a refused loopback connect for about two seconds, so each
#: "the database is down" test waited out the whole connect timeout there.
DEAD_HOST = "0.0.0.0"
DEAD_DATABASE_URL = f"postgresql://unidash:unidash@{DEAD_HOST}:1/unidash"
ENROLL_TOKEN = "enroll-token-0123456789abcdef"
WEBHOOK_TOKEN = "webhook-token-0123456789abcdef"
SECRET_KEY = "test-signing-key-not-secret"

_ENV = {
    "UNIDASH_ENV_FILE": str(TMP / "no-such.env"),
    "UNIDASH_DATA_DIR": str(TMP / "data"),
    "UNIDASH_TARGETS_FILE": str(TMP / "targets" / "servers.json"),
    # Accounts live in PostgreSQL now, so this is no longer how the suite
    # gets its users - reset_database() below seeds them. It is set to the
    # empty string deliberately: leaving a developer's real UNIDASH_USERS in
    # place would only produce the "ignored" warning on every run.
    "UNIDASH_USERS": "",
    # A SEPARATE database, and a credentials path that does not exist.
    # Both matter: without the second, app.db falls back to the installer's
    # credentials file and the suite runs against the PRODUCTION database -
    # which is exactly what happened the first time, and it wrote test
    # domains into the real one.
    "UNIDASH_DATABASE_URL": _test_database_url(),
    "UNIDASH_DB_CREDENTIALS": str(TMP / "no-such-credentials"),
    "UNIDASH_DB_CACHE_TTL": "0",
    "UNIDASH_SECRET_KEY": SECRET_KEY,
    "UNIDASH_ENROLL_TOKEN": ENROLL_TOKEN,
    "UNIDASH_WEBHOOK_TOKEN": WEBHOOK_TOKEN,
    "UNIDASH_COOKIE_SECURE": "0",
    "UNIDASH_PROTECT_READS": "0",
    # Real argon2id hashes for the seeded accounts - plain-text passwords
    # are refused now - at a cost that keeps the suite fast. What is under
    # test is the hash-and-verify sequence, not the cost parameters.
    "UNIDASH_ARGON2_MEMORY_KIB": "8192",
    "UNIDASH_ARGON2_TIME_COST": "1",
    "UNIDASH_ALLOW_ANONYMOUS_WRITES": "0",
    # Nowhere (see DEAD_HOST), so prom.ready() fails fast instead of waiting.
    "UNIDASH_PROM_URL": f"http://{DEAD_HOST}:1",
    # And Alertmanager too. The maintenance reconciler runs in every app a
    # test starts with its lifespan, and it expires silences; pointed at a
    # real Alertmanager on the default address it would act on that one.
    "UNIDASH_ALERTMANAGER_URL": f"http://{DEAD_HOST}:1",
    "UNIDASH_LOG_LEVEL": "ERROR",
    "UNIDASH_SESSION_TTL": "600",
}

# Unset the ones a developer's shell might carry, so the suite is the same
# everywhere; then set ours. (setdefault would let a stray shell variable win.)
for _name in ("UNIDASH_ADMIN_USER", "UNIDASH_ADMIN_PASSWORD", "UNIDASH_USERS_FILE",
              "UNIDASH_DATA_FILE", "UNIDASH_DOMAINS_FILE", "UNIDASH_SCAN_ALLOW_PUBLIC",
              "UNIDASH_SCAN_ANY_PORT", "UNIDASH_AUTO_APPROVE"):
    os.environ.pop(_name, None)
os.environ.update(_ENV)


def reset_database() -> None:
    """Empty every table, then seed the two accounts the suite signs in as.

    Called once at import. TRUNCATE rather than DELETE so the sequences reset
    too, and CASCADE because user_domains points at both of the others.
    """
    from app.auth import hash_password
    from app.db import db
    from app.users import ROLE_ADMIN, UserStore

    # This TRUNCATEs every table. Refuse anything that is not plainly a
    # test database, whatever the URL says - one mistyped variable must not
    # empty a real one.
    name = os.environ["UNIDASH_DATABASE_URL"].rsplit("/", 1)[-1].split("?", 1)[0]
    if not name.endswith("_test"):
        raise RuntimeError(f"refusing to run the suite against database {name!r}: its name must end in _test")
    if not db.ensure_schema():
        raise RuntimeError(
            f"the tests need PostgreSQL at {os.environ['UNIDASH_DATABASE_URL']!r} "
            f"(create it with: CREATE DATABASE unidash_test OWNER unidash): {db.last_error}"
        )
    db.execute("TRUNCATE users, domains, user_domains, settings, audit_log, servers, agent_keys, "
               "enrolment_codes, app_state, alert_acks, maintenance_windows, alert_events, alert_events_seen, device_events, "
               "availability_daily, availability_days, ops_requests, cliq_channels "
               "RESTART IDENTITY CASCADE")
    store = UserStore()
    for name, password in USERS.items():
        store.upsert(name, hashed=hash_password(password), role=ROLE_ADMIN, actor="tests")


reset_database()


def fake_prom_parse(expr: str):
    """A stand-in for Prometheus' /api/v1/parse_query, for a suite with no
    Prometheus. It knows only what promscope.check() and relabel_sources()
    read: every `{...}` becomes a selector with its matchers, and every
    label_replace becomes a call with its string arguments. test_promscope
    runs the real parser when UNIDASH_TEST_PROM_URL points at one.
    """
    import re

    nodes = []
    for block in re.finditer(r'\{((?:[^{}"]|"(?:[^"\\]|\\.)*")*)\}', expr):
        matchers = [
            {"name": m.group(1), "type": m.group(2), "value": m.group(3)}
            for m in re.finditer(r'([A-Za-z_][A-Za-z0-9_]*)\s*(=~|!~|!=|=)\s*"((?:[^"\\]|\\.)*)"', block.group(1))
        ]
        nodes.append({"type": "vectorSelector", "matchers": matchers})
    for call in re.finditer(r'label_replace\((?:[^"]*?),\s*"([^"]*)",\s*"([^"]*)",\s*"([^"]*)"', expr):
        nodes.append({"type": "call", "func": {"name": "label_replace"},
                      "args": [{}, {"val": call.group(1)}, {"val": call.group(2)}, {"val": call.group(3)}]})
    return {"type": "fake", "nodes": nodes}


def install_fake_prom_parser() -> None:
    from app import promscope

    promscope._default = promscope.Scoper(fake_prom_parse)


install_fake_prom_parser()
