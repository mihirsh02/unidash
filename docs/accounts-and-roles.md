# Accounts and roles

Part of the UniDash documentation; the index is in the [README](../README.md#documentation).

## Signing in

**Everything needs a signed-in account by default** - the fleet, the charts,
the alerts, not just the controls that change things. A list of every machine
the organisation runs, with its addresses and what is failing on it, is
exactly what someone probing the network would like to have. A wall display on
a trusted network can be opened up with `UNIDASH_PROTECT_READS=0`: reads are
then anonymous and only writes need a session.

Accounts live in PostgreSQL. There are no built-in ones; the first
administrator is created once, as described under [The first admin](#the-first-admin),
a Super Admin creates the rest in the admin panel's **Users** tab (profile
menu, **Admin panel**), and a Server, Network or Domain moderator from **Users**
in the user menu.

Once signed in, click your username to change your own password. The current
password is required even though the session is already open - a session is
what an unattended browser leaves behind - and a successful change invalidates
every other session, because the token carries a fingerprint of the password
hash.

| Variable | Default | Effect |
| --- | --- | --- |
| `UNIDASH_SECRET_KEY` | random per process | Signs session cookies. Required in the container stack, where a new key at each start would sign everybody out on every restart. |
| `UNIDASH_PROTECT_READS` | on | Require a session to read anything. `0` lets anyone who can reach the site read the fleet. |
| `UNIDASH_SESSION_TTL` | `600` | **Idle** timeout in seconds: a session ends this long after its last use, not after sign-in. |
| `UNIDASH_ALLOW_ANONYMOUS_WRITES` | off | With no account yet, allow writes anyway - a checkout on one person's machine. Otherwise writes are refused until an account exists. |
| `UNIDASH_COOKIE_SECURE` | auto | The cookie is `Secure` whenever the request arrived over HTTPS, directly or via `X-Forwarded-Proto`. The container stack sets `1`. |
| `UNIDASH_SETUP_ALLOW_REMOTE` | off | Let the one-time setup screen be used from another machine (see below). |
| `UNIDASH_LOG_LEVEL` | `INFO` | Python log level for the `unidash.*` loggers. |
| `UNIDASH_DATA_DIR` | `backend/data` | Where the database mirrors live (the copies read while PostgreSQL is down), and where an install from before schema v9 kept its JSON stores. The per-file `UNIDASH_*_FILE` variables still override individually. |
| `UNIDASH_ENV_FILE` | `backend/.env.local` | Where the configuration file below is read from. |

Usernames may not contain `:` or the pipe character (the session token's field
separators). At startup the API warns when `UNIDASH_SECRET_KEY` is not set,
and when an enrolment or webhook token is shorter than sixteen characters.

The session is a signed, HttpOnly, SameSite=Lax cookie: JavaScript cannot read
it, so an XSS bug cannot steal it, and a cross-site form cannot POST with it.
There is no session table - the cookie carries its own expiry and signature.

**The timeout is idle time, not session length.** Every authenticated request
re-issues the cookie with a fresh window, so working in the dashboard keeps you
signed in and walking away signs you out. The dashboard's own polling does not
count as use - the browser pings the session endpoint only after a real click,
keystroke or scroll, and re-checks when the tab regains focus - so a dashboard
left open on a wall lapses like any other idle session.

Outside the container stack, rather than depending on the shell that happens
to start uvicorn, configuration is read from `backend/.env.local` (gitignored)
by `app/__init__.py` before anything looks at the environment. Real
environment variables still win. The format is `KEY=value`, one per line; an
optional `export` prefix, matching surrounding quotes and a trailing
`# comment` on unquoted values are all understood. The container stack does
not use this file: its API reads `api/api.env` from the stack's `settings`
volume instead ([OPERATIONS.md, "The settings volume"](../OPERATIONS.md#the-settings-volume)).

### Roles and domain users

Four roles, in a ladder the owner put in one line: *super admin -> choose
between server and network -> server and network admin respectively; server
admin > domain moderator > viewer*.

| Shown as | Stored as | sees | may change |
| --- | --- | --- | --- |
| **Super Admin** | `admin` | every server and every network device, on both sides | anything, including every account, the domain list, the audit log and the stack's settings |
| **Server admin** | `side_admin`, side `servers` | every server - every domain and the unfiled ones - and no network device | what the Super Admin may change on the servers side: every server (add, edit, archive, delete, merge, thresholds, roles), the domain list, maintenance windows for a server or a whole domain, silences and acknowledgements by server, enrolment codes, agent-key resets; and the Domain moderators and Viewers of the servers side |
| **Network admin** | `side_admin`, side `network` | every network device and no server | what the Super Admin may change on the network side: every network device (add, edit, set its type, archive, delete), its maintenance windows, silences and acknowledgements; and the Viewers of the network side |
| **Domain moderator** | `domain_admin` (servers side only) | only servers in the domains it was granted | those servers - add, edit, retire - the viewers whose domains lie within its own, and its own password; not other domains, not unfiled machines, not other admins or the domain list |
| **Viewer** | `viewer` | only servers in the domains it was granted, or every network device | nothing but its own password |

The side admin is one role, stored once with the account's side; the side is
what makes it a Server admin or a Network admin, and everywhere a role is
shown - the Users list, the user menu, the audit log, the tour - it is named
for its side. It is **not** a Super Admin: it never sees the other side, and
what belongs to neither side stays the Super Admin's alone - the audit log,
the stack's health and settings (Prometheus, Alertmanager, the backups),
Prometheus' and Alertmanager's own pages, the digest's *send now*, the PromQL
explorer, the exporter ports (and scraping anything but the default ports),
silences that are not about one server (an alert name everywhere, a regex),
and the Servers | Network switch.

`domain_admin` is for whoever actually runs a team's boxes, who until it
existed had to be handed the global admin because there was nothing in
between. Either scoped role can instead be granted **every server** - the
whole fleet, present and future, unfiled machines included - without gaining
the accounts, the domain list or the admin pages.
[docs/visibility.md](visibility.md) is the reference for who sees what
and where each rule is enforced.

Every account below an admin is also on one **side**: *servers* or
*network*. A network account sees every network device and no server, and
has no domains, because network devices are not filed in one - so there is
no Domain moderator on that side: a network account is a Network admin or a
Viewer. A servers account never sees a network device, even one granted
every server. The Super Admin is on both sides and is never asked.

Who makes whom, in the Users dialog and in the API alike:

| Caller | may create, edit and delete |
| --- | --- |
| Super Admin | anyone, on either side, including Server admins, Network admins and other Super Admins |
| Server admin | Domain moderators and Viewers on the servers side, with any domains or every server; it may move one between those two roles |
| Network admin | Viewers on the network side |
| Domain moderator | Viewers inside its own domains |

Only a Super Admin makes, changes or deletes a Super Admin, a Server admin or
a Network admin, and only a Super Admin moves an account to the other side.
An account a caller does not manage is not in its list and answers 404, as a
hidden server does.

When a Super Admin adds an account the first choice is Servers or Network,
and the rest of the form is that side's, with that side's roles: Server
admin, Domain moderator, Viewer (and Super Admin); or Network admin, Viewer.
Everyone else is on one side already and is not asked. Moving an existing
account to the other side is a confirmed edit in the same dialog - it drops
the account's domains (moving to network) or asks for them (moving to
servers), a Domain moderator moved to the network side becomes a Viewer there,
and the account is signed out everywhere.

Schema v12 added the role. Before it, the network side's admin was stored as
a `domain_admin` with side `network` and shown as "Network admin"; the
upgrade turns every such account into a `side_admin` - the same devices to
change, and now the network viewers to manage - and ends its sessions, as
any change of role does. From then on the database refuses a network
`domain_admin`.

A grant is a set of *domains*, not a set of servers, so a machine moved into a
domain becomes visible to that domain's people at once and nobody has to
remember to re-grant anything. Deleting a domain revokes it from every account
that held it, so a later domain reusing the slug cannot inherit the grant.

A server with **no domain** is admin-only (only the Super Admin or the
Server admin changes it; an account granted every server also sees it, and a
domain moderator granted every server changes it too). That is the safer reading of
"only the assigned domain servers": a machine that has just announced itself
and has not been filed should not appear to everyone before somebody decides
where it belongs.

`GET /api/servers` is the choke point for the inventory: everything the
dashboard draws is joined onto that list, so a machine missing from it is
missing from the whole UI. **Metrics are scoped the same way** - the dashboard
reads Prometheus through the API (`/api/prom/...`), which filters every answer
by `server_id` - and Prometheus' and Alertmanager's own pages, at `/prom` and
`/alertmanager`, are admin-only and read-only. The PromQL explorer is hidden
from everyone else, since a raw query box reaches every series Prometheus
holds. The reasons for each of those choices are in
[docs/visibility.md](visibility.md).

### The first admin

There is **no built-in username and no built-in password**, and
`UNIDASH_USERS` / `UNIDASH_ADMIN_PASSWORD` are no longer read (an install that
still sets them gets a warning saying so). Instead, an install whose account
table is empty shows a one-time setup screen that creates the first
administrator and signs them in.

Two conditions, not one, and the second matters more than it looks:

1. **The users table is empty.** The window shuts the moment an account
   exists and cannot be reopened — deleting your own account is refused, and
   so is deleting the last admin.
2. **The request comes from this machine.** An empty table is a fact about
   the *server*, not about the caller, so on a fresh deployment the first
   condition alone meant whoever reached the API first became its
   administrator. On a network where anything else can route to this host,
   that is a race you can lose without ever knowing it ran. Set up from the
   console of the box you just installed on, which costs nothing and closes
   it. `UNIDASH_SETUP_ALLOW_REMOTE=1` reopens it if nobody can reach the host
   itself; the API says so at startup while the table is still empty, because
   that combination is the whole risk in one line.

A refusal on either condition answers the same 409 with the same sentence, so
a stranger cannot use the endpoint to discover that a fresh install is sitting
here waiting to be claimed.

The account is created by a single statement behind an advisory lock, so
simultaneous setup requests produce exactly one administrator. They used to
produce one *each*: the route checked that the table was empty outside the
store's lock, and the write underneath was an upsert, so twelve concurrent
requests created twelve admins and told all twelve they had succeeded.

From a terminal, the same thing, and the way back in if you are locked out

- run from the `backend` folder, against the same database:

```bash
cd backend && python -m app.users create-admin <username>
docker compose run --rm -w /srv/backend api python -m app.users create-admin <username>   # in the container stack
```

In the container stack the second form is the normal way to create the first
admin: a browser reaches the API through the web container, so it is never
"this machine" to the setup screen.

Upgrading from a previous version needs no action: `data/users.json` and
`data/domains.json` are imported once, on the first start that finds the
tables empty. A bare hash in the oldest format (`{"users": {"name":
"<hash>"}}`) is imported as an **admin** — reading it as a viewer would
silently demote the only account an upgraded install has, leaving nobody able
to grant it back.
