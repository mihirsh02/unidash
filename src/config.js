// ---------------------------------------------------------------------------
// UniDash configuration
// ---------------------------------------------------------------------------
// Architecture (Requirements_Architecture.md):
//
//   Web Dashboard ──► Prometheus ──► Exporters on every server
//         │                           ├─ Node Exporter    :9100  (Linux)
//         │                           ├─ Windows Exporter :9182  (Windows)
//         │                           └─ snmp-exporter (in the stack) ──► SNMP :161 (network)
//         │
//         └────────► UniDash API ──► prometheus/targets/servers.json (file_sd)
//
// There is no hardcoded server list. The fleet is whatever the UniDash API
// holds, and that same list is handed to Prometheus as a file_sd document, so
// adding a server in the UI actually starts scraping it.
//
// Both back ends are reached through same-origin paths that Vite proxies, so
// the browser never makes a cross-origin request and Prometheus needs no
// --web.enable-cors. Override the upstreams with VITE_PROM_URL / VITE_API_URL.
// ---------------------------------------------------------------------------

/** UniDash inventory API (proxied to VITE_API_URL). */
export const API_PATH = '/api'

/**
 * Alertmanager (proxied to VITE_ALERTMANAGER_URL).
 *
 * Read-only, and separate from Prometheus on purpose: Prometheus knows which
 * rules are breaching right now, Alertmanager knows what has been firing long
 * enough to tell someone about, what is grouped with what, and what has been
 * silenced. The dashboard shows the second thing because that is what survives
 * a closed browser tab.
 */
export const ALERTMANAGER_PATH = '/alertmanager'

/** The scrape job the backend writes its file_sd targets under. */
export const FLEET_JOB = 'unidash'

/**
 * Every job whose `up` is a fleet machine's, as a regex for `job=~`: the
 * exporters' job, and network devices scraped through snmp-exporter
 * (prometheus.yml unidash_snmp). Each inventory row is in exactly one of
 * them, with the same target labels, so "is this machine up" is asked of
 * both; ServerDown and unidash_active in alert.rules.yml read the same pair.
 */
export const FLEET_UP_JOBS = 'unidash|unidash_snmp'

// ---------------------------------------------------------------------------
// Services worth alerting on
// ---------------------------------------------------------------------------
// Windows reports "Automatic" for both true auto-start services and the
// trigger-start / delayed-start ones, so a raw "automatic but not running"
// query flags a pile of services that are stopped by design: Delivery
// Optimization wakes for downloads, Software Protection for licensing checks,
// the browser updaters on a schedule. Left unfiltered the panel showed ten
// false alarms per host, which is the fastest way to make a panel unread.
//
// This is the tuning knob, not a fact about Windows: add the services you do
// not care about, remove any you do. Prometheus anchors regexes, so each entry
// must match a whole service name.
export const SERVICE_IGNORE = [
  // Trigger-start Windows services: stopped is their normal resting state.
  'DoSvc',
  'MapsBroker',
  'StiSvc',
  'WbioSrvc',
  'sppsvc',
  'gpsvc',
  'BITS',
  'InventorySvc',
  'WaaSMedicSvc',
  // Third-party updaters, which run on their own schedule.
  'edgeupdate.*',
  'MicrosoftEdgeElevationService',
  'GoogleUpdater.*',
  'brave.*',
  // Per-user service instances - Windows appends a session id, so they come
  // and go with logons and can never be "always running".
  '.*_[0-9a-f]{4,}',
]

/** Thresholds that colour the fleet grid and the stat cards. */
export const THRESHOLDS = {
  cpu: { warn: 80, crit: 95 },
  memory: { warn: 80, crit: 95 },
  disk: { warn: 85, crit: 95 },
}

/**
 * The parts a host may report a temperature for, in the order people ask.
 * Shared by the fleet cards and the detail page's panel so they agree.
 */
export const TEMPERATURE_KINDS = [
  { id: 'cpu', label: 'CPU' },
  { id: 'gpu', label: 'GPU' },
  { id: 'memory', label: 'Memory' },
  { id: 'ssd', label: 'SSD' },
  { id: 'hdd', label: 'HDD' },
]

/**
 * Temperature thresholds, in °C, per kind of part (keyed by TEMPERATURE_KINDS
 * ids). Different parts have different comfort zones - a CPU runs happily at
 * a temperature that would be a dying spinning disk - so one number could
 * not colour them all.
 *
 * These are conservative, general-purpose figures: CPUs and GPUs throttle
 * around 95-100°C, NVMe drives around 70-80°C, and spinning disks are rated
 * to 55-60°C. Tune per fleet.
 */
export const TEMPERATURE_THRESHOLDS = {
  cpu: { warn: 80, crit: 90 },
  gpu: { warn: 83, crit: 92 },
  memory: { warn: 70, crit: 85 },
  ssd: { warn: 60, crit: 70 },
  hdd: { warn: 50, crit: 60 },
}

export const TIME_RANGES = [
  { label: '15 minutes', minutes: 15 },
  { label: '1 hour', minutes: 60 },
  { label: '3 hours', minutes: 180 },
  { label: '6 hours', minutes: 360 },
  { label: '12 hours', minutes: 720 },
  { label: '24 hours', minutes: 1440 },
  // Prometheus keeps 30 days (--storage.tsdb.retention.time=30d).
  { label: 'A week', minutes: 7 * 1440 },
  { label: '30 days', minutes: 30 * 1440 },
]

export const REFRESH_INTERVALS = [
  { label: 'Off', ms: 0 },
  { label: '5s', ms: 5000 },
  { label: '15s', ms: 15000 },
  { label: '30s', ms: 30000 },
  { label: '60s', ms: 60000 },
]

/** How the server list can be ordered. */
export const SORT_OPTIONS = [
  { id: 'status', label: 'Status (down first)' },
  { id: 'name', label: 'Name' },
  { id: 'address', label: 'IP address' },
  { id: 'cpu', label: 'CPU load' },
  { id: 'memory', label: 'Memory load' },
  { id: 'disk', label: 'Disk usage' },
]

/**
 * How the network side's device list can be ordered: by what its columns
 * hold (lib/side.js deviceHeading) - the ports, the CPU or the ports down,
 * the memory or the uptime - in the columns' order. No disk: a device has
 * no disk cell, and ordering by one left the list as it was. Worst first, as
 * every metric order is (lib/fleet.js sortServers), which for the ports up
 * and for an uptime is the smallest; the labels say so. The ports up are
 * ordered by their share of the enabled ports, as the cell's arc draws them:
 * a firewall with all 8 up is not worse off than a switch with 40 of 48.
 */
export const NETWORK_SORT_OPTIONS = [
  { id: 'status', label: 'Status (down first)' },
  { id: 'name', label: 'Name' },
  { id: 'address', label: 'IP address' },
  { id: 'portsUp', label: 'Ports up (lowest share first)' },
  { id: 'cpu', label: 'CPU load' },
  { id: 'portsDown', label: 'Ports down (most first)' },
  { id: 'memory', label: 'Memory load' },
  { id: 'uptime', label: 'Uptime (shortest first)' },
]

/** How the server list can be grouped. */
export const GROUP_OPTIONS = [
  { id: 'none', label: 'No grouping' },
  { id: 'os', label: 'Operating system' },
  { id: 'status', label: 'Status' },
  { id: 'domain', label: 'Domain' },
]

// ---------------------------------------------------------------------------
// Guards for the view preferences restored from storage
// ---------------------------------------------------------------------------
// A stored value can outlive the option that produced it — an older build, or
// a hand-edited entry. Vetting it against the list the control actually offers
// means a stale value falls back to the default instead of leaving a <select>
// showing nothing.
//
// Membership, not truthiness: "Off" is a real refresh choice worth 0.
const isOneOf = (options, key) => (value) => options.some((o) => o[key] === value)

export const isSortOption = isOneOf(SORT_OPTIONS, 'id')
export const isNetworkSortOption = isOneOf(NETWORK_SORT_OPTIONS, 'id')
export const isGroupOption = isOneOf(GROUP_OPTIONS, 'id')
export const isRangeMinutes = isOneOf(TIME_RANGES, 'minutes')
export const isRefreshMs = isOneOf(REFRESH_INTERVALS, 'ms')

export const DEFAULT_RANGE_MINUTES = 60
export const DEFAULT_REFRESH_MS = 15000

// Samples requested per range query. Prometheus caps a series at 11k points;
// 80 keeps the SVG light and the step readable at every range - a chart is
// about 190px wide, so more points than that draw on top of each other - and
// is a third fewer bytes per chart than 120 was.
export const CHART_POINTS = 80
