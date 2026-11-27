// A network device's page by its type: a UPS shows its battery, a PDU its
// load, a sensor box its readings, a NAS its volumes, an access point its
// clients - each only once the device reports something for it - and the
// Interfaces panel stays for the types that are for their ports. Plus the
// type's picker in the action ball, and the nine marks.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct } from './support/dom.js'

let h
let ServerDetail
let DeviceTypeIcon
let AuthProvider
let DEVICE_TYPES
let session = null
let answers = {}
let batches = []
let calls = []
const cleanups = []

const NOW = Math.floor(Date.now() / 1000)
const VIEWER = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true }

const one = (value, metric = {}) => [{ metric: { server_id: 'd1', server_name: 'dev', ...metric }, value: [NOW, String(value)] }]

function answer(body) {
  batches.push(body)
  const out = {}
  for (const key of Object.keys(body.queries || {})) {
    out[key] = { status: 'success', data: { resultType: 'vector', result: answers[key] || [] } }
  }
  for (const key of Object.keys(body.ranges || {})) {
    out[key] = { status: 'success', data: { resultType: 'matrix', result: [] } }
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
  ;({ default: DeviceTypeIcon } = await import('../src/components/DeviceTypeIcon.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
  ;({ DEVICE_TYPES } = await import('../src/lib/deviceTypes.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  session = null
  answers = {}
  batches = []
  calls = []
  document.body.innerHTML = ''
})

const device = (device_type) => ({
  id: 'd1',
  name: 'dev',
  os: 'network',
  device_type,
  status: 'up',
  state: 'active',
  addresses: ['10.0.0.9'],
  instance: '10.0.0.9:161',
  activeAddress: '10.0.0.9',
  targets: [{ instance: '10.0.0.9:161', address: '10.0.0.9', health: 'up' }],
  guests: [],
  lastSeen: null,
})

const record = (name) => (...args) => {
  calls.push([name, ...args.map((a) => (a && typeof a === 'object' && 'id' in a ? a.id : a))])
  return Promise.resolve()
}

async function open(server, { who = null } = {}) {
  session = who
  const handlers = Object.fromEntries(
    ['onBack', 'onDelete', 'onStateChange', 'onNameChange', 'onDomainChange', 'onHostChange', 'onRoleChange', 'onDeviceTypeChange', 'onOpenServer', 'onAddressesChange', 'onMerge'].map((k) => [k, record(k)])
  )
  const page = h(ServerDetail, { server, fleet: [server], rangeMinutes: 60, domains: [{ id: 'dom', name: 'Apps' }], ...handlers })
  const view = await render(who ? h(AuthProvider, null, page) : page)
  cleanups.push(view.unmount)
  await inAct(() => new Promise((r) => setTimeout(r, 40)))
  return document.body
}

const titles = (root) => Array.from(root.querySelectorAll('.panel-title > span')).map((e) => e.textContent)
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim()
const instantKeys = () => Object.keys(batches.find((b) => b.queries && 'uptime' in b.queries)?.queries || {})

test('a UPS shows its battery, not its ports, and is not said to lack a processor', async () => {
  answers = {
    upsOnBattery: one(1),
    upsRuntime: one(300),
    upsCharge: one(15),
    upsLoad: one(95),
    upsInputVoltage: one(229.6),
    uptime: one(1000),
  }
  const root = await open(device('ups'))
  const panel = root.querySelector('.ups-panel')
  assert.ok(panel, titles(root).join(', '))
  assert.equal(text(panel.querySelector('.device-state')), 'On battery')
  assert.ok(panel.querySelector('.device-state--crit'))
  const figures = Object.fromEntries(Array.from(panel.querySelectorAll('.device-figure')).map((f) => [f.querySelector('dt').textContent, f.querySelector('dd')]))
  assert.equal(figures['Runtime left'].textContent, '5m')
  assert.ok(figures['Runtime left'].classList.contains('text-crit'), 'under ten minutes')
  assert.equal(figures.Charge.textContent, '15%')
  assert.ok(figures.Charge.classList.contains('text-crit'), 'under 20%')
  assert.ok(figures.Load.classList.contains('text-warn'), 'over 90%')
  assert.equal(figures.Input.textContent, '230 V')
  assert.ok(panel.querySelector('[aria-label="About the UPS"]'), 'its note behind an "i"')
  // The roles ride in the page's own batch; interfaces are asked once, to
  // see whether it has any, and it has none.
  for (const role of ['upsOnBattery', 'upsRuntime', 'upsCharge', 'upsLoad', 'upsInputVoltage', 'ports']) {
    assert.ok(instantKeys().includes(role), role)
  }
  assert.ok(!titles(root).includes('Interfaces'))
  assert.ok(root.querySelector('.server-detail'))
  assert.doesNotMatch(root.textContent, /does not implement HOST-RESOURCES-MIB/)
})

test('a UPS on mains that reports its management port shows that too', async () => {
  answers = { upsOnBattery: one(0), upsCharge: one(100), ports: one(1, { ifIndex: '1', ifName: 'eth0' }) }
  const root = await open(device('ups'))
  assert.equal(text(root.querySelector('.ups-panel .device-state')), 'On mains')
  assert.ok(root.querySelector('.device-state--ok'))
  // A figure it does not report is a dash, not a zero.
  const runtime = Array.from(root.querySelectorAll('.device-figure')).find((f) => f.querySelector('dt').textContent === 'Runtime left')
  assert.equal(runtime.querySelector('dd').textContent, '—')
  assert.ok(titles(root).includes('Interfaces'))
})

test('a device that reports none of its type\'s figures has no panel for them', async () => {
  const root = await open(device('ups'))
  assert.ok(!root.querySelector('.ups-panel'))
  assert.ok(!root.querySelector('.device-panel'))
})

test('a PDU shows its total and each outlet, in amps', async () => {
  answers = {
    pduLoad: one(8.34),
    pduOutletLoad: [...one(0.5, { outlet: 'web01' }), ...one(2.25, { outlet: 'db01' })],
  }
  const root = await open(device('pdu'))
  const panel = root.querySelector('.pdu-panel')
  assert.equal(text(panel.querySelector('.device-total')), '8.3 A in all')
  assert.deepEqual(
    Array.from(panel.querySelectorAll('.temp-sensor')).map((r) => [r.querySelector('.temp-sensor-name').textContent, r.querySelector('.temp-sensor-value').textContent]),
    [['db01', '2.3 A'], ['web01', '0.5 A']]
  )
  // The busiest outlet's bar is the full width, the others against it.
  assert.deepEqual(Array.from(panel.querySelectorAll('.temp-bar-fill')).map((b) => b.style.width), ['100%', `${(100 * 0.5) / 2.25}%`])
})

test('a PDU that meters its inlet only says so', async () => {
  answers = { pduLoad: one(4) }
  const root = await open(device('pdu'))
  assert.match(text(root.querySelector('.pdu-panel')), /meters its inlet only/)
})

test('a sensor box lists each probe with its temperature and humidity, past its line in red', async () => {
  answers = {
    sensorTemperatures: [...one(35, { sensor: 'Rack 4 top' }), ...one(21, { sensor: 'Cold aisle' })],
    sensorHumidities: [...one(85, { sensor: 'Rack 4 top' }), ...one(45, { sensor: 'Cold aisle' })],
  }
  const root = await open(device('sensor'))
  const panel = root.querySelector('.sensors-panel')
  const rows = Array.from(panel.querySelectorAll('tbody tr')).map((r) => Array.from(r.children).map((c) => c.textContent))
  assert.deepEqual(rows, [['Cold aisle', '21°C', '45%'], ['Rack 4 top', '35°C', '85%']])
  assert.equal(panel.querySelectorAll('tbody .text-crit').length, 2, 'hot, and too humid')
  assert.equal(text(panel.querySelector('.device-total')), '35°C hottest')
  assert.ok(!titles(root).includes('Interfaces'))
})

test('a sensor box with temperatures only has no humidity column', async () => {
  answers = { sensorTemperatures: one(22, { sensor: 'Inlet' }) }
  const root = await open(device('sensor'))
  assert.deepEqual(Array.from(root.querySelectorAll('.sensors-panel thead th')).map((t) => t.textContent), ['Sensor', 'Temperature'])
})

test('a NAS lists its volumes fullest first, and keeps its interfaces', async () => {
  answers = {
    nasStorageUsed: [...one(500, { volume: 'backup' }), ...one(950, { volume: 'Volume 1' })],
    nasStorageSize: [...one(1000, { volume: 'backup' }), ...one(1000, { volume: 'Volume 1' })],
  }
  const root = await open(device('nas'))
  const panel = root.querySelector('.nas-panel')
  assert.deepEqual(
    Array.from(panel.querySelectorAll('.temp-sensor')).map((r) => [r.querySelector('.temp-sensor-name').textContent, r.querySelector('.temp-sensor-value').textContent, r.querySelector('.device-row-sub').textContent]),
    [['Volume 1', '95%', '950.0 B of 1000.0 B'], ['backup', '50%', '500.0 B of 1000.0 B']]
  )
  assert.ok(panel.querySelector('.temp-sensor-value.text-crit'), 'over 90%')
  assert.equal(text(panel.querySelector('.device-total')), '2 volumes')
  assert.ok(titles(root).includes('Interfaces'))
  assert.ok(!instantKeys().includes('ports'), 'a NAS is for its ports: nothing to ask')
})

test('an access point counts its clients', async () => {
  answers = { wapClients: one(17) }
  const root = await open(device('wap'))
  assert.equal(root.querySelector('.wap-panel dd').textContent, '17')
  assert.ok(titles(root).includes('Interfaces'))
})

test('a switch, a router, a firewall and a NIC have no panel of their own', async () => {
  for (const type of ['switch', 'router', 'firewall', 'nic']) {
    const root = await open(device(type))
    assert.ok(!root.querySelector('.device-panel'), type)
    assert.ok(titles(root).includes('Interfaces'), type)
    assert.match(root.textContent, /does not implement HOST-RESOURCES-MIB/, `${type}: asked, and it said nothing`)
    assert.ok(!root.querySelector('.database-panel'), `${type}: runs no database of ours`)
    while (cleanups.length) await cleanups.pop()()
    batches = []
  }
})

test('a writer picks the type in the action ball, and a network device has no domain to pick', async () => {
  const root = await open(device('switch'))
  const picker = root.querySelector('[aria-label="Device type"]')
  assert.ok(picker, 'the type picker')
  assert.deepEqual(Array.from(picker.options).map((o) => o.textContent), DEVICE_TYPES.map((t) => t.label))
  assert.equal(picker.value, 'switch')
  assert.ok(!root.querySelector('[aria-label="Domain"]'), 'no domain for a network device')
  assert.ok(!root.querySelector('[aria-label="Role"]'))
  assert.ok(root.querySelector('[aria-label="Runs on: host machine"]'), 'it may still run inside a machine')
  await inAct(() => {
    picker.value = 'ups'
    picker.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  assert.deepEqual(calls.at(-1), ['onDeviceTypeChange', 'd1', 'ups'])
})

test('a viewer is told the type, and offered no picker', async () => {
  const root = await open(device('pdu'), { who: VIEWER })
  assert.ok(!root.querySelector('[aria-label="Device type"]'))
  const said = Array.from(root.querySelectorAll('.detail-device-type .detail-role-text')).map(text)
  assert.deepEqual(said, ['PDU'])
})

test('a server keeps its domain picker and gets no type', async () => {
  const root = await open({ ...device(null), os: 'linux', instance: '10.0.0.9:9100' })
  assert.ok(root.querySelector('[aria-label="Domain"]'))
  assert.ok(!root.querySelector('[aria-label="Device type"]'))
  assert.ok(!instantKeys().includes('ports'))
})

test('every type has a mark of its own', async () => {
  const marks = new Set()
  for (const t of DEVICE_TYPES) {
    const view = await render(h(DeviceTypeIcon, { type: t.key }))
    cleanups.push(view.unmount)
    const svg = view.container.querySelector('svg')
    assert.equal(svg.getAttribute('aria-hidden'), 'true', t.key)
    marks.add(svg.innerHTML)
  }
  assert.equal(marks.size, DEVICE_TYPES.length)
})
