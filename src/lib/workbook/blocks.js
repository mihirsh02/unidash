// ---------------------------------------------------------------------------
// The workbook's building blocks
// ---------------------------------------------------------------------------
// What every UniDash workbook is laid out with - the server's Export data,
// the fleet's (lib/fleetWorkbook.js) and the audit log's: the palette and
// number formats, a styled cell, the Sheet builder, local times for a
// program with no time zones, and the Availability table the server and
// fleet workbooks share. One look for every file, so a reader moving
// between them sees one report.
// ---------------------------------------------------------------------------

import { formatDuration } from '../format.js'
import { AVAILABILITY_NOTE, WINDOWS, availabilityLevel } from '../availability.js'

// --- Look --------------------------------------------------------------------
// A light, printable palette: the dashboard's own dark theme would be a
// black page on paper. Slate for structure, the page's green / amber / red
// for the readings.

const INK = '1E293B'
export const MUTED = '64748B'
const HEAD = '1E293B'
const BAND = 'F1F5F9'
const RULE = 'CBD5E1'
export const LINK = '2563EB'

export const TONE = {
  ok: { fill: 'DCFCE7', color: '166534' },
  warn: { fill: 'FEF3C7', color: '92400E' },
  crit: { fill: 'FEE2E2', color: '991B1B' },
  info: { fill: 'E0F2FE', color: '075985' },
  none: { fill: 'F1F5F9', color: '475569' },
}
const TONE_WORD = { ok: 'OK', warn: 'Warning', crit: 'Critical' }

export const TAB = {
  overview: '2563EB',
  specs: 'C792EA',
  partitions: 'E7656E',
  readings: '64748B',
  temps: 'FF8A5B',
  services: '8B9CF9',
  updates: '4FD1E0',
  alerts: 'FFB454',
  history: 'F59E0B',
  addresses: '7FDBCA',
  databases: '5AA9FF',
  charts: '3FD68B',
  audit: '64748B',
  interfaces: '4FD1E0',
  availability: '22C55E',
}

export const FMT = {
  pct: '0.0"%"',
  gb: '#,##0.00" GB"',
  mb: '#,##0.0" MB"',
  int: '#,##0',
  num: '#,##0.00',
  temp: '0.0"°C"',
  when: 'yyyy-mm-dd hh:mm',
  whenSec: 'yyyy-mm-dd hh:mm:ss',
  rate: '#,##0" B/s"',
  mbps: '#,##0.0" Mb/s"',
}

export const S = {
  title: { bold: true, size: 18, color: INK },
  subtitle: { size: 10, color: MUTED },
  section: { bold: true, size: 12, color: INK, border: { bottom: 'medium', color: INK } },
  head: { bold: true, color: 'FFFFFF', fill: HEAD, valign: 'center' },
  headRight: { bold: true, color: 'FFFFFF', fill: HEAD, valign: 'center', align: 'right' },
  note: { italic: true, size: 9, color: MUTED, wrap: true, valign: 'top' },
  label: { color: MUTED },
  total: { bold: true, border: { top: 'thin', color: INK } },
}

export const GB = 1024 ** 3
export const MB = 1024 ** 2

/** A cell with a style, and the band's fill under it on odd rows. */
export function c(v, style = {}, band = false) {
  const fill = band && !style.fill ? { fill: BAND } : null
  return { v, style: { border: { bottom: 'thin', color: RULE }, ...fill, ...style } }
}

/** The reading's status cell - the words and colours the page uses. */
export function toneCell(status, band) {
  if (!status) return c('', {}, band)
  const t = TONE[status]
  return c(TONE_WORD[status] || status, { bold: true, fill: t.fill, color: t.color, align: 'center' })
}

/**
 * A sheet under construction: rows appended in order, with the merges,
 * filters and bars that need to know where they landed.
 */
export class Sheet {
  constructor(name, { tab, widths }) {
    this.spec = { name, tabColor: tab, columns: widths.map((width) => ({ width })), rows: [], merges: [], dataBars: [], colorScales: [] }
    this.span = widths.length
  }

  get row() {
    return this.spec.rows.length
  }

  add(cells, height) {
    this.spec.rows.push(height ? { cells, height } : cells)
    return this.row
  }

  gap() {
    this.add([])
  }

  /** A line of text across the sheet. */
  line(text, style, height) {
    const r = this.add([{ v: text, style }], height)
    if (this.span > 1) this.spec.merges.push(`A${r}:${col(this.span - 1)}${r}`)
    return r
  }

  title(name, subtitle, basis) {
    this.line(name, S.title, 28)
    this.line(subtitle, S.subtitle)
    if (basis) this.line(basis, S.subtitle)
    this.gap()
  }

  section(text) {
    const r = this.add(Array.from({ length: this.span }, (_, i) => ({ v: i === 0 ? text : null, style: S.section })), 20)
    return r
  }

  /**
   * A header and its rows. `right` names the columns whose header sits
   * right, over numbers. Returns the first and last data row (1-based) for
   * the caller's filters and bars; both equal the header row when empty.
   */
  table(header, rows, { right = [], empty = 'None' } = {}) {
    const head = this.add(header.map((h, i) => ({ v: h, style: right.includes(i) ? S.headRight : S.head })), 20)
    if (!rows.length) {
      this.line(empty, S.note)
      return { head, first: head, last: head }
    }
    for (const cells of rows) this.add(cells)
    return { head, first: head + 1, last: this.row }
  }

  note(text) {
    this.line(text, S.note, Math.max(15, Math.ceil(text.length / 110) * 13))
  }
}

export const col = (i) => {
  let s = ''
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s
  return s
}

// --- Time --------------------------------------------------------------------

/** A JS time as the reader's wall clock, for Excel, which has no zones. */
export const localDate = (ms) => (ms == null || !Number.isFinite(ms) ? null : new Date(ms - new Date(ms).getTimezoneOffset() * 60_000))

/** "UTC+05:30" for the reader's offset at `ms`. */
export function utcOffset(ms) {
  const minutes = -new Date(ms).getTimezoneOffset()
  const sign = minutes < 0 ? '-' : '+'
  const m = Math.abs(minutes)
  return `UTC${sign}${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

export const stamp = (ms) => {
  const d = localDate(ms)
  return d ? d.toISOString().slice(0, 16).replace('T', ' ') : ''
}

/**
 * The Availability table, one row per window per machine - shared with the
 * fleet workbook (lib/fleetWorkbook.js), which lists every server. `rows` is
 * `[{ availability: { d7, d30 }, ... }]`, or null when the figures could not
 * be asked; `label(row)` names the machine, or null for a one-server sheet.
 */
export function availabilitySheet(sh, rows, { label }) {
  if (rows == null) {
    sh.note('Not collected: Prometheus did not answer.')
    return
  }
  const named = rows.some((r) => label(r) != null)
  const header = [...(named ? ['Server'] : []), 'Window', 'Availability', 'Down for', 'Recorded', 'Status']
  const body = rows.flatMap((r, i) =>
    WINDOWS.map((w) => {
      const a = r.availability?.[w.id] || null
      const band = i % 2 === 1
      const level = availabilityLevel(a)
      return [
        ...(named ? [c(label(r), { bold: true }, band)] : []),
        c(w.label, S.label, band),
        // A number, so it sorts - cut to two places rather than rounded, so
        // a machine that was down at all never shows 100.00%.
        c(a ? Math.floor(a.percent * 100) / 100 : null, { numFmt: '0.00"%"' }, band),
        c(a ? formatDuration(a.downSeconds) : '', {}, band),
        c(a ? formatDuration(a.coveredSeconds) : 'No record', {}, band),
        a ? toneCell(level, band) : c('', {}, band),
      ]
    })
  )
  const pct = named ? 2 : 1
  const t = sh.table(header, body, { right: [pct], empty: 'No servers.' })
  if (body.length) {
    if (named) sh.spec.autoFilter = `A${t.head}:${col(header.length - 1)}${t.last}`
    sh.spec.freeze = { rows: t.head }
  }
  sh.note(AVAILABILITY_NOTE)
}
