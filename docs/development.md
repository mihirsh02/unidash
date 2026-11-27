# Development and tests

Part of the UniDash documentation; the index is in the [README](../README.md#documentation).

## Scripts

```bash
npm run dev       # local development only: dev server with the proxies
npm run build     # production build to dist/ (the web image runs this too)
npm run preview   # local development only: serve dist/ with the same proxies
npm run lint      # eslint
npm run csp       # after a build: the page fits the Content-Security-Policy
npm test          # frontend unit tests (node --test, no extra dependencies)
python -m unittest discover -s backend/tests -t backend -v   # backend tests
python tools/check.py                                         # all of the above, one verdict
```

In Jenkins a failing stage does not stop the run: `KEEP_GOING` (a build
parameter, on by default) lets every later stage run and report too, and only
Deploy insists on a green build. Untick it to stop at the first failure.

The host agent has its own suite: `cd agent && go test ./...` (and
`GOOS=linux go vet ./...` from Windows, or the reverse); `agent/build.sh`
runs it before packaging, as Jenkins's Agent stage does.

`tools/check.py` runs, from a checkout, the part of CI a developer can run
in a minute or two: eslint, `ruff` over the whole tree, and both suites.
`--build` adds the production build, the bundle budget and the CSP check, `--smoke` the container
smoke test; `--frontend`, `--backend` and `--no-lint` narrow it. Its header
lists what only CI runs - the coverage floor, shellcheck, hadolint, the
Prometheus and Alertmanager config checks, the dependency audits and secret
detection - so a green run means the tests and lint will pass, not that the
pipeline will. Most of what it does is find an interpreter that can actually
import the backend - `python` on PATH is often one that cannot - and say which
one it used.

Both suites use Node's built-in runner and the standard library's unittest,
so they need nothing beyond `npm install` and the backend's requirements. The
frontend tests cover the pure modules (`src/lib`, `src/metrics.js`,
`src/config.js`), the data hooks, and under jsdom most of the components
(`tests/*-dom.test.js`, `tests/components.test.js`) against a stubbed API; the
incident PDF is built with the real jsPDF and its text read back
(`tests/support/pdf.js`). The lint rules and the production build, which runs
the React Compiler over every component, check the rest. `frontend:test` runs
it under Node's coverage, leaving out the build tooling (`vite.config.js`,
`scripts/`), which the tests never run, and the stylesheets, which Node
counts as lines the tests can never reach.

The backend suite is about 1,000 cases over `backend/app`, run under
`coverage`, with the `deploy/` scripts measured separately.

**Coverage only goes up.** [coverage-floors.json](../coverage-floors.json)
holds a floor for each of the three areas (`frontend`, `api`, `deploy`) and
the target they climb to, 95%. Jenkins' Coverage stage fails a build whose
line coverage in any area is under its floor. When an area has risen past its
floor, the stage's log ends with the command that locks the gain in, e.g.
`python tools/coverage_floor.py raise api=95.4`; run it and commit the file
with the change. Floors stop at the target and are never lowered by the
tool; lowering one is a deliberate edit to the file. The
floors exist because two whole modules - a client module since removed and the
Cliq webhook - reached production with no tests at all, which no percentage target would have
caught but an "every module is exercised" rule does.

Where it needs something real, it uses something real rather than a mock: the
Prometheus and scanner fetches against `http.server` threads on loopback,
and the reachability probes against real sockets. Those are the places where a
mock would only assert what the test author believed urllib or `subprocess`
does. A working PostgreSQL is still required: `UNIDASH_TEST_DATABASE_URL`
names it, the header of `tools/check.py` has the one `docker run` line that
provides one, and `backend/tests/_env.py` refuses any database whose name does
not end in `_test`, so the suite can never touch a real one.

To measure it locally:

```bash
cd backend
python -m coverage run --source=app -m unittest discover -s tests -t .
python -m coverage report -m --sort=miss
```

and the frontend's, from the checkout root (the table is per file; a `.jsx`
file's uncovered line numbers are of the compiled module, since the test
loader keeps no source map):

```bash
node --test --experimental-test-coverage --test-coverage-exclude='tests/**' \
  --test-coverage-exclude=vite.config.js --test-coverage-exclude='scripts/**' 'tests/*.test.js'
```
