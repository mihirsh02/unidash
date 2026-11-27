"""The events receiver: SNMP traps and syslog from the network devices.

    python -m app.events_receiver          # the `events` service in docker-compose.yml

Prometheus polls every 30 seconds, and a port that drops and recovers between
two polls is invisible to it. The device itself says so at once - a linkDown
trap, a syslog line - and this service is what listens: UDP for traps and for
syslog, each decoded (snmp_trap.py, syslog_parse.py), matched to a network
device in the inventory, and written to the device_events table
(device_events.py) that the device page's Events panel reads.

Who can write
-------------
Anyone who can reach a UDP port can send to it, so the table would be anyone's
to fill if it took what arrived. It does not:

* **Unknown senders are counted and dropped, never stored.** A datagram is
  kept only if the address it came FROM is one of a network device's
  addresses in the inventory (servers.os = 'network', not archived or
  trashed; a row's hostnames are resolved too). Everything else is one tick
  of unidash_events_dropped_total{reason="unknown_sender"} and a log line at
  most once an hour per address, so an operator can see a device that is
  sending but was never added - and nothing else. The address a message
  CLAIMS (a v1 trap's agent-addr, a syslog HOSTNAME) is not believed, unless
  UNIDASH_EVENTS_MATCH_REPORTED says to: see below.
* **Each device is rate limited.** A token bucket per device,
  UNIDASH_EVENTS_RATE_PER_MINUTE (60) with bursts of UNIDASH_EVENTS_BURST
  (120). A flapping port or a device logging at debug cannot flood the
  database: past the limit its events are counted and not stored, and the
  next one stored after the gap is preceded by a row saying how many were
  not. The Prometheus counters are taken BEFORE the limit, so
  NetworkPortFlapping still sees every flap of a port that is being
  throttled.
* **An optional trap community.** UNIDASH_EVENTS_TRAP_COMMUNITY, when set
  (a comma-separated list), is the community a trap must carry; others are
  dropped as reason="community". Unset, any community is accepted - the
  address check above is the gate - because most switches are set up with
  one community for polling and traps alike, and that one is already in
  snmp/auths.yml for the poll.
* **Bounded everywhere else.** The write queue holds UNIDASH_EVENTS_QUEUE
  events and drops beyond it (reason="queue_full"); a batch the database
  refuses is dropped (reason="database") rather than held in memory while it
  is down; a message is cut at 2,000 characters; the per-port series are
  capped at LINK_SERIES_MAX.

Behind Docker Desktop
---------------------
On a Linux host a published UDP port keeps the sender's own address. Docker
Desktop (Windows, macOS) does not: every datagram arrives from Docker's
gateway, which is no device's address, so every event is dropped as an
unknown sender - exactly as nginx sees every browser arrive from the gateway
there (docker-compose.yml, WHO CAN REACH IT). UNIDASH_EVENTS_MATCH_REPORTED=1
then matches on what the message says about itself instead - the trap's
agent-addr or snmpTrapAddress.0, the syslog HOSTNAME as an address or as a
device's name - and only for a datagram whose real sender is unknown. That is
weaker (anyone who can reach the port can claim to be a device), which is
why it is off by default; the rate limit still bounds what any claim can
write. OPERATIONS.md, "Device events: traps and syslog", has the trade in full.

What it publishes
-----------------
/metrics on UNIDASH_EVENTS_METRICS_PORT (9465, on the stack's network only),
scraped by Prometheus' unidash_events job, and /healthz for the container's
healthcheck. NetworkPortFlapping (prometheus/alert.rules.yml) reads
unidash_device_link_events_total.

Standard library only, beside what the API image already carries
(prometheus_client, psycopg).
"""

from __future__ import annotations

import hmac
import ipaddress
import logging
import queue
import selectors
import signal
import socket
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable, Iterable, Optional

from prometheus_client import (
    CONTENT_TYPE_LATEST,
    CollectorRegistry,
    Counter,
    Gauge,
    PlatformCollector,
    ProcessCollector,
    generate_latest,
)

from . import device_events, env_bool, env_float, env_int, env_str
from .db import db
from .device_events import Event
from .snmp_trap import TrapError
from .snmp_trap import decode as decode_trap
from .syslog_parse import parse as parse_syslog

log = logging.getLogger("unidash.events")

# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------

#: Where to listen, inside the container. Unprivileged ports: compose
#: publishes the host's 162 and 514 onto them, so the service never needs
#: root or CAP_NET_BIND_SERVICE.
BIND = env_str("UNIDASH_EVENTS_BIND", "0.0.0.0") or "0.0.0.0"  # noqa: S104 - a container's own interface
TRAP_PORT = env_int("UNIDASH_EVENTS_TRAP_PORT", 1162)
SYSLOG_PORT = env_int("UNIDASH_EVENTS_SYSLOG_PORT", 1514)
METRICS_PORT = env_int("UNIDASH_EVENTS_METRICS_PORT", 9465)

RATE_PER_MINUTE = max(1.0, env_float("UNIDASH_EVENTS_RATE_PER_MINUTE", 60.0))
BURST = max(1, env_int("UNIDASH_EVENTS_BURST", 120))
#: How often the address-to-device map is rebuilt from the inventory. A device
#: added in the dashboard is heard from within this long.
INVENTORY_SECONDS = max(5.0, env_float("UNIDASH_EVENTS_INVENTORY_SECONDS", 60.0))
QUEUE_MAX = max(100, env_int("UNIDASH_EVENTS_QUEUE", 10000))
TRAP_COMMUNITIES = tuple(c for c in (s.strip() for s in env_str("UNIDASH_EVENTS_TRAP_COMMUNITY", "").split(",")) if c)
MATCH_REPORTED = env_bool("UNIDASH_EVENTS_MATCH_REPORTED", False)

#: Rows per INSERT, and the longest an event waits in the queue for company.
BATCH = 200
FLUSH_SECONDS = 1.0
#: The biggest datagram UDP can carry. Read whole, so a long one is not cut
#: into a second "message".
DATAGRAM_MAX = 65535
#: Distinct (device, port) pairs the link counter keeps a series for; beyond
#: it a new port is counted as port="other". Only a device in the inventory
#: reaches the counter at all, so this is a guard against a device reporting
#: nonsense port names, not against strangers.
LINK_SERIES_MAX = 4096
#: An unknown sender is logged at most once in this long, and at most this
#: many are remembered - the one heard from longest ago forgotten first. It
#: used to start over when full, so a flood from forged source addresses
#: emptied the memory every 256 datagrams and logged a line for each one.
UNKNOWN_LOG_SECONDS = 3600
UNKNOWN_REMEMBERED = 256
#: And never more than this many "unknown sender" lines a minute, whoever
#: sends: the rest are counted (unidash_events_dropped_total) and summed up
#: in one line when the minute is over.
UNKNOWN_LOG_PER_MINUTE = 20
#: Datagrams read from one socket before the loop turns to the other and
#: refreshes its heartbeat. Draining a socket until it was empty meant a
#: flood on the syslog port starved the trap port - and /healthz, which
#: reads the heartbeat, called the receiver dead in the middle of it.
READ_PER_TURN = 256

# ---------------------------------------------------------------------------
# Metrics
# ---------------------------------------------------------------------------

REGISTRY = CollectorRegistry()
ProcessCollector(registry=REGISTRY)
PlatformCollector(registry=REGISTRY)

RECEIVED = Counter("unidash_events_received_total", "Datagrams received, by port (trap or syslog).",
                   ["source"], registry=REGISTRY)
DROPPED = Counter("unidash_events_dropped_total",
                  "Datagrams or events not stored, and why: unknown_sender, undecodable, community, "
                  "rate_limited, queue_full, database.", ["source", "reason"], registry=REGISTRY)
STORED = Counter("unidash_events_stored_total", "Events written to device_events.", ["source"], registry=REGISTRY)
DEVICE_EVENTS = Counter("unidash_device_events_total",
                        "Events from a device in the inventory, before the rate limit.",
                        ["server_id", "server_name", "source", "kind"], registry=REGISTRY)
LINK_EVENTS = Counter("unidash_device_link_events_total",
                      "A port going down or up, by device and port, before the rate limit. "
                      "NetworkPortFlapping reads it.",
                      ["server_id", "server_name", "port", "event", "source"], registry=REGISTRY)
SUPPRESSED = Counter("unidash_device_events_suppressed_total",
                     "Events from a device not stored because it was over its rate limit.",
                     ["server_id", "server_name"], registry=REGISTRY)
INVENTORY_ADDRESSES = Gauge("unidash_events_inventory_addresses",
                            "Addresses the receiver recognises as a network device.", registry=REGISTRY)
INVENTORY_REFRESHED = Gauge("unidash_events_inventory_refreshed_timestamp_seconds",
                            "When the address map was last rebuilt from the inventory.", registry=REGISTRY)
QUEUE_LENGTH = Gauge("unidash_events_queue_length", "Events waiting to be written.", registry=REGISTRY)
PRUNED = Counter("unidash_events_pruned_total", "Rows deleted by the 30-day retention.", registry=REGISTRY)

for _source in ("trap", "syslog"):
    RECEIVED.labels(source=_source)
    STORED.labels(source=_source)
    for _reason in ("unknown_sender", "undecodable", "community", "rate_limited", "queue_full", "database"):
        DROPPED.labels(source=_source, reason=_reason)


# ---------------------------------------------------------------------------
# The inventory, as addresses
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Device:
    id: str
    name: str


#: The states whose devices are listened to. Archived and trashed rows are
#: not monitored at all, so they are not heard from either.
LISTENED_STATES = ("active", "inactive", "pending")


def _is_ip(value: str) -> bool:
    try:
        ipaddress.ip_address(value)
        return True
    except ValueError:
        return False


class Inventory:
    """Which address is which device, rebuilt from the servers table."""

    def __init__(self, resolve: Callable[[str], Iterable[str]] | None = None) -> None:
        self._by_address: dict[str, Device] = {}
        self._by_name: dict[str, Device] = {}
        self._lock = threading.Lock()
        self._resolve = resolve or _resolve

    def load(self, rows: Iterable[tuple]) -> int:
        """Rebuild from (id, name, state, doc) rows. Returns how many addresses."""
        by_address: dict[str, Device] = {}
        by_name: dict[str, Device] = {}
        for sid, name, state, doc in rows:
            if state not in LISTENED_STATES:
                continue
            doc = doc if isinstance(doc, dict) else {}
            if doc.get("trashed_at"):
                continue
            device = Device(id=str(sid), name=str(name))
            addresses = doc.get("addresses") or ([doc["address"]] if doc.get("address") else [])
            for address in addresses:
                address = str(address).strip()
                if _is_ip(address):
                    by_address[address] = device
                else:
                    # A hostname: whatever it resolves to now. Resolution
                    # failing leaves the device unheard from until the next
                    # rebuild, which is the right failure.
                    by_name[address.lower()] = device
                    for ip in self._resolve(address):
                        by_address.setdefault(ip, device)
            by_name.setdefault(str(name).lower(), device)
            if doc.get("hostname"):
                by_name.setdefault(str(doc["hostname"]).lower(), device)
        with self._lock:
            self._by_address = by_address
            self._by_name = by_name
        INVENTORY_ADDRESSES.set(len(by_address))
        INVENTORY_REFRESHED.set(time.time())
        return len(by_address)

    def refresh(self) -> int:
        """Rebuild from the database. Keeps the last map if it cannot be read."""
        rows = db.query("SELECT id, name, state, doc FROM servers WHERE os = 'network'")
        return self.load(rows)

    def by_address(self, address: Optional[str]) -> Optional[Device]:
        if not address:
            return None
        with self._lock:
            return self._by_address.get(address)

    def by_reported(self, claim: Optional[str]) -> Optional[Device]:
        """A device by what a message says it is: an address, or a name."""
        if not claim:
            return None
        claim = claim.strip()
        with self._lock:
            return self._by_address.get(claim) or self._by_name.get(claim.lower())


def _resolve(host: str) -> list[str]:
    try:
        return sorted({info[4][0] for info in socket.getaddrinfo(host, None, socket.AF_INET)})
    except OSError:
        return []


# ---------------------------------------------------------------------------
# The rate limit
# ---------------------------------------------------------------------------


class RateLimiter:
    """A token bucket per device: `rate` a minute, bursts of `burst`."""

    def __init__(self, rate_per_minute: float = RATE_PER_MINUTE, burst: int = BURST) -> None:
        self.rate = rate_per_minute / 60.0
        self.burst = float(burst)
        # device id -> [tokens, last refill, suppressed since the last stored]
        self._buckets: dict[str, list] = {}
        self._lock = threading.Lock()

    def take(self, key: str, now: float) -> tuple[bool, int]:
        """(allowed, suppressed): whether this event may be stored, and - when
        it may - how many were refused before it, for the marker row."""
        with self._lock:
            bucket = self._buckets.get(key)
            if bucket is None:
                bucket = self._buckets[key] = [self.burst, now, 0]
                if len(self._buckets) > 10000:
                    self._forget(now)
            tokens = min(self.burst, bucket[0] + (now - bucket[1]) * self.rate)
            bucket[1] = now
            if tokens < 1.0:
                bucket[0] = tokens
                bucket[2] += 1
                return False, 0
            bucket[0] = tokens - 1.0
            suppressed, bucket[2] = bucket[2], 0
            return True, suppressed

    def _forget(self, now: float) -> None:
        """Drop buckets idle long enough to be full again - they carry nothing."""
        idle = self.burst / self.rate if self.rate else 3600.0
        for key in [k for k, b in self._buckets.items() if now - b[1] > idle and not b[2]]:
            del self._buckets[key]


# ---------------------------------------------------------------------------
# One datagram
# ---------------------------------------------------------------------------


class Receiver:
    """Decodes, matches, counts and limits; hands what survives to `sink`.

    Everything but the sockets, so a test can feed it bytes.
    """

    def __init__(self, inventory: Inventory, sink: Callable[[Event], bool],
                 limiter: RateLimiter | None = None, *, communities: tuple[str, ...] = TRAP_COMMUNITIES,
                 match_reported: bool = MATCH_REPORTED, clock: Callable[[], float] = time.monotonic) -> None:
        self.inventory = inventory
        self.sink = sink
        self.limiter = limiter or RateLimiter()
        self.communities = communities
        self.match_reported = match_reported
        self.clock = clock
        self._link_series: set[tuple[str, str]] = set()
        #: sender -> when it was last logged, oldest first (see UNKNOWN_REMEMBERED).
        self._unknown: OrderedDict[str, float] = OrderedDict()
        #: The current minute's unknown-sender lines, and what it left unsaid.
        self._unknown_window = float("-inf")
        self._unknown_logged = 0
        self._unknown_unsaid = 0

    def handle(self, source: str, data: bytes, sender: str) -> list[Event]:
        """One datagram from `sender` on the `source` port. Returns what was queued."""
        RECEIVED.labels(source=source).inc()
        device = self.inventory.by_address(sender)
        if source == "trap":
            try:
                trap = decode_trap(data)
            except TrapError as err:
                DROPPED.labels(source=source, reason="undecodable").inc()
                log.debug("an undecodable datagram on the trap port from %s: %s", sender, err)
                return []
            if device is None and self.match_reported:
                device = self.inventory.by_reported(trap.agent_address)
            if device is None:
                return self._unknown_sender(source, sender)
            if self.communities and not any(
                hmac.compare_digest(trap.community.encode(), c.encode()) for c in self.communities
            ):
                DROPPED.labels(source=source, reason="community").inc()
                return []
            event = device_events.from_trap(trap, device.id)
        else:
            message = parse_syslog(data)
            if device is None and self.match_reported:
                device = self.inventory.by_reported(message.hostname)
            if device is None:
                return self._unknown_sender(source, sender)
            event = device_events.from_syslog(message, device.id)
        return self._accept(source, device, event)

    def _unknown_sender(self, source: str, sender: str) -> list[Event]:
        DROPPED.labels(source=source, reason="unknown_sender").inc()
        now = self.clock()
        last = self._unknown.get(sender)
        if last is not None and now - last < UNKNOWN_LOG_SECONDS:
            return []
        if now - self._unknown_window >= 60:
            if self._unknown_unsaid:
                log.info("dropped %d more datagrams from unknown senders in the last minute without saying so "
                         "(at most %d lines a minute)", self._unknown_unsaid, UNKNOWN_LOG_PER_MINUTE)
            self._unknown_window, self._unknown_logged, self._unknown_unsaid = now, 0, 0
        if self._unknown_logged >= UNKNOWN_LOG_PER_MINUTE:
            # Not remembered either, so the sender is still said once the
            # minute's lines are free again.
            self._unknown_unsaid += 1
            return []
        self._unknown_logged += 1
        self._unknown[sender] = now
        self._unknown.move_to_end(sender)
        while len(self._unknown) > UNKNOWN_REMEMBERED:
            self._unknown.popitem(last=False)
        log.info("dropped a %s from %s: no network device in the inventory has that address "
                 "(said once an hour per address)", source, sender)
        return []

    def _accept(self, source: str, device: Device, event: Event) -> list[Event]:
        DEVICE_EVENTS.labels(server_id=device.id, server_name=device.name, source=source, kind=event.kind).inc()
        if event.kind in device_events.LINK_KINDS and event.counts:
            port = event.port or "unknown"
            if (device.id, port) not in self._link_series:
                if len(self._link_series) >= LINK_SERIES_MAX:
                    port = "other"
                else:
                    self._link_series.add((device.id, port))
            LINK_EVENTS.labels(server_id=device.id, server_name=device.name, port=port,
                               event="down" if event.kind == "link_down" else "up", source=source).inc()

        allowed, suppressed = self.limiter.take(device.id, self.clock())
        if not allowed:
            DROPPED.labels(source=source, reason="rate_limited").inc()
            SUPPRESSED.labels(server_id=device.id, server_name=device.name).inc()
            return []
        queued = []
        if suppressed:
            marker = Event(
                server_id=device.id,
                source="receiver",
                kind="suppressed",
                severity=4,
                message=(f"{suppressed} event{'s' if suppressed != 1 else ''} from this device "
                         f"{'were' if suppressed != 1 else 'was'} not stored: it sent more than "
                         f"{RATE_PER_MINUTE:g} a minute (UNIDASH_EVENTS_RATE_PER_MINUTE)"),
                detail={"suppressed": suppressed},
            )
            if self.sink(marker):
                queued.append(marker)
        if self.sink(event):
            queued.append(event)
        else:
            DROPPED.labels(source=source, reason="queue_full").inc()
        return queued


# ---------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------


class Writer:
    """A bounded queue, written to the table in batches by one thread."""

    def __init__(self, maxsize: int = QUEUE_MAX, insert: Callable[[list[Event]], int] = device_events.insert):
        self.queue: queue.Queue[Event] = queue.Queue(maxsize=maxsize)
        self._insert = insert
        self._last_error_logged = 0.0

    def put(self, event: Event) -> bool:
        try:
            self.queue.put_nowait(event)
        except queue.Full:
            return False
        QUEUE_LENGTH.set(self.queue.qsize())
        return True

    def flush(self, timeout: float = FLUSH_SECONDS) -> int:
        """Write what is queued, up to BATCH rows; waits up to `timeout` for the first."""
        try:
            batch = [self.queue.get(timeout=timeout)]
        except queue.Empty:
            return 0
        while len(batch) < BATCH:
            try:
                batch.append(self.queue.get_nowait())
            except queue.Empty:
                break
        QUEUE_LENGTH.set(self.queue.qsize())
        try:
            self._insert(batch)
        except Exception as err:
            for e in batch:
                DROPPED.labels(source=_metric_source(e), reason="database").inc()
            now = time.monotonic()
            if now - self._last_error_logged > 60:
                self._last_error_logged = now
                log.warning("%d device event(s) not written, the database refused them: %s", len(batch), err)
            return 0
        for e in batch:
            STORED.labels(source=_metric_source(e)).inc()
        return len(batch)

    def forever(self, stop: threading.Event) -> None:
        while not stop.is_set():
            self.flush()
        while self.flush(timeout=0.01):
            pass


def _metric_source(event: Event) -> str:
    # The receiver's own marker rows are counted with the port they speak for.
    return event.source if event.source in ("trap", "syslog") else "syslog"


# ---------------------------------------------------------------------------
# The timers
# ---------------------------------------------------------------------------


def refresh_forever(inventory: Inventory, stop: threading.Event) -> None:
    """Rebuild the address map every INVENTORY_SECONDS, surviving an outage."""
    while not stop.is_set():
        try:
            inventory.refresh()
        except Exception as err:
            log.warning("the inventory could not be read, keeping the last address map: %s", err)
        stop.wait(INVENTORY_SECONDS)


def prune_forever(stop: threading.Event) -> None:
    """The 30-day retention, once at start and then daily."""
    while not stop.is_set():
        try:
            gone = device_events.prune()
            if gone:
                PRUNED.inc(gone)
                log.info("device events: %d row(s) older than %d days deleted", gone, device_events.RETENTION_DAYS)
        except Exception as err:
            log.warning("the device events prune failed; it will try again tomorrow: %s", err)
        stop.wait(86400)


# ---------------------------------------------------------------------------
# The sockets, and /metrics
# ---------------------------------------------------------------------------


class Listener:
    """The two UDP sockets, read in one loop."""

    def __init__(self, receiver: Receiver, bind: str = BIND, trap_port: int = TRAP_PORT,
                 syslog_port: int = SYSLOG_PORT) -> None:
        self.receiver = receiver
        self.selector = selectors.DefaultSelector()
        self.sockets: dict[str, socket.socket] = {}
        for source, port in (("trap", trap_port), ("syslog", syslog_port)):
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.bind((bind, port))
            sock.setblocking(False)
            self.sockets[source] = sock
            self.selector.register(sock, selectors.EVENT_READ, source)
        #: Monotonic time of the loop's last turn; /healthz reads it.
        self.heartbeat = time.monotonic()

    def port(self, source: str) -> int:
        return self.sockets[source].getsockname()[1]

    def poll(self, timeout: float = 1.0) -> int:
        """One turn: read what has arrived, READ_PER_TURN at most from each
        socket, taking them in turn. Returns how many datagrams.

        A socket with more waiting is still ready on the next select, which
        returns at once, so nothing is left behind - it is only no longer
        read to the bottom while the other waits, and the heartbeat is
        refreshed between the two.
        """
        self.heartbeat = time.monotonic()
        count = 0
        for key, _ in self.selector.select(timeout):
            sock: socket.socket = key.fileobj  # type: ignore[assignment]
            for _ in range(READ_PER_TURN):
                try:
                    data, (host, _port) = sock.recvfrom(DATAGRAM_MAX)[:2]
                except (BlockingIOError, InterruptedError):
                    break
                except OSError as err:
                    log.debug("a receive failed: %s", err)
                    break
                count += 1
                try:
                    self.receiver.handle(key.data, data, host)
                except Exception:
                    log.exception("a %s datagram from %s could not be handled", key.data, host)
            self.heartbeat = time.monotonic()
        return count

    def forever(self, stop: threading.Event) -> None:
        while not stop.is_set():
            self.poll()

    def close(self) -> None:
        for sock in self.sockets.values():
            self.selector.unregister(sock)
            sock.close()


#: The loop is healthy while it has turned within this long.
HEALTHY_WITHIN = 30.0


def metrics_server(listener: Listener, port: int = METRICS_PORT, bind: str = BIND) -> ThreadingHTTPServer:
    """/metrics and /healthz. Not published: Prometheus reaches it on the stack's network."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/metrics":
                body, ctype, code = generate_latest(REGISTRY), CONTENT_TYPE_LATEST, 200
            elif self.path == "/healthz":
                ok = time.monotonic() - listener.heartbeat < HEALTHY_WITHIN
                body, ctype, code = (b"ok\n" if ok else b"stalled\n"), "text/plain", 200 if ok else 503
            else:
                body, ctype, code = b"not found\n", "text/plain", 404
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):  # a scrape every 30s is not news
            return

    server = ThreadingHTTPServer((bind, port), Handler)
    server.daemon_threads = True
    return server


def main() -> None:
    stop = threading.Event()
    # PID 1 in its container, where a signal with no handler is ignored:
    # without these, `docker compose stop` waits its ten seconds and kills.
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())

    inventory = Inventory()
    writer = Writer()
    receiver = Receiver(inventory, writer.put)
    listener = Listener(receiver)
    http = metrics_server(listener)
    log.info(
        "listening for traps on udp/%d and syslog on udp/%d; metrics on tcp/%d; %g events a minute "
        "per device (bursts of %d); trap community %s; reported addresses %s",
        TRAP_PORT, SYSLOG_PORT, METRICS_PORT, RATE_PER_MINUTE, BURST,
        "checked" if TRAP_COMMUNITIES else "not checked",
        "believed for unknown senders" if MATCH_REPORTED else "ignored",
    )
    threads = [
        threading.Thread(target=refresh_forever, args=(inventory, stop), name="events-inventory", daemon=True),
        threading.Thread(target=prune_forever, args=(stop,), name="events-prune", daemon=True),
        threading.Thread(target=writer.forever, args=(stop,), name="events-writer", daemon=True),
        threading.Thread(target=http.serve_forever, name="events-metrics", daemon=True),
    ]
    for t in threads:
        t.start()
    try:
        listener.forever(stop)
    finally:
        http.shutdown()
        listener.close()
        threads[2].join(timeout=5)
        log.info("stopped")


if __name__ == "__main__":
    main()
