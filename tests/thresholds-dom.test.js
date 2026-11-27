// The server page's role select and Alert thresholds editor, rendered into
// jsdom: the placeholders are the role's lines, Save sends what the API
// takes and refuses what it would refuse, Reset goes back to the role, a
// viewer is told the role but offered nothing, and the fleet card's rings
// colour by the row's own lines.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let ThresholdsPanel
let ServerDetail
let FleetOverview
let AuthProvider
const cleanups = []

before(async () => {
  installDom()
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 })
  ;({ createElement: h } = await import('react'))
  ;({ default: ThresholdsPanel } = await import('../src/components/ThresholdsPanel.jsx'))
  ;({ default: ServerDetail } = await import('../src/components/ServerDetail.jsx'))
  ;({ default: FleetOverview } = await import('../src/components/FleetOverview.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

/** Every request answered: the batches empty, the session as given, the rest 404. */
function serve(session = null) {
  const before = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '').split('?')[0]
    const body = init.body ? JSON.parse(init.body) : null
    if (path === '/api/prom/batch') {
      const keys = Object.keys(body.queries || body.ranges || {})
      const out = Object.fromEntries(keys.map((k) => [k, { status: 'success', data: { resultType: 'vector', result: [] } }]))
      return { ok: true, status: 200, json: async () => out }
    }
    if (path === '/api/auth/session' && session) return { ok: true, status: 200, json: async () => session }
    return { ok: false, status: 404, json: async () => ({ detail: 'not found' }) }
  }
  cleanups.push(() => {
    globalThis.fetch = before
  })
}

async function mount(element) {
  const view = await render(element)
  cleanups.push(view.unmount)
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 30)))
  return view
}

async function type(input, value) {
  await inAct(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

async function choose(select, value) {
  await inAct(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set
    setter.call(select, value)
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}

const field = (root, metric, level) => root.querySelector(`input[name="threshold-${metric}-${level}"]`)
const button = (root, text) => Array.from(root.querySelectorAll('button')).find((b) => b.textContent.trim() === text)

async function submit(root) {
  await inAct(() => {
    root.querySelector('.thresholds-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 0)))
}

// --- The editor --------------------------------------------------------------

test("the placeholders are the role's lines, and nothing to save until something is typed", async () => {
  const { container } = await mount(h(ThresholdsPanel, { server: { id: 's', role: 'database', thresholds: null } }))
  assert.equal(field(container, 'memory', 'warn').placeholder, '95')
  assert.equal(field(container, 'memory', 'crit').placeholder, '98')
  assert.equal(field(container, 'cpu', 'warn').placeholder, '85')
  assert.equal(field(container, 'disk', 'warn').value, '')
  assert.ok(button(container, 'Save').disabled)
  assert.ok(button(container, 'Reset').disabled, 'nothing of its own to reset')
  assert.match(container.textContent, /database role/)
})

test('Save sends the metric typed, with its other line taken from the role', async () => {
  const saved = []
  const { container } = await mount(
    h(ThresholdsPanel, { server: { id: 's', role: 'database', thresholds: null }, onSave: async (...a) => saved.push(a) })
  )
  await type(field(container, 'memory', 'warn'), '90')
  assert.ok(!button(container, 'Save').disabled)
  await submit(container)
  assert.equal(saved.length, 1)
  assert.equal(saved[0][0].id, 's')
  assert.deepEqual(saved[0][1], { cpu: null, memory: { warn: 90, crit: 98 }, disk: null })
})

test('a line the API would refuse is named, marked and not sent', async () => {
  const saved = []
  const { container } = await mount(
    h(ThresholdsPanel, { server: { id: 's', role: 'general', thresholds: null }, onSave: async (...a) => saved.push(a) })
  )
  await type(field(container, 'disk', 'warn'), '97')
  await type(field(container, 'disk', 'crit'), '90')
  assert.match(container.querySelector('.thresholds-errors').textContent, /Disk: the warning line must be below/)
  assert.equal(field(container, 'disk', 'warn').getAttribute('aria-invalid'), 'true')
  assert.ok(button(container, 'Save').disabled)
  await submit(container)
  assert.equal(saved.length, 0)
  await type(field(container, 'disk', 'crit'), '101')
  assert.match(container.querySelector('.thresholds-errors').textContent, /0 to 100/)
})

test("stored overrides fill the form; Reset goes back to the role's lines", async () => {
  const saved = []
  const server = { id: 's', role: 'file', thresholds: { cpu: null, memory: null, disk: { warn: 90, crit: 96 } } }
  const { container } = await mount(h(ThresholdsPanel, { server, onSave: async (...a) => saved.push(a) }))
  assert.equal(field(container, 'disk', 'warn').value, '90')
  assert.equal(field(container, 'disk', 'crit').value, '96')
  assert.ok(button(container, 'Save').disabled, 'unchanged')
  await click(button(container, 'Reset'))
  assert.deepEqual(saved.map((a) => a[1]), [null])
  assert.equal(field(container, 'disk', 'warn').value, '')
})

test('a refused save says why and keeps what was typed', async () => {
  const { container } = await mount(
    h(ThresholdsPanel, {
      server: { id: 's', role: 'general', thresholds: null },
      onSave: async () => {
        throw new Error('This account may not change a server outside its domains')
      },
    })
  )
  await type(field(container, 'cpu', 'warn'), '70')
  await submit(container)
  assert.match(container.querySelector('.thresholds-errors').textContent, /outside its domains/)
  assert.equal(field(container, 'cpu', 'warn').value, '70')
})

// --- On the server page --------------------------------------------------------

const SERVER = {
  id: 'srv-1',
  name: 'sql-01',
  os: 'windows',
  status: 'up',
  state: 'active',
  role: 'database',
  thresholds: null,
  effective_thresholds: {
    cpu: { warn: 85, crit: 95 },
    memory: { warn: 95, crit: 98 },
    disk: { warn: 85, crit: 95 },
  },
  addresses: ['10.0.0.1'],
  instance: '10.0.0.1',
  activeAddress: '10.0.0.1',
  targets: [{ instance: '10.0.0.1', address: '10.0.0.1', health: 'up' }],
  guests: [],
  lastSeen: null,
}

function page(server, handlers = {}) {
  const noop = () => {}
  return h(ServerDetail, {
    server,
    fleet: [server],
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
    ...handlers,
  })
}

test('a writer picks the role from a select, which saves on pick', async () => {
  serve()
  const picked = []
  const { container } = await mount(page(SERVER, { onRoleChange: async (...a) => picked.push(a) }))
  // In the action panel, rendered into <body>.
  const select = document.querySelector('.actions-panel select[name="role"]')
  assert.equal(select.value, 'database')
  assert.deepEqual(Array.from(select.options).map((o) => o.value), ['general', 'database', 'file', 'web'])
  await choose(select, 'file')
  assert.equal(picked.length, 1)
  assert.equal(picked[0][0].id, 'srv-1')
  assert.equal(picked[0][1], 'file')
  assert.ok(container.querySelector('.thresholds-panel'), 'the editor is on the page')
})

test('a network device has no role to pick and no CPU, memory or disk to judge', async () => {
  serve()
  const { container } = await mount(page({ ...SERVER, os: 'network', role: 'general' }))
  assert.equal(document.querySelector('select[name="role"]'), null)
  assert.equal(container.querySelector('.thresholds-panel'), null)
})

test('a viewer is told the role, and offered neither the select nor the editor', async () => {
  serve({ authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true })
  const { container } = await mount(h(AuthProvider, null, page(SERVER)))
  assert.equal(document.querySelector('select[name="role"]'), null)
  assert.equal(container.querySelector('.detail-role-text').textContent, 'Database')
  assert.equal(container.querySelector('.thresholds-panel'), null)
})

test("the stat cards colour by the row's own lines", async () => {
  serve()
  const before = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null
    if (String(url).includes('/api/prom/batch') && body.queries && 'uptime' in body.queries) {
      const out = Object.fromEntries(
        Object.keys(body.queries).map((k) => [
          k,
          { status: 'success', data: { resultType: 'vector', result: k === 'memory' ? [{ metric: {}, value: [1, '90'] }] : [] } },
        ])
      )
      return { ok: true, status: 200, json: async () => out }
    }
    return before(url, init)
  }
  const memoryCard = (root) =>
    Array.from(root.querySelectorAll('.stat-card')).find((c) => c.querySelector('.stat-title')?.textContent === 'Memory now')
  // 90% on a database server is under its 95: not the amber a general
  // server's card shows at the same reading.
  const db = await mount(page(SERVER))
  assert.match(memoryCard(db.container).textContent, /90/)
  assert.ok(memoryCard(db.container).classList.contains('stat-ok'))
  const general = await mount(page({ ...SERVER, id: 'srv-2', role: 'general', effective_thresholds: undefined }))
  assert.ok(memoryCard(general.container).classList.contains('stat-warn'))
})

// --- On the fleet card ----------------------------------------------------------

function fleetProps(server) {
  return {
    fleet: [server],
    live: [server],
    summary: { total: 1, up: 1, down: 0, unknown: 0, inactive: 0, pending: 0, archived: 0, trashed: 0 },
    visible: [server],
    loading: false,
    error: null,
    answeredAt: 1,
    onOpenServer: () => {},
    groupBy: 'none',
    groups: [{ key: 'all', label: null, servers: [server] }],
    statusFilter: 'all',
    onStatusFilter: () => {},
    onClearFilters: () => {},
  }
}

test("a card's rings are amber at the row's own line, not the fleet's", async () => {
  const card = { ...SERVER, cpu: 10, memory: 90, disk: 40, targets: [], temps: null }
  const general = { ...card, id: 'srv-2', role: 'general', effective_thresholds: undefined }
  const { container } = await mount(h('div', null, h(FleetOverview, fleetProps(card)), h(FleetOverview, fleetProps(general))))
  const rings = Array.from(container.querySelectorAll('.ring')).filter((r) => r.textContent.includes('Memory'))
  assert.equal(rings.length, 2)
  assert.ok(!rings[0].querySelector('.ring-warn'), 'a database server at 90% memory is not amber')
  assert.ok(rings[1].querySelector('.ring-warn'), 'a server with no lines of its own is amber at 90% on the fixed 80')
  // And the icon's tooltip says what the first one is for.
  assert.match(container.querySelector('.server-card-icon').title, /Database server/)
})
