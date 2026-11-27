# Running UniDash

Day two for the container stack: is it up, where the logs are, its settings,
backups and restores, rotating a secret, upgrading and rolling back, and what
to do when something is wrong. Setting it up the first time is
[docs/containers.md, "Containers"](docs/containers.md#containers).

Every command runs from a copy of the repository on the Docker host (the
directory with `docker-compose.yml`). Any copy will do, a fresh clone
included: compose finds the stack by its project name, `unidash-prod`
(`name:` in docker-compose.yml, so no `-p` is needed; the volumes are
`unidash-prod_settings`, `unidash-prod_pgdata` and so on), and nothing
the running stack needs is kept in the checkout - every setting and secret is
in the `settings` volume (below). The one thing a fresh clone lacks is an
optional `.env`, which matters only if it turned on the backup-share override
or a non-default `UNIDASH_VERSION`. Anything marked **admin** needs a signed-in
administrator session; sign in once and pass `-b cookies.txt` afterwards:

```bash
curl -s -c cookies.txt -H 'Content-Type: application/json' \
  -d '{"username":"you","password":"..."}' https://unidash.crimsoni.com/api/auth/login
```

(Add `-k` only while the stack is still on its self-signed certificate.)

---

## Is it up?

```bash
docker compose ps
```

Nine services, all `running` and all `(healthy)`: `postgres`, `api`,
`prometheus`, `alertmanager`, `snmp-exporter`, `events`, `web`, `scheduler`,
`control`. Each has a healthcheck, so
"running" without "healthy" is already a finding - `docker compose ps -a`
also shows ones that exited.

```bash
curl -s https://unidash.crimsoni.com/api/health
```

`status: ok` plus the database's reachability and latency, Prometheus'
readiness, the server count, and whether the targets file is writable. It
answers **503** when the targets file cannot be written, because the API is
then up and useless. It never needs a session, so any probe can use it.

None of this can tell you UniDash is down while you are not looking - and
nothing inside the stack can tell anyone, because it is down with it. That is
the **outside check**: one or two monitored machines whose agent has the Cliq
webhook, and which post to Cliq themselves when `/api/health` has not
answered (or has not said `ok`) for about three minutes, and again when it
does. Which machines watch, and when each was last heard, is in the admin
panel's Monitoring stack tab (**Outside check**); `OutsideWatcherSilent` fires when one has gone
quiet for ten minutes. Setting one up is the agent's `--watch-webhook`
install flag, switching it off a re-run with an empty one (agent/README.md,
"Install"). Afterwards, `UniDashWasDown` names the
window from the scheduler's side.

Restart one service with `docker compose restart api` (or `web`,
`prometheus`, ...). Nothing else needs to restart with it: web re-resolves the
other services' addresses every few seconds, so an API that comes back on a
new address is found again without touching web.

---

## Logs

Every service logs to stdout; Docker keeps them, **capped at 5 files of
10 MB per container** (`x-logging` in docker-compose.yml), so no log can fill
the disk.

```bash
docker compose logs -f api                  # follow one service
docker compose logs --since 1h web          # the last hour of nginx
docker compose logs api 2>&1 | grep -E 'ERROR|WARNING' | tail -20
```

| Service | What is in it |
| --- | --- |
| `api` | Everything the API decides and every problem it hits. Every line carries the correlation id that also appears in `/api/performance` - that is how you follow one slow request from the timing back to its log lines. Plain text by default; `json` (`docker compose run --rm settings set api UNIDASH_LOG_FORMAT json`, then `docker compose restart api`) writes one JSON object per line, for a log shipper. |
| `web` | nginx: which certificate it serves and whether HSTS is on (at start), then the access log and proxy errors. |
| `scheduler` | One JSON line per backup and restore drill: job, exit code, duration, the last lines of output. |
| `prometheus`, `alertmanager` | Their own; rule and delivery failures show up here. |
| `control` | A `started` line, then one JSON line per request it carries out (a restart, an image or build-cache clean-up) with its outcome. |

**The access log is filtered, not rotated harder.** About 90% of the requests
nginx serves are the dashboard polling itself. A `map` in
`deploy/compose/nginx.conf` drops the polling and keeps everything else -
writes, sign-ins, redirects, anything non-routine - keyed on the method as well
as the path, so `GET /api/servers` (the poll) is dropped while
`POST /api/servers` (somebody adding a machine) is kept.

---

## Metrics and performance

```bash
curl -s -b cookies.txt https://unidash.crimsoni.com/api/metrics       # admin, Prometheus format
curl -s -b cookies.txt https://unidash.crimsoni.com/api/performance   # admin
```

`/api/metrics` answers an admin session, a direct loopback scrape, and
Prometheus presenting the token in `prometheus/metrics_token` in the settings
volume (the `unidash_api` scrape job). `/api/performance` is the last few hundred
requests: p95 per route and the slowest one named by its correlation id.

In the dashboard both are in the admin panel's **Monitoring stack** tab
(`#/admin/stack`, Super Admins), with the Database block beside them, a **Backups** block (the scheduler's status file
as words: last backup and its size, next run, the restore drill, the last
downtime; `/api/backups`, admin-only), a **Web front** block (uptime and the
certificate's expiry, marked when it is the self-signed fallback), and a
"Restarts (1h)" row on every service, counted as UniDashServiceRestarting
counts them.

The web front's status port (`web:8081`, never published; the `unidash_web`
scrape job) reports its connections, when it started, and when the
certificate it serves expires -
`unidash_tls_certificate_expiry_timestamp_seconds`, labelled
`source="mounted"` (from the settings volume) or `"generated"` (the
self-signed fallback). `deploy/compose/web-status.sh` works both out once at
start, from the certificate nginx actually loaded; a renewed certificate in
the volume shows only after `docker compose restart web`, as it does to
browsers.

---

## Alerts

```bash
curl -s -b cookies.txt https://unidash.crimsoni.com/alertmanager/api/v2/alerts   # admin
```

The rules live in `prometheus/alert.rules.yml`. Firing alerts are relayed to
Zoho Cliq by the API, not by Alertmanager directly. Where it posts is kept
on the admin panel's **Cliq notifications** tab (Super Admin), in two
sections: **Webhooks** - a channel's incoming-webhook link, the message
appears in that channel - and **Bot** - a bot's incoming-webhook link, the
message goes to the bot's subscribers as a direct message. Each is a name
and a link, in use from the next message, no restart; the link is shown
masked once saved (it is a credential - anyone holding it can post as
UniDash). On every row: **Test** posts one line there alone; **Weekly
digest** and **Monthly report** send that report there now (neither counts
as the scheduled one); **Rename**; **Delete**; and **Make default**. Every
alert and acknowledgement note goes to every target; the scheduled weekly
digest and monthly report go to the default target when one is set, and to
every target while none is. One target refusing a message does not stop the
others, and `UniDashNotificationsFailing` counts the one that failed.
`UNIDASH_CLIQ_WEBHOOK_URL` in the API's settings (`docker compose run --rm
settings set api UNIDASH_CLIQ_WEBHOOK_URL '<url>'`, then `docker compose
restart api`) still works and is posted to as well; it is simply no longer
the only way. Set `UNIDASH_NOTIFY_DRY_RUN` to `1` the same way to log the
message instead of sending it, which is how to test the relay without posting
to any channel.

Every message shows UniDash's bolt mark as its picture
(`backend/app/assets/cliq-avatar.png`, 256 px, sent inside the message as a
data URI: Cliq fetches a bot image URL from Zoho's servers, and this dashboard
is not reachable from the internet). `UNIDASH_CLIQ_BOT_IMAGE` set to an https
URL uses that image instead; `off` sends none.

Each group arrives as a Cliq card: one alert as labelled fields (Server,
Address, Reading, Limit, Firing for, Domain - the address and domain looked up in the inventory) with buttons to the server and the alert list; a
group as one field per server with its reading (a bullet each when the rule has
none), the first eight named and the rest as a list; resolved in the same shape
with how long it lasted. No tables: Cliq stretches a card holding one to the
full width of the chat. The reading and the limit are the rules'
`value` and `threshold` annotations. If Cliq refuses a card (HTTP 400) the
same alert is resent as plain text and the API logs a warning.

**Silencing.** From the dashboard first: the bell-with-a-line button on the
alert's row in **Active alerts** (a reason is required; the dialog shows the
matchers), or **Acknowledge** to tell the channel you have it without stopping
delivery. Planned work is a **maintenance window** rather than a silence - the
**Maintenance** button on a server's page, or the clock beside a domain in the
Domains dialog - so it ends on its own and says why. Every one of these is in
the audit log (`alert.silenced`, `alert.acknowledged`, `maintenance.created`,
...). Alertmanager's own UI (`https://unidash.crimsoni.com/alertmanager/`,
admins only) is the second resort, for what the dashboard does not offer -
negative matchers, an arbitrary label set - and a silence made there shows on
the dashboard like any other. A maintenance window's silence expired in
Alertmanager's UI comes back within a minute; end the window instead.

```bash
curl -s -b cookies.txt https://unidash.crimsoni.com/api/alerts/silences   # what is silenced, and why
curl -s -b cookies.txt https://unidash.crimsoni.com/api/maintenance       # open and planned windows
```

A weekly window's time is read in the zone of the browser that made it. The
fallback, and the clock on "Acknowledged by mihir, 14:05" in Cliq, is the API's
`TZ` - Asia/Kolkata on a new install, from `api/api.env` (`docker compose run
--rm settings set api TZ <zone>`, then `docker compose restart api`); keep it
the same zone as `ops/ops.env`.

### The weekly digest

Monday 09:00, one card to the same Cliq channel: the last seven days'
downtime, noisiest alerts, disks filling within 30 days and pending security
updates ([docs/alerting.md, "The weekly digest"](docs/alerting.md#the-weekly-digest)). Set in the API's settings like the
webhook, then `docker compose restart api`:

| Setting | Default | |
| --- | --- | --- |
| `UNIDASH_DIGEST` | `1` | `0` turns it off. |
| `UNIDASH_DIGEST_DAY` | `mon` | `mon`..`sun`. |
| `UNIDASH_DIGEST_TIME` | `09:00` | Local time, `HH:MM`. |
| `TZ` | `Asia/Kolkata` | The zone the day and time are read in - an IANA name such as `Asia/Kolkata`. The API's own; the one in `ops/ops.env` is the scheduler's. |

```bash
docker compose run --rm settings set api TZ Asia/Kolkata
docker compose run --rm settings set api UNIDASH_DIGEST_TIME 09:30
docker compose restart api
```

To send one now: **Weekly digest** under "Send to Cliq now" behind
the overview's round button (Super Admins), or from the host

```bash
docker compose exec -w /srv/backend api python /srv/deploy/compose/with_settings.py \
  python -m app.digest --now        # or --print: build the card, send nothing
```

(`with_settings.py` loads the API's settings, which `exec` does not.) Neither
counts as the week's digest, so Monday's still goes. With
`UNIDASH_NOTIFY_DRY_RUN` on, or no webhook, the digest is logged instead of
sent. Which week went last is in the database (`app_state`, key `digest`);
delete that row to have this week's sent again (within a day of the slot):
`DELETE FROM app_state WHERE key = 'digest'`. A digest Prometheus cannot answer
for is not sent and is retried every 15 minutes - the API log says why
(`the weekly digest could not be sent`). A failure to reach Cliq is counted
with the alert relay's, so `UniDashNotificationsFailing` covers it too.

### The monthly availability report

The 1st at 09:00, one card to the same channel about the calendar month gone
(`backend/app/monthly.py`): the fleet's availability, each domain's, the
servers that were least available, the downtime in all and how many outages
(each time a machine went from answering to not); network devices by kind
(switches, routers, UPSs...), since they have no domain. The month is midnight
to midnight in the API's `TZ`, the digest's zone - so August in Asia/Kolkata
starts at 18:30 UTC on 31 July.

| Setting | Default | |
| --- | --- | --- |
| `UNIDASH_MONTHLY_REPORT` | `1` | `0` turns it off. |
| `UNIDASH_MONTHLY_REPORT_DAY` | `1` | Day of the month, `1`..`28` (every month has those). It reports the month before. |
| `UNIDASH_MONTHLY_REPORT_TIME` | `09:00` | Local time, `HH:MM`. |

It goes once a month by the digest's rule and through the same code: the
month's slot is recorded in the database (`app_state`, key `monthly_report`,
beside the digest's `digest`), a restart sends nothing, nothing is sent while
the database cannot say whether it went, a report missed by more than a day is
skipped, and one Prometheus cannot answer for is retried every 15 minutes
(`the monthly report could not be sent` in the API log). To have a month sent
again, within a day of its slot, at a psql prompt ("The database", below):
`DELETE FROM app_state WHERE key = 'monthly_report';`

To send one now: **Monthly report** under "Send to Cliq now" behind
the overview's round button (Super Admins); `POST /api/reports/monthly/send[?month=YYYY-MM]`), or from the host

```bash
docker compose exec -w /srv/backend api python /srv/deploy/compose/with_settings.py \
  python -m app.monthly --now       # --month 2026-08 for another; --print: build the card, send nothing
```

Neither counts as the month's report. Audited as `monthly_report.sent`.

**As a workbook**: the Availability view's **Monthly report** (anyone signed
in) picks a month - the previous one by default - and downloads
`unidash-availability-YYYY-MM.xlsx`: a summary sheet, then a sheet per domain
and per kind of device. It reads `GET /api/reports/monthly?month=YYYY-MM`,
narrowed to what the account may see exactly as the inventory is (a viewer of
one domain gets that domain; a network account the network devices); the
Cliq card is the whole fleet. The current month may be picked, and is
reported so far.

**Whole months, with 30 days of history.** Prometheus keeps 30 days
(`PROM_RETENTION=30d`), so on the 1st it no longer holds the first day or so of
a 31-day month. The API writes each finished day's figures per machine to the
`availability_daily` table (hourly, from startup; the first start fills in
every day Prometheus still holds), kept 32 days, and the report adds up those
days and asks Prometheus only for what comes after the last of them - so the
report on the 1st covers the whole month. A month downloaded later than the
2nd of the next month, or one from before the summary existed, is back to what
Prometheus holds, and the card and the workbook say how much of it is on
record ("... of the month's 31 days"). Outages are counted within each day.

A figure counts only the time a machine was active and Prometheus was
recording, as the Availability view's do. A machine that is inactive now keeps
its figures in its domain but is not named among the least available, nor
counted as unreachable.

The stack also watches itself (the `unidash-stack` rule group):

| Alert | Means |
| --- | --- |
| `Watchdog` | Always firing, on purpose; dropped by Alertmanager. It shows the rules are being evaluated. It is not sent to any outside service - see `UniDashWasDown`. |
| `UniDashWasDown` | The stack was not running (host off or asleep, Docker stopped) for more than 5 minutes, and is back. One message naming the window - "UniDash was not running from A to B" - because no other alert could be sent during it. Fires for 30 minutes after recovery. |
| `OutsideWatcherSilent` | An outside watcher - a machine whose agent tells Cliq when UniDash stops answering - heard from within the last week has not announced for 10 minutes (warning). Until it is back, nothing would report UniDash itself being down. A watcher switched off on purpose is forgotten at once and does not fire. |
| `PrometheusTargetMissing` | The API, Alertmanager, the web front (its internal status port, `web:8081`), snmp-exporter or the events receiver stopped answering Prometheus for 5 minutes. For the API, a 403 means the metrics token does not match. |
| `UniDashServiceRestarting` | `api`, `web`, `prometheus`, `alertmanager` or `scheduler` restarted more than twice in an hour (warning): a crash loop that never stays down long enough for `PrometheusTargetMissing`. A deploy restarts each service once, so one or two deploys never fire it; three in an hour do. Counted from each process's start time (the web front's and the scheduler's are published for it), as drops in uptime, so Docker Desktop's drifting boot clock is not a restart. |
| `UniDashDatabaseDown` | The API has not been able to query PostgreSQL for 5 minutes: it is running degraded, read-only from its mirror. |
| `UniDashDatabaseLongTransaction` | A transaction on the database has been open for over 10 minutes, for 5 (warning): it holds back vacuum and may block writes. |
| `UniDashDatabaseDeadlocks` | Postgres broke a deadlock in the last hour (warning); each is a write that failed. |
| `UniDashDatabaseConnectionsHigh` | Over 80% of `max_connections` in use for 10 minutes (warning): something is leaking connections. |
| `UniDashAPIErrors` | More than 5% of the API's requests over 10 minutes ended in a 5xx, for 5 minutes (warning). Not counted: the Cliq relay, whose 502s are `UniDashNotificationsFailing`'s. |
| `UniDashAPISlow` | The API's p95 response time over 10 minutes has been above 1 second for 15 minutes (warning). Not counted: sign-in, password change, setup and the account routes (argon2 is slow on purpose), the Cliq relay and the network scan. |
| `UniDashClientErrors` | Browsers showing the dashboard reported more than 20 errors in an hour (warning): panels that failed to draw, exceptions or promise rejections nothing caught. See "Errors in people's browsers" below. |
| `UniDashHostDiskFilling` / `UniDashHostDiskFull` | The disk Docker keeps every volume on is over 85% / 95% full. |
| `AlertmanagerNotificationsFailing` | Alertmanager cannot deliver - usually a wrong webhook token, or the API down. |
| `PrometheusRuleEvaluationFailures` | A rule errors, so the alert it defines can never fire. |
| `PrometheusConfigReloadFailed` / `AlertmanagerConfigReloadFailed` | A configuration reload failed and the previous configuration is still running (warning, after 10 minutes). |
| `PrometheusTSDBCompactionsFailing` | A compaction failed in the last 3 hours (warning): the database outgrows its retention - usually a full disk or a damaged block. |
| `PrometheusAlertmanagerUnreachable` | Prometheus has failed to hand alerts to Alertmanager for 10 minutes (critical): nothing is delivered, though the Active alerts panel still shows this. |
| `PrometheusNotificationsDropped` | Prometheus threw alerts away without a send error - its queue overflowed (warning). |
| `PrometheusScrapeNearTimeout` | Every scrape of a target for 15 minutes took over 8 seconds, against the 10-second timeout (warning). For a fleet machine it carries the machine's labels, so it is scoped to its domain; inactive machines are left out. |
| `BackupStale` / `RestoreDrillStale` / `RestoreRehearsalStale` | No good backup in 26 hours / no good drill in 8 days / no good restore rehearsal in 40 days (warning). Also what fires if the scheduler itself has died, and (`BackupStale`) if its status file is missing altogether. |
| `BackupFailed` | The last backup or drill exited non-zero. |
| `RestoreRehearsalFailed` | The last monthly rehearsal could not bring UniDash back from the newest backup, or could not run (exit 2). The reason is in the Monitoring stack tab and in the scheduler's `--show` (`last_reason`). |
| `BackupHistoryMissing` | The newest good backup went ahead without Prometheus's history or Alertmanager's silences (warning) - Prometheus did not answer, or a volume is not mounted. The database in it is fine. |
| `BackupShrank` | The newest good backup's database dump is under half the size of the one before (warning). A mass deletion, or a dump missing data; clears with the next good backup. |
| `BackupSchedulerDown` | The scheduler has not written its status file for 10 minutes: no backup will run. |
| `UniDashNotificationsFailing` | The API accepted alerts but could not hand them to Cliq. |
| `UniDashCertificateExpiring` / `UniDashCertificateExpiringSoon` | The certificate the web front serves (from the settings volume) expires within 30 days (warning) / 7 days or has expired (critical). Renew as in deploy/CERTIFICATE.md; it clears after `docker compose restart web`. The self-signed fallback never fires these. |

Both API rules wait for at least one request every ten seconds: the
healthcheck and the scrape alone make fewer, so an API nobody is using never
fires on a stray error or one slow request.

The databases the fleet's machines run have their own group,
`unidash-database`, read from the agent on each machine (the `unidash_db`
job asks it for one database at a time; SQL Server's counters are on the
Windows agent's own page) - see [agent/README.md,
"Databases"](agent/README.md#databases). Each is scoped like the host rules:
only on an active machine that is answering, so a database on a machine that
is down is `ServerDown`'s page, not a second one. Each carries `engine` and,
when the database has a name, `db_name`.

| Alert | Means |
| --- | --- |
| `DatabaseDown` | The agent answers but has not been able to connect to the Postgres or MySQL database for 2 minutes (critical). The machine is up; the database is stopped, refusing the monitoring role, or out of connections. |
| `DatabaseExporterDown` | Prometheus cannot scrape the database page from an agent that is otherwise answering, for 5 minutes (warning) - usually a database listed in the dashboard under a name the agent's `agent.json` does not have. Nothing is known about the database meanwhile, and every rule below is silent for it. |
| `DatabaseConnectionsNearLimit` | Over 85% of `max_connections` in use for 10 minutes (warning), Postgres or MySQL. SQL Server publishes no limit, so it has none. |
| `DatabaseReplicationLag` | A replica more than 5 minutes behind its primary for 5 minutes (warning). |
| `DatabaseReplicationStopped` | A MySQL replica's IO or SQL thread not running for 5 minutes (warning) - the case the lag rule cannot see, because a stopped replica reports no lag at all. |
| `DatabaseLongRunningQuery` | A transaction open for over 10 minutes (warning): Postgres (including a session idle in a transaction; `pg_dump` and autovacuum are left out), MySQL (a query running that long, from the processlist), SQL Server (its longest-transaction counter). |
| `DatabaseLocksHigh` | More than 5 sessions waiting on locks for 5 minutes (warning) - a queue behind one holder. |
| `DatabaseDeadlocks` | Deadlocks happening for 15 minutes (warning); each cancelled a transaction. |
| `SQLServerPageLifeExpectancyLow` / `SQLServerBufferCacheHitRatioLow` | SQL Server's buffer pool too small for its work: pages lasting under 5 minutes / under 90% of reads from memory, for 15 minutes (warning). |
| `DatabaseBackupStale` | A database's backup timestamp - which its backup job publishes itself, `unidash_database_backup_timestamp_seconds{db_name}` - is over 26 hours old (warning). Never fires on a host that does not publish one. |

### Tuning a host that alerts all the time

A machine that fires `HighMemory*`, `HighCPU*` or `DiskFull*` permanently is
usually being held to the wrong line, not failing. First give it the right
**Role** on its page - a SQL Server or Oracle box is `database` (memory 95%
instead of 80%), a file or backup server `file` (disk 92% instead of 85%), a
web front `web` (CPU 85%). If the role's line is still wrong for this one
machine, set its own in the page's **Alert thresholds** panel; blank fields
keep the role's. Both take effect at Prometheus' next scrape of the API (30
seconds): nothing is reloaded or restarted, and the change is in the audit
log with the old and new values (`/api/audit?action=server.changed`).

To see what a host is judged by, and whether Prometheus has it:

```bash
curl -s -b cookies.txt https://unidash.crimsoni.com/api/servers | jq '.[] | {name, role, effective_thresholds}'
# in the Query view, or the Prometheus console:
#   unidash_threshold{server_id="<id>"}
#   unidash:memory_percent{server_id="<id>"}
```

No `unidash_threshold` series at all means Prometheus cannot scrape the API
(`PrometheusTargetMissing` says so too); the rules then fall back to the old
fixed lines - 80% CPU and memory, 85% disk - rather than go quiet, and an
alert's Limit reads that fixed line. The role defaults themselves are in
`backend/app/thresholds.py`, mirrored in `src/lib/thresholds.js`
(`backend/tests/test_thresholds.py` fails if the two differ); changing them
is a code change and a deploy.

The figures the rules compare are recorded every 30 seconds by the
`unidash-fleet` group (`unidash:cpu_percent`, `unidash:memory_percent`,
`unidash:disk_percent`), which the fleet cards read as well. For the first
evaluation after Prometheus starts there are none yet; the cards ask the raw
expressions meanwhile, and the CPU and memory alerts wait for the first
recorded value.

---

## Disk, CPU, memory

```bash
docker stats --no-stream                   # per container, against its limit
docker system df -v                        # images, volumes, build cache
```

Every service has a memory and CPU ceiling in docker-compose.yml. Prometheus
has the largest (4 GB), because its memory grows with the number of series,
which is the fleet size times what each exporter publishes. A container that
hits its memory limit is killed and restarted - `docker compose ps` shows the
restart, `docker inspect <container> --format '{{.State.OOMKilled}}'` says why.

Things that grow on their own, and their bounds:

| What | Where | Bound |
| --- | --- | --- |
| Container logs | Docker's log files | 5 x 10 MB per container |
| Backups | `backups` volume (and the share) | a week: the newest 7 verified runs, none older than 7 days but the newest; failed runs deleted after 7 days; the TSDB archive only in the newest 3 |
| Prometheus TSDB | `promdata` volume | `PROM_RETENTION` (30d) |
| TSDB snapshots | `promdata` volume, `snapshots/` | removed by Prometheus's entrypoint two hours after the backup took them |
| Audit log | `audit_log` table | **30 days** at most, pruned daily by the API |
| Handled alerts | `alert_events` table: every acknowledgement, silence, and either taken back | **30 days**, pruned daily by the API (app/handled.py) |
| Daily availability | `availability_daily`, `availability_days` tables: each machine's figures per day, for the monthly report | **32 days**, pruned hourly by the API (app/monthly.py) |
| Restore snapshots | `backups` volume, `pre-restore-*`; for the history, `pre-restore-*` inside `promdata` and `amdata` | never pruned - delete by hand once a restore is checked |

The audit log's retention is `UNIDASH_AUDIT_RETENTION_DAYS` (default 30, and
never more: a larger value or `0` is held to 30). The API deletes rows past the window once at startup and
then every 24 hours, logs how many went, and writes an `audit.pruned` row so
the log itself records when and by what rule it was trimmed. It is a hard
delete, by decision - the rows past the window are not wanted, and an archive
nobody reads would be one more thing to secure. Anything that must outlive the
window is in the nightly backup, which has the whole table as of that night.

### Sizing a fleet

Measured on this install (2026-09-27): a Windows host stores about 5,200
series before the service drop below and about 2,000 after it; a Linux host
about 1,000-1,500; a network device about 200 plus about 20 per port. At one
sample every 30 s, a month of history costs about 2.6 bytes per sample on
disk, and Prometheus needs about 4 KB of memory per live series.

| Fleet | Series | TSDB, 30 days | Backups (3 hold the TSDB, about a third its size each) | Prometheus memory |
| --- | --- | --- | --- | --- |
| 100 servers (60 Windows, 40 Linux) + 30 devices | ~200,000 | ~50 GB | ~50 GB | ~1-2 GB |
| 250 servers + 60 devices | ~500,000 | ~120 GB | ~120 GB | ~2-4 GB |

So a 500 GB disk holds a fleet of a few hundred with room to spare; the
Prometheus memory limit in docker-compose.yml (4 GB) is the first thing to
raise past about 300 servers. Most of a Windows host's series used to be its
service list - one series per service per state and per start mode - of which
the dashboard reads only `running` and `auto`; the rest is dropped at
ingestion (prometheus.yml, the fleet job's `metric_relabel_configs`), as are
the Linux unit states it does not read.

The Availability view and the monthly figures read the raw `up` history:
about 86,000 samples per server for 30 days, which Prometheus answers in well
under a second for a hundred servers. Its default ceiling is 50 million samples
per query, which that reaches at about 500 servers; past that, hourly
recording rules (backfilled with `promtool tsdb create-blocks-from rules`) are
the change to make.

### Read-only containers

Every container's root filesystem is read-only, and every one has a PID limit
(`read_only` and `pids_limit` in docker-compose.yml; a test fails if a service
lacks either). A process that is broken into cannot rewrite the image it runs
from, plant a binary for next time, or fork until the host gives out. What a
service does write goes to its volumes, or to a small tmpfs (in memory,
counted against the container's memory limit, gone at every restart):

| Service | Writable besides its volumes | Why |
| --- | --- | --- |
| `web` | `/run` (4 MB), `/var/cache/nginx` (32 MB), `/tmp` | `/run` holds nginx.pid and `/run/unidash`, where the start-up scripts write the certificate and key being served, the allowlist, the host and status maps and the HSTS include; `/var/cache/nginx` is nginx's spool for request bodies and for proxied answers too big for its buffers, capped per answer at 16 MB in nginx.conf |
| `postgres` | `/var/run/postgresql` (8 MB), `/tmp` | the server's socket and lock file, also used by the first start's temporary server |
| `api` | `/tmp` | nothing measured writes there - it is a cap rather than a "read-only file system" if a library ever does |
| `prometheus`, `alertmanager` | `/tmp` | likewise; their data is `promdata` / `amdata` |
| `snmp-exporter`, `events` | `/tmp` | a guard; neither writes there (the events receiver writes only to Postgres) |
| `control` | `/tmp` (1 MB) | its heartbeat file, `/tmp/control-beat`, which its healthcheck reads |
| `scheduler`, `backup`, `drill`, `rehearsal`, `restore`, `restore-history` | `/tmp` (64 MB, 8 MB for restore-history) | the rehearsal's restored settings and inventory, removed when it ends |
| `settings-init`, `settings` | `/tmp` | likewise nothing measured |

A service that stops at start with "Read-only file system" names the path it
wanted; it should be one of these, and the fix is a tmpfs line beside the
others, with its reason. `docker cp` into a container no longer works (the
smoke test pipes its probe in on stdin instead). The PID limits sit several
times above what each service uses idle - `docker stats` shows the count - and
docker-compose.yml gives the reasoning for each; a service that reaches its
limit fails to start threads or processes ("Resource temporarily
unavailable", or Go's "failed to create new OS thread") rather than taking the
host with it.

---

## The database

```bash
curl -s -b cookies.txt https://unidash.crimsoni.com/api/database   # admin
docker compose exec postgres sh -c 'psql -U "$(cat /run/unidash/superuser)" -d unidash'   # a psql prompt
```

Version, size, connections against the maximum, cache hit ratio, transaction
and rollback counts, and row counts per table. Cache hit below 95% and latency
over 50 ms are flagged in the UI.

The API's scrape carries the ones worth alerting on, from one cheap query per
scrape and only while the database is up: `unidash_database_size_bytes`,
`unidash_database_connections` / `_max_connections`,
`unidash_database_oldest_transaction_seconds` and
`unidash_database_deadlocks_total` (`UniDashDatabaseLongTransaction`,
`UniDashDatabaseDeadlocks`, `UniDashDatabaseConnectionsHigh`). The oldest
transaction is of the sessions the app role can see - its own, which is the
API and the backup; the drill works in its own scratch database.

PostgreSQL 18, reachable only on the stack's private network - no port is
published. Two roles:

| Role | In the settings volume | Used by |
| --- | --- | --- |
| the superuser, named in `postgres/superuser` (default `postgres`) | `postgres/superuser_password` | the restore drill (it creates a scratch database) and you, from `psql` |
| `unidash_app` | `postgres/app_password` | the API, the backup, restore.py. Owns the `unidash` database; nothing else |

Both passwords are generated on first start and never leave the volume. The
database URLs the API and the backup jobs use (`UNIDASH_DATABASE_URL`,
`UNIDASH_SUPERUSER_URL`) are built from them by the settings tool and rebuilt
whenever either changes, so they are never edited by hand.

The app role exists so that the API - the part of the system that talks to
the network - cannot do anything to the cluster beyond its own tables.

### Moving an existing database to the app role

`deploy/compose/postgres-init/10-unidash-app-role.sh` creates the app role
automatically, but only when Postgres initialises a **new, empty** volume. A
volume created before it existed has a single role, `unidash`, which is the
superuser, and the API used to connect as that. To move it over, once:

```bash
# 1. The settings volume: who the superuser really is on this volume, and the
#    password it already has (the old POSTGRES_PASSWORD). The app role's
#    password is generated for you when the stack starts.
printf '%s' unidash | docker compose run --rm -T settings put postgres/superuser
printf '%s' '<the old POSTGRES_PASSWORD>' \
  | docker compose run --rm -T settings put postgres/superuser_password

# 2. Postgres alone (settings-init runs first and fills in the rest), then the
#    script by hand
docker compose up -d postgres
docker compose exec postgres sh /docker-entrypoint-initdb.d/10-unidash-app-role.sh

# 3. everything else
docker compose up -d
docker compose logs api | grep -i database        # "database ready"
```

The superuser's name matters because the image only creates roles on a new
volume: on an old one, `postgres/superuser` has to name the role that is
really there. Its password matters because the restore drill logs in with it
over the network. If you no longer have it, skip that line and set the
generated one on the role afterwards, as in "Rotating a secret" below.

The script is idempotent: it creates the role if missing, (re)sets its
password from `postgres/app_password` (it reads the `*_FILE` forms compose
passes, so the password never goes through the environment), makes it the
owner of the `unidash` database and hands it every existing table and
sequence. Re-running it is also how a changed app password reaches the
database.

---

## The admin panel

Super Admins open it from the profile menu (**Admin panel**, `#/admin`); no one
else has the entry, and the API refuses everyone else its routes. Eight
sections:

- **Users** and **Audit log** - the same as the dialogs they replace.
- **Services** - each long-running container, as it reports itself: the API
  answering, the database answering its ping, Prometheus scraping the rest
  (`up`), the scheduler's heartbeat, the control service's. **Restart** on any
  of the eight (two steps; the web, api, postgres and scheduler rows say what
  a restart interrupts before you confirm). The answer says whether the
  service was healthy again, and how long it took.
- **Monitoring stack** - what was the popover behind the old "connected" badge
  in the top bar (the badge is gone): configuration problems, Prometheus,
  Alertmanager, the web front, the API and its database, the backups, the
  outside watchers, this host, and the API's slowest routes.
- **Storage & backups** - the database's size, Prometheus's, every backup run
  and restore snapshot with its size, and what Docker's images and build cache
  take. **Back up now** takes a verified backup exactly as the nightly one is
  taken; a run can be deleted, and so can every failed run at once - except
  the newest verified run, which is what a restore needs and is refused
  whoever asks. **Delete old images** removes UniDash release images no
  container uses, keeping the newest 3 of each for `tools/release.py
  --rollback`; **Clear build cache** removes every build cache layer no running
  build holds (the host's, not only UniDash's - it costs the next build a
  few minutes).
- **Archives** - the server activity moved out of the database after 30 days,
  one download per month, with each month's size ("Server activity" below).
- **Agents** - only the machines that are behind: an agent older than the one
  this release ships (read from the signed manifest in the image, so it moves
  with it), or one too old to report its version at all. A machine's own page
  has **Update agent**, which the agent acts on at its next announcement;
  installing the new package by hand on the machine does the same and keeps
  its settings.

The panel reaches neither the backups volume nor Docker itself. It writes a
request to the database's `ops_requests` table, and the one process allowed
to do that kind claims it within 5 seconds, does it, and records the outcome
in the same row, which the panel shows:

- backups: the **scheduler**, the one process that writes backups
  (`docker compose logs scheduler`);
- restarts, images, build cache: the **control** service (`deploy/control.py`,
  `docker compose logs control`), the only container with the Docker socket.

Requests are kept 30 days, and each is in the audit log
(`admin.backup_requested`, `admin.restart_requested`, ...). Asking for the same
thing twice while the first is still on its way is refused (409; the database
holds at most one open request per kind and target). A request a worker was
carrying out when it restarted is closed as **interrupted: scheduler
restarted** (or control) the moment it is back, and one nobody has answered in
two hours as **abandoned**, so neither blocks the next ask. Both workers keep
one database connection open and answer on a fresh one
(`deploy/ops_requests.py`).

**The control service and the Docker socket.** Whoever controls a process
holding `/var/run/docker.sock` controls the host, so the service is built to
make that hard to reach and narrow to use: it listens on no port and has no
token (its only input is a row a Super Admin's request wrote), and its code
has exactly seven Docker calls - inspect a container, list containers,
restart one, list images, delete an image tag without force, read the build
cache's size, and prune build cache - and no run, exec, create, pull, volume or
network call. It touches only
containers and images labelled with its own compose project, so production's
control cannot restart the QA stack or anything else on the host, and it never
restarts itself. Read-only root filesystem, running as root (the socket is
root's) with every capability dropped but DAC_READ_SEARCH, to read `ops.env`;
64 MB.
To do without it: `docker compose stop control` (and remove it from the
compose file) - the panel then says restarting is not possible, and
`docker compose restart <service>` on the host does the same job.

## Who did what

Every privileged change: who, what, to whom, when. Newest first, kept for
`UNIDASH_AUDIT_RETENTION_DAYS` (30, and never more: a larger value or 0 is held to 30).

**In the dashboard:** the admin panel's **Audit log** tab (Super Admins;
`#/admin/audit`, or "Audit log" in the command palette). A table of
when / who / action / subject / detail, filtered by actor, by action (a list of
every action the log holds, or type one; `user.*` is every account change) and
by time (24 hours, 7 days, 30 days - which is the whole log), paged with Newer / Older. **Export
data** saves the rows the filters select - all of them, not just the page on
screen, up to 5,000 - as an Excel workbook.

**From a shell**, the same route:

```bash
curl -s -b cookies.txt 'https://unidash.crimsoni.com/api/audit?limit=50'          # admin
curl -s -b cookies.txt 'https://unidash.crimsoni.com/api/audit?actor=someone'
curl -s -b cookies.txt 'https://unidash.crimsoni.com/api/audit?action=user.deleted'
curl -s -b cookies.txt 'https://unidash.crimsoni.com/api/audit?action=server.*&since=2026-09-20T00:00:00Z'
```

`action` is an exact name, or a family ending in `*`; `since` is ISO 8601
(UTC when it names no zone); `limit` (up to 1000) and `offset` page. The
answer's `actions` lists every action name the log holds.

---

## Errors in people's browsers

A panel that fails to draw shows "This panel ran into a problem" in that one
browser; the dashboard also reports it, and every exception or rejected
promise nothing caught, to `POST /api/client-errors`. Each report is:

- one warning line in the API log - `docker compose logs api | grep "browser error"`
  gives the kind, the page (`#/server/...`), the build, who was signed in and
  the message. The stack is logged at debug only;
- one increment of `unidash_client_errors_total{kind}` (`render`,
  `unhandled`, `rejection`), which `UniDashClientErrors` watches;
- an entry in a list of the last 50, kept in the API's memory (gone on
  restart). The admin panel's Monitoring stack tab has a **Browser errors** row that counts the last 24
  hours; opening it lists those 50 with their stacks. Admins only, or
  `curl -s -b cookies.txt https://unidash.crimsoni.com/api/client-errors`.

Anyone who may read the dashboard can report. A browser sends the same
message once a minute and 20 reports a page load at most; the API takes ten a
minute from one address and 100 from everyone, and answers 429 past that.
The build in each report is the entry chunk's hash (`index-<hash>.js`), so a
report from a tab left open across a deploy says so.

---

## What is it configured with?

```bash
curl -s -b cookies.txt https://unidash.crimsoni.com/api/config   # admin
```

All settings, their effective values, which came from the environment, and
anything wrong or risky about the combination. Secrets are redacted to a length
and their last four characters - enough to tell two keys apart, not enough to
use. **A setting that is not in the list is not one this service reads**, which
is how a typo gets found. The same problems are logged once at startup.

The API reads every line of `api/api.env` in the settings volume, so any
`UNIDASH_*` setting set there reaches it after `docker compose restart api`.
The exceptions are the few that describe the stack's own structure -
where Prometheus and Alertmanager are, `UNIDASH_COOKIE_SECURE`, where the
metrics token and the backup status file are. docker-compose.yml sets those,
and a value compose sets wins over the file, so a settings line cannot move
them.

---

## The settings volume

Every setting and secret the stack uses lives in one Docker volume,
`settings`, and every configuration file is baked into an image. So the
running stack reads nothing from the host, and deleting a folder - the
checkout included - cannot break it or its next restart. (It used to read
`.env`, `certs/` and `prometheus/secrets/` from the checkout. On 2026-09-23
that folder was deleted under a running stack: Alertmanager lost its token and
Cliq alerts stopped at once.) This section is the reference for the volume;
`deploy/compose/settings.py` documents every file and command.

The volume has one directory per consumer, and each container mounts only the
parts it reads:

| In the volume | What it is |
| --- | --- |
| `api/api.env` | the API's `UNIDASH_*` settings, secrets included |
| `ops/ops.env` | database URLs, `TZ` (`Asia/Kolkata` on a new install) and the schedule for the backup, drill and restore rehearsal, and the optional `UNIDASH_BACKUP_KEY` that encrypts the settings in each backup |
| `events/events.env` | the events receiver's database URL (the app role's, kept equal to the API's) and any `UNIDASH_EVENTS_*` setting ("Device events: traps and syslog") |
| `postgres/superuser`, `superuser_password`, `app_password` | the cluster superuser's name and password, and the `unidash_app` role's password |
| `prometheus/metrics_token` | presented by Prometheus when it scrapes the API |
| `alertmanager/webhook_token` | presented by Alertmanager to the API's Cliq relay |
| `web/web.env` | `UNIDASH_HOSTNAME`, `UNIDASH_ALSO_SERVE`, `UNIDASH_ALLOWED_NETS`, and `UNIDASH_TRUSTED_PROXIES` behind a load balancer |
| `web/tls/unidash.crt`, `unidash.key` | the certificate; absent means self-signed |
| `snmp/auths.yml` | the SNMP credentials `snmp-exporter` presents to network devices, as the auth `unidash`; made as v2c community `public` ("Network devices") |

The first `docker compose up` runs the one-shot `settings-init` service before
anything else starts. It creates whatever is missing - both database
passwords, the session signing key, the webhook and metrics tokens, and
`web/web.env` with the defaults - and never replaces a value that exists, so
it is safe on every start. It also keeps the derived values in step: the
database URLs are rebuilt from the passwords, and the API's copy of the
webhook token is copied from Alertmanager's, so the two halves of a secret
cannot disagree. A service that finds its settings file missing stops at once
and says to run `docker compose run --rm settings init`, which is the same
thing by hand.

```bash
docker compose run --rm settings show                          # everything; secrets masked
docker compose run --rm settings set api UNIDASH_SESSION_TTL 900
docker compose run --rm settings unset api UNIDASH_SESSION_TTL
docker compose run --rm settings set ops UNIDASH_BACKUP_TIME 02:30
docker compose run --rm settings set web UNIDASH_ALSO_SERVE 172.23.4.109
docker compose run --rm -T settings put web/tls/unidash.crt < fullchain.pem
docker compose run --rm settings rotate webhook-token          # secret-key | webhook-token | metrics-token | backup-key
docker compose run --rm settings reveal ops UNIDASH_BACKUP_KEY # one value, unmasked - for piping, not for the screen
```

`set`, `unset` and `reveal` take `api`, `events`, `ops` or `web`. Any of the API's
`UNIDASH_*` settings described in the [docs](README.md#documentation) can go in `api`. `put PATH`
copies stdin into the volume - hence `-T`, which lets stdin through. `import`
loads a whole set of values at once ("Moving an install into the settings
volume", below).

Settings are read when a container starts, so restart what reads the file you
changed: `api` for `api`, `scheduler` for `ops` (the on-demand backup, drill
and restore read it fresh each run), `web` for `web` and the certificate,
`events` for `events`, `snmp-exporter` for `snmp/auths.yml`.
`docker compose up -d` on its own restarts nothing here, because the compose
file has not changed.

### Backing it up

**Every backup includes this volume** - encrypted, once a backup key is set
("Encrypting the settings in backups", under Backups). Each run (the nightly one and
`docker compose run --rm backup`) copies it into `settings/` beside the
database dump, with a SHA-256 per file in the manifest that `--verify-only`,
the drill and restore.py check. It holds the only copy of the database
passwords, the session signing key, the enrolment and webhook tokens and the
TLS key: without it a restored database cannot even be opened.

**So a backup is now a secret.** Anyone who can read the `backups` volume or
the share it is copied to can sign session cookies and read the database.
Keep the share as private as the server. The files inside a run are 0600 and
its `settings/` directory 0700, for the uid the backup runs as.

Putting the settings back is opt-in, because it is the one restore that can
lock you out - the passwords must match the cluster they open. It is for a
lost settings volume only (below, and "Restoring"):

```bash
docker compose run --rm restore --latest --with-settings            # the plan
docker compose run --rm restore --latest --with-settings --confirm
```

A separate archive by hand is still useful before a risky change, and is how
the volume moves to another host without a backup run:

The volume is named `<project>_settings`, and the project is `unidash-prod`:
`unidash-prod_settings`. (Volumes named `unidash_*` on this host are from
before the project was renamed and hold nothing the stack reads; check
`docker volume ls --filter name=settings` rather than trusting a name.)

```bash
docker run --rm -v unidash-prod_settings:/s:ro -v "$PWD":/out alpine \
  tar czf /out/unidash-settings.tgz -C /s .
```

The archive holds every secret in plain text: keep it no longer than needed,
or encrypt it (`gpg -c unidash-settings.tgz`) before it leaves the host.

Restoring - on a new host, run any `settings` command first so compose
creates the volume under its own name, then unpack into it:

```bash
docker compose run --rm settings show               # creates the volume; prints nothing yet
docker run --rm -v unidash-prod_settings:/s -v "$PWD":/in:ro alpine \
  tar xzf /in/unidash-settings.tgz -C /s
docker compose run --rm settings show               # check it is all there
docker compose up -d --build                        # or, on a running stack: docker compose restart
```

tar keeps the owners and modes, which matters: the API runs as uid 10001 and
its files are readable by that user only. On Git Bash, prefix the `docker run`
lines with `MSYS_NO_PATHCONV=1`, or it rewrites `/s` into a Windows path.

### Moving an install into the settings volume

An install from before the settings volume kept its values in `.env`,
`certs/` and `prometheus/secrets/`. `settings import` loads them in one step
from JSON on stdin:

```json
{
  "files": {
    "postgres/superuser": "postgres",
    "postgres/superuser_password": "<POSTGRES_PASSWORD>",
    "postgres/app_password": "<POSTGRES_APP_PASSWORD>",
    "alertmanager/webhook_token": "<prometheus/secrets/webhook_token>",
    "prometheus/metrics_token": "<prometheus/secrets/metrics_token>"
  },
  "env": {
    "api": {"UNIDASH_SECRET_KEY": "...", "UNIDASH_ENROLL_TOKEN": "...",
            "UNIDASH_CLIQ_WEBHOOK_URL": "..."},
    "ops": {"TZ": "Asia/Kolkata"},
    "web": {"UNIDASH_HOSTNAME": "unidash.crimsoni.com",
            "UNIDASH_ALSO_SERVE": "172.23.4.109",
            "UNIDASH_ALLOWED_NETS": "172.23.4.0/24 172.23.5.0/24"}
  }
}
```

```bash
docker compose run --rm -T settings import < settings.json
shred -u settings.json                              # it holds every secret
docker compose run --rm -T settings put web/tls/unidash.crt < certs/unidash.crt
docker compose run --rm -T settings put web/tls/unidash.key < certs/unidash.key
docker compose up -d --build                        # or docker compose restart, if already on this version
```

What has to carry over, and why:

- **The database passwords, and the superuser's name** (`POSTGRES_SUPERUSER`,
  if the old `.env` set one). The existing `pgdata` volume already has them;
  freshly generated ones would not match it.
- **`UNIDASH_SECRET_KEY`**, or everyone is signed out once.
- **`UNIDASH_ENROLL_TOKEN`**, if the old install still has one (it is
  deprecated) and any agent still announces with it rather than its own key -
  otherwise such an agent gets 401 until it is re-enrolled with a one-time
  code. Agents holding a key need nothing: the keys are derived from
  `UNIDASH_SECRET_KEY` and bound in the `agent_keys` table, which comes across
  with the database.

The webhook and metrics tokens can carry over or be left out - both halves of
each are in the volume now, and `import` generates whatever is missing. Leave
`UNIDASH_WEBHOOK_TOKEN` and `UNIDASH_DATABASE_URL` out of `env`: they are
rewritten from the files above. Put the certificate in with `put` rather than
in the JSON, which would need every line break escaped. Any other
`UNIDASH_*` line from the old `.env` goes under `api`, and the backup
schedule under `ops`; `UNIDASH_VERSION`, the ports and `COMPOSE_FILE` stay in
`.env` (`.env.compose.example`). Unlike `init`, `import` does overwrite what
is there - that is its job.

---

## Backups

**Automatic.** The `scheduler` service takes a verified backup every day at
02:30, runs the restore drill every Sunday at 04:00 and the restore rehearsal
at 05:00 on the first Sunday of each month, in the `TZ` ops
setting - `Asia/Kolkata` on a new install (the settings tool writes it, so
`settings show` always says which zone is in use). Set an IANA name such as
`Asia/Kolkata`; the schedule follows that zone's wall clock through any
daylight-saving change, and a name the image does not know stops the
scheduler with a message rather than quietly running on UTC.
`UNIDASH_BACKUP_TIME`, `UNIDASH_DRILL_TIME`, `UNIDASH_DRILL_DAY`,
`UNIDASH_REHEARSAL_TIME` and `UNIDASH_REHEARSAL_DAY` (the rehearsal runs on the
first such day of the month) move them. All are `ops` settings, as is the
retention below:

```bash
docker compose run --rm settings set ops TZ Asia/Kolkata
docker compose run --rm settings set ops UNIDASH_BACKUP_TIME 01:15
docker compose restart scheduler
```

**What a backup contains** - this is the one list; everything else points
here. Each run is a directory in the `backups` volume named by its UTC start,
`/backups/2026-09-26T023000Z/`:

| In the run | What | Verified by |
| --- | --- | --- |
| `database.dump` | `pg_dump` of the `unidash` database: the inventory, accounts, domains, grants, settings, the audit log, acknowledgements, maintenance windows, agent keys (enrolment codes' rows left out: a restored code must not let a machine in) | `pg_restore --list` parses it |
| `data/` | the `data` volume: the mirrors (the database's copies for an outage), and on a run from before schema v9 the old `servers.json` and `agent_keys.json` | each file parses as JSON |
| `settings.enc`, or `settings/` without a key | the whole `settings` volume: every password, key and token, and the certificate | SHA-256 per file; the archive must open with the key |
| `prometheus.tar.gz` | Prometheus's TSDB: a snapshot taken through its admin API, head included | it lists, and every block's `meta.json` parses |
| `alertmanager/` | Alertmanager's `silences` and `nflog` | SHA-256 per file |
| `manifest.json` | what is in the run, and that it was verified - written last | |

So a backup holds every secret; keep it private ("The settings volume",
above). The history - the last two rows - is taken after the rest has been
verified and never fails a run: a Prometheus that does not answer, or a data
volume that is not mounted, leaves that part out, the manifest says why
(`"ok": false` and an `error`), the scheduler records it (`last_tsdb_ok`,
`last_tsdb_error`, `last_alertmanager_ok`) and `BackupHistoryMissing` warns.
The database is the part that must not wait on anything.

The TSDB snapshot is taken with `POST /api/v1/admin/tsdb/snapshot`, which is
why Prometheus runs with `--web.enable-admin-api`. That API can also delete
series, so it matters who reaches it: port 9090 is never published, and the
web front refuses `/prom/api/v1/admin/` to every browser, super admins
included (and `/prom/` passes only GET and HEAD anyway). The snapshot is hard
links to Prometheus's blocks plus the head written out as one more block;
the backup reads it through a read-only mount and archives it. It cannot
remove it afterwards - the files are Prometheus's user's (nobody, 65534), in
directories only that user may change - so Prometheus's image does: its
entrypoint (`deploy/compose/prometheus-entry.sh`) deletes snapshots older than
two hours, every ten minutes, as their owner. The backup reports any it finds
older than three hours (`stale_snapshots` in the manifest), which would mean
that sweep has stopped.

The TSDB is by far the biggest part of a run - hundreds of megabytes against
a dump of a few - so only the newest `UNIDASH_BACKUP_KEEP_TSDB` (3) runs that
have one keep their archive; older runs keep everything else, and their
manifest records when the archive was pruned. Counted over runs that have an
archive, so three nights of Prometheus being down never prune the last good
one.

```bash
docker compose exec scheduler python deploy/scheduler.py --show   # last run of each, next run
docker compose logs scheduler | tail                              # one JSON line per run
docker compose run --rm backup                                    # one now, recorded the same way
docker compose run --rm --entrypoint ls backup -l /backups        # what is there
```

**Missed runs are caught up.** If the host was off at 02:30, or over Sunday's
drill, the scheduler runs the missed job once it is back - 10 minutes after it
starts (`UNIDASH_CATCHUP_DELAY`, seconds; `off` disables it), the backup
before the drill. Only a job that is really overdue (last success older than a
day / a week) and has not been attempted in the last hour is caught up, and
it looks again just before running, so an ordinary restart dumps nothing and
a backup taken by hand in the meantime counts.

Every run is verified before it is called a success, each part as the table
above says. A backup nothing can restore from is not a backup.

**Retention** is **a week**, the same locally and on the share: the newest
`UNIDASH_BACKUP_KEEP` (7) verified runs and none older than
`UNIDASH_BACKUP_MAX_AGE_DAYS` (7), except the newest verified run, which is
always kept. The longer grandfather-father-son shape is still available:
`UNIDASH_BACKUP_KEEP_WEEKLY` (0) keeps the newest verified run of each of that
many recent ISO weeks as well, `UNIDASH_BACKUP_KEEP_MONTHLY` (0, this month
included) of that many recent months, and a larger `UNIDASH_BACKUP_MAX_AGE_DAYS`
lets them reach back. Weeks and months
are taken from the run's name (its UTC start), and a period with no verified
run is skipped rather than counted, so a host that was off for a month keeps
its older runs longer, not fewer. Only verified runs count toward any of it; a failed run
keeps its directory for 7 days, so there is something to diagnose, and is
then deleted.

The status file the scheduler writes (`/ops/status.json` in the `opsstatus`
volume) is what the API publishes as `unidash_backup_*` metrics, and what the
`BackupStale`, `BackupFailed`, `RestoreDrillStale`, `RestoreRehearsalStale`,
`RestoreRehearsalFailed` and `BackupHistoryMissing` alerts read. A failed job's
reason is kept in it too (`last_reason`), and the admin panel's Monitoring
stack tab shows the rehearsal's. So a backup that fails, and a
scheduler that has stopped running altogether, both page somebody.

It also records how big each good run is - `unidash_backup_last_size_bytes`
(the whole run), `unidash_backup_last_database_bytes` (its dump) and
`unidash_backup_previous_database_bytes` (the good run's dump before it), and
`unidash_backup_last_tsdb_bytes` (its TSDB archive). A failed run changes none
of them. `BackupShrank` warns when a dump comes out
under half the previous one: a backup that verifies can still be a backup of
much less than there was.

The same file carries the scheduler's heartbeat, rewritten every minute. A gap
of more than five minutes - the host was off or asleep, Docker was stopped -
is recorded in it as downtime (`--show` lists the last ten) and published as
`unidash_downtime_*`, which is what `UniDashWasDown` reports once the stack is
back. That is the stack's own substitute for an outside dead man's switch:
it cannot page while it is down, but it always says afterwards that it was,
and when.

### Encrypting the settings in backups

A backup holds every secret. With a backup key set, the settings go into each
run as one encrypted, authenticated archive (`settings.enc`) instead of plain
files; the manifest still lists each file and its SHA-256, and verification,
the drill and restore.py decrypt the archive and check every one. The
database dump and the inventory stay as they were.

```bash
docker compose run --rm settings rotate backup-key                # makes one, in ops/ops.env
docker compose run --rm settings reveal ops UNIDASH_BACKUP_KEY    # copy it - see below
docker compose restart scheduler
docker compose run --rm backup                                    # "settings  N files, encrypted"
```

**Keep a copy of the key away from this host and away from the backups** - a
password manager. The key lives in the settings volume, and the one restore
that needs it is the one where the settings volume is gone. Without the key,
encrypted settings cannot be restored; the database and inventory still can.

Rotating the key affects new runs only: older runs keep needing the key they
were made with (keep it until they have aged out - with the monthly runs,
about six months). The weekly drill checks the newest run opens with the current key.
By hand, on any machine with Python and the repository:
`python deploy/backup.py --decrypt-settings <run> --out ./settings --key-file -`
(key on stdin) writes the files out.

### A copy on a network share

The `backups` volume is on the same disk as the database. To keep a second
copy on another disk, mount it on the host (a network share over NFS or SMB,
a second disk on a physical host, or a second EBS volume on AWS), mark it once, and turn the override on in
`.env` - it stays there rather than in the settings volume because it tells
compose which files to read and what to mount. Set a backup key first
(above) if anyone else can read that disk. The commands below are for a
Linux host; on Docker Desktop the path must be one Docker
Desktop shares into its VM, and an SMB drive letter has not been proven to
work there.

```bash
sudo mount | grep /mnt/unidash-backups                 # it really is mounted
touch /mnt/unidash-backups/.unidash-backup-share       # once, on the share itself
cat >> .env <<'EOF'
COMPOSE_FILE=docker-compose.yml:deploy/compose/backup-share.yml
UNIDASH_BACKUP_SHARE=/mnt/unidash-backups
EOF
docker compose up -d scheduler
docker compose run --rm backup                          # proves it: "copied ... (verified)"
```

Each verified run is copied to the share, verified again from the copy, and
the share is pruned by the same retention (daily, weekly, monthly). The share must be writable by
uid 10001. If it is missing, unmarked (an unmounted share leaves a bare,
writable mount point behind - the marker is how that is told apart) or not
writable, the local backup still happens but the run exits 3 and
`BackupFailed` fires. `deploy/compose/backup-share.yml` has the details.

**Off the host** is an infrastructure step, not something the stack does,
and it depends on the host: on a physical machine, a second disk or a NAS the
host mounts (above) plus whatever copies that storage off site; on AWS,
scheduled EBS snapshots of the backup volume (Data Lifecycle Manager), which
AWS takes itself. Either way there are no credentials in the stack, no
outbound connection from it, and nothing to add to the compose file.

### Restoring

`deploy/restore.py` puts a backup back: the database (which holds the
inventory) AND the mirrors in the `data` volume. It does nothing unless told
twice: without `--confirm` it only prints the plan, and with it, it refuses
while the API is still running - the API caches the inventory and writes its
mirror back after every change. A run from before schema v9 has its inventory
in `servers.json` rather than in the dump: restore both halves and the API
imports the file into the restored, empty table when it starts.

```bash
docker compose run --rm restore --list                      # restorable runs, newest first
docker compose stop api scheduler
docker compose run --rm restore --latest                    # read the plan
docker compose run --rm restore --latest --confirm          # or --backup /backups/<run>
docker compose start api scheduler
curl -s https://unidash.crimsoni.com/api/health             # database reachable, server count right
```

Before it changes anything it verifies the run again and snapshots what is
there now into `/backups/pre-restore-<time>/`, so a restore can itself be
undone - by hand, from that snapshot, as below (it is a copy, not a verified
run, so restore.py will not take it). The database
is restored in a single transaction: an error leaves it as it was. When the
API starts it rewrites Prometheus' targets from the restored inventory, so
nothing else needs putting back. `--database-only` and `--data-only` restore
one half.

From the share instead of the local volume (with the override on):
`docker compose run --rm restore --backups /share --latest`.

**The history** - Prometheus's TSDB and Alertmanager's silences - is not part
of that restore: `restore` runs as the API's user and writes the database and
the inventory, while these files must belong to Prometheus's and
Alertmanager's user, nobody (65534), or Prometheus cannot compact them. The
`restore-history` service runs `restore.py --prometheus --alertmanager` as
that user, with both data volumes mounted and nothing else. Both services
must be stopped first, and are checked: neither may answer, and Prometheus's
lock on its TSDB must be free - a running Prometheus would write over, or
delete, what is put under it.

```bash
docker compose stop prometheus alertmanager
docker compose run --rm restore-history --latest --prometheus --alertmanager            # the plan
docker compose run --rm restore-history --latest --prometheus --alertmanager --confirm  # or --backup /backups/<run>
docker compose start prometheus alertmanager
```

What was in each volume is moved to `pre-restore-<time>/` inside it (Prometheus
ignores a directory that is not a block); delete it once the charts and
silences are checked. The restored TSDB is the snapshot: history up to the
backup and none after it, and no write-ahead log - Prometheus starts from
the blocks, and its retention trims what has aged out since. Either option
alone restores just that half. Only the newest runs keep a TSDB
(`UNIDASH_BACKUP_KEEP_TSDB`, above); an older run is refused with that
reason. From the share: `--backups /share`, as long as the share's files are
readable by uid 65534 (an SMB mount with `file_mode=0640` is not - copy the
run into the `backups` volume first).

On a **new host** - the old one is gone: build the images ([docs/containers.md,
"Containers"](docs/containers.md#containers)) but do NOT start the stack yet, and mount the share. The
settings have to be back before Postgres first starts, or it initialises
with fresh passwords that the restored ones do not open. Two steps:

```bash
# 1. settings and inventory, starting nothing (--no-deps keeps postgres down).
#    Encrypted settings need the key you kept elsewhere, on stdin (-T):
docker compose run --rm -T --no-deps restore --backups /share --latest \
  --with-settings --data-only --api-url "" --key-file - --confirm < backup-key.txt
# 2. postgres comes up with the restored passwords; then the database
docker compose up -d postgres
docker compose run --rm restore --backups /share --latest --database-only --api-url "" --confirm
# 3. the history, before Prometheus and Alertmanager first start
docker compose run --rm --no-deps restore-history --backups /share --latest \
  --prometheus --alertmanager --prom-url "" --alertmanager-url "" --confirm
docker compose up -d
```

Do this before creating any admin. A run from before 2026-09-24 has no
settings in it; use a hand archive of the volume instead ("The settings
volume", above). If neither exists, let
the first start generate fresh settings: the dump restores into whatever roles
the new install has. Everyone signs in again, because the new
`UNIDASH_SECRET_KEY` does not verify the old sessions. Agents that hold a
bound key keep announcing, as long as the database came back (the
`agent_keys` table is in every dump): a bound key is checked against its stored
hash, not against the signing key. An agent whose key was never bound - or
every agent, if the database was lost as well - is refused, and is re-enrolled by
re-running the installer on it with a one-time enrolment code. So is an agent
that still announces with the deprecated `UNIDASH_ENROLL_TOKEN`, unless you
set the old token again with `settings set api`.

By hand, without the script (for example from a `pre-restore-*` snapshot):

```bash
docker compose stop api scheduler
docker compose run --rm --entrypoint python restore /srv/deploy/compose/with_settings.py sh -c \
  'pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction \
     --dbname "$UNIDASH_DATABASE_URL" /backups/<run>/database.dump \
   && cp /backups/<run>/data/*.json /data/'
docker compose start api scheduler
```

(`with_settings.py` is the launcher that loads `ops/ops.env`, which is where
`UNIDASH_DATABASE_URL` comes from; the restore service's own entrypoint would
run restore.py instead.)

`pg_restore --clean` needs the app role to own the tables it drops, so a
database still owned by the old superuser has to go through "Moving an
existing database to the app role" first.

### The restore drill

`--verify-only` proves a dump *parses*. The drill proves it *restores*:

```bash
docker compose run --rm drill                                        # newest run, now
docker compose run --rm drill python deploy/restore-drill.py --keep-scratch
```

(The second form replaces the command, not the entrypoint: the entrypoint is
what loads `ops/ops.env`, and without it the drill has no superuser URL and
reports "not run".)

It creates `unidash_restore_<timestamp>`, `pg_restore`s the newest run into it,
checks that all six tables and a `schema_version` row came back, that the users
table is not empty, that no grant points at a user or domain that did not
return, compares `users` / `domains` / `user_domains` row counts with the live
database (reported, not failed - the backup is a point in time), and drops the
scratch database. One JSON line per run is appended to
`/backups/restore-drills.log`, and the scheduler records the outcome in its
status file. Exit 0 passed, 1 failed, **2 not run** - a missing credential or
backup, which is the operator's to fix and must not read in the log as a
backup that would not restore. It connects as the superuser
(`UNIDASH_SUPERUSER_URL` in `ops/ops.env`, which the settings tool builds from
the superuser's name and password), because creating a
database is exactly what the app role cannot do.

Run it by hand after any schema change and before any migration, on top of
the weekly schedule.

### The restore rehearsal

The drill proves the dump restores. It does not prove UniDash comes back: that
the settings open, that the API starts on the restored database, that it
serves what was there. The rehearsal does, once a month (the first Sunday,
05:00; `UNIDASH_REHEARSAL_DAY` / `UNIDASH_REHEARSAL_TIME`), from the newest
verified run, beside the live stack and touching none of it:

```bash
docker compose run --rm rehearsal                                          # now, recorded like a scheduled one
docker compose run --rm rehearsal python deploy/restore-rehearsal.py --keep  # leave it all to look at
```

It restores the run's settings snapshot into a temporary directory (decrypting
it with `UNIDASH_BACKUP_KEY` when it is encrypted), the inventory into
another, and the database into a scratch database `unidash_rehearsal_<time>`
the way the drill does. Then it starts the API in a child process on those
three: the restored `api/api.env` as its environment, with every setting that
names a file, a directory or a URL replaced - its data directory, targets file
and database are the restored ones; Prometheus, Alertmanager and the Cliq
webhook are nowhere; reads are open, since nobody's password is known there.
The child runs the API's own start-up (schema check, restores, the file_sd
document) and asks it for `/api/servers` through the ASGI interface. It
passes when:

- the API reached the restored database, and its schema is the version this
  API expects;
- `/api/servers` lists exactly the server ids in the dump's `servers` table
  (or, for a run from before schema v9, its `servers.json`);
- the accounts the API reads are exactly the usernames in the dump;
- the file_sd document was written and parses.

The scratch database is dropped and the temporary directories removed on
every way out, pass or fail (`--keep` leaves both and prints where). The
directories are in the scheduler's `/tmp`, a tmpfs, so the restored secrets
never touch a disk. Each rehearsal appends one JSON line to
`/backups/restore-rehearsals.log`, and the scheduler records the outcome and
its reason; `RestoreRehearsalFailed` fires on a failure, `RestoreRehearsalStale`
when none has passed in 40 days, and the Monitoring stack tab's Backups block shows
the last one - with the reason when it failed. Exit 0 passed, 1 failed, **2 not
run** (no backup, no superuser credential, or encrypted settings and no key),
as for the drill.

---

## Rotating a secret

Nothing here rotates on a clock; each is a manual job, and each one breaks
something specific if the other half is not updated with it. Every value lives
in the settings volume, and every change goes through
`docker compose run --rm settings ...` (shortened to `settings ...` below).
Then restart the services the row names - `docker compose up -d` would not,
since the compose file has not changed - and check `/api/health` and
`docker compose logs api`: the API names every setting it ignored or
defaulted. The next nightly backup carries the change; run
`docker compose run --rm backup` to have it in a backup now.

| Secret | How | Effect of rotating |
| --- | --- | --- |
| `UNIDASH_SECRET_KEY` | `settings rotate secret-key`, then `docker compose restart api` | Every session cookie stops verifying: everyone is signed out. Agents with a bound key are unaffected (the bound key is checked against its stored hash); one issued a key in the last few minutes that has not sent it back yet is refused, and is re-enrolled with a one-time code. No other effect - tokens are stateless HMACs, so there is nothing to migrate. |
| `UNIDASH_ENROLL_TOKEN` (deprecated) | Do not rotate it - retire it: `settings unset api UNIDASH_ENROLL_TOKEN`, then `docker compose restart api` | New machines enrol with one-time codes from the dashboard and then announce with their own agent key, so nothing that holds a key notices. An agent that still announces with the token alone gets 401 on `/api/agent/announce`; re-run `unidash-agent install --code <code>` on it with a one-time code from the admin panel (the current agent has no token path at all). |
| Webhook token | `settings rotate webhook-token`, then `docker compose restart api alertmanager` | Writes `alertmanager/webhook_token` and copies it into the API's `UNIDASH_WEBHOOK_TOKEN` in the same step, so the two halves cannot drift. Restart both: one on the old value and Alertmanager's webhook gets 401 - silently: the alert still fires in Prometheus, and only `AlertmanagerNotificationsFailing` says so. |
| Metrics token | `settings rotate metrics-token`, then `docker compose restart api prometheus` | A mismatch shows as `PrometheusTargetMissing` for `unidash_api`. |
| Backup key (`UNIDASH_BACKUP_KEY`) | `settings rotate backup-key`, copy it (`settings reveal ops UNIDASH_BACKUP_KEY`) to where you keep the old one, then `docker compose restart scheduler` | New runs use the new key; older runs still need the old one - keep it until they have been pruned. |
| `UNIDASH_CLIQ_WEBHOOK_URL` | `settings set api UNIDASH_CLIQ_WEBHOOK_URL '<new>'`, then `docker compose restart api` | It is a credential: anyone holding it can post to the channel. Revoke the old one in Cliq. |
| SNMP community or v3 credentials | `settings put snmp/auths.yml` ("Network devices"), then `docker compose restart snmp-exporter` | The devices hold their own copy. Any device not yet changed to match stops answering and reads down - change the devices and the file together. |
| App role password | below | The database has its own copy; the script sets it. |
| Superuser password | below | The image sets it only on a new volume; after that, the role has to be changed by hand. |

The app role's password - a new value into the volume (which also rebuilds
the database URLs), the script to set it on the role, then everything that
connects as it:

```bash
python3 -c 'import secrets; print(secrets.token_urlsafe(32))' \
  | docker compose run --rm -T settings put postgres/app_password
docker compose exec postgres sh /docker-entrypoint-initdb.d/10-unidash-app-role.sh
docker compose restart api scheduler
```

The superuser's password - the same, with `ALTER ROLE` in place of the script
(inside the container psql connects over the local socket, which does not
ask for the password, so this works whichever value the role has now):

```bash
python3 -c 'import secrets; print(secrets.token_urlsafe(32))' \
  | docker compose run --rm -T settings put postgres/superuser_password
docker compose exec -T postgres sh -c \
  'psql -U "$(cat /run/unidash/superuser)" -d postgres -v pw="$(cat /run/unidash/superuser_password)"' <<'SQL'
ALTER ROLE CURRENT_USER PASSWORD :'pw';
SQL
docker compose restart scheduler
```

---

## Upgrading and rolling back

Every image built here - all six: the API and the web front from their
Dockerfiles, and Postgres, Prometheus, Alertmanager and the snmp-exporter with
their baked-in configuration - is tagged `${UNIDASH_VERSION:-latest}` and labelled with the
git revision it was built from. A release gets its own tag, so the previous
one stays on the host to roll back to. `tools/release.py` names the build
`<date>-<short sha>` (plus `-dirty` from a working copy with changes) and
writes it into `.env`:

```bash
git pull                                            # the new code
docker compose run --rm backup                      # a backup from just before
python tools/check.py --smoke                       # the whole stack, end to end, beside production
python tools/release.py --write-env                 # UNIDASH_VERSION=2026.09.24-708856b, UNIDASH_REVISION=<sha>
docker compose build                                # new images under the new tag
docker compose up -d                                # recreate on it
docker compose ps && curl -s https://unidash.crimsoni.com/api/version
```

`/api/version` (and `unidash_api_build_info` in the metrics) reports the tag
the API was built as; `docker image inspect unidash-api:<tag> --format
'{{ index .Config.Labels "org.opencontainers.image.revision" }}'` gives the
commit. (`.env.compose.example` is the template if there is no `.env` yet.)

Rolling back builds nothing, and is one command:

```bash
python tools/release.py --list                              # the builds on this host; which one .env names
python tools/release.py --rollback 2026.09.23-f091ce0       # checks, points .env at it, prints the command
docker compose up -d --no-build --wait                      # ...which is this
python tools/release.py --rollback 2026.09.23-f091ce0 --apply   # or both at once
```

`--rollback` refuses a tag unless all six images (`unidash-api`, `-web`,
`-prometheus`, `-alertmanager`, `-postgres`, `-snmp-exporter`) are on the host
at it - with one
missing, compose would build that one from the checkout, which is not a
rollback - and leaves `.env` untouched when it refuses. It sets
`UNIDASH_VERSION` to the tag and `UNIDASH_REVISION` from the images' own
revision label, so `.env` and what runs agree, and the next plain `docker
compose up -d` does not move forward again. `--list` marks a tag that has lost
an image as INCOMPLETE. If the release you are leaving changed the database
schema, restore the backup taken just before it (above) first - an older API
does not read a newer schema. Remove tags you will not go back to with
`docker image rm unidash-{api,web,postgres,prometheus,alertmanager,snmp-exporter}:<tag>`.
The admin panel's **Delete old images** does the same for every release but
the newest three.

### Continuous deployment from main

Jenkins deploys (the `Deploy` stage of the [Jenkinsfile](Jenkinsfile)). A
build of `main` that passes lint, tests, the image scan and the smoke test
names the build `<UTC date>-<short sha>` as `tools/release.py --write-env`
does, builds every image on the Jenkins agent, ships them to the UniDash
server over SSH (`docker save | docker load` against
`DOCKER_HOST=ssh://developer@192.168.0.57` - `UNIDASH_SERVER` in the
Jenkinsfile, with the Jenkins credential `unidash-server-ssh`), and there
runs `settings-init` and `docker compose up -d --no-build --wait`. The
server itself pulls nothing, so it needs no internet. If any service does not
come up healthy it puts the previous tag back (`up -d --no-build --wait` on
the old images, which stay on the server) and the build fails. So shipping
is: merge to `main`.

The stack's `.env` (the running tag and any port or `COMPOSE_FILE`
overrides) is kept on the Jenkins agent in `UNIDASH_DEPLOY_DIR`, beside the
job's workspaces; each deploy starts from it and writes it back only on
success. With none kept, the previous tag is read from the running API
container. To run other commands in this file against the server's stack,
use a checkout at the deployed commit with `DOCKER_HOST` set the same way. A
rollback cannot undo a schema migration: take a backup before merging a
release that changes the schema.

Third-party images (the Postgres, Prometheus, Alertmanager and snmp-exporter bases, and the
bases the two Dockerfiles build on) are pinned by digest and change only when the file that
pins them does - so an upgrade of those is a reviewed commit, not something a
`docker compose pull` does on its own.

### The host agents

The API image carries the agent's installers and their signed manifest
(`agent/dist`, version from `agent/VERSION`, served at
`/api/agent/updates`), so a release that changed the agent makes every
machine's page say "update available". Each agent also checks that manifest
once a day on its own and moves when it is newer. To move a machine now:
**Update agent** under Specifications (or `PATCH /api/servers/<id>` with
`{"agent_update_requested": true}`); within about five minutes - its next
heartbeat announcement - the agent fetches the manifest, verifies the RSA
signature and the installer's SHA-256, runs the installer, and the page
reads "(current)". A host installed with `--no-auto-update` (`auto_update:
false` in `agent.json`) logs that it refused and stays "update requested"
until someone updates it by hand or withdraws the request. Each change is in
the audit log (`agent.update_requested`, `agent.version_changed`). An agent
refuses a manifest with a serial older than the last one it saw, so rolling
the API back does not move machines back; a downgrade is a new, higher
serial carrying the older version, or the package installed by hand.
agent/README.md, "Updates".

### Server activity

What the host agents report about who signed in, from where, and what they ran
(the Activity panel on a server's page, admins and the server's moderators) is
kept in the `activity_events` table for 30 days. An agent reports only when it
was installed with `--activity` (`unidash-agent install --activity`, or
`--no-activity` to stop); on Windows that also sets the audit policy, which
Group Policy may later overwrite - agent/README.md, "Activity". Once a day the API moves older
rows out, one gzip JSON-lines file per server per UTC day, to
`/opt/unidash-archived-data/<server_id>/<YYYY-MM-DD>.jsonl.gz` **on the host** -
a plain folder outside Docker's volumes, mounted into the API at `/archive`
(`UNIDASH_ACTIVITY_ARCHIVE_DIR`). Another folder: `UNIDASH_ARCHIVE_HOST_DIR` in
`.env`. Each file is fsynced before the rows it holds are deleted.

The folder must be writable by the API's user, uid 10001. Once, on the host,
before the first deploy that mounts it (Docker would otherwise create it owned
by root, and the move would fail and keep the rows - logged, nothing lost):

```sh
sudo mkdir -p /opt/unidash-archived-data
sudo chown 10001:10001 /opt/unidash-archived-data
sudo chmod 750 /opt/unidash-archived-data
```

The archives are not in the nightly backups: copy the folder off the host
(rsync, a share) if they must survive the disk. A
day archived twice (a late row) gets a new part, `<date>.<n>.jsonl.gz`; nothing
is overwritten, and nothing in the archive is ever deleted by UniDash - how long
to keep it is yours to decide (`du -sh` the folder; the admin panel lists every
month with its size). Download them from **Admin > Archives**, one `.tar` per
month holding every server's daily files of that month (as
`<server name>-<server_id>/<date>.jsonl.gz`); each download is in the audit
log (`activity.archive_downloaded`, with the month), as is each
daily move (`activity.archived`). `UNIDASH_ACTIVITY_RETENTION_DAYS` (in
`api/api.env`) can shorten the 30 days; a larger value, or 0, is held to 30.

```sh
# Read one day's archive on the host
zcat /opt/unidash-archived-data/<server_id>/2026-09-01.jsonl.gz | head
```

---

## Tests

```bash
python tools/check.py              # lint and both suites, one verdict
python tools/check.py --build      # ...and the production build + bundle budget
python tools/check.py --smoke      # ...and the container smoke test
sh deploy/compose/smoke.sh         # the smoke test alone
```

What `tools/check.py` runs, and what the backend suite needs, is in the
[docs/development.md, "Scripts"](docs/development.md#scripts). The smoke test runs as its own compose project
(`unidash-smoke`, ports 8089/8449, its own subnets and its own `smoke-<pid>`
image tag) beside the real stack, and tears itself down, volumes and images
included, pass or fail. On Git Bash, prefix it with `MSYS_NO_PATHCONV=1`.

Jenkins runs the lint, both suites, the coverage floors (the frontend, the
API and, separately, the deploy scripts), the rule unit tests (`promtool test
rules prometheus/alert.rules.test.yml`), the dependency audits, a secret scan,
both images built and scanned on every build, and on `main` the
smoke test above. `main` then deploys (above).

---

## Docker Desktop

The stack runs today under Docker Desktop on the office laptop, with one
difference that matters: Docker Desktop does not preserve client addresses,
so every browser arrives at nginx from Docker's own gateway (`172.28.0.1`,
the stack network's gateway). Two settings follow from that:

- **The allowlist can only name the gateway**, so the real restriction on who
  may connect has to be the host firewall's, on ports 80 and 443:
  `docker compose run --rm settings set web UNIDASH_ALLOWED_NETS 172.28.0.1`,
  then `docker compose restart web`.
- **Per-address rate limiting would treat the whole office as one client**,
  so it is off:
  `docker compose run --rm settings set api UNIDASH_RATE_LIMIT 0`, then
  `docker compose restart api`. The login throttle counts failures per
  account as well as per address, so it still works.
- **Device traps and syslog arrive from the gateway too**, so the events
  receiver drops them all as unknown senders unless it is told to believe
  what each message says it is from ("Device events: traps and syslog",
  below, has the setting and what it gives up).

Rootless Docker and some userland-proxy setups on Linux rewrite the address
the same way - `docker compose logs web` shows what nginx sees. Both settings
come off again on a host that passes real addresses (below).

### Giving the engine room

Docker Desktop's engine runs in a WSL 2 virtual machine, and with no limits
set, WSL may take half of the laptop's memory and hold on to the page cache
it filled. On 2026-09-24 and 09-25 the engine stalled three times (14, 8 and
70 minutes) with under 2 GB of the laptop's 16 GB free. Every container
stopped answering at once, and nothing inside the stack can report that.

`%UserProfile%\.wslconfig` now caps the VM and makes it hand memory back:

```ini
[wsl2]
memory=6GB                  # unidash-prod's limits sum to about 3.5 GB
swap=2GB
autoMemoryReclaim=gradual   # return idle page cache to Windows
sparseVhd=true              # return freed disk space to the host
processors=6
```

It takes effect when WSL restarts. `wsl --shutdown` stops the VM, and Docker
Desktop starts the engine again within a minute or so. The containers come
back by themselves because they are `restart: unless-stopped`. Check with
`docker compose ps` that all nine are healthy afterwards. If image builds
start failing with out-of-memory errors, raise `memory` a step at a time
instead of removing the line. Stopping stacks you are not using, such as a
QA copy (`docker compose -p unidash-qa stop`), frees more than any setting.

---

## A Linux host (cloud or physical)

Where UniDash runs next is not decided - a cloud server such as AWS, or a
physical machine - but either way it runs entirely in Docker, and the stack
is built to move to any Linux Docker host unchanged: every setting
is in the `settings` volume, every config is in an image, and nothing runs
outside Docker. Moving is "Restoring" > "On a new host", above. What changes
on the way, all of it settings:

- **Real client addresses arrive.** Docker on Linux hands nginx each
  browser's own address, which Docker Desktop does not. So take the Docker
  Desktop gateway (`172.28.0.1`) out of the allowlist and list the networks
  that may connect:
  `docker compose run --rm settings set web UNIDASH_ALLOWED_NETS '172.23.4.0/24 172.23.5.0/24'`,
  then `docker compose restart web`. `docker compose logs web` should now show
  real client addresses.
- **Turn the rate limit back on**, since clients are no longer one address:
  `docker compose run --rm settings unset api UNIDASH_RATE_LIMIT` (the default
  is on), then `docker compose restart api`. The login throttle and lockout
  become per client again at the same moment.
- **Device events match on the real sender again**: if
  `UNIDASH_EVENTS_MATCH_REPORTED` was set for Docker Desktop, take it off
  (`docker compose run --rm settings unset events UNIDASH_EVENTS_MATCH_REPORTED`,
  then `docker compose restart events`). On AWS, UDP 162 and 514 need a
  security-group rule from the devices' network; an Application Load
  Balancer carries no UDP, so the devices send to the instance (or a Network
  Load Balancer) directly, and `settings set api UNIDASH_EVENTS_ADDRESS <that
  address>` makes the Events panel say so.
  Run Docker itself rootful (the ordinary install): rootless Docker hides the
  sender's address as Docker Desktop does, and every device's events would be
  dropped as from an unknown sender. To check once the devices are pointed at
  the host: `docker compose logs events` names any sender it could not match,
  and a matched device's page lists its events.
- **In front of it (cloud), prefer a TCP pass-through.** A Network Load Balancer
  forwarding 80 and 443 as TCP, with client IP preservation, keeps TLS in
  `web` and the client's address intact; nothing else changes. Or no
  balancer at all: publish 80/443 and restrict them in the security group
  (or, on a physical host, its firewall).
- **If an Application Load Balancer terminates TLS**, it becomes the address
  nginx sees. Tell nginx which addresses are the balancer's (its subnets) and
  it takes the client from the `X-Forwarded-For` the balancer appends - only
  on connections that come from those addresses:
  `docker compose run --rm settings set web UNIDASH_TRUSTED_PROXIES '10.0.1.0/24 10.0.2.0/24'`,
  then `docker compose restart web`. Forward from the balancer to the target's
  port 443 over HTTPS (the target certificate is not validated by an ALB, so
  the stack's own certificate will do); forwarding to port 80 would only be
  redirected back to HTTPS. Leave the API's `--forwarded-allow-ips` alone:
  nginx still hands the API exactly one address, so `web` remains the only
  proxy the API trusts. The balancer's health check has no forwarded header,
  so it arrives from the balancer's own address: point it at `/api/health`
  on 443 and include the balancer subnets in `UNIDASH_ALLOWED_NETS`, or it
  gets 403. It also asks by the instance's IP, which is not one of the
  site's names, so it is answered with a redirect: accept 200-399 in the
  health check's matcher, or add that IP to `UNIDASH_ALSO_SERVE`.
- **Backups off the host:** EBS snapshots of a separate backup volume on AWS,
  or a second disk / NAS on a physical machine ("A copy on a network share",
  above). No cloud credentials go into the stack, and it makes no connection
  to any cloud service.
- **Time zone.** A cloud host usually runs on UTC; the schedules follow the
  `TZ` api and ops settings, not the host, and a new install writes
  `Asia/Kolkata` into both.

---

## Network devices

Every network device - switch, router, firewall, NAS, access point, NIC,
UPS, PDU, environmental sensor - is read over SNMP by `snmp-exporter`, a
service in the stack; nothing is installed on the device. Prometheus' job
`unidash_snmp` asks it `/snmp?target=<device>&module=<the type's modules>&auth=unidash`
every 30 seconds; the exporter walks the device over UDP 161 and answers with
what `deploy/compose/snmp.yml` lists. Which modules is the device's type
(set when it is added, changed from its page's action ball): every type
reads `if_mib` and `system`, and then the modules its vendors publish
([docs/metrics.md, "Metric dialects"](docs/metrics.md#metric-dialects), has the table; prometheus.yml the relabel
rules). The exporter's own `/metrics` is scraped
as the `snmp_exporter` job, so `PrometheusTargetMissing` says when it is gone
(every device then reads down at once).

For a device to be read it needs SNMP enabled with UniDash's credentials, and
UDP 161 open to the Docker host - the exporter's requests leave through
Docker's NAT, so the device sees the host's address; put that on its SNMP
access list.

**The credentials** are one set for every device: the auth called `unidash`
in `snmp/auths.yml` in the settings volume, which `settings-init` makes as
SNMP v2c with community `public`. A community string is a password, which is
why it is in the volume and not in the image. To change it, write the whole
file and restart the exporter:

```bash
cat > /tmp/auths.yml <<'EOF'
auths:
  unidash:
    version: 2
    community: <the community>
EOF
docker compose run --rm -T settings put snmp/auths.yml < /tmp/auths.yml
docker compose restart snmp-exporter
rm /tmp/auths.yml
```

SNMP v3 instead: the same file with `version: 3`, `username`,
`security_level` (`authPriv` or `authNoPriv`), `password`, `auth_protocol`
(`SHA`, `SHA256`, ...) and, for `authPriv`, `priv_password` and
`priv_protocol` (`AES`, ...) - the file `settings-init` wrote has the example
in its comments. The name must stay `unidash`, and it must not also be defined
in `snmp.yml`: the exporter merges its two files and refuses a name that is in
both. The exporter's log names the file and the line it could not read
(`docker compose logs snmp-exporter`).

Asking a device by hand, from inside the exporter (`public_v2` is the
exporter's built-in v2c `public`; `unidash` is whatever the file above says):

```bash
docker compose exec snmp-exporter wget -qO- 'http://127.0.0.1:9116/snmp?target=192.0.2.20&module=if_mib&auth=unidash'
docker compose logs --tail 5 snmp-exporter     # why, when that says 500
```

A device that does not answer takes six seconds to fail (two retries of 2s
per request, every module of its type at once: `--snmp.module-concurrency=9`,
the longest type's list) - inside Prometheus' 10-second scrape timeout, so the
reason is the exporter's, not a Prometheus timeout. Measured with every
type's list against an address nothing answers: 6.0s each; with the old
concurrency of three, the nine-module lists took 18s.

**Per type**, what to know:

| Type | Needs on the device | Notes |
| --- | --- | --- |
| Switch, router, firewall | SNMP on the management interface | CPU and memory need HOST-RESOURCES-MIB, which many switches lack; the page then says so. Cisco, Arista, Juniper, MikroTik, Dell, D-Link, Palo Alto and Sophos add their own tables, collected but not drawn |
| NAS | SNMP turned on in the NAS's own settings (DSM: Control Panel > Terminal & SNMP) | Synology's RAID groups and ReadyNAS volumes by name; any other NAS by HOST-RESOURCES-MIB's fixed disks. `NASVolumeFull` at 90% |
| Access point | SNMP on each AP, or on the controller | Client counts from UniFi, TP-Link EAP and a Cisco wireless controller; other makes publish none, and the panel is not drawn |
| NIC | SNMP turned on in the controller (iDRAC, iLO, CIMC, a BMC) | The interfaces, plus Dell/HPE/Cisco health tables for ad-hoc queries |
| UPS | the network management card's SNMP agent (APC NMC, CyberPower RMCARD, PowerCom, any RFC 1628 card) | `UPSOnBattery` after a minute on battery; `UPSBatteryLow` under 10 minutes or 20%; `UPSOverload` over 90% for 5 minutes |
| PDU | SNMP on the PDU | Amps in total and per outlet or bank. `PDULoadHigh` goes by the PDU's own load limits (APC nearOverload, Raritan upper warning, ServerTech loadHigh/highWarning or 80% of capacity, Liebert 80% of its alarm) - set them on the PDU for its breaker; InfraPower reports none and is not judged |
| Environmental sensor | SNMP on the sensor box | AKCP sensorProbe (the classic `sensorProbeTempTable`), NetBotz, APC probes, or ENTITY-SENSOR-MIB. `SensorTemperatureHigh` above 32°C for 10 minutes, `SensorHumidityOutOfRange` outside 20-80% for 15 |

**Checking a module by hand.** Ask the exporter for one module at a time, so
what a device does and does not answer is plain - the modules a type asks
for are the relabel rules in `prometheus/prometheus.yml`:

```bash
# Does this UPS answer APC's MIB, or only the standard one?
docker compose exec snmp-exporter wget -qO- 'http://127.0.0.1:9116/snmp?target=192.0.2.30&module=apcups&auth=unidash' | grep -E '^ups(Basic|Adv|HighPrec)'
docker compose exec snmp-exporter wget -qO- 'http://127.0.0.1:9116/snmp?target=192.0.2.30&module=ups_mib&auth=unidash' | grep -E '^ups(OutputSource|Estimated)'
# How long each module of a type's list took, and whether it failed:
docker compose exec snmp-exporter wget -qO- 'http://127.0.0.1:9116/snmp?target=192.0.2.30&module=if_mib,system,ups_mib,apcups,cyberpower,powercom&auth=unidash' | grep -E '^snmp_scrape_(duration|walk|pdus|packets)'
```

A module the device does not implement answers with no series of its own and
a walk of one round trip - that is not an error. A module that fails does
make the whole request a 500, with the module named in the reason (`docker
compose logs --tail 5 snmp-exporter`). A device of the right type whose
panel stays empty answers none of its type's modules: ask each by hand, and
if it answers something else, the device's MIB is not one this build reads
yet.

A device's type can be changed by any writer from its page (the action ball,
"This server", Type); the next scrape asks for the new type's modules. The
audit log records it (`server.changed`, with `device_type` from and to).

A device on another port than 161 is added with that port; the job passes it
as `target=host:port`. To read something the dashboard does not ask for, add
the module or the metric to `deploy/compose/snmp.yml` (its header and
`snmp-generator.yml` say how), then `docker compose up -d --build
snmp-exporter`.

### Device events: traps and syslog

Polling every 30 seconds misses a port that flaps between two scrapes: it is
down and back before the next walk, and `ifOperStatus` never shows it. The
device says so itself, the moment it happens, as an SNMP trap and a syslog
line. The `events` service (`backend/app/events_receiver.py`) listens for
both, and each device's page has an **Events** panel under Interfaces:
newest first, a **Link** filter for ports going down and up, and - while the
device has sent nothing - the address and ports to send to.

**Ports.** `events` is the one service besides `web` that publishes ports, both
UDP:

| Host port | In the container | What | Changed by (`.env`) |
| --- | --- | --- | --- |
| 162 | 1162 | SNMP traps, v1 and v2c | `UNIDASH_TRAP_PORT` |
| 514 | 1514 | syslog, RFC 3164 and RFC 5424 | `UNIDASH_SYSLOG_PORT` |
| - | 9465 (TCP, never published) | `/metrics` for Prometheus (job `unidash_events`), `/healthz` | - |

The container listens on the unprivileged ports and compose maps the host's
standard ones onto them, so the receiver runs as the image's own user with
every capability dropped. After changing either host port, `docker compose up
-d events api` (the API tells the panel which ports to show). Open both on
the host firewall to the devices' management network, and nowhere else.

**Pointing a device at UniDash.** Traps to the Docker host's address on UDP
162, v2c (v1 also works), any community; syslog to the same address on UDP
514, at `informational` or `notifications` (debug is counted and mostly not
stored - see the rate limit). The device must send from the address it is
listed at in UniDash, or from an address a listed hostname resolves to:

```text
! Cisco IOS / IOS-XE
snmp-server enable traps snmp linkdown linkup coldstart warmstart authentication
snmp-server host 172.23.4.10 version 2c <community>
logging host 172.23.4.10
logging trap informational
logging source-interface Vlan10        ! the address UniDash lists for the switch
```

```text
# Junos
set snmp trap-group unidash version v2 targets 172.23.4.10
set snmp trap-group unidash categories link startup authentication
set system syslog host 172.23.4.10 any info
set system syslog host 172.23.4.10 source-address 172.23.4.2
```

```text
# HPE/Aruba ProCurve
snmp-server host 172.23.4.10 community <community> trap-level all
logging 172.23.4.10
```

MikroTik: `/snmp set trap-target=172.23.4.10 trap-version=2 trap-generators=interfaces`
and `/system logging action add name=unidash target=remote remote=172.23.4.10`
with a rule for the `interface` and `system` topics. Most other devices have
the same two settings under SNMP and logging. **Informs are not answered**:
configure traps, or the device resends each inform until it gives up.

**What is kept.** A trap is stored with what UniDash calls it - `link_down`,
`link_up`, `cold_start`, `warm_start`, `auth_failure`, or `trap` with its OID
for anything else - the port for a link trap (ifName, else ifDescr, else the
ifIndex), and up to 16 of its variable bindings; a syslog line with its
severity, application, and the device's own timestamp as text (events are
ordered by when UniDash received them, since device clocks are often wrong).
A syslog line that says a port went down or up (Cisco `%LINK-3-UPDOWN`, Junos
`SNMP_TRAP_LINK_DOWN`, ProCurve `is now off-line`, the common `ether1 link
down`) is a link event too. **The community is never stored.** Rows live in
the `device_events` table (schema v11), **for 30 days**: the receiver and the
API each delete older rows once a day. `UNIDASH_EVENTS_RETENTION_DAYS` (in
`events/events.env` and `api/api.env`) can shorten that; a larger value, or
0, is held to 30.

**What is dropped, and why.** Anyone who can reach a UDP port can send to it,
so the receiver only keeps what it can attribute to a device, and counts the
rest in `unidash_events_dropped_total{source, reason}`:

| reason | What happened | Why it is not stored |
| --- | --- | --- |
| `unknown_sender` | The datagram's source address is not one of a network device's addresses (active, inactive or pending; not archived or trashed) | Otherwise anyone on the network could fill the table. Logged once an hour per address, so a device that was never added shows up in `docker compose logs events` |
| `undecodable` | Not an SNMP v1/v2c trap (SNMPv3, a get-request, damaged bytes) | Nothing to read. v3 is not supported |
| `community` | `UNIDASH_EVENTS_TRAP_COMMUNITY` is set and the trap carried another | Set it (comma-separated) to require one; unset, any community is accepted and the address is the check |
| `rate_limited` | The device sent more than `UNIDASH_EVENTS_RATE_PER_MINUTE` (60) a minute, beyond a burst of `UNIDASH_EVENTS_BURST` (120) | A flapping port or a device logging at debug must not flood the database. The next stored event is preceded by a row saying how many were not stored, and `unidash_device_events_suppressed_total` counts them per device |
| `queue_full` | More than `UNIDASH_EVENTS_QUEUE` (10,000) events waiting to be written | Memory is bounded; the database is slow or down |
| `database` | The database refused a batch | A batch is not held while the database is down; the log says so once a minute |

The Prometheus counters for link changes (`unidash_device_link_events_total`)
are taken before the rate limit, so **`NetworkPortFlapping`** - more than four
link changes on one port in ten minutes, on an active device - still fires for
a port whose events are being throttled. `PrometheusTargetMissing` covers the
receiver itself (job `unidash_events`).

**Behind Docker Desktop** every datagram arrives from Docker's gateway, not
from the device - the same rewrite that makes every browser arrive from
`172.28.0.1` (above) - so every event is dropped as `unknown_sender`. A Linux
host passes the real address and needs nothing. On Docker Desktop,
`UNIDASH_EVENTS_MATCH_REPORTED=1` makes the receiver, for a sender it does not
know, match what the message says about itself instead: a v1 trap's
agent-addr or a forwarded trap's `snmpTrapAddress.0`, or the syslog HOSTNAME
as an address or a device's name. That is weaker - anyone who can reach the
port can claim to be a device, though the rate limit still bounds what the
claim can write - so it is off by default:

```bash
docker compose run --rm settings set events UNIDASH_EVENTS_MATCH_REPORTED 1
docker compose restart events
```

The receiver's settings are in `events/events.env` in the settings volume,
which holds its database URL (the app role's, kept equal to the API's by
`settings-init`) and nothing else by default - it is the one container that
listens to the network, and it is given no other secret. Checking it:

```bash
docker compose logs --tail 20 events         # what it listens on; unknown senders
docker compose exec events python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:9465/metrics').read().decode())" | grep -E '^unidash_events_(received|dropped|stored)'
# A test line from any host on the management network, as if from a device:
logger -n <docker host> -P 514 -d 'Interface Gi0/1, changed state to down'
```

## Load

```bash
python tools/loadtest.py --url https://unidash.crimsoni.com --duration 20 \
  --concurrency 8 --user you --password ... --max-p95 500
```

Read-only by default, so it is safe against production. Exits non-zero if a
threshold is missed, so it can gate a deploy. A 429 count is the rate limiter
working, reported separately from errors. Run it from a machine on an allowed
network, or nginx answers 403 to all of it.

---

## When something is wrong

| Symptom | Look here first |
| --- | --- |
| Dashboard loads, no data | `/api/health` -> `prometheus`. Then `docker compose ps prometheus` and `docker compose logs prometheus` |
| 403 from nginx for everyone, or for one office | The client's network is not in `UNIDASH_ALLOWED_NETS` (`docker compose run --rm settings show`, the `web/web.env` part). `docker compose logs web` shows the address nginx saw; on Docker Desktop that is the gateway (`172.28.0.1`), see "Docker Desktop"; behind a load balancer, see "A Linux host (cloud or physical)" (`UNIDASH_TRUSTED_PROXIES`) |
| Cannot sign in | `docker compose logs api`. Ten failures for one account (or a hundred from one address) in 5 minutes is the throttle - wait it out |
| Everything 502 | `docker compose ps api` - the API is not healthy. `docker compose logs api` says why it did not start |
| A container keeps restarting | `docker compose ps -a`, then its logs. `OOMKilled` in `docker inspect` means it hit its memory limit |
| Browser says "not secure" | The self-signed fallback, or a certificate that does not name this host. `docker compose logs web \| grep unidash-tls` |
| Renewed certificate not picked up | It is read once at start: `docker compose restart web`. Both files must be in the volume (`settings show` lists `web/tls/`) |
| A setting change had no effect | Settings are read at container start: restart the service that reads that file (`api`, `scheduler`, `web`, `events`; `snmp-exporter` for `snmp/auths.yml`). `docker compose up -d` alone does not |
| A service exits at once with `with_settings: ... does not exist` | Its settings file is missing from the volume: `docker compose run --rm settings init`, then `docker compose up -d` |
| Banner says degraded | The database is unreachable; the app is read-only from the JSON mirror. `/api/health` -> `database.error`, then `docker compose logs postgres` |
| `BackupStale` / `BackupFailed` | `docker compose exec scheduler python deploy/scheduler.py --show`, then `docker compose logs scheduler`. Exit 3 is the share copy |
| `DatabaseDown` - and is it the machine? | Not the machine: `DatabaseDown` only fires while the machine answers (a machine that is down is `ServerDown`, and its databases stay quiet). So the database itself refused the agent: `journalctl -u unidash-agent -n 30` on the host (`C:\ProgramData\UniDash\agent.log` on Windows) has its error - connection refused, authentication failed for the monitoring role, too many connections |
| A database card says "exporter not answering", or `DatabaseExporterDown` | Ask the agent from where Prometheus stands: `docker compose exec prometheus wget -qO- 'http://<address>:9100/metrics?module=db&name=<name>' \| grep -E '^(pg_up\|mysql_up)'` (9182 on Windows). Nothing at all: the name is not in the agent's `agent.json` `databases` list (the dashboard's entry and the agent's must share it). `pg_up 0`: the agent runs, the database refuses it. The Targets panel shows the same endpoint as a chip beside the machine's own |
| A database card says "no readings yet" | Listed, but nothing scraped yet: `targets/databases.json` should name it (`docker compose exec prometheus cat /etc/prometheus/targets/databases.json`). SQL Server: the counters come with the Windows agent's own page once the SQL Server service is running |
| An upgrade made it worse | Roll back: `UNIDASH_VERSION=<previous tag> docker compose up -d --no-build` ("Upgrading and rolling back") |
| `UniDashWasDown` in the chat | The host or Docker was not running for the window it names; alerts in that window were not sent. Look at the dashboard for anything still firing; `docker compose exec scheduler python deploy/scheduler.py --show` lists recent downtimes |
| `OutsideWatcherSilent` | Is the machine it names on, and on a network that can reach UniDash? Its agent's own log says what it is doing: `C:\ProgramData\UniDash\agent.log` on Windows, `journalctl -u unidash-agent` on Linux |
| "UniDash is not answering from ..." in the chat | An outside watcher, not the stack: the stack could not say it. `docker compose ps` on the UniDash host, then `curl -s https://unidash.crimsoni.com/api/health`; the reason in the message is what the watcher saw (no answer, an HTTP status, or what `/api/health` said was degraded). The matching "answering again" message follows by itself |
| `BackupFailed` for the drill with "does not verify" | The newest run's settings do not open with the current `UNIDASH_BACKUP_KEY` - the key was changed or lost. Put the right key back, or take a fresh backup with the current one |
| Network device reads down | Ask it by hand: `docker compose exec snmp-exporter wget -qO- 'http://127.0.0.1:9116/snmp?target=<address>&module=if_mib&auth=unidash'`. A device that answers prints its figures; one that does not makes wget say `500 Internal Server Error`, and `docker compose logs --tail 5 snmp-exporter` has the reason. "request timeout" is SNMP not reaching it - UDP 161 blocked, SNMP off, the host's address not on the device's access list, or a wrong community (a v2c device ignores a wrong one rather than refusing it). Every device down at once is `snmp-exporter` itself (`docker compose ps snmp-exporter`). "Network devices" |
| 429 everywhere | Rate limit: 3000 reads / 60 writes per client per minute. `UNIDASH_RATE_LIMIT_READS` / `_WRITES` change it; on Docker Desktop every client shares one address, so it belongs off there ("Docker Desktop") and back on on a Linux host ("A Linux host (cloud or physical)") |
