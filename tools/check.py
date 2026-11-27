"""Run the repository's checks from a checkout, and print one verdict.

    python tools/check.py              # lint, frontend tests, backend tests
    python tools/check.py --backend    # only the Python side
    python tools/check.py --frontend   # only eslint and the node tests
    python tools/check.py --no-lint    # tests only
    python tools/check.py --build      # ...and the production build + bundle budget
    python tools/check.py --smoke      # ...and the container smoke test (needs Docker)

What this is and is not. It runs the checks a developer can run anywhere in a
minute or two: eslint, ruff over the whole tree, the node tests and the
backend suite. CI (the Jenkinsfile) runs more, and this does not pretend
otherwise:

    here by default    eslint, ruff, npm test, the backend suite
    here with a flag   --build: npm run build + npm run size + npm run csp
                       --smoke: deploy/compose/smoke.sh (builds and runs the stack)
    CI only            the coverage floors (the API, the deploy scripts, the frontend),
                       shellcheck, hadolint, promtool/amtool and the rule unit
                       tests (promtool test rules), pip-audit, npm audit,
                       secret detection, the image build and its Trivy scan;
                       the smoke test on main and master (also --smoke here)

So a green run here means "CI's tests and lint will pass", not "CI will pass".

Finding an interpreter is most of what it does. The backend suite needs
psycopg, fastapi, argon2 and friends, and `python` on PATH is frequently one
that lacks them - a system Python, a venv for another project. So the
interpreter this was started with is tried first, then the repository's own
.venv, then PATH, and the first one that can import the dependencies is used
and named. A Python that exists but cannot import them is reported as exactly
that, rather than as a broken test suite.

The backend suite needs PostgreSQL with a database whose name ends in `_test`
(backend/tests/_env.py refuses anything else, so it can never write to a real
one). UNIDASH_TEST_DATABASE_URL names it; the default is
postgresql://unidash:unidash@127.0.0.1:5432/unidash_test. A Docker host gets a
disposable one with:

    docker run -d --name unidash-test-pg -p 5434:5432 \\
        -e POSTGRES_DB=unidash_test -e POSTGRES_USER=unidash -e POSTGRES_PASSWORD=unidash \\
        postgres:18-alpine
    UNIDASH_TEST_DATABASE_URL=postgresql://unidash:unidash@127.0.0.1:5434/unidash_test \\
        python tools/check.py --backend

Standard library only.
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

#: What the backend imports that a bare interpreter will not have.
BACKEND_IMPORTS = "import psycopg, fastapi, argon2, prometheus_client, psutil"

DEFAULT_TEST_DATABASE = "postgresql://unidash:unidash@127.0.0.1:5432/unidash_test"


def head(text: str) -> None:
    print(f"\n=== {text} ===", flush=True)


def run(cmd: list[str], *, cwd: Path = ROOT, env: dict | None = None) -> int:
    """Run and stream. The executable is one this script resolved; the
    arguments are fixed lists below. No shell anywhere."""
    started = time.perf_counter()
    completed = subprocess.run(cmd, cwd=str(cwd), env=env, check=False)  # noqa: S603
    print(f"    ({time.perf_counter() - started:.1f}s, exit {completed.returncode})", flush=True)
    return completed.returncode


def find_python() -> tuple[str | None, str]:
    """An interpreter that can import the backend, and how it was found.

    Returns (path, note). `path` is None if nothing usable exists; then `note`
    says what was found and what it lacked, which is the useful message.
    """
    candidates: list[tuple[str, str]] = [
        (sys.executable, "the interpreter running this script"),
        (str(ROOT / ".venv" / "bin" / "python"), "the repository venv"),
    ]
    for name in ("python3", "python"):
        found = shutil.which(name)
        if found:
            candidates.append((found, f"`{name}` on PATH"))

    partial: str | None = None
    seen: set[str] = set()
    for exe, why in candidates:
        if not exe or exe in seen:
            continue
        seen.add(exe)
        if not Path(exe).is_file():
            continue
        probe = subprocess.run(  # noqa: S603 - a path we resolved, a fixed argument
            [exe, "-c", BACKEND_IMPORTS], capture_output=True, text=True, check=False
        )
        if probe.returncode == 0:
            return exe, why
        if partial is None:
            last = probe.stderr.strip().splitlines()[-1] if probe.stderr.strip() else "import failed"
            partial = (
                f"found {exe} ({why}) but it cannot import the backend's dependencies:\n"
                f"    {last}\n"
                f"    install them with:  \"{exe}\" -m pip install -r backend/requirements.lock "
                "-r backend/requirements-dev.txt"
            )
    return None, partial or "no Python found at all"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    side = parser.add_mutually_exclusive_group()
    side.add_argument("--frontend", action="store_true", help="only eslint and the node tests")
    side.add_argument("--backend", action="store_true", help="only ruff and the Python suites")
    parser.add_argument("--no-lint", action="store_true", help="skip eslint and ruff")
    parser.add_argument("--build", action="store_true",
                        help="also the production build and the bundle budget")
    parser.add_argument("--smoke", action="store_true",
                        help="also build and exercise the container stack (Docker, several minutes)")
    args = parser.parse_args()

    failed: list[str] = []
    do_frontend = not args.backend
    do_backend = not args.frontend
    npm = shutil.which("npm")

    if do_frontend:
        if not npm:
            failed.append("frontend (npm not found)")
        else:
            if not args.no_lint:
                head("eslint")
                if run([npm, "run", "lint"]):
                    failed.append("eslint")
            head("frontend tests")
            if run([npm, "test"]):
                failed.append("frontend tests")

    if do_backend:
        py, note = find_python()
        if not py:
            head("backend")
            print(note)
            failed.append("backend (no usable Python)")
        else:
            print(f"\nusing {py}  ({note})")
            if not args.no_lint:
                head("ruff")
                # ruff is in requirements-dev; absent, say so rather than fail the
                # tests over a linter.
                probe = subprocess.run([py, "-m", "ruff", "--version"],  # noqa: S603
                                       capture_output=True, text=True, check=False)
                if probe.returncode != 0:
                    print("    ruff is not installed in this interpreter; skipping "
                          "(pip install -r backend/requirements-dev.txt)")
                elif run([py, "-m", "ruff", "check", "."]):
                    failed.append("ruff")

            head("backend tests")
            url = os.environ.get("UNIDASH_TEST_DATABASE_URL")
            print("    database:", url or f"{DEFAULT_TEST_DATABASE} (the default; "
                  "set UNIDASH_TEST_DATABASE_URL to use another)")
            if run([py, "-m", "unittest", "discover", "-s", "backend/tests", "-t", "backend"]):
                failed.append("backend tests")

    if args.build:
        if not npm:
            failed.append("build (npm not found)")
        else:
            head("production build, bundle budget and CSP fit")
            if run([npm, "run", "build"]) or run([npm, "run", "size"]) or run([npm, "run", "csp"]):
                failed.append("build")

    if args.smoke:
        sh = shutil.which("sh")
        if not sh or not shutil.which("docker"):
            failed.append("smoke (needs sh and docker on PATH)")
        else:
            head("container smoke test")
            if run([sh, "deploy/compose/smoke.sh"]):
                failed.append("smoke")

    print()
    if not failed:
        print("PASS - everything that ran is green")
        return 0
    print("FAIL - " + ", ".join(failed))
    return 1


if __name__ == "__main__":
    sys.exit(main())
