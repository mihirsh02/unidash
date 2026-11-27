// The Availability view's "Monthly report" (lib/workbook/monthlyReport.js):
// what is asked - one GET for the month, the figures being the API's - and
// the workbook's shape: a summary sheet, then a sheet per domain and per kind
// of network device. The report is tests/support/monthly-report.json, which
// the backend's own test (backend/tests/test_monthly.py) checks is exactly
// what backend/app/monthly.py answers for the same month, so the two sides
// cannot drift apart unnoticed.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildMonthlyWorkbook, monthlyFileName, monthlySheets } from '../src/lib/workbook/monthlyReport.js'
import { previousMonth, thisMonth } from '../src/lib/availability.js'
import { buildWorkbook } from '../src/lib/xlsx.js'

const REPORT = JSON.parse(readFileSync(new URL('./support/monthly-report.json', import.meta.url), 'utf8'))
const T = Date.UTC(2026, 8, 27, 10, 0, 0)

let requests = []
const realFetch = globalThis.fetch
globalThis.window ??= { location: { origin: 'http://localhost' } }
afterEach(() => {
  globalThis.fetch = realFetch
  requests = []
})

const cellsOf = (row) => (Array.isArray(row) ? row : row.cells)
const values = (sheet) => sheet.rows.map((r) => cellsOf(r).map((c) => (c && typeof c === 'object' && !(c instanceof Date) ? c.v : c)))
const text = (sheet) => values(sheet).flat().filter((v) => typeof v === 'string').join('\n')

test('a summary sheet, then one per domain and one per kind of device', () => {
  const sheets = monthlySheets(REPORT, { generatedAt: T })
  assert.deepEqual(sheets.map((s) => s.name), ['Summary', 'Apps', 'Data', 'No domain', 'Switches', 'UPSs'])
  const summary = values(sheets[0])
  assert.equal(summary[0][0], 'Availability · August 2026')
  assert.match(text(sheets[0]), /August 2026: 31 days from midnight on the 1st, Asia\/Kolkata\./)
  for (const section of ['Fleet', 'Servers by domain', 'Network devices by kind', 'Servers: least available', 'Network devices: least available']) {
    assert.ok(summary.some((r) => r[0] === section), `no ${section} section`)
  }
  // The fleet's two halves, each one row.
  const servers = summary.find((r) => r[0] === 'Servers')
  assert.deepEqual(servers.slice(1, 6), [5, 99.83, '3h 50m', 4, '2 servers'])
  assert.equal(summary.find((r) => r[0] === 'Network devices')[5], '1 device')
  // Domains by name, the unfiled last; the worst named, parked machines not.
  const byDomain = summary.findIndex((r) => r[0] === 'Servers by domain')
  assert.deepEqual(summary.slice(byDomain + 2, byDomain + 5).map((r) => r[0]), ['Apps', 'Data', 'No domain'])
  const worst = summary.findIndex((r) => r[0] === 'Servers: least available')
  assert.deepEqual(summary.slice(worst + 2, worst + 4).map((r) => r.slice(0, 2)), [['web-01', 'Apps'], ['db-01', 'Data']])
  assert.ok(!summary.slice(worst + 2, worst + 5).some((r) => r[0] === 'spare'))
})

test('a domain sheet: its servers worst first, cut not rounded, and its total', () => {
  const sheets = monthlySheets(REPORT, { generatedAt: T })
  const apps = sheets.find((s) => s.name === 'Apps')
  const rows = values(apps)
  const head = rows.find((r) => r[0] === 'Server')
  assert.deepEqual(head, ['Server', 'State', 'Availability', 'Down for', 'Outages', 'Recorded', 'Status'])
  const web = rows.find((r) => r[0] === 'web-01')
  assert.deepEqual(web.slice(2, 5), [99.73, '2h', 2])
  assert.equal(web[6], 'Warning')
  assert.equal(rows.find((r) => r[0] === 'mail-01')[3], 'Never down')
  assert.deepEqual(rows.find((r) => r[0] === 'All 2 servers').slice(2, 5), [99.86, '2h', 2])
  assert.ok(apps.freeze && apps.autoFilter, 'the header stays put and filters')

  const unfiled = values(sheets.find((s) => s.name === 'No domain'))
  assert.equal(unfiled.find((r) => r[0] === 'spare')[1], 'Inactive')
  assert.equal(unfiled.find((r) => r[0] === 'old-box')[1], 'No longer in the inventory')

  const ups = values(sheets.find((s) => s.name === 'UPSs'))
  assert.deepEqual(ups.find((r) => r[0] === 'Device').slice(0, 2), ['Device', 'State'])
  assert.deepEqual(ups.find((r) => r[0] === 'rack-ups').slice(2, 5), [99.93, '30m', 1])
})

test('a network account gets the network half only', () => {
  const sheets = monthlySheets({ ...REPORT, servers: null }, { generatedAt: T })
  assert.deepEqual(sheets.map((s) => s.name), ['Summary', 'Switches', 'UPSs'])
  assert.ok(!values(sheets[0]).some((r) => r[0] === 'Servers by domain'))
})

test('a month not over, or only partly on record, says so on every sheet', () => {
  const partial = { ...REPORT, complete: false, until: REPORT.start + 10 * 86400, recorded_seconds: 5 * 86400 }
  for (const sheet of monthlySheets(partial, { generatedAt: T })) {
    assert.match(text(sheet), /The month is not over/)
    assert.match(text(sheet), /Prometheus holds 5d of the month/)
  }
  assert.doesNotMatch(text(monthlySheets(REPORT, { generatedAt: T })[0]), /Prometheus holds/)
})

test('the button asks the API for the month once, and writes a workbook named for it', async () => {
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method || 'GET' })
    return { ok: true, status: 200, json: async () => REPORT }
  }
  const { blob, name } = await buildMonthlyWorkbook('2026-08', { generatedAt: T })
  assert.deepEqual(requests, [{ url: '/api/reports/monthly?month=2026-08', method: 'GET' }])
  assert.equal(name, 'unidash-availability-2026-08.xlsx')
  assert.equal(name, monthlyFileName(REPORT))
  assert.ok(blob.size > 1000)
  assert.ok(buildWorkbook({ sheets: monthlySheets(REPORT, { generatedAt: T }), title: 'x' }).length > 1000)
})

test('the refusal the API gives is the error the button gets', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ detail: 'October 2026 has not started yet' }) })
  await assert.rejects(buildMonthlyWorkbook('2026-10'), /has not started yet/)
})

test('the picker defaults to the month before, across a new year', () => {
  assert.equal(previousMonth(new Date(2027, 0, 15)), '2026-12')
  assert.equal(previousMonth(new Date(2026, 2, 31)), '2026-02')
  assert.equal(thisMonth(new Date(2026, 8, 27)), '2026-09')
})
