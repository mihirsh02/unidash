// ---------------------------------------------------------------------------
// Metric dialects
// ---------------------------------------------------------------------------
// The same question ("how busy is the CPU?") is a different query on every
// exporter. Node Exporter says node_cpu_seconds_total, Windows Exporter says
// windows_cpu_time_total, and SNMP says something else entirely. Rather than
// scatter those differences through the components, each OS gets one dialect
// here and the UI asks for a metric by role.
//
// Every query builder takes a label filter object so the same definition serves
// both the fleet grid (no filter — one series per server) and a single server's
// detail page (filtered to that server).
//
// A server is identified by `server_id`, never by `instance`. The backend
// labels every target it writes with the server's id, and a server may have
// several targets - one per address it is reachable at (office LAN, home
// Wi-Fi, a second NIC) - each with its own `instance` but the same id. So
// per-host aggregations group by `server_id` (and `server_name`, which rides
// along for legends), and joins that pair two series from the SAME scrape -
// a volume with its disk, a service with its process - keep `instance`,
// because both sides of such a join always share it.
//
// Metric names below were read off a live windows_exporter v0.31.8 and the
// Node Exporter documentation; see prometheus/alert.rules.yml for the
// server-side equivalents.
//
// The dialects themselves live in metrics/ - one module per exporter
// (linux.js, windows.js, network.js), the PromQL building blocks they share
// (promql.js) and the platform detection (platforms.js). This module puts
// them together and is what the rest of the app imports.
// ---------------------------------------------------------------------------

// Imported with their extensions so this module, and those in metrics/, also
// load under plain Node - the test runner (tests/) imports it directly, and
// Node's ESM resolver does not guess extensions the way Vite does.
import { CHART_POINTS } from './config.js'
import { linux } from './metrics/linux.js'
import { network } from './metrics/network.js'
import { foldAddresses, historyScopeFor, scopeFor, temps } from './metrics/promql.js'
import { windows } from './metrics/windows.js'

export {
  escapeLabel,
  escapeRegex,
  foldAddresses,
  historyScopeFor,
  scopeFor,
  selector,
} from './metrics/promql.js'
export { VIRTUAL_IFTYPES } from './metrics/network.js'
export { PLATFORMS, isWslKernel, platformInfo, platformOf } from './metrics/platforms.js'

/**
 * A chart's query for `role` over time, or null when this machine's dialect
 * has no such role. See historyScopeFor for why this is not simply the
 * instant query with a range attached.
 */
export function rangeQueryFor(server, role) {
  const build = dialectFor(server.os)[role]
  return build ? foldAddresses(build(historyScopeFor(server))) : null
}

// In this order: fleetQuery unions the dialects in it, and the Add-server
// dialog and the fleet filters list them in it.
export const DIALECTS = { linux, windows, network }

export function dialectFor(os) {
  return DIALECTS[os] || DIALECTS.linux
}

/**
 * `q(role, ...args)`: the machine's dialect's query for one role, scoped to
 * it (scopeFor), or null when the dialect has no such role - which a batch
 * then leaves out.
 */
export function roleQueries(server) {
  const dialect = dialectFor(server.os)
  const filter = scopeFor(server)
  return (role, ...args) => (dialect[role] ? dialect[role](filter, ...args) : null)
}

/**
 * The hottest reading per part per server, for the fleet cards.
 *
 * Here rather than in the hook that uses it because of what went wrong when
 * it was written there: the same metric was selected by hand, without the
 * readings-only filter above, and one host's DIMM showed 46°C on its detail
 * page and 85°C on its card - the card had picked up "Thermal Sensor Critical
 * High Limit". Two places selecting one metric will drift, and the card is
 * exactly where a wrong number is believed without being checked.
 */
export function fleetTemperatures(job) {
  return `max by (server_id, kind) (${temps({ job, kind: ['=~', 'cpu|gpu|memory|ssd|hdd'] })})`
}

/**
 * Union the same role across every dialect that defines it.
 *
 * PromQL `or` unions vector operands, so one query returns a series per server
 * whatever it runs. That keeps the fleet grid at a fixed handful of queries
 * instead of a few per machine — the difference between 5 requests and 300 on
 * a 100-server fleet.
 */
export function fleetQuery(role, filter = {}) {
  const parts = Object.values(DIALECTS)
    .map((d) => d[role])
    .filter(Boolean)
    .map((build) => `(${build(filter)})`)
  return parts.length ? parts.join(' or ') : null
}

/** How many process groups (or services) the Top processes chart draws. */
export const TOP_PROCESSES = 8

/**
 * The Top processes chart's query for `role` (processCpu or processMemory):
 * the machine's heaviest TOP_PROCESSES groups over the range, drawn over it.
 *
 * Ranked by each group's peak across the range - `max_over_time` - so a job
 * that used every core for ten minutes at 03:00 is on the chart when the
 * question is "what was using the CPU at 03:00", however idle it was since.
 * The ranking is one subquery pinned to the end of the range (`@ end()`),
 * which Prometheus evaluates once for the whole request rather than at each
 * step; the chart's own series are then the full expression, kept only for
 * the groups that ranking named. One query per chart, one request for both
 * with the page's other charts.
 *
 * null for a dialect without the role (SNMP devices).
 */
export function topProcessesQuery(server, role, rangeMinutes, k = TOP_PROCESSES) {
  const expr = rangeQueryFor(server, role)
  if (!expr) return null
  const key = dialectFor(server.os).usageKey
  // The subquery's resolution: about the chart's own, never finer than the
  // 30s scrape - finer steps would re-read the same samples.
  const step = Math.max(30, Math.round((rangeMinutes * 60) / CHART_POINTS))
  return `${expr} and on (${key}) topk(${k}, max_over_time((${expr})[${rangeMinutes * 60}s:${step}s] @ end()))`
}

/** The panels a server's detail page shows, in reading order. */
export const DETAIL_PANELS = [
  { role: 'cpu', title: 'CPU utilization', unit: 'percent', color: '#3fd68b' },
  { role: 'memory', title: 'Memory utilization', unit: 'percent', color: '#5aa9ff' },
  { role: 'disk', title: 'Disk utilization', unit: 'percent', color: '#e7656e' },
  { role: 'diskIo', title: 'Disk I/O utilization', unit: 'percent', color: '#ffb454' },
  { role: 'diskRead', title: 'Disk read', unit: 'bytes/sec', color: '#7fdbca' },
  { role: 'diskWrite', title: 'Disk write', unit: 'bytes/sec', color: '#c792ea' },
  { role: 'netRx', title: 'Network RX', unit: 'bytes/sec', color: '#5aa9ff' },
  { role: 'netTx', title: 'Network TX', unit: 'bytes/sec', color: '#ffb454' },
  // What unidash-agent reports beyond throughput: how long each disk request
  // waits, how many are queued, and packets the network refused.
  { role: 'diskLatency', title: 'Disk latency (ms per request)', unit: 'count', color: '#ff8a5b' },
  { role: 'diskQueue', title: 'Disk queue (requests in flight)', unit: 'count', color: '#c792ea' },
  { role: 'netErrors', title: 'Network errors and drops (per second)', unit: 'count', color: '#e7656e' },
  // CPU time the machine lost rather than used, one line per kind: on Linux
  // steal (a VM's host withheld it), I/O wait, interrupts; on Windows DPC and
  // interrupt time. And how long tasks waited for a CPU (Linux PSI) - the
  // CPU's latency, which load and utilisation do not show.
  { role: 'cpuWait', title: 'CPU time lost (steal, I/O wait, interrupts)', unit: 'percent', color: '#ff8a5b' },
  { role: 'cpuPressure', title: 'CPU pressure (time tasks waited for a CPU)', unit: 'percent', color: '#e7656e' },
  // Windows only: per physical drive, under the volumes. Linux's disk charts
  // are per drive already (node_disk_* is per device).
  { role: 'physicalDiskBusy', title: 'Physical drives busy', unit: 'percent', color: '#ffb454' },
  { role: 'physicalDiskThroughput', title: 'Physical drives read + write', unit: 'bytes/sec', color: '#7fdbca' },
  // Three temperature charts, not two, and the split is by what the numbers
  // MEAN rather than by where the sensor sits. Memory runs far cooler and
  // fails far earlier than a processor - TEMPERATURE_THRESHOLDS warns at 70
  // for memory and 80 for a CPU - so a DIMM at 75 is a warning while a core
  // at 75 is unremarkable. Drawn together they share one scale, and the
  // memory line sits low and quiet underneath the CPU's while it is the one
  // in trouble. Its own chart is the only way that reads.
  { role: 'chipTemperatures', title: 'Processor temperatures', unit: 'celsius', color: '#ff8a5b' },
  { role: 'memoryTemperatures', title: 'Memory temperatures', unit: 'celsius', color: '#5aa9ff' },
  { role: 'driveTemperatures', title: 'Drive temperatures', unit: 'celsius', color: '#7fdbca' },
  { role: 'load', title: null, unit: 'count', color: '#e7656e' },
]
