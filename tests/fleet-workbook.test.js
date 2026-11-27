// The fleet's "Export data" (lib/fleetWorkbook.js): what is asked - through
// the batch route, never more than 32 questions a request - and what the
// sheets then say, from a fleet of three: a Windows laptop, a Linux server
// that is down, a switch.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { fleetFileName, fleetSheets, fullestPartition, gatherFleetReport } from '../src/lib/fleetWorkbook.js'
import { buildWorkbook } from '../src/lib/xlsx.js'

const T = Date.UTC(2026, 8, 26, 8, 30, 0)
const GB = 1024 ** 3
const WEEK = 20160

const SERVERS = [
  {
    id: 'lap', name: 'laptop', os: 'windows', state: 'active', status: 'up', domain: 'it', role: 'general',
    instance: '192.168.1.3', activeAddress: '192.168.1.3', addresses: ['192.168.1.3', '10.0.0.3'], agent_version: '2.4.0',
  },
  { id: 'db', name: 'db-01', os: 'linux', state: 'active', status: 'down', domain: 'it', role: 'database', lastSeen: T / 1000 - 3600 },
  { id: 'sw', name: 'switch', os: 'network', state: 'active', status: 'up', domain: null },
]

let requests = []
const realFetch = globalThis.fetch
// The single-query routes build their URL against the page's origin.
globalThis.window ??= { location: { origin: 'http://localhost' } }
afterEach(() => {
  globalThis.fetch = realFetch
  requests = []
})

function vector(rows) {
  return { status: 'success', data: { resultType: 'vector', result: rows.map(([metric, v]) => ({ metric, value: [T / 1000, String(v)] })) } }
}

// The API, stubbed: the fleet batch answers with readings and availability;
// the laptop's specification batch with a model, memory and two volumes.
function stubApi() {
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url)
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path, body })
    if (path.includes('/prom/alerts')) {
      const alerts = [
        { labels: { alertname: 'DiskFullWindows', server_id: 'lap', server_name: 'laptop', severity: 'warning' }, annotations: { summary: 'laptop C: at 91%', value: '91%' }, state: 'firing', activeAt: new Date(T - 600_000).toISOString() },
        { labels: { alertname: 'Elsewhere', server_id: 'other', severity: 'critical' }, annotations: {}, state: 'firing' },
      ]
      return { ok: true, status: 200, json: async () => ({ status: 'success', data: { alerts } }) }
    }
    const out = {}
    for (const [key] of Object.entries(body.queries)) {
      const [i, spec] = key.split('|')
      const server = SERVERS[Number(i)]
      let rows = []
      if (key === 'up') rows = [[{ server_id: 'lap' }, 1], [{ server_id: 'db' }, 0], [{ server_id: 'sw' }, 1]]
      else if (key === 'cpu') rows = [[{ server_id: 'lap' }, 97.24]]
      else if (key === 'memory') rows = [[{ server_id: 'lap' }, 41]]
      else if (key === 'disk') rows = [[{ server_id: 'lap' }, 55]]
      else if (key === 'uptime') rows = [[{ server_id: 'lap' }, 90000]]
      else if (key === 'temps') rows = [[{ server_id: 'lap', kind: 'cpu' }, 61], [{ server_id: 'lap', kind: 'ssd' }, 40]]
      else if (key.endsWith('_samples')) rows = [[{ server_id: 'lap' }, WEEK], [{ server_id: 'db' }, WEEK]]
      else if (key.endsWith('_up')) rows = [[{ server_id: 'lap' }, WEEK], [{ server_id: 'db' }, WEEK - 120]]
      else if (server?.id === 'lap' && spec === 'memory') rows = [[{ server_id: 'lap' }, 16 * GB]]
      else if (server?.id === 'lap' && spec === 'machineInfo') rows = [[{ server_id: 'lap', manufacturer: 'Dell Inc.', model: 'Latitude 3520' }, 1]]
      else if (server?.id === 'lap' && spec === 'partitions') rows = [[{ server_id: 'lap', volume: 'C:' }, 200 * GB], [{ server_id: 'lap', volume: 'D:' }, 100 * GB]]
      else if (server?.id === 'lap' && spec === 'partitionsFree') rows = [[{ server_id: 'lap', volume: 'C:' }, 20 * GB], [{ server_id: 'lap', volume: 'D:' }, 90 * GB]]
      out[key] = vector(rows)
    }
    return { ok: true, status: 200, json: async () => out }
  }
}

test('everything is asked in batches of at most 32, the down host at its last-seen moment', async () => {
  stubApi()
  const progress = []
  const report = await gatherFleetReport(SERVERS, { domains: [{ id: 'it', name: 'IT' }], now: T, onProgress: (d, t) => progress.push([d, t]) })
  const batches = requests.filter((r) => r.path.endsWith('/prom/batch'))
  for (const b of batches) assert.ok(Object.keys(b.body.queries).length <= 32, `${Object.keys(b.body.queries).length} in one batch`)
  // Every request after the first is counted, and the count ends at the total.
  assert.deepEqual(progress[0], [0, progress.at(-1)[1]])
  assert.equal(progress.at(-1)[0], progress.at(-1)[1])
  // The down Linux host's specifications were asked when it was last up.
  const dbBatch = batches.find((b) => Object.keys(b.body.queries).some((k) => k.startsWith('1|')))
  assert.equal(dbBatch.body.time, T / 1000 - 3600)
  // The switch is asked only what an SNMP device has: its processors and
  // memory where HOST-RESOURCES-MIB reports them, its name and description,
  // and when it booted - nothing about disks, services or updates.
  const switchKeys = batches.flatMap((b) => Object.keys(b.body.queries).filter((k) => k.startsWith('2|')))
  assert.deepEqual(switchKeys.sort(), ['2|bootTime', '2|cores', '2|description', '2|hostInfo', '2|memory'])

  const lap = report.servers[0]
  assert.equal(lap.domain, 'IT')
  assert.equal(lap.readings.cpu, 97.24)
  assert.equal(lap.readings.temperature, 61)
  assert.equal(lap.memoryTotal, 16 * GB)
  assert.equal(lap.specs.Model, 'Dell Inc. Latitude 3520')
  assert.equal(fullestPartition(lap.partitions).name, 'C:')
  assert.equal(report.servers[1].availability.d7.downSeconds, 3600)
  // Only alerts about the machines exported.
  assert.deepEqual(report.alerts.map((a) => a.name), ['DiskFullWindows'])
})

test('the sheets: one row per server, every partition, the alerts, availability', async () => {
  stubApi()
  const report = await gatherFleetReport(SERVERS, { domains: [{ id: 'it', name: 'IT' }], scope: 'IT', now: T })
  const sheets = fleetSheets(report)
  assert.deepEqual(sheets.map((s) => s.name), ['Servers', 'Partitions', 'Alerts', 'Over the range', 'Availability'])

  const cellsOf = (row) => (Array.isArray(row) ? row : row.cells)
  const values = (sheet) => sheet.rows.map((r) => cellsOf(r).map((c) => (c && typeof c === 'object' && !(c instanceof Date) ? c.v : c)))
  const servers = values(sheets[0])
  const head = servers.find((r) => r[0] === 'Server')
  const row = (name) => servers.find((r) => r[0] === name)
  const at = (name, column) => row(name)[head.indexOf(column)]
  assert.equal(servers[0][0], 'IT')
  assert.equal(at('laptop', 'CPU'), 97.2)
  assert.equal(at('laptop', 'Hottest'), 61)
  assert.equal(at('laptop', 'Other addresses'), '10.0.0.3')
  assert.equal(at('laptop', 'Fullest partition'), 'C:')
  assert.equal(at('laptop', 'Fullest %'), 90)
  assert.equal(at('laptop', 'Alerts'), 1)
  assert.equal(at('laptop', 'Agent version'), '2.4.0')
  assert.equal(at('laptop', 'Available 7 days'), '100%')
  assert.equal(at('db-01', 'Status'), 'Unreachable')
  assert.equal(at('db-01', 'Role'), 'Database')
  assert.equal(at('db-01', 'Available 7 days'), '99.4%')
  assert.equal(at('switch', 'Role'), '')

  // CPU over the laptop's critical line is coloured as its card is.
  const cpuCell = cellsOf(sheets[0].rows.find((r) => cellsOf(r)[0]?.v === 'laptop'))[head.indexOf('CPU')]
  assert.equal(cpuCell.style.color, '991B1B')

  const partitions = values(sheets[1]).filter((r) => r[0] === 'laptop')
  assert.deepEqual(partitions.map((r) => r[1]), ['C:', 'D:'])

  const availability = values(sheets[4]).filter((r) => r[0] === 'db-01')
  assert.deepEqual(availability.map((r) => r[1]), ['7 days', '30 days'])

  // And it is a workbook the writer accepts.
  assert.ok(buildWorkbook({ sheets, title: 'UniDash · IT' }).length > 1000)
})

test('availability that could not be asked says so rather than showing blanks as figures', async () => {
  stubApi()
  const inner = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const res = await inner(url, init)
    if (!String(url).endsWith('/prom/batch')) return res
    const body = await res.json()
    for (const k of Object.keys(body)) if (k.startsWith('d7_') || k.startsWith('d30_')) body[k] = { status: 'error', error: 'no' }
    return { ok: true, status: 200, json: async () => body }
  }
  const report = await gatherFleetReport(SERVERS, { now: T })
  const sheet = fleetSheets(report).find((s) => s.name === 'Availability')
  const text = sheet.rows.flatMap((r) => (Array.isArray(r) ? r : r.cells)).map((c) => c?.v)
  assert.ok(text.includes('Not collected: Prometheus did not answer.'))
})

test('the file is named for the fleet or the domain, at the local minute', () => {
  assert.match(fleetFileName('All domains', T), /^unidash-fleet-\d{4}-\d{2}-\d{2}-\d{4}\.xlsx$/)
  assert.match(fleetFileName('IT & Ops', T), /^unidash-fleet-IT-Ops-/)
})
