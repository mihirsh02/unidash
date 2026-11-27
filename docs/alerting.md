# Alerting and thresholds

Part of the UniDash documentation; the index is in the [README](../README.md#documentation).

## Alerting

Alert rules live in one place, [`prometheus/alert.rules.yml`](../prometheus/alert.rules.yml),
evaluated by Prometheus continuously whether or not anyone is watching. The
dashboard never re-evaluates thresholds itself: what it shows is Prometheus's
own list of pending and firing alerts, with Alertmanager's silences layered on
top. Two places show it - the **Active alerts** panel on the
overview, and the **bell** in the top bar, whose badge counts alerts this
browser has not looked at yet and clears when the bell is opened. (The fleet
cards' colours and the stat cards' warn/critical tints are the server's own
lines - see "Each server's own line" below - drawn by the page, not alerts.)

### Each server's own line

CPU, memory and disk are not judged against one line for the whole fleet. A
database server uses most of its memory on purpose - SQL Server takes nearly
all of the machine's by default, Oracle's SGA is sized the same way - and
under a fixed 80% it fired `HighMemoryWindows` for ever, which is how people
learn to ignore alerts. File and backup servers run their disks full for the
same reason.

So every server has a **role**, and each role has its own lines, in percent
(`backend/app/thresholds.py`, which says why each one is where it is):

| Role | CPU warn / crit | Memory warn / crit | Disk warn / crit |
| --- | --- | --- | --- |
| `general` (the default) | 80 / 95 | 80 / 95 | 85 / 95 |
| `database` | 85 / 95 | 95 / 98 | 85 / 95 |
| `file` (file and backup) | 80 / 95 | 85 / 95 | 92 / 97 |
| `web` | 85 / 95 | 80 / 95 | 85 / 95 |

`general` is exactly the fixed lines the rules used before roles existed, so
a server nobody has classified behaves as it always did. A network device has
no role (its OS says what it is) and keeps the general lines.

On top of its role, a server may have **its own lines** for any of the three -
the **Alert thresholds** panel on its page, for anyone who may change it.
Blank fields are the role's lines, shown as the placeholders; each metric
keeps its warning and critical line together, from 0 to 100, warning below
critical. **Reset** goes back to the role's. What a server is actually judged
by - its role's lines, replaced metric by metric by its own - is
`effective_thresholds` on its row in `/api/servers`, worked out on every read
and never stored, so a change to a role's defaults reaches every server of
it at once.

**Warning** is the line the alert rules fire at (`HighCPU*` and `HighMemory*`
as warnings, `DiskFull*` as critical, as before); **critical** is where the
page's colour goes from amber to red. A rule cannot take its `for` from a
series, so a role changes the line, never the wait.

How the rules read it: the API publishes every scraped server's effective
lines on `/api/metrics` as
`unidash_threshold{server_id, metric="cpu|memory|disk", level="warn|crit"}`,
read from the inventory on each 30-second scrape, and each rule compares its
reading against the server's series:

```promql
(
  unidash:memory_percent{os="windows"} > on (server_id) group_left unidash_threshold{metric="memory", level="warn"}
  or
  unidash:memory_percent{os="windows"} > 80 unless on (server_id) unidash_threshold{metric="memory", level="warn"}
)
and on (server_id) unidash_active
```

The second arm is the old fixed line, for a server with no series - a scrape
of the API that failed must not silence every memory alert in the fleet. The
alert's `threshold` annotation asks Prometheus for the line it compared
against, so the chat message and the Active alerts panel say "90%" for a
server whose owner set 90 and "80%" where the fallback was used.
`alert.rules.test.yml` has the cases: a database server at 90% memory stays
quiet, a general one fires, and one with no threshold series fires at 80.

The readings themselves are recorded once per evaluation by the
`unidash-fleet` group - `unidash:cpu_percent`, `unidash:memory_percent` and
`unidash:disk_percent`, one series per server, Linux and Windows under the
same names - and the fleet cards read the same series, so a card and its
alert cannot disagree about the number. Disk is the exception on the alert
side: the card's figure is the whole machine's storage, while `DiskFull*`
stays per filesystem so it can name the volume that is full; every volume is
held to the server's one disk line.

Delivery: Prometheus hands firing rules to Alertmanager
([`prometheus/alertmanager.yml`](../prometheus/alertmanager.yml)), which groups
them by alert and host, mutes the noise, and routes them. Critical goes to chat
and repeats hourly; warnings go to chat every twelve hours; patching alerts
are quieter still. Two inhibition rules stop an unreachable host from also
paging about its CPU, disk and services - matched by `server_id`, since
neither ServerDown nor the CPU and memory rules carry an `instance`.

The stack watches itself too (the `unidash-stack` group in the rules): the
API, Alertmanager or the web front going quiet, the API losing its database,
the host disk filling, notifications failing to deliver, rules failing to
evaluate, and backups that are stale, missing or failed - and
`snmp-exporter` going quiet, which would otherwise read as every network
device down at once. The one failure no
rule can report while it lasts is the whole stack being down - so the stack
reports it afterwards: the backup scheduler notices the gap in its own
heartbeat, and `UniDashWasDown` tells the chat "UniDash was not running from
A to B", the window in which no other alert could be sent. There is
deliberately no outside dead man's switch: the deployment connects to no
third-party service besides its own Cliq channel. `Watchdog` still fires for
ever, dropped by Alertmanager, as proof on the dashboard that rules evaluate.

Zoho Cliq's incoming webhooks do not speak Alertmanager's payload format, so
Alertmanager posts to `/api/notify/cliq`
([`backend/app/notify.py`](../backend/app/notify.py)), which formats the message
and forwards it to every webhook and bot on the admin panel's Cliq
notifications tab ([`backend/app/cliq_channels.py`](../backend/app/cliq_channels.py))
and to `UNIDASH_CLIQ_WEBHOOK_URL` if it is set; the weekly digest and the
monthly report go to the tab's default target when one is set. That also
keeps the Cliq URLs — each one a credential — out of git and out of the
browser: the panel shows a link with its key masked. Set `UNIDASH_NOTIFY_DRY_RUN=1` to log the message instead
of sending it, which is how to test the pipeline before a channel exists.

In the container stack the tokens live in the `settings` volume
(`alertmanager/webhook_token`, `prometheus/metrics_token`), created on first
start and kept equal to the API's copy by the settings tool
([OPERATIONS.md, "Rotating a secret"](../OPERATIONS.md#rotating-a-secret)). A
development checkout outside containers keeps them in `prometheus/secrets/`
(gitignored) instead: `webhook_token`, matching `UNIDASH_WEBHOOK_TOKEN` on the
backend, and `smtp_password` once you have one; `prometheus/secrets.example/`
has placeholders. Rotate any token that has been exposed outside the
deployment environment.

Mail is currently commented out in `alertmanager.yml`, because Alertmanager
refuses to start when `smtp_auth_password_file` points at a file that does not
exist. Create `prometheus/secrets/smtp_password`, then uncomment the `smtp_*`
globals and the `email_configs` block. Chat delivery works without it. In the
container stack the password goes in the volume instead
(`docker compose run --rm -T settings put alertmanager/smtp_password < file`),
and the blocks to uncomment are in `deploy/compose/alertmanager.yml`, which is
baked into the image - so `docker compose up -d --build alertmanager`
afterwards.

### Silencing, acknowledging and maintenance windows

An alert row in the **Active alerts** panel carries two small buttons for
anyone who may change the server it is about
([`backend/app/incidents.py`](../backend/app/incidents.py)):

- **Acknowledge** says "I have this", with an optional note. It stops nothing:
  the alert keeps firing and being delivered on its repeat interval, but the
  row says "acknowledged by mihir 5m ago" (and sorts below the alerts nobody
  has yet), the next Cliq card for it says "Acknowledged by mihir, 14:05", and
  the channel is told at once ("mihir acknowledged HighMemory on vx-db:
  looking at it"). Stored in PostgreSQL (`alert_acks`, mirrored to
  `alert_acks.mirror.json`), keyed on Alertmanager's fingerprint, and dropped
  by the API within five minutes of the alert no longer firing, so the next
  occurrence starts unacknowledged. The same button takes it back.
- **Silence** makes an Alertmanager silence through its v2 API, as the caller
  (`createdBy`), for 1 hour to 7 days or a custom length (15 minutes to 30
  days), with a required reason. The dialog shows the matchers it will send:
  `alertname` and `server_id` - this alert on this server - or, for an admin,
  `alertname` alone, this alert everywhere. A silenced row says "silenced until
  18:00 by mihir" and offers **Unsilence**.

A domain moderator may silence and acknowledge only alerts about servers it may
change; the API insists on an exact `server_id` matcher from one, refuses a
regex, and checks a silence it is asked to lift against the silence as
Alertmanager holds it. A Server admin or a Network admin is held to the same
rule over every machine of its side: it silences and acknowledges by server,
on any server (or device) of its side, and an alert-name-wide silence, a
regex, or an alert about no server stays the Super Admin's - any of those can
reach the other side or the stack's own alerts. A viewer sees who did what
and can do neither.

**Maintenance windows** ([`backend/app/maintenance.py`](../backend/app/maintenance.py))
are planned silences: a server (the **Maintenance** button on its page) or a
whole domain (the clock button in the Domains dialog, the Super Admin's and the
Server admin's only), from now or
a given time, for a length, once or every week at the same local time, with a
reason. While a window is open the API keeps an Alertmanager silence over its
servers (`server_id=X`, or `server_id=~"a|b|c"` for the domain's servers as the
inventory has them), ending when the window does; ending a window early,
editing or deleting it lifts the silence within seconds. The reconciler runs
every minute and reads Alertmanager's own list, so a maintenance silence
expired by hand comes back, and one whose window is gone is lifted. A weekly
window's local time is read in the zone of the browser that made it, else the
API's `TZ` (Asia/Kolkata on a new install; UTC when unset). The fleet card of a server in an open window says
**In maintenance**, quiet like an inactive one, and its page says until when
and why; its alerts still show, marked as held by maintenance.

Each server page also has an **Alert history** panel: every alert episode over
the last 24 hours, 7 days or 30 days, newest first, with how long it lasted
and a timeline strip with a lane per alert. It is Prometheus's own `ALERTS`
series read back through the scoped range endpoint
([`src/lib/alertHistory.js`](../src/lib/alertHistory.js)), so there is nothing
to store and a viewer sees only their own machines; starts and ends are known
to within the query's step (4 minutes for a day, 2 hours for a month). The
server's workbook export gets an **Alert history** sheet for the last 30 days,
and the count of episodes on its Overview.

### The weekly digest

Alerts say what is wrong now and go quiet once it is fixed; nothing says what
the week was like. So every Monday at 09:00 the API posts one Cliq card to the
same channel (`backend/app/digest.py`), covering the last seven days:

* **Downtime** - each server that was unreachable at some point, with its
  availability and how long it was down (the same recorded series as the
  Availability figures);
* **Noisiest alerts** - the rules that fired most often, counted as separate
  episodes, with how long they were firing in all (`Watchdog` left out);
* **Filling within 30 days** - every volume the DiskFillingUp rules' forecast
  says will fill within a month at the last six hours' rate;
* **Security updates** - pending security fixes per host (apt's security count;
  the Windows updates Microsoft rated).

Sections with nothing in them are left out, a quiet week says so in a line, and
the card carries buttons to the dashboard and the Availability view (the
dashboard's address is Prometheus's own `--web.external-url`, one level up).
It goes once a week: the database records the week sent (`app_state`, key
`digest`), so a restart posts nothing, and a digest missed while the API was not
running is sent when it is back, within a day. One that cannot be gathered -
Prometheus not answering - is not sent at all rather than reporting a quiet
week from no answers, and is tried again every 15 minutes. A Super Admin can send
one at any time from the overview's round button (**Weekly digest**,
`POST /api/digest/send`); that does not count as the week's. Day, time and the
off switch are in OPERATIONS.md.
