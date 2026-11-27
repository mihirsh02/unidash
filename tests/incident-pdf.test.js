// The incident PDF, built for real: jsPDF runs under Node, so the report is
// gathered from a stubbed API, rendered, and read back as text
// (support/pdf.js). What is pinned is what somebody opening the file after an
// outage reads - the verdict, the scrape error in words, the readings and the
// alerts - and which questions were asked to get it: the window has to end at
// the last successful scrape, not at the moment the button was pressed.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, click, inAct } from './support/dom.js'
import { pdfPages, pdfText } from './support/pdf.js'

let h
let buildIncidentPdf
let incidentFileName
let ExportIncident
let ExportReport
let requests = []
let api = {}

// A fixed clock, so the report's timestamps can be asserted exactly.
const NOW_MS = Date.UTC(2026, 8, 26, 12, 0, 0)
const NOW = NOW_MS / 1000
const LAST_SEEN = NOW - 600

const server = (over = {}) => ({
  id: 'srv-1',
  name: 'db-01',
  os: 'linux',
  status: 'down',
  lastSeen: LAST_SEEN,
  lastError: 'Get "http://10.0.0.5:9100/metrics": dial tcp 10.0.0.5:9100: connect: connection refused',
  addresses: ['10.0.0.5', '192.168.1.5'],
  domain: 'Apps',
  ...over,
})

/** A range answer: `n` samples ending at the window's end, value by index. */
const matrix = (end, f, n = 20) => ({
  status: 'success',
  data: {
    resultType: 'matrix',
    result: [{ metric: { server_id: 'srv-1' }, values: Array.from({ length: n }, (_, i) => [end - (n - 1 - i) * 360, String(f(i))]) }],
  },
})

const json = (status, body) => ({ ok: status < 400, status, statusText: '', json: async () => body })

before(async () => {
  installDom()
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url), 'http://localhost')
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path: u.pathname, params: Object.fromEntries(u.searchParams), body })
    const handler = api[u.pathname]
    return handler ? handler(u, body) : json(404, { detail: 'not found' })
  }
  ;({ createElement: h } = await import('react'))
  ;({ buildIncidentPdf, incidentFileName } = await import('../src/lib/incident.js'))
  ;({ ExportIncident, ExportReport } = await import('../src/components/ExportButtons.jsx'))
})

afterEach(() => {
  requests = []
  api = {}
  document.body.innerHTML = ''
})

/** The run-up as Prometheus holds it: CPU idle, memory climbing to full, no disk. */
function serveRunUp({ alerts = [], uptime = null } = {}) {
  api['/api/prom/query_range'] = (u) => {
    const q = u.searchParams.get('query')
    const end = Number(u.searchParams.get('end'))
    if (q.includes('node_cpu_seconds_total')) return json(200, matrix(end, (i) => 10 + i))
    if (q.includes('MemAvailable')) return json(200, matrix(end, (i) => 80 + i))
    return json(200, { status: 'success', data: { resultType: 'matrix', result: [] } })
  }
  api['/api/alerts'] = () => json(200, alerts)
  api['/api/prom/batch'] = (_, body) =>
    json(200, {
      uptime: {
        status: 'success',
        data: { resultType: 'vector', result: uptime == null ? [] : [{ metric: { server_id: 'srv-1' }, value: [NOW, String(uptime)] }] },
      },
      ...Object.fromEntries(Object.keys(body.queries).filter((k) => k !== 'uptime').map((k) => [k, { status: 'success', data: { result: [] } }])),
    })
}

const alert = (name, serverId, severity = 'critical') => ({
  labels: { alertname: name, severity, server_id: serverId, server_name: serverId },
  startsAt: new Date((LAST_SEEN - 120) * 1000).toISOString(),
  status: { state: 'active', silencedBy: [], inhibitedBy: [] },
})

test('a host that is down: the window ends at its last scrape, and the report says what was seen', async () => {
  serveRunUp({ alerts: [alert('HostDown', 'srv-1'), alert('DiskFull', 'someone-else')] })
  const blob = await buildIncidentPdf(server(), { now: NOW_MS })
  assert.equal(blob.type, 'application/pdf')

  // Three range queries, one per chart, over the two hours up to the last
  // successful scrape - never "now", which the host is absent from.
  const ranges = requests.filter((r) => r.path === '/api/prom/query_range')
  assert.equal(ranges.length, 3)
  for (const r of ranges) {
    assert.equal(Number(r.params.end), LAST_SEEN)
    assert.equal(Number(r.params.start), LAST_SEEN - 7200)
    assert.equal(Number(r.params.step), 45, 'about 160 samples across the window')
    assert.match(r.params.query, /server_id="srv-1"/)
  }
  // A machine that is still down has no uptime worth asking for.
  assert.ok(!requests.some((r) => r.path === '/api/prom/batch'))

  const text = await pdfText(blob)
  assert.match(text, /UNIDASH \/ INCIDENT REPORT db-01/)
  assert.match(text, /Generated 2026-09-26 12:00:00 UTC/)
  assert.match(text, /DOWN for 10m Last successful scrape 2026-09-26 11:50:00 UTC/)
  assert.match(text, /Monitored address 10\.0\.0\.5, 192\.168\.1\.5/)
  assert.match(text, /Operating system linux \/ Node Exporter/)
  assert.match(text, /Domain Apps/)
  assert.match(text, /Current state still down/)
  assert.doesNotMatch(text, /Uptime since recovery/, 'an empty field is left out, not printed blank')
  // The scrape error in words, then the memory that ran out; CPU was quiet.
  assert.match(text, /The host answered, but nothing was listening on the exporter port\./)
  assert.match(text, /Memory reached 99\.0% during the window/)
  assert.doesNotMatch(text, /CPU (averaged|peaked)/)
  assert.match(text, /1 alert was associated with this machine around the outage\./)
  // The readings table: last, min, max, mean, samples.
  assert.match(text, /CPU in use 29\.0% 10\.0% 29\.0% 19\.5% 20/)
  assert.match(text, /Memory in use 99\.0% 80\.0% 99\.0% 89\.5% 20/)
  assert.doesNotMatch(text, /Fullest disk in use \d/, 'no disk samples, so no disk row')
  assert.match(text, /Fullest disk in use No samples in this window\./)
  // This machine's alert, and not the one for another machine.
  assert.match(text, /HostDown critical active 2026-09-26 11:48:00/)
  assert.doesNotMatch(text, /DiskFull/)
})

test('every page carries the footer, numbered against the total', async () => {
  // Enough alerts to push the table past the first pages.
  serveRunUp({ alerts: Array.from({ length: 80 }, (_, i) => alert(`Alert${i}`, 'srv-1', i % 2 ? 'warning' : 'critical')) })
  const pages = await pdfPages(await buildIncidentPdf(server(), { now: NOW_MS }))
  assert.ok(pages.length >= 3, `${pages.length} pages`)
  pages.forEach((strings, i) => {
    assert.equal(strings.at(-1), `${i + 1} of ${pages.length}`)
    assert.equal(strings.at(-2), 'UniDash incident report - db-01')
  })
  const text = pages.flat().join(' ')
  assert.match(text, /Alert0 critical/)
  assert.match(text, /Alert79 warning/)
})

test('a host back up with an uptime shorter than the outage is reported as restarted', async () => {
  // Down for 10 minutes, up again for 2: its clock restarted.
  serveRunUp({ uptime: 120 })
  const blob = await buildIncidentPdf(server({ status: 'up', lastError: null }), { now: NOW_MS })
  const batch = requests.find((r) => r.path === '/api/prom/batch')
  assert.ok(batch, 'a recovered host is asked for its uptime')
  assert.match(batch.body.queries.uptime, /node_boot_time_seconds\{server_id="srv-1"\}/)

  const text = await pdfText(blob)
  assert.match(text, /RECOVERED after 10m/)
  assert.match(text, /Current state answering again/)
  assert.match(text, /Uptime since recovery 2m/)
  assert.match(text, /It restarted rather than simply becoming reachable again\./)
  assert.doesNotMatch(text, /Scrape error/)
})

test('when Prometheus and Alertmanager do not answer, the report says what is missing', async () => {
  api['/api/prom/query_range'] = () => json(503, null)
  api['/api/alerts'] = () => json(502, { detail: 'Alertmanager is not answering' })
  const text = await pdfText(await buildIncidentPdf(server({ lastSeen: null, lastError: null, addresses: null, address: '10.0.0.9', domain: null }), { now: NOW_MS }))

  assert.match(text, /This host has never been scraped successfully\./)
  assert.match(text, /Monitored address 10\.0\.0\.9/)
  assert.match(text, /Domain unassigned/)
  assert.match(text, /Last successful scrape never/)
  assert.match(text, /Outage duration unknown/)
  // No readings, and nothing stood out - said as such rather than left blank.
  assert.match(text, /Nothing in the readings before the outage stands out\./)
  assert.match(text, /Prometheus holds no samples for this host in that window\./)
  assert.equal(text.match(/No samples in this window\./g).length, 3)
  // Missing, which is not the same as "no alerts".
  assert.match(text, /Alertmanager did not answer, so the alert list is missing rather than empty\./)
  assert.doesNotMatch(text, /No alerts are held/)
})

test("text the PDF's built-in fonts cannot draw is made ASCII, not dropped silently mid-word", async () => {
  serveRunUp()
  const text = await pdfText(await buildIncidentPdf(server({ name: 'db–01 “primary” · rack ‘A’ … 数据' }), { now: NOW_MS }))
  assert.match(text, /db-01 "primary" - rack 'A' \.\.\. /)
  assert.doesNotMatch(text, /数据/)
})

test('the file is named for the server and the day, with anything unsafe in a name replaced', () => {
  const today = new Date().toISOString().slice(0, 10)
  assert.equal(incidentFileName({ id: 'srv-1', name: 'db 01/primary' }), `unidash-incident-db-01-primary-${today}.pdf`)
  assert.equal(incidentFileName({ id: 'srv-1', name: '' }), `unidash-incident-srv-1-${today}.pdf`)
})

// --- the buttons -------------------------------------------------------------

/** Catch what a download does: the blob, the name, and the URL given back. */
function catchDownloads() {
  const saved = []
  const revoked = []
  URL.createObjectURL = (blob) => `blob:test/${saved.push({ blob }) - 1}`
  URL.revokeObjectURL = (url) => revoked.push(url)
  window.HTMLAnchorElement.prototype.click = function () {
    saved[Number(this.href.split('/').pop())].name = this.download
  }
  return { saved, revoked }
}

const settle = (ms = 50) => inAct(() => new Promise((r) => setTimeout(r, ms)))

test('Incident PDF on a down host downloads the report, and the label says it was saved', async () => {
  serveRunUp({ alerts: [alert('HostDown', 'srv-1')] })
  const { saved, revoked } = catchDownloads()
  const view = await render(h(ExportIncident, { server: server() }))
  const button = view.container.querySelector('button')
  assert.equal(button.dataset.command, 'incident-pdf')
  assert.match(button.textContent, /Incident PDF/)

  await click(button)
  for (let i = 0; i < 40 && !saved.length; i += 1) await settle()
  await settle()
  assert.equal(saved.length, 1)
  assert.match(saved[0].name, /^unidash-incident-db-01-\d{4}-\d{2}-\d{2}\.pdf$/)
  assert.match(await pdfText(saved[0].blob), /HostDown critical active/)
  assert.match(button.textContent, /Saved/)
  assert.deepEqual(revoked, ['blob:test/0'], 'the blob URL is let go once the download has it')
  await view.unmount()
})

test('Export data builds the workbook in batches the API accepts, and names it for the server', async () => {
  const empty = { status: 'success', data: { resultType: 'vector', result: [] } }
  api['/api/prom/batch'] = (_, body) =>
    json(200, Object.fromEntries(Object.keys(body.queries || body.ranges).map((k) => [k, empty])))
  api['/api/prom/rules'] = () => json(200, { status: 'success', data: { alerts: [] } })
  api['/api/prom/targets'] = () => json(200, { activeTargets: [] })
  const { saved } = catchDownloads()
  const view = await render(h(ExportReport, { server: server({ status: 'up' }) }))
  const button = view.container.querySelector('button')
  assert.equal(button.dataset.command, 'export-data')

  // The button opens its menu of ranges; the range picked is what is exported.
  await click(button)
  const sixHours = [...view.container.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === '6 hours')
  await click(sixHours)
  for (let i = 0; i < 40 && !saved.length; i += 1) await settle()
  assert.equal(saved.length, 1)
  assert.match(saved[0].name, /\.xlsx$/)
  assert.match(saved[0].name, /db-01/)
  // Every instant batch within the API's 32-query cap, asked in the
  // foreground; the charts as one range batch over the page's six hours.
  const instant = requests.filter((r) => r.path === '/api/prom/batch' && r.body.queries)
  assert.ok(instant.length >= 2, 'more questions than one batch may carry')
  for (const r of instant) assert.ok(Object.keys(r.body.queries).length <= 32)
  const range = requests.find((r) => r.path === '/api/prom/batch' && r.body.ranges)
  const cpu = range.body.ranges.cpu
  assert.equal(cpu.end - cpu.start, 360 * 60)
  assert.ok(range.body.ranges.alertHistory, 'the month of alert history rides in the same batch')
  await view.unmount()
})
