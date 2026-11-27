// The dock against a real DOM: how it comes out and goes back, the
// fleet-status rollup as a set of filters (and the order a wall's owner puts
// it in, remembered), the trash, and which of the ways in each kind of reader
// is offered - an admin, a viewer, and a browser that is not signed in.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let Sidebar
let AuthProvider
let BoardLayoutProvider
let session = null
let calls = []
const cleanups = []

const ADMIN = { authenticated: true, user: 'ann', role: 'admin', is_admin: true, can_write: true, auth_required: true }
const VIEWER = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true }
const SIGNED_OUT = { authenticated: false, auth_required: true }

before(async () => {
  installDom()
  globalThis.fetch = async (url) => {
    const path = new URL(String(url), 'http://localhost').pathname
    if (path === '/api/auth/session') return { ok: true, status: 200, json: async () => session }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: Sidebar } = await import('../src/components/Sidebar.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
  ;({ BoardLayoutProvider } = await import('../src/hooks/useBoardLayout.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  session = null
  calls = []
  localStorage.clear()
  document.body.innerHTML = ''
})

const SUMMARY = { down: 2, up: 5, unknown: 0, pending: 1, inactive: 0, archived: 3, trashed: 1, live: 8 }

function props(over = {}) {
  const record = (name) => (...args) => calls.push([name, ...args])
  return {
    fleet: [],
    summary: SUMMARY,
    view: 'server',
    selectedId: null,
    statusFilter: 'all',
    onStatusFilter: record('filter'),
    onSelectServer: record('select'),
    onShowFleet: record('fleet'),
    onShowHome: record('home'),
    onShowQuery: record('query'),
    onShowAvailability: record('availability'),
    onAddServer: record('add'),
    onScan: record('scan'),
    onEnrolmentCodes: record('enrol'),
    ...over,
  }
}

async function mount(over = {}, who = ADMIN) {
  session = who
  const view = await render(h(AuthProvider, null, h(Sidebar, props(over))))
  cleanups.push(view.unmount)
  await inAct(() => new Promise((r) => setTimeout(r, 20)))
  return view
}

const button = (root, text) => Array.from(root.querySelectorAll('button')).find((b) => b.textContent.trim() === text)
const dots = (root) => Array.from(root.querySelectorAll('.status-row .status-dot')).map((el) => el.className.replace('status-dot dot-', ''))
const labels = (root) => Array.from(root.querySelectorAll('.status-row-label')).map((el) => el.textContent)
const row = (root, label) => Array.from(root.querySelectorAll('.status-row')).find((r) => r.querySelector('.status-row-label').textContent === label)

test('each tally is a filter; the active one clears it, and an empty one cannot be chosen', async () => {
  const { container, rerender } = await mount()
  // What is wrong first, then what is fine, then what is still arriving.
  assert.deepEqual(dots(container), ['down', 'up', 'unknown', 'pending', 'inactive', 'archived'])
  const down = row(container, labels(container)[0])
  assert.equal(down.querySelector('.status-row-count').textContent, '2')
  assert.equal(down.title, `Show only the 2 ${labels(container)[0].toLowerCase()}`)
  await click(down)
  assert.deepEqual(calls.at(-1), ['filter', 'down'])

  const empty = row(container, labels(container)[2])
  assert.ok(empty.disabled)
  assert.ok(empty.classList.contains('is-zero'))
  assert.match(empty.title, /^No servers are /)

  await rerender(h(AuthProvider, null, h(Sidebar, props({ statusFilter: 'down' }))))
  const active = row(container, labels(container)[0])
  assert.equal(active.getAttribute('aria-pressed'), 'true')
  assert.equal(active.title, 'Show all servers')
  await click(active)
  assert.deepEqual(calls.at(-1), ['filter', 'all'])
})

test('the rollup can be reordered, is remembered, and can be put back', async () => {
  const { container } = await mount()
  const before = labels(container)
  await click(button(container, 'Reorder'))
  assert.equal(button(container, 'Done').getAttribute('aria-pressed'), 'true')
  assert.ok(!container.querySelector('.status-rollup .status-row-count'), 'arrows take the counts’ place')
  assert.ok(container.querySelector(`[aria-label="Move ${before[0]} up"]`).disabled, 'the top row cannot go higher')
  assert.ok(container.querySelector(`[aria-label="Move ${before.at(-1)} down"]`).disabled)
  assert.ok(!button(container, 'Reset to default order'), 'nothing to reset yet')

  await click(container.querySelector(`[aria-label="Move ${before[1]} up"]`))
  await click(container.querySelector(`[aria-label="Move ${before[1]} down"]`))
  await click(container.querySelector(`[aria-label="Move ${before[1]} down"]`))
  const moved = [before[0], before[2], before[1], ...before.slice(3)]
  assert.deepEqual(labels(container), moved)
  assert.deepEqual(JSON.parse(localStorage.getItem('unidash.statusOrder')), ['down', 'unknown', 'up', 'pending', 'inactive', 'archived'])

  await click(button(container, 'Done'))
  assert.deepEqual(labels(container), moved)
  assert.ok(container.querySelector('.status-rollup .status-row-count'), 'filters again')

  await click(button(container, 'Reorder'))
  await click(button(container, 'Reset to default order'))
  assert.deepEqual(labels(container), before)
})

test('a stored order this build does not recognise is ignored', async () => {
  localStorage.setItem('unidash.statusOrder', JSON.stringify(['up', 'down']))
  const { container } = await mount()
  assert.equal(labels(container).length, 6)
  assert.equal(row(container, labels(container)[0]).querySelector('.status-dot').className, 'status-dot dot-down')
})

test('an admin is offered every way in, and each one does what it says', async () => {
  const { container } = await mount()
  for (const [text, call] of [
    ['Availability', 'availability'],
    ['PromQL', 'query'],
    ['Add server', 'add'],
    ['Scan network', 'scan'],
    ['Enrolment codes', 'enrol'],
  ]) {
    await click(button(container, text))
    assert.equal(calls.at(-1)[0], call, text)
  }
  await click(container.querySelector('.sidebar-brand'))
  assert.equal(calls.at(-1)[0], 'home')
})

test('a viewer can look but is offered nothing that writes, and no PromQL', async () => {
  const { container } = await mount({}, VIEWER)
  assert.ok(button(container, 'Availability'))
  for (const text of ['PromQL', 'Add server', 'Scan network', 'Enrolment codes']) assert.ok(!button(container, text), text)
})

test('a browser that is not signed in has no Availability either', async () => {
  const { container } = await mount({}, SIGNED_OUT)
  for (const text of ['Availability', 'PromQL', 'Add server', 'Enrolment codes']) assert.ok(!button(container, text), text)
})

test('the trash is a filter of its own, and says how many are waiting to go', async () => {
  const { container, rerender } = await mount()
  const trash = container.querySelector('.sidebar-trash')
  assert.equal(trash.title, '1 server in the trash, deleted after 7 days')
  await click(trash)
  assert.deepEqual(calls.at(-1), ['filter', 'trashed'])
  await rerender(h(AuthProvider, null, h(Sidebar, props({ statusFilter: 'trashed', summary: { ...SUMMARY, trashed: 0 } }))))
  assert.equal(trash.title, 'Nothing in the trash')
  assert.ok(trash.classList.contains('active'))
  await click(trash)
  assert.deepEqual(calls.at(-1), ['filter', 'all'])
})

// React builds enter and leave out of mouseover and mouseout.
const enter = (el) =>
  inAct(() => {
    el.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }))
  })
const leave = (el) =>
  inAct(() => {
    el.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))
  })
const wait = (ms) => inAct(() => new Promise((r) => setTimeout(r, ms)))

test('the dock waits off the edge, comes out at the edge, and goes back when the pointer leaves', async () => {
  const { container } = await mount()
  const dock = container.querySelector('.dock')
  assert.ok(!dock.classList.contains('is-out'))
  await enter(container.querySelector('.dock-hot'))
  assert.ok(dock.classList.contains('is-out'))
  // Back over the dock before it has gone: it stays.
  await leave(dock)
  await enter(dock)
  await wait(500)
  assert.ok(dock.classList.contains('is-out'))
  await leave(dock)
  await wait(500)
  assert.ok(!dock.classList.contains('is-out'))
})

test('Edit layout is a tile on pages with a board; going to another page ends edit mode', async () => {
  session = ADMIN
  const dock = (view) => h(AuthProvider, null, h(BoardLayoutProvider, null, h(Sidebar, props({ view }))))
  const { container, rerender, unmount } = await render(dock('fleet'))
  cleanups.push(unmount)
  await click(container.querySelector('.ud-edit-layout'))
  assert.equal(document.documentElement.getAttribute('data-ud-edit'), 'on')
  await rerender(dock('promql'))
  assert.equal(container.querySelector('.ud-edit-layout'), null, 'no board, no tile')
  assert.equal(document.documentElement.getAttribute('data-ud-edit'), 'off')
})

test('pinned, the dock stays out after the pointer leaves, and the choice is remembered', async () => {
  const { container } = await mount()
  const dock = container.querySelector('.dock')
  const pin = container.querySelector('.dock-pin')
  assert.equal(pin.getAttribute('aria-pressed'), 'false')
  await click(pin)
  assert.equal(pin.getAttribute('aria-pressed'), 'true')
  assert.ok(dock.classList.contains('is-pinned'))
  await leave(dock)
  await wait(500)
  assert.ok(dock.classList.contains('is-out'))
  assert.match(localStorage.getItem(Object.keys(localStorage).find((k) => k.includes('dockPinned'))), /true/)
  await click(pin)
  assert.ok(!dock.classList.contains('is-pinned'))
})

test('the orb opens the rollup beside the dock, which stays out until a press elsewhere', async () => {
  const { container } = await mount()
  const dock = container.querySelector('.dock')
  const orb = container.querySelector('.dock-orb')
  const rollup = container.querySelector('#dock-rollup')
  // Five of eight healthy, said in its words and drawn as its ring.
  assert.match(orb.textContent, /Fleet status · 5 of 8 healthy/)
  assert.equal(orb.style.getPropertyValue('--healthy'), '63')
  assert.equal(rollup.dataset.open, 'no')

  await click(orb)
  assert.equal(orb.getAttribute('aria-expanded'), 'true')
  assert.equal(rollup.dataset.open, 'yes')
  await leave(dock)
  await wait(500)
  assert.ok(dock.classList.contains('is-out'), 'not while the rollup is open')

  await inAct(() => {
    document.body.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }))
  })
  assert.equal(rollup.dataset.open, 'no')
  await wait(500)
  assert.ok(!dock.classList.contains('is-out'))
})

test('an empty fleet draws a whole ring, and the trash shows no count', async () => {
  const { container } = await mount({ summary: { live: 0, trashed: 0 } })
  assert.equal(container.querySelector('.dock-orb').style.getPropertyValue('--healthy'), '100')
  assert.equal(container.querySelector('.sidebar-trash .dock-count'), null)
})

test('focus brings the dock out, and it goes when focus leaves it', async () => {
  const { container } = await mount()
  const dock = container.querySelector('.dock')
  await inAct(() => container.querySelector('.sidebar-brand').focus())
  assert.ok(dock.classList.contains('is-out'))
  await inAct(() => container.querySelector('.sidebar-brand').blur())
  await wait(500)
  assert.ok(!dock.classList.contains('is-out'))
})

// --- The network side's dock ------------------------------------------------

const TYPES = [
  { key: 'switch', label: 'Switch', plural: 'Switches', servers: [{ id: 's1' }, { id: 's2' }] },
  { key: 'ups', label: 'UPS', plural: 'UPSs', servers: [{ id: 'u1' }] },
]

function networkRail(over = {}) {
  const record = (name) => (...args) => calls.push([name, ...args.filter((a) => typeof a !== 'object' || a === null)])
  return { types: TYPES, focus: 'all', onFocus: record('focus'), onAddDevice: record('device'), ...over }
}

test('on the network side the dock counts devices, and lists the types it has', async () => {
  const { container } = await mount({ view: 'network', network: networkRail() })
  const heading = Array.from(container.querySelectorAll('.sidebar-section-label')).map((l) => l.textContent)
  assert.ok(heading[0].startsWith('Devices'), heading[0])
  assert.ok(heading.includes('Types'))
  const types = Array.from(container.querySelectorAll('.type-row')).map((r) => r.textContent)
  // Only the types present, with their counts; no row for a type with none.
  assert.deepEqual(types, ['Switches2', 'UPSs1'])
  assert.match(container.querySelector('.dock-orb').textContent, /Devices · 5 of 8 healthy/)
  assert.equal(container.querySelector('.sidebar-trash').title, '1 device in the trash, deleted after 7 days')
})

test('a type is a filter for the page, and pressed again lets every device back', async () => {
  const { container, rerender } = await mount({ view: 'network', network: networkRail() })
  await click(container.querySelector('.type-row'))
  assert.deepEqual(calls.at(-1), ['focus', 'type:switch'])
  await rerender(h(AuthProvider, null, h(Sidebar, props({ view: 'network', network: networkRail({ focus: 'type:switch' }) }))))
  const active = container.querySelector('.type-row')
  assert.equal(active.getAttribute('aria-pressed'), 'true')
  await click(active)
  assert.deepEqual(calls.at(-1), ['focus', 'all'])
})

test('the network side adds devices, and offers no scan and no enrolment codes', async () => {
  const { container } = await mount({ view: 'network', network: networkRail() })
  for (const text of ['Add server', 'Scan network', 'Enrolment codes']) assert.ok(!button(container, text), text)
  await click(button(container, 'Add device'))
  assert.deepEqual(calls.at(-1), ['device'])
  // The picker speaks of devices too.
  assert.match(container.querySelector('.server-menu-button-label').textContent, /Network overview/)
})

test('without a network rail, the servers side has no Types section at all', async () => {
  const { container } = await mount({ view: 'fleet' })
  assert.equal(container.querySelector('.type-row'), null)
  assert.ok(button(container, 'Add server'))
})
