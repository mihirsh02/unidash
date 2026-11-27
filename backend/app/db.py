"""PostgreSQL: where every piece of UniDash's own data is kept.

Accounts, domains and their grants, settings, the audit log, acknowledgements,
maintenance windows - and, since schema v9 (2026-09-27, by the owner's
decision), the server inventory, the agents' keys, the one-time enrolment
codes and the weekly digest's "last sent". Those four were JSON documents in
the data directory until then; each is imported from its file once, on the
first start that finds its table empty, and the file is deleted after.

What is still a file, and why each has to be:

* the **mirrors** (below): the copy that is read while Postgres is down;
* the **held sign-outs** (auth/sessions.py): sign-outs made during an outage,
  held until the database answers again;
* Prometheus's **file_sd documents** (targets/*.json), which Prometheus reads
  from disk - derived from the inventory on every change, never read back.

Accounts came first (2026-09-19), where the JSON version had three real gaps:

* **One writer.** `users.json` was read-modify-write under a thread lock,
  which held only because the API runs a single uvicorn worker.
* **No audit trail.** Nothing recorded who granted whom which domain, or when.
  For access control that is the question you actually get asked.
* **No referential integrity.** A grant and a domain were two files that could
  disagree, and `forget_domain()` existed to hand-emulate what
  `ON DELETE CASCADE` gives for free. It is a foreign key now.

Staying up when the database is not
-----------------------------------
This is a monitoring dashboard, so it is the thing you open to find out why
something is down — and a database outage must not be what stops you looking.
Every write therefore also lands in a JSON **mirror** beside the old files.
If Postgres cannot be reached, the stores fall back to reading that mirror and
the API runs read-only: people can still sign in and look at the fleet, and
anything that would write says plainly that the database is unreachable.

The mirror is never the source of truth. It is only ever written from
Postgres, never read back into it.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, Optional

if TYPE_CHECKING:  # psycopg is imported lazily; the hint needs only its name
    from psycopg.sql import Composable

from . import DATA_DIR, env_float, env_int, env_str

log = logging.getLogger("unidash.db")

#: A file holding DATABASE_URL=..., used when UNIDASH_DATABASE_URL is unset.
#: Only what UNIDASH_DB_CREDENTIALS names; there is no default location.
_CREDENTIALS = os.getenv("UNIDASH_DB_CREDENTIALS", "").strip()
CREDENTIALS_FILE: Optional[Path] = Path(_CREDENTIALS) if _CREDENTIALS else None

#: How long a cached read stays good. The API runs one worker and invalidates
#: on its own writes, so this only covers an edit made straight in psql. The
#: tests set it to 0, because two store instances holding separate caches for
#: two seconds is a race nobody wants to debug in a test.
CACHE_TTL = env_float("UNIDASH_DB_CACHE_TTL", 2.0)

#: How long to stop trying after a failed connection.
#:
#: Without this, EVERY call re-dials a database that is not there and waits out
#: the connect timeout - and an authenticated request touches the store three
#: or four times, so a single page load would hang for the better part of a
#: minute. Degraded mode has to be fast to be worth having, so a failure opens
#: the circuit and the stores go straight to the mirror until it closes again.
RETRY_AFTER = env_float("UNIDASH_DB_RETRY_AFTER", 5.0)
CONNECT_TIMEOUT = env_float("UNIDASH_DB_CONNECT_TIMEOUT", 3.0)

#: The longest any one statement may run, and the longest one may wait for a
#: lock, in milliseconds. There is one connection behind one process-wide
#: lock (see Database), so a statement that stalls - a lock held by a psql
#: session somebody forgot, a cluster wedged on its disk - used to hold that
#: lock for as long as it stalled, and every signed-in request queued behind
#: it. Nothing this application asks of Postgres takes more than a few
#: milliseconds on a healthy database, so five seconds is an outage, not a
#: slow query, and failing it hands the request to degraded mode instead.
#: UNIDASH_DB_STATEMENT_TIMEOUT_MS and UNIDASH_DB_LOCK_TIMEOUT_MS, for a
#: database further away than the same host.
STATEMENT_TIMEOUT_MS = env_int("UNIDASH_DB_STATEMENT_TIMEOUT_MS", 5000)
LOCK_TIMEOUT_MS = env_int("UNIDASH_DB_LOCK_TIMEOUT_MS", 2000)

#: TCP keepalives and a user timeout, so a connection whose far end has
#: vanished - the container recreated, a laptop's network dropped - is
#: noticed in under a minute rather than at the kernel's default of two hours.
#: Until it was, the next query waited on a socket nobody would ever answer.
#: tcp_user_timeout is Linux-only; libpq ignores it elsewhere.
KEEPALIVES = {
    "keepalives": "1",
    "keepalives_idle": "30",
    "keepalives_interval": "10",
    "keepalives_count": "3",
    "tcp_user_timeout": "30000",
}

#: 12: v11 (device_events) and v12 (side admins) were built at the same
#: time and numbered apart so neither had to be renumbered when both landed.
#: Every block below is idempotent, so the order they are applied in on an
#: upgrade does not matter.
SCHEMA_VERSION = 22

#: What schema v14 added: what the admin panel asks the scheduler to do. And
#: v16's index on it, here so a new install and an upgrade get the same.
OPS_TABLES = """
-- The admin panel's requests: of the backup scheduler (deploy/scheduler.py) -
-- back up now, delete one run, delete the failed runs - and of the control
-- service (deploy/control.py, v15) - restart a service, delete old images,
-- clear the build cache. The API writes a row; the one process allowed to do
-- that kind claims it within seconds, does it, and writes the outcome back.
-- Kept 30 days.
CREATE TABLE IF NOT EXISTS ops_requests (
    id           bigserial PRIMARY KEY,
    kind         text NOT NULL CONSTRAINT ops_requests_kind_check CHECK (kind IN (
                     'backup', 'delete_backup', 'delete_failed',
                     'restart', 'prune_images', 'prune_build_cache')),
    target       text,
    requested_by text,
    requested_at timestamptz NOT NULL DEFAULT now(),
    started_at   timestamptz,
    finished_at  timestamptz,
    ok           boolean,
    result       text
);

-- v16: one open request per thing asked for. The API used to look for an
-- open row and then insert, and two quick clicks both found none and queued
-- the same backup twice; with this index the second INSERT fails, and the
-- API answers it 409 like the first check. Any duplicates an older version
-- queued are closed first (oldest kept), or the index could not be built -
-- once, while the index is not there yet, so a start with it does nothing.
DO $$
BEGIN
    IF to_regclass('ops_requests_one_open') IS NULL THEN
        UPDATE ops_requests r SET finished_at = now(), ok = false,
               result = 'superseded: the same request was already queued'
         WHERE r.finished_at IS NULL
           AND EXISTS (SELECT 1 FROM ops_requests o
                        WHERE o.finished_at IS NULL AND o.kind = r.kind
                          AND coalesce(o.target, '') = coalesce(r.target, '') AND o.id < r.id);
        CREATE UNIQUE INDEX ops_requests_one_open
            ON ops_requests (kind, coalesce(target, '')) WHERE finished_at IS NULL;
    END IF;
END
$$;
"""

#: What schema v13 added: each day's availability, summed (monthly.py).
#: What schema v17 added: the Cliq channels the admin panel keeps
#: (app/cliq_channels.py). The relay posts every alert, note and report to
#: each of them, and to UNIDASH_CLIQ_WEBHOOK_URL if that is set too.
CLIQ_TABLES = """
-- A Zoho Cliq incoming-webhook URL is a credential: anyone holding it can
-- post as UniDash. Kept whole here (the relay needs it whole) and never
-- read back whole by the API, which shows the link with its key masked.
CREATE TABLE IF NOT EXISTS cliq_channels (
    id         bigserial PRIMARY KEY,
    name       text NOT NULL,
    url        text NOT NULL UNIQUE,
    -- v18: a channel's webhook, or a bot's (its subscribers' direct messages).
    kind       text NOT NULL DEFAULT 'channel' CONSTRAINT cliq_channels_kind_check CHECK (kind IN ('channel', 'bot')),
    -- v18: the one the weekly digest and the monthly report go to, when set;
    -- unset everywhere, they go to every target.
    is_default boolean NOT NULL DEFAULT false,
    -- v19: which notifications it receives (cliq_channels.TOPICS); NULL is
    -- all of them, which is what every target received before.
    topics     text[],
    added_by   text,
    added_at   timestamptz NOT NULL DEFAULT now()
);
"""

#: v18's two columns on an install that has v17's table (the CREATE above
#: has them for a new install), and the index that keeps the default to one
#: row - here and not in the CREATE, because SCHEMA runs before the
#: migrations and the index needs the column the migration adds.
CLIQ_V18 = """
ALTER TABLE cliq_channels ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'channel';
ALTER TABLE cliq_channels DROP CONSTRAINT IF EXISTS cliq_channels_kind_check;
ALTER TABLE cliq_channels ADD CONSTRAINT cliq_channels_kind_check CHECK (kind IN ('channel', 'bot'));
ALTER TABLE cliq_channels ADD COLUMN IF NOT EXISTS is_default boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS cliq_channels_one_default ON cliq_channels ((true)) WHERE is_default;
"""

#: v19's column on an install that has v18's table.
CLIQ_V19 = """
ALTER TABLE cliq_channels ADD COLUMN IF NOT EXISTS topics text[];
"""

DAILY_TABLES = """
-- One row per machine per day: the day's unidash_up_by_server samples, how
-- many said up, and how many times it fell (monthly.record_days). What lets
-- the report on the 1st cover the whole month gone, while Prometheus keeps
-- only 30 days. Per series, as the queries are, so a machine renamed during
-- the day is two rows that add. Kept 32 days: the longest month, and the day
-- the report is sent.
CREATE TABLE IF NOT EXISTS availability_daily (
    day         date NOT NULL,
    server_id   text NOT NULL,
    server_name text NOT NULL DEFAULT '',
    os          text NOT NULL DEFAULT '',
    samples     double precision NOT NULL,
    up          double precision NOT NULL,
    outages     double precision NOT NULL,
    PRIMARY KEY (day, server_id, server_name, os)
);
-- The days recorded, whether or not any machine had samples in them, so a
-- quiet day is not asked for again every hour.
CREATE TABLE IF NOT EXISTS availability_days (
    day         date PRIMARY KEY,
    recorded_at timestamptz NOT NULL DEFAULT now()
);
"""

#: What schema v10 added: the record of handled alerts (handled.py).
EVENT_TABLES = """
-- One row per acknowledgement, silence, and either taken back, kept 30 days
-- (handled.py). A plain server id, like every reference into the inventory:
-- the record outlives the server.
CREATE TABLE IF NOT EXISTS alert_events (
    id          bigserial PRIMARY KEY,
    at          timestamptz NOT NULL DEFAULT now(),
    kind        text NOT NULL CHECK (kind IN ('acknowledged', 'unacknowledged', 'silenced', 'unsilenced')),
    actor       text,
    alertname   text,
    server_id   text,
    fingerprint text,
    silence_id  text,
    note        text,
    ends_at     timestamptz,
    matchers    jsonb
);
CREATE INDEX IF NOT EXISTS alert_events_at_idx ON alert_events (at DESC);

-- The last event each account has been shown, for "while you were away".
-- Follows a renamed account and goes with a deleted one.
CREATE TABLE IF NOT EXISTS alert_events_seen (
    username text PRIMARY KEY REFERENCES users(username) ON DELETE CASCADE ON UPDATE CASCADE,
    last_id  bigint NOT NULL,
    at       timestamptz NOT NULL DEFAULT now()
);
"""

#: What schema v11 added: what network devices say about themselves - SNMP
#: traps and syslog - written by the events receiver (events_receiver.py)
#: and read by the device page's Events panel (device_events.py). SCHEMA
#: creates it on every start and MIGRATIONS repeats it for an upgrade.
DEVICE_EVENT_TABLES = """
-- One row per trap or syslog message from a device in the inventory. Only
-- from a device in the inventory: the receiver drops, and only counts, a
-- datagram from any other address, so nobody who can merely send UDP to the
-- host can write here. At most 30 days of it (the owner's rule for anything
-- that accumulates): the receiver and the API each delete older rows daily.
--
-- `at` is when the receiver got it, not the device's own clock, which is
-- wrong often enough to be useless for ordering. A plain server_id and no
-- foreign key, like every other table that names a server: the history
-- outlives the row. `kind` is what UniDash calls it - link_down, link_up,
-- cold_start, warm_start, auth_failure, trap, syslog, suppressed - and
-- `port` the interface a link event was about. `detail` holds the rest (the
-- trap OID and a bounded copy of its bindings, the syslog facility and
-- application); never the community, which is a password.
CREATE TABLE IF NOT EXISTS device_events (
    id        bigserial PRIMARY KEY,
    at        timestamptz NOT NULL DEFAULT now(),
    server_id text NOT NULL,
    source    text NOT NULL CHECK (source IN ('trap', 'syslog', 'receiver')),
    kind      text NOT NULL,
    severity  smallint CHECK (severity BETWEEN 0 AND 7),
    port      text,
    message   text NOT NULL,
    detail    jsonb
);
-- The panel's one question - this device, newest first - and the prune's.
CREATE INDEX IF NOT EXISTS device_events_server_at_idx ON device_events (server_id, at DESC);
CREATE INDEX IF NOT EXISTS device_events_at_idx ON device_events (at);
"""

#: What schema v20 added: what the host agent reports about who signs in to a
#: server and what they run (activity.py). SCHEMA creates it on every start and
#: MIGRATIONS repeats it for an upgrade.
ACTIVITY_TABLES = """
-- One row per sign-in, sign-out, failed sign-in, command or elevation the
-- agent read from the machine's own log. A plain server_id and no foreign
-- key, like device_events: the history outlives the row. At most 30 days:
-- older rows are written to gzip archives on the data volume and deleted
-- (activity.archive_once). `dedupe` is the agent's own key for the event,
-- unique per server, so a batch resent after a timeout is not stored twice.
CREATE TABLE IF NOT EXISTS activity_events (
    id          bigserial PRIMARY KEY,
    server_id   text NOT NULL,
    at          timestamptz NOT NULL,
    kind        text NOT NULL CHECK (kind IN ('login', 'logout', 'failed_login', 'command',
                    'elevation', 'session_disconnect', 'session_reconnect')),
    user_name   text,
    source      text,
    method      text,
    session     text,
    detail      text,
    dedupe      text,
    received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS activity_events_server_at_idx ON activity_events (server_id, at DESC);
CREATE INDEX IF NOT EXISTS activity_events_at_idx ON activity_events (at);
CREATE UNIQUE INDEX IF NOT EXISTS activity_events_dedupe_idx ON activity_events (server_id, dedupe);
-- v22: activity.summary's "who is signed in now" (DISTINCT ON session).
CREATE INDEX IF NOT EXISTS activity_events_sessions_idx ON activity_events (server_id, session, at DESC)
    WHERE kind IN ('login', 'logout') AND session IS NOT NULL;
"""

#: What schema v9 added: the four stores that were JSON documents. SCHEMA
#: creates them on every start and MIGRATIONS repeats them for an upgrade.
STORE_TABLES = """
-- The server inventory (store.py). One row per machine or device. `doc` is
-- the whole row as the API models it (models.Server) - addresses, the
-- per-address seen-times, databases, threshold overrides and the rest, which
-- change shape more often than a table should. The columns beside it are
-- copies of the fields worth asking about in SQL, written with every change.
-- A plain id and no foreign key from the other tables that name a server
-- (maintenance windows, acknowledgements): a server's history outlives it.
CREATE TABLE IF NOT EXISTS servers (
    id         text PRIMARY KEY,
    name       text NOT NULL,
    os         text NOT NULL,
    state      text NOT NULL,
    domain_id  text,
    doc        jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Each machine's agent key (agentkeys.py): which generation of the derived
-- key it holds, and the hash of the key once the agent has sent it back.
-- Never the key itself, which is derived and never stored.
CREATE TABLE IF NOT EXISTS agent_keys (
    server_id  text PRIMARY KEY,
    generation integer NOT NULL DEFAULT 0,
    bound_hash text
);

-- One-time enrolment codes (enrolment.py): the hash of each, never the code.
-- They live an hour, and are dropped a week after they expire. The backup
-- dumps this table's shape but not its rows (deploy/backup.py): a restored
-- code must not let a machine in.
CREATE TABLE IF NOT EXISTS enrolment_codes (
    id         text PRIMARY KEY,
    hash       text NOT NULL,
    note       text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    used_at    timestamptz,
    used_by    text,
    revoked_at timestamptz
);

-- Small pieces of state the API keeps for itself between restarts: the
-- weekly digest's last slot (digest.py). Not settings - nobody sets these.
CREATE TABLE IF NOT EXISTS app_state (
    key        text PRIMARY KEY,
    value      jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
"""

#: The tables schema v7 added, in one place: SCHEMA creates them on every
#: start, and MIGRATIONS repeats them for an upgrade from v6 (see there).
INCIDENT_TABLES = """
-- Who has said "I have this" about a firing alert (acks.py). Keyed on
-- Alertmanager's fingerprint, which is one alert's identity for as long as it
-- fires; a second acknowledgement of the same alert replaces the first. The
-- rows are short-lived by design: a timer drops each one once its alert is no
-- longer firing, so the next occurrence starts unacknowledged.
CREATE TABLE IF NOT EXISTS alert_acks (
    fingerprint text PRIMARY KEY,
    alertname   text NOT NULL,
    server_id   text,
    actor       text,
    note        text,
    at          timestamptz NOT NULL DEFAULT now()
);

-- Planned work (maintenance.py): a window during which a server, or every
-- server in a domain, is silenced in Alertmanager. A plain id and no foreign
-- key for the server, like every other reference into the JSON inventory; a
-- window for a server that has gone simply silences nothing. `ends_at` is the
-- end of a one-off window and the end of the series for a weekly one (NULL:
-- no end); a weekly window's occurrences are weekday + local_time in
-- `timezone`, each duration_minutes long. `silence_id` is the Alertmanager
-- silence backing it right now, which the reconciler keeps true.
CREATE TABLE IF NOT EXISTS maintenance_windows (
    id               text PRIMARY KEY,
    server_id        text,
    domain_id        text,
    starts_at        timestamptz NOT NULL,
    ends_at          timestamptz,
    recurrence       text NOT NULL DEFAULT 'none' CHECK (recurrence IN ('none', 'weekly')),
    weekday          smallint CHECK (weekday BETWEEN 0 AND 6),
    local_time       text,
    duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
    timezone         text NOT NULL DEFAULT 'UTC',
    reason           text NOT NULL,
    created_by       text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    silence_id       text,
    CHECK ((server_id IS NULL) <> (domain_id IS NULL))
);
"""

SCHEMA = """
CREATE TABLE IF NOT EXISTS schema_version (
    version     integer PRIMARY KEY,
    applied_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS domains (
    id          text PRIMARY KEY,
    name        text NOT NULL UNIQUE,
    description text,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
    username      text PRIMARY KEY,
    password_hash text NOT NULL,
    role          text NOT NULL CHECK (role IN ('admin', 'side_admin', 'domain_admin', 'viewer')),
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    -- Nullable with no default, and that is the point: NULL means the password
    -- has never been changed since the account was made, which is a state the
    -- Users screen has to tell apart from "changed, a while ago". `updated_at`
    -- cannot stand in - it moves on a role change, a grant and a rename.
    password_changed_at timestamptz,
    -- Every server - every domain, present and future, and the machines not
    -- filed in one - as a fact about the account rather than as a list of
    -- the domains that existed when it was made. A list would silently stop
    -- being "every" the day a new domain was added; a flag cannot. Named for
    -- the grant it replaces (a list of domains); the dashboard says "every
    -- server". Only meaningful for a viewer or a domain moderator - an admin's
    -- scope is unlimited by role - and always false for one.
    all_domains   boolean NOT NULL DEFAULT false,
    -- Carried inside every session token and bumped to end them all: by a
    -- sign-out, and by a role change. The cookie is signed rather than
    -- stored, so without this there was nothing on the server a logout
    -- could change, and a copied cookie outlived the sign-out that was
    -- meant to end it.
    session_generation integer NOT NULL DEFAULT 0,
    -- Which half of the inventory the account belongs to (users.py): the
    -- servers, filed in domains, or the network devices, which are not. An
    -- admin is on both and keeps 'servers' here, which means nothing for it.
    -- 'both' (v21) is a viewer of both sides: its domains on the servers
    -- side, and every network device.
    side          text NOT NULL DEFAULT 'servers' CHECK (side IN ('servers', 'network', 'both')),
    -- A domain moderator is a list of domains, and the network side has none
    -- (v12): its admin is a side_admin, shown as "Network admin".
    CONSTRAINT users_role_side_check CHECK (role <> 'domain_admin' OR side = 'servers'),
    CONSTRAINT users_both_side_check CHECK (side <> 'both' OR role = 'viewer')
);

-- The grant. A composite key rather than a surrogate one: a user either has a
-- domain or does not, and there is no second copy of the same grant.
-- ON DELETE CASCADE on both sides is the integrity the JSON pair could not
-- have: deleting a domain revokes it everywhere, in the same transaction.
CREATE TABLE IF NOT EXISTS user_domains (
    username  text NOT NULL REFERENCES users(username)
                  ON DELETE CASCADE ON UPDATE CASCADE,
    domain_id text NOT NULL REFERENCES domains(id)    ON DELETE CASCADE,
    PRIMARY KEY (username, domain_id)
);

CREATE TABLE IF NOT EXISTS settings (
    key        text PRIMARY KEY,
    value      jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Append-only. Nothing in the API updates or deletes a row here.
CREATE TABLE IF NOT EXISTS audit_log (
    id      bigserial PRIMARY KEY,
    at      timestamptz NOT NULL DEFAULT now(),
    actor   text,
    action  text NOT NULL,
    subject text,
    detail  jsonb
);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at DESC);
""" + INCIDENT_TABLES + STORE_TABLES + EVENT_TABLES + DEVICE_EVENT_TABLES + DAILY_TABLES + OPS_TABLES + CLIQ_TABLES + ACTIVITY_TABLES


#: What schema v12 changed: the side admin, "Server admin" or "Network admin"
#: (users.py). The last block of MIGRATIONS, kept as its own constant so a
#: test can run it alone against a database that holds the old shape.
SIDE_ADMINS = """
-- v12: the side admin. (v11 is another change's.) The role CHECK gains the
-- fourth role, by name, so a second run replaces it rather than stacking a
-- copy.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
    CHECK (role IN ('admin', 'side_admin', 'domain_admin', 'viewer'));
-- The network side's admin used to be stored as a domain moderator with side
-- 'network', shown as "Network admin" and holding no domain. That account IS
-- the network side's admin, so it becomes one - the same devices to change,
-- and now the network viewers to manage, which is what the owner asked the
-- Network admin to do. Its sessions end, as every change of role's do
-- (UserStore.upsert): an open tab was drawn for the old role. A second run
-- finds no such row and changes nothing.
UPDATE users
   SET role = 'side_admin', session_generation = session_generation + 1, updated_at = now()
 WHERE role = 'domain_admin' AND side = 'network';
-- And from here on the database refuses the combination.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_side_check;
ALTER TABLE users ADD CONSTRAINT users_role_side_check
    CHECK (role <> 'domain_admin' OR side = 'servers');
"""

#: Applied after SCHEMA when schema_version is behind SCHEMA_VERSION. Each
#: statement must still be safe to run against a database that has already
#: had it - `IF EXISTS`, `IF NOT EXISTS`, or a drop-and-recreate - because a
#: database restored from an old backup, or one a failed start left half
#: done, gets them again. They used to run on every start so their effect
#: could always be seen; that now comes from test_db.MigrationTests, which
#: builds an old-shaped schema and checks the upgrade, and the gate stops
#: every restart from taking table locks to re-add constraints.
#:
#: v2: the role CHECK was written when there were two roles. A third one
#: (domain_admin) fails it, and the failure surfaces as a 500 from the user
#: routes rather than as anything that names the constraint, so this widens it
#: on installs that already exist. It names the fourth (v12's side_admin) as
#: well: the whole block runs again on a database a failed start left half
#: done, and re-adding the three-role CHECK over a table that already holds a
#: side admin would fail the start, so this statement never narrows it back.
MIGRATIONS = """
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
    CHECK (role IN ('admin', 'side_admin', 'domain_admin', 'viewer'));

-- v3: a username can be changed now, and `username` is this table's primary
-- key, so the grant rows have to follow it. Without ON UPDATE CASCADE the
-- rename is simply refused by the foreign key - which is the good failure;
-- the bad one would have been a schema that let the row move and left the
-- grants pointing at a user that no longer exists.
ALTER TABLE user_domains DROP CONSTRAINT IF EXISTS user_domains_username_fkey;
ALTER TABLE user_domains ADD CONSTRAINT user_domains_username_fkey
    FOREIGN KEY (username) REFERENCES users(username)
    ON DELETE CASCADE ON UPDATE CASCADE;

-- v4: when the password was last changed, for the change-password screen.
-- Deliberately left NULL on every existing row rather than backfilled from
-- updated_at: nobody knows when those passwords were set, and a made-up date
-- is worse than no date. They read as "never changed" until they are.
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at timestamptz;

-- v5: a grant of every domain, present and future. See the column comment in
-- SCHEMA. Existing rows get false, which is what they meant: an account made
-- before this existed holds exactly the domains in user_domains.
ALTER TABLE users ADD COLUMN IF NOT EXISTS all_domains boolean NOT NULL DEFAULT false;

-- v6: the session generation. Existing rows get 0, and a token minted before
-- this column existed is fingerprinted exactly as a generation-0 token is
-- (auth._password_epoch), so the upgrade itself signs nobody out.
ALTER TABLE users ADD COLUMN IF NOT EXISTS session_generation integer NOT NULL DEFAULT 0;

-- v7: alert_acks and maintenance_windows (INCIDENT_TABLES). Both are whole
-- new tables, which SCHEMA creates with IF NOT EXISTS on every start, so there
-- is nothing to alter on an existing install. Repeated here so an upgrade from
-- v6 does not depend on SCHEMA having run first.
""" + INCIDENT_TABLES + """
-- v8: the account's side. Every existing row gets 'servers', which is what it
-- was: before this there were no network accounts, and a servers account is
-- exactly the account every row already described. The CHECK is added by name
-- so a second run replaces it rather than stacking a copy. It names v21's
-- 'both' already, so a rerun over a table holding one never narrows it back.
ALTER TABLE users ADD COLUMN IF NOT EXISTS side text NOT NULL DEFAULT 'servers';
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_side_check;
ALTER TABLE users ADD CONSTRAINT users_side_check CHECK (side IN ('servers', 'network', 'both'));

-- v9: the inventory, agent keys, enrolment codes and app state
-- (STORE_TABLES). New tables only; each store imports its old JSON file
-- into its empty table on the first start after this.
""" + STORE_TABLES + """
-- v10: the record of handled alerts (EVENT_TABLES). New tables only.
""" + EVENT_TABLES + """
-- v11: device_events (DEVICE_EVENT_TABLES), the network devices' traps and
-- syslog. A new table and its indexes only, all IF NOT EXISTS; nothing that
-- exists changes.
""" + DEVICE_EVENT_TABLES + SIDE_ADMINS + """
-- v13: availability_daily and availability_days (DAILY_TABLES). New tables only.
""" + DAILY_TABLES + """
-- v14: ops_requests (OPS_TABLES), the admin panel's requests of the scheduler.
-- v16: its one-open-request index, which is in OPS_TABLES too (see there).
""" + OPS_TABLES + """
-- v15: the control service's kinds of request (restart, prune_images,
-- prune_build_cache). Replaced by name, so a second run leaves one CHECK.
ALTER TABLE ops_requests DROP CONSTRAINT IF EXISTS ops_requests_kind_check;
ALTER TABLE ops_requests ADD CONSTRAINT ops_requests_kind_check CHECK (kind IN (
    'backup', 'delete_backup', 'delete_failed', 'restart', 'prune_images', 'prune_build_cache'));
-- v17: cliq_channels (CLIQ_TABLES), the admin panel's Cliq channels. A new
-- table only.
""" + CLIQ_TABLES + """
-- v18: a target's kind (channel or bot) and which one is the default
-- (CLIQ_V18). Existing rows are channels, and none is the default, which is
-- what they were: every report went to all of them.
""" + CLIQ_V18 + """
-- v19: which notifications each target receives (CLIQ_V19). NULL, so every
-- existing target keeps receiving everything.
""" + CLIQ_V19 + """
-- v20: activity_events (ACTIVITY_TABLES), what the host agent reports about
-- sign-ins and commands. A new table only.
""" + ACTIVITY_TABLES + """
-- v21: a viewer of both sides (side 'both'). The side CHECK was widened in
-- v8's statement above; this adds that only a viewer may hold it.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_both_side_check;
ALTER TABLE users ADD CONSTRAINT users_both_side_check CHECK (side <> 'both' OR role = 'viewer');

-- v22: the open-sessions index, in ACTIVITY_TABLES (above, with v20).
"""


def _first_line(err: BaseException) -> str:
    """An error as one line for the operator: its first line, or its repr."""
    return str(err).strip().splitlines()[0] if str(err) else repr(err)


def _url_from_credentials() -> Optional[str]:
    """Read DATABASE_URL out of the file UNIDASH_DB_CREDENTIALS names, if any.

    There is no default path: a fixed fallback location once meant, on a
    developer's machine, quietly using the production database.
    """
    if CREDENTIALS_FILE is None:
        return None
    try:
        for line in CREDENTIALS_FILE.read_text(encoding="ascii").splitlines():
            key, _, value = line.partition("=")
            if key.strip() == "DATABASE_URL" and value.strip():
                return value.strip()
    except OSError:
        return None
    return None


def database_url() -> Optional[str]:
    """The connection string, or None if this install has no database."""
    return env_str("UNIDASH_DATABASE_URL", "") or _url_from_credentials()


class Database:
    """One connection, reconnected on failure, serialised by a lock.

    Not a pool: the API is a single worker answering a handful of requests a
    second, and a pool would add a dependency and a failure mode to solve a
    problem this deployment does not have. The lock is what makes one
    connection safe across FastAPI's threadpool.
    """

    def __init__(self, url: Optional[str]):
        self.url = url
        self._lock = threading.RLock()
        self._conn = None
        #: Whether ensure_schema() has succeeded in this process. A database
        #: that was down when the API started never had its schema checked,
        #: and the first reconnection does it (see connection()).
        self._schema_done = False
        self._in_schema = False
        #: Monotonic time before which we do not try to connect again.
        self._down_until = 0.0
        #: Set when a connection attempt fails, so the stores can report
        #: "degraded" rather than each discovering it separately.
        self.last_error: Optional[str] = None
        #: Whether this process has ever held a connection, and whether an
        #: attempt has failed since the last one that worked. Together they
        #: say whether a new connection is a RECONNECTION - see connection().
        self._ever_connected = False
        self._missed = False
        #: A reconnection happened and the mirror restores have not been run
        #: against it yet. See run_pending_restores().
        self.restore_pending = False
        self._restore_hooks: list[Callable[[], Any]] = []
        self._restoring = threading.Lock()

    # -- connection ----------------------------------------------------------

    @property
    def configured(self) -> bool:
        return bool(self.url)

    def connect_params(self) -> dict[str, str]:
        """The connection parameters: the URL's, plus the timeouts above.

        Merged into what the URL says rather than passed as keyword arguments,
        which libpq lets override the URL wholesale: a URL that already sets
        keepalives, or carries `options=-c search_path=...`, keeps its own
        values, and the timeouts are appended to its options rather than
        replacing them. A URL that sets statement_timeout or lock_timeout
        itself is taken to mean it.
        """
        from psycopg.conninfo import conninfo_to_dict

        params = {k: str(v) for k, v in conninfo_to_dict(self.url or "").items()}
        params.setdefault("connect_timeout", str(max(1, int(CONNECT_TIMEOUT))))
        for key, value in KEEPALIVES.items():
            params.setdefault(key, value)
        options = params.get("options", "")
        extra = []
        if "statement_timeout" not in options:
            extra.append(f"-c statement_timeout={STATEMENT_TIMEOUT_MS}")
        if "lock_timeout" not in options:
            extra.append(f"-c lock_timeout={LOCK_TIMEOUT_MS}")
        if extra:
            params["options"] = " ".join([options, *extra]).strip()
        return params

    def _connect(self):
        import psycopg  # imported lazily so the API still boots without it
        from psycopg.conninfo import make_conninfo

        return psycopg.connect(make_conninfo("", **self.connect_params()), autocommit=True)

    def connection(self):
        """A live connection, reconnecting if the last one died.

        Fails instantly while the circuit is open, so a database that is down
        costs one timeout every RETRY_AFTER seconds rather than one per call.
        """
        import psycopg

        if self._conn is None and time.monotonic() < self._down_until:
            raise psycopg.OperationalError(self.last_error or "database unreachable")

        if self._conn is not None:
            try:
                if self._conn.closed:
                    self._conn = None
                else:
                    return self._conn
            except Exception:
                self._conn = None
        try:
            self._conn = self._connect()
            self.last_error = None
            # A reconnection: a connection this process held has gone, or an
            # attempt failed since the last one that worked. Either way the
            # cluster on the other end may not be the one we last spoke to -
            # a container recreated over an empty volume answers on the same
            # address - so its schema is checked again (cheap: IF NOT EXISTS
            # and one version read), and the mirror restores are queued.
            reconnected = self._ever_connected or self._missed
            self._ever_connected = True
            self._missed = False
            if (not self._schema_done or reconnected) and not self._in_schema:
                # Postgres was down when this process started, so the schema
                # and its migrations never ran - or this is a cluster that
                # may never have had them. Run them now.
                self.ensure_schema()
            if reconnected:
                self.restore_pending = True
        except Exception as err:
            self._conn = None
            self._missed = True
            self.last_error = _first_line(err)
            self._down_until = time.monotonic() + RETRY_AFTER
            raise psycopg.OperationalError(self.last_error) from err
        self._down_until = 0.0
        return self._conn

    @contextmanager
    def _cursor(self):
        """A cursor on the live connection, with the lock held throughout."""
        with self._lock, self.connection().cursor() as cur:
            yield cur

    # -- recovery ------------------------------------------------------------

    def add_restore_hook(self, hook: Callable[[], Any]) -> None:
        """Something to run after a reconnection - main.py's mirror restores."""
        self._restore_hooks.append(hook)

    def run_pending_restores(self) -> bool:
        """Run the restore hooks if a reconnection is waiting for them.

        Not run from connection() itself, deliberately. That is called with
        this object's lock held and, often, a store's lock as well; a restore
        takes the stores' locks in its own order, so running it there is two
        threads each holding the lock the other wants. Instead main.py calls
        it from two timers with no lock held: the recovery check, every few
        seconds (main.recover_once), so the restores follow a reconnection
        within seconds; and the domain sweep, before every pass - which is
        also what makes the order safe: an empty cluster is repopulated from
        the mirror BEFORE the sweep can read its empty domain table as "every
        domain deleted" and unassign the fleet.

        Every hook is guarded on an empty table, so on a cluster that came back
        with its data this does nothing. Returns True if the hooks ran.
        """
        if not self.restore_pending or not self._restoring.acquire(blocking=False):
            return False
        try:
            if not self.restore_pending or not self.available():
                return False
            self.restore_pending = False
            for hook in self._restore_hooks:
                try:
                    hook()
                except Exception:
                    log.exception("a mirror restore after reconnecting failed")
            return True
        finally:
            self._restoring.release()

    def available(self) -> bool:
        """True if a simple query works right now."""
        if not self.configured:
            return False
        try:
            with self._cursor() as cur:
                cur.execute("SELECT 1")
                cur.fetchone()
            return True
        except Exception:
            return False

    def ping(self) -> tuple[bool, float]:
        """`available()`, and how long it took in milliseconds.

        "Is the database up" and "is it answering in single-digit
        milliseconds" are different questions, and only the second catches a
        database that is technically alive and unusable.
        """
        started = time.perf_counter()
        ok = self.available()
        return ok, round((time.perf_counter() - started) * 1000, 1)

    # -- queries -------------------------------------------------------------

    def query(self, sql: str | Composable, params: tuple = ()) -> list[tuple]:
        with self._cursor() as cur:
            cur.execute(sql, params)
            return cur.fetchall() if cur.description else []

    def stats(self) -> dict:
        """What the database is doing, for the monitoring stack.

        One round trip. Every figure comes from a catalogue view Postgres
        keeps in memory - pg_stat_database is counters the backend already
        maintains, and pg_database_size reads the directory size - so this is
        cheap enough to sit behind a panel that refreshes every few seconds.

        Cache hit ratio is the one worth watching: it is the share of block
        reads answered from shared_buffers rather than the disk, and on a
        database this size anything below ~0.99 means it is not resident and
        every query is paying for it.

        Returns {} rather than raising when the database is down. The caller
        already reports reachability separately, and a panel that shows
        "unreachable" plus a stack trace says the same thing twice.
        """
        if not self.configured:
            return {}
        try:
            rows = self.query(
                """
                SELECT current_setting('server_version'),
                       pg_database_size(current_database()),
                       extract(epoch FROM now() - pg_postmaster_start_time()),
                       d.numbackends, d.xact_commit, d.xact_rollback,
                       d.blks_read, d.blks_hit, d.deadlocks,
                       (SELECT setting::int FROM pg_settings WHERE name = 'max_connections')
                  FROM pg_stat_database d
                 WHERE d.datname = current_database()
                """
            )
            if not rows:
                return {}
            (version, size, uptime, backends, commits, rollbacks,
             blks_read, blks_hit, deadlocks, max_conn) = rows[0]
            reads = (blks_read or 0) + (blks_hit or 0)
            from psycopg import sql as pgsql  # lazily, as everywhere here

            counts = {}
            # Literal names, never interpolated from anything a caller sends.
            for table in ("users", "domains", "user_domains", "settings", "audit_log",
                          "servers", "agent_keys", "enrolment_codes"):
                try:
                    # A placeholder cannot carry a table name, so it goes in as
                    # sql.Identifier: quoted as a name, whatever it holds.
                    counts[table] = self.query(pgsql.SQL("SELECT count(*) FROM {}").format(pgsql.Identifier(table)))[0][0]
                except Exception:  # noqa: S110 - see below
                    # A table this build does not have yet. The rest still
                    # answers, which is more useful than nothing.
                    pass
            return {
                "version": str(version).split(" ", 1)[0],
                "size_bytes": int(size or 0),
                "uptime_seconds": float(uptime or 0),
                "connections": int(backends or 0),
                "max_connections": int(max_conn or 0),
                "commits": int(commits or 0),
                "rollbacks": int(rollbacks or 0),
                "deadlocks": int(deadlocks or 0),
                "cache_hit_ratio": round((blks_hit or 0) / reads, 4) if reads else None,
                "rows": counts,
            }
        except Exception:
            return {}

    def metrics(self) -> dict:
        """The figures Prometheus scrapes, per scrape: one short query.

        Not `stats()`: that also counts the rows of eight tables, the audit log
        among them, which a panel opened now and then can afford and a scrape
        every 30 seconds should not pay for. These come from views Postgres
        keeps in memory, plus the size of the database's directory.

        The oldest transaction is the one to watch. A transaction left open -
        a session "idle in transaction", a stuck job - holds back vacuum and
        can hold locks every write then waits on. Only sessions of this
        database, not this one's own query; and only the ones the app role
        may see the start of, which is its own sessions - the API's and the
        backup's pg_dump, everything that uses this database but the drill.

        {} when the database is down or unconfigured, like `stats()`.
        """
        if not self.configured:
            return {}
        try:
            rows = self.query(
                """
                SELECT pg_database_size(current_database()),
                       d.numbackends, d.deadlocks,
                       (SELECT setting::int FROM pg_settings WHERE name = 'max_connections'),
                       (SELECT coalesce(max(extract(epoch FROM now() - a.xact_start)), 0)
                          FROM pg_stat_activity a
                         WHERE a.datname = current_database() AND a.xact_start IS NOT NULL
                           AND a.pid <> pg_backend_pid())
                  FROM pg_stat_database d
                 WHERE d.datname = current_database()
                """
            )
            if not rows:
                return {}
            size, backends, deadlocks, max_conn, oldest = rows[0]
            return {
                "size_bytes": int(size or 0),
                "connections": int(backends or 0),
                "max_connections": int(max_conn or 0),
                "deadlocks": int(deadlocks or 0),
                "oldest_transaction_seconds": float(oldest or 0),
            }
        except Exception:
            return {}

    def execute(self, sql: str | Composable, params: tuple = ()) -> None:
        with self._cursor() as cur:
            cur.execute(sql, params)

    def transaction(self):
        """`with db.transaction() as cur:` - several statements, all or none."""
        return _Transaction(self)

    # -- schema --------------------------------------------------------------

    def ensure_schema(self) -> bool:
        """Create the tables if they are not there. True if the database is usable."""
        if not self.configured:
            log.info("no database configured; accounts and domains stay on JSON")
            return False
        self._in_schema = True
        try:
            with self._lock:
                conn = self.connection()
                with conn.cursor() as cur:
                    cur.execute(SCHEMA)
                    # Migrations only when the stored version is behind. They
                    # are idempotent, but they drop and re-add constraints,
                    # which takes table locks on every start for nothing.
                    cur.execute("SELECT COALESCE(max(version), 0) FROM schema_version")
                    current = cur.fetchone()[0]
                    if current < SCHEMA_VERSION:
                        cur.execute(MIGRATIONS)
                        cur.execute(
                            "INSERT INTO schema_version (version) VALUES (%s) "
                            "ON CONFLICT (version) DO NOTHING",
                            (SCHEMA_VERSION,),
                        )
                        log.info("database migrated from schema v%d to v%d", current, SCHEMA_VERSION)
            log.info("database ready (schema v%d)", SCHEMA_VERSION)
            self._schema_done = True
            return True
        except Exception as err:
            self.last_error = _first_line(err)
            log.error("database unreachable, running read-only from the mirror: %s", self.last_error)
            return False
        finally:
            self._in_schema = False

    # -- audit ---------------------------------------------------------------

    def prune_audit(self, days: int) -> int:
        """Delete audit rows older than `days`. Returns how many went.

        The one table that grew without bound. Nothing else here is unbounded
        - logs rotate, backups are pruned by count, the TSDB has its own
        retention - and "tiny today" is how every unbounded table starts. A
        hard delete rather than an archive, by decision: the rows past the
        window are not wanted, and a second copy nobody reads is a second
        thing to secure.

        `days <= 0` is "keep everything" and deletes nothing, so an operator
        can switch retention off without unsetting anything.
        """
        if days <= 0:
            return 0
        with self._cursor() as cur:
            cur.execute(
                "DELETE FROM audit_log WHERE at < now() - make_interval(days => %s)",
                (int(days),),
            )
            return cur.rowcount or 0

    def audit(self, action: str, *, actor: Optional[str], subject: Optional[str] = None, **detail):
        """Record a change. Never raises: an audit failure must not fail the change.

        It is logged loudly instead, because a silently missing audit row is
        worse than a noisy one.
        """
        try:
            self.execute(
                "INSERT INTO audit_log (actor, action, subject, detail) VALUES (%s, %s, %s, %s)",
                (actor, action, subject, json.dumps(detail or {})),
            )
        except Exception as err:
            log.error("audit row not written for %s/%s: %s", action, subject, err)


class _Transaction:
    def __init__(self, db: Database):
        self.db = db
        self._cur = None

    # The lock is released on EVERY path out, including the ones where the
    # connection itself fails. It used to be taken here and released only in
    # __exit__ - which never runs when __enter__ raises - so a transaction
    # started while Postgres was down (the circuit breaker makes connection()
    # raise at once) kept the lock for good, and every later database call on
    # every thread waited on it. The whole API hung until a restart, even after
    # Postgres came back.

    def __enter__(self):
        self.db._lock.acquire()
        try:
            conn = self.db.connection()
            conn.autocommit = False
            self._conn = conn
            self._cur = conn.cursor()
        except BaseException:
            self.db._lock.release()
            raise
        return self._cur

    def __exit__(self, exc_type, exc, _tb):
        try:
            try:
                if exc_type is None:
                    self._conn.commit()
                else:
                    self._conn.rollback()
            finally:
                try:
                    self._cur.close()
                    self._conn.autocommit = True
                except Exception:
                    self._drop()
        except BaseException:
            # A commit or rollback that failed means the connection is not
            # trustworthy any more; the next call reconnects instead of reusing it.
            self._drop()
            raise
        finally:
            self.db._lock.release()
        return False

    def _drop(self):
        try:
            self._conn.close()
        except Exception as err:
            log.debug("closing a failed connection: %s", err)
        if self.db._conn is self._conn:
            self.db._conn = None


# ---------------------------------------------------------------------------
# When the database is not there
# ---------------------------------------------------------------------------


class Unavailable(RuntimeError):
    """Something needs PostgreSQL and it cannot be reached.

    A change to the inventory, an agent's key being checked or bound, an
    enrolment code being made or spent. The API answers it as a 503 that
    says so (main.py); reads that have a mirror never raise it.
    """


def unavailable(err: BaseException, what: str) -> BaseException:
    """`err` as Unavailable when the database is down, and as itself when not:
    a fault in a query on a healthy database is a bug, not an outage."""
    if isinstance(err, Unavailable) or db.available():
        return err
    return Unavailable(f"the database is unreachable, so {what}: {_first_line(err)}")


class TableDocument:
    """A small dict kept as one table: what the agent keys and the enrolment
    codes were as JSON files, read and written whole.

    Subclasses say how the dict maps to rows (`_read`, `_write`). The first
    use that finds the table empty and the old file present imports the file
    and deletes it - once, and only into an EMPTY table: a file beside a
    table with rows is logged and left alone.
    """

    #: The audit action recorded when the old file is imported.
    IMPORTED = "document.imported"

    def __init__(self, legacy_path: Optional[Path]) -> None:
        self.path = legacy_path
        self._lock = threading.Lock()
        self._imported = legacy_path is None

    def _read(self) -> dict:
        raise NotImplementedError

    def _write(self, cur, data: dict) -> None:
        raise NotImplementedError

    def _load(self) -> dict:
        try:
            self._import_legacy()
            return self._read()
        except Exception as err:
            raise unavailable(err, f"{type(self).__name__} cannot be read") from err

    def _save(self, data: dict) -> None:
        try:
            with db.transaction() as cur:
                self._write(cur, data)
        except Exception as err:
            raise unavailable(err, f"{type(self).__name__} cannot be written") from err

    def _import_legacy(self) -> None:
        if self._imported:
            return
        from .store_docs import read_json

        if not self.path.exists():
            self._imported = True
            return
        if self._read():
            log.warning("%s is ignored: its table already has rows", self.path)
            self._imported = True
            return
        data = read_json(self.path, {})
        if isinstance(data, dict) and data:
            with db.transaction() as cur:
                self._write(cur, data)
            db.audit(self.IMPORTED, actor="restore", subject=None, file=self.path.name, count=len(data))
        self.path.unlink(missing_ok=True)
        log.warning("%s imported into the database (%d entries) and deleted", self.path,
                    len(data) if isinstance(data, dict) else 0)
        self._imported = True


# ---------------------------------------------------------------------------
# The JSON mirror
# ---------------------------------------------------------------------------


class Mirror:
    """A read-only copy of one table, kept beside the old JSON files.

    Written after every successful commit; read only when Postgres cannot be
    reached. Never read back INTO Postgres - a mirror that could become the
    source of truth is just a second database with no locking.
    """

    def __init__(self, path: Path):
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)

    def write(self, payload: Any) -> None:
        """Replace the mirror, keeping the previous generation beside it.

        The `.bak` is not belt-and-braces; it is the lesson from an actual
        loss. A startup import ran against an empty table, wrote one domain
        into it, and the mirror was rewritten from that table - overwriting
        the copy that held four. The table was empty because the cluster
        underneath had been replaced, so at that moment the mirror was the
        ONLY record of three of them.

        One generation, not a history: this is a safety net for the write that
        just happened, not an archive.
        """
        # Looked up on the module at call time, so a patch on
        # app.store.atomic_write (a full disk, in the tests) reaches here too.
        from . import store

        try:
            previous = self.path.read_bytes() if self.path.exists() else b""
        except OSError:
            previous = b""
        try:
            body = json.dumps(payload, indent=2, default=str)
            was = previous.decode("utf-8", "replace")
            # Compared with the line endings normalised, because atomic_write
            # opens the file in text mode and Windows turns every \n in the
            # JSON into \r\n on the way out. Read back, that never equals what
            # was written, so this guard did not fire at all on the platform
            # the install runs on: every rewrite burned the spare generation,
            # including the one a restart does from an unchanged table - which
            # is precisely the copy the .bak exists to protect.
            if previous and was.replace("\r\n", "\n") != body:
                store.atomic_write(self.path.with_suffix(self.path.suffix + ".bak"), was)
            store.atomic_write(self.path, body)
        except Exception as err:
            log.error("could not write mirror %s: %s", self.path.name, err)

    def read(self, fallback: Any) -> Any:
        from .store import read_json

        try:
            return read_json(self.path, fallback)
        except Exception:
            return fallback


#: The process-wide database. `ensure_schema()` is called once at startup by
#: main.py, which is also what decides whether the API runs in degraded mode.
db = Database(database_url())

USERS_MIRROR = Mirror(DATA_DIR / "users.mirror.json")
DOMAINS_MIRROR = Mirror(DATA_DIR / "domains.mirror.json")


class Cached:
    """A tiny read-through cache with a TTL, invalidated by our own writes."""

    def __init__(self, ttl: float = CACHE_TTL):
        self.ttl = ttl
        self._value = None
        self._at = 0.0
        self._lock = threading.Lock()
        #: Bumped by clear(). A load that started before a write finishes
        #: after it with the old rows; without this it put them back in the
        #: cache for a whole TTL - a demoted account kept its old role, a
        #: revoked grant kept working, for up to two seconds.
        self._generation = 0

    def get(self, load):
        with self._lock:
            now = time.monotonic()
            if self._value is not None and now - self._at < self.ttl:
                return self._value
            generation = self._generation
        value = load()
        with self._lock:
            if generation == self._generation:
                self._value = value
                self._at = time.monotonic()
        return value

    def clear(self):
        with self._lock:
            self._value = None
            self._at = 0.0
            self._generation += 1
