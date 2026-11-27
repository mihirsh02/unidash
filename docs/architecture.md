# Architecture and storage

Part of the UniDash documentation; the index is in the [README](../README.md#documentation).

## Layout

```text
backend/app/          FastAPI inventory service
  models.py             Server model; OS -> default exporter port
  models_databases.py, models_thresholds.py   a row's database entries; its role and lines
  store.py              the inventory (`servers` table), its outage mirror, and file_sd generation (atomic writes)
  store_docs.py, store_targets.py, store_migrate.py   its JSON read/write, the file_sd
                        documents' contents, older stored rows
  db.py                 PostgreSQL: accounts, domains, settings, audit; the JSON mirrors
  main.py               composition root: timers, middleware, routers
  api/                  the routes, one module per group
  auth/                 sessions, password hashing, the login throttle, and the
                        role gates (gates.py: Principal, visible_to, may_change)
  agent.py, agentkeys.py, enrolment.py   announcements, agent keys, one-time codes,
                                         and the agent's signed update manifest
  activity.py, api/activity.py           what the agents report about sign-ins and
                                         commands, its 30-day table and the archive
  redact.py, promscope.py                what anonymous and scoped callers get back
prometheus/
  prometheus.yml        scrape config (file_sd, no hardcoded servers)
  alert.rules.yml       server-side alert rules, per dialect, and the stack's own
  alertmanager.yml      routing, grouping, inhibition, the Cliq relay
  targets/              generated — do not hand-edit
deploy/
  backup.py             verified backup of the database, the JSON documents, the
                        settings, and Prometheus's and Alertmanager's history
  restore-drill.py      restores the newest backup into a scratch database
  restore-rehearsal.py  restores all of it beside the live stack and starts an API on it
  restore.py            restores a backup over the live system (asks twice)
  scheduler.py          runs the three above daily / weekly / monthly in the stack,
                        and carries out the admin panel's backup requests
  control.py            the admin panel's hands on Docker: restarts services,
                        deletes old images, clears build cache (the only holder
                        of the Docker socket)
  ops_requests.py       the admin panel's request queue as both workers use it:
                        claim, answer, close what a restart interrupted
  CERTIFICATE.md        getting a real certificate for the site
  compose/              the Dockerfiles, nginx, the settings tool, the smoke test,
                        the container copies of the Prometheus/Alertmanager configs
agent/                what runs ON a monitored machine: one Go binary, unidash-agent,
                      as a service (README.md how to use it, SPEC.md what it promises)
  *.go                  metrics, announce, outside watcher, self-update, activity
  unidash-activity.sh   the shell hook `install --activity` writes to /etc/profile.d
  pawnio/               the signed driver the Windows exe embeds for CPU temperatures
  packaging/            nfpm (deb/rpm/apk), the tar.gz install.sh, the Inno Setup script
  build.sh              tests, then every package and setup wizard, into dist/
  dist/                 the installers and the signed manifest.txt the API image copies
                        to /srv/agent-updates and serves at /api/agent/updates
src/
  metrics.js            per-OS metric dialects: puts together the modules below
  metrics/              linux.js, windows.js, network.js (one dialect each), promql.js
                        (selectors, escaping, scoping), platforms.js (WSL, VM)
  config.js             alert rules, thresholds, sort/group options
  index.css             design tokens
  themes.css            the Aurora Glass palette, laid over those tokens
  fleet.css             the fleet grid and server page, then the board, the
                        panel views, the rail controls and the admin panel
  lib/views.js          the per-panel view catalogues, as data
  lib/board.js          the board's layout: panel keys, widths, order, as pure functions
  lib/storage.js        the one place a storage key's namespace is decided
  lib/focusable.js      the one selector for "what can take focus", for dialogs, the action ball and charts
  lib/fleet.js          list filtering, sorting, grouping
  lib/prometheus.js     PromQL client
  lib/inventory.js      inventory API client
  lib/diagnostics.js    the API's own health, performance and database, and the audit log
  lib/clientErrors.js   reports a panel or a script failing in a browser (POST /api/client-errors)
  lib/audit.js          the audit log viewer's filters and detail, as pure functions
  lib/workbook.js, lib/xlsx.js     Export data (an Excel workbook) and its dependency-free writer
  lib/workbook/         its parts: serverReport.js, serverSheets.js, auditLog.js, and
                        blocks.js (the look and the Sheet builder, shared with the fleet's)
  lib/fleetWorkbook.js  the fleet's Export data, on the same writer
  lib/availability.js   availability over 7 and 30 days, as pure functions
  lib/incident.js       the incident PDF
  lib/specs.js, lib/partitions.js  the Specifications rows and the Partitions list, as pure functions
  lib/reveal.js         whatever opens scrolls itself into full view
  hooks/usePrometheus.js  shared refresh clock, fetching, fleet join: re-exports
                        hooks/prometheus/ (fetch, refresh, queries, stack, alerts, fleet)
  hooks/useBoardLayout.js the two boards' state, and their attributes on the page
  components/
    BoardPanel.jsx      a panel's root, strip and toolbar when it sits on a board;
                        BoardWidget, the same around a server page's section
    BoardControls.jsx   Edit layout, behind the three dots at the foot of the rail;
                        the edit bar's Widgets checklist
    EditBar.jsx         the bar across the page while a board is being edited
    StackViews.jsx      the monitoring stack's layout picker, rendered by StackPanel
    AuditLog.jsx        the audit log, a tab of the admin panel
    ConfigCount.jsx     the configuration-problem count on Admin panel and its Monitoring stack tab
    AdminPage.jsx       the Super Admin's panel (#/admin): users, audit, services,
                        monitoring stack, storage and backups, agents behind
    StackPanel.jsx      its Monitoring stack tab
    ActionDock.jsx      the round button and its panel, fixed bottom right
    ServerActions.jsx   the server page's actions, in an ActionDock
    FleetActions.jsx    the overviews' actions: Export data, digest, monthly report
    InfoTip.jsx         a section's note behind an "i"
    Tour.jsx            the first-run tour (lib/tour.js: its steps and when it starts)
    serverDetail/       the server page's header rows, banners, charts and stat cards
    stackPanel/         the admin panel's Monitoring stack blocks (its polling is
                        hooks/useStackDiagnostics.js)
    fleetOverview/      the fleet card, its rings and bars, the table views' heading
../unidash-sandbox/   OUTSIDE this repo: the scratch page for the next UI.
                      Imports this src/, stores under unidash.sandbox.*
```

**All of UniDash's own data lives in PostgreSQL** (`app/db.py`): the server
inventory (`app/store.py`, the `servers` table), accounts, domains and grants,
settings, the audit log, acknowledgements, maintenance windows, the agents'
keys, the one-time enrolment codes, the weekly digest's last slot and the
last 30 days of server activity (`activity_events`). The
inventory, the keys, the codes and the digest were JSON files in the data
directory until schema v9 (2026-09-27); each store imports its old file into
its empty table on the first start and deletes it. The accounts moved first,
because the JSON version had three real gaps once multi-user accounts
existed: one writer only (a thread lock that held because the API runs a
single uvicorn worker), no audit trail, and no referential integrity — a
grant and a domain were two files that could disagree, and `forget_domain()`
existed to hand-emulate `ON DELETE CASCADE`.

What is still a file, each for a reason: the mirrors (below); the sign-outs
held through a database outage (`held_signouts.json`, until the database
answers); Prometheus's file_sd documents, which Prometheus reads from
disk and the API rewrites from the table on every change; and the activity
archive, one gzip JSON-lines file per server per day for rows older than 30
days, in a plain host folder outside the volumes (`/archive` in the API,
`UNIDASH_ARCHIVE_HOST_DIR`) - OPERATIONS.md, "Server activity".

**If Postgres is unreachable the API does not stop.** Every write also lands in
a JSON *mirror* in the data directory, and when the database cannot be reached
the stores read that instead: people can still sign in and watch the fleet,
Prometheus keeps scraping it, the dashboard says so in a banner, and anything
that would write refuses with a 503 - an agent's announcement included. The
mirror is never read back into Postgres. A failed connection also opens a
short circuit breaker, so a database that is down costs one timeout every few
seconds rather than one per request — degraded has to be fast to be worth
having.
