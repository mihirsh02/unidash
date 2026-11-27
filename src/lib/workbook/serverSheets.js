// ---------------------------------------------------------------------------
// A server's Export data: the sheets
// ---------------------------------------------------------------------------
// workbookSheets turns gatherServerReport's facts into the workbook's
// sheets and is pure (tested without a network); buildServerWorkbook is
// the button's whole job. See lib/workbook.js for what each sheet holds.
// ---------------------------------------------------------------------------

import { TEMPERATURE_THRESHOLDS } from '../../config.js'
import { platformInfo } from '../../metrics.js'
import { formatBytes, formatDuration, levelFor, thresholdStatus } from '../format.js'
import { METRICS, roleLabel, thresholdsFor } from '../thresholds.js'
import { DB_ENGINES } from '../databaseMetrics.js'
import { activityKindLabel, groupSessions } from '../activity.js'
import { interfaceSummary, summaryText } from '../interfaces.js'
import {
  FMT,
  GB,
  LINK,
  MB,
  MUTED,
  S,
  Sheet,
  TAB,
  TONE,
  availabilitySheet,
  c,
  col,
  localDate,
  stamp,
  toneCell,
  utcOffset,
} from './blocks.js'
import { ALERT_HISTORY_DAYS, OPTIONAL_SHEETS, gatherServerReport } from './serverReport.js'

const above = ({ warn, crit }) => ({ warn: { operator: '>', value: warn }, crit: { operator: '>', value: crit } })

/** "CPU 85/95% · Memory 95/98% · Disk 85/95%": the machine's warning and critical lines. */
const alertLines = (server) =>
  METRICS.map(({ id, label }) => {
    const { warn, crit } = thresholdsFor(server, id)
    return `${label} ${warn}/${crit}%`
  }).join(' · ')

// --- The sheets --------------------------------------------------------------

const READING_FMT = { '%': FMT.pct, bytes: FMT.gb, seconds: FMT.int, count: FMT.int }
const readingValue = (r) => (r.unit === 'bytes' ? r.value / GB : r.unit === '%' ? Number(r.value.toFixed(1)) : r.value)
const readingText = (r) =>
  r.unit === 'bytes' ? formatBytes(r.value) : r.unit === 'seconds' ? formatDuration(r.value) : r.unit === '%' ? `${r.value.toFixed(1)}%` : String(Math.round(r.value))

/**
 * The workbook's sheets, from gatherServerReport's facts. Pure.
 *
 * @param link  the server's page in UniDash, for the Overview (http(s) only)
 */
export function workbookSheets(report, { link = null } = {}) {
  const { server } = report
  const offset = utcOffset(report.generatedAt)
  const subtitle = `UniDash server report · generated ${stamp(report.generatedAt)} (${offset})`
  const basis = report.live
    ? `Live readings, at the moment of export. Times are local (${offset}).`
    : `Last known readings, from ${stamp(report.at)}: this host is not answering. Times are local (${offset}).`
  const reading = Object.fromEntries(report.readings.map((r) => [r.key, r]))
  // A report without the list is one from before sheets were chosen per
  // kind of machine: every sheet but Interfaces, as it always had.
  const has = (name) => (report.sheets ? report.sheets.includes(name) : name !== 'Interfaces')

  const sheets = []

  // --- Overview ------------------------------------------------------------
  {
    const sh = new Sheet('Overview', { tab: TAB.overview, widths: [22, 60, 12] })
    sh.title(server.name, subtitle, basis)
    if (link) sh.add([{ v: 'Open this server in UniDash', link, style: { color: LINK, underline: true } }])
    sh.gap()

    sh.section('Status')
    const status = server.status === 'up' ? 'ok' : server.status === 'down' ? 'crit' : null
    const statRows = [
      [c('Status', S.label), c(server.status === 'up' ? 'Up' : server.status === 'down' ? 'Unreachable' : 'Awaiting scrape'), toneCell(status)],
    ]
    if (reading.uptime) statRows.push([c('Uptime', S.label, true), c(formatDuration(reading.uptime.value), {}, true), c('', {}, true)])
    for (const [key, label, limits] of [
      ['cpu', 'CPU now', thresholdsFor(server, 'cpu')],
      ['memory', 'Memory now', thresholdsFor(server, 'memory')],
      ['disk', 'Fullest disk', thresholdsFor(server, 'disk')],
    ]) {
      const r = reading[key]
      if (!r) continue
      const band = statRows.length % 2 === 1
      statRows.push([
        c(label, S.label, band),
        c(Number(r.value.toFixed(1)), { numFmt: FMT.pct, align: 'left' }, band),
        // As the stat cards judge it: strictly above the line (ServerDetail).
        toneCell(thresholdStatus(r.value, above(limits)), band),
      ])
    }
    sh.table(['Reading', 'Value', 'Status'], statRows)
    sh.gap()

    sh.section('Identity')
    const addresses = (server.addresses || [server.address]).filter(Boolean)
    const identity = [
      ['Name', server.name],
      ['ID', server.id],
      ['Inventory state', server.state || 'active'],
      ['Operating system', server.os],
      // What it is for, and so the lines the Status column above was judged
      // by - the same ones its alerts fire at. A network device has no role.
      ['Role', server.os === 'network' ? '' : roleLabel(server.role)],
      ['Alert lines', server.os === 'network' ? '' : alertLines(server)],
      ['Exporter', report.exporter],
      ['Platform', platformInfo(server)?.long || ''],
      ['Domain', server.domain || 'unassigned'],
      ['Address in use', server.instance || ''],
      ['Other addresses', addresses.filter((a) => !String(server.instance || '').startsWith(`${a}:`)).join(' · ')],
      ['Last seen', server.lastSeen != null ? stamp(server.lastSeen * 1000) : ''],
      // How often it has been in trouble: the fleet's "how often" figure.
      ['Alert episodes, 30 days', report.alertHistory ? report.alertHistory.episodes.length : ''],
    ].filter(([, v]) => v !== '' && v != null)
    sh.table(['Field', 'Value'], identity.map(([k, v], i) => [c(k, S.label, i % 2), c(v, {}, i % 2)]))
    sh.gap()

    sh.section('In this workbook')
    const contents = [
      ['Specifications', 'The Specifications panel, then everything the host reports about itself'],
      ['Interfaces', report.interfaces ? `${report.interfaces.length} interface${report.interfaces.length === 1 ? '' : 's'}: ${summaryText(interfaceSummary(report.interfaces))}` : ''],
      ['Partitions', `${report.partitions.length} partition${report.partitions.length === 1 ? '' : 's'}, with how full each is`],
      ['Readings', 'Every reading at the moment of export, raw and formatted'],
      ['Temperatures', `${report.temperatures.length} sensor${report.temperatures.length === 1 ? '' : 's'}`],
      ['Services', `${report.failing.length} not running, ${report.running.length} running`],
      ['Updates', report.updatesTracked ? `${report.updates.length} pending` : 'Not reported by this host'],
      ['Alerts', report.alerts == null ? 'Not collected' : `${report.alerts.length} firing or pending`],
      ['Alert history', report.alertHistory == null ? 'Not collected' : `${report.alertHistory.episodes.length} episodes in the last ${report.alertHistory.days} days`],
      ['Addresses', `${addresses.length} address${addresses.length === 1 ? '' : 'es'}`],
      ['Databases', report.databases?.length ? `${report.databases.length} database${report.databases.length === 1 ? '' : 's'}` : 'None listed'],
      ['Charts', `The page's charts over the last ${rangeText(report.rangeMinutes)}, one column per line`],
      ['Availability', report.availability == null ? 'Not collected' : 'How much of the last 7 and 30 days it answered'],
    ]
      .filter(([name]) => name !== 'Databases' || report.os !== 'network')
      .filter(([name]) => !(name in OPTIONAL_SHEETS) || (has(name) && (name !== 'Interfaces' || report.interfaces)))
    sh.table(['Sheet', 'What it holds'], contents.map(([k, v], i) => [c(k, { bold: true }, i % 2), c(v, {}, i % 2)]))
    sheets.push(sh.spec)
  }

  // --- Specifications ------------------------------------------------------
  {
    const sh = new Sheet('Specifications', { tab: TAB.specs, widths: [26, 60] })
    sh.title(`${server.name} · specifications`, subtitle)
    sh.section('Specifications')
    sh.table(
      ['Field', 'Value'],
      report.specs.map((r, i) => [c(r.label, S.label, i % 2), c(r.value, { wrap: true }, i % 2)]),
      { empty: 'Nothing reported yet.' }
    )
    sh.gap()
    sh.section('Reported by the machine')
    sh.table(
      ['Label', 'Value'],
      report.machine.map(([k, v], i) => [c(k.replace(/_/g, ' '), S.label, i % 2), c(v, { wrap: true }, i % 2)]),
      { empty: 'This host reports no machine information.' }
    )
    sheets.push(sh.spec)
  }

  // --- Interfaces ----------------------------------------------------------
  if (has('Interfaces') && report.interfaces) {
    const sh = new Sheet('Interfaces', { tab: TAB.interfaces, widths: [18, 30, 18, 16, 10, 13, 13, 13, 10, 10] })
    sh.title(`${server.name} · interfaces`, subtitle, basis)
    const mbps = (v) => (v == null ? null : Number((v / 1e6).toFixed(1)))
    const rows = report.interfaces.map((r, i) => {
      const band = i % 2 === 1
      const tone = r.problem ? TONE.crit : r.operCode === 1 ? TONE.ok : null
      return [
        c(r.name, { bold: true }, band),
        c(r.alias, {}, band),
        c(r.virtual ? `${r.type} (virtual)` : r.type, { color: MUTED }, band),
        tone ? c(r.oper, { bold: true, fill: tone.fill, color: tone.color, align: 'center' }) : c(r.oper, { align: 'center' }, band),
        c(r.admin || '', {}, band),
        c(mbps(r.speed), { numFmt: FMT.mbps }, band),
        c(mbps(r.in), { numFmt: FMT.mbps }, band),
        c(mbps(r.out), { numFmt: FMT.mbps }, band),
        c(r.errors != null ? Math.round(r.errors) : null, { numFmt: FMT.int, ...(r.errors >= 1 ? { color: TONE.warn.color, bold: true } : {}) }, band),
        c(r.discards != null ? Math.round(r.discards) : null, { numFmt: FMT.int }, band),
      ]
    })
    sh.section(summaryText(interfaceSummary(report.interfaces)))
    const t = sh.table(['Interface', 'Description', 'Type', 'Status', 'Admin', 'Speed', 'In', 'Out', 'Errors', 'Discards'], rows, {
      right: [5, 6, 7, 8, 9],
      empty: 'This device reports no interfaces.',
    })
    if (rows.length) {
      sh.spec.autoFilter = `A${t.head}:J${t.last}`
      sh.spec.freeze = { rows: t.head }
      sh.note(
        `In the order the page lists them: enabled interfaces with no link first, then the busiest. In and Out are the rate over the last five minutes; Errors and Discards are counts over the last ${rangeText(report.rangeMinutes)}, in and out together. Mb/s are millions of bits a second.`
      )
    }
    sh.spec.landscape = true
    sheets.push(sh.spec)
  }

  // --- Partitions ----------------------------------------------------------
  if (has('Partitions')) {
    const sh = new Sheet('Partitions', { tab: TAB.partitions, widths: [18, 22, 11, 34, 9, 13, 13, 13, 10, 9] })
    sh.title(`${server.name} · partitions`, subtitle)
    const rows = report.partitions.map((p, i) => {
      const band = i % 2 === 1
      const status = levelFor(p.percent, thresholdsFor(server, 'disk'))
      return [
        c(p.name, { bold: true }, band),
        c(p.label, {}, band),
        c(p.fs, {}, band),
        c(p.disk, {}, band),
        c(p.media, {}, band),
        c(p.size != null ? p.size / GB : null, { numFmt: FMT.gb }, band),
        c(p.used != null ? p.used / GB : null, { numFmt: FMT.gb }, band),
        c(p.free != null ? p.free / GB : null, { numFmt: FMT.gb }, band),
        c(p.percent != null ? Number(p.percent.toFixed(1)) : null, { numFmt: FMT.pct, ...(status && status !== 'ok' ? { color: TONE[status].color, bold: true } : {}) }, band),
        c(p.swap ? 'Swap' : p.system ? 'Yes' : '', { align: 'center', color: MUTED }, band),
      ]
    })
    const t = sh.table(['Partition', 'Label / device', 'File system', 'Drive', 'Media', 'Size', 'Used', 'Free', 'Used %', 'System'], rows, {
      right: [5, 6, 7, 8],
      empty: 'This host reports no partitions.',
    })
    if (rows.length) {
      // Disk space only: the swap row is listed but is not storage.
      const sum = (key) => report.partitions.reduce((n, p) => n + (p.swap ? 0 : p[key] || 0), 0) / GB
      sh.add([
        c('Total', S.total), c('', S.total), c('', S.total), c('', S.total), c('', S.total),
        // A formula while every row is a disk; a plain figure once swap is
        // among them, since SUM would count it.
        ...['size', 'used', 'free'].map((key, i) => ({
          v: sum(key),
          ...(report.partitions.some((p) => p.swap) ? {} : { formula: `SUM(${col(5 + i)}${t.first}:${col(5 + i)}${t.last})` }),
          style: { ...S.total, numFmt: FMT.gb },
        })),
        c('', S.total), c('', S.total),
      ])
      sh.spec.dataBars.push({ range: `I${t.first}:I${t.last}`, color: '5AA9FF', min: 0, max: 100 })
      sh.spec.autoFilter = `A${t.head}:J${t.last}`
      sh.spec.freeze = { rows: t.head }
      sh.note('Sizes in GB of 1024³ bytes, as the dashboard shows them. System partitions (EFI, recovery, /boot) are listed for completeness; nothing is stored on them. Swap (or the page file) is listed last and left out of the total.')
    }
    sh.spec.landscape = true
    sheets.push(sh.spec)
  }

  // --- Readings ------------------------------------------------------------
  {
    const sh = new Sheet('Readings', { tab: TAB.readings, widths: [28, 16, 10, 18, 18] })
    sh.title(`${server.name} · readings`, subtitle, basis)
    const rows = report.readings.map((r, i) => [
      c(r.label, S.label, i % 2),
      c(readingValue(r), { numFmt: READING_FMT[r.unit] || FMT.num }, i % 2),
      c(r.unit === 'bytes' ? 'GB' : r.unit, {}, i % 2),
      c(readingText(r), {}, i % 2),
      c(localDate(r.at), { numFmt: FMT.whenSec }, i % 2),
    ])
    if (report.reboot != null) {
      const i = rows.length
      rows.push([c('Reboot required', S.label, i % 2), c(report.reboot, { numFmt: FMT.int }, i % 2), c('', {}, i % 2), c(report.reboot === 1 ? 'Yes' : 'No', {}, i % 2), c('', {}, i % 2)])
    }
    sh.table(['Metric', 'Value', 'Unit', 'As on the page', 'Recorded'], rows, {
      right: [1],
      empty: 'No readings: Prometheus holds no data for this host at that moment.',
    })
    sheets.push(sh.spec)
  }

  // --- Temperatures --------------------------------------------------------
  if (has('Temperatures')) {
    const sh = new Sheet('Temperatures', { tab: TAB.temps, widths: [12, 44, 12, 12] })
    sh.title(`${server.name} · temperatures`, subtitle, basis)
    const temps = [...report.temperatures].sort((a, b) => a.kind.localeCompare(b.kind) || b.value - a.value)
    const t = sh.table(
      ['Part', 'Sensor', 'Reading', 'Status'],
      temps.map((r, i) => [
        c(r.kind.toUpperCase(), { bold: true }, i % 2),
        c(r.sensor, {}, i % 2),
        c(Number(r.value.toFixed(1)), { numFmt: FMT.temp }, i % 2),
        toneCell(levelFor(r.value, TEMPERATURE_THRESHOLDS[r.kind]), i % 2),
      ]),
      { right: [2], empty: 'This host reports no temperature sensors.' }
    )
    if (temps.length) {
      sh.spec.colorScales.push({ range: `C${t.first}:C${t.last}`, low: 'DCFCE7', mid: 'FEF3C7', high: 'FECACA' })
      sh.spec.freeze = { rows: t.head }
    }
    sheets.push(sh.spec)
  }

  // --- Services ------------------------------------------------------------
  if (has('Services')) {
    const sh = new Sheet('Services', { tab: TAB.services, widths: [34, 40, 14, 14, 12] })
    sh.title(`${server.name} · services`, subtitle, basis)
    sh.section(`Not running${report.servicesLabel ? ` (of ${report.watched ?? '?'} ${report.servicesLabel})` : ''}`)
    sh.table(
      ['Service', 'State'],
      report.failing.map((name) => [c(name, { bold: true }), c('Not running', { bold: true, fill: TONE.crit.fill, color: TONE.crit.color })]),
      { empty: 'Everything that should be running is running.' }
    )
    sh.gap()
    sh.section('Running')
    const groups = report.usageKey === 'groupname'
    // Newer windows_exporters no longer label a service with its display
    // name; the column is only headed when there is something in it.
    const named = report.running.some((s) => s.display && s.display !== s.name)
    if (!named) sh.spec.columns[1].width = 4
    const t = sh.table(
      [groups ? 'Process group' : 'Service', named ? 'Display name' : '', 'CPU', 'Memory', groups ? 'Processes' : ''],
      report.running.map((s, i) => [
        c(s.name, {}, i % 2),
        c(named ? s.display : '', { color: MUTED }, i % 2),
        c(s.cpu != null ? Number(s.cpu.toFixed(2)) : null, { numFmt: '0.0"%"' }, i % 2),
        c(s.memory != null ? s.memory / MB : null, { numFmt: FMT.mb }, i % 2),
        c(s.processes, { numFmt: FMT.int }, i % 2),
      ]),
      { right: [2, 3, 4], empty: 'No usage data from this host.' }
    )
    if (report.running.length) {
      sh.spec.dataBars.push({ range: `C${t.first}:C${t.last}`, color: '8B9CF9' })
      sh.spec.autoFilter = `A${t.head}:E${t.last}`
      sh.note(
        report.os === 'windows'
          ? 'CPU is a share of one core. Services that share one svchost process each show that process\'s usage, which the exporter cannot split between them.'
          : 'CPU is a share of one core, per process group.'
      )
    }
    sheets.push(sh.spec)
  }

  // --- Updates -------------------------------------------------------------
  if (has('Updates')) {
    const sh = new Sheet('Updates', { tab: TAB.updates, widths: [60, 22, 22, 10] })
    sh.title(`${server.name} · updates`, subtitle, basis)
    if (!report.updatesTracked) {
      sh.note('This host does not report updates.')
    } else {
      const facts = [
        ['Pending', reading.updateCount ? Math.round(reading.updateCount.value) : report.updates.length],
        ['Security', reading.updatesSecurity ? Math.round(reading.updatesSecurity.value) : null],
        ['Reboot required', report.reboot == null ? null : report.reboot === 1 ? 'Yes' : 'No'],
        ['Last checked', report.checkedAt ? localDate(report.checkedAt) : null],
      ].filter(([, v]) => v != null)
      sh.table(
        ['Summary', 'Value'],
        facts.map(([k, v], i) => [c(k, S.label, i % 2), c(v, v instanceof Date ? { numFmt: FMT.when, align: 'left' } : { align: 'left' }, i % 2)])
      )
      sh.gap()
      const t = sh.table(
        ['Item', 'Version', 'Source', 'Security'],
        report.updates.map((u, i) => [
          c(u.title, { wrap: true }, i % 2),
          c(u.version, {}, i % 2),
          c(u.source, {}, i % 2),
          u.security ? c('Yes', { bold: true, fill: TONE.warn.fill, color: TONE.warn.color, align: 'center' }) : c('', {}, i % 2),
        ]),
        { empty: 'Nothing pending.' }
      )
      if (report.updates.length) sh.spec.autoFilter = `A${t.head}:D${t.last}`
    }
    sheets.push(sh.spec)
  }

  // --- Alerts --------------------------------------------------------------
  {
    const sh = new Sheet('Alerts', { tab: TAB.alerts, widths: [50, 26, 11, 10, 17, 12, 10] })
    sh.title(`${server.name} · alerts`, subtitle)
    const sev = { critical: 'crit', warning: 'warn', info: 'info' }
    const alerts = report.alerts || []
    sh.table(
      ['Summary', 'Alert', 'Severity', 'State', 'Since', 'Reading', 'Limit'],
      alerts.map((a, i) => {
        const t = TONE[sev[a.severity] || 'none']
        return [
          c(a.summary || a.name, { wrap: true }, i % 2),
          c(a.name, { color: MUTED }, i % 2),
          c(a.severity ? a.severity.toUpperCase() : '', { bold: true, fill: t.fill, color: t.color, align: 'center' }),
          c(a.state === 'pending' ? 'Pending' : 'Firing', {}, i % 2),
          c(localDate(a.startsAt), { numFmt: FMT.when }, i % 2),
          c(a.value || '', { align: 'right' }, i % 2),
          c(a.threshold || '', { align: 'right' }, i % 2),
        ]
      }),
      { right: [5, 6], empty: report.alerts == null ? 'Not collected: Prometheus did not answer.' : 'Nothing firing or pending for this server.' }
    )
    sh.spec.landscape = true
    sheets.push(sh.spec)
  }

  // --- Activity --------------------------------------------------------------
  // As the server page's Activity card: a session per block - who, from
  // where, start and end - then each step in it; failed sign-ins apart.
  if (report.activity !== undefined) {
    const sh = new Sheet('Activity', { tab: TAB.history, widths: [30, 17, 13, 70] })
    const { sessions, failed } = groupSessions(report.activity || [])
    sh.title(
      `${server.name} · activity, last ${formatDuration(report.rangeMinutes * 60)}`,
      subtitle,
      'Every session, newest first: its sign-in, each command and elevation, and its sign-out.'
    )
    const rows = []
    for (const s of sessions) {
      const who = [s.user || '—', s.source && `from ${s.source}`, s.method].filter(Boolean).join(' · ')
      const span = `${s.start ? stamp(s.start) : 'sign-in not seen'} → ${s.end ? stamp(s.end) : 'still signed in'}`
      rows.push([c(who, { bold: true }), c(null), c(null), c(`${span} · ${s.commands} commands · ${s.elevations} elevations`, { bold: true })])
      s.events.forEach((e, i) =>
        rows.push([
          c('', {}, i % 2),
          c(localDate(e.at), { numFmt: FMT.when }, i % 2),
          c(activityKindLabel(e.kind), {}, i % 2),
          c(e.detail || '', {}, i % 2),
        ])
      )
    }
    for (const f of failed) {
      const tone = TONE.warn
      rows.push([
        c([f.user || 'unknown', f.source && `from ${f.source}`, f.method].filter(Boolean).join(' · '), { bold: true }),
        c(localDate(f.times[f.times.length - 1]), { numFmt: FMT.when }),
        c(`${f.times.length} failed`, { bold: true, fill: tone.fill, color: tone.color }),
        c(`Failed sign-ins, last at the time shown`),
      ])
    }
    sh.table(['Session', 'When', 'What', 'Detail'], rows, { empty: 'No activity in this range.' })
    sheets.push(sh.spec)
  }

  // --- Alert history -------------------------------------------------------
  if (report.alertHistory !== undefined) {
    const sh = new Sheet('Alert history', { tab: TAB.history, widths: [30, 11, 17, 17, 14, 12] })
    const hist = report.alertHistory
    sh.title(
      `${server.name} · alert history, last ${hist?.days ?? ALERT_HISTORY_DAYS} days`,
      subtitle,
      hist ? `Every time an alert fired, newest first. Start and end are to within ${formatDuration(hist.step)}.` : undefined
    )
    const sev = { critical: 'crit', warning: 'warn', info: 'info' }
    const episodes = hist?.episodes || []
    const t = sh.table(
      ['Alert', 'Severity', 'Fired', 'Ended', 'Lasted', 'Still firing'],
      episodes.map((e, i) => {
        const tone = TONE[sev[e.severity] || 'none']
        return [
          c(e.alertname, { bold: true }, i % 2),
          c(e.severity ? e.severity.toUpperCase() : '', { bold: true, fill: tone.fill, color: tone.color, align: 'center' }),
          c(localDate(e.from), { numFmt: FMT.when }, i % 2),
          c(e.to != null ? localDate(e.to) : null, { numFmt: FMT.when }, i % 2),
          c(formatDuration(e.duration), { align: 'right' }, i % 2),
          e.firing ? c('Yes', { bold: true, fill: TONE.crit.fill, color: TONE.crit.color, align: 'center' }) : c('', {}, i % 2),
        ]
      }),
      { right: [4], empty: hist == null ? 'Not collected: Prometheus did not answer.' : 'Nothing fired on this server in the last 30 days.' }
    )
    if (episodes.length) {
      sh.spec.autoFilter = `A${t.head}:F${t.last}`
      sh.spec.freeze = { rows: t.head }
    }
    sheets.push(sh.spec)
  }

  // --- Addresses -----------------------------------------------------------
  {
    const sh = new Sheet('Addresses', { tab: TAB.addresses, widths: [22, 12, 30, 12, 17, 17, 50] })
    sh.title(`${server.name} · addresses`, subtitle)
    const addresses = (server.addresses || [server.address]).filter(Boolean)
    const targetsOf = (a) => (report.targets || []).filter((t) => String(t.labels?.instance || '').startsWith(`${a}:`))
    sh.table(
      ['Address', 'Role', 'Target', 'Answering', 'Last scrape', 'Last reported', 'Last error'],
      addresses.flatMap((a, i) => {
        const targets = targetsOf(a)
        const role = [i === 0 ? 'Primary' : '', String(server.instance || '').startsWith(`${a}:`) ? 'In use' : ''].filter(Boolean).join(' · ')
        const seen = server.address_seen?.[a] ? Date.parse(server.address_seen[a]) : null
        const base = (t) => [
          c(a, { bold: true }, i % 2),
          c(role, {}, i % 2),
          c(t ? `${t.labels.instance} (${t.labels.job})` : `${a}:${server.port}`, {}, i % 2),
          t
            ? c(t.health === 'up' ? 'Yes' : 'No', { bold: true, align: 'center', ...(t.health === 'up' ? TONE.ok : TONE.crit) })
            : c(report.targets == null ? 'Unknown' : 'Not scraped', { align: 'center', color: MUTED }, i % 2),
          c(t?.lastScrape ? localDate(Date.parse(t.lastScrape)) : null, { numFmt: FMT.whenSec }, i % 2),
          c(localDate(seen), { numFmt: FMT.when }, i % 2),
          c(t?.lastError || '', { wrap: true, color: TONE.crit.color }, i % 2),
        ]
        return targets.length ? targets.map(base) : [base(null)]
      }),
      { empty: 'No addresses on record.' }
    )
    sh.spec.landscape = true
    sheets.push(sh.spec)
  }

  // --- Databases -----------------------------------------------------------
  // The Databases panel as a table: one row per database, the numbers as
  // numbers. Empty cells are what the engine does not report (SQL Server
  // has no connection ceiling; MySQL's size needs a collector that is off
  // by default). Not for a network device: nothing of ours runs on one.
  if (report.os !== 'network') {
    const sh = new Sheet('Databases', { tab: TAB.databases, widths: [26, 12, 20, 22, 13, 13, 11, 22, 11, 13, 12, 14, 11] })
    sh.title(`${server.name} · databases`, subtitle, basis)
    const tone = { ok: 'ok', warn: 'warn', crit: 'crit' }
    const t = sh.table(
      ['Database', 'Engine', 'Status', 'Version', 'Connections', 'Max connections', 'Cache hit', 'Replication', 'Lag (s)', 'Size', 'Deadlocks', 'Longest open (s)', 'Lock waits'],
      (report.databases || []).map((d, i) => {
        const r = d.reading
        const band = i % 2 === 1
        const status = tone[d.status.tone] ? toneCell(d.status.tone, band) : c(d.status.text, { color: MUTED }, band)
        if (tone[d.status.tone]) status.v = d.status.text
        return [
          c(d.label, { bold: true }, band),
          c(DB_ENGINES[d.engine]?.label || d.engine, {}, band),
          status,
          c(r.version ? `${r.version}${r.edition ? ` · ${r.edition}` : ''}` : '', {}, band),
          c(r.connections != null ? Math.round(r.connections) : null, { numFmt: FMT.int }, band),
          c(r.maxConnections != null ? Math.round(r.maxConnections) : null, { numFmt: FMT.int }, band),
          c(r.cacheHit != null && Number.isFinite(r.cacheHit) ? Number((r.cacheHit * 100).toFixed(1)) : null, { numFmt: FMT.pct }, band),
          c(r.replica === 1 ? 'Replica' : r.replica === 0 ? 'Primary' : '', {}, band),
          c(r.lag != null ? Math.round(r.lag) : null, { numFmt: FMT.int }, band),
          c(r.size != null ? r.size / GB : null, { numFmt: FMT.gb }, band),
          c(r.deadlocks != null ? Math.round(r.deadlocks) : null, { numFmt: FMT.int }, band),
          c(r.longest != null ? Math.round(r.longest) : null, { numFmt: FMT.int }, band),
          c(r.lockWaits != null ? Math.round(r.lockWaits) : null, { numFmt: FMT.int }, band),
        ]
      }),
      { right: [4, 5, 6, 8, 9, 10, 11, 12], empty: 'This machine lists no databases.' }
    )
    if (report.databases?.length) {
      sh.spec.freeze = { rows: t.head }
      sh.note(`Deadlocks are counted over the page's range (the last ${rangeText(report.rangeMinutes)}). Sizes in GB of 1024³ bytes. Read by the agent on each machine (in postgres_exporter's and mysqld_exporter's names) and, for SQL Server, from its performance counters.`)
    }
    sh.spec.landscape = true
    sheets.push(sh.spec)
  }

  // --- Charts --------------------------------------------------------------
  {
    const columns = report.history.charts.flatMap((chart) =>
      chart.series.map((s) => ({ chart, name: s.name === chart.title ? chart.title : s.name, points: s.points }))
    )
    const sh = new Sheet('Charts', { tab: TAB.charts, widths: [17, ...columns.map((col) => Math.min(30, Math.max(12, col.name.length * 0.9)))] })
    sh.title(
      `${server.name} · charts, last ${rangeText(report.rangeMinutes)}`,
      subtitle,
      `One row every ${formatDuration(report.history.step)}, from ${stamp(report.history.start)} to ${stamp(report.history.end)}.`
    )
    if (!columns.length) {
      sh.note('Prometheus holds no history for this host over the range.')
    } else {
      const unitWord = { percent: '%', 'bytes/sec': 'B/s', celsius: '°C', count: '', seconds: 's' }
      const head = sh.add(
        [
          { v: 'Time', style: S.head },
          ...columns.map((col) => ({
            v: `${col.name}${unitWord[col.chart.unit] ? ` (${unitWord[col.chart.unit]})` : ''}`,
            style: { ...S.headRight, wrap: true },
          })),
        ],
        32
      )
      // One row per sample time across every series: a sensor that started
      // reporting halfway through leaves its early cells empty rather than
      // shifting everything after it.
      const times = [...new Set(columns.flatMap((col) => col.points.map((p) => p.t)))].sort((a, b) => a - b)
      const at = columns.map((col) => new Map(col.points.map((p) => [p.t, p.v])))
      const fmt = { percent: FMT.pct, 'bytes/sec': FMT.rate, celsius: FMT.temp, count: FMT.num }
      const { step } = report.history
      times.forEach((t, i) => {
        sh.add([
          c(localDate(t), { numFmt: step < 60 ? FMT.whenSec : FMT.when }, i % 2),
          ...columns.map((col, j) => {
            const v = at[j].get(t)
            return c(v == null ? null : Number(v.toFixed(2)), { numFmt: fmt[col.chart.unit] || FMT.num }, i % 2)
          }),
        ])
      })
      sh.spec.freeze = { rows: head, cols: 1 }
      sh.spec.autoFilter = `A${head}:${col(columns.length)}${sh.row}`
    }
    sh.spec.landscape = true
    sheets.push(sh.spec)
  }

  // --- Availability --------------------------------------------------------
  {
    const sh = new Sheet('Availability', { tab: TAB.availability, widths: [14, 14, 16, 16, 12] })
    sh.title(`${server.name} · availability`, subtitle)
    availabilitySheet(sh, report.availability == null ? null : [{ availability: report.availability }], {
      label: () => null,
    })
    sheets.push(sh.spec)
  }

  return sheets
}

const rangeText = (minutes) =>
  minutes % 1440 === 0 ? `${minutes / 1440} day${minutes === 1440 ? '' : 's'}` : minutes % 60 === 0 ? `${minutes / 60} hour${minutes === 60 ? '' : 's'}` : `${minutes} minutes`

/** A safe file name: the server's name and the local date and time. */
export function workbookFileName(server, now = Date.now()) {
  const safe = String(server.name || server.id).replace(/[^A-Za-z0-9._-]+/g, '-')
  return `unidash-${safe}-${stamp(now).replace(' ', '-').replace(':', '')}.xlsx`
}

/**
 * The button's whole job: gather, lay out, write. `{ blob, name }`.
 * xlsx.js arrives on the first press, as its own chunk.
 */
export async function buildServerWorkbook(server, { asOf = null, rangeMinutes = 60, signal, link = null } = {}) {
  const [report, { buildWorkbook, XLSX_MIME }] = await Promise.all([
    gatherServerReport(server, { asOf, rangeMinutes, signal }),
    import('../xlsx.js'),
  ])
  const bytes = buildWorkbook({ sheets: workbookSheets(report, { link }), title: `UniDash · ${server.name}` })
  return { blob: new Blob([bytes], { type: XLSX_MIME }), name: workbookFileName(server, report.generatedAt) }
}
