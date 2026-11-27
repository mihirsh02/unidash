// ---------------------------------------------------------------------------
// Availability: how much of a window a server answered
// ---------------------------------------------------------------------------
// Read from unidash_up_by_server (prometheus/alert.rules.yml, the
// unidash-fleet group): one sample per active server every 30 seconds, 1 when
// it answered at any of its addresses and 0 when it answered at none. So over
// a window
//
//   availability = samples that said up / samples recorded
//   downtime     = samples that said down x 30s
//
// both from two sums Prometheus does over one series - rather than folding
// every address's `up` for thirty days on each refresh.
//
// What the figures do NOT count, said wherever they are shown:
//
//   * time the server was inactive or archived - nobody expects it on, so it
//     is not downtime, and the rule records nothing for it;
//   * time before the rule existed, or while Prometheus itself was down -
//     there is no sample either way. `coveredSeconds` is how much of the
//     window there IS a record for, so a server added on Friday reads
//     "99.9% of 3 days" rather than as a week it was not there for.
//
// 7 and 30 days, and no 90: Prometheus keeps 30 days of history
// (--storage.tsdb.retention.time in docker-compose.yml), so a 90-day figure
// would be a 30-day figure with a wrong name on it.
//
// Pure: the hook (hooks/useAvailability.js) asks, this module reads.
// ---------------------------------------------------------------------------

import { selector } from '../metrics.js'
import { parkedLast } from './fleet.js'
import { formatDuration } from './format.js'

const UP_SERIES = 'unidash_up_by_server'

/** The recording rule's interval: what one 0 sample is worth. */
export const UP_STEP_SECONDS = 30

export const WINDOWS = Object.freeze([
  { id: 'd7', label: '7 days', range: '7d', seconds: 7 * 86400 },
  { id: 'd30', label: '30 days', range: '30d', seconds: 30 * 86400 },
])

/** Said beside the figures, once. */
export const AVAILABILITY_NOTE =
  'Share of the time the server answered at any address, while it was active. Inactive time, and any time before these figures were first recorded, is left out. Prometheus keeps 30 days, so there is no 90-day figure.'

/**
 * The instant queries, two per window: `<window>_up` and `<window>_samples`,
 * per server. `serverId` narrows them to one machine; without it they cover
 * whatever the caller may see (the API confines every selector to it).
 */
export function availabilityQueries(serverId = null) {
  const series = selector(UP_SERIES, serverId ? { server_id: serverId } : {})
  const out = {}
  for (const w of WINDOWS) {
    out[`${w.id}_up`] = `sum by (server_id) (sum_over_time(${series}[${w.range}]))`
    out[`${w.id}_samples`] = `sum by (server_id) (count_over_time(${series}[${w.range}]))`
  }
  return out
}

/**
 * One window's figures from its two sums, or null with nothing recorded.
 * `{ fraction, percent, downSeconds, coveredSeconds, up, samples }`
 */
export function availabilityOf(up, samples) {
  if (!Number.isFinite(samples) || samples <= 0) return null
  const ups = Math.min(Math.max(Number.isFinite(up) ? up : 0, 0), samples)
  const fraction = ups / samples
  return {
    fraction,
    percent: fraction * 100,
    downSeconds: Math.round((samples - ups) * UP_STEP_SECONDS),
    coveredSeconds: samples * UP_STEP_SECONDS,
    up: ups,
    samples,
  }
}

/**
 * Several servers' windows as one: their samples added, so a machine
 * recorded for a week counts for more than one added yesterday. null when
 * none has a record.
 */
export function rollUp(list) {
  let up = 0
  let samples = 0
  for (const a of list) {
    if (!a) continue
    up += a.up
    samples += a.samples
  }
  return availabilityOf(up, samples)
}

/** `{ server_id -> { d7, d30 } }` from the batch's rows (normalizeInstant). */
export function foldAvailability(rowsOf) {
  const byServer = {}
  for (const w of WINDOWS) {
    const up = new Map((rowsOf(`${w.id}_up`) || []).map((r) => [r.metric.server_id, r.value]))
    for (const row of rowsOf(`${w.id}_samples`) || []) {
      const id = row.metric.server_id
      if (!id) continue
      ;(byServer[id] ??= {})[w.id] = availabilityOf(up.get(id) ?? 0, row.value)
    }
  }
  return byServer
}

/**
 * "99.4%": cut to one decimal, not rounded, so a server that was down at all
 * never reads 100% - the same rule as the weekly digest (backend/app/digest.py).
 */
export function formatPercent(percent) {
  if (percent == null || !Number.isFinite(percent)) return '—'
  if (percent >= 100) return '100%'
  return `${(Math.floor(percent * 10) / 10).toFixed(1)}%`
}

/** "down 1h 2m", "never down", or for under a minute "down 30s". */
export function downtimeText(a) {
  if (!a) return ''
  if (a.downSeconds <= 0) return 'never down'
  return `down ${formatDuration(a.downSeconds)}`
}

/** "99.4%, down 1h 2m" - the one-line form. */
export function availabilityText(a) {
  if (!a) return 'No record'
  return `${formatPercent(a.percent)}, ${downtimeText(a)}`
}

/**
 * "of 3d 4h" when the record covers noticeably less than the window - a
 * server added since, or figures that have only been recorded for a while -
 * and '' when it covers (nearly) all of it.
 */
export function coverageText(a, windowSeconds) {
  if (!a || a.coveredSeconds >= windowSeconds * 0.98) return ''
  return `of ${formatDuration(a.coveredSeconds)} recorded`
}

/** 'ok' / 'warn' / 'crit' for a figure, as the rest of the page colours. */
export function availabilityLevel(a) {
  if (!a) return null
  if (a.percent >= 99.9) return 'ok'
  if (a.percent >= 99) return 'warn'
  return 'crit'
}

/**
 * Machines by domain, worst first within each: the order a reader goes
 * through them in - which domain had the bad week, then which machine in it.
 * An inactive machine goes under its domain's active ones whatever its
 * figures, as it does in every list on the overview (parkedLast).
 * Returns `[{ key, name, servers, total }]`, the domains by name and the
 * unfiled machines last.
 */
export function groupAvailability(servers, domains, byServer, { keepOrder = false } = {}) {
  // `keepOrder`: the groups in the order `domains` lists them (the network
  // side's kinds of device, switches first), not by name.
  const order = (key) => {
    const i = domains.findIndex((d) => d.id === key)
    return i < 0 ? domains.length : i
  }
  const names = new Map(domains.map((d) => [d.id, d.name]))
  const groups = new Map()
  for (const s of servers) {
    const key = s.domain && names.has(s.domain) ? s.domain : ''
    if (!groups.has(key)) groups.set(key, { key, name: key ? names.get(key) : 'No domain', servers: [] })
    groups.get(key).servers.push(s)
  }
  const worst = (s) => byServer[s.id]?.d7?.percent ?? Infinity
  return [...groups.values()]
    .map((g) => ({
      ...g,
      servers: parkedLast([...g.servers].sort((a, b) => worst(a) - worst(b) || a.name.localeCompare(b.name))),
      total: Object.fromEntries(WINDOWS.map((w) => [w.id, rollUp(g.servers.map((s) => byServer[s.id]?.[w.id]))])),
    }))
    .sort((a, b) => (a.key === '') - (b.key === '') || (keepOrder ? order(a.key) - order(b.key) : a.name.localeCompare(b.name)))
}

// --- The monthly report --------------------------------------------------
// A calendar month's figures come from the API (backend/app/monthly.py), in
// the server's zone; the view only needs to offer a month to ask about. The
// workbook is lib/workbook/monthlyReport.js.

const monthText = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`

/** "2026-08": the calendar month before the one `now` is in - the picker's default. */
export function previousMonth(now = new Date()) {
  return monthText(new Date(now.getFullYear(), now.getMonth() - 1, 1))
}

/** "2026-09": the month `now` is in - the latest the picker offers, reported so far. */
export function thisMonth(now = new Date()) {
  return monthText(now)
}
