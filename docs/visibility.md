# Who can see what

Four roles, two sides, and one rule about machines with no domain. This
document is the reference the code points at; the enforcement lives in
`backend/app/auth/gates.py` (`Principal.scope`, `sees_server`,
`may_change_server`, and the domain halves `visible_to` and `may_change`) and
is applied at the places listed under *Where it is enforced*.

## The roles

| Role | Stored as | Sees | Changes |
| --- | --- | --- | --- |
| Super Admin | `admin` | every server, every network device, every domain, every account | anything, including accounts and the domain list |
| Server admin / Network admin | `side_admin` (+ `side`) | every row of its side | every row of its side, the domain list (servers side), and its side's accounts below it |
| Domain moderator | `domain_admin` | servers in the domains granted to it | those servers, and the viewers whose grants lie entirely inside its own (it creates viewers only) |
| Viewer | `viewer` | servers in the domains granted to it | nothing but its own password |

`Principal.is_admin` is the **global** admin only. A side admin and a domain
admin are deliberately not one: every existing `is_admin` check means "may do
this to anything, on both sides", and widening it would have handed the other
side - or the user table - to a role that may not have it. The narrower
permissions have their own names: `can_write` (may change some rows),
`admin_of(side)` (the Super Admin, or that side's admin: the domain list, a
domain's maintenance window, enrolment codes, an agent-key reset) and
`manages_accounts`. Which accounts a caller may manage is decided in
`backend/app/api/accounts.py` (`_may_manage`, `_guard_creates`).

What belongs to neither side stays `is_admin`: the audit log, the stack's
settings and health pages, the digest's send-now, the client-error log, the
raw `/prom` and `/alertmanager` proxies, the exporter ports and any
non-default scrape port, and a silence or acknowledgement that is not about
one server. A Server admin is built with `all_domains` set (its reach is
every server, by role) and keeps no grant in the table; a Network admin
holds no domain at all.

Either scoped role may instead be granted **every server** (`all_domains`):
the whole fleet, present and future, unfiled machines included. That widens
what the account sees (and, for a domain moderator, changes) and nothing else -
not the accounts, the domain list or the admin routes.

## Two sides: servers and network

Every account below a Super Admin is on one **side** (`users.side`, schema
v8): `servers` or `network`. The Super Admin is on both and is reported as
`all`; it is never asked. Every account that existed before sides is a
servers account.

| Side | Role | Sees | Changes |
| --- | --- | --- | --- |
| servers | Server admin (`side_admin`) | every server, filed or not | every server, and the domain list |
| servers | Domain moderator | servers in its domains (or every server) | those servers |
| servers | Viewer | servers in its domains (or every server) | nothing |
| network | Network admin (`side_admin`) | every network device | every network device |
| network | Viewer | every network device | nothing |

There is no domain moderator on the network side: a domain moderator is a list of
domains, and a network device is filed in none. Schema v12 turned every
network `domain_admin` there was into a `side_admin`, and the database
refuses the combination from then on (`users_role_side_check`).

A row's side is its `os`: `network` is the network side, everything else the
servers side. The side is asked **before** the domain, in `sees_server` and
`may_change_server`, so a servers account granted every server still sees no
network device, and a network account sees no server whatever its grants say.
A network account holds no domains at all - network devices are not filed in
one - so the account routes refuse a grant for it with a 400, `visible_to`
answers `False` for it on any domain, and `/api/domains` lists it none.

A side admin manages the accounts of its own side below it - a Server admin
the servers-side Domain moderators and Viewers, a Network admin the network
Viewers - and never a Super Admin, another side admin or an account on the
other side; those answer 404, as a hidden server does. A domain moderator's
reach stays the servers-side viewers inside its domains. Only a Super Admin
makes a side admin or a Super Admin, and only a Super Admin moves an account
between sides. Moving an account between sides drops its
domains (to network) or needs a grant (to servers), and ends its sessions, as
a change of role does; the audit row carries `side` and `side_from`.

## A server with no domain is Super Admin only

Not "visible to everyone" — the opposite. A machine that has just been
discovered and not yet filed should not appear to every viewer in the building
before somebody decides where it belongs. `visible_to` returns `False` for an
unassigned server unless the caller is a global admin or holds `all_domains`
(the Server admin does, by role), and `may_change` only for those same
accounts when they may write; there is a test per route that says so.

A **viewer with no domain at all** is a deliberate Super Admin act: it reaches
nothing, and a domain moderator is not offered the option, because a domain moderator
leaving every box unticked would otherwise create an account it cannot manage.

## Where it is enforced

Enforcement is on the way **out of the API**, never in the dashboard. A
component that declines to draw an address has still been sent it.

| Surface | How |
| --- | --- |
| `GET /api/servers` | `sees_server` per row. This is the choke point the UI joins everything onto. |
| Server writes (`POST`/`PATCH`/`DELETE`/merge) | `_guard_domain` (`may_change_server`) — 404 when invisible, 403 when visible but forbidden. Applied to the *destination* of a domain or OS change and the *source* of a merge, which were the ones that looked safe and were not. Creating a row on the other side, or turning one into the other side's by its OS, is a 403 that says so (`_guard_side`). |
| Silences, acknowledgements, maintenance windows | the server the matcher, alert or window names, through `sees_server` and `may_change_server`; the lists through `allowed_ids` |
| Server activity (`GET /api/servers/{id}/activity`, the Activity panel) | a read gated like a write: `require_inventory_write` and `may_change_server`, because a command line can hold a password - admins and the domain's moderators, never viewers. The archive list and downloads are `require_admin` (`api/activity.py`) |
| `/api/prom/query`, `/query_range`, `/batch` | the query confined to the caller's servers before Prometheus sees it (`backend/app/promscope.py`), then the results filtered by `server_id` as a second layer |
| `/api/prom/targets` | same, and it matters most here: a target carries `instance` and `scrapeUrl`, so an unscoped answer hands over addresses |
| `/api/prom/alerts`, `/api/alerts` | same, on the alert's own labels |
| `/prom/`, `/alertmanager/` (raw proxies) | nginx `auth_request` → `/api/auth/verify-admin`. **Super Admin only.** |
| Anonymous, everywhere | `backend/app/redact.py` removes addresses, ports, hostnames and hardware detail |

### Why the raw proxies are admin-only rather than scoped

Prometheus and Alertmanager are proxied *beside* the API, not through it, so
none of the filtering above reached them. Guarding them with "is there a
session" was not enough — measured on the live install, a viewer holding one
domain got 2 series from `/api/prom/query` and **9, with every machine's
address, from `/prom/api/v1/query` beside it**.

There is nothing to scope on those paths: they return whatever Prometheus says,
and a global admin may see all of it anyway. Nothing in the dashboard calls
them — every panel goes through `/api/prom/*` — so restricting them costs the
product nothing and closes the bypass completely.

### Why Prometheus queries are confined on the way in, and filtered on the way out

Every series the dashboard can produce carries `server_id` — the targets file
sets it on every target, and `src/metrics.js` aggregates `by (server_id, ...)`
throughout, deliberately.

Scoping used to happen only on the way back: run the caller's query as
written, then drop every result series whose `server_id` was not one of
theirs, along with every series carrying no `server_id` at all. That trusts a
label the query itself can write: `label_replace(...)` or a
`group_left(server_id)` join can dress any machine's series in one of the
caller's own ids, and a filter on results cannot tell a real label from a
forged one.

So a scoped caller's query is now rewritten before Prometheus sees it: every
metric selector gets `server_id=~"<the caller's ids>"`, and whatever the query
then does with labels, every series it can touch already belongs to the
caller. The rewrite is checked by Prometheus itself (`/api/v1/parse_query`):
a query the rewriter misreads is refused, so a bug there costs the caller an
error, never a leak. The result filter stays as a second layer. Admins are
not rewritten.

One known consequence: `max(prometheus_rule_group_last_duration_seconds)`, used
for the admin panel's Monitoring stack readout, has no `server_id`, so a
scoped caller would get an empty result; only a Super Admin, who is not
rewritten, is ever shown it. That is the rule working, not failing.

## What is not covered yet

- Rate limiting is per address, not per principal.
