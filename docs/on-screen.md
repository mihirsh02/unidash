# The dashboard on screen

Part of the UniDash documentation; the index is in the [README](../README.md#documentation).

## What is on screen

The chrome is split by the question it answers. The **left rail** is navigation
and shape: the machine picker, the Availability and PromQL links, the Fleet
status rollup (whose rows double as filters) and Add server. The **top bar** is
two rows — session and time above (the Servers | Network switch for an
account with both sides, the clock, range, refresh interval, refresh now, the
bell, and the account menu in the top-right corner), the fleet's list controls
below (search, domain, sort and Only unhealthy). Grouping is a picker on the
Servers panel itself, and the shown-of-total count is in that panel's heading.
The filter row appears
only on the fleet view, since nothing on a single machine's page is filtered by
it.

Keeping the list controls in the top bar rather than above the cards means they
sit in the same place on every visit and stay reachable when a filter has
narrowed the grid to nothing — which is exactly when they are needed, and
exactly when a toolbar attached to the grid would have scrolled away with it.

When writes require a login, controls that would change the inventory are not
shown at all until someone signs in: a monitoring wall is mostly looked at, not
operated, and a row of greyed-out buttons in front of every viewer helps
nobody. `GatedAction` is the one place that rule lives. A change the API
refuses after the fact - most often a session that lapsed while the page sat
open - is reported in a banner at the top of the server's page.

**Fleet overview** — one card per server: status, and CPU / memory / disk as
bars coloured against thresholds. Unreachable servers show the scrape error.

**Drill-down** — click any server for its full panels: CPU, memory, disk, disk
I/O, read/write, network RX/TX, load, uptime, disk health.

**Server actions** — the server page's header says only which machine it is:
back, the name, what it reports itself as (with Reset), what it runs on, and
the status. What can be done to it is behind the round button fixed in the
bottom right corner, in three groups: **Export** (Export data, and the
Incident PDF for a host that is down), **This server** (Domain, Runs on, Role)
and **Lifecycle** (Maintenance, Mark inactive or its way back, Archive,
Delete). Escape, a press elsewhere or the button again closes it; on a phone
it is a sheet from the bottom edge. The controls are the ones the header had,
behind the same gates: a viewer's panel holds only Export (and a viewer is
told a non-default role in the header, where it is a fact rather than a
choice), and a signed-out browser gets no button at all. The command palette
still presses Maintenance, Export data and Incident PDF while the panel is
closed; an export pressed that way opens the panel so its progress shows.
[`src/components/ServerActions.jsx`](../src/components/ServerActions.jsx).

**Overview actions** — the same round button on the Servers and Network
overviews: **Export** (the fleet's Export data) for anyone signed in, and for a
Super Admin **Send to Cliq now** (Weekly digest, Monthly report). They are
offered nowhere else. [`src/components/FleetActions.jsx`](../src/components/FleetActions.jsx).

**Notes behind an "i"** — a server-page section that explains itself
(Availability, Addresses, Alert history, Alert thresholds, Top processes,
Interfaces, and a database card that has no figures to show) carries a small
"i" after its name instead of the sentence under its content. Hovering it or
focusing it from the keyboard shows the note in a cloud, a tap toggles it on a
phone, and Escape or a press elsewhere closes it; a screen reader is read the
note as the button's description. Empty states ("No databases listed",
"Nothing fired on this server") stay where they are - they are the content,
not a note about it. [`src/components/InfoTip.jsx`](../src/components/InfoTip.jsx).

**Availability** — how much of the last 7 and 30 days a server answered at any
of its addresses, and for how long it did not: "99.4%, down 1h" under the
server page's stat cards, and in the **Availability** view (the rail) for every
server this account can see, rolled up per domain and for the fleet, worst
first. Read from `unidash_up_by_server`, which Prometheus records every 30s
(`prometheus/alert.rules.yml`), so a month is two sums over one series rather
than thirty days of every address's `up` folded on each refresh. Only time a
server was *active* counts: inactive and archived time is left out, not
counted as downtime, and so is any time before the rule was first deployed or
while Prometheus itself was down - a server with less history than the window
says how much it has ("of 3d recorded"). There is no 90-day figure:
Prometheus keeps 30 days, and a "90-day" number would be a 30-day one
mislabelled. Figures are cut to one decimal, not rounded, so a machine that was
down at all never reads 100%.

**Top processes** — on the server page, the machine's eight heaviest process
groups (Linux, the agent's `namedprocess_*` series) or services (Windows, the same
per-service expression as the Services panel) over the page's range, one line
each, CPU or memory. Ranked by each one's peak across the range, so the job that
used every core at 03:00 is on the chart even if it has been idle since; hover
at 03:00 and the readout lists every line's value then. One subquery pinned to
the end of the range (`@ end()`) picks the eight, and rides in the page's chart
batch.

**Export data** — on a server's page, the whole page as an Excel workbook (the
sheets are listed in `src/lib/workbook.js`, Availability among them); behind
the overview's round button, the whole fleet - or the domain the toolbar is
filtered to - as one
workbook: a Servers sheet with a row per machine (state, OS, role, platform,
addresses as the API sent them to this browser, the readings now, model, CPU,
memory and disk sizes, partitions in brief, active alerts, 7- and 30-day
availability, agent version), then Partitions (every machine's, with a Server
column), Alerts and Availability. Built in the browser from the same batched
queries the page makes, 32 to a request, with the progress on the button; for
anyone signed in.

**Finding a server** — search by name, IP, OS or domain; filter by domain or
by status; sort by status (worst first), name, IP or current CPU/memory/disk
load; group by OS, status or domain; or filter to unhealthy only. Sorting is honest about missing data — a server with no metrics
sorts last, not as zero — and IPs sort numerically, so `.2` precedes `.10`.

There are two alert panels, and the difference between them is the difference
between "something is wrong" and "someone has been told".

**Active alerts** — what Prometheus's rules hold right now, read from
Prometheus itself. Rules are evaluated server-side every 30s; an alert appears
here as *pending* the moment its condition is first true, and turns into a
firing row when its `for:` wait has elapsed - which is the moment Alertmanager
dispatches it to Cliq. So a server that stops answering shows up
within a scrape or two (as pending, hollow dot) and is red in about two minutes,
and the panel is true whether or not anyone had the dashboard open. Silenced
and inhibited alerts, which only Alertmanager knows about, stay visible but
muted, because a silence is a decision somebody made. **If you look at one
panel, look at this one.**

**Alerts** — the same kind of thresholds, but evaluated in the browser from the
metrics already on screen, across the whole fleet. Nothing here notifies
anybody, and it stops existing when the tab closes. Its use is that it always
shows the current value next to the threshold, including for the servers that
are fine — so it answers "how close is disk to the 85% that would page me",
which a panel that only lists what has already fired cannot. Think of it as the
gauge; Active alerts is the alarm bell.

A rule can therefore be `OK` here and firing there, or the reverse: this panel
reacts the instant a value crosses, while Prometheus deliberately waits out the
`for:` duration so a 30-second spike does not page anyone.

**Services** — services and systemd units that should be running and are not.
Windows knows which services are set to start automatically; systemd knows
which units have failed. Windows reports trigger-start services as
"Automatic" too, so `SERVICE_IGNORE` in [`src/config.js`](../src/config.js)
filters the ones that are stopped by design — tune it rather than learning to
ignore the panel.

**Updates** — pending updates per host across both operating systems, which
the agent reports in different shapes. On Windows it asks Windows Update
every three hours and publishes one series per update, so those are named
and carry Microsoft's severity; on Linux it asks apt or dnf every hour and
publishes counts, so a host shows how many are pending and how many are
security fixes, plus a "reboot required" flag, but cannot name the packages —
the panel says so rather than leaving an empty list looking broken. Absence of
data is not "up to date": each check leaves a timestamp, so the panel can
tell "nothing pending" from "never checked".

The Windows list is only as current as the search. The agent searches
*online*, the same answer Settings gives; where that does not work - a managed
host, or a network that cannot reach Microsoft - it moves the host to the
Windows Update Agent's offline cache after 15 failing minutes and tries
online again later, so a host shows the lagging count rather than none
(`update_search` in `agent.json` pins one or the other).

**PromQL** — an ad-hoc graph/table explorer. Runs on demand, not on the refresh
clock, so a half-typed expression is never sent.

### What changed

A single row above the board on the overview says what happened while nobody
was looking: machines that went down or came back, alerts that started or
resolved, machines added, and machines archived, trashed or deleted - as chips
such as "vx-db down 23m ago" or "HighMemoryLinux on nas resolved 5m ago", each a
link to the machine's page. A machine that flapped is one chip, its latest
change, with how many there were. **Dismiss** marks everything on it as seen.
When nothing changed the row is not there at all, so a quiet fleet's page is
exactly what it was.

The window is the last hour, or back to this browser's last visit to the
overview if that was longer ago, and never more than a day; after a Dismiss it
is the last hour again, minus what was dismissed. Both stamps are kept in this
browser's storage (`changesVisit`, `changesDismissed`), not on the server, so
each wall display keeps its own.

Where it comes from: `changes()` over the fleet's `up` for which machines moved
at all, then `up` over the window at a minute's step for only those, `ALERTS` at
the same step for alerts starting and resolving (`ServerDown` is left to the
down chip, which already says it), the inventory's `created_at` for additions,
and each machine's last scrape for removals. The queries go through
`/api/prom/batch` like every other panel, so a domain moderator or a viewer sees
the changes on their own machines only. They are asked once a minute on the
page's refresh clock rather than on every tick, since nothing in them is finer
than a minute. The folding is [`src/lib/changes.js`](../src/lib/changes.js).

### Activity: who signed in, and what they ran

A Linux or Windows server's page has an **Activity** panel for whoever may
change that server - admins and the domain's moderators; a command line can
hold a password, so viewers are not shown it and the API refuses them. Its
header counts the last 24 hours' sign-ins, failed sign-ins, commands and
elevations; below are the sessions, newest first, each a sign-in with its
source and method (ssh, console, rdp), what was run inside it in order, with
elevations (sudo, su, a process under the full UAC token) marked, and the
sign-out or "still signed in". Chips narrow them to those with commands, with
elevation, still signed in, or the failed sign-ins grouped by who and from
where. A command is cut to one line, whole on hover or when opened. The
Export data workbook carries the same rows as an Activity sheet. It is filled
by a host agent installed with `--activity` (agent/README.md, "Activity"),
which reads the machine's own logs and posts what it found once a minute to
`POST /api/agent/servers/<id>/activity` with its agent key. Rows stay in the
`activity_events` table for 30 days, then move to gzip archives the admin
panel's Archives tab offers as one download per month - OPERATIONS.md, "Server activity".
The table and the archive are [`backend/app/activity.py`](../backend/app/activity.py),
the routes [`backend/app/api/activity.py`](../backend/app/api/activity.py), the
panel [`src/components/ActivityPanel.jsx`](../src/components/ActivityPanel.jsx).

### The network side

A **Servers | Network** switch, first in the top bar, before the clock, changes the
whole page to the network devices alone: switches, routers, firewalls, NAS,
access points, NICs and management controllers, UPSs, PDUs and environmental
sensors. On the network side the pressed half and a thin line under the top
bar take the devices' violet, the colour their icon has on the cards. The
network overview has its own address, `#/network`; `#/` is the servers'. The
dashboard opens on the side it was last used on in this browser
(`unidash.side`): a load of `#/` after the network side rewrites the address
to `#/network` before the first frame. Availability stays where it is when
the side changes (it lists the side's machines); every other page goes to the
other side's overview. <kbd>g</kbd> <kbd>n</kbd> and <kbd>g</kbd> <kbd>s</kbd>,
and "Network side" / "Servers side" in the command palette, do the same.

Only a global admin has the switch. A network account is always on the
network side and a servers account always on the servers side, and neither is
offered it: the session's `side` says which (`"all"` for an admin), and an API
that does not send one leaves an admin with both and everyone else on the
servers side - which is also where a signed-out browser is. The API decides
what each account may read; this only decides what the page offers
(`src/lib/side.js`, `src/hooks/useSide.js`).

The server side is the dashboard exactly as it was: the same inventory, the
same counts, the same filters and board. The network side has its own of each:

- **A summary strip**: devices, one chip per device type the fleet has, ports
  up of the enabled ones, ports that lost their link, links over 85%, and
  devices restarted in the last day. Every chip that counts devices is also
  the filter for them, and pressing it again undoes it; so is each type in
  the rail.
- **Devices**: the cards network devices already have (ports up, CPU or
  memory where reported, uptime), in a section per type, only for the types
  present, with the same card and list views.
- **Active alerts** for the devices only. The bell and its count still cover
  the whole fleet on both sides, so an outage is never hidden by being on the
  other one.
- **Ports down, Busiest links, Errors and discards**, across every device at
  once, each row opening its device's page at the Interfaces panel. They are
  the interface alerts' own shapes - enabled physical ports that were up in
  the last day and lost their link, each port's busier direction against its
  speed, errors and discards over the last hour - asked as a handful of
  queries for the whole network fleet, ranked and filtered in Prometheus so
  what comes back is the rows drawn, in two batches through
  `/api/prom/batch` (the port lists once a minute, the links on every tick)
  and scoped by the API like every other query
  ([`src/lib/networkFleet.js`](../src/lib/networkFleet.js); the folding is in
  [`src/lib/interfaces.js`](../src/lib/interfaces.js)).
- **Targets**: the SNMP targets only.
- **UPS, PDU load, Environment, NAS storage**: one table per type the fleet
  has, a row per device, from the network dialect's `upsOnBattery`,
  `upsRuntime`, `upsCharge`, `pduLoad`, `sensorTemperature`,
  `sensorHumidity`, `nasStorageUsed` and `nasStorageSize` roles. A figure
  whose role the dialect does not define reads "not reported".

Nowhere on the network side names a kind of device the fleet does not have.
With no devices at all it is one card - "No network devices yet", what a
device needs, and **Add device** for a writer. The rail counts devices, and
its way in is **Add device**, the Add server form opened on a network device;
Scan network and Enrolment codes are not offered there (the scan looks for
exporters over TCP, a device answers SNMP over UDP, and nothing enrols a
switch). The toolbar keeps search, order and Only unhealthy, and drops domain
and grouping: a network device has no domain, and Devices is already
sectioned by type.

### The first-run tour

The first time anyone signs in on a browser, a welcome card offers a
one-minute tour ("Take the tour", or "Not the first time? Skip."). It is six
to nine steps, depending on the account and the side, each lighting one real
part of the screen with a note beside it: the server (or device) cards, on the
network side the summary strip, Active alerts, What changed (on the network
side, Ports and links), the overview's round button, the Servers | Network
switch for a Super Admin, Ctrl K, on a server's page - which it opens - the
action ball, and, for an account that manages others, the user menu. A step whose part is
not on screen (no changes today, the alerts panel hidden, no server to open) is
left out and the count says so ("1 / 5"). Skip, Back, Next; Escape skips.
Skipped or finished, it is not offered again **in that browser**
(`unidash.tourSeen` in its storage - the owner chose per browser over per
account, so no database change; the same person on another browser or after
clearing site data is offered it again). **Take the tour** in the user menu,
or in the command palette, replays it. It is never shown signed out. The steps
and their selectors are [`src/lib/tour.js`](../src/lib/tour.js); the tour is a
chunk of its own, fetched only when it is shown. Automated runs keep it away
by writing `unidash.tourSeen` before they sign in, or by loading the page with
`?tour=off`.

### Keyboard shortcuts

| Keys | Does |
| --- | --- |
| <kbd>Ctrl</kbd> <kbd>K</kbd> or <kbd>⌘</kbd> <kbd>K</kbd> | Open the command palette |
| <kbd>/</kbd> | Search the fleet (from any page: it goes to the overview first) |
| <kbd>g</kbd> then <kbd>o</kbd> | Go to the fleet overview |
| <kbd>g</kbd> then <kbd>a</kbd> | Go to Active alerts, with focus on the panel |
| <kbd>g</kbd> then <kbd>n</kbd> / <kbd>s</kbd> | Go to the network side / the servers side (an account with both) |
| <kbd>Esc</kbd> | Close the dialog on top, or clear the search |
| <kbd>?</kbd> | List these shortcuts |
| <kbd>Tab</kbd> / <kbd>Shift</kbd> <kbd>Tab</kbd>, <kbd>Enter</kbd> | Move between servers; open the focused one |

None of them is heard while typing in a field, except Ctrl+K, nor while
another dialog is open. There is no separate j/k highlight for the Servers
panel: every card and row is already a button, so the browser's own focus
walks them, and a second highlight would disagree with it.

The **command palette** is one field over a list of every server this account
can see (by name, hostname, address or domain - addresses only as the API
returned them, so a signed-out reader cannot search by an address they are not
shown) and every action this account may take: the views, Refresh now, Add
server, Scan network, Enrolment codes, Manage domains, Edit layout, Users,
Audit log and the admin panel (a Super Admin; both open `#/admin`), Change
password, Take the tour, Sign in and out, on an overview the fleet's Export
data, on the Availability view the monthly report, and on a server's page
Maintenance, Export data and the incident PDF (pressed in the action
panel, closed or open). Each is offered on exactly the rule its own
button follows, so a viewer is never shown what the API would refuse. The last
five servers opened in this browser come first. The list of actions is
`ACTIONS` in [`src/lib/palette.js`](../src/lib/palette.js), one line each.
