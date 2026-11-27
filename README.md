# UniDash — infrastructure monitoring dashboard

One dashboard for every server in the organisation. Add a server by IP in the
UI; it starts being scraped within seconds.

```text
   Browser
      │
      ├── /api/prom/* ─► Prometheus ──►  unidash-agent on every server
      │                     ▲              ├─ :9100  (Linux)
      │                     │              ├─ :9182  (Windows)
      │              file_sd (reloaded     └─ snmp-exporter (in the stack)
      │               every 2s)                 └─► SNMP, UDP 161  (network devices)
      │                     │
      └── /api/*   ──►  UniDash API  ──►  prometheus/targets/servers.json
```

`/api/prom/*` passes through the API on its way to Prometheus, and comes back
filtered to the servers the signed-in account may see (see
"[Roles](docs/accounts-and-roles.md#roles-and-domain-users)").

## The three pieces

| Piece | Port | What it does |
| --- | --- | --- |
| **Agent** (`unidash-agent`) | 9100 / 9182 | Runs *on each monitored server*, one static binary as a service. Publishes a plain-text `/metrics` page for that one machine (and for each database listed on it), announces its addresses to the API, keeps itself up to date from the API's signed manifest, and - installed with `--activity` - reports who signed in and what they ran. No history, no query language. A network device runs nothing of ours: `snmp-exporter`, in the stack, asks it over SNMP (UDP 161) and publishes the page on its behalf. |
| **Prometheus server** | 9090 | Runs once, centrally. Scrapes every exporter on a timer, stores the time series, answers PromQL. |
| **UniDash** | 443 (and 80, which only redirects) | The dashboard, served by the `web` container, and the API that owns the server list, reached through it. |

> The agent (`unidash-agent-setup-<version>-windows-amd64.exe`, or the .deb/.rpm/.apk)
> is not Prometheus. Installing it on a
> machine makes that machine *monitorable*; you still need the Prometheus server
> to collect from it. The dashboard charts trends and evaluates thresholds, so it
> reads Prometheus, never an exporter directly.

## Running it

The site runs only as the Docker Compose stack (project `unidash-prod`): see
[Containers](docs/containers.md#containers) for the first start and
[OPERATIONS.md](OPERATIONS.md) for everything after. The Vite dev server is a
development tool, not a way of hosting it. For development, the same pieces
as separate processes, from the repo root:

```bash
# 1. PostgreSQL, for accounts, domains and the audit log. Any 18.x will do;
#    a disposable one:
docker run -d --name unidash-dev-pg -p 5433:5432 -e POSTGRES_DB=unidash \
  -e POSTGRES_USER=unidash -e POSTGRES_PASSWORD=unidash postgres:18-alpine

# 2. Prometheus (https://prometheus.io/download/). The storage flag matters:
#    without it Prometheus writes its TSDB to ./data in the repo root, and the
#    Vite dev server's file watcher dies on the lock.
prometheus --config.file=prometheus/prometheus.yml --storage.tsdb.path=/tmp/unidash-prom

# 3. Inventory API
pip install -r backend/requirements.lock
export UNIDASH_DATABASE_URL=postgresql://unidash:unidash@127.0.0.1:5433/unidash
python -m uvicorn app.main:app --port 8000 --app-dir backend
#    then create the first admin (see "The first admin"):
(cd backend && python -m app.users create-admin <name>)

# 4. Dashboard
npm install
npm run dev          # http://localhost:5173

# 5. Alertmanager, for alerts that outlive the browser tab
#    (https://prometheus.io/download/#alertmanager). Same storage caveat.
alertmanager --config.file=prometheus/alertmanager.yml --storage.path=/tmp/unidash-am
```

Alertmanager is optional: the dashboard reads alerts from Prometheus itself,
so without Alertmanager every rule still evaluates and every alert still shows.
What is lost is delivery - nothing goes to chat or browser push - and the
Active alerts panel and the bell both say so.

Two endpoints for whatever watches the service: `GET /api/health` reports
whether the targets directory is writable (503 if not, since every write ends
there) and whether Prometheus answers `/-/ready`; `GET /api/version` returns
the API version. Everything the API decides at startup - auth on or off,
announcements accepted or refused, tokens too short, a signing key missing -
is logged at INFO to stderr; `UNIDASH_LOG_LEVEL` changes the level. A
malformed numeric or boolean setting stops the process with a one-line
message naming the variable rather than a traceback.

The API always runs as one uvicorn worker (the container's command, in
`docker-compose.yml`). The inventory lock, the login throttle and the
per-process signing key are all process-local, so a second worker would sign
people out at random.

Point elsewhere with a `.env` (see `.env.example`):

```bash
VITE_PROM_URL=http://prometheus.internal:9090
VITE_API_URL=http://unidash-api.internal:8000
```

**No CORS setup needed.** The browser only ever calls the dev server's own
origin; Vite proxies `/prom`, `/alertmanager` and `/api` upstream.
[`deploy/compose/nginx.conf`](deploy/compose/nginx.conf) reproduces that
mapping for the built assets, with gzip on for everything over a kilobyte and
a year's cache on the hashed chunks. The build writes a `.gz` beside every
asset so nginx serves them precompressed (`gzip_static`), and the API gzips
its own JSON, so the metric batches the panels poll every 15 seconds travel at
a quarter of their size.

## Documentation

Everything else is in topic pages under [docs/](docs/):

| Page | What it covers |
| --- | --- |
| [Servers and addresses](docs/servers-and-addresses.md) | One machine with several addresses, machines that register themselves, WSL guests, a server's states (active, inactive, pending, archived, trashed), one machine added twice, and domains. |
| [Accounts and roles](docs/accounts-and-roles.md) | Signing in, sessions and their settings, the four roles (Super Admin, Server/Network admin, Domain moderator, Viewer) and the two sides, and creating the first admin. |
| [Who can see what](docs/visibility.md) | The reference for roles, sides and unfiled machines, and every place those rules are enforced. |
| [Adding servers and databases](docs/adding-servers.md) | Installing the agent, adding a Linux or Windows server or a network device, what the API does next, listing a database on a server, and Scan. |
| [The dashboard on screen](docs/on-screen.md) | The rail, the top bar and every panel, What changed, the Activity panel, the network side, the first-run tour, keyboard shortcuts and the command palette. |
| [Metrics](docs/metrics.md) | The metric dialects for Linux, Windows and network devices (SNMP, by device type), the database queries, and temperatures. |
| [Alerting and thresholds](docs/alerting.md) | The alert rules, each server's own lines, delivery to Cliq and mail, silencing, acknowledging, maintenance windows, alert history and the weekly digest. |
| [Refresh, last known data, theme and the board](docs/frontend.md) | The shared refresh clock, a down server's last known data, the Aurora Glass theme, the sandbox, and the three movable boards. |
| [Architecture and storage](docs/architecture.md) | The layout of the repository, what lives in PostgreSQL, and what the API does when the database is down. |
| [Development and tests](docs/development.md) | The npm and Python scripts, `tools/check.py`, both test suites and their coverage floors, and the browser checks. |
| [Containers and serving the build](docs/containers.md) | The production stack: first start, the settings volume, the one URL, TLS, backups, the smoke test, nginx and the Content-Security-Policy, and HTTPS on the Vite servers. |

Elsewhere in the repository:

- [OPERATIONS.md](OPERATIONS.md) - the operator's runbook for the running stack.
- [agent/README.md](agent/README.md) - what runs on a monitored machine: installing, enrolling, databases, activity, self-update; [agent/SPEC.md](agent/SPEC.md) is its contract.
- [deploy/CERTIFICATE.md](deploy/CERTIFICATE.md) - getting, installing and renewing the site's certificate.
