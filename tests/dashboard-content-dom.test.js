// The page under the header (components/DashboardContent.jsx) against a real
// DOM and a stubbed API: the notices above the view, and which view is drawn
// for which route - the overview (components/OverviewView.jsx) when nothing
// else is asked for.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct } from './support/dom.js'

let h
let DashboardContent
let AuthProvider
let RefreshProvider
const cleanups = []

const ADMIN = { authenticated: true, user: 'ann', role: 'admin', is_admin: true, can_write: true, auth_required: true, side: 'all' }
const json = (status, body) => ({ ok: status < 400, status, statusText: '', json: async () => body })

before(async () => {
  installDom()
  globalThis.fetch = async (url) => {
    const path = new URL(String(url), 'http://localhost').pathname
    if (path === '/api/auth/session') return json(200, ADMIN)
    if (path === '/api/admin/agents') return json(200, { machines: 0, behind: [], latest: {} })
    return json(404, { detail: 'not in this test' })
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: DashboardContent } = await import('../src/components/DashboardContent.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

const settle = (ms = 60) => inAct(() => new Promise((r) => setTimeout(r, ms)))

const SERVER = { id: 's1', name: 'web-01', os: 'linux', status: 'up', state: 'active', addresses: ['10.0.0.1'], targets: [] }

const overview = (over = {}) => ({
  fleet: [],
  live: [],
  summary: { total: 0, up: 0, down: 0, unknown: 0 },
  visible: [],
  shown: [],
  loading: false,
  answeredAt: null,
  groupBy: 'none',
  onGroupChange() {},
  groups: [],
  statusFilter: 'all',
  activeAlerts: { alerts: [], at: null, error: null },
  onStatusFilter() {},
  onClearFilters() {},
  ...over,
})

async function mount(props) {
  const view = await render(
    h(AuthProvider, null, h(RefreshProvider, { refreshMs: 0 },
      h(DashboardContent, {
        view: 'fleet',
        live: [],
        rangeMinutes: 60,
        domains: [],
        actions: {},
        onShowFleet() {},
        onOpenServer() {},
        overview: overview(),
        ...props,
      })))
  )
  cleanups.push(view.unmount)
  await settle()
  return view.container
}

test('a database that cannot be reached is said once, at the top', async () => {
  const root = await mount({ degraded: true })
  assert.match(root.querySelector('.degraded-banner').textContent, /accounts database is unreachable/)
})

test('an error is shown above the page, unless the API is simply not answering', async () => {
  let root = await mount({ error: 'inventory refused' })
  assert.equal(root.querySelector('.page-error').textContent, 'inventory refused')
  await cleanups.pop()()
  root = await mount({ error: 'inventory refused', inventoryUnreachable: true })
  assert.equal(root.querySelector('.page-error'), null)
})

test('what others did while this account was away comes first, and Mark seen dismisses it', async () => {
  let dismissed = 0
  const root = await mount({
    news: {
      away: [{ id: 'e1', kind: 'ack', server_id: 's1', by: 'bo', at: new Date().toISOString() }],
      cards: [],
      nameOf: () => 'web-01',
      dismissAway: () => (dismissed += 1),
      dismissCard() {},
    },
  })
  const card = root.querySelector('.away-card')
  assert.match(card.textContent, /While you were away · 1/)
  await inAct(() => card.querySelector('.news-btn').click())
  assert.equal(dismissed, 1)
})

test('the admin route draws the admin panel on the tab asked for', async () => {
  const root = await mount({ view: 'admin', admin: { tab: 'agents', onTab() {}, currentUser: 'ann' } })
  await settle()
  assert.ok(root.querySelector('.admin-page'))
  assert.equal(root.querySelector('[aria-current="page"]').textContent, 'Agents')
})

test('with no admin props, the admin route falls back to the overview', async () => {
  const root = await mount({ view: 'admin' })
  assert.equal(root.querySelector('.admin-page'), null)
})

test('the overview, once the fleet and the alerts have answered, draws the alerts, the grid and the panels under it', async () => {
  const fleet = [SERVER]
  const root = await mount({
    live: fleet,
    overview: overview({
      fleet,
      live: fleet,
      visible: fleet,
      shown: fleet,
      summary: { total: 1, up: 1, down: 0, unknown: 0 },
      answeredAt: Date.now(),
      activeAlerts: { alerts: [], at: Date.now(), error: null },
    }),
  })
  assert.ok(root.querySelector('.overview-alerts'), 'the alerts panel')
  assert.ok(root.querySelector('.overview-bottom'), 'the panels under the grid')
  assert.equal(root.querySelector('.panel-crashed'), null, 'every panel drew')
})

test('an empty, answered fleet draws no alerts panel and nothing under the grid', async () => {
  const root = await mount({})
  assert.equal(root.querySelector('.overview-alerts'), null)
  assert.equal(root.querySelector('.overview-bottom'), null)
})

test('the grid draws each group with its count, the tallies, and the filter in force with its way out', async () => {
  const down = { ...SERVER, id: 's2', name: 'db-01', status: 'down', lastSeen: Math.floor(Date.now() / 1000) - 600 }
  const fleet = [SERVER, down]
  const filters = []
  const root = await mount({
    live: fleet,
    overview: overview({
      fleet,
      live: fleet,
      visible: fleet,
      shown: fleet,
      summary: { total: 2, up: 1, down: 1, unknown: 0, inactive: 0, pending: 0 },
      answeredAt: Date.now(),
      activeAlerts: { alerts: [], at: Date.now(), error: null },
      groups: [{ key: 'linux', label: 'Linux', servers: fleet }],
      statusFilter: 'down',
      onStatusFilter: (f) => filters.push(f),
    }),
  })
  assert.match(root.querySelector('.fleet-group-title').textContent, /Linux\s*2/)
  assert.equal(root.querySelectorAll('.fleet-group .server-card').length, 2)
  assert.match(root.querySelector('.fleet-summary').textContent, /1 healthy.*1 unreachable/)
  await inAct(() => root.querySelector('.active-filter-clear').click())
  assert.deepEqual(filters, ['all'])
  assert.equal(root.querySelector('.panel-crashed'), null, 'every card drew')
})
