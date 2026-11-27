// ---------------------------------------------------------------------------
// Fleet list ordering, grouping and filtering
// ---------------------------------------------------------------------------
// Pure functions over the joined fleet rows, kept out of the components so the
// list behaviour can be reasoned about (and tested) on its own.
// ---------------------------------------------------------------------------

// With its extension, so the module also loads under plain Node for tests/.
import { DIALECTS, PLATFORMS } from '../metrics.js'
import { formatDateTime, formatRelative } from './format.js'

// ---------------------------------------------------------------------------
// The server lifecycle, in one table
// ---------------------------------------------------------------------------
// A server's `state` decides how it is treated everywhere: whether it is in
// the ordinary views at all, whether its scrape status is an alarm, where it
// sorts, what its chip says. Those answers live here, once, so adding a state
// is a row in this table rather than a string comparison in eight files.
//
//   label   the chip and banner text; null for active, which needs no chip
//   rank    sort order: the fleet proper first, then what is parked, then
//           what has left
//   hidden  out of every ordinary view; reachable only through its own view
//           in the rail (Archived, Trash). The backend also stops scraping
//           these - see `scraped` in backend/app/models.py.
export const SERVER_STATES = {
  active: { label: null, rank: 0, hidden: false },
  pending: { label: 'Pending approval', rank: 1, hidden: false },
  inactive: { label: 'Inactive', rank: 2, hidden: false },
  archived: { label: 'Archived', rank: 3, hidden: true },
  trashed: { label: 'In trash', rank: 4, hidden: true },
}

/** What the scrape status is called on chips, cards and menus. */
export const STATUS_TEXT = { up: 'Healthy', down: 'Unreachable', unknown: 'Awaiting scrape' }

const stateOf = (s) => SERVER_STATES[s.state] || SERVER_STATES.active

/**
 * Has Prometheus never answered this page at all?
 *
 * True only when the fleet metrics AND the scrape targets are both failing
 * and neither has ever succeeded (`at` is when a fetch last answered, null
 * until one has). A server with no readings then is not "awaiting its first
 * scrape" - that phrase sends somebody to the exporter on the machine - but
 * behind a Prometheus that is down or restarting. Once either has answered,
 * a later failure is a stale page, which the line under the header already
 * reports, and the cards keep the last readings they had.
 */
export function prometheusSilent({ metricsError, metricsAt, targetsError, targetsAt }) {
  return Boolean(metricsError && targetsError && metricsAt == null && targetsAt == null)
}

/** What a server's status chip says: STATUS_TEXT, unless Prometheus is silent. */
export const PROM_SILENT_TEXT = 'Prometheus not answering'
export const statusText = (server) =>
  server.status === 'unknown' && server.promSilent ? PROM_SILENT_TEXT : STATUS_TEXT[server.status]

/** Anything but active: switched off, awaiting approval, or gone. */
export const isParked = (s) => stateOf(s) !== SERVER_STATES.active

/** Out of the fleet proper: archived or trashed. Callers use liveFleet. */
const isHidden = (s) => stateOf(s).hidden

/** The chip text for a parked server, or null for an active one. */
export const stateLabel = (s) => stateOf(s).label

/** Is this rail filter one of the hidden states' own views? */
export const isStateView = (filter) => Boolean(SERVER_STATES[filter]?.hidden)

/** What a status or state key is called, for the active-filter chip. */
export const filterLabel = (key) => STATUS_TEXT[key] || SERVER_STATES[key]?.label || key

/**
 * The table's "Last known" column: when this machine was last actually there.
 *
 *   up        Active - it is answering now
 *   down      how long ago it last answered, with the moment in the tooltip;
 *             "Never" when nothing in the lookback (7 days) ever answered
 *   unknown   Never for a machine that has not been scraped yet; a dash for
 *             one that is not scraped at all (archived, trashed) or when it
 *             is Prometheus that is silent, where "never" would be a guess
 *
 * The same moment the card phrases as "Last known · 3h ago", in the same
 * words formatRelative gives everything else on the page. `now` in ms, like
 * the refresh clock; `server.lastSeen` in seconds, like Prometheus.
 *
 * Returns `{ text, title }`: the cell, and the tooltip that says exactly when.
 */
export function lastKnown(server, now) {
  if (server.status === 'up') return { text: 'Active', title: 'Answering now' }
  if (server.status === 'down') {
    if (server.lastSeen != null) {
      return {
        text: formatRelative(now / 1000 - server.lastSeen),
        title: `Last answered ${formatDateTime(server.lastSeen * 1000)}`,
      }
    }
    if (server.lastSeenPending) return { text: '…', title: 'Looking up when this host last answered' }
    return { text: 'Never', title: 'No answer from this host in the last 7 days' }
  }
  if (server.promSilent) return { text: '—', title: PROM_SILENT_TEXT }
  if (server.state === 'archived' || server.state === 'trashed') return { text: '—', title: 'Not scraped' }
  return { text: 'Never', title: 'Not scraped yet' }
}

/** The fleet as every ordinary view sees it: nothing archived or in the trash. */
export function liveFleet(fleet) {
  return fleet.filter((s) => !isHidden(s))
}

/** Worst state first — this ordering is what "status" sorting means. */
const STATUS_RANK = { down: 0, unknown: 1, up: 2 }

/**
 * Free-text filter across the fields someone would actually type: display
 * name, every address, the host:port instance, the OS, and the domain.
 *
 * The domain is matched by its display name as well as its id, because the
 * name is the only form of it anyone sees.
 */
export function filterServers(fleet, query, domains = []) {
  const q = query.trim().toLowerCase()
  if (!q) return fleet
  const domainName = new Map(domains.map((d) => [d.id, d.name]))
  return fleet.filter((s) =>
    [
      s.name,
      s.address,
      ...(s.addresses || []),
      s.instance,
      s.os,
      s.domain,
      domainName.get(s.domain),
    ].some((field) => String(field || '').toLowerCase().includes(q))
  )
}

/**
 * Restrict to one domain, as picked from the top bar.
 *
 * 'all' is the neutral value, matching the status filter. 'none' is a real
 * choice rather than an absence of one: "which machines has nobody filed yet"
 * is the question you ask right after creating a domain.
 */
export function filterByDomain(fleet, domain) {
  if (domain === 'all') return fleet
  if (domain === 'none') return fleet.filter((s) => !s.domain)
  return fleet.filter((s) => s.domain === domain)
}

/** Restrict to servers that need attention. */
export function filterUnhealthy(fleet, only) {
  return only ? fleet.filter((s) => s.status !== 'up') : fleet
}

/**
 * Restrict to a single status or state, as picked from the rail's Fleet
 * status rollup.
 *
 * 'all' is the neutral value rather than null, so the caller holds one piece
 * of state instead of a status plus an "is it on" flag. A lifecycle state
 * (inactive, pending, archived, trashed) is accepted alongside the scrape
 * statuses: from the reader's side the rail asks one question - "show me the
 * machines that are like this" - and which field answers it is a detail. The
 * hidden states' views show only them; every other view starts by leaving
 * them out.
 */
export function filterByStatus(fleet, status) {
  if (SERVER_STATES[status]) return fleet.filter((s) => s.state === status)
  const live = liveFleet(fleet)
  if (status === 'all') return live
  return live.filter((s) => s.status === status && !isParked(s))
}

/**
 * Sort by the chosen key.
 *
 * Two rules that make the list useful rather than merely ordered:
 *  - Metric sorts are descending (worst first) — you look for the hot machine,
 *    not the idle one.
 *  - A server with no value for the metric sorts last rather than as zero,
 *    so an unscraped host does not masquerade as the healthiest.
 *
 * And whatever the order within them, parked machines go after the fleet
 * proper (see SERVER_STATES.rank): an inactive spare that reads "down" must
 * not sit at the top of a list ordered worst-first, and it is not what anyone
 * sorting by CPU or name is looking for either.
 *
 * The network side's device list adds its own columns' orders (config.js
 * NETWORK_SORT_OPTIONS): the ports up as a share of the enabled ones, the
 * ports down, the uptime. Worst first there too, so the smallest share and
 * the shortest uptime lead; the server side never offers them.
 */
export function sortServers(fleet, sortBy) {
  const rows = [...fleet]
  const byState = (a, b) => stateOf(a).rank - stateOf(b).rank
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })

  switch (sortBy) {
    case 'name':
      return rows.sort((a, b) => byState(a, b) || byName(a, b))

    case 'address':
      return rows.sort((a, b) => byState(a, b) || compareAddresses(a.address, b.address))

    case 'cpu':
    case 'memory':
    case 'disk':
      return rows.sort((a, b) => byState(a, b) || byMetricDesc(a[sortBy], b[sortBy]))

    case 'portsUp':
      return rows.sort((a, b) => byState(a, b) || byMetricAsc(portsUpShare(a), portsUpShare(b)))

    case 'portsDown':
      return rows.sort((a, b) => byState(a, b) || byMetricDesc(portsDownOf(a), portsDownOf(b)))

    case 'uptime':
      return rows.sort((a, b) => byState(a, b) || byMetricAsc(a.uptime, b.uptime))

    case 'status':
    default:
      return rows.sort(
        (a, b) =>
          byState(a, b) || (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9) || byName(a, b)
      )
  }
}

/**
 * A panel's rows with the parked machines' after the fleet proper's.
 *
 * sortServers' rule, for every other list on the overview that names a
 * machine per row - its targets, its services, its updates, its ports, its
 * readings. The panel orders its rows its own way first; this keeps that
 * order among the active machines' rows and among the parked ones', and puts
 * the second group under the first (by SERVER_STATES.rank, as the grid does).
 * An inactive spare's lost link is still listed, just not above a live
 * switch's.
 *
 * `serverOf(row)` finds the row's machine - the row itself when it is one. A
 * row whose machine is not found counts as active: nothing is moved down on
 * a guess. Returns a new array; the input is left alone.
 */
export function parkedLast(rows, serverOf = (row) => row) {
  const rank = rows.map((row) => {
    const server = serverOf(row)
    return server ? stateOf(server).rank : 0
  })
  return rows
    .map((_, i) => i)
    .sort((a, b) => rank[a] - rank[b] || a - b)
    .map((i) => rows[i])
}

function byMetricDesc(a, b) {
  const aMissing = a == null || !Number.isFinite(a)
  const bMissing = b == null || !Number.isFinite(b)
  if (aMissing && bMissing) return 0
  if (aMissing) return 1
  if (bMissing) return -1
  return b - a
}

/** byMetricDesc the other way up: smallest first, and still missing last. */
function byMetricAsc(a, b) {
  const neg = (v) => (v == null || !Number.isFinite(v) ? null : -v)
  return byMetricDesc(neg(a), neg(b))
}

// A device's ports down and ports-up share, counted as its card counts them
// (fleetOverview/figures.jsx NetworkRings): no down series beside an up one
// is none down, and a device reporting neither has no value to sort by.
const portsDownOf = (s) => s.interfacesDown ?? (s.interfacesUp != null ? 0 : null)
function portsUpShare(s) {
  const down = portsDownOf(s)
  const enabled = s.interfacesUp != null ? s.interfacesUp + down : null
  return enabled ? s.interfacesUp / enabled : null
}

/**
 * Order IPv4 addresses numerically, so .2 precedes .10. A plain string sort
 * puts 10.0.0.10 before 10.0.0.2, which looks broken in a server list.
 * Hostnames fall back to a locale compare and sort after addresses.
 */
function compareAddresses(a, b) {
  const octets = (s) => {
    const parts = String(s).split('.')
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return null
    return parts.map(Number)
  }
  const oa = octets(a)
  const ob = octets(b)
  if (oa && ob) {
    for (let i = 0; i < 4; i += 1) {
      if (oa[i] !== ob[i]) return oa[i] - ob[i]
    }
    return 0
  }
  if (oa) return -1
  if (ob) return 1
  return String(a).localeCompare(String(b))
}

/**
 * Split into display groups. Returns `[{ key, label, servers }]` already in
 * the right order; `none` yields a single unlabelled group so callers can
 * render one code path either way.
 */
export function groupServers(fleet, groupBy, domains = []) {
  if (groupBy === 'domain') {
    // Domain order comes from the store (alphabetical by name), so the
    // headings do not reshuffle as machines move between them. Unassigned
    // sits last and is only shown when it has members - an "Unassigned"
    // heading over an empty list is noise.
    const groups = domains.map((d) => ({
      key: d.id,
      label: d.name,
      servers: fleet.filter((s) => s.domain === d.id),
    }))
    const known = new Set(domains.map((d) => d.id))
    // A server pointing at a domain that no longer exists would otherwise
    // vanish from a grouped view entirely; it lands in Unassigned, which is
    // what it effectively is.
    groups.push({
      key: 'none',
      label: 'No domain',
      servers: fleet.filter((s) => !s.domain || !known.has(s.domain)),
    })
    const shown = groups.filter((g) => g.servers.length)
    // One group is no grouping: an account granted a single domain is given
    // only that domain, and a heading over the whole wall tells it nothing.
    if (shown.length === 1) return [{ ...shown[0], label: null }]
    return shown
  }

  if (groupBy === 'os') {
    // WSL is Linux to the queries but its own kind of machine to a person
    // reading the wall, so it gets its own group straight after Linux.
    const groups = []
    for (const os of Object.keys(DIALECTS)) {
      groups.push({
        key: os,
        label: DIALECTS[os]?.label || os,
        servers: fleet.filter((s) => s.os === os && !(os === 'linux' && s.platform === 'wsl')),
      })
      if (os === 'linux') {
        groups.push({ key: 'wsl', label: PLATFORMS.wsl.label, servers: fleet.filter((s) => s.platform === 'wsl') })
      }
    }
    return groups.filter((g) => g.servers.length)
  }

  if (groupBy === 'status') {
    return ['down', 'unknown', 'up']
      .map((status) => ({
        key: status,
        label: status === 'unknown' ? 'Awaiting first scrape' : STATUS_TEXT[status],
        servers: fleet.filter((s) => s.status === status),
      }))
      .filter((g) => g.servers.length)
  }

  return [{ key: 'all', label: null, servers: fleet }]
}

/**
 * Count by status and state, for the rail and the Servers header.
 *
 * Only active machines are tallied as up/down/unknown: a parked machine's
 * scrape status is not an alarm, so counting a switched-off spare as
 * "unreachable" would turn the rail red over a non-event. Each state gets
 * its own count instead. `live` is the fleet proper - everything that is not
 * hidden - which is what "N servers monitored" means. One pass.
 */
export function fleetSummary(fleet) {
  const summary = { up: 0, down: 0, unknown: 0, total: 0, live: 0 }
  for (const state of Object.keys(SERVER_STATES)) summary[state] = 0
  for (const s of fleet) {
    const state = SERVER_STATES[s.state] ? s.state : 'active'
    summary[state] += 1
    if (!SERVER_STATES[state].hidden) summary.live += 1
    if (state === 'active') {
      summary[s.status] = (summary[s.status] || 0) + 1
      summary.total += 1
    }
  }
  return summary
}

/**
 * Group instant-query rows by the server they belong to.
 *
 * Panels that read a per-item metric (one series per pending update, one per
 * failed unit) all need the same first step: fold the flat vector into "what
 * does each machine have". Returns a Map of server_id -> array of metric
 * label sets, because the labels are the payload — the value of an info
 * series is always 1.
 *
 * By `server_id`, not `instance`: a machine with two addresses reports the
 * same pending updates at whichever one is up, and they belong to the one
 * machine.
 */
export function groupByServer(rows) {
  const hosts = new Map()
  for (const row of rows) {
    const id = row?.metric?.server_id || 'unknown'
    const list = hosts.get(id) || []
    list.push(row.metric)
    hosts.set(id, list)
  }
  return hosts
}

/**
 * One value per server from an instant vector, as a Map of server_id -> value.
 * Where a server answers at two addresses at once the larger value is kept,
 * which is right for counts and timestamps alike.
 */
export function valueByServer(rows) {
  const out = new Map()
  for (const row of rows) {
    const id = row?.metric?.server_id
    if (!id) continue
    out.set(id, out.has(id) ? Math.max(out.get(id), row.value) : row.value)
  }
  return out
}

/**
 * Order the running-services list by a chosen column.
 *
 * `sort` is `{ key: 'name' | 'cpu' | 'memory', dir: 'asc' | 'desc' }`.
 *
 * The rule worth knowing: a service with no figure for the chosen column
 * sorts LAST in both directions. Ascending by CPU would otherwise open with
 * every unmeasured row - the least interesting thing the list holds - and
 * bury the actual zeroes, which are the ones the reader asked to see.
 *
 * Ties fall through to memory (a service idle right now can still be the one
 * eating the machine) and then to the name, so the order is stable across
 * refreshes instead of shuffling on every tick.
 */
export function sortServiceUsage(list, { key = 'cpu', dir = 'desc' } = {}) {
  const flip = dir === 'asc' ? 1 : -1
  const byName = (a, b) => a.label.localeCompare(b.label)
  return [...list].sort((a, b) => {
    if (key === 'name') return byName(a, b) * flip

    const field = key === 'memory' ? 'memory' : 'cpu'
    if (a[field] == null && b[field] == null) return byName(a, b)
    if (a[field] == null) return 1
    if (b[field] == null) return -1

    const by = a[field] - b[field]
    if (by !== 0) return by * flip
    if (field === 'cpu') {
      const tie = (a.memory ?? -1) - (b.memory ?? -1)
      if (tie !== 0) return tie * flip
    }
    return byName(a, b)
  })
}
