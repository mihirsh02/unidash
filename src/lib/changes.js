// ---------------------------------------------------------------------------
// What changed since the reader last looked
// ---------------------------------------------------------------------------
// The strip above the overview's board (components/ChangesStrip.jsx) says what
// happened while nobody was watching: machines that went down or came back,
// alerts that started or resolved, machines added or taken out. Everything
// else on the page is "now"; this is the one place that is "since".
//
// Pure functions here - the window, the queries and the folding of their
// answers into events - so every rule can be tested without a Prometheus.
// hooks/useChanges.js asks the questions and hands the answers in.
//
// An event is { kind, serverId, name, at, count, link }:
//
//   kind     down | up | alerting | resolved | added | removed
//   at       when, in ms
//   count    how many times it happened in the window (a flapping machine is
//            one chip, not ten); 1 for added and removed
//   link     false for a machine the inventory no longer holds - there is no
//            page to open
//   alert    the rule's name, for alerting and resolved
// ---------------------------------------------------------------------------

import { FLEET_UP_JOBS } from '../config.js'
import { escapeLabel, escapeRegex } from '../metrics.js'
import { isParked } from './fleet.js'

const MINUTE = 60
const HOUR = 3600
const DAY = 86400

/** The step every question here is asked at, in seconds: `up` is scraped
 *  every 30s and the rules are evaluated as often, so a minute resolves
 *  anything a person would call "went down" without asking for every scrape. */
export const STEP = MINUTE

/** The shortest window, and the longest: a reader who has not looked for a
 *  week is not helped by a week of chips, and a range of a day at a minute's
 *  step is already 1440 points a series. */
export const MIN_WINDOW = HOUR
const MAX_WINDOW = DAY

/** At most this many chips; the rest are counted, not drawn. */
export const MAX_EVENTS = 20

// The fleet's scrape job, as a regex matcher rather than an equality: a job
// list ("unidash|unidash_snmp") widens it without touching the queries below.
// The fleet's jobs as a regex: servers and network devices both.
const JOB = `job=~"${FLEET_UP_JOBS}"`
const UP = `up{${JOB}}`
const UP_BY_SERVER = `max by (server_id) (${UP})`

// Alerts that only restate a down/up event: the chip for the machine already
// says it, and "ServerDown on vx-db" beside "vx-db down" is the same news twice.
const RESTATES_UP = new Set(['ServerDown'])

/**
 * Where the window starts, in unix seconds, for a window ending at `end`.
 *
 * The last hour, or since the reader last looked if that was longer ago -
 * whichever reaches further back - and never more than a day. "Last looked" is
 * the later of the last visit to the overview and the last Dismiss: after a
 * Dismiss the window is the last hour again, and the events before the
 * dismissal are filtered out by foldChanges rather than by the window.
 *
 * Aligned to the minute, like `end`, so the range query's points and the
 * subqueries' land on the same instants.
 *
 * @param end         unix seconds, minute-aligned
 * @param visitMs     when this browser last had the overview open, or null
 * @param dismissedMs when the reader last pressed Dismiss, or null
 */
export function windowStart(end, visitMs = null, dismissedMs = null) {
  const looked = Math.max(Number(visitMs) || 0, Number(dismissedMs) || 0) / 1000
  let since = end - MIN_WINDOW
  if (looked > 0 && looked < since) since = Math.floor(looked / MINUTE) * MINUTE
  return Math.max(end - MAX_WINDOW, since)
}

/** How many times each machine's `up` changed in the window - the filter for
 *  which ones the range query needs to ask about at all. */
export const flapsQuery = (minutes) => `changes(${UP_BY_SERVER}[${minutes}m:1m])`

/** When each machine was last scraped in the window, with the name
 *  Prometheus knew it by - for machines that have since left the inventory. */
export const seenQuery = (minutes) =>
  `max by (server_id, server_name) (max_over_time(timestamp(${UP})[${minutes}m:1m]))`

/**
 * `up` over the window for the machines whose `up` changed in it, or null for
 * none. Asked only for those because a day of a quiet fleet at a minute's
 * step is 1440 points per machine that say nothing.
 */
export function upRangeQuery(ids) {
  if (!ids.length) return null
  const alternation = [...ids].sort().map((id) => escapeLabel(escapeRegex(id))).join('|')
  return `max by (server_id) (up{${JOB}, server_id=~"${alternation}"})`
}

/** Every firing alert that names a machine, over the window. */
export const ALERTS_RANGE = 'max by (server_id, alertname) (ALERTS{alertstate="firing", server_id!=""})'

/** The ids whose `up` changed at least once, from flapsQuery's rows. */
export const changedIds = (rows) =>
  rows.filter((r) => r.metric?.server_id && r.value > 0).map((r) => r.metric.server_id)

const byTime = (a, b) => a.t - b.t
const createdMs = (server) => {
  const at = Date.parse(server?.created_at || '')
  return Number.isFinite(at) ? at : null
}

/**
 * Down and up events from `up` over the window: one per machine, its latest
 * change, with how many changes there were.
 *
 * Parked machines are left out: an inactive laptop coming and going is what
 * inactive means, and a pending one is not in the fleet yet. So is a machine
 * the inventory does not hold - that is a removal (foldRemoved), not an outage.
 *
 * A machine added in the window whose first scrapes failed and then answered
 * did not "come back": it arrived, and the added chip says so. Its first
 * success is skipped; a later fall and recovery are real.
 *
 * @param rows  normalizeRange rows: [{ metric: { server_id }, points: [{ t, v }] }]
 * @param byId  the inventory, keyed on id
 */
export function foldUp(rows, byId, sinceMs) {
  const events = []
  for (const row of rows) {
    const id = row.metric?.server_id
    const server = id ? byId.get(id) : null
    if (!server || isParked(server)) continue
    const created = createdMs(server)
    const arrived = created != null && created > sinceMs
    const points = [...row.points].sort(byTime)
    let prev = null
    let everUp = false
    let last = null
    let count = 0
    for (const p of points) {
      const isUp = p.v >= 1
      if (prev !== null && isUp !== prev) {
        if (!(isUp && !everUp && arrived)) {
          last = { kind: isUp ? 'up' : 'down', at: p.t }
          count += 1
        }
      }
      if (isUp) everUp = true
      prev = isUp
    }
    if (last) events.push({ ...last, serverId: id, name: server.name, count, link: true })
  }
  return events
}

/**
 * Alerting and resolved events from ALERTS over the window, one per machine
 * and rule.
 *
 * ALERTS has a sample for every evaluation an alert is firing and none
 * otherwise (a resolved alert is marked stale at once), so an episode is a
 * run of consecutive points. One that was already firing when the window
 * opened did not start in it; one still firing at its end has not resolved.
 * The latest episode that did either is the chip - an alert that started and
 * resolved while nobody looked is "resolved", which is the news.
 *
 * @param rows  normalizeRange rows: [{ metric: { server_id, alertname }, points }]
 */
export function foldAlerts(rows, byId, { sinceMs, endMs, stepMs = STEP * 1000 }) {
  const events = []
  for (const row of rows) {
    const id = row.metric?.server_id
    const alert = row.metric?.alertname
    const server = id ? byId.get(id) : null
    if (!server || !alert || RESTATES_UP.has(alert)) continue
    const points = [...row.points].sort(byTime)
    const episodes = []
    for (const p of points) {
      const current = episodes[episodes.length - 1]
      if (current && p.t - current.last <= stepMs * 1.5) current.last = p.t
      else episodes.push({ first: p.t, last: p.t })
    }
    let latest = null
    let count = 0
    for (const { first, last } of episodes) {
      const started = first > sinceMs + stepMs / 2
      const resolved = last < endMs - stepMs / 2
      if (!started && !resolved) continue
      count += 1
      latest = resolved ? { kind: 'resolved', at: last } : { kind: 'alerting', at: first }
    }
    if (latest) events.push({ ...latest, serverId: id, name: server.name, alert, count, link: true })
  }
  return events
}

/** Machines the inventory says were added in the window, from created_at. */
export function foldAdded(fleet, sinceMs, endMs) {
  const events = []
  for (const server of fleet) {
    const at = createdMs(server)
    if (at == null || at <= sinceMs || at > endMs) continue
    events.push({ kind: 'added', at, serverId: server.id, name: server.name, count: 1, link: true })
  }
  return events
}

/**
 * Machines scraped in the window that have since left the fleet: archived,
 * put in the trash, or gone from the inventory altogether.
 *
 * The moment is the trash's own stamp when there is one, and otherwise the
 * last scrape. A machine the inventory no longer holds is named as
 * Prometheus knew it and has no page to link to; one still being scraped is
 * not gone, whatever the inventory says (it may simply be a moment behind).
 *
 * @param rows  seenQuery rows: [{ metric: { server_id, server_name }, value: unix seconds }]
 */
export function foldRemoved(rows, byId, { sinceMs, endMs, stepMs = STEP * 1000 }) {
  const events = []
  for (const row of rows) {
    const id = row.metric?.server_id
    const lastMs = row.value * 1000
    if (!id || !Number.isFinite(lastMs)) continue
    const server = byId.get(id)
    if (server) {
      if (server.state !== 'archived' && server.state !== 'trashed') continue
      const trashed = Date.parse(server.trashed_at || '')
      const at = server.state === 'trashed' && Number.isFinite(trashed) && trashed > sinceMs ? trashed : lastMs
      events.push({ kind: 'removed', at, serverId: id, name: server.name, count: 1, link: true })
    } else if (lastMs < endMs - 2 * stepMs) {
      const name = row.metric.server_name || id
      events.push({ kind: 'removed', at: lastMs, serverId: id, name, count: 1, link: false })
    }
  }
  return events
}

/**
 * Every event in the window, newest first, without the ones from before the
 * last Dismiss, at most MAX_EVENTS of them.
 *
 * Removals are only worked out once the inventory has answered: before that
 * every machine Prometheus has seen is "not in the inventory".
 *
 * @returns {{ events: object[], more: number }}  `more` is how many were cut
 */
export function foldChanges({
  fleet = [],
  up = [],
  alerts = [],
  seen = [],
  sinceMs,
  endMs,
  dismissedMs = null,
  inventoryAnswered = false,
}) {
  const byId = new Map(fleet.map((s) => [s.id, s]))
  const all = [
    ...foldUp(up, byId, sinceMs),
    ...foldAlerts(alerts, byId, { sinceMs, endMs }),
    ...foldAdded(fleet, sinceMs, endMs),
    ...(inventoryAnswered ? foldRemoved(seen, byId, { sinceMs, endMs }) : []),
  ]
  const after = Number(dismissedMs) || 0
  const kept = all.filter((e) => e.at > sinceMs && e.at > after).sort((a, b) => b.at - a.at)
  return { events: kept.slice(0, MAX_EVENTS), more: Math.max(0, kept.length - MAX_EVENTS) }
}

const VERB = {
  down: (e) => `${e.name} down`,
  up: (e) => `${e.name} back`,
  alerting: (e) => `${e.alert} on ${e.name} started`,
  resolved: (e) => `${e.alert} on ${e.name} resolved`,
  added: (e) => `${e.name} added`,
  removed: (e) => `${e.name} removed`,
}

/**
 * What a chip says: "vx-db down 23m ago", "HighMemoryLinux on nas resolved
 * 5m ago", and for something that happened more than once, how often -
 * "cipl1235 back 5m ago · 4 times".
 *
 * @param ago  the relative time, as formatRelative writes it
 */
export function eventText(event, ago) {
  const base = (VERB[event.kind] || ((e) => e.name))(event)
  const times = event.count > 1 ? ` · ${event.count} times` : ''
  return `${base} ${ago}${times}`
}

/** A stored stamp: a positive number of ms. */
export const isStamp = (value) => Number.isFinite(value) && value > 0
