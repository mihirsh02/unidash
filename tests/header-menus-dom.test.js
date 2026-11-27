// The two menus at the right of the top bar against a real DOM: the bell
// (components/NotificationsMenu.jsx) - its rows, badge, dismissals and the
// desktop switch - and the account menu (components/UserMenu.jsx).
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let NotificationsMenu
let UserMenu
let AuthProvider
let RefreshProvider
let session = null
let posts = []
const raised = []
const cleanups = []

const ADMIN = { authenticated: true, user: 'ann.lee', role: 'admin', is_admin: true, can_write: true, auth_required: true }

before(async () => {
  installDom()
  // A browser that has already allowed notifications; read once, at import.
  class FakeNotification {
    static permission = 'granted'
    static requestPermission = async () => 'granted'
    constructor(title, options) {
      raised.push({ title, ...options })
    }
    close() {}
  }
  window.Notification = globalThis.Notification = FakeNotification
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname
    if (init.method && init.method !== 'GET') posts.push(path)
    if (path === '/api/auth/session') return { ok: true, status: 200, json: async () => session }
    return { ok: true, status: 200, json: async () => ({}) }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: NotificationsMenu } = await import('../src/components/NotificationsMenu.jsx'))
  ;({ default: UserMenu } = await import('../src/components/UserMenu.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  session = null
  posts = []
  raised.length = 0
  localStorage.clear()
  document.body.innerHTML = ''
})

const settle = (ms = 30) => inAct(() => new Promise((r) => setTimeout(r, ms)))
const buttonIn = (root, text) => Array.from(root.querySelectorAll('button')).find((b) => b.textContent.trim() === text)

const alert = (name, host, severity, fingerprint) => ({
  state: 'active',
  name,
  host,
  severity,
  fingerprint,
  startsAt: Date.now() - 5 * 60 * 1000,
})
const ALERTS = [
  alert('ServerDown', 'anish', 'critical', 'f1'),
  alert('ServerDown', 'vaishnavi', 'critical', 'f2'),
  alert('CustomRule', 'db-1', 'warning', 'f3'),
]
const FLEET = [
  { id: 1, name: 'new-box', state: 'pending' },
  { id: 2, name: 'old-box', state: 'trashed', expires_at: new Date(Date.now() + 3600 * 1000).toISOString() },
  { id: 3, name: 'kept-box', state: 'trashed', expires_at: new Date(Date.now() + 9 * 86400 * 1000).toISOString() },
]

function bell(props) {
  const element = (over) =>
    h(RefreshProvider, { refreshMs: 0 },
      h(NotificationsMenu, { fleet: [], activeAlerts: { alerts: [], loading: false, error: null }, ...props, ...over }))
  return element
}

async function mountBell(props = {}) {
  const element = bell(props)
  const view = await render(element())
  cleanups.push(view.unmount)
  return { ...view, again: (over) => view.rerender(element(over)) }
}

test('the bell folds alerts by rule, adds what the inventory needs, and counts unread rows on its badge', async () => {
  const { container } = await mountBell({ fleet: FLEET, activeAlerts: { alerts: ALERTS, unreachable: true } })
  const button = container.querySelector('.notif-bell')
  assert.equal(button.getAttribute('aria-label'), '5 unread notifications')
  assert.ok(button.classList.contains('is-critical'))
  assert.equal(container.querySelector('.notif-badge').textContent, '5')

  await click(button)
  const names = Array.from(container.querySelectorAll('.row-name')).map((n) => n.textContent)
  assert.equal(names[0], 'Server unreachable', 'critical first')
  assert.deepEqual(names.slice(1).sort(), ['1 machine awaiting approval', '1 server deleted within a day', 'Alertmanager is not running', 'CustomRule'])
  const down = container.querySelector('.row-critical')
  assert.match(down.textContent, /anish, vaishnavi · firing/)
  assert.equal(down.querySelector('.row-count').textContent, '2')
  assert.doesNotMatch(container.textContent, /kept-box/, 'a server with days left is not mentioned')
  assert.equal(button.getAttribute('aria-label'), 'Notifications', 'opening it reads everything')
  assert.equal(container.querySelector('.notif-badge'), null)
})

test('a row with a page behind it opens that page and closes the bell', async () => {
  const views = []
  const { container } = await mountBell({ fleet: FLEET, onStatusFilter: (v) => views.push(v) })
  await click(container.querySelector('.notif-bell'))
  await click(Array.from(container.querySelectorAll('.row-link')).find((b) => /awaiting approval/.test(b.textContent)))
  assert.deepEqual(views, ['pending'])
  assert.equal(container.querySelector('.notif-pop'), null)
})

test('dismissing hides a row for three hours, across a remount; Clear hides the rest', async () => {
  const first = await mountBell({ fleet: FLEET })
  await click(first.container.querySelector('.notif-bell'))
  assert.equal(first.container.querySelectorAll('.notif-list li').length, 2)
  await click(first.container.querySelector('.notif-list li button[aria-label="Dismiss"]'))
  assert.equal(first.container.querySelectorAll('.notif-list li').length, 1)
  await first.unmount()
  cleanups.pop()

  const second = await mountBell({ fleet: FLEET })
  await click(second.container.querySelector('.notif-bell'))
  assert.equal(second.container.querySelectorAll('.notif-list li').length, 1, 'still dismissed')
  await click(buttonIn(second.container, 'Clear'))
  assert.match(second.container.querySelector('.notif-empty').textContent, /Everything here has been dismissed/)
  assert.match(second.container.textContent, /nothing to report/)
})

test('with nothing at all, the bell says it is quiet', async () => {
  const { container } = await mountBell()
  const button = container.querySelector('.notif-bell')
  assert.equal(button.title, 'Nothing to report')
  await click(button)
  assert.match(container.querySelector('.notif-empty').textContent, /^All quiet/)
})

test('desktop alerts, once on, announce only what arrives afterwards, three at most and the rest in one', async () => {
  const view = await mountBell({ activeAlerts: { alerts: [ALERTS[0]] } })
  await click(view.container.querySelector('.notif-bell'))
  const toggle = view.container.querySelector('.notif-desktop')
  assert.equal(toggle.textContent, 'desktop: off')
  await click(toggle)
  assert.equal(toggle.textContent, 'desktop: on')
  assert.equal(raised.length, 0, 'what was already standing is not announced')

  const more = ['A', 'B', 'C', 'D', 'E'].map((n, i) => alert(n, `h${i}`, 'warning', `n${i}`))
  await view.again({ activeAlerts: { alerts: [ALERTS[0], ...more] } })
  assert.deepEqual(raised.map((n) => n.title), ['A', 'B', 'C', 'and 2 more'])
  assert.equal(raised[0].tag, 'unidash:alert:A')

  await click(toggle)
  assert.equal(toggle.textContent, 'desktop: off')
})

async function mountUser(who, props = {}) {
  session = who
  const calls = []
  const record = (name) => () => calls.push(name)
  const view = await render(
    h(AuthProvider, null,
      h(UserMenu, { onSignIn: record('signIn'), onChangePassword: record('password'), ...props }))
  )
  cleanups.push(view.unmount)
  await settle()
  return { root: view.container, calls, record }
}

test('signed out, the account slot is a Sign in button', async () => {
  const { root, calls } = await mountUser({ authenticated: false, auth_required: true })
  await click(buttonIn(root, 'Sign in'))
  assert.deepEqual(calls, ['signIn'])
})

test('a backend with no accounts leaves the slot empty', async () => {
  const { root } = await mountUser({ authenticated: false, auth_required: false })
  assert.equal(root.querySelector('.user-slot').childElementCount, 0)
})

test("the account menu shows the first name and role, and each item does its own thing and closes it", async () => {
  const { root, calls } = await mountUser(ADMIN, {
    onAdminPanel: () => calls.push('admin'),
    onManageUsers: () => calls.push('users'),
  })
  const button = root.querySelector('.user-menu-button')
  assert.equal(root.querySelector('.user-name').textContent, 'Ann')
  assert.match(button.title, /^Signed in as ann\.lee · /)

  for (const [item, call] of [['Change password', 'password'], ['Users', 'users']]) {
    await click(button)
    await click(buttonIn(root, item))
    assert.equal(calls.at(-1), call)
    assert.equal(root.querySelector('.user-menu-list'), null, `${item} closes the menu`)
  }
  await click(button)
  assert.ok(root.querySelector('.user-menu-role').textContent, 'the role heads the menu')
  await click(Array.from(root.querySelectorAll('[role="menuitem"]')).find((b) => b.textContent.startsWith('Admin panel')))
  assert.equal(calls.at(-1), 'admin')
})

test('Switch account signs out and opens the sign-in; Sign out only signs out', async () => {
  const { root, calls } = await mountUser(ADMIN)
  await click(root.querySelector('.user-menu-button'))
  await click(buttonIn(root, 'Switch account'))
  await settle()
  assert.deepEqual(posts, ['/api/auth/logout'])
  assert.deepEqual(calls, ['signIn'])

  session = ADMIN
  await click(root.querySelector('.user-menu-button'))
  await click(buttonIn(root, 'Sign out'))
  await settle()
  assert.equal(posts.length, 2)
  assert.deepEqual(calls, ['signIn'], 'no sign-in this time')
})
