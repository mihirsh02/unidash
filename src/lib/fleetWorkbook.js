import { roleQueries, platformInfo } from '../metrics.js'
import { formatDuration, levelFor, thresholdStatus } from './format.js'
import { partitionRows } from './partitions.js'
import { roleLabel, thresholdsFor } from './thresholds.js'
import { fetchRuleAlerts, normalizeInstant, normalizeRuleAlert, queryBatch } from './prometheus.js'
import { SPEC_ROLES, specRows } from './specs.js'
import { FLEET_UP_JOBS } from '../config.js'
import { FLEET_QUERIES, RECORDED } from './fleetBatch.js'
import { foldFleetMetrics } from './fleetMetrics.js'
import { availabilityQueries, foldAvailability, formatPercent } from './availability.js'
import { FMT, GB, Sheet, TONE, availabilitySheet, cell as c, col, localDate, stamp, utcOffset } from './workbook.js'

/**
 * "Export data" on the fleet: every server in one Excel workbook - the whole
 * fleet, or the domain the toolbar is filtered to.
 *
 *   Servers       a row per machine: who it is, the readings now, what it is
 *                 made of, its partitions in brief, alerts, availability
 *   Partitions    every machine's partitions, with a Server column
 *   Alerts        what is firing or pending across the machines exported
 *   Availability  7 and 30 days per machine
 *
 * The server workbook's two halves again (lib/workbook.js): gatherFleetReport
 * asks, fleetSheets lays out and is pure. Everything is asked through the
 * same batch route the page uses, 32 queries a request, so the file holds
 * what this account may see and nothing else - addresses included, which
 * are whatever the API sent this browser.
 */

// --- Gathering ---------------------------------------------------------------

/** The API's ceiling on one batch (backend/app/prom.py MAX_QUERIES). */
const BATCH = 32
/** Batches in flight at once: enough to be quick, few enough not to crowd the API's Prometheus slots. */
const PARALLEL = 3

// The fleet-wide half: one question per figure for every machine at once,
// the readings from the series Prometheus records for the cards
// (lib/fleetBatch.js), availability from the recorded `up`.
const READINGS = ['up', 'cpu', 'memory', 'disk', 'uptime', 'temps']

/**
 * Each machine's average and peak over the export's range, from the series
 * the rules record every scrape - one question each for the whole fleet.
 */
function rangeQueries(minutes) {
  const w = `[${Math.max(1, Math.round(minutes))}m]`
  const over = (fn, series) => `max by (server_id) (${fn}(${series}${w}))`
  return {
    range_cpuAvg: over('avg_over_time', RECORDED.cpu),
    range_cpuMax: over('max_over_time', RECORDED.cpu),
    range_memoryAvg: over('avg_over_time', RECORDED.memory),
    range_memoryMax: over('max_over_time', RECORDED.memory),
    range_diskMax: over('max_over_time', RECORDED.disk),
    range_upAvg: `max by (server_id) (avg_over_time(up{job=~"${FLEET_UP_JOBS}"}${w})) * 100`,
  }
}

/** Run `tasks` (functions returning promises) a few at a time, in order of the results. */
async function limited(tasks, width, onDone) {
  const out = new Array(tasks.length)
  let next = 0
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++
      out[i] = await tasks[i]()
      onDone()
    }
  }
  await Promise.all(Array.from({ length: Math.min(width, tasks.length) }, worker))
  return out
}

/**
 * Everything the workbook says, as plain data.
 *
 * @param servers     the fleet's joined rows (useFleet), already narrowed
 * @param domains     the domain list, to name each machine's
 * @param scope       what the export covers, for the title: "All domains" or a domain's name
 * @param onProgress  (done, total) after each request
 */
export async function gatherFleetReport(servers, { domains = [], scope = 'All domains', rangeMinutes = 1440, signal, now = Date.now(), onProgress = () => {} } = {}) {
  const at = Math.floor(now / 1000)
  const domainNames = new Map(domains.map((d) => [d.id, d.name]))

  // Each machine's specification questions, scoped to it as its own page
  // scopes them - through its one active address - and asked at the moment
  // it was last seen when it is down, as its page does.
  const byTime = new Map()
  servers.forEach((server, i) => {
    const q = roleQueries(server)
    const time = server.status === 'down' && server.lastSeen != null ? server.lastSeen : at
    const bucket = byTime.get(time) || []
    for (const [key, role] of Object.entries(SPEC_ROLES)) {
      const promql = q(role)
      if (promql) bucket.push([`${i}|${key}`, promql])
    }
    byTime.set(time, bucket)
  })
  const specBatches = []
  for (const [time, entries] of byTime) {
    for (let i = 0; i < entries.length; i += BATCH) specBatches.push({ time, queries: Object.fromEntries(entries.slice(i, i + BATCH)) })
  }

  const fleetQueries = Object.fromEntries(READINGS.map((role) => [role, FLEET_QUERIES[role]]))
  // The range and availability questions read up to 30 days each; asked with
  // the rest they outlast the API batch's deadline and come back 'busy', so
  // they go two at a time.
  const slowEntries = Object.entries({ ...availabilityQueries(), ...rangeQueries(rangeMinutes) })
  const slowBatches = []
  for (let i = 0; i < slowEntries.length; i += 2) slowBatches.push(Object.fromEntries(slowEntries.slice(i, i + 2)))
  const total = specBatches.length + slowBatches.length + 2
  let done = 0
  const tick = () => onProgress(++done, total)
  onProgress(0, total)

  const tasks = [
    () => queryBatch(fleetQueries, at, signal, { background: false }),
    // Either can fail without the rest; the sheet then says so.
    () => fetchRuleAlerts(signal).catch(() => null),
    ...slowBatches.map((q) => () => queryBatch(q, at, signal, { background: false })),
    ...specBatches.map((b) => () => queryBatch(b.queries, b.time, signal, { background: false })),
  ]
  const [live, alerts, ...rest] = await limited(tasks, PARALLEL, tick)
  const slow = rest.slice(0, slowBatches.length)
  const specs = rest.slice(slowBatches.length)
  const fleet = {
    data: Object.assign({}, live.data, ...slow.map((s) => s.data)),
    errors: Object.assign({}, live.errors, ...slow.map((s) => s.errors)),
  }

  const rowsOf = (key) => normalizeInstant(fleet.data[key])
  const readings = foldFleetMetrics(READINGS, Object.fromEntries(READINGS.map((r) => [r, rowsOf(r)])), fleet.errors || {})
  const availabilityFailed = Object.keys(availabilityQueries()).some((k) => fleet.errors?.[k])
  const availability = availabilityFailed ? null : foldAvailability(rowsOf)
  const specData = Object.assign({}, ...specs.map((s) => s.data))
  const ids = new Set(servers.map((s) => s.id))

  const byServer = (key) => Object.fromEntries(rowsOf(key).map((r) => [r.metric.server_id, r.value]))
  const range = Object.fromEntries(Object.keys(rangeQueries(1)).map((k) => [k.slice(6), byServer(k)]))

  return {
    generatedAt: now,
    scope,
    rangeMinutes,
    alerts:
      alerts == null
        ? null
        : alerts
            .filter((a) => ids.has(a?.labels?.server_id))
            .map((a) => ({
              ...normalizeRuleAlert(a),
              value: a.annotations?.value || null,
              serverId: a.labels.server_id,
              server: servers.find((s) => s.id === a.labels.server_id)?.name || a.labels.server_name || '',
            })),
    availabilityCollected: availability != null,
    servers: servers.map((server, i) => {
      const spec = (key) => normalizeInstant(specData[`${i}|${key}`])
      const m = readings[server.id] || {}
      const temps = m.temps ? Object.values(m.temps).filter(Number.isFinite) : []
      const partitions = partitionRows(server.os, {
        sizes: spec('partitions'),
        free: spec('partitionsFree'),
        info: spec('partitionInfo'),
        disks: spec('partitionDisks'),
        swap: { total: spec('swapTotal'), free: spec('swapFree') },
      })
      return {
        server,
        domain: server.domain ? domainNames.get(server.domain) || server.domain : '',
        readings: {
          cpu: m.cpu ?? null,
          memory: m.memory ?? null,
          disk: m.disk ?? null,
          uptime: m.uptime ?? null,
          temperature: temps.length ? Math.max(...temps) : null,
        },
        specs: Object.fromEntries(specRows(server, (key) => ({ data: spec(key) })).map((r) => [r.label, r.value])),
        memoryTotal: spec('memory')[0]?.value ?? null,
        diskTotal: spec('disk')[0]?.value ?? null,
        partitions,
        availability: availability ? availability[server.id] || {} : null,
        range: Object.fromEntries(Object.entries(range).map(([k, v]) => [k, v[server.id] ?? null])),
      }
    }),
  }
}

// --- The sheets --------------------------------------------------------------

const TAB = { servers: '2563EB', partitions: 'E7656E', alerts: 'FFB454', availability: '22C55E' }

const above = ({ warn, crit }) => ({ warn: { operator: '>', value: warn }, crit: { operator: '>', value: crit } })

/** A reading against the machine's own line, coloured as its card is. */
function readingCell(server, metric, value, band) {
  if (value == null) return c(null, { numFmt: FMT.pct }, band)
  const status = server.os === 'network' ? null : thresholdStatus(value, above(thresholdsFor(server, metric)))
  const tone = status && status !== 'ok' ? { color: TONE[status].color, bold: true } : {}
  return c(Number(value.toFixed(1)), { numFmt: FMT.pct, ...tone }, band)
}

const statusWord = (s) => (s.status === 'up' ? 'Up' : s.status === 'down' ? 'Unreachable' : 'Awaiting scrape')

/** The fullest real partition - swap and system partitions are not where anything fills. */
export function fullestPartition(partitions) {
  return partitions
    .filter((p) => !p.swap && !p.system && p.percent != null)
    .reduce((worst, p) => (!worst || p.percent > worst.percent ? p : worst), null)
}

/** The workbook's sheets, from gatherFleetReport's facts. Pure. */
export function fleetSheets(report) {
  const offset = utcOffset(report.generatedAt)
  const subtitle = `UniDash fleet report · ${report.scope} · generated ${stamp(report.generatedAt)} (${offset})`
  const basis = `Live readings at the moment of export; a machine that is down shows its last known specifications. Times are local (${offset}).`
  const activeAlerts = (id) => (report.alerts || []).filter((a) => a.serverId === id).length
  const sheets = []

  // --- Servers -------------------------------------------------------------
  {
    const head = [
      'Server', 'Domain', 'State', 'Status', 'OS', 'Role', 'Platform', 'Address in use', 'Other addresses',
      'CPU', 'Memory', 'Disk', 'Hottest', 'Uptime',
      'Model', 'Processor', 'CPU cores', 'Memory installed', 'Disk capacity',
      'Partitions', 'Fullest partition', 'Fullest %', 'Alerts', 'Available 7 days', 'Available 30 days', 'Agent version',
    ]
    const sh = new Sheet('Servers', {
      tab: TAB.servers,
      widths: [22, 16, 11, 14, 9, 14, 10, 22, 26, 9, 9, 9, 9, 12, 26, 30, 20, 12, 12, 10, 14, 10, 8, 12, 12, 13],
    })
    sh.title(report.scope === 'All domains' ? 'Fleet' : report.scope, subtitle, basis)
    const rows = report.servers.map((r, i) => {
      const s = r.server
      const band = i % 2 === 1
      const addresses = (s.addresses || [s.address]).filter(Boolean)
      const fullest = fullestPartition(r.partitions)
      const fullLevel = fullest ? levelFor(fullest.percent, thresholdsFor(s, 'disk')) : null
      const statusTone = s.status === 'up' ? 'ok' : s.status === 'down' ? 'crit' : null
      return [
        c(s.name, { bold: true }, band),
        c(r.domain, {}, band),
        c(s.state || 'active', {}, band),
        statusTone ? c(statusWord(s), { bold: true, fill: TONE[statusTone].fill, color: TONE[statusTone].color }) : c(statusWord(s), {}, band),
        c(s.os || '', {}, band),
        c(s.os === 'network' ? '' : roleLabel(s.role), {}, band),
        c(platformInfo(s)?.label || '', {}, band),
        c(s.instance || '', {}, band),
        c(addresses.filter((a) => !String(s.instance || '').startsWith(`${a}:`) && a !== s.instance).join(' · '), {}, band),
        readingCell(s, 'cpu', r.readings.cpu, band),
        readingCell(s, 'memory', r.readings.memory, band),
        readingCell(s, 'disk', r.readings.disk, band),
        c(r.readings.temperature != null ? Number(r.readings.temperature.toFixed(1)) : null, { numFmt: FMT.temp }, band),
        c(r.readings.uptime != null ? formatDuration(r.readings.uptime) : '', { align: 'right' }, band),
        c(r.specs.Model || '', {}, band),
        c(r.specs.Processor || '', {}, band),
        c(r.specs.CPU || '', {}, band),
        c(r.memoryTotal != null ? r.memoryTotal / GB : null, { numFmt: FMT.gb }, band),
        c(r.diskTotal != null ? r.diskTotal / GB : null, { numFmt: FMT.gb }, band),
        c(r.partitions.filter((p) => !p.swap).length, { numFmt: FMT.int }, band),
        c(fullest ? fullest.name : '', {}, band),
        c(fullest ? Number(fullest.percent.toFixed(1)) : null, { numFmt: FMT.pct, ...(fullLevel && fullLevel !== 'ok' ? { color: TONE[fullLevel].color, bold: true } : {}) }, band),
        c(report.alerts == null ? null : activeAlerts(s.id), { numFmt: FMT.int }, band),
        c(r.availability?.d7 ? formatPercent(r.availability.d7.percent) : '', { align: 'right' }, band),
        c(r.availability?.d30 ? formatPercent(r.availability.d30.percent) : '', { align: 'right' }, band),
        c(s.agent_version || '', {}, band),
      ]
    })
    const t = sh.table(head, rows, { right: [9, 10, 11, 12, 13, 17, 18, 19, 21, 22, 23, 24], empty: 'No servers to export.' })
    if (rows.length) {
      sh.spec.freeze = { rows: t.head, cols: 1 }
      sh.spec.autoFilter = `A${t.head}:${col(head.length - 1)}${t.last}`
      sh.note('CPU, memory and disk are the machine now, as its card shows them, coloured against its own lines; disk is all of its storage together, and the fullest partition is named beside it. Hottest is the highest temperature any of its sensors reports. Sizes are GB of 1024³ bytes.')
    }
    sh.spec.landscape = true
    sheets.push(sh.spec)
  }

  // --- Partitions ----------------------------------------------------------
  {
    const sh = new Sheet('Partitions', { tab: TAB.partitions, widths: [22, 18, 22, 11, 30, 9, 13, 13, 13, 10, 9] })
    sh.title('Partitions', subtitle)
    const all = report.servers.flatMap((r) => r.partitions.map((p) => ({ server: r.server, p })))
    const rows = all.map(({ server, p }, i) => {
      const band = i % 2 === 1
      const status = levelFor(p.percent, thresholdsFor(server, 'disk'))
      return [
        c(server.name, { bold: true }, band),
        c(p.name, {}, band),
        c(p.label, {}, band),
        c(p.fs, {}, band),
        c(p.disk, {}, band),
        c(p.media, {}, band),
        c(p.size != null ? p.size / GB : null, { numFmt: FMT.gb }, band),
        c(p.used != null ? p.used / GB : null, { numFmt: FMT.gb }, band),
        c(p.free != null ? p.free / GB : null, { numFmt: FMT.gb }, band),
        c(p.percent != null ? Number(p.percent.toFixed(1)) : null, { numFmt: FMT.pct, ...(status && status !== 'ok' ? { color: TONE[status].color, bold: true } : {}) }, band),
        c(p.swap ? 'Swap' : p.system ? 'Yes' : '', { align: 'center' }, band),
      ]
    })
    const t = sh.table(['Server', 'Partition', 'Label / device', 'File system', 'Drive', 'Media', 'Size', 'Used', 'Free', 'Used %', 'System'], rows, {
      right: [6, 7, 8, 9],
      empty: 'No machine reports partitions.',
    })
    if (rows.length) {
      sh.spec.dataBars.push({ range: `J${t.first}:J${t.last}`, color: '5AA9FF', min: 0, max: 100 })
      sh.spec.autoFilter = `A${t.head}:K${t.last}`
      sh.spec.freeze = { rows: t.head, cols: 1 }
    }
    sh.spec.landscape = true
    sheets.push(sh.spec)
  }

  // --- Alerts --------------------------------------------------------------
  {
    const sh = new Sheet('Alerts', { tab: TAB.alerts, widths: [22, 50, 26, 11, 10, 17, 12, 10] })
    sh.title('Alerts', subtitle)
    const sev = { critical: 'crit', warning: 'warn', info: 'info' }
    const alerts = report.alerts || []
    sh.table(
      ['Server', 'Summary', 'Alert', 'Severity', 'State', 'Since', 'Reading', 'Limit'],
      alerts.map((a, i) => {
        const t = TONE[sev[a.severity] || 'none']
        return [
          c(a.server, { bold: true }, i % 2),
          c(a.summary || a.name, { wrap: true }, i % 2),
          c(a.name, {}, i % 2),
          c(a.severity ? a.severity.toUpperCase() : '', { bold: true, fill: t.fill, color: t.color, align: 'center' }),
          c(a.state === 'pending' ? 'Pending' : 'Firing', {}, i % 2),
          c(localDate(a.startsAt), { numFmt: FMT.when }, i % 2),
          c(a.value || '', { align: 'right' }, i % 2),
          c(a.threshold || '', { align: 'right' }, i % 2),
        ]
      }),
      { right: [6, 7], empty: report.alerts == null ? 'Not collected: Prometheus did not answer.' : 'Nothing firing or pending on these servers.' }
    )
    sh.spec.landscape = true
    sheets.push(sh.spec)
  }

  // --- Over the range --------------------------------------------------------
  {
    const sh = new Sheet('Over the range', { tab: TAB.servers, widths: [28, 14, 12, 12, 12, 12, 12, 12] })
    sh.title(
      `Last ${formatDuration(report.rangeMinutes * 60)}`,
      subtitle,
      "Each server's average and peak over the range chosen for this export, and the share of it it was up."
    )
    sh.table(
      ['Server', 'Domain', 'CPU avg', 'CPU peak', 'Memory avg', 'Memory peak', 'Disk peak', 'Up'],
      report.servers.map((r, i) => [
        c(r.server.name, { bold: true }, i % 2),
        c(r.domain, {}, i % 2),
        ...['cpuAvg', 'cpuMax', 'memoryAvg', 'memoryMax', 'diskMax', 'upAvg'].map((k) =>
          c(r.range?.[k] ?? null, { numFmt: FMT.pct, align: 'right' }, i % 2)
        ),
      ]),
      { right: [2, 3, 4, 5, 6, 7], empty: 'No servers in this export.' }
    )
    sheets.push(sh.spec)
  }

  // --- Availability --------------------------------------------------------
  {
    const sh = new Sheet('Availability', { tab: TAB.availability, widths: [22, 14, 14, 16, 16, 12] })
    sh.title('Availability', subtitle)
    availabilitySheet(sh, report.availabilityCollected ? report.servers : null, { label: (r) => r.server.name })
    sheets.push(sh.spec)
  }

  return sheets
}

/** "unidash-fleet-2026-09-26-1430.xlsx", or with the domain's name in it. */
export function fleetFileName(scope, now = Date.now()) {
  const part = scope && scope !== 'All domains' ? `-${String(scope).replace(/[^A-Za-z0-9._-]+/g, '-')}` : ''
  return `unidash-fleet${part}-${stamp(now).replace(' ', '-').replace(':', '')}.xlsx`
}

/** The button's whole job: gather, lay out, write. `{ blob, name }`. */
export async function buildFleetWorkbook(servers, { domains, scope, rangeMinutes, signal, onProgress } = {}) {
  const [report, { buildWorkbook, XLSX_MIME }] = await Promise.all([
    gatherFleetReport(servers, { domains, scope, rangeMinutes, signal, onProgress }),
    import('./xlsx.js'),
  ])
  const bytes = buildWorkbook({ sheets: fleetSheets(report), title: `UniDash · ${report.scope}` })
  return { blob: new Blob([bytes], { type: XLSX_MIME }), name: fleetFileName(report.scope, report.generatedAt) }
}
