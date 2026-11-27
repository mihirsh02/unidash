# Adding servers and databases

Part of the UniDash documentation; the index is in the [README](../README.md#documentation).

## Adding servers

Install the agent on the machine first - get a one-time enrolment code from
the admin panel, then on the machine
`sudo unidash-agent install --api-url https://<unidash> --code <code>`
(`unidash-agent.exe install …` from an elevated prompt on Windows, or the
setup wizard); add `--activity` for the server page's Activity panel. The
packages and every flag are in [agent/README.md](../agent/README.md). A
machine installed with a code adds itself; otherwise add it in the dashboard -
**Add server** at the foot of the left rail. The dialog asks first what it
is - Linux, Windows or a network device - and then only what that needs. For
a server: a name and an IP; the port is filled in from the OS (Linux 9100,
Windows 9182) and stays editable for non-standard deployments. **Role**
(general unless you say otherwise) says what the machine is for, which decides
the lines its CPU, memory and disk alerts fire at - see
[Alerting](alerting.md#each-servers-own-line); **Domain** files it (see
[Domains](servers-and-addresses.md#domains)); a database it runs can be listed too.

**A network device** needs nothing installed, and has no domain, no role and
no database. Its next question is its **type**, one of nine, each with a line
saying what UniDash reads from it: switch, router, firewall, NAS, access
point, NIC (a network card or a management controller with its own address -
iLO, iDRAC, IPMI, CIMC), UPS, PDU and environmental sensor (the list, labels
and marks are [`src/lib/deviceTypes.js`](../src/lib/deviceTypes.js)). The type
decides which SNMP modules the device is asked for and which panel its page
shows ([Metric dialects](metrics.md#metric-dialects)), and it can be changed later
from the device's page (the action ball's "This server" group, for writers).
Then its name and address. Every type needs the same two things:

- SNMP turned on, answering the credentials UniDash presents - v2c with its
  community (`public` until changed) or a v3 user - OPERATIONS.md, "Network
  devices";
- UDP 161 reachable from the UniDash host, which is where `snmp-exporter`
  asks from (through Docker's NAT, so from the host's own address - allow
  that on the device's SNMP access list).

Its row's port is the device's SNMP port (161). Prometheus does not scrape the
device: its `unidash_snmp` job asks `snmp-exporter` with the device as the
target, and the fleet job leaves network rows alone. A device that does not
answer SNMP reads down, like a server that does not answer its exporter. The
API refuses a domain for a network device (400), and a type for a server; a
row stored before types is a switch, and one stored with a domain loses it on
read (`store_migrate._migrate`).

What happens next is the point of the backend:

1. The API adds the server to the `servers` table in PostgreSQL (the inventory).
2. It regenerates `prometheus/targets/servers.json` in Prometheus
   [file_sd](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#file_sd_config)
   format, tagging each target with `server_id`, `server_name` and `os`.
3. Prometheus re-reads that file every 2s and starts scraping. **No restart,
   no SIGHUP.**

A server appears immediately as *awaiting scrape*, then flips to healthy or
unreachable once Prometheus has tried it. That intermediate state is deliberate:
a machine added ten seconds ago is not an outage.

Removing a server takes it out of service discovery. Metrics already collected
stay until they age out of the TSDB.

### A database on a server

A machine that runs a database lists it, and the database is then watched
from inside - up or refusing connections, connections against the maximum,
replication lag, locks, deadlocks, the longest transaction - not only as the
machine it runs on. The agent on the machine reads it: list the database in
the agent's `agent.json` (`databases`, with a `name`, the engine and how to
connect - [agent/README.md, "Databases"](../agent/README.md#databases)), then
add it on the server's page (**Databases**, **Add**: engine and the same
name, such as `orders`), or pick it in the Add server dialog. A database
with no name in the dashboard is asked for under its engine's name
(`postgres`, `mysql`). Up to four per machine:

| engine | watched by | scraped at |
| --- | --- | --- |
| PostgreSQL | the agent, in postgres_exporter's names | the machine's own port, `/metrics?module=db&name=<name>` |
| MySQL / MariaDB | the agent, in mysqld_exporter's names | the same |
| SQL Server | the Windows agent, from SQL Server's performance counters | the machine's own page - no entry of its own |

The API writes each Postgres and MySQL entry into a second file_sd document,
`prometheus/targets/databases.json`, beside `servers.json`, with the machine's
labels plus `engine` and `db_name`; the `unidash_db` job reads that file and
nothing else, and the fleet jobs read `servers.json` by name so an exporter is
never scraped as a machine. SQL Server needs no target. Two databases of one
engine on one machine need different names - the name is how the page and
the alerts tell them apart, since only a Super Admin is shown ports - and
anyone but a Super Admin may use the exporters' default ports only, the rule for the
machine's own exporter port. The fleet card of a machine with a database
carries a small **DB** mark.

**Scan** (beside Add server) sweeps a range for machines running an exporter
that were never added. The API does the sweeping, so what it will look at is
limited on purpose: private ranges only (10/8, 172.16/12, 192.168/16 and IPv6
`fc00::/7`; loopback, link-local and multicast are always refused; public
ranges need `UNIDASH_SCAN_ALLOW_PUBLIC=1`), the two agent ports only
(9100, 9182; anything else needs `UNIDASH_SCAN_ANY_PORT=1`), one
scan at a time per process (a second gets 429), and the metrics page is read
without following redirects. An API that will connect to any address and port
it is told to is a port scanner with a login page in front of it. Network
devices are not found by a scan - SNMP is UDP, and a TCP connect learns
nothing about it - so they are added by hand.
