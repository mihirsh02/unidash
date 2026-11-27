// The count of configuration problems the API reports (ConfigCount.jsx),
// against a real DOM and a stubbed API: on the account menu's Admin panel
// and the admin panel's Monitoring stack tab, asked once for the whole page
// (Dashboard.jsx, useConfigProblems) - and never asked for anyone but a
// Super Admin, whose /api/config it is.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let ConfigCount
let DashboardPage
let AdminPage
let AuthProvider
let RefreshProvider
let routes = {}
let requests = []
const cleanups = []

const ADMIN = { authenticated: true, user: 'ann', role: 'admin', is_admin: true, can_write: true, auth_required: true, side: 'all' }
const VIEWER = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true, side: 'servers' }

const PROBLEMS = [
  { level: 'error', name: 'UNIDASH_SECRET_KEY', message: 'is not set' },
  { level: 'warning', name: 'UNIDASH_RATE_LIMIT', message: 'is off' },
  { level: 'info', name: 'DOCKER', message: 'running in Docker' },
]

before(async () => {
  installDom()
  globalThis.fetch = async (url) => {
    const path = new URL(String(url), 'http://localhost').pathname
    requests.push(path)
    const route = routes[path]
    if (route === undefined) return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({ detail: 'not in this test' }) }
    return { ok: true, status: 200, statusText: '', json: async () => route }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: ConfigCount } = await import('../src/components/ConfigCount.jsx'))
  ;({ default: DashboardPage } = await import('../src/Dashboard.jsx'))
  ;({ default: AdminPage } = await import('../src/components/AdminPage.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  routes = {}
  requests = []
  localStorage.clear()
  window.history.replaceState(null, '', '/')
  document.body.innerHTML = ''
})

const settle = (ms = 40) => inAct(() => new Promise((r) => setTimeout(r, ms)))
const menuItem = (text) =>
  Array.from(document.querySelectorAll('[role="menuitem"]')).find((b) => b.textContent.startsWith(text))

async function mountPage(session) {
  routes = { '/api/auth/session': session, '/api/config': { problems: PROBLEMS }, '/api/servers': [], '/api/domains': [] }
  const page = h(DashboardPage, { refreshMs: 0, manualKey: 0, onRefreshChange() {}, onManualRefresh() {} })
  const view = await render(h(AuthProvider, null, page))
  cleanups.push(view.unmount)
  await settle()
  await settle()
  return view.container
}

test('the count: red with an error among them, amber for warnings alone, nothing for none, and words for a screen reader', async () => {
  const one = await render(h(ConfigCount, { problems: [PROBLEMS[1]] }))
  cleanups.push(one.unmount)
  const pill = one.container.querySelector('.config-count')
  assert.ok(pill.classList.contains('is-warning'))
  assert.equal(pill.querySelector('[aria-hidden="true"]').textContent, '1')
  assert.equal(pill.querySelector('.visually-hidden').textContent, ', 1 configuration problem')

  const two = await render(h(ConfigCount, { problems: PROBLEMS.slice(0, 2) }))
  cleanups.push(two.unmount)
  assert.ok(two.container.querySelector('.config-count').classList.contains('is-error'))
  assert.equal(two.container.querySelector('.config-count').title, '2 configuration problems')

  const none = await render(h(ConfigCount, { problems: [] }))
  cleanups.push(none.unmount)
  assert.equal(none.container.innerHTML, '')
})

test("a Super Admin's page asks once, and the account menu's Admin panel carries the count", async () => {
  const root = await mountPage(ADMIN)
  assert.equal(requests.filter((p) => p === '/api/config').length, 1, 'asked once for the page')
  await click(root.querySelector('.user-menu-button'))
  const entry = menuItem('Admin panel')
  assert.ok(entry, 'the Admin panel entry')
  // Info is not a problem: two, one of them an error.
  assert.equal(entry.querySelector('.config-count [aria-hidden="true"]').textContent, '2')
  assert.ok(entry.querySelector('.config-count').classList.contains('is-error'))
  assert.equal(entry.textContent, 'Admin panel2, 2 configuration problems')
})

test("a viewer's page never asks for the configuration", async () => {
  const root = await mountPage(VIEWER)
  assert.ok(requests.includes('/api/auth/session'), 'the page did ask for things')
  assert.ok(!requests.includes('/api/config'), 'the configuration is the Super Admin’s')
  await click(root.querySelector('.user-menu-button'))
  assert.equal(menuItem('Admin panel'), undefined)
  assert.equal(document.querySelector('.config-count'), null)
})

test("the admin panel counts them on its Monitoring stack tab, and the tab uses the page's list rather than asking again", async () => {
  routes = { '/api/auth/session': ADMIN, '/api/config': { problems: PROBLEMS } }
  const handed = PROBLEMS.slice(1, 2)
  const page = h(AdminPage, { tab: 'stack', onTab() {}, onBack() {}, domains: [], currentUser: 'ann', configProblems: handed })
  const view = await render(h(AuthProvider, null, h(RefreshProvider, { refreshMs: 0 }, page)))
  cleanups.push(view.unmount)
  await settle(60)
  const tab = Array.from(view.container.querySelectorAll('.admin-nav-item')).find((b) => b.textContent.startsWith('Monitoring stack'))
  assert.ok(tab.querySelector('.config-count.is-warning'), 'the count on the tab')
  assert.equal(view.container.querySelector('.stack-config .stack-service-state').textContent, '1 problem', 'the list is the one handed down')
  assert.ok(!requests.includes('/api/config'), 'not asked twice')
  const users = Array.from(view.container.querySelectorAll('.admin-nav-item')).find((b) => b.textContent === 'Users')
  assert.ok(users && !users.querySelector('.config-count'), 'only the stack tab carries it')
})

test('a hidden browser tab asks nothing, and asks at once on coming back', async () => {
  const { useConfigProblems } = await import('../src/hooks/useStackDiagnostics.js')
  routes = { '/api/config': { problems: PROBLEMS } }
  let hidden = true
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  cleanups.push(() => delete document.hidden)
  let latest = null
  function Probe() {
    latest = useConfigProblems(true)
    return null
  }
  const view = await render(h(Probe))
  cleanups.push(view.unmount)
  await settle()
  assert.ok(!requests.includes('/api/config'), 'nobody is looking')
  hidden = false
  await inAct(() => document.dispatchEvent(new window.Event('visibilitychange')))
  await settle()
  assert.equal(requests.filter((p) => p === '/api/config').length, 1)
  assert.equal(latest.length, 2)
})
