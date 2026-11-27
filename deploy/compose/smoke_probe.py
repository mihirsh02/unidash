"""The signed-in half of the container smoke test. Runs INSIDE the api container.

smoke.sh copies this in and runs it there, because that is the one place that
has Python, can reach the setup endpoint over loopback (setup refuses anyone
else - see api/session.py), and can reach the web container by service name,
which is how a browser's requests arrive.

Each step is something the first real run of the stack got wrong or could
have: an admin can be created; the Prometheus gate closes once one exists;
sign-in works through nginx; and a server added through the API reaches
Prometheus - which it did not, until the targets file stopped being written
owner-only (store.py, TARGETS_MODE).

Standard library only. Exits non-zero, with the step that failed, on the first
thing that is wrong.
"""

from __future__ import annotations

import http.cookiejar
import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.request

API = "http://127.0.0.1:8000"
# HTTPS, as a browser arrives: port 80 only redirects. The one URL the web
# container answers on (every other name is redirected); ci-smoke.yml maps it
# to web's address inside this container.
WEB = os.environ.get("SMOKE_WEB", "https://web")
# Unverified because the smoke stack serves its self-signed fallback; the
# certificate is not what is being tested here.
TLS = ssl.create_default_context()
TLS.check_hostname = False
TLS.verify_mode = ssl.CERT_NONE
ADMIN = ("ci.admin", "Ci-Smoke-Password-9!")
PROBE = "ci-probe"


def step(name: str) -> None:
    print(f"  - {name}", flush=True)


def fail(message: str) -> None:
    print(f"FAIL: {message}", file=sys.stderr, flush=True)
    sys.exit(1)


def call(opener, method: str, url: str, body: dict | None = None) -> tuple[int, str]:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)  # noqa: S310 - the fixed API and WEB bases above
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with opener.open(req, timeout=10) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as err:
        return err.code, err.read().decode()


def main() -> None:
    plain = urllib.request.build_opener(urllib.request.HTTPSHandler(context=TLS))

    step("create the first admin over loopback")
    status, text = call(plain, "POST", f"{API}/api/auth/setup",
                        {"username": ADMIN[0], "password": ADMIN[1]})
    if status != 201:
        fail(f"setup answered {status}: {text[:200]}")

    step("the Prometheus and Alertmanager gates close once an account exists")
    for path in ("/prom/api/v1/query?query=up", "/alertmanager/api/v2/status"):
        status, _ = call(plain, "GET", WEB + path)
        if status != 401:
            fail(f"anonymous {path} answered {status}, want 401")

    step("sign in through nginx")
    jar = http.cookiejar.CookieJar()
    signed = urllib.request.build_opener(
        urllib.request.HTTPSHandler(context=TLS), urllib.request.HTTPCookieProcessor(jar)
    )
    status, text = call(signed, "POST", f"{WEB}/api/auth/login",
                        {"username": ADMIN[0], "password": ADMIN[1]})
    cookie = next((c for c in jar if c.name == "unidash_session"), None)
    if status != 200 or cookie is None:
        fail(f"login answered {status} with no session cookie: {text[:200]}")
    if not cookie.secure:
        fail("the session cookie is not marked Secure")

    step("admin routes open with the session")
    for path in ("/api/users", "/api/audit", "/prom/api/v1/query?query=up"):
        status, _ = call(signed, "GET", WEB + path)
        if status != 200:
            fail(f"signed-in {path} answered {status}, want 200")

    step("add a server; it must reach Prometheus")
    status, text = call(signed, "POST", f"{WEB}/api/servers",
                        {"name": PROBE, "address": "10.255.0.1", "os": "linux"})
    if status not in (200, 201):
        fail(f"creating the probe server answered {status}: {text[:200]}")
    # Prometheus re-reads the file_sd document every 2s; give it fifteen tries.
    names: set[str] = set()
    for _ in range(15):
        status, text = call(signed, "GET", f"{WEB}/api/prom/targets")
        if status == 200:
            targets = json.loads(text)["data"]["activeTargets"]
            names = {t["labels"].get("server_name") for t in targets}
            if PROBE in names:
                break
        time.sleep(2)
    else:
        fail(f"Prometheus never picked up {PROBE}; it sees {sorted(n for n in names if n)}. "
             "Is the targets file readable by the prometheus user?")

    print("probe: all signed-in checks passed", flush=True)


if __name__ == "__main__":
    main()
