// The admin panel's Monitoring stack tab (components/StackPanel.jsx) against
// a real DOM and a stubbed API: what an admin reads when every part answers
// (and which readings turn amber or red), and what each block says when its
// part does not answer. It was the popover behind the "connected" badge,
// which is gone.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let StackPanel
let AuthProvider
let RefreshProvider
let routes = {}
let requests = []
const cleanups = []

const NOW = Math.floor(Date.now() / 1000)
const MB = 1024 ** 2

const ADMIN = { authenticated: true, user: 'ann', role: 'admin', is_admin: true, can_write: true, auth_required: true }
const VIEWER = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true }

before(async () => {
  installDom()
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname
    const body = init.body ? JSON.parse(init.body) : null
    requests.push(path)
    const route = routes[path]
    if (route === undefined) return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({ detail: 'not found' }) }
    const [status, payload] = Array.isArray(route) ? route : typeof route === 'function' ? route(body) : [200, route]
    return { ok: status < 400, status, statusText: '', json: async () => payload }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: StackPanel } = await import('../src/components/StackPanel.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  routes = {}
  requests = []
  localStorage.clear()
  document.body.innerHTML = ''
})

const settle = (ms = 30) => inAct(() => new Promise((r) => setTimeout(r, ms)))

const vector = (v) => ({ status: 'success', data: { resultType: 'vector', result: v == null ? [] : [{ metric: {}, value: [NOW, String(v)] }] } })

/** Prometheus's figures about itself, as the tab's batch asks them. */
const PROM = {
  uptime: 7200,
  memory: 300 * MB,
  storage: 2048 * MB,
  series: 123456,
  samplesPerSec: 467.4,
  ruleSeconds: 0.012,
  reloadOk: 1,
  machinesTotal: 4,
  machinesUp: 3,
  restartsPrometheus: 0,
  restartsAlertmanager: 2,
  restartsApi: 3,
  restartsWeb: 1,
  restartsScheduler: 0,
  webUptime: 3600,
  // An hour over sixty days, so the day count does not depend on when the clock read.
  certExpiry: NOW + 60 * 86400 + 3600,
  certMounted: NOW + 60 * 86400,
  clientErrors: 25,
}

function healthy() {
  routes = {
    '/api/auth/session': ADMIN,
    '/api/config': { problems: [] },
    '/api/prom/buildinfo': { status: 'success', data: { version: '3.14.0' } },
    '/api/prom/targets': { data: { activeTargets: [] } },
    '/api/prom/batch': (body) => [
      200,
      {
        ...Object.fromEntries(Object.keys(body.queries).map((k) => [k, vector(PROM[k])])),
        watchers: {
          status: 'success',
          data: {
            resultType: 'vector',
            result: [
              { metric: { server_id: 'w1', server_name: 'desk' }, value: [NOW, String(NOW - 60)] },
              { metric: { server_id: 'w2', server_name: 'laptop' }, value: [NOW, String(NOW - 1800)] },
            ],
          },
        },
      },
    ],
    '/alertmanager/api/v2/status': { versionInfo: { version: '0.34.0' }, uptime: new Date((NOW - 600) * 1000).toISOString(), cluster: { status: 'ready' } },
    '/api/health': {
      version: '2026.09.26',
      process: { uptime_seconds: 5400, resident_bytes: 150 * MB, cpu_percent: 2.345, threads: 12 },
      system: { cpu_percent: 95, memory_percent: 40, disk_percent: 85, disk_free_bytes: 20 * 1024 * MB, cores: 8 },
      database: { reachable: true, latency_ms: 80 },
      targets_writable: true,
    },
    '/api/performance': {
      in_flight: 2,
      window: {
        requests: 1234,
        window_seconds: 300,
        routes: [
          { method: 'POST', route: '/api/prom/batch', p95_ms: 1500, errors: 0 },
          { method: 'GET', route: '/api/alerts', p95_ms: 40, errors: 2 },
          { method: 'GET', route: '/api/servers', p95_ms: 12, errors: 0 },
          { method: 'GET', route: '/api/domains', p95_ms: 5, errors: 0 },
        ],
        slowest: [{ ms: 2100, request_id: 'req-abc' }],
      },
    },
    '/api/database': {
      configured: true,
      reachable: true,
      latency_ms: 3,
      stats: {
        version: '18.0',
        uptime_seconds: 86400,
        size_bytes: 50 * MB,
        connections: 5,
        max_connections: 100,
        cache_hit_ratio: 0.9,
        commits: 150000,
        rollbacks: 3,
        deadlocks: 1,
        rows: { users: 4, domains: 2, audit_log: 900 },
      },
    },
    '/api/backups': {
      configured: true,
      present: true,
      jobs: {
        backup: {
          last_success: NOW - 3630,
          last_size_bytes: 40 * MB,
          // The local run is good; only the copy to the share failed.
          last_exit_code: 3,
          last_database_bytes: 10 * MB,
          previous_database_bytes: 30 * MB,
          last_tsdb_ok: true,
          last_tsdb_bytes: 500 * MB,
          last_alertmanager_ok: false,
          next_run: NOW + 80000,
        },
        drill: { last_success: NOW - 2 * 86400 },
        rehearsal: { last_success: NOW - 40 * 86400, last_failure: NOW - 86400, last_reason: 'the accounts differ' },
      },
      downtime: { last: { duration_seconds: 300, end: NOW - 3630 }, count: 2 },
    },
    '/api/client-errors': {
      entries: [
        { at: new Date((NOW - 120) * 1000).toISOString(), kind: 'error', page: '/#/server/a', user: 'ann', source: 'app.js:1:2', message: 'TypeError: x is undefined', stack: 'at foo (app.js:1:2)', version: 'abc123' },
      ],
    },
  }
}

async function mount({ fleetSize = null } = {}) {
  const view = await render(h(AuthProvider, null, h(RefreshProvider, { refreshMs: 0 }, h(StackPanel, { fleetSize }))))
  cleanups.push(view.unmount)
  await settle()
  return view.container
}

async function openMenu(root) {
  await settle(60)
  return root.querySelector('.stack-board')
}

const block = (pop, name) => Array.from(pop.querySelectorAll('.stack-service')).find((s) => s.querySelector('.stack-service-name').textContent === name)
/** One row's value element, by its block and label. */
function value(pop, service, label) {
  const row = Array.from(block(pop, service).querySelectorAll('.stack-row')).find((r) => r.querySelector('.stack-label').textContent === label)
  assert.ok(row, `${service}: ${label}`)
  return row.querySelector('.stack-value')
}
const read = (pop, service, label) => value(pop, service, label).textContent
const tone = (pop, service, label) => (value(pop, service, label).className.match(/text-(\w+)/) || [])[1] || null

test("an admin's Monitoring stack tab: Prometheus, Alertmanager and the web front, with the readings that need a look marked", async () => {
  healthy()
  const root = await mount({ fleetSize: 4 })
  const pop = await openMenu(root)
  assert.ok(pop.closest('.admin-section'), 'laid out in the tab, not floating')

  assert.equal(block(pop, 'Prometheus').querySelector('.stack-service-version').textContent, 'v3.14.0')
  assert.equal(read(pop, 'Prometheus', 'Uptime'), '2h')
  assert.equal(read(pop, 'Prometheus', 'Memory'), '300.0 MB')
  assert.equal(read(pop, 'Prometheus', 'Active series'), '123k')
  assert.equal(read(pop, 'Prometheus', 'Samples ingested'), '467/s')
  assert.equal(read(pop, 'Prometheus', 'Rule evaluation'), '12 ms')
  assert.equal(read(pop, 'Prometheus', 'Last config reload'), 'succeeded')
  assert.equal(tone(pop, 'Prometheus', 'Last config reload'), 'ok')
  assert.equal(read(pop, 'Prometheus', 'Restarts (1h)'), 'none')
  // Out of the inventory's four, not Prometheus's own count.
  assert.equal(read(pop, 'Prometheus', 'Fleet machines'), '3 of 4 answering')
  assert.equal(tone(pop, 'Prometheus', 'Fleet machines'), 'warn')

  assert.equal(read(pop, 'Alertmanager', 'Cluster'), 'ready')
  assert.equal(read(pop, 'Alertmanager', 'Restarts (1h)'), '2')
  assert.equal(tone(pop, 'Alertmanager', 'Restarts (1h)'), 'warn', 'from two restarts the row turns amber, as the rule does')

  assert.match(read(pop, 'Web front', 'Certificate'), /^expires .* \(60 days\)$/)
  assert.equal(tone(pop, 'Web front', 'Certificate'), 'ok')
  assert.equal(read(pop, 'Web front', 'Restarts (1h)'), '1')
})

test("an admin's Monitoring stack tab: the API, its database, the backups, the watchers and the host", async () => {
  healthy()
  const root = await mount()
  const pop = await openMenu(root)

  assert.equal(read(pop, 'UniDash API', 'CPU'), '2.3%')
  assert.equal(read(pop, 'UniDash API', 'Threads'), '12')
  assert.equal(read(pop, 'UniDash API', 'Database'), '80 ms')
  assert.equal(tone(pop, 'UniDash API', 'Database'), 'warn')
  assert.equal(read(pop, 'UniDash API', 'Targets writable'), 'yes')
  assert.equal(tone(pop, 'UniDash API', 'Restarts (1h)'), 'crit')

  assert.equal(block(pop, 'Database').querySelector('.stack-service-version').textContent, 'v18.0')
  assert.equal(read(pop, 'Database', 'Connections'), '5 of 100')
  assert.equal(read(pop, 'Database', 'Cache hit'), '90.0%')
  assert.equal(tone(pop, 'Database', 'Cache hit'), 'warn')
  assert.equal(read(pop, 'Database', 'Rollbacks'), '3')
  assert.equal(tone(pop, 'Database', 'Deadlocks'), 'crit')
  assert.equal(read(pop, 'Database', 'Accounts'), '4 users · 2 domains')
  assert.equal(read(pop, 'Database', 'Audit entries'), '900')

  assert.match(read(pop, 'Backups', 'Last backup'), /^1h 0m ago · 40\.0 MB$/)
  assert.equal(read(pop, 'Backups', 'Database dump'), '10.0 MB · was 30.0 MB')
  assert.equal(tone(pop, 'Backups', 'Database dump'), 'crit', 'a dump that shrank by more than half')
  assert.equal(read(pop, 'Backups', 'Share copy'), 'FAILED')
  assert.equal(read(pop, 'Backups', 'History'), 'TSDB 500.0 MB · no silences')
  assert.equal(tone(pop, 'Backups', 'History'), 'warn')
  assert.match(read(pop, 'Backups', 'Restore drill'), /^passed 2d/)
  assert.match(read(pop, 'Backups', 'Restore rehearsal'), /^FAILED 1d/)
  assert.equal(read(pop, 'Backups', 'Rehearsal failure'), 'the accounts differ')
  assert.match(read(pop, 'Backups', 'Last downtime'), /^5m · 1h 0m ago · 2 recorded$/)
  assert.equal(tone(pop, 'Backups', 'Last downtime'), 'warn')

  // Heard a minute ago, and half an hour ago - past OutsideWatcherSilent's ten.
  assert.equal(tone(pop, 'Outside check', 'desk'), 'ok')
  assert.equal(tone(pop, 'Outside check', 'laptop'), 'warn')

  assert.equal(tone(pop, 'This host', 'CPU'), 'warn')
  assert.equal(read(pop, 'This host', 'Disk (data)'), '85% · 20.0 GB free')
  assert.equal(tone(pop, 'This host', 'Disk (data)'), 'warn')

  // The three slowest routes by name, an erroring one in red, and the slowest
  // request by its correlation id.
  assert.equal(read(pop, 'API performance', 'Recent requests'), '1,234 in 5m')
  assert.equal(tone(pop, 'API performance', 'POST /api/prom/batch'), 'warn')
  assert.equal(tone(pop, 'API performance', 'GET /api/alerts'), 'crit')
  assert.ok(!Array.from(pop.querySelectorAll('.stack-label')).some((l) => l.textContent === 'GET /api/domains'))
  assert.equal(read(pop, 'API performance', 'Slowest'), '2100 ms · req-abc')

  assert.equal(pop.querySelector('.stack-metrics-path').textContent, '/api/metrics')
})

test('the browser errors behind their count: the reports, with the stack under a disclosure', async () => {
  healthy()
  const root = await mount()
  const pop = await openMenu(root)
  const toggle = pop.querySelector('.stack-toggle')
  assert.equal(toggle.textContent, '25')
  assert.ok(toggle.classList.contains('text-warn'))
  assert.ok(!requests.includes('/api/client-errors'), 'not asked until it is opened')
  await click(toggle)
  await settle()
  const list = pop.querySelector('#stack-client-errors')
  assert.match(list.textContent, /The last 1 since the API started, newest first\./)
  assert.match(list.querySelector('.stack-client-meta').textContent, /^2m ago · error · \/#\/server\/a · ann · app\.js:1:2$/)
  assert.equal(list.querySelector('.stack-client-message').textContent, 'TypeError: x is undefined')
  assert.equal(list.querySelector('summary').textContent, 'Stack · build abc123')

  routes['/api/client-errors'] = { entries: [] }
  await click(toggle)
  await click(toggle)
  await settle()
  assert.equal(pop.querySelector('#stack-client-errors').textContent, 'None reported since the API started.')
})

test('each part that does not answer says what that means, instead of a column of dashes', async () => {
  healthy()
  routes['/api/prom/buildinfo'] = [502, null]
  routes['/api/prom/batch'] = [502, null]
  routes['/alertmanager/api/v2/status'] = [502, null]
  routes['/api/health'] = [500, { detail: 'the API is starting' }]
  const root = await mount()
  const pop = await openMenu(root)

  const note = (name) => block(pop, name).querySelector('.stack-note').textContent
  assert.equal(block(pop, 'Prometheus').querySelector('.stack-service-state').textContent, 'down')
  assert.match(note('Prometheus'), /Cannot reach Prometheus/)
  assert.match(note('Alertmanager'), /nothing is delivered to mail or chat/)
  assert.match(note('Web front'), /its status port is not answering Prometheus/)
  assert.equal(note('UniDash API'), 'the API is starting')
  assert.equal(note('This host'), 'No readings.')
  assert.ok(!block(pop, 'Outside check'), 'no watcher list came back, so no block')
})

test('a database that is not answering, and a scheduler that has not reported yet', async () => {
  healthy()
  routes['/api/database'] = { configured: true, reachable: false, latency_ms: 0, error: 'connection refused' }
  routes['/api/backups'] = { configured: true, present: false, jobs: {} }
  const pop = await openMenu(await mount())
  assert.equal(block(pop, 'Database').querySelector('.stack-note').textContent, 'connection refused')
  assert.match(block(pop, 'Backups').querySelector('.stack-note').textContent, /has the scheduler run\?/)
})

test('a backup that has only ever failed says so', async () => {
  healthy()
  routes['/api/backups'] = { configured: true, present: true, jobs: { backup: { last_failure: NOW - 7200 } } }
  const pop = await openMenu(await mount())
  assert.equal(block(pop, 'Backups').querySelector('.stack-note').textContent, 'Every run so far has failed, the last 2h 0m ago.')
})

test('a viewer is never asked about the configuration', async () => {
  healthy()
  routes['/api/auth/session'] = VIEWER
  await mount()
  assert.ok(!requests.includes('/api/config'), 'configuration is an admin’s business')
})

test('an API that answers its health check with 503 still shows what it said, which is why', async () => {
  // /api/health answers 503 WITH its full report when the targets directory
  // is not writable or the inventory cannot be read (backend
  // app/api/system.py) - the two faults this block exists to name. Read as a
  // failure, the block said "down" and "503", and the database and backup
  // blocks beside it vanished with it.
  healthy()
  const report = routes['/api/health']
  routes['/api/health'] = [503, { ...report, status: 'degraded', targets_writable: false }]
  const pop = await openMenu(await mount())
  assert.equal(block(pop, 'UniDash API').querySelector('.stack-service-state').textContent, 'up')
  assert.equal(read(pop, 'UniDash API', 'Targets writable'), 'NO')
  assert.equal(tone(pop, 'UniDash API', 'Targets writable'), 'crit')
  assert.ok(block(pop, 'Database'))
  assert.ok(block(pop, 'Backups'))
})

test('a 503 that is not a health report, or one about the inventory, is still a failure', async () => {
  healthy()
  routes['/api/health'] = [503, { detail: 'Service Unavailable' }]
  let pop = await openMenu(await mount())
  assert.equal(block(pop, 'UniDash API').querySelector('.stack-note').textContent, 'Service Unavailable')
  await cleanups.pop()()

  // No row here would say the inventory is unreadable, so "up" would hide it.
  routes['/api/health'] = [503, { status: 'degraded', inventory_readable: false, targets_writable: true }]
  pop = await openMenu(await mount())
  assert.equal(block(pop, 'UniDash API').querySelector('.stack-service-state').textContent, 'down')
})
