"""Every setting this service reads, in one place, with its own validation.

Configuration was fifty-odd `env_str(...)` calls scattered across nine modules.
Each one was individually careful — typed, strict, fail-fast on a bad value —
and collectively they could not answer three questions an operator actually
asks:

* **What is this deployment actually running with?** There was no way to see
  the effective configuration short of reading the source and the env file
  side by side.
* **Did my change take?** A variable set in the wrong file, or in the wrong
  case, looked exactly like one that was never set.
* **Did I typo it?** `UNIDASH_SECRET_KY` did nothing, silently, forever. This
  is the failure that motivated the module: a misspelled setting is not a
  setting with its default, it is a setting the operator believes is on.

So: one registry of what exists, one validation pass over it at startup, and
one redacted view of the result at `/api/config`.

This module deliberately does NOT own the values. Each module still reads its
own settings, at import, in the way it always did — moving that would be a
rewrite of everything for no behavioural gain, and would trade nine honest
readers for one god object. What lives here is the *description* of each
setting, which is what validation and reporting need.

The cost of that choice is that the registry can drift from the code. So the
drift is a test: `test_settings.py` walks the source for `UNIDASH_*` and fails
if the registry and the code disagree in either direction.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from typing import Callable, Literal, Optional

Level = Literal["error", "warning", "info"]
Kind = Literal["str", "int", "float", "bool", "path", "url", "secret"]

#: Below this a shared secret is guessable inside a throttle window or two.
MIN_TOKEN_LENGTH = 16

_TRUE = {"1", "true", "yes", "on"}
_FALSE = {"0", "false", "no", "off"}


@dataclass(frozen=True)
class Setting:
    """One environment variable, described well enough to check and to show."""

    name: str
    kind: Kind
    default: str
    help: str
    #: Where it takes effect. Shown in the report so an operator setting a
    #: variable for the wrong process can see that it is for another one.
    owner: str = "api"
    #: Returns a problem with the value, or None. Only called when the value
    #: is set; a missing required setting is handled by `required`.
    check: Optional[Callable[[str], Optional[str]]] = None

    @property
    def secret(self) -> bool:
        return self.kind == "secret"


@dataclass
class Problem:
    level: Level
    name: str
    message: str

    def __str__(self) -> str:
        return f"{self.name}: {self.message}"


# ---------------------------------------------------------------------------
# Per-setting checks
# ---------------------------------------------------------------------------


def _positive(value: str) -> Optional[str]:
    try:
        return None if float(value) > 0 else "must be greater than zero"
    except ValueError:
        return "must be a number"


def _audit_days(value: str) -> Optional[str]:
    """The audit log holds at most 30 days (main.audit_retention_days)."""
    try:
        days = int(value)
    except ValueError:
        return "must be a whole number of days"
    if days <= 0 or days > 30:
        return "is held to 30: the audit log keeps at most 30 days"
    return None


def _event_days(value: str) -> Optional[str]:
    """Device events are kept at most 30 days (device_events.retention_days)."""
    try:
        days = int(value)
    except ValueError:
        return "must be a whole number of days"
    if days <= 0 or days > 30:
        return "is held to 30: device events are kept at most 30 days"
    return None


def _not_negative(value: str) -> Optional[str]:
    try:
        return None if int(value) >= 0 else "cannot be negative"
    except ValueError:
        return "must be a whole number"


def _one_of(*allowed: str) -> Callable[[str], Optional[str]]:
    def check(value: str) -> Optional[str]:
        if value.lower() in allowed:
            return None
        return f"must be one of {', '.join(allowed)}"

    return check


def _boolish(value: str) -> Optional[str]:
    if value.strip().lower() in _TRUE | _FALSE:
        return None
    return "must be 1/true/yes/on or 0/false/no/off"


def _long_enough(value: str) -> Optional[str]:
    if len(value) < MIN_TOKEN_LENGTH:
        return (
            f"is only {len(value)} characters; use at least {MIN_TOKEN_LENGTH} "
            '(python -c "import secrets; print(secrets.token_urlsafe(32))")'
        )
    return None


def _http_url(value: str) -> Optional[str]:
    if not re.match(r"^https?://", value):
        return "must start with http:// or https://"
    return None


def _writable_parent(value: str) -> Optional[str]:
    parent = os.path.dirname(os.path.abspath(value)) or "."
    if not os.path.isdir(parent):
        return f"the directory {parent} does not exist"
    if not os.access(parent, os.W_OK):
        return f"the directory {parent} is not writable"
    return None


def _existing_dir(value: str) -> Optional[str]:
    if not os.path.isdir(value):
        return "is not a directory that exists"
    if not os.access(value, os.W_OK):
        return "is not writable"
    return None


def _hhmm(value: str) -> Optional[str]:
    try:
        hour, minute = (int(part) for part in value.strip().split(":"))
    except ValueError:
        return "must be a time of day as HH:MM"
    return None if 0 <= hour < 24 and 0 <= minute < 60 else "must be a time of day as HH:MM"


def _day_of_month(value: str) -> Optional[str]:
    """1 to 28: a day every month has, so no month's report is skipped (monthly.py)."""
    try:
        day = int(value)
    except ValueError:
        return "must be a day of the month, 1 to 28"
    return None if 1 <= day <= 28 else "must be a day of the month, 1 to 28 (every month has those)"


def _readable_file(value: str) -> Optional[str]:
    if not os.path.isfile(value):
        return "is not a file that exists"
    return None


# ---------------------------------------------------------------------------
# The registry
# ---------------------------------------------------------------------------

REGISTRY: list[Setting] = [
    # -- storage -------------------------------------------------------------
    Setting("UNIDASH_DATA_DIR", "path", "<repo>/backend/data",
            "Where the mirrors (the database's copies for an outage) live.", check=_existing_dir),
    Setting("UNIDASH_DATA_FILE", "path", "<data dir>/servers.json",
            "The pre-database inventory, imported into the servers table once and deleted.",
            check=_writable_parent),
    Setting("UNIDASH_TARGETS_FILE", "path", "<repo>/prometheus/targets/servers.json",
            "The file_sd document Prometheus reads; databases.json, the database "
            "exporters' document, is written beside it.", check=_writable_parent),
    Setting("UNIDASH_USERS_FILE", "path", "<data dir>/users.json",
            "An old accounts file, imported into the database once if present.",
            check=_writable_parent),
    Setting("UNIDASH_DOMAINS_FILE", "path", "<data dir>/domains.json",
            "The read-only mirror of the domains table.", check=_writable_parent),
    Setting("UNIDASH_ENV_FILE", "path", "<repo>/.env.local",
            "An env file read before anything else.", check=_readable_file),

    # -- database ------------------------------------------------------------
    Setting("UNIDASH_DATABASE_URL", "secret", "",
            "PostgreSQL for accounts, domains, settings and the audit log."),
    Setting("UNIDASH_DB_CREDENTIALS", "path", "<api dir>/.postgres-credentials",
            "A file holding the database URL, so it is not in the environment.",
            check=_readable_file),
    Setting("UNIDASH_DB_CONNECT_TIMEOUT", "float", "3.0",
            "Seconds to wait for a connection before declaring it down.", check=_positive),
    Setting("UNIDASH_DB_RETRY_AFTER", "float", "5.0",
            "Circuit breaker: seconds before retrying a database that failed.",
            check=_positive),
    Setting("UNIDASH_DB_CACHE_TTL", "float", "2.0",
            "Seconds a read of accounts or domains is reused for."),
    Setting("UNIDASH_DB_STATEMENT_TIMEOUT_MS", "int", "5000",
            "The longest one statement may run, in milliseconds, before it is cancelled "
            "and the request falls back to degraded mode. A URL that sets "
            "statement_timeout itself wins.", check=_positive),
    Setting("UNIDASH_DB_LOCK_TIMEOUT_MS", "int", "2000",
            "The longest one statement may wait for a lock, in milliseconds. A URL that "
            "sets lock_timeout itself wins.", check=_positive),
    Setting("UNIDASH_RECOVERY_CHECK_SECONDS", "float", "5.0",
            "How often to look for a database reconnection whose mirror restores have "
            "not run, and for sign-outs held in memory while it was down.",
            check=_positive),

    # -- authentication ------------------------------------------------------
    Setting("UNIDASH_SECRET_KEY", "secret", "",
            "Signs session cookies. Unset means a new key each restart.",
            check=_long_enough),
    Setting("UNIDASH_USERS", "secret", "",
            "user:hash pairs, for a deployment without a database."),
    Setting("UNIDASH_ADMIN_USER", "str", "",
            "Bootstrap admin username, for a first run without a database."),
    Setting("UNIDASH_ADMIN_PASSWORD", "secret", "",
            "Bootstrap admin password. Prefer the first-run setup page."),
    Setting("UNIDASH_SESSION_TTL", "int", "600",
            "Idle timeout in seconds before a session must be renewed.", check=_positive),
    Setting("UNIDASH_SESSION_MAX_AGE", "int", "43200",
            "The longest a session lives, however busy, in seconds. Then sign in again.",
            check=_positive),
    Setting("UNIDASH_HELD_SIGNOUTS_FILE", "path", "",
            "Sign-outs made while the database was down, kept until it can record them. "
            "Unset: held_signouts.json in the data directory."),
    Setting("UNIDASH_COOKIE_SECURE", "bool", "auto",
            "Force the Secure flag on. Unset means set it when the request is HTTPS.",
            check=_boolish),
    Setting("UNIDASH_SETUP_ALLOW_REMOTE", "bool", "false",
            "Let the first-admin setup page be claimed from another machine. "
            "Off means this host only, which is what stops a stranger claiming "
            "a fresh install.", check=_boolish),
    Setting("UNIDASH_ALLOW_ANONYMOUS_WRITES", "bool", "false",
            "Let an unauthenticated caller change the inventory.", check=_boolish),
    Setting("UNIDASH_PROTECT_READS", "bool", "true",
            "Require a session to read anything, not only to write. 0 reopens the redacted anonymous view.",
            check=_boolish),
    Setting("UNIDASH_ARGON2_MEMORY_KIB", "int", "65536",
            "argon2id memory cost per password verification.", check=_positive),
    Setting("UNIDASH_ARGON2_TIME_COST", "int", "3",
            "argon2id passes over memory.", check=_positive),
    Setting("UNIDASH_ARGON2_PARALLELISM", "int", "4",
            "argon2id lanes.", check=_positive),
    Setting("UNIDASH_ARGON2_CONCURRENCY", "int", "4",
            "Password checks allowed at once; each holds the argon2id memory cost.",
            check=_positive),
    Setting("UNIDASH_THROTTLE_BASE_DELAY", "float", "2.0",
            "Seconds a client or account waits after reaching the failed-authentication "
            "limit, doubling with each further failure.", check=_positive),
    Setting("UNIDASH_THROTTLE_MAX_DELAY", "float", "60.0",
            "The longest that wait grows to, in seconds - so a real owner is never "
            "locked out for longer.", check=_positive),

    # -- tokens --------------------------------------------------------------
    Setting("UNIDASH_ENROLL_TOKEN", "secret", "",
            "Deprecated shared bearer token any agent may announce with. New machines "
            "enrol with one-time codes from the dashboard; unset this once every agent "
            "holds its own key.", check=_long_enough),
    Setting("UNIDASH_AGENT_KEYS_FILE", "path", "",
            "The pre-database agent key file, imported into agent_keys once and deleted. "
            "Unset: agent_keys.json in the data directory."),
    Setting("UNIDASH_ENROL_CODES_FILE", "path", "",
            "The pre-database enrolment codes file, imported into enrolment_codes once and "
            "deleted. Unset: enrolment_codes.json in the data directory."),
    Setting("UNIDASH_WEBHOOK_TOKEN", "secret", "",
            "Bearer token Alertmanager presents to the Cliq relay.", check=_long_enough),

    # -- upstreams -----------------------------------------------------------
    Setting("UNIDASH_PROM_URL", "url", "http://127.0.0.1:9090",
            "Prometheus, for queries and for readiness.", check=_http_url),
    Setting("UNIDASH_ALERTMANAGER_URL", "url", "http://127.0.0.1:9093",
            "Alertmanager, for the alerts the dashboard reads without a "
            "session. nginx will not proxy /alertmanager without a cookie, so "
            "this is how the readable half of the page still gets them.",
            check=_http_url),
    Setting("UNIDASH_PROM_READY_TTL", "float", "2.0",
            "Seconds a Prometheus readiness answer is reused, so a health "
            "probe cannot serialise the API while Prometheus is down."),
    Setting("UNIDASH_PROM_MAX_RANGE", "float", str(31 * 24 * 3600),
            "The longest span one range query may cover, in seconds. Generous "
            "enough for a month of history and short enough that no single "
            "request can ask Prometheus to walk a year."),
    Setting("UNIDASH_PROM_MAX_SERIES", "float", "5000",
            "How many series one answer may carry. A fleet-wide query over a "
            "per-CPU metric is thousands, and every one is walked twice here: "
            "once by the scope filter and once by the serialiser."),
    Setting("UNIDASH_PROM_BATCH_DEADLINE", "float", "10.0",
            "The longest one batched metrics request may take, start to finish, in "
            "seconds. A member still waiting when it runs out answers busy.",
            check=_positive),
    Setting("UNIDASH_CORS_ORIGINS", "str", "",
            "Comma-separated other origins allowed to call the API. Empty: the dashboard "
            "is served from the same origin, and the dev server proxies /api."),
    Setting("UNIDASH_CLIQ_WEBHOOK_URL", "secret", "",
            "Zoho Cliq incoming webhook. Anyone holding it can post as UniDash. Optional "
            "since the admin panel keeps channels of its own (Cliq channels tab); every "
            "message goes to this one and to each of those."),
    Setting("UNIDASH_CLIQ_BOT_IMAGE", "str", "",
            "The picture beside UniDash's Cliq messages. Empty: the bundled bolt mark, "
            "sent in the message. An https URL: that image instead. off: no picture."),
    Setting("UNIDASH_NOTIFY_DRY_RUN", "bool", "false",
            "Log the Cliq message instead of sending it.", check=_boolish),
    Setting("UNIDASH_DIGEST", "bool", "true",
            "The weekly Cliq digest: downtime, the noisiest alerts, disks filling and "
            "security updates over the last 7 days. 0 turns it off.", check=_boolish),
    Setting("UNIDASH_DIGEST_DAY", "str", "mon",
            "Day of the week (mon..sun) the digest is posted, in the zone TZ names.",
            check=_one_of("mon", "tue", "wed", "thu", "fri", "sat", "sun")),
    Setting("UNIDASH_DIGEST_TIME", "str", "09:00",
            "Local time of day (HH:MM) the digest is posted.", check=_hhmm),
    Setting("UNIDASH_MONTHLY_REPORT", "bool", "true",
            "The monthly availability report to Cliq: the previous calendar month's "
            "availability for the fleet, per domain and per kind of network device, the "
            "worst servers, downtime and outages. 0 turns it off.", check=_boolish),
    Setting("UNIDASH_MONTHLY_REPORT_DAY", "int", "1",
            "Day of the month (1..28) the monthly report is posted, in the zone TZ names.",
            check=_day_of_month),
    Setting("UNIDASH_MONTHLY_REPORT_TIME", "str", "09:00",
            "Local time of day (HH:MM) the monthly report is posted.", check=_hhmm),

    # -- behaviour -----------------------------------------------------------
    Setting("UNIDASH_AUTO_APPROVE", "bool", "false",
            "Approve an announcing agent without a human step.", check=_boolish),
    Setting("UNIDASH_DOMAIN_SWEEP_SECONDS", "float", "60.0",
            "How often to unassign servers whose domain was deleted underneath "
            "them, which is how the JSON inventory and PostgreSQL settle after "
            "a process dies mid-delete.", check=_positive),
    Setting("UNIDASH_MAINTENANCE_SECONDS", "float", "60.0",
            "How often every open maintenance window is checked for its Alertmanager "
            "silence (and every closed one for a silence to lift). A change made from "
            "the dashboard is applied at once regardless.", check=_positive),
    Setting("UNIDASH_ACK_SWEEP_SECONDS", "float", "300.0",
            "How often acknowledgements of alerts that have stopped firing are dropped, "
            "so the next occurrence starts unacknowledged.", check=_positive),
    Setting("UNIDASH_RECONCILE_SECONDS", "float", "20.0",
            "How often the inventory is reconciled with Prometheus.", check=_positive),
    Setting("UNIDASH_REACH_TIMEOUT", "float", "1.5",
            "Seconds to wait when testing whether an exporter answers.", check=_positive),
    Setting("UNIDASH_TRASH_DAYS", "float", "7.0",
            "Days a trashed server is kept before it can be purged.", check=_positive),
    Setting("UNIDASH_AUDIT_RETENTION_DAYS", "int", "30",
            "Audit rows older than this are deleted, daily. At most 30 days: a larger value, or 0, is held to 30.",
            check=_audit_days),
    Setting("UNIDASH_ADDRESS_TTL_DAYS", "float", "7.0",
            "Days an address nothing has scraped is kept on a server.", check=_positive),
    Setting("UNIDASH_AGENT_UPDATES_DIR", "path", "<repo>/agent-updates",
            "Where the agent's installers and their signed manifest are (agent/dist in the "
            "image, at /srv/agent-updates): what /api/agent/updates serves and what the "
            "announce reply offers.", check=_existing_dir),
    Setting("UNIDASH_OPEN_ENROLMENT", "bool", "true",
            "Whether a machine may announce itself with neither a key nor a code, from its own "
            "address on a network the API is on (agent.py, open_admission). Off: only a code or "
            "a key admits one.", check=_boolish),
    Setting("UNIDASH_SCAN_ALLOW_PUBLIC", "bool", "false",
            "Allow a network scan outside private address space.", check=_boolish),
    Setting("UNIDASH_SCAN_ANY_PORT", "bool", "false",
            "Allow a scan of ports other than the known exporter ones.", check=_boolish),

    # -- observability -------------------------------------------------------
    Setting("UNIDASH_LOG_LEVEL", "str", "INFO", "Root log level.",
            check=_one_of("critical", "error", "warning", "info", "debug")),
    Setting("UNIDASH_LOG_FORMAT", "str", "text",
            "text for a person, json for a log shipper.", check=_one_of("text", "json")),
    Setting("UNIDASH_ACCESS_LOG", "bool", "false",
            "Log a line per request. Off by default: the metrics cover it.",
            check=_boolish),
    Setting("UNIDASH_PERF_SAMPLES", "int", "500",
            "How many recent requests the performance ring holds.", check=_positive),

    # -- rate limiting -------------------------------------------------------
    Setting("UNIDASH_RATE_LIMIT", "bool", "true",
            "The per-client request ceiling. Off leaves only the auth throttle.",
            check=_boolish),
    Setting("UNIDASH_RATE_WINDOW", "int", "60",
            "Seconds the request counters cover.", check=_positive),
    Setting("UNIDASH_RATE_LIMIT_READS", "int", "3000",
            "GET and HEAD allowed per client per window. 0 disables the bucket."),
    Setting("UNIDASH_RATE_LIMIT_WRITES", "int", "60",
            "POST, PUT, PATCH and DELETE allowed per client per window."),
    Setting("UNIDASH_RATE_LIMIT_MAX_CLIENTS", "int", "10000",
            "Addresses tracked before new ones go unlimited, bounding memory.",
            check=_positive),


    # -- device events: SNMP traps and syslog from the network devices ---------
    # The API reads the first four, for the Events panel (device_events.py);
    # the rest are the receiver's (events_receiver.py, the `events` service),
    # which runs from the API's image and so is checked by the same registry.
    Setting("UNIDASH_EVENTS_RETENTION_DAYS", "int", "30",
            "Device events older than this are deleted, daily. At most 30 days: a larger value, "
            "or 0, is held to 30.", check=_event_days),
    Setting("UNIDASH_ACTIVITY_RETENTION_DAYS", "int", "30",
            "Server activity (sign-ins and commands the agent reports) older than this leaves the "
            "database, daily, into gzip archives under DATA_DIR/activity-archive that admins can "
            "download. At most 30 days: a larger value, or 0, is held to 30.", check=_event_days),
    Setting("UNIDASH_ACTIVITY_ARCHIVE_DIR", "path", "<data dir>/activity-archive",
            "Where the daily activity archives go: in the stack, /archive, the host's "
            "UNIDASH_ARCHIVE_HOST_DIR mounted in (OPERATIONS.md, \"Server activity\")."),
    Setting("UNIDASH_TRAP_PORT", "int", "162",
            "The host port traps are sent to - what compose publishes onto the receiver, and "
            "what the Events panel tells an operator to configure.", check=_positive),
    Setting("UNIDASH_SYSLOG_PORT", "int", "514",
            "The host port syslog is sent to (compose publishes it; the Events panel names it).",
            check=_positive),
    Setting("UNIDASH_EVENTS_ADDRESS", "str", "",
            "The address the Events panel tells a device to send to. Unset: the name the "
            "browser reached UniDash by, which is right unless UDP arrives somewhere else."),
    # S104 is safe to silence: this is the description of a default, not a
    # bind, and the receiver's container has only its own interfaces.
    Setting("UNIDASH_EVENTS_BIND", "str", "0.0.0.0",  # noqa: S104
            "The address the receiver listens on, inside its container.", owner="events"),
    Setting("UNIDASH_EVENTS_TRAP_PORT", "int", "1162",
            "The receiver's trap port inside its container (unprivileged; compose maps the "
            "host's UNIDASH_TRAP_PORT onto it).", owner="events", check=_positive),
    Setting("UNIDASH_EVENTS_SYSLOG_PORT", "int", "1514",
            "The receiver's syslog port inside its container.", owner="events", check=_positive),
    Setting("UNIDASH_EVENTS_METRICS_PORT", "int", "9465",
            "The receiver's /metrics and /healthz, on the stack's network only.", owner="events",
            check=_positive),
    Setting("UNIDASH_EVENTS_RATE_PER_MINUTE", "float", "60",
            "Events stored per device per minute; past it they are counted and not stored.",
            owner="events", check=_positive),
    Setting("UNIDASH_EVENTS_BURST", "int", "120",
            "How many events a device may send at once before the rate applies.",
            owner="events", check=_positive),
    Setting("UNIDASH_EVENTS_INVENTORY_SECONDS", "float", "60",
            "How often the receiver re-reads which addresses are network devices.",
            owner="events", check=_positive),
    Setting("UNIDASH_EVENTS_QUEUE", "int", "10000",
            "Events held for writing; beyond it they are dropped (reason queue_full).",
            owner="events", check=_positive),
    Setting("UNIDASH_EVENTS_TRAP_COMMUNITY", "secret", "",
            "Communities a trap must carry, comma-separated. Unset: any; the sender's address "
            "is the check.", owner="events"),
    Setting("UNIDASH_EVENTS_MATCH_REPORTED", "bool", "false",
            "Also match an unknown sender by the address or name its message claims. For "
            "Docker Desktop, where every datagram arrives from the gateway; weaker, see "
            "OPERATIONS.md.", owner="events", check=_boolish),

    # -- the backup, restore-drill and rehearsal scripts, which share the API's image
    # Registered so the API does not call them typos: the container image sets
    # them for deploy/backup.py and deploy/restore-drill.py, and every API
    # start warned about them until they were listed here. The API never
    # reads them.
    Setting("UNIDASH_BACKUP_DIR", "path", "/backups",
            "Where deploy/backup.py writes runs and the drill looks for them.",
            owner="ops"),
    Setting("UNIDASH_DB_SUPERUSER", "path", "",
            "File holding a superuser URL, for the restore drill's scratch database.",
            owner="ops"),
    Setting("UNIDASH_SUPERUSER_URL", "secret", "",
            "A superuser URL given directly, instead of the file above.", owner="ops"),
    Setting("UNIDASH_METRICS_TOKEN_FILE", "path", "",
            "File holding the bearer token Prometheus scrapes /api/metrics with. Unset: off."),
    Setting("UNIDASH_OPS_STATUS_FILE", "path", "",
            "The backup scheduler's status file, published as unidash_backup_* metrics."),
    Setting("UNIDASH_BACKUP_COPY_TO", "path", "",
            "Where each verified backup is also copied - a mounted network share.",
            owner="ops"),
    Setting("UNIDASH_BACKUP_KEEP", "int", "14",
            "Newest verified backups kept, locally and on the share.", owner="ops",
            check=_positive),
    Setting("UNIDASH_BACKUP_KEEP_WEEKLY", "int", "8",
            "Also keep the newest verified backup of this many recent ISO weeks; 0 keeps none.",
            owner="ops", check=_not_negative),
    Setting("UNIDASH_BACKUP_KEEP_MONTHLY", "int", "4",
            "Also keep the newest verified backup of this many recent months (this one included); 0 keeps none.",
            owner="ops", check=_not_negative),
    Setting("UNIDASH_BACKUP_MAX_AGE_DAYS", "int", "92",
            "No backup older than this is kept - three months - except the newest; 0 removes the limit.",
            owner="ops", check=_not_negative),
    Setting("UNIDASH_BACKUP_TIME", "str", "02:30",
            "Local time of day (HH:MM) the scheduler takes the daily backup.", owner="ops"),
    Setting("UNIDASH_DRILL_TIME", "str", "04:00",
            "Local time of day (HH:MM) of the weekly restore drill.", owner="ops"),
    Setting("UNIDASH_DRILL_DAY", "str", "sun",
            "Day of the week (mon..sun) of the restore drill.", owner="ops"),
    Setting("UNIDASH_REHEARSAL_TIME", "str", "05:00",
            "Local time of day (HH:MM) of the monthly whole-stack restore rehearsal.", owner="ops"),
    Setting("UNIDASH_REHEARSAL_DAY", "str", "sun",
            "The rehearsal runs on the first of this weekday (mon..sun) in each month.", owner="ops"),
    Setting("UNIDASH_CATCHUP_DELAY", "str", "600",
            "Seconds after the scheduler starts before an overdue backup, drill or "
            "rehearsal is caught up; `off` never catches up.", owner="ops"),
    Setting("UNIDASH_BACKUP_KEEP_TSDB", "int", "3",
            "Newest verified backups that keep their Prometheus TSDB archive (the bulk "
            "of a run); older runs keep everything else.", owner="ops", check=_positive),
    Setting("UNIDASH_PROM_DATA_DIR", "path", "",
            "Prometheus's data volume as the backup (read-only) and restore-history "
            "(writable) see it. Unset: no TSDB in the backups.", owner="ops"),
    Setting("UNIDASH_ALERTMANAGER_DATA_DIR", "path", "",
            "Alertmanager's data volume, likewise. Unset: no silences in the backups.",
            owner="ops"),
    Setting("UNIDASH_BACKUP_KEY", "secret", "",
            "Encrypts the settings inside each backup. Keep a copy away from the host "
            "and the backups: restoring the settings needs it.", owner="ops"),
    Setting("UNIDASH_BACKUP_KEY_FILE", "path", "",
            "A file holding UNIDASH_BACKUP_KEY, instead of the value itself.", owner="ops"),
    Setting("UNIDASH_SETTINGS_SNAPSHOT", "path", "",
            "The settings volume, mounted read-only, that each backup copies.", owner="ops"),

    # -- the build -------------------------------------------------------------
    # Set by the image (Dockerfile.api, from the build arguments compose passes).
    Setting("UNIDASH_BUILD", "str", "",
            "The version the API reports (/api/version, unidash_api_build_info): the image "
            "tag it was built as. Unset: the version in the source."),
    Setting("UNIDASH_REVISION", "str", "",
            "The git revision the image was built from; also its OCI revision label.",
            owner="compose"),

    # -- docker-compose.yml ----------------------------------------------------
    # Read by compose itself for substitution, or by the web container. The API
    # gets an explicit environment list now, not the whole .env, so these
    # normally never reach it; they are registered so .env can be checked.
    Setting("UNIDASH_SETTINGS", "str", "",
            "Env files from the settings volume the image's launcher loads before starting "
            "the service (deploy/compose/with_settings.py).", owner="compose"),
    Setting("UNIDASH_SETTINGS_ROOT", "path", "/settings",
            "Where the settings tool finds the settings volume (deploy/compose/settings.py).",
            owner="compose"),
    Setting("UNIDASH_BACKUP_SHARE", "path", "",
            "Host path of the mounted backup share (deploy/compose/backup-share.yml).",
            owner="compose"),
    Setting("UNIDASH_VERSION", "str", "latest",
            "Tag for the images this checkout builds - and rolls back to.", owner="compose"),
    Setting("UNIDASH_HSTS_FILE", "path", "/run/unidash/unidash-hsts.conf",
            "Where the web container writes its HSTS include.", owner="compose"),
    Setting("UNIDASH_HTTP_PORT", "int", "80",
            "The host port the web container's redirect-to-HTTPS listens on.",
            owner="compose"),
    Setting("UNIDASH_HTTPS_PORT", "int", "443",
            "The host port the web container serves the site on.", owner="compose"),
    Setting("UNIDASH_HOSTNAME", "str", "unidash.crimsoni.com",
            "The name the site is served as, and the self-signed fallback is made for.",
            owner="compose"),
    Setting("UNIDASH_ALSO_SERVE", "str", "",
            "Further names or IPv4 addresses served as well as UNIDASH_HOSTNAME; "
            "any other name redirects to it.", owner="compose"),
    Setting("UNIDASH_ALLOWED_NETS", "str", "172.23.4.0/24 172.23.5.0/24",
            "Networks nginx accepts requests from; everyone else gets 403.",
            owner="compose"),
    Setting("UNIDASH_TRUSTED_PROXIES", "str", "",
            "Addresses of a load balancer in front of web; nginx takes the client from "
            "its X-Forwarded-For. Empty: no proxy trusted.", owner="compose"),
]

BY_NAME = {s.name: s for s in REGISTRY}


# ---------------------------------------------------------------------------
# Reading and reporting
# ---------------------------------------------------------------------------


def redact(setting: Setting, value: str) -> str:
    """A secret, shown as enough to recognise and not enough to use.

    Length plus the last four characters: an operator comparing what is
    deployed against what is in their password manager can tell them apart,
    and a screenshot of this page is not a leak.
    """
    if not setting.secret or not value:
        return value
    return f"<set, {len(value)} chars, ends {value[-4:]}>" if len(value) > 8 else "<set>"


@dataclass
class Effective:
    name: str
    value: str
    set_in_env: bool
    default: str
    owner: str
    help: str
    secret: bool


def effective(include_unset: bool = True) -> list[Effective]:
    """Every known setting, with what it resolves to and where that came from."""
    out: list[Effective] = []
    for s in REGISTRY:
        raw = os.getenv(s.name)
        is_set = raw is not None and raw.strip() != ""
        value = raw.strip() if is_set else s.default
        if not is_set and not include_unset:
            continue
        out.append(
            Effective(
                name=s.name,
                value=redact(s, value) if is_set else value,
                set_in_env=is_set,
                default=s.default,
                owner=s.owner,
                help=s.help,
                secret=s.secret,
            )
        )
    return out


def unknown_variables() -> list[str]:
    """`UNIDASH_*` in the environment that no setting claims.

    This is the whole reason the registry exists. A misspelled variable is
    worse than an unset one, because the operator believes it is on.
    """
    return sorted(n for n in os.environ if n.startswith("UNIDASH_") and n not in BY_NAME)


def problems(*, users_configured: bool = False) -> list[Problem]:
    """Everything wrong or risky about this configuration.

    Two kinds. Per-setting checks come from the registry and only look at one
    value. The cross-setting rules below are the ones that need to know about
    more than one thing at a time, which is exactly the class of mistake that
    survives a per-variable check: each value is individually fine and the
    combination is not.
    """
    found: list[Problem] = []

    for name in unknown_variables():
        found.append(
            Problem("warning", name, "is not a setting this service reads — a typo?")
        )

    for s in REGISTRY:
        raw = os.getenv(s.name)
        if raw is None or not raw.strip():
            continue
        if s.check:
            message = s.check(raw.strip())
            if message:
                # A path that does not exist yet is a warning, not an error:
                # the first write creates it, and refusing to start over a
                # directory that is about to exist helps nobody.
                level: Level = "warning" if s.kind == "path" else "error"
                found.append(Problem(level, s.name, message))

    # -- the combinations ----------------------------------------------------
    if users_configured and not os.getenv("UNIDASH_SECRET_KEY", "").strip():
        found.append(
            Problem(
                "warning",
                "UNIDASH_SECRET_KEY",
                "is unset while users are configured: every restart signs everyone out",
            )
        )
    if users_configured and os.getenv("UNIDASH_COOKIE_SECURE") is None:
        found.append(
            Problem(
                "warning",
                "UNIDASH_COOKIE_SECURE",
                "is unset: the session cookie's Secure flag is set automatically when a "
                "request arrives over HTTPS (directly or via X-Forwarded-Proto: https). "
                "Set it to 1 to force it on",
            )
        )
    if os.getenv("UNIDASH_ALLOW_ANONYMOUS_WRITES", "").strip().lower() in _TRUE and users_configured:
        found.append(
            Problem(
                "warning",
                "UNIDASH_ALLOW_ANONYMOUS_WRITES",
                "is on while users are configured: anyone can change the inventory without signing in",
            )
        )
    if "*" in os.getenv("UNIDASH_CORS_ORIGINS", ""):
        found.append(
            Problem(
                "error",
                "UNIDASH_CORS_ORIGINS",
                "is a wildcard: any site a signed-in operator visits could call this API as them",
            )
        )
    if os.getenv("UNIDASH_SCAN_ALLOW_PUBLIC", "").strip().lower() in _TRUE:
        found.append(
            Problem(
                "warning",
                "UNIDASH_SCAN_ALLOW_PUBLIC",
                "is on: a scan may reach addresses outside private space. "
                "Port-scanning the public internet from this host is unlikely to be what you want",
            )
        )
    return found


def report(log, **context) -> list[Problem]:
    """Log every problem once, at the level it deserves. Returns them too."""
    found = problems(**context)
    for p in found:
        {"error": log.error, "warning": log.warning, "info": log.info}[p.level](
            "configuration: %s", p
        )
    return found
