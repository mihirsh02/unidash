# Servers and addresses

Part of the UniDash documentation; the index is in the [README](../README.md#documentation).

## One machine, several addresses

A server is identified by its inventory row, not by its IP. Each row can hold
several addresses - a laptop on the office LAN by day and home Wi-Fi by night,
a host with a management NIC and a data NIC - and Prometheus scrapes all of
them under the same `server_id` label. The dashboard joins on that label and
the alert rules group by it, so a machine is "up" when any of its addresses
answers, its history follows it between networks, and its off-network address
never pages anyone.

Add or drop addresses in the **Addresses** panel on a server's detail page.
If the same machine was added twice - once per network - **Merge** folds one
entry into the other: the address moves, the duplicate row goes. Prometheus
does not rewrite the labels on samples it has already stored, so metrics
recorded under the absorbed entry stay under its old id; from the next scrape
everything reports under the surviving one.

Through the API, `address` (one string) is still accepted and returned as the
primary; `addresses` is the full list. With a signed-in session in
`cookies.txt` (OPERATIONS.md shows the sign-in):

```bash
curl -b cookies.txt -X PATCH https://unidash.crimsoni.com/api/servers/<id> \
  -H 'Content-Type: application/json' -d '{"addresses": ["172.23.4.109", "192.168.1.7"]}'
curl -b cookies.txt -X POST https://unidash.crimsoni.com/api/servers/<id>/merge \
  -H 'Content-Type: application/json' -d '{"source": "<other id>"}'
```

### Machines that register themselves

An address that changes on its own - DHCP with no reservation, a laptop that
moves between networks - is handled from the other end: the host tells the
dashboard where it is. The agent on each machine (`unidash-agent`, a
service; [agent/README.md](../agent/README.md)) posts its serial (BIOS/DMI,
or the machine-id where there is none), hostname and current addresses to
`POST /api/agent/announce` whenever they change and every five minutes
regardless - from its own goroutine, so an unreachable API never costs the
host a reading.
The serial is the machine's identity to the API and nothing else: it is
stored and matched on, but no route ever returns it - not the inventory, not
the announce reply - and the dashboard does not show it. Serial-number labels
that exporters volunteer (`node_dmi_info`, disk info metrics) are dropped by
Prometheus on ingest, so they are never stored either.
The API adds any address it can reach on the exporter port, stamps the rest
as still current, and drops an announced address it has not heard of for a
week. Hand-added addresses are never dropped. The agent only sends when the
address set changes, plus the five-minute heartbeat, so most runs cost nothing.

A machine the API has never seen is created in the **pending** state: scraped,
so its metrics are already there, but raising no alerts and shown apart in the
dashboard until someone opens it and clicks **Approve**. A machine that was
added by hand before it could announce is matched the first time by its
**primary** address and gets its serial attached, so both old and new entries
end up self-updating. Matching on the primary rather than any address is
deliberate: whoever can enrol a machine could otherwise attach a new
serial to an existing row by announcing one of its secondary addresses.

Announced addresses must be IPv4 literals - no hostnames, loopback, multicast
or `0.0.0.0` - and are probed on the port the matched row is actually scraped
on. An address already scraped under another row is not added; a machine
whose every address belongs to other rows is refused with a 409 rather than
created as a duplicate target. A wrong code or token counts against a
per-address throttle of the announce route's own.

**Enrolment is by one-time code.** An admin creates a code for each new
machine in the dashboard and it goes into that machine's installer. The first
announcement spends the code and is answered with the machine's own **agent
key**, which it announces with from then on; a code cannot take over a
machine whose agent already holds a key. The old shared
`UNIDASH_ENROLL_TOKEN` is deprecated and still accepted while it is set.
[agent/README.md](../agent/README.md#install) is the canonical
description: the install commands, the admin API for codes, agent keys, and
how to retire the shared token. Nothing needs configuring on the server for
enrolment; two optional API settings change what happens after it:

| Setting | Effect |
| --- | --- |
| `UNIDASH_AUTO_APPROVE=1` | new machines land active, not pending |
| `UNIDASH_ADDRESS_TTL_DAYS` | prune announced addresses not reported for this many days (default 7) |

Two limits. The host has to be able to reach the API, so a laptop at home
without a VPN neither announces nor gets scraped until it is back. And the
very first contact still needs a person to run the install script on the
host; a machine that has never heard of the dashboard cannot find it.

**Each announcement carries the agent's version** (`agent/VERSION`, built
into the binary), and the machine's page shows it under Specifications:
"Agent 2026.10.29.4 (current)", or "update available" when the API ships a
newer one. The API knows what it ships because the agent's installers and
their signed manifest (`agent/dist`) are in its image. A writer's **Update
agent** sets `agent_update_requested` on the row (an audited PATCH); the
reply to the machine's next announcement then carries the shipped version,
and the agent fetches the manifest from the API, checks its RSA signature
and the installer's SHA-256, and replaces itself - unless its host was
installed with `--no-auto-update`. The agent also checks the manifest once a
day on its own. Nothing the signing key did not sign is ever installed, and
an agent refuses a manifest older than the last one it saw, so neither an
agent key nor a rolled-back API can move a machine backwards.
[agent/README.md](../agent/README.md#updates) has the detail.

**One or two agents can also watch UniDash itself.** The stack cannot say it
is down while it is down, so an always-on machine's agent can be given the
Cliq webhook at install time: it checks `/api/health` every minute and posts
one message to Cliq when UniDash has not answered for about three minutes,
and one when it answers again. The API is told which machines watch
(`unidash_outside_watcher_seen_timestamp_seconds`), lists them in the admin
panel's Monitoring stack tab under **Outside check**, and fires `OutsideWatcherSilent` when one
goes quiet. It is the agent's `--watch-webhook` install flag
([agent/README.md](../agent/README.md#install)); re-running `install` with an
empty one, or clearing `watch_webhook` in `agent.json`, switches it off.

### WSL, and machines that run inside another

A WSL distribution is Linux to the queries - the agent on 9100, the Linux
dialect, the Linux rules - but it is not a machine of its own: it lives inside
a Windows laptop and stops answering the moment that laptop does. The
inventory carries two extra facts for it, both optional, both orthogonal to
`os`:

- `platform` - `wsl` today (`PlatformKind` in `models.py` is where a VM or a
  container would be added). Shown instead of the OS word on the card and in
  the detail header, and given its own group when grouping by operating
  system.
- `host_id` - the id of the server it runs inside. The card says "on mihir",
  the detail page says "runs on mihir" with a link, the host's page lists
  what runs inside it, and a **Runs on** select on the detail page sets it by
  hand. The API refuses a server as its own host and a two-machine loop.

How the dashboard finds out:

1. **The machine says so.** The Linux agent (`agent/collect_linux.go`)
   detects WSL from `/proc/version` and `WSL_DISTRO_NAME`, and - where Windows
   interop is allowed - runs PowerShell on the host to read its BIOS serial.
   That is the exact string the host's own Windows agent announces as, so the
   API links the two rows precisely. Docker Desktop's distribution disables
   interop; such a guest still says it is WSL and gets its host by hand.
2. **The kernel gives it away.** For a row that never announces, the fleet
   query reads `node_uname_info` and treats a `microsoft`/`WSL` kernel
   release as WSL (`platformOf` in `src/metrics.js`). Display only; it is
   not written back to the inventory.

Alerting knows about it too. Every scrape target carries `host_server_id`:
the server's own id for a machine on its own hardware, the host's id for a
guest. `ServerDown` keeps that label and `platform`, and an Alertmanager
inhibit rule mutes a guest's `ServerDown` while its host's is firing - the
laptop going off is one incident, not two. The Active alerts panel shows the
guest's alert as *inhibited* rather than hiding it.

## The life of a server

A machine is not simply present or deleted. `state` on each inventory row —
toggled from its detail page — decides how it is monitored:

| State | Scraped? | Alerts? | In the grid? |
| --- | --- | --- | --- |
| `active` | yes | yes | yes |
| `inactive` | yes | **none at all** | yes, badged and tallied separately, sorted last |
| `pending` | yes | none | yes, badged, until someone approves it (self-registered machines) |
| `archived` | **no** | none | **no** - only in the rail's Archived view |
| `trashed` | **no** | none | **no** - only in the rail's Trash; deleted for good after 7 days |

**Trash** is the landing on the other side of delete. **Delete**, in the
Lifecycle group of a server's action ball, moves it here rather than deleting
it: scraping stops,
it leaves every list, and a clock starts. Seven days later (`UNIDASH_TRASH_DAYS`)
the API deletes it for good, checked hourly and at startup so a restart never
resurrects one. **Restore** from inside the trash puts it back as it was;
**Delete permanently** skips the wait, and is the only action that asks for
confirmation, because it is the only one that cannot be undone.

**Archived** is for a machine that has left the fleet but whose record is
worth keeping: a decommissioned box, a laptop handed back. It leaves the
service-discovery document, so Prometheus stops scraping it and its target
disappears; it leaves every list, menu and panel in the dashboard; and its row

- addresses, domain, serial - stays, so **Restore** on its detail page brings
it back exactly as it was, with its history in Prometheus still attached to
the same id. Reach archived machines through **Archived** in the rail's Fleet
status rollup, which is the one place they appear.

**Inactive** is for a machine that is off more often than on — a spare, a
laptop, a lab box. It is still scraped, so its metrics appear whenever it
happens to be up, and its page works exactly as before; what changes is that it
raises **no alerts of any kind**. Not just "not unreachable": a full disk, a
stopped service or a pending reboot on an inactive machine is information, not
an incident, and paging someone about a box they switched off is how a fleet
teaches people to ignore it.

That is written once and enforced on both sides of the wire:

- The API writes a `server_state` label into the file_sd document, so
  Prometheus itself knows the state of every target.
- `alert.rules.yml` opens with a recording rule that names the machines worth
  paging about — `unidash_active` is `max by (server_id, server_name) (up{job="unidash", server_state="active"} == 1)`
  — and every alert joins against it with `and on (server_id) unidash_active`.
  `ServerDown` cannot use the join (a down machine is not `up`), so it filters
  on the label directly.
- The browser's own rules filter the same way, so the dashboard and
  Alertmanager never disagree about who is on call for what.

Inactive machines keep a neutral card whatever their scrape status, and get
their own row in the rail's **Fleet status** rollup rather than being counted
as unreachable — the tally stays green while a spare is switched off.

**Delete permanently** - offered only on a trashed server's page, and the one
action that asks first - removes the row as well as the target.

A server's **role** - general, database, file or web - is the other thing
about it that decides how it is alerted on: not whether, but at what line.
It is set when the server is added and changed from the **Role** select on
its page (a viewer sees it as text there when it is not general); a machine
that registers itself starts as general and its announcements never change
it, since a machine can say it is WSL but not that it is the payroll
database. Every change of role or of a server's own lines is in the audit
log with what it was before and what it became. See
[Alerting](alerting.md#each-servers-own-line) for the lines themselves.

The label is deliberately `server_state` and not `state`: a target label named
`state` would collide with the `state` label on `windows_service_state` and
`node_systemd_unit_state`, and Prometheus resolves that by renaming the
metric's own label to `exported_state` — quietly breaking the Services panel.

### One machine added twice

Adding a server never asks "is this machine already here?" - it cannot know.
So two things make sure a machine whose address changed and was re-added by
hand ends up as one row again, without anyone pressing Merge:

- **At add time.** A server added with the same name (any case), operating
  system and exporter port as an existing row is not created: its address
  joins that row, and the API answers with the row it joined (200, not 201).
  The dashboard opens that machine.
- **From what the machine says.** Every exporter reports the machine's own
  hostname. Twenty seconds at a time (`UNIDASH_RECONCILE_SECONDS`; 0 turns it
  off), the API asks Prometheus for every active server's hostname and folds
  any newer row that reports the same hostname, OS and port as an older one
  into the older one - the same merge as the button, so the older id keeps
  the history and the alerts. A row that has announced itself (has a serial)
  is never the one absorbed; two announced rows with one hostname are for a
  person to look at. WSL reports its Windows host's hostname, but is Linux,
  so it stays its own row.

The Merge button remains for the cases neither rule can see - two rows with
different names whose machine is down and reporting nothing.

## Domains

A machine's OS, address and status are facts about the machine. Which part of
the business it serves is not — "production", "staging", "Bangalore DC" are
decisions somebody makes, and no exporter can report them. Domains are where
those go: create them from the tag button beside the **Domain** filter, then
assign each server from its detail page or when adding it.

They are records rather than a free-text field on each server, which matters
once there are more than a handful of machines:

- **A typo would make a new group.** `Production` and `production` as loose
  strings are two domains that look like one, and nobody notices until a filter
  quietly omits half the fleet. The id is a slug of the name, and creating a
  second domain that slugs the same way is refused.
- **An empty domain is useful.** Creating "DR site" before its machines exist
  is how somebody plans; a field on a server cannot hold a group with no
  members yet.

Renaming changes the display name only — the id, and therefore every server's
reference to it, is untouched. Deleting a domain **unassigns** its servers
rather than removing them, and the dialog says how many before you confirm.

The domain reaches Prometheus as a `domain` label on the target, so an ad-hoc
query or a future alert rule can say `domain="production"` directly. The label
is written only for servers that have one: `domain=""` on every unassigned
machine would make `domain!=""` the only way to ask a question that should read
`domain="production"`.

Once a server has a domain you can filter the grid by it, group by it, or type
the domain's name into the search box — search matches the domain name as well
as the server's own fields.
