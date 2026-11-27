/**
 * "Export data": a server's whole page as one Excel workbook.
 *
 * ---------------------------------------------------------------------------
 * Why a workbook, and why these sheets.
 * ---------------------------------------------------------------------------
 * The CSV this replaces could only be one long sheet of titled blocks, every
 * number as text beside a unit, and no way to say which reading was the bad
 * one. A workbook can do what a reader opening it wants: a sheet per part of
 * the page, numbers that are numbers (a spreadsheet can sort, sum and chart
 * them) shown in the units the page uses, the readings over a limit
 * coloured as they are on screen, headers that stay put, filters on the long
 * tables, and the charts' history as columns ready to plot.
 *
 *   Overview        who the machine is, the five stat cards, what is inside
 *   Specifications  the panel's rows, then everything the host says about itself
 *   Interfaces      a network device's ports: state, speed, traffic, errors
 *   Partitions      every partition, with fill bars
 *   Readings        every scalar at the moment of export
 *   Temperatures    one row per sensor, against its part's limits
 *   Services        what should run and does not, then everything running
 *   Updates         what is pending, itemised where the exporter names them
 *   Alerts          what is firing or pending for this machine
 *   Alert history   every alert episode of the last 30 days
 *   Addresses       where it is reached, and which address answers
 *   Databases       each database it runs, as the Databases panel reads it
 *   Charts          every chart on the page as a time series, one column each
 *   Availability    how much of the last 7 and 30 days it answered
 *
 * A sheet about a part the machine's kind does not have is left out, as the
 * page leaves out its panel: a switch has no partitions, sensors, services
 * or updates, and a server has no interfaces table (OPTIONAL_SHEETS).
 *
 * A snapshot, like the page: every reading is from the moment of export, or
 * for a host that is down from its last successful scrape, and the history
 * covers the page's own range.
 *
 * Times are the reader's local wall clock, which is what the page shows; the
 * Overview names the offset. Excel has no time zones, so a UTC column would
 * be read as local anyway and be wrong by five and a half hours.
 *
 * In two halves, like the incident report: gatherServerReport asks the
 * questions and returns plain facts, workbookSheets turns facts into sheets
 * and is pure (tested without a network). The writer (xlsx.js) is loaded on
 * the first press, so the page never pays for it.
 *
 * The code is in lib/workbook/, and this module is what the rest of the
 * app imports it from - one module, so the export buttons, the audit
 * dialog and the fleet workbook share one lazily loaded chunk:
 *
 *   serverReport.js  gatherServerReport, the questions
 *   serverSheets.js  workbookSheets and buildServerWorkbook, the sheets
 *   auditLog.js      the audit log's export
 *   monthlyReport.js the Availability view's monthly report, one calendar
 *                    month's figures from the API (backend/app/monthly.py)
 *   blocks.js        the look, cells, the Sheet builder and local times,
 *                    shared with the fleet workbook (lib/fleetWorkbook.js)
 */

export { buildServerWorkbook, workbookFileName, workbookSheets } from './workbook/serverSheets.js'
export { auditFileName, auditSheets, buildAuditWorkbook } from './workbook/auditLog.js'
export { buildMonthlyWorkbook } from './workbook/monthlyReport.js'
export { availabilitySheet, localDate, utcOffset } from './workbook/blocks.js'

// The building blocks, for the fleet workbook (lib/fleetWorkbook.js): one
// look for both files, so a reader moving between them sees one report.
export { Sheet, c as cell, FMT, TONE, col, stamp, GB } from './workbook/blocks.js'
