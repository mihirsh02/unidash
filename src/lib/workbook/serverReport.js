// ---------------------------------------------------------------------------
// A server's Export data: the questions
// ---------------------------------------------------------------------------
// gatherServerReport asks Prometheus everything the workbook says about
// one machine and returns it as plain facts; serverSheets.js lays them
// out. See lib/workbook.js for the sheets and why they are what they are.
// ---------------------------------------------------------------------------

import { DETAIL_PANELS, dialectFor, rangeQueryFor, roleQueries } from '../../metrics.js'
import { foldEpisodes, historyQuery, historyStep } from '../alertHistory.js'
import { partitionRows } from '../partitions.js'
import {
  databaseLabel,
  databaseQueries,
  databaseStatus,
  panelDatabases,
  readingsFor,
} from '../databaseMetrics.js'
import {
  fetchRuleAlerts,
  fetchTargets,
  normalizeInstant,
  normalizeRange,
  normalizeRuleAlert,
  queryBatch,
  queryRangeBatch,
  seriesName,
} from '../prometheus.js'
import { SPEC_ROLES, specRows } from '../specs.js'
import { INTERFACE_ROLES, interfaceRows } from '../interfaces.js'
import { availabilityQueries, foldAvailability } from '../availability.js'
import { activityOver } from '../activity.js'

// --- Gathering ---------------------------------------------------------------

/** How many samples each exported chart gets across the page's range. */
const HISTORY_POINTS = 240

/** The alert history always covers a month, whatever the page's range: the
 *  "how often" question is about a month (lib/alertHistory.js). */
export const ALERT_HISTORY_DAYS = 30

/** The readings block: `[key, role, unit, label]`. */
const READINGS = [
  ['uptime', 'uptime', 'seconds', 'Uptime'],
  ['cpu', 'cpu', '%', 'CPU in use'],
  ['memory', 'memory', '%', 'Memory in use'],
  ['disk', 'disk', '%', 'Fullest disk in use'],
  ['memoryTotal', 'memoryTotal', 'bytes', 'Memory installed'],
  ['diskTotal', 'diskTotal', 'bytes', 'Disk capacity'],
  ['cores', 'cores', 'count', 'CPU cores (logical)'],
  ['servicesWatched', 'servicesWatched', 'count', 'Services watched'],
  ['updateCount', 'updateCount', 'count', 'Updates pending'],
  ['updatesSecurity', 'updatesSecurity', 'count', 'Security updates pending'],
]

/**
 * The sheets that exist only for a dialect with the role named - the same
 * role whose presence decides whether the page draws the panel.
 */
export const OPTIONAL_SHEETS = {
  Interfaces: 'interfaces',
  Partitions: 'partitions',
  Temperatures: 'temperatures',
  Services: 'servicesFailing',
  Updates: 'updateCount',
}

const LISTS = {
  temperatures: 'temperatures',
  servicesFailing: 'servicesFailing',
  usageList: 'usageList',
  usageCpu: 'usageCpu',
  usageMemory: 'usageMemory',
  updates: 'updates',
  rebootRequired: 'rebootRequired',
  updatesCheckedAt: 'updatesCheckedAt',
  machine: 'machineInfo',
  distro: 'distro',
}

/**
 * Everything the workbook says, as plain data.
 *
 * @param asOf         seconds; the last scrape for a host that is down
 * @param rangeMinutes the page's chart range
 */
export async function gatherServerReport(server, { asOf = null, rangeMinutes = 60, signal, now = Date.now() } = {}) {
  const dialect = dialectFor(server.os)
  const q = roleQueries(server)
  const at = asOf ?? Math.floor(now / 1000)

  // One batch of instant queries: the stat cards, the specifications, the
  // lists. Asked in the foreground - a person pressed the button.
  const instant = Object.fromEntries(
    [
      ...READINGS.map(([key, role]) => [key, q(role)]),
      ...Object.entries(LISTS).map(([key, role]) => [key, q(role)]),
      ...Object.entries(SPEC_ROLES).map(([key, role]) => [`spec_${key}`, q(role)]),
      // Errors and discards over the page's range, as the panel counts them.
      ...Object.entries(INTERFACE_ROLES).map(([key, role]) => [`if_${key}`, q(role, `${rangeMinutes}m`)]),
      // The Databases panel's own questions, under a prefix of their own.
      ...Object.entries(databaseQueries(server, { rangeMinutes })).map(([key, promql]) => [`db_${key}`, promql]),
    ].filter(([, promql]) => promql)
  )

  // And one of range queries: every chart the page draws.
  const end = at
  const start = end - rangeMinutes * 60
  const step = Math.max(1, Math.round((end - start) / HISTORY_POINTS))
  const charts = DETAIL_PANELS.filter((p) => dialect[p.role]).map((p) => ({
    ...p,
    title: p.title || dialect.loadTitle || p.role,
    query: rangeQueryFor(server, p.role),
  }))
  const ranges = Object.fromEntries(charts.map((c) => [c.role, { query: c.query, start, end, step }]))
  // The alert history rides in the same batch, over its own month.
  const alertStep = historyStep(ALERT_HISTORY_DAYS * 1440)
  const alertStart = end - ALERT_HISTORY_DAYS * 86400
  ranges.alertHistory = { query: historyQuery(server.id, alertStep), start: alertStart, end, step: alertStep }

  const [values, history, alerts, targets, availability, activity] = await Promise.all([
    batched(instant, at, signal),
    queryRangeBatch(ranges, signal, { background: false }),
    // Either can fail without the rest: a sheet then says it was not
    // collected, which is different from "nothing firing".
    fetchRuleAlerts(signal).catch(() => null),
    fetchTargets(signal).catch(() => null),
    // At the moment of export even for a host that is down, as the page
    // asks it (hooks/useAvailability.js): the outage belongs in the figure.
    queryBatch(availabilityQueries(server.id), Math.floor(now / 1000), signal, { background: false })
      .then(({ data }) => foldAvailability((key) => normalizeInstant(data[key]))[server.id] || {})
      .catch(() => null),
    // Sign-ins and what was done, over the export's range: admins' and the
    // server's moderators' only, so for anyone else (a 403) no sheet at all.
    server.os === 'linux' || server.os === 'windows'
      ? activityOver(server.id, rangeMinutes, signal).catch(() => undefined)
      : undefined,
  ])
  const rows = (key) => normalizeInstant(values.data[key])
  const dbRows = (role) => rows(`db_${role}`)
  const mssqlSeen = dbRows('up').some((r) => r.metric?.engine === 'mssql')

  return {
    server,
    os: server.os,
    exporter: dialect.exporter || '',
    servicesLabel: dialect.servicesLabel || '',
    usageKey: dialect.usageKey || 'name',
    generatedAt: now,
    at: at * 1000,
    live: asOf == null,
    rangeMinutes,
    sheets: Object.entries(OPTIONAL_SHEETS)
      .filter(([, role]) => dialect[role])
      .map(([name]) => name),
    interfaces: dialect.interfaces ? interfaceRows((key) => rows(`if_${key}`)) : null,
    readings: READINGS.map(([key, , unit, label]) => {
      const r = rows(key)[0]
      return r ? { key, label, unit, value: r.value, at: r.timestamp } : null
    }).filter(Boolean),
    specs: specRows(server, (key) => ({ data: rows(`spec_${key}`) })),
    machine: [...rows('machine'), ...rows('distro')].flatMap((r) =>
      Object.entries(r.metric || {}).filter(([k, v]) => v !== '' && !MACHINE_SKIP.has(k))
    ),
    partitions: partitionRows(server.os, {
      sizes: rows('spec_partitions'),
      free: rows('spec_partitionsFree'),
      info: rows('spec_partitionInfo'),
      disks: rows('spec_partitionDisks'),
      swap: { total: rows('spec_swapTotal'), free: rows('spec_swapFree') },
    }),
    temperatures: rows('temperatures').map((r) => ({
      kind: r.metric.kind || '',
      sensor: r.metric.sensor || r.metric.name || r.metric.chip || '—',
      value: r.value,
    })),
    failing: rows('servicesFailing').map((r) => r.metric.name || r.metric.unit || '—'),
    watched: instant.servicesWatched ? rows('servicesWatched')[0]?.value ?? null : null,
    running: runningServices(rows, dialect.usageKey || 'name'),
    updates: rows('updates').map((r) => ({
      title: r.metric.title || r.metric.name || '—',
      version: r.metric.version || '',
      source: r.metric.origin || r.metric.source || r.metric.archive || r.metric.category || '',
      security: r.metric.security === 'true' || /security/i.test(r.metric.category || ''),
    })),
    updatesTracked: Boolean(instant.updates || instant.updateCount),
    reboot: rows('rebootRequired')[0]?.value ?? null,
    checkedAt: rows('updatesCheckedAt')[0]?.value != null ? rows('updatesCheckedAt')[0].value * 1000 : null,
    alerts:
      alerts == null
        ? null
        : alerts
            .filter((a) => a?.labels?.server_id === server.id)
            .map((a) => ({ ...normalizeRuleAlert(a), value: a.annotations?.value || null })),
    databases: panelDatabases(server, mssqlSeen).map((db) => {
      const reading = readingsFor(db, dbRows)
      return { ...db, label: databaseLabel(db), status: databaseStatus(db, reading), reading }
    }),
    targets:
      targets == null
        ? null
        : (targets.activeTargets || []).filter((t) => t.labels?.server_id === server.id),
    // Undefined - no sheet - when the account may not see it.
    activity: activity?.events,
    // null when Prometheus would not answer it - "not collected", which is
    // different from a month in which nothing fired.
    alertHistory: history.errors?.alertHistory
      ? null
      : {
          days: ALERT_HISTORY_DAYS,
          step: alertStep,
          episodes: foldEpisodes(normalizeRange(history.data.alertHistory), {
            step: alertStep,
            start: alertStart * 1000,
            end: end * 1000,
          }),
        },
    availability,
    history: {
      start: start * 1000,
      end: end * 1000,
      step,
      charts: charts.map((c) => {
        const series = normalizeRange(history.data[c.role])
        return {
          title: c.title,
          unit: c.unit,
          series: series.map(({ metric, points }) => ({
            name: series.length > 1 ? seriesName(metric, c.title) : c.title,
            points,
          })),
        }
      }),
    },
  }
}

// The API takes at most 32 queries a batch (backend/app/prom.py MAX_QUERIES);
// the workbook asks about forty. Split, asked at once, answers merged.
const BATCH = 32
async function batched(queries, at, signal) {
  const entries = Object.entries(queries)
  const parts = []
  for (let i = 0; i < entries.length; i += BATCH) parts.push(Object.fromEntries(entries.slice(i, i + BATCH)))
  const answers = await Promise.all(parts.map((part) => queryBatch(part, at, signal, { background: false })))
  return { data: Object.assign({}, ...answers.map((a) => a.data)) }
}

// The identifying labels, which the Overview already shows.
const MACHINE_SKIP = new Set(['__name__', 'instance', 'job', 'server_id', 'server_name', 'server_state', 'os', 'domain', 'host_server_id', 'platform'])

function runningServices(rows, key) {
  const cpu = new Map(rows('usageCpu').map((r) => [r.metric[key], r.value]))
  const memory = new Map(rows('usageMemory').map((r) => [r.metric[key], r.value]))
  return rows('usageList')
    .map((r) => ({
      name: r.metric[key] || r.metric.name || '—',
      display: r.metric.display_name || '',
      processes: key === 'groupname' ? r.value : null,
      cpu: cpu.get(r.metric[key]) ?? null,
      memory: memory.get(r.metric[key]) ?? null,
    }))
    .sort((a, b) => (b.cpu ?? -1) - (a.cpu ?? -1) || a.name.localeCompare(b.name))
}
