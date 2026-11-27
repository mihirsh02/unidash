// The Servers | Network switch and the side it moves between, against a real
// DOM and a stubbed session: drawn for an admin with the side on screen
// pressed, its address (#/network), the side remembered for the next visit,
// and no switch at all for an account held to one side - which is kept on
// its side whatever address it is given. Then the same side from the keys
// (g n, g s) and the command palette.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'
import { resolveKey } from '../src/lib/shortcuts.js'
import { actionsFor } from '../src/lib/palette.js'

let h
let AuthProvider
let useAuth
let RefreshProvider
let SideSwitch
let Header
let useHashRoute
let useSide
let session = null
const shells = []
const shell = () => shells.at(-1)
const cleanups = []

const ADMIN = { authenticated: true, user: 'ann', role: 'admin', is_admin: true, can_write: true, auth_required: true, side: 'all' }
const NETWORK_ADMIN = { authenticated: true, user: 'nia', role: 'domain_admin', is_admin: false, can_write: true, auth_required: true, side: 'network' }
const VIEWER = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true, side: 'servers' }
// An API from before sides: no `side` at all.
const OLD_ADMIN = { authenticated: true, user: 'old', role: 'admin', is_admin: true, can_write: true, auth_required: true }
const OLD_VIEWER = { authenticated: true, user: 'ov', role: 'viewer', is_admin: false, can_write: false, auth_required: true }

before(async () => {
  installDom()
  globalThis.fetch = async (url) => {
    const path = new URL(String(url), 'http://localhost').pathname
    if (path === '/api/auth/session') return { ok: true, status: 200, json: async () => session }
    return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({ detail: 'not in this test' }) }
  }
  ;({ createElement: h } = await import('react'))
  ;({ AuthProvider, default: useAuth } = await import('../src/hooks/useAuth.js'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
  ;({ default: SideSwitch } = await import('../src/components/SideSwitch.jsx'))
  ;({ default: Header } = await import('../src/components/Header.jsx'))
  ;({ default: useHashRoute } = await import('../src/hooks/useHashRoute.js'))
  ;({ default: useSide } = await import('../src/hooks/useSide.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  session = null
  shells.length = 0
  localStorage.clear()
  window.history.replaceState(null, '', '/')
  document.body.innerHTML = ''
})

const settle = (ms = 30) => inAct(() => new Promise((r) => setTimeout(r, ms)))

/** The part of the shell that holds the side: the route, the side, the switch. */
function Shell() {
  const [route, navigate] = useHashRoute()
  const sides = useSide(route, navigate)
  shells.push({ route, navigate, ...sides })
  return sides.canSwitch ? h(SideSwitch, { side: sides.side, onSwitch: sides.switchTo }) : null
}

async function mount(who, hash = '#/') {
  session = who
  window.history.replaceState(null, '', `/${hash}`)
  // The session first, as AuthGate waits for it before the dashboard mounts.
  function Gate() {
    return useAuth().loading ? null : h(Shell)
  }
  const view = await render(h(AuthProvider, null, h(Gate)))
  cleanups.push(view.unmount)
  await settle()
  return view
}

const options = (root) =>
  Array.from(root.querySelectorAll('.side-switch-opt')).map((b) => [b.textContent.trim(), b.getAttribute('aria-pressed')])

test('an admin gets the switch, with the side on screen pressed', async () => {
  const { container } = await mount(ADMIN)
  assert.equal(container.querySelector('.side-switch').getAttribute('aria-label'), 'Dashboard side')
  assert.deepEqual(options(container), [['Servers', 'true'], ['Network', 'false']])
  assert.equal(shell().side, 'servers')
})

test('pressing Network goes to #/network, and pressing Servers comes back', async () => {
  const { container } = await mount(ADMIN)
  const network = Array.from(container.querySelectorAll('.side-switch-opt'))[1]
  await click(network)
  assert.equal(window.location.hash, '#/network')
  assert.equal(shell().side, 'network')
  assert.deepEqual(options(container), [['Servers', 'false'], ['Network', 'true']])
  assert.ok(container.querySelector('.side-switch--network'), 'the network side wears its colour')
  await click(Array.from(container.querySelectorAll('.side-switch-opt'))[0])
  assert.equal(window.location.hash, '#/')
  assert.equal(shell().side, 'servers')
})

test('the side is remembered: the next visit to #/ opens where the last one was', async () => {
  const first = await mount(ADMIN)
  await click(Array.from(first.container.querySelectorAll('.side-switch-opt'))[1])
  assert.equal(JSON.parse(localStorage.getItem('unidash.side')), 'network')
  await first.unmount()
  cleanups.length = 0

  // A plain load of the dashboard's own address.
  const again = await mount(ADMIN, '')
  assert.equal(shell().side, 'network')
  // The address is corrected in place, so Back does not land on #/ again.
  assert.equal(window.location.hash, '#/network')
  assert.deepEqual(options(again.container), [['Servers', 'false'], ['Network', 'true']])
})

test('#/network always opens the network side, whatever was last used', async () => {
  localStorage.setItem('unidash.side', JSON.stringify('servers'))
  await mount(ADMIN, '#/network')
  assert.equal(shell().side, 'network')
  assert.equal(JSON.parse(localStorage.getItem('unidash.side')), 'network')
})

test('a page with a counterpart keeps its place; any other goes to the other overview', async () => {
  await mount(ADMIN, '#/availability')
  await inAct(() => shell().switchTo('network'))
  assert.equal(window.location.hash, '#/availability')
  assert.equal(shell().side, 'network')
  await inAct(() => shell().navigate({ view: 'server', id: 'abc' }))
  await inAct(() => shell().switchTo('servers'))
  assert.equal(window.location.hash, '#/')
})

test('a network account has no switch and is only ever on the network side', async () => {
  const { container } = await mount(NETWORK_ADMIN, '#/')
  assert.equal(container.querySelector('.side-switch'), null)
  assert.equal(shell().side, 'network')
  assert.equal(shell().canSwitch, false)
  assert.equal(window.location.hash, '#/network')
  // Nothing it can press moves it, either.
  await inAct(() => shell().switchTo('servers'))
  assert.equal(shell().side, 'network')
})

test('a servers account has no switch, and a link to #/network lands on its own overview', async () => {
  const { container } = await mount(VIEWER, '#/network')
  assert.equal(container.querySelector('.side-switch'), null)
  assert.equal(shell().side, 'servers')
  assert.equal(window.location.hash, '#/')
})

test('an API that says nothing of sides: an admin has both, anyone else the servers side', async () => {
  let view = await mount(OLD_ADMIN)
  assert.ok(view.container.querySelector('.side-switch'))
  await view.unmount()
  cleanups.length = 0
  view = await mount(OLD_VIEWER, '#/network')
  assert.equal(view.container.querySelector('.side-switch'), null)
  assert.equal(shell().side, 'servers')
})

test('the top bar draws the switch first, before the clock, and not for a held account', async () => {
  const props = (sides) => ({
    view: 'fleet',
    refresh: { rangeMinutes: 60, onRangeChange() {}, refreshMs: 15000, onRefreshChange() {}, onManualRefresh() {} },
    account: { onSignIn() {}, onChangePassword() {}, onManageUsers: null, onTour() {} },
    filters: {
      search: '', onSearchChange() {}, sortBy: 'status', onSortChange() {},
      unhealthyOnly: false, onUnhealthyToggle() {}, domains: [], domainFilter: 'all', onDomainFilter() {},
      onManageDomains() {},
    },
    bell: { fleet: [], onStatusFilter() {}, activeAlerts: { alerts: [], at: null, error: null } },
    sides,
  })
  session = ADMIN
  const switched = []
  const view = await render(
    h(AuthProvider, null, h(RefreshProvider, { refreshMs: 0, manualKey: 0 },
      h(Header, props({ side: 'network', canSwitch: true, onSwitch: (s) => switched.push(s) }))))
  )
  cleanups.push(view.unmount)
  await settle()
  const bar = view.container.querySelector('.topbar')
  assert.ok(bar.classList.contains('topbar--network'), 'the network side has its line under the bar')
  const row = bar.querySelector('.topbar-row--session')
  assert.ok(row.firstElementChild.classList.contains('side-switch'), 'first in the row')
  assert.ok(row.firstElementChild.nextElementSibling.classList.contains('last-updated'), 'then the clock')
  await click(bar.querySelectorAll('.side-switch-opt')[0])
  assert.deepEqual(switched, ['servers'])
  // The pressed half does nothing.
  await click(bar.querySelectorAll('.side-switch-opt')[1])
  assert.deepEqual(switched, ['servers'])

  await view.rerender(
    h(AuthProvider, null, h(RefreshProvider, { refreshMs: 0, manualKey: 0 },
      h(Header, props({ side: 'servers', canSwitch: false, onSwitch() {} }))))
  )
  assert.equal(view.container.querySelector('.side-switch'), null)
  assert.ok(!view.container.querySelector('.topbar').classList.contains('topbar--network'))
})

test('the top bar publishes its height, for what sticks just under it, and takes it back when it goes', async () => {
  // jsdom has no layout: the bar is given a height.
  const measured = window.HTMLElement.prototype.getBoundingClientRect
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const height = this.classList.contains('topbar') ? 56.4 : 0
    return { top: 0, left: 0, right: 0, bottom: height, width: 0, height, x: 0, y: 0 }
  }
  cleanups.push(() => {
    window.HTMLElement.prototype.getBoundingClientRect = measured
  })
  session = ADMIN
  const view = await render(
    h(AuthProvider, null, h(RefreshProvider, { refreshMs: 0, manualKey: 0 },
      h(Header, {
        view: 'admin',
        refresh: { rangeMinutes: 60, onRangeChange() {}, refreshMs: 15000, onRefreshChange() {}, onManualRefresh() {} },
        account: { onSignIn() {}, onChangePassword() {}, onManageUsers: null, onTour() {} },
        filters: {},
        bell: { fleet: [], onStatusFilter() {}, activeAlerts: { alerts: [], at: null, error: null } },
      })))
  )
  await settle()
  const root = document.documentElement
  assert.equal(root.style.getPropertyValue('--topbar-height'), '56px', 'the edit bar and the audit log read it')
  await view.unmount()
  assert.equal(root.style.getPropertyValue('--topbar-height'), '', 'no bar, no height')
})

test('g n and g s are the two sides; the palette offers the one not on screen', () => {
  const g = resolveKey({ key: 'g' }, { now: 0 })
  assert.equal(resolveKey({ key: 'n' }, { pending: g.pending, now: 10 }).command, 'network')
  assert.equal(resolveKey({ key: 's' }, { pending: g.pending, now: 10 }).command, 'servers')
  // Typed into a field, they are letters.
  assert.equal(resolveKey({ key: 'n' }, { pending: g.pending, now: 10, typing: true }).command, null)

  const ctx = (over) => ({ view: 'fleet', canWrite: true, isAdmin: true, authRequired: true, authenticated: true, page: new Set(), ...over })
  const ids = (c) => actionsFor(c).map((a) => a.id)
  assert.ok(ids(ctx({ side: 'servers', canSwitch: true })).includes('network'))
  assert.ok(!ids(ctx({ side: 'servers', canSwitch: true })).includes('servers'))
  assert.ok(ids(ctx({ side: 'network', canSwitch: true, view: 'network' })).includes('servers'))
  // Scan looks for exporters over TCP, which a device does not run.
  assert.ok(!ids(ctx({ side: 'network', canSwitch: true, view: 'network' })).includes('scan'))
  assert.ok(ids(ctx({ side: 'network', canSwitch: true, view: 'network' })).includes('layout'))
  for (const side of ['servers', 'network']) {
    const held = ids(ctx({ side, canSwitch: false }))
    assert.ok(!held.includes('network') && !held.includes('servers'), side)
  }
})
