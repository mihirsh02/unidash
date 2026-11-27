// ---------------------------------------------------------------------------
// Alert history: what fired, when, and for how long
// ---------------------------------------------------------------------------
// Prometheus records every alert its rules hold as the `ALERTS` series, one
// sample per evaluation while it holds, and keeps it as long as everything
// else (30 days here). So the history of a machine's alerts needs no store of
// its own: a range query over ALERTS, folded back into episodes.
//
// The query asks, per step, "was this alert firing at any moment in the step
// before this sample" (max_over_time over the step), not "was it firing at
// this instant". At a 30-day range a step is two hours, and sampling instants
// would miss every alert shorter than that - which is most of them. The cost
// is precision: an episode's start and end are known to within one step, and
// the panel says so.
//
// Pure, so the folding - gaps, still firing, several alerts, a severity that
// changes mid-episode - is tested without a network (tests/alert-history.test.js).
// ---------------------------------------------------------------------------

import { ALERT_SEVERITY_RANK } from './alertmanager.js'

/** The ranges the History panel offers, in minutes. */
export const HISTORY_RANGES = [
  { minutes: 24 * 60, label: '24h' },
  { minutes: 7 * 24 * 60, label: '7d' },
  { minutes: 30 * 24 * 60, label: '30d' },
]

/**
 * Samples across a range. More than a chart's 80: at 80 a month is a nine-hour
 * step, and "fired sometime on Tuesday" is not a history. 360 is a four-minute
 * step for a day and two hours for a month, well inside the API's 11 000.
 */
export const HISTORY_POINTS = 360

/** The step, in seconds, a range is asked at. */
export const historyStep = (rangeMinutes, points = HISTORY_POINTS) =>
  Math.max(60, Math.round((rangeMinutes * 60) / points))

/**
 * The PromQL for one server's history - or, with no id, the whole fleet's
 * (which the API confines to the caller's servers regardless).
 */
export function historyQuery(serverId, stepSeconds) {
  const selector = serverId ? `ALERTS{alertstate="firing",server_id="${serverId}"}` : 'ALERTS{alertstate="firing"}'
  return `max by (alertname, server_id, server_name, severity) (max_over_time(${selector}[${Math.round(stepSeconds)}s]))`
}

const rank = (severity) => ALERT_SEVERITY_RANK[severity] || 0

/**
 * Range rows (lib/prometheus.js normalizeRange: `[{ metric, points: [{t, v}] }]`,
 * t in ms) into episodes, newest first:
 *
 *   { alertname, serverId, serverName, severity, from, to, duration, firing }
 *
 * One alert on one server is one lane, whatever its other labels did: the
 * series splits when the severity or the server's name changes, and both are
 * the same incident. Consecutive samples (no more than a step and a half
 * apart) are one episode; a longer gap ends it. `from` is a step before the
 * first sample, since the sample says "firing at some point in the step
 * before"; `to` is the last sample, or null when that sample is the end of
 * the range - the alert is still firing. `duration` is in seconds, to `end`
 * when still firing. The severity is the worst the episode reached.
 *
 * @param step   the query's step, in seconds
 * @param start  the range's start, ms - no episode begins before it
 * @param end    the range's end, ms
 */
export function foldEpisodes(rows, { step, start = -Infinity, end }) {
  const stepMs = step * 1000
  const lanes = new Map()
  for (const { metric = {}, points = [] } of rows || []) {
    const key = `${metric.server_id || ''}|${metric.alertname || ''}`
    let lane = lanes.get(key)
    if (!lane) {
      lane = { alertname: metric.alertname || 'alert', serverId: metric.server_id || null, serverName: metric.server_name || null, at: new Map() }
      lanes.set(key, lane)
    }
    if (metric.server_name) lane.serverName = metric.server_name
    for (const p of points) {
      if (!(p.v > 0)) continue
      const held = lane.at.get(p.t)
      if (held == null || rank(metric.severity) > rank(held)) lane.at.set(p.t, metric.severity || '')
    }
  }

  const episodes = []
  for (const lane of lanes.values()) {
    const times = [...lane.at.keys()].sort((a, b) => a - b)
    let first = null
    let last = null
    let severity = ''
    const close = () => {
      if (first == null) return
      const firing = end != null && last >= end - stepMs * 1.5
      const from = Math.max(start, first - stepMs)
      const to = firing ? null : last
      episodes.push({
        alertname: lane.alertname,
        serverId: lane.serverId,
        serverName: lane.serverName,
        severity,
        from,
        to,
        duration: Math.max(0, ((to ?? end) - from) / 1000),
        firing,
      })
    }
    for (const t of times) {
      if (last != null && t - last > stepMs * 1.5) {
        close()
        first = null
        severity = ''
      }
      if (first == null) first = t
      last = t
      const s = lane.at.get(t)
      if (rank(s) > rank(severity) || !severity) severity = s
    }
    close()
  }
  return episodes.sort((a, b) => b.from - a.from || a.alertname.localeCompare(b.alertname))
}

/** Episodes per server id - the "how often" figure. */
export function countByServer(episodes) {
  const counts = new Map()
  for (const e of episodes) {
    if (!e.serverId) continue
    counts.set(e.serverId, (counts.get(e.serverId) || 0) + 1)
  }
  return counts
}

/**
 * The timeline strip's lanes: one per alertname, in the order the alerts
 * first fired, each bar as fractions of the range (0 at `start`, 1 at `end`).
 * A bar is never drawn narrower than `minWidth` of the strip, so a
 * five-minute blip on a month still shows.
 */
export function timelineLanes(episodes, { start, end, minWidth = 0.004 }) {
  const span = end - start
  if (!(span > 0)) return []
  const lanes = new Map()
  const ordered = [...episodes].sort((a, b) => a.from - b.from)
  for (const e of ordered) {
    let lane = lanes.get(e.alertname)
    if (!lane) {
      lane = { alertname: e.alertname, bars: [] }
      lanes.set(e.alertname, lane)
    }
    const x0 = Math.min(1, Math.max(0, (e.from - start) / span))
    const x1 = Math.min(1, Math.max(0, ((e.to ?? end) - start) / span))
    lane.bars.push({ x: x0, width: Math.max(minWidth, x1 - x0), severity: e.severity, episode: e })
  }
  return [...lanes.values()]
}
