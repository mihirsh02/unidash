// --- The audit log -----------------------------------------------------------
// The same writer and the same look for the audit log viewer's "Export data"
// (components/AuditLog.jsx): one sheet, a row per entry, newest first,
// with the header frozen and a filter on every column - which is most of
// what anyone does with an audit trail once it is in a spreadsheet.

import { detailText, filtersText } from '../audit.js'
import { FMT, Sheet, TAB, c, localDate, stamp, utcOffset } from './blocks.js'

/**
 * The audit export's one sheet. Pure.
 *
 * @param entries      rows from GET /api/audit, newest first
 * @param generatedAt  when the export was made
 * @param filters      the dialog's filters, named in the heading
 * @param total        how many rows the filters select, when more were not read
 */
export function auditSheets(entries, { generatedAt, filters = {}, total = entries.length } = {}) {
  const offset = utcOffset(generatedAt)
  const sh = new Sheet('Audit log', { tab: TAB.audit, widths: [19, 16, 26, 30, 80] })
  const basis =
    total > entries.length
      ? `${entries.length} of the ${total} entries selected, newest first. Times are local (${offset}).`
      : `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}, newest first. Times are local (${offset}).`
  sh.title('UniDash audit log', `${filtersText(filters)} · generated ${stamp(generatedAt)} (${offset})`, basis)
  const rows = entries.map((e, i) => {
    const band = i % 2 === 1
    return [
      c(localDate(Date.parse(e.at)), { numFmt: FMT.whenSec }, band),
      c(e.actor || '', {}, band),
      c(e.action, {}, band),
      c(e.subject || '', {}, band),
      c(detailText(e.detail), {}, band),
    ]
  })
  const { head, last } = sh.table(['When', 'Who', 'Action', 'Subject', 'Detail'], rows, { empty: 'No entries match these filters.' })
  sh.spec.freeze = { rows: head, cols: 0 }
  if (rows.length) sh.spec.autoFilter = `A${head}:E${last}`
  return [sh.spec]
}

/** "unidash-audit-2026-09-26-1402.xlsx", in the reader's local time. */
export const auditFileName = (now = Date.now()) => `unidash-audit-${stamp(now).replace(' ', '-').replace(':', '')}.xlsx`

/** The audit export's file: `{ blob, name }`. The writer arrives on the first press. */
export async function buildAuditWorkbook(entries, { generatedAt = Date.now(), filters, total } = {}) {
  const { buildWorkbook, XLSX_MIME } = await import('../xlsx.js')
  const bytes = buildWorkbook({ sheets: auditSheets(entries, { generatedAt, filters, total }), title: 'UniDash · audit log' })
  return { blob: new Blob([bytes], { type: XLSX_MIME }), name: auditFileName(generatedAt) }
}
