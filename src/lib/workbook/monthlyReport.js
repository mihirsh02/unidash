// --- The monthly availability report ----------------------------------------
// "Monthly report" on the Availability view: one calendar month's figures as
// a workbook, for the people who ask per month rather than per week.
//
//   Summary        the fleet's figure, then a row per domain (and per kind of
//                  network device), then the machines that let the month down
//   <each domain>  a row per server in it, worst first, and the domain's total
//   <each kind>    the same for the network side, which has no domains: its
//                  devices by kind (switches, routers, ...), in the order
//                  lib/deviceTypes.js lists them
//
// The figures are the API's (GET /api/reports/monthly, backend/app/monthly.py)
// - the same month, the same arithmetic and the same narrowing to what this
// account may see as the Cliq card the 1st brings - not asked again from
// here: a calendar month in the server's zone is a question the browser,
// with its own clock and its own zone, would answer a few hours out.
//
// The same two halves as every workbook here: fetchMonthlyReport asks,
// monthlySheets lays out and is pure (tested without a network). The writer
// (xlsx.js) arrives with the first press.
// ---------------------------------------------------------------------------

import { formatDuration } from '../format.js'
import { AVAILABILITY_NOTE, availabilityLevel } from '../availability.js'
import { request } from '../inventory.js'
import { S, Sheet, TAB, c, col, stamp, toneCell, utcOffset } from './blocks.js'

/** The month's figures for the machines this account may see. Rejects with the API's reason. */
function fetchMonthlyReport(month, signal) {
  return request(`/reports/monthly?month=${encodeURIComponent(month)}`, { signal })
}

// A percentage cut to two places rather than rounded, so a machine that was
// down at all never shows 100.00% - the Availability sheet's rule (blocks.js).
const pct = (percent) => (percent == null ? null : Math.floor(percent * 100) / 100)
const PCT = { numFmt: '0.00"%"' }
const down = (seconds) => (seconds > 0 ? formatDuration(seconds) : 'Never down')
const level = (percent) => (percent == null ? null : availabilityLevel({ percent }))
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

/** "31 days" - the month's length, from its seconds. */
function daysText(seconds) {
  return plural(Math.round(seconds / 86400), 'day')
}

/** What the month's figures rest on, said once on every sheet. */
function basisText(report) {
  const parts = [`${report.label}: ${daysText(report.seconds)} from midnight on the 1st, ${report.zone}.`]
  if (!report.complete) parts.push(`The month is not over: figures up to ${stamp(report.until * 1000)}.`)
  const span = report.until - report.start
  if (span > 0 && report.recorded_seconds < span * 0.98) {
    parts.push(
      `Prometheus holds ${formatDuration(report.recorded_seconds)} of the month; the rest is before its retention or was not recorded.`
    )
  }
  return parts.join(' ')
}

/**
 * The rows of a table of groups (domains, kinds, or the two sides): name,
 * count, figures, status. `noun` counts the unreachable, unless a group
 * brings its own.
 */
function groupRows(groups, noun) {
  return groups.map((g, i) => {
    const band = i % 2 === 1
    const t = g.total
    return [
      c(g.name, { bold: true }, band),
      c(t.count, { numFmt: '#,##0' }, band),
      c(pct(t.percent), PCT, band),
      c(down(t.down_seconds), {}, band),
      c(t.outages, { numFmt: '#,##0' }, band),
      c(t.unreachable ? plural(t.unreachable, g.noun || noun) : '', {}, band),
      t.percent == null ? c('', {}, band) : toneCell(level(t.percent), band),
    ]
  })
}

const GROUP_HEAD = (first, noun) => [first, `${noun[0].toUpperCase()}${noun.slice(1)}s`, 'Availability', 'Down for', 'Outages', 'Unreachable', 'Status']

/** A state the row's machine is parked in, as the dashboard says it. */
const STATE_WORD = { pending: 'Pending approval', inactive: 'Inactive', archived: 'Archived', trashed: 'In trash', removed: 'No longer in the inventory' }

/**
 * The workbook's sheets, from GET /api/reports/monthly's answer. Pure.
 *
 * @param report       the API's report
 * @param generatedAt  when the export was made, for the subtitle
 */
export function monthlySheets(report, { generatedAt = Date.now() } = {}) {
  const offset = utcOffset(generatedAt)
  const subtitle = `Generated ${stamp(generatedAt)} (${offset}) · the machines this account can see`
  const basis = basisText(report)
  const sides = [
    report.servers && { key: 'servers', side: report.servers, noun: 'server', by: 'Domain', title: 'Servers' },
    report.network && { key: 'network', side: report.network, noun: 'device', by: 'Kind', title: 'Network devices' },
  ].filter(Boolean)
  const sheets = []

  // --- Summary -------------------------------------------------------------
  {
    const sh = new Sheet('Summary', { tab: TAB.overview, widths: [30, 12, 14, 16, 11, 18, 12] })
    sh.title(`Availability · ${report.label}`, subtitle, basis)
    sh.section('Fleet')
    sh.table(
      ['', 'Machines', 'Availability', 'Down for', 'Outages', 'Unreachable', 'Status'],
      groupRows(sides.map(({ side, noun, title }) => ({ name: title, total: side.total, noun }))),
      { right: [1, 2, 4], empty: 'Nothing this account can see.' }
    )
    for (const { side, noun, by, title } of sides) {
      sh.gap()
      sh.section(`${title} by ${by.toLowerCase()}`)
      sh.table(GROUP_HEAD(by, noun), groupRows(side.groups, noun), { right: [1, 2, 4], empty: `No ${noun} has a record for the month.` })
    }
    for (const { side, noun, title } of sides) {
      sh.gap()
      sh.section(`${title}: least available`)
      sh.table(
        [noun === 'server' ? 'Server' : 'Device', noun === 'server' ? 'Domain' : 'Kind', 'Availability', 'Down for', 'Outages', 'Recorded', 'Status'],
        side.worst.map((r, i) => {
          const band = i % 2 === 1
          return [
            c(r.name, { bold: true }, band),
            c(side.groups.find((g) => g.key === r.group)?.name || '', {}, band),
            c(pct(r.percent), PCT, band),
            c(down(r.down_seconds), {}, band),
            c(r.outages, { numFmt: '#,##0' }, band),
            c(formatDuration(r.covered_seconds), {}, band),
            toneCell(level(r.percent), band),
          ]
        }),
        { right: [2, 4], empty: `Every ${noun} answered throughout the month.` }
      )
    }
    sh.note(
      `${AVAILABILITY_NOTE} An outage is each time a machine went from answering to not; one already under way when the month began counts in the month it started. Machines with no record for the month are not listed.`
    )
    sheets.push(sh.spec)
  }

  // --- A sheet per domain, and per kind of device --------------------------
  for (const { side, noun } of sides) {
    for (const g of side.groups) {
      const sh = new Sheet(g.name, { tab: TAB.availability, widths: [28, 22, 14, 16, 11, 16, 12] })
      sh.title(`${g.name} · ${report.label}`, subtitle, basis)
      const rows = g.servers.map((r, i) => {
        const band = i % 2 === 1
        return [
          c(r.name, { bold: true }, band),
          c(STATE_WORD[r.state] || '', S.label, band),
          c(pct(r.percent), PCT, band),
          c(down(r.down_seconds), {}, band),
          c(r.outages, { numFmt: '#,##0' }, band),
          c(formatDuration(r.covered_seconds), {}, band),
          toneCell(level(r.percent), band),
        ]
      })
      const t = sh.table([noun === 'server' ? 'Server' : 'Device', 'State', 'Availability', 'Down for', 'Outages', 'Recorded', 'Status'], rows, {
        right: [2, 4],
        empty: `No ${noun} has a record for the month.`,
      })
      const total = g.total
      sh.add([
        c(`All ${plural(total.count, noun)}`, S.total),
        c('', S.total),
        c(pct(total.percent), { ...S.total, ...PCT }),
        c(down(total.down_seconds), S.total),
        c(total.outages, { ...S.total, numFmt: '#,##0' }),
        c('', S.total),
        c('', S.total),
      ])
      if (rows.length) {
        sh.spec.freeze = { rows: t.head }
        sh.spec.autoFilter = `A${t.head}:${col(6)}${t.last}`
      }
      sh.note('An inactive machine is listed under the active ones and not named among the least available: nobody expects it on. Its figures cover the time it was active.')
      sheets.push(sh.spec)
    }
  }
  return sheets
}

/** "unidash-availability-2026-08.xlsx". */
export const monthlyFileName = (report) => `unidash-availability-${report.month}.xlsx`

/** The button's whole job: ask, lay out, write. `{ blob, name }`. */
export async function buildMonthlyWorkbook(month, { signal, generatedAt = Date.now() } = {}) {
  const [report, { buildWorkbook, XLSX_MIME }] = await Promise.all([fetchMonthlyReport(month, signal), import('../xlsx.js')])
  const bytes = buildWorkbook({ sheets: monthlySheets(report, { generatedAt }), title: `UniDash · availability · ${report.label}` })
  return { blob: new Blob([bytes], { type: XLSX_MIME }), name: monthlyFileName(report) }
}
