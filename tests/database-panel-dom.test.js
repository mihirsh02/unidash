// The Databases panel against a real DOM and a stubbed API: what it draws
// from a fixture of exporter answers, what it says when an exporter or its
// database is not answering, when nothing has been heard at all, and when
// there is nothing to show - and the editor's writes.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let DatabasePanel
let AuthProvider
let view = null
let requests = []
let answers = {}
let session = null

const NOW = Math.floor(Date.now() / 1000)
const GB = 1024 ** 3

const vector = (rows) => ({
  status: 'success',
  data: { resultType: 'vector', result: rows.map(([metric, v]) => ({ metric: { server_id: 'd1', ...metric }, value: [NOW, String(v)] })) },
})
const matrix = (rows) => ({
  status: 'success',
  data: {
    resultType: 'matrix',
    result: rows.map(([metric, vs]) => ({ metric: { server_id: 'd1', ...metric }, values: vs.map((v, i) => [NOW - (vs.length - 1 - i) * 60, String(v)]) })),
  },
})

const PG = { engine: 'postgres', db_name: 'orders' }
const MY = { engine: 'mysql' }

/** A Postgres primary that is fine and a MySQL replica whose database is down. */
const HEALTHY = {
  up: vector([[PG, 1], [MY, 0]]),
  exporterUp: vector([[PG, 1], [MY, 1]]),
  version: vector([[{ __name__: 'pg_static', ...PG, short_version: '17.2.0', version: 'PostgreSQL 17.2' }, 1]]),
  connections: vector([[PG, 42]]),
  maxConnections: vector([[PG, 100]]),
  cacheHit: vector([[PG, 0.9934]]),
  replica: vector([[PG, 0]]),
  size: vector([[PG, 3.5 * GB]]),
  deadlocks: vector([[PG, 2]]),
  longest: vector([[PG, 125]]),
  lockWaits: vector([[PG, 0]]),
  throughput: matrix([[PG, [10, 12, 15]], [MY, [100, 90, 95]]]),
  sizeRange: matrix([[PG, [3.4 * GB, 3.45 * GB, 3.5 * GB]]]),
}

function reply(body) {
  const out = {}
  for (const key of Object.keys(body.queries || {})) out[key] = answers[key] || vector([])
  for (const key of Object.keys(body.ranges || {})) out[key] = answers[key === 'size' ? 'sizeRange' : key] || matrix([])
  return out
}

before(async () => {
  installDom()
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 600 })
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '').split('?')[0]
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path, method: init.method || 'GET', body })
    let payload = null
    if (path === '/api/prom/batch') payload = reply(body)
    else if (path === '/api/auth/session' && session) payload = session
    return { ok: payload != null, status: payload != null ? 200 : 404, statusText: '', json: async () => payload ?? { detail: 'no' } }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: DatabasePanel } = await import('../src/components/DatabasePanel.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  await view?.unmount()
  view = null
  requests = []
  answers = {}
  session = null
  document.body.innerHTML = ''
})

const settle = () => inAct(() => new Promise((resolve) => setTimeout(resolve, 30)))

async function open(server, props = {}) {
  const panel = h(DatabasePanel, { server, rangeMinutes: 60, ...props })
  view = await render(session ? h(AuthProvider, null, panel) : panel)
  await settle()
  await settle()
  return view.container
}

const SERVER = {
  id: 'd1',
  name: 'dbhost',
  os: 'linux',
  databases: [
    { engine: 'postgres', port: 9187, name: 'orders' },
    { engine: 'mysql', port: 9104, name: null },
  ],
}

const cards = (c) => Array.from(c.querySelectorAll('.db-card'))

test('each database gets a card with what its exporter says', async () => {
  answers = HEALTHY
  const c = await open(SERVER)
  const [pg, my] = cards(c)
  assert.match(pg.querySelector('.db-card-name').textContent, /PostgreSQL · orders/)
  assert.equal(pg.querySelector('.db-card-state').textContent, 'up')
  assert.match(pg.querySelector('.db-card-sub').textContent, /PostgreSQL 17\.2\.0/)
  // Connections against the maximum, as a meter.
  assert.equal(pg.querySelector('.db-meter .meter-value').textContent, '42 / 100')
  assert.equal(pg.querySelector('.db-meter .meter-fill').style.width, '42%')
  const facts = Object.fromEntries(
    Array.from(pg.querySelectorAll('.db-fact')).map((f) => [f.querySelector('dt').textContent, f.querySelector('dd').textContent])
  )
  assert.equal(facts['Cache hit ratio'], '99%')
  assert.equal(facts.Replication, 'primary')
  assert.match(facts.Size, /^3\.50 GB · \+102\.4 MB over the range$/)
  assert.equal(facts.Deadlocks, '2 over the range')
  assert.equal(facts['Longest transaction'], '2m')
  assert.equal(facts['Waiting on locks'], 'none')
  // The MySQL exporter answers; its database does not.
  assert.equal(my.querySelector('.db-card-state').textContent, 'down')
  assert.match(my.textContent, /cannot connect to the database/)
  // Why, behind an "i" beside the state rather than in the card; a card with
  // figures has nothing to explain.
  assert.equal(my.querySelector('.db-card-head .info-tip').getAttribute('aria-label'), 'Why down')
  assert.equal(my.querySelector('p'), null)
  assert.equal(pg.querySelector('.info-tip'), null)
  // The throughput chart, one line per database.
  assert.ok(c.querySelector('.db-chart .chart-svg'))
})

test('the whole panel is two requests, whatever the number of databases', async () => {
  answers = HEALTHY
  await open(SERVER)
  const batches = requests.filter((r) => r.path === '/api/prom/batch')
  assert.equal(batches.filter((r) => r.body.queries).length, 1)
  assert.equal(batches.filter((r) => r.body.ranges).length, 1)
  assert.ok(Object.keys(batches.find((r) => r.body.queries).body.queries).length <= 32)
})

test('an exporter Prometheus cannot reach is said, not shown as a database down', async () => {
  answers = { exporterUp: vector([[PG, 0]]) }
  const c = await open({ ...SERVER, databases: [SERVER.databases[0]] })
  const [pg] = cards(c)
  assert.equal(pg.querySelector('.db-card-state').textContent, 'exporter not answering')
  assert.match(pg.textContent, /agent\.json/)
  assert.equal(pg.querySelector('.db-meter'), null)
  const tip = pg.querySelector('.info-tip')
  assert.equal(tip.getAttribute('aria-label'), 'Why exporter not answering')
  assert.match(document.getElementById(tip.getAttribute('aria-describedby')).textContent, /Prometheus cannot reach the agent \(as postgres_exporter\)/)
})

test('a database never heard from says what it is waiting for', async () => {
  answers = {}
  const c = await open({ ...SERVER, databases: [SERVER.databases[0]] })
  const [pg] = cards(c)
  assert.equal(pg.querySelector('.db-card-state').textContent, 'no readings yet')
  assert.match(pg.textContent, /Nothing from the agent \(as postgres_exporter\) yet/)
  assert.equal(c.querySelector('.db-chart'), null, 'no chart with nothing to draw')
})

test('SQL Server the machine reports is shown even when the row does not list it', async () => {
  const MS = { engine: 'mssql' }
  answers = {
    up: vector([[MS, 1]]),
    version: vector([[{ __name__: 'windows_mssql_instance_info', version: '16.0.1000', edition: 'Standard', mssql_instance: 'MSSQLSERVER' }, 1]]),
    connections: vector([[MS, 17]]),
    pageLife: vector([[MS, 200]]),
    cacheHit: vector([[MS, 0.85]]),
  }
  let saved = null
  const c = await open({ id: 'd1', name: 'erp', os: 'windows', databases: [] }, {
    onDatabasesChange: async (server, list) => {
      saved = list
    },
  })
  const [ms] = cards(c)
  assert.match(ms.querySelector('.db-card-name').textContent, /SQL Server/)
  assert.match(ms.querySelector('.db-card-sub').textContent, /16\.0\.1000 · Standard/)
  // No ceiling from SQL Server, so a count rather than a meter.
  assert.equal(ms.querySelector('.db-meter'), null)
  assert.match(ms.querySelector('.db-fact-line').textContent, /Connections17/)
  const pl = Array.from(ms.querySelectorAll('.db-fact')).find((f) => /Page life/.test(f.textContent))
  assert.equal(pl.querySelector('dd').className, 'text-warn')
  // And one click lists it.
  await click(ms.querySelector('.db-list-it'))
  assert.deepEqual(saved, [{ engine: 'mssql', port: null, name: null }])
})

test('with nothing to show, a reader sees no panel at all', async () => {
  session = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true }
  const c = await open({ id: 'd1', name: 'plain', os: 'windows', databases: [] })
  assert.equal(c.querySelector('.database-panel'), null)
})

test('a writer adds and removes databases through the one list', async () => {
  const calls = []
  const onDatabasesChange = async (server, list) => {
    calls.push(list)
  }
  const c = await open({ id: 'd1', name: 'plain', os: 'linux', databases: [] }, { onDatabasesChange })
  // Nothing listed: the panel is the way to add one.
  assert.match(c.querySelector('.db-empty').textContent, /No databases listed/)
  const form = c.querySelector('.db-add')
  const name = form.querySelector('input[name="db-name"]')
  await inAct(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(name, 'orders')
    name.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await inAct(() => {
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  // No port: the agent answers on the machine's own, so there is none to send.
  assert.deepEqual(calls[0], [{ engine: 'postgres', name: 'orders' }])

  await view.unmount()
  view = null
  const listed = { id: 'd1', name: 'db', os: 'linux', databases: SERVER.databases }
  const c2 = await open(listed, { onDatabasesChange })
  await click(cards(c2)[1].querySelector('.db-remove'))
  assert.deepEqual(calls[1], [SERVER.databases[0]])
})

test('the editor refuses a second unnamed server of one engine before asking the API', async () => {
  const calls = []
  const c = await open(
    { id: 'd1', name: 'db', os: 'linux', databases: [{ engine: 'postgres', port: 9187, name: null }] },
    { onDatabasesChange: async (s, list) => calls.push(list) }
  )
  await click(c.querySelector('.db-add-open'))
  const form = c.querySelector('.db-add')
  assert.equal(form.querySelector('input[name="db-port"]'), null, "no port to choose: the agent answers on the machine's own")
  await inAct(() => {
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  assert.equal(calls.length, 0)
  assert.match(c.querySelector('.panel-error').textContent, /need a name each/)
})
