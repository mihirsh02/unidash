// The data hooks the whole dashboard stands on, rendered for real against a
// stubbed API: the fleet join (inventory + metrics + scrape targets + last
// seen), what it says when Prometheus has never answered, the stack's own
// health, the active alerts with and without Alertmanager, the PromQL
// explorer's one-shot query, and the refresh clock itself.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct } from './support/dom.js'

let h
let hooks
let AuthProvider
let requests = []
let api = {}
const cleanups = []

const NOW = Math.floor(Date.now() / 1000)

const json = (status, body) => ({ ok: status < 400, status, statusText: '', json: async () => body })
const vector = (rows) => ({
  status: 'success',
  data: { resultType: 'vector', result: rows.map(([metric, v]) => ({ metric, value: [NOW, String(v)] })) },
})
const EMPTY = vector([])

before(async () => {
  installDom()
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url), 'http://localhost')
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path: u.pathname, params: Object.fromEntries(u.searchParams), body, headers: init.headers || {} })
    const handler = api[u.pathname]
    return handler ? handler(u, body) : json(404, { detail: 'not found' })
  }
  ;({ createElement: h } = await import('react'))
  hooks = await import('../src/hooks/usePrometheus.js')
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  requests = []
  api = {}
  document.body.innerHTML = ''
})

const settle = (ms = 40) => inAct(() => new Promise((r) => setTimeout(r, ms)))

/** Wait until `ready()` holds, a few ticks of the event loop at a time. */
async function until(ready, what) {
  for (let i = 0; i < 60; i += 1) {
    if (ready()) return
    await settle(20)
  }
  assert.fail(`timed out waiting for ${what}`)
}

/**
 * Render `useHook` inside the providers and keep every value it returned.
 * `auth` wraps it in the real AuthProvider, so the session stub decides
 * who is looking.
 */
async function mount(useHook, { refreshMs = 0, auth = false, manualKey = 0 } = {}) {
  const seen = []
  function Probe() {
    seen.push(useHook())
    return null
  }
  const tree = (key) => {
    const inner = h(hooks.RefreshProvider, { refreshMs, manualKey: key }, h(Probe))
    return auth ? h(AuthProvider, null, inner) : inner
  }
  const view = await render(tree(manualKey))
  cleanups.push(view.unmount)
  return { seen, latest: () => seen.at(-1), rerender: (key) => view.rerender(tree(key)) }
}

// --- the fleet ---------------------------------------------------------------

const SERVERS = [
  // Two addresses: the office one does not answer, the home one does.
  { id: 'a', name: 'web-01', os: 'linux', addresses: ['10.0.0.1', '192.168.0.1'], port: 9100, state: 'active' },
  // Down, last seen ten minutes ago at its second address.
  { id: 'b', name: 'db-01', os: 'windows', addresses: ['10.0.0.2', '10.0.1.2'], port: 9182, state: 'active' },
  // A guest of web-01, never scraped.
  { id: 'c', name: 'vm-01', os: 'linux', address: '10.0.0.3', port: 9100, host_id: 'a', state: 'active' },
]

const TARGETS = [
  { labels: { instance: '10.0.0.1:9100', server_id: 'a' }, health: 'down', lastError: 'no route to host' },
  { labels: { instance: '192.168.0.1:9100', server_id: 'a' }, health: 'up', lastError: '', lastScrape: '2026-09-26T11:59:50Z' },
  { labels: { instance: '10.0.0.2:9182', server_id: 'b' }, health: 'down', lastError: 'connection refused' },
  { labels: { instance: '10.0.1.2:9182', server_id: 'b' }, health: 'down', lastError: 'context deadline exceeded' },
]

function serveFleet({ session = null } = {}) {
  api['/api/auth/session'] = () => (session ? json(200, session) : json(404, { detail: 'no' }))
  api['/api/servers'] = () => json(200, SERVERS)
  api['/api/prom/targets'] = () => json(200, { data: { activeTargets: TARGETS } })
  api['/api/prom/buildinfo'] = () => json(200, { status: 'success', data: { version: '3.14.0' } })
  api['/api/prom/batch'] = (_, body) => {
    const out = {}
    for (const key of Object.keys(body.queries)) {
      if (key === 'up') out[key] = vector([[{ server_id: 'a' }, 1], [{ server_id: 'b' }, 0]])
      else if (key === 'cpu') out[key] = vector([[{ server_id: 'a' }, 12.5]])
      else out[key] = EMPTY
    }
    return json(200, out)
  }
  // The last-seen question: db-01 last answered at its second address.
  api['/api/prom/query'] = () =>
    json(200, vector([[{ server_id: 'b', instance: '10.0.0.2:9182' }, NOW - 3600], [{ server_id: 'b', instance: '10.0.1.2:9182' }, NOW - 600]]))
}

const byId = (fleet) => Object.fromEntries(fleet.map((s) => [s.id, s]))

test('the fleet joins the inventory with the metrics, the targets and when a down host was last seen', async () => {
  serveFleet()
  const { latest } = await mount(() => hooks.useFleet(0))
  await until(() => byId(latest().fleet).b?.lastSeen != null, 'the last-seen answer')
  const { a, b, c } = byId(latest().fleet)

  // Up, at the address that answers; the other one is listed as down.
  assert.equal(a.status, 'up')
  assert.equal(a.cpu, 12.5)
  assert.equal(a.instance, '192.168.0.1:9100', 'an admin (no session to say otherwise) sees the port')
  assert.equal(a.activeAddress, '192.168.0.1')
  assert.deepEqual(a.targets.map((t) => [t.address, t.health]), [['10.0.0.1', 'down'], ['192.168.0.1', 'up']])
  assert.equal(a.lastError, null, "an up host's dead address is not its error")
  assert.deepEqual(a.guests, [{ id: 'c', name: 'vm-01' }])

  // Down, shown at the address it was last reachable at, with its error.
  assert.equal(b.status, 'down')
  assert.equal(b.lastSeen, NOW - 600)
  assert.equal(b.lastSeenPending, false)
  assert.equal(b.activeAddress, '10.0.1.2')
  assert.equal(b.lastError, 'connection refused')

  // Never scraped: unknown, not down, and not blamed on Prometheus.
  assert.equal(c.status, 'unknown')
  assert.equal(c.promSilent, false)
  assert.deepEqual(c.host, { id: 'a', name: 'web-01' })

  // The last-seen question names the down host alone.
  const asked = requests.find((r) => r.path === '/api/prom/query')
  assert.match(asked.params.query, /server_id=~"b"/)
  assert.equal(latest().loading, false)
})

test('a viewer is never shown an exporter port', async () => {
  serveFleet({ session: { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true } })
  const { latest } = await mount(() => hooks.useFleet(0), { auth: true })
  await until(() => byId(latest().fleet).b?.lastSeen != null, 'the fleet')
  const { a, b } = byId(latest().fleet)
  assert.equal(a.instance, '192.168.0.1')
  assert.equal(b.instance, '10.0.1.2')
  assert.ok(a.targets.every((t) => !t.instance.includes(':')))
})

test('when Prometheus has never answered, every card says so instead of waiting for a scrape', async () => {
  api['/api/servers'] = () => json(200, SERVERS)
  api['/api/prom/targets'] = () => json(502, null)
  api['/api/prom/batch'] = () => json(502, null)
  api['/api/prom/buildinfo'] = () => json(502, null)
  const { latest } = await mount(() => hooks.useFleet(0))
  await until(() => latest().fleet.length === 3 && latest().fleet.every((s) => s.promSilent), 'the silence')
  assert.ok(latest().fleet.every((s) => s.status === 'unknown'))
  assert.ok(!requests.some((r) => r.path === '/api/prom/query'), 'nothing is down, so no last-seen question')
})

test('an inventory that cannot be read is reported, and nothing is invented in its place', async () => {
  api['/api/servers'] = () => json(500, { detail: 'database unavailable' })
  api['/api/prom/batch'] = (_, body) => json(200, Object.fromEntries(Object.keys(body.queries).map((k) => [k, EMPTY])))
  const { latest } = await mount(() => hooks.useFleet(0))
  await until(() => latest().error, 'the error')
  assert.match(latest().error, /database unavailable/)
  assert.deepEqual(latest().fleet, [])
})

// --- the stack's health ------------------------------------------------------

test("the Monitoring stack tab's figures: Prometheus's own numbers and Alertmanager's status", async () => {
  const values = { uptime: 7200, memory: 2 ** 28, reloadOk: 1, machinesTotal: 4, samplesPerSec: 250 }
  api['/api/prom/batch'] = (_, body) =>
    json(200, {
      ...Object.fromEntries(Object.keys(body.queries).map((k) => [k, k in values ? vector([[{}, values[k]]]) : EMPTY])),
      watchers: vector([[{ server_id: 'w1', server_name: 'laptop' }, NOW - 30], [{ server_id: 'w2', server_name: 'desk' }, NOW - 5]]),
    })
  api['/alertmanager/api/v2/status'] = () =>
    json(200, { versionInfo: { version: '0.34.0' }, uptime: new Date(Date.now() - 3600_000).toISOString(), cluster: { status: 'ready' } })

  const { latest } = await mount(() => hooks.useStackHealth())
  await until(() => latest().alertmanager.up != null, 'the health')
  const { prometheus, alertmanager } = latest()
  assert.equal(prometheus.uptime, 7200)
  assert.equal(prometheus.reloadOk, true, 'the reload flag becomes a boolean')
  assert.equal(prometheus.machinesTotal, 4)
  assert.equal(prometheus.machinesUp, 0, 'a count() over nothing is an empty vector, which is none up')
  assert.equal(prometheus.certExpiry, null)
  assert.deepEqual(prometheus.watchers.map((w) => w.name), ['desk', 'laptop'], 'the most recent watcher first')
  assert.equal(alertmanager.version, '0.34.0')
  assert.equal(alertmanager.cluster, 'ready')
  assert.ok(Math.abs(alertmanager.uptime - 3600) < 5)
})

test('a silent Alertmanager is down, and a Prometheus with no fleet counts no machines up', async () => {
  api['/api/prom/batch'] = (_, body) => json(200, Object.fromEntries(Object.keys(body.queries).map((k) => [k, EMPTY])))
  api['/alertmanager/api/v2/status'] = () => json(502, null)
  const open = await mount(() => hooks.useStackHealth())
  await until(() => open.latest().alertmanager.up === false, 'the answer')
  assert.equal(open.latest().prometheus.reloadOk, null)
  assert.equal(open.latest().prometheus.machinesUp, null, 'no total, so no count of machines up either')
})

// --- active alerts -----------------------------------------------------------

const ruleAlert = (name, severity, state = 'firing') => ({
  labels: { alertname: name, severity, server_id: 'a', server_name: 'web-01' },
  annotations: { summary: `${name} on web-01` },
  state,
  activeAt: new Date((NOW - 300) * 1000).toISOString(),
})

test('active alerts come from the rules, worst first, with the pipeline heartbeat left out', async () => {
  api['/api/prom/alerts'] = () =>
    json(200, {
      status: 'success',
      data: { alerts: [ruleAlert('HighCpu', 'warning'), ruleAlert('Watchdog', 'none'), ruleAlert('HostDown', 'critical')] },
    })
  api['/api/alerts'] = () => json(200, [])
  const { latest } = await mount(() => hooks.useActiveAlerts())
  await until(() => latest().at != null, 'the alerts')
  assert.deepEqual(latest().alerts.map((a) => a.name), ['HostDown', 'HighCpu'])
  assert.equal(latest().unreachable, false)
  assert.equal(latest().error, null)
})

test('with Alertmanager down the alerts are still listed, and the hook says nothing is being delivered', async () => {
  api['/api/prom/alerts'] = () => json(200, { status: 'success', data: { alerts: [ruleAlert('HostDown', 'critical')] } })
  api['/api/alerts'] = () => json(502, { detail: 'Cannot reach Alertmanager' })
  const { latest } = await mount(() => hooks.useActiveAlerts())
  await until(() => latest().at != null, 'the alerts')
  assert.deepEqual(latest().alerts.map((a) => a.name), ['HostDown'])
  assert.equal(latest().unreachable, true)
})

test('Prometheus failing is the alert list failing', async () => {
  api['/api/prom/alerts'] = () => json(503, { status: 'error', error: 'rule evaluation unavailable' })
  api['/api/alerts'] = () => json(200, [])
  const { latest } = await mount(() => hooks.useActiveAlerts())
  await until(() => latest().error, 'the error')
  assert.match(latest().error, /rule evaluation unavailable/)
  assert.deepEqual(latest().alerts, [])
})

// --- the PromQL explorer -----------------------------------------------------

test('the explorer asks nothing for an empty expression, a table as an instant query, a graph as a range', async () => {
  api['/api/prom/query'] = () => json(200, vector([[{ job: 'node' }, 1]]))
  api['/api/prom/query_range'] = () =>
    json(200, { status: 'success', data: { resultType: 'matrix', result: [{ metric: { job: 'node' }, values: [[NOW - 60, '1'], [NOW, '2']] }] } })

  const blank = await mount(() => hooks.useAdHocQuery('   ', 'table', 60, 0))
  await settle()
  assert.ok(!requests.some((r) => r.path.startsWith('/api/prom/query')))
  assert.deepEqual(blank.latest().data, { series: [], rows: null })

  const table = await mount(() => hooks.useAdHocQuery('up', 'table', 60, 0))
  await until(() => table.latest().data.rows, 'the table')
  assert.deepEqual(table.latest().data.rows.map((r) => r.value), [1])
  const instant = requests.find((r) => r.path === '/api/prom/query')
  assert.equal(instant.params.query, 'up')
  // Somebody pressed Run: this one is not marked as the page's own polling.
  assert.ok(!Object.keys(instant.headers).some((k) => /background/i.test(k)))

  const graph = await mount(() => hooks.useAdHocQuery('up', 'graph', 30, 0))
  await until(() => graph.latest().data.series.length, 'the graph')
  const { window } = graph.latest().data
  assert.equal(window.end - window.start, 30 * 60)
  assert.deepEqual(graph.latest().data.series[0].points.map((p) => p.v), [1, 2])
})

// --- the refresh clock -------------------------------------------------------

test('the clock ticks on its interval, not while the tab is hidden, and at once on a manual refresh', async () => {
  let hidden = false
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  cleanups.push(() => delete document.hidden)

  const clock = await mount(() => hooks.useRefresh(), { refreshMs: 30 })
  await until(() => clock.latest().tick >= 2, 'two ticks')

  hidden = true
  await settle(20)
  const parked = clock.latest().tick
  await settle(120)
  assert.equal(clock.latest().tick, parked, 'a hidden tab does not poll')

  // Coming back after a tick fell due is answered at once.
  hidden = false
  await inAct(() => document.dispatchEvent(new window.Event('visibilitychange')))
  assert.ok(clock.latest().tick > parked)

  const manual = await mount(() => hooks.useRefresh(), { refreshMs: 0 })
  await settle()
  assert.equal(manual.latest().tick, 0, 'mounting is not a refresh')
  await manual.rerender(1)
  assert.equal(manual.latest().tick, 1)
})

// --- the inventory's edits ---------------------------------------------------

async function mountInventory(options) {
  serveFleet()
  const writes = () => requests.filter((r) => r.path.startsWith('/api/servers/'))
  const { latest } = await mount(() => useInventory(options))
  await until(() => latest().fleet.length === 3, 'the inventory')
  return { latest, writes, server: (id) => byId(latest().fleet)[id] }
}

let useInventory
before(async () => {
  ;({ default: useInventory } = await import('../src/hooks/useInventory.js'))
})

test('each inventory edit shows at once and sends its own PATCH', async () => {
  const { latest, writes, server } = await mountInventory({})
  // Each PATCH waits to be answered, so the page is seen in between.
  let answer
  api['/api/servers/a'] = (_, body) => new Promise((resolve) => (answer = () => resolve(json(200, { ...SERVERS[0], ...body }))))
  const a = server('a')
  const { actions } = latest()
  const cases = [
    [() => actions.onNameChange(a, 'web-02'), { name: 'web-02' }, (s) => s.name === 'web-02'],
    [() => actions.onDomainChange(a, ''), { domain: '' }, (s) => s.domain === null],
    [() => actions.onHostChange(a, 'b'), { host_id: 'b' }, (s) => s.host_id === 'b'],
    [() => actions.onRoleChange(a, 'database'), { role: 'database' }, (s) => s.role === 'database' && s.effective_thresholds],
    [() => actions.onDeviceTypeChange(a, 'switch'), { device_type: 'switch' }, (s) => s.device_type === 'switch'],
    [() => actions.onThresholdsChange(a, null), { thresholds: '' }, (s) => s.thresholds === null],
    [() => actions.onAgentUpdate(a), { agent_update_requested: true }, (s) => s.agent_update_requested === true],
    [() => actions.onAddressesChange(a, ['10.9.9.9']), { addresses: ['10.9.9.9'] }, (s) => s.address === '10.9.9.9'],
    [() => actions.onDatabasesChange(a, [{ engine: 'postgres' }]), { databases: [{ engine: 'postgres', port: null, name: null }] }, (s) => s.databases.length === 1],
    [() => actions.onStateChange(a, 'trashed'), { state: 'trashed' }, (s) => s.state === 'trashed' && s.expires_at],
  ]
  for (const [run, sent, shown] of cases) {
    let pending
    await inAct(() => {
      pending = run()
    })
    assert.ok(shown(server('a')), `shown before the answer: ${JSON.stringify(sent)}`)
    await inAct(() => {
      answer()
      return pending
    })
    assert.deepEqual(writes().at(-1).body, sent)
  }
})

test('a refused edit is taken back and its error handed to the caller', async () => {
  const { latest, server } = await mountInventory({})
  api['/api/servers/a'] = () => json(403, { detail: 'not yours' })
  let refused
  await inAct(async () => {
    await latest().actions.onNameChange(server('a'), 'nope').catch((err) => (refused = err))
  })
  assert.match(refused.message, /not yours/)
  assert.equal(server('a').name, 'web-01')
})

test('merge and delete ask first, and do nothing when the answer is no', async () => {
  let before = 0
  const { latest, writes, server } = await mountInventory({ beforeDelete: () => (before += 1) })
  const asked = []
  let answer = false
  window.confirm = (text) => {
    asked.push(text)
    return answer
  }
  await inAct(() => latest().actions.onMerge(server('a'), server('c')))
  await inAct(() => latest().actions.onDelete(server('b')))
  assert.equal(asked.length, 2)
  assert.match(asked[0], /^Merge vm-01 .* into web-01\?/)
  assert.match(asked[1], /^Delete db-01 .* permanently\?/)
  assert.equal(writes().length, 0)
  assert.equal(before, 0)

  answer = true
  api['/api/servers/a/merge'] = () => json(200, {})
  api['/api/servers/b'] = () => json(204, null)
  await inAct(() => latest().actions.onMerge(server('a'), server('c')))
  assert.equal(writes().at(-1).path, '/api/servers/a/merge')
  assert.deepEqual(writes().at(-1).body, { source: 'c' })
  await inAct(() => latest().actions.onDelete(server('b')))
  assert.equal(writes().at(-1).path, '/api/servers/b')
  assert.equal(before, 1, 'the shell is told before the row goes')
})
