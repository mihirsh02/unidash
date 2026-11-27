// The server page's header and banners against a real DOM: renaming (and
// the name the machine reports for itself), the lifecycle buttons each state
// offers and the call each one makes, the domain / host / role pickers, what
// the page says about a host that is down or not yet scraped, and what a
// viewer and a signed-out browser are and are not given. The page's requests
// are pinned in server-detail.test.js.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let ServerDetail
let AuthProvider
let session = null
let calls = []
const cleanups = []

const NOW = Math.floor(Date.now() / 1000)

const VIEWER = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true }
const SIGNED_OUT = { authenticated: false, auth_required: true }

function answer(body) {
  const out = {}
  for (const key of Object.keys(body.queries || {})) {
    const metric = key === 'osInfo' ? { server_id: 'srv-1', nodename: 'web-01.lan' } : { server_id: 'srv-1' }
    out[key] = { status: 'success', data: { resultType: 'vector', result: [{ metric, value: [NOW, '42'] }] } }
  }
  for (const key of Object.keys(body.ranges || {})) {
    out[key] = { status: 'success', data: { resultType: 'matrix', result: [{ metric: { server_id: 'srv-1' }, values: [[NOW - 60, '1'], [NOW, '2']] }] } }
  }
  return out
}

before(async () => {
  installDom()
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 })
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname
    const body = init.body ? JSON.parse(init.body) : null
    if (path === '/api/prom/batch') return { ok: true, status: 200, json: async () => answer(body) }
    if (path === '/api/auth/session' && session) return { ok: true, status: 200, json: async () => session }
    return { ok: false, status: 404, statusText: '', json: async () => ({ detail: 'not in this test' }) }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: ServerDetail } = await import('../src/components/ServerDetail.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  session = null
  calls = []
  document.body.innerHTML = ''
})

const SERVER = {
  id: 'srv-1',
  name: 'web-01',
  os: 'linux',
  status: 'up',
  state: 'active',
  role: 'general',
  addresses: ['10.0.0.1'],
  instance: '10.0.0.1:9100',
  activeAddress: '10.0.0.1',
  targets: [{ instance: '10.0.0.1:9100', address: '10.0.0.1', health: 'up' }],
  guests: [],
  lastSeen: null,
}

const FLEET = [
  SERVER,
  { id: 'hv-1', name: 'hyperv-01', state: 'active' },
  { id: 'vm-2', name: 'guest-02', host_id: 'srv-1', state: 'active' },
  { id: 'old', name: 'binned', state: 'trashed' },
]

/** Every callback the page takes, each recording what it was called with. */
function handlers(refuse = null) {
  const record =
    (name) =>
    (...args) => {
      calls.push([name, ...args.map((a) => (a && typeof a === 'object' && 'id' in a ? a.id : a))])
      return refuse ? Promise.reject(new Error(refuse)) : Promise.resolve()
    }
  return Object.fromEntries(
    ['onBack', 'onDelete', 'onStateChange', 'onNameChange', 'onDomainChange', 'onHostChange', 'onRoleChange', 'onOpenServer', 'onAddressesChange', 'onMerge'].map((k) => [k, record(k.slice(2).replace(/^./, (c) => c.toLowerCase()))])
  )
}

async function open(server = SERVER, { who = null, refuse = null, domains = [{ id: 'd1', name: 'Apps' }] } = {}) {
  session = who
  const page = h(ServerDetail, { server, fleet: FLEET, rangeMinutes: 60, domains, ...handlers(refuse) })
  const view = await render(who ? h(AuthProvider, null, page) : page)
  cleanups.push(view.unmount)
  await inAct(() => new Promise((r) => setTimeout(r, 40)))
  // The whole document: the page, and its action panel, which is rendered
  // into <body> beside it (ServerActions.jsx). Closed, the panel is hidden
  // but its controls are there to press, as the command palette presses
  // them; server-actions-dom.test.js has the ball itself.
  return document.body
}

const button = (root, text) => Array.from(root.querySelectorAll('button')).find((b) => b.textContent.trim() === text)
const byLabel = (root, label) => root.querySelector(`[aria-label="${label}"]`)
const banners = (root) => Array.from(root.querySelectorAll('.detail-banner')).map((b) => b.textContent.replace(/\s+/g, ' ').trim())

async function type(input, value) {
  await inAct(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
async function pick(select, value) {
  await inAct(() => {
    select.value = value
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}
const submit = (form) =>
  inAct(async () => {
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
    await new Promise((r) => setTimeout(r, 5))
  })

// --- the name --------------------------------------------------------------------

test('renaming: a new name is saved, a blank or unchanged one is a cancel, and Escape backs out', async () => {
  const root = await open()
  await click(byLabel(root, 'Rename web-01'))
  const input = byLabel(root, 'Server name')
  assert.equal(input.value, 'web-01')
  assert.equal(input.placeholder, 'web-01.lan', 'cleared, the field shows what the machine calls itself')
  assert.equal(root.querySelector('.name-count').textContent, '6/64')

  await type(input, '   ')
  assert.ok(button(root, 'Save').disabled)
  await submit(root.querySelector('.detail-name-edit'))
  assert.deepEqual(calls, [], 'blank is not a write')
  assert.ok(root.querySelector('h2'), 'and the editor closes')

  await click(byLabel(root, 'Rename web-01'))
  await submit(root.querySelector('.detail-name-edit'))
  assert.deepEqual(calls, [], 'nor is the same name again')

  await click(byLabel(root, 'Rename web-01'))
  await inAct(() => byLabel(root, 'Server name').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  assert.ok(!byLabel(root, 'Server name'))

  await click(byLabel(root, 'Rename web-01'))
  await type(byLabel(root, 'Server name'), ' web-01-prod ')
  await submit(root.querySelector('.detail-name-edit'))
  assert.deepEqual(calls, [['nameChange', 'srv-1', 'web-01-prod']])

  await click(byLabel(root, 'Rename web-01'))
  await click(button(root, 'Cancel'))
  assert.ok(!byLabel(root, 'Server name'))
})

test('the name the machine reports for itself is offered as a reset', async () => {
  const root = await open()
  assert.match(root.querySelector('.detail-reported').textContent, /reports itself as web-01\.lan/)
  await click(button(root.querySelector('.detail-reported'), 'Reset'))
  assert.deepEqual(calls, [['nameChange', 'srv-1', 'web-01.lan']])
})

test('a change the API refuses is said on the page, not silently undone', async () => {
  const root = await open(SERVER, { refuse: 'Sign in to change this' })
  await click(button(root, 'Mark inactive'))
  await inAct(() => new Promise((r) => setTimeout(r, 5)))
  assert.equal(root.querySelector('.page-error').textContent, 'Sign in to change this')
})

// --- lifecycle -------------------------------------------------------------------

test('an active server can be marked inactive, archived or put in the trash', async () => {
  const root = await open()
  await click(button(root, 'Mark inactive'))
  await click(button(root, 'Archive'))
  await click(button(root, 'Delete'))
  assert.deepEqual(calls, [
    ['stateChange', 'srv-1', 'inactive'],
    ['stateChange', 'srv-1', 'archived'],
    ['stateChange', 'srv-1', 'trashed'],
  ])
  assert.deepEqual(banners(root), [], 'nothing to explain about an active machine that answers')
  assert.ok(root.querySelector('.thresholds-panel'), 'a writer can tune its alert lines')
})

test('each other state offers its way back, and says what it means', async () => {
  const cases = [
    ['pending', 'Approve', /waiting for approval/],
    ['inactive', 'Reactivate', /Marked inactive/],
    ['archived', 'Restore', /Archived: not scraped/],
    ['trashed', 'Restore', /deleted permanently seven days after/],
  ]
  for (const [state, action, banner] of cases) {
    calls = []
    const root = await open({ ...SERVER, state })
    await click(button(root, action))
    assert.deepEqual(calls, [['stateChange', 'srv-1', 'active']], state)
    assert.ok(banners(root).some((b) => banner.test(b)), state)
    assert.equal(!!button(root, 'Archive'), state === 'pending' || state === 'inactive', `${state}: Archive`)
    await cleanups.pop()()
  }
})

test('only from the trash can a server be deleted for good', async () => {
  const root = await open({ ...SERVER, state: 'trashed' })
  assert.ok(!button(root, 'Delete'))
  await click(button(root, 'Delete permanently'))
  assert.deepEqual(calls, [['delete', 'srv-1']])
})

// --- settings --------------------------------------------------------------------

test('domain, host machine and role save on pick', async () => {
  const root = await open()
  await pick(byLabel(root, 'Domain'), 'd1')
  // Not itself, not one of its own guests (a loop), not one in the trash.
  const host = byLabel(root, 'Runs on: host machine')
  assert.deepEqual(Array.from(host.options).map((o) => o.value), ['', 'hv-1'])
  await pick(host, 'hv-1')
  await pick(byLabel(root, 'Role'), 'database')
  assert.deepEqual(calls, [
    ['domainChange', 'srv-1', 'd1'],
    ['hostChange', 'srv-1', 'hv-1'],
    ['roleChange', 'srv-1', 'database'],
  ])
})

test('with no domains yet the picker says where to make one', async () => {
  const root = await open(SERVER, { domains: [] })
  const domain = byLabel(root, 'Domain')
  assert.ok(domain.disabled)
  assert.match(domain.title, /create one from the fleet toolbar/)
})

test('what it runs on and what runs on it are links to those machines', async () => {
  const root = await open({ ...SERVER, host: { id: 'hv-1', name: 'hyperv-01' }, guests: [{ id: 'vm-2', name: 'guest-02' }, { id: 'vm-3', name: 'guest-03' }] })
  const runsOn = root.querySelector('.detail-runs-on')
  assert.equal(runsOn.textContent, 'runs on hyperv-01 · hosts guest-02, guest-03')
  await click(button(runsOn, 'hyperv-01'))
  await click(button(runsOn, 'guest-03'))
  assert.deepEqual(calls, [['openServer', 'hv-1'], ['openServer', 'vm-3']])
})

test('Back goes back', async () => {
  const root = await open()
  await click(byLabel(root, 'Back to fleet'))
  assert.equal(calls[0][0], 'back')
})

// --- a host that is not answering ------------------------------------------------

test('a host that is down shows its last known state, the scrape error and the incident report', async () => {
  const down = {
    ...SERVER,
    status: 'down',
    lastSeen: NOW - 7200,
    lastError: 'connection refused',
    addresses: ['10.0.0.1', '192.168.0.1'],
    targets: [SERVER.targets[0], { instance: '192.168.0.1:9100', address: '192.168.0.1', health: 'down' }],
  }
  const root = await open(down)
  const text = banners(root)
  assert.ok(text.includes('Prometheus cannot scrape 10.0.0.1:9100 or any other address of this machine: connection refused'))
  assert.ok(text.some((b) => /^Showing last known data\. Readings and charts below are from the final successful scrape at .* \(2h 0m ago\)\. Nothing on this page is current\.$/.test(b)))
  assert.ok(button(root, 'Incident PDF'))
  // Every card and chart says it is from before the outage.
  const titles = Array.from(root.querySelectorAll('.stat-card, [class*="stat"]')).map((c) => c.textContent)
  assert.ok(titles.some((t) => /Uptime at last scrape/.test(t)))
  assert.ok(titles.some((t) => /CPU, last known/.test(t)))
  assert.match(root.textContent, /· until last scrape/)
  assert.match(root.textContent, /as of 2h 0m ago/)
})

test('a down host with no readings in a week says so, once the question has been answered', async () => {
  const down = { ...SERVER, status: 'down', lastSeen: null, lastSeenPending: false, lastError: null }
  let root = await open(down)
  assert.ok(banners(root).includes('Prometheus cannot scrape 10.0.0.1:9100.'))
  assert.ok(banners(root).some((b) => /No readings from this host in the last 7 days/.test(b)))
  await cleanups.pop()()

  root = await open({ ...down, lastSeenPending: true })
  assert.ok(!banners(root).some((b) => /No readings from this host/.test(b)), 'not while it is still being asked')
})

test('a server never scraped yet says it will be shortly', async () => {
  const root = await open({ ...SERVER, status: 'unknown' })
  assert.ok(banners(root).some((b) => /has not been scraped yet/.test(b)))
  assert.ok(!button(root, 'Incident PDF'))
})

// --- who is looking ----------------------------------------------------------------

test('a viewer reads the page and its files, and is offered nothing that changes it', async () => {
  const root = await open({ ...SERVER, role: 'database' }, { who: VIEWER })
  for (const label of ['Rename web-01', 'Domain', 'Runs on: host machine', 'Role']) {
    assert.ok(!byLabel(root, label), label)
  }
  for (const text of ['Mark inactive', 'Archive', 'Maintenance', 'Delete']) assert.ok(!button(root, text), text)
  assert.ok(!button(root.querySelector('.detail-reported'), 'Reset'), 'the reported name is shown, not offered')
  assert.equal(root.querySelector('.detail-role-text').textContent, 'Database', 'the role is said when it is not the default')
  assert.ok(button(root, 'Export data'), 'a file of what is on the screen')
  assert.ok(root.querySelector('.addresses-panel'))
  assert.ok(!root.querySelector('.thresholds-panel'), 'alert lines are a writer’s to set')
})

test('a signed-out browser gets no files and no address list', async () => {
  const root = await open(SERVER, { who: SIGNED_OUT })
  assert.ok(!button(root, 'Export data'))
  assert.ok(!root.querySelector('.addresses-panel'))
  assert.ok(!root.querySelector('.detail-role'), 'a default role is not worth saying')
})

test('Maintenance opens the planning dialog', async () => {
  const root = await open()
  await click(button(root, 'Maintenance'))
  for (let i = 0; i < 20 && !document.querySelector('[role="dialog"]'); i += 1) {
    await inAct(() => new Promise((r) => setTimeout(r, 25)))
  }
  assert.ok(document.querySelector('[role="dialog"]'))
})

// --- the sections' notes ------------------------------------------------------------

test('the sections explain themselves behind an "i" after their names, not in their bodies', async () => {
  const WRITER = { authenticated: true, user: 'wanda', role: 'admin', is_admin: true, can_write: true, auth_required: true }
  const root = await open(SERVER, { who: WRITER })
  const tips = Object.fromEntries(
    Array.from(root.querySelectorAll('.server-detail .panel-title .info-tip'), (tip) => [
      tip.getAttribute('aria-label'),
      document.getElementById(tip.getAttribute('aria-describedby')).textContent.replace(/\s+/g, ' ').trim(),
    ])
  )
  assert.match(tips['About availability'], /^Share of the time the server answered at any address/)
  assert.match(tips['About addresses'], /^Prometheus scrapes every address; whichever answers is this machine\./)
  assert.match(tips['About alert thresholds'], /^The lines this machine is judged by\. Blank uses the general role’s line/)
  // The sentences are gone from the sections themselves.
  for (const gone of ['.availability-note', '.thresholds-note', '.addresses-panel > p.finding-note']) {
    assert.equal(root.querySelector(`.server-detail ${gone}`), null, gone)
  }
})
