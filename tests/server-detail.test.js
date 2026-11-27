// The server page's requests, counted. It used to send about twenty a refresh -
// a request per stat card, per info query and per chart - each one a read
// against the API's rate limit. The stat and info queries now go as one
// instant batch and the charts as one range batch; these tests render the real
// page against a stubbed API and count what it asks for.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct } from './support/dom.js'

let h
let ServerDetail
let view = null
let requests = []
let failRange = null

const NOW = Math.floor(Date.now() / 1000)

function answer(body) {
  const out = {}
  for (const key of Object.keys(body.queries || {})) {
    out[key] = {
      status: 'success',
      data: { resultType: 'vector', result: [{ metric: { server_id: 'srv-1' }, value: [NOW, key === 'cpu' ? '42' : '1'] }] },
    }
  }
  for (const key of Object.keys(body.ranges || {})) {
    out[key] =
      key === failRange
        ? { status: 'error', errorType: 'bad_data', error: `${key} could not be read` }
        : {
            status: 'success',
            data: {
              resultType: 'matrix',
              result: [{ metric: { server_id: 'srv-1' }, values: [[NOW - 120, '1'], [NOW - 60, '2'], [NOW, '3']] }],
            },
          }
  }
  return out
}

before(async () => {
  installDom()
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 })
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path, method: init.method || 'GET', body })
    const shipped = path === '/api/agent/version'
    const reply = path.startsWith('/api/prom/batch')
      ? answer(body)
      : shipped
        ? { windows: '2026.09.26', linux: '2026.09.26' }
        : { detail: 'not in this test' }
    const ok = path.startsWith('/api/prom/batch') || shipped
    return { ok, status: ok ? 200 : 404, statusText: '', json: async () => reply }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: ServerDetail } = await import('../src/components/ServerDetail.jsx'))
})

afterEach(async () => {
  await view?.unmount()
  view = null
  requests = []
  failRange = null
  document.body.innerHTML = ''
})

const SERVER = {
  id: 'srv-1',
  name: 'web-01',
  os: 'linux',
  status: 'up',
  state: 'active',
  addresses: ['10.0.0.1'],
  instance: '10.0.0.1',
  activeAddress: '10.0.0.1',
  targets: [{ instance: '10.0.0.1', address: '10.0.0.1', health: 'up' }],
  guests: [],
  lastSeen: null,
}

async function open(server = SERVER, extra = {}) {
  const noop = () => {}
  view = await render(
    h(ServerDetail, {
      server,
      fleet: [SERVER],
      rangeMinutes: 60,
      onBack: noop,
      onDelete: noop,
      onStateChange: noop,
      onNameChange: noop,
      onDomainChange: noop,
      onHostChange: noop,
      onOpenServer: noop,
      onAddressesChange: noop,
      onMerge: noop,
      ...extra,
    })
  )
  // Let the batches answer and the page draw what came back.
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 30)))
}

const batches = () => requests.filter((r) => r.path === '/api/prom/batch')

test('every chart on the page is one range batch, over one shared window', async () => {
  await open()
  // The alert history is a range batch of its own, over its own week or
  // month (AlertHistoryPanel); the charts are the one with the CPU in it.
  const ranged = batches().filter((r) => r.body.ranges && !('history' in r.body.ranges))
  assert.equal(ranged.length, 1, 'the charts went as more than one request')
  const members = Object.values(ranged[0].body.ranges)
  assert.ok(members.length >= 8, `only ${members.length} charts in the batch`)
  for (const key of ['cpu', 'memory', 'disk', 'netRx', 'netTx']) assert.ok(key in ranged[0].body.ranges, key)
  // One window for all of them, so every chart ends at the same instant.
  assert.equal(new Set(members.map((m) => `${m.start}|${m.end}|${m.step}`)).size, 1)
  assert.equal(members[0].end - members[0].start, 60 * 60)
})

test('the stat cards, the name and the temperatures are one instant batch', async () => {
  await open()
  // The Services panel reads a `cpu` of its own, so this batch is found by
  // the key only the stat cards ask for.
  const stats = batches().filter((r) => r.body.queries && 'uptime' in r.body.queries)
  assert.equal(stats.length, 1)
  for (const key of ['uptime', 'cpu', 'memory', 'disk', 'osInfo', 'temperatures']) {
    assert.ok(key in stats[0].body.queries, `${key} was asked separately`)
  }
})

test('nothing on the page asks Prometheus one query at a time any more', async () => {
  await open()
  const single = requests.filter((r) => r.path.startsWith('/api/prom/query'))
  assert.deepEqual(single.map((r) => r.path), [])
  // The whole page: this batch and the charts', one each for the
  // Specifications, Services, Updates and Availability panels, and the alert
  // history's - seven, down from about twenty.
  assert.ok(batches().length <= 7, `${batches().length} requests for one page`)
})

test('the alert history asks for a week of this server only, apart from the charts', async () => {
  await open()
  const history = batches().filter((r) => r.body.ranges && 'history' in r.body.ranges)
  assert.equal(history.length, 1)
  const member = history[0].body.ranges.history
  assert.equal(member.end - member.start, 7 * 86400)
  assert.match(member.query, /ALERTS\{alertstate="firing",server_id="srv-1"\}/)
  assert.ok(view.container.querySelector('.history-panel'))
})

test('a server in a maintenance window says so, with the reason', async () => {
  await open({ ...SERVER, in_maintenance: { until: '2099-01-01T12:00:00Z', reason: 'kernel update' } })
  const banner = view.container.querySelector('.maint-banner')
  assert.ok(banner)
  assert.match(banner.textContent, /In maintenance until .*: kernel update/)
})

test('a server that is not in maintenance has no banner', async () => {
  await open()
  assert.equal(view.container.querySelector('.maint-banner'), null)
})

test('the answers reach the cards and the charts', async () => {
  await open()
  assert.match(view.container.querySelector('.stat-grid').textContent, /42/)
  assert.ok(view.container.querySelectorAll('.chart-panel .chart-svg').length >= 8)
})

test('one chart that fails says so, and the others still draw', async () => {
  failRange = 'memory'
  await open()
  const errors = Array.from(view.container.querySelectorAll('.chart-panel .panel-error')).map((e) => e.textContent)
  assert.deepEqual(errors, ['memory could not be read'])
  assert.ok(view.container.querySelectorAll('.chart-panel .chart-svg').length >= 7)
})

test('the agent row says which version runs, and a writer can ask it to update', async () => {
  const asked = []
  const server = { ...SERVER, agent_version: '2026.08.01' }
  await open(server, { onAgentUpdate: async (s, requested) => asked.push([s.id, requested]) })
  const row = view.container.querySelector('.spec-agent')
  assert.ok(row, 'no agent row')
  assert.match(row.textContent, /2026\.08\.01, update available \(2026\.09\.26\)/)
  const button = Array.from(row.querySelectorAll('button')).find((b) => b.textContent === 'Update agent')
  assert.ok(button, 'no Update agent button')
  await inAct(() => button.click())
  assert.deepEqual(asked, [['srv-1', true]])
})

test('a current agent is said to be current, with nothing to press', async () => {
  await open({ ...SERVER, agent_version: '2026.09.26' })
  const row = view.container.querySelector('.spec-agent')
  assert.match(row.textContent, /2026\.09\.26 \(current\)/)
  assert.equal(row.querySelectorAll('button').length, 0)
})

test('a machine whose agent never reported a version has no agent row', async () => {
  await open()
  assert.equal(view.container.querySelector('.spec-agent'), null)
})
