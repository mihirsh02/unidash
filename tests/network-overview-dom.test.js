// The network side's overview against a real DOM and a stubbed API: the
// panels it draws, the types it names (only those with a device), what the
// summary strip counts and filters, the fleet-wide port tables fed by a
// couple of batched queries for every device at once, and the card it shows
// when there is no device at all.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let AuthProvider
let BoardLayoutProvider
let RefreshProvider
let NetworkOverview
let session = null
let batches = []
// The devices whose SNMP target is not answering, per test.
let silentTargets = new Set()
const cleanups = []

const NOW = Math.floor(Date.now() / 1000)
const ADMIN = { authenticated: true, user: 'ann', role: 'admin', is_admin: true, can_write: true, auth_required: true, side: 'all' }
const VIEWER = { authenticated: true, user: 'nv', role: 'viewer', is_admin: false, can_write: false, auth_required: true, side: 'network' }

const port = (serverId, serverName, ifIndex, ifName, ifAlias = '') => ({
  server_id: serverId, server_name: serverName, ifIndex: String(ifIndex), ifName, ifAlias, ifDescr: ifName,
})

// What each fleet-wide question answers, by its batch key (lib/networkFleet.js).
const ANSWERS = {
  lostLink: [[port('core', 'core-sw1', 24, 'Gi1/0/24', 'uplink to access-sw3'), 720]],
  errors: [[port('core', 'core-sw1', 7, 'Gi1/0/7'), 1204]],
  discards: [[port('fw', 'fw-edge', 3, 'port3'), 388]],
  busiest: [[port('fw', 'fw-edge', 1, 'wan1'), 0.91], [port('core', 'core-sw1', 49, 'Te1/1/1'), 0.44]],
  busiestSpeed: [[port('fw', 'fw-edge', 1, 'wan1'), 1000], [port('core', 'core-sw1', 49, 'Te1/1/1'), 10000]],
  saturated: [[{ server_id: 'fw' }, 1]],
}

// One SNMP target per device, answering unless the test says otherwise.
const targets = () =>
  [
    ['core', 'core-sw1'],
    ['fw', 'fw-edge'],
    ['ups1', 'ups-rack1'],
  ].map(([id, name], i) => ({
    labels: { server_id: id, server_name: name, instance: `192.0.2.${i + 1}:161`, job: 'unidash_snmp' },
    health: silentTargets.has(id) ? 'down' : 'up',
    lastScrape: new Date().toISOString(),
    lastError: silentTargets.has(id) ? 'request timed out' : '',
    scrapeUrl: `http://snmp/${id}`,
  }))

function answer(body) {
  batches.push(Object.keys(body.queries || {}))
  const out = {}
  for (const key of Object.keys(body.queries || {})) {
    out[key] = {
      status: 'success',
      data: { resultType: 'vector', result: (ANSWERS[key] || []).map(([metric, v]) => ({ metric, value: [NOW, String(v)] })) },
    }
  }
  return out
}

before(async () => {
  installDom()
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname
    if (path === '/api/auth/session') return { ok: true, status: 200, json: async () => session }
    if (path === '/api/prom/batch') {
      const body = JSON.parse(init.body)
      return { ok: true, status: 200, json: async () => answer(body) }
    }
    if (path === '/api/prom/targets') {
      return { ok: true, status: 200, json: async () => ({ data: { activeTargets: targets() } }) }
    }
    return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({ detail: 'not in this test' }) }
  }
  ;({ createElement: h } = await import('react'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
  ;({ BoardLayoutProvider } = await import('../src/hooks/useBoardLayout.js'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
  ;({ default: NetworkOverview } = await import('../src/components/NetworkOverview.jsx'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  session = null
  batches = []
  silentTargets = new Set()
  localStorage.clear()
  document.body.innerHTML = ''
})

const settle = (ms = 40) => inAct(() => new Promise((r) => setTimeout(r, ms)))

const device = (id, name, type, over = {}) => ({
  id, name, os: 'network', device_type: type, status: 'up', state: 'active', instance: `192.0.2.${id.length}:161`,
  targets: [], platform: null, virtualization: null, lastSeen: null, lastSeenPending: false,
  interfacesUp: 10, interfacesDown: 2, uptime: 40 * 86400, ...over,
})

const FLEET = [
  device('core', 'core-sw1', 'switch', { interfacesUp: 46, interfacesDown: 2 }),
  device('fw', 'fw-edge', 'firewall', { interfacesUp: 8, interfacesDown: 2, uptime: 6 * 3600 }),
  device('ups1', 'ups-rack1', 'ups', { interfacesUp: 1, interfacesDown: 0 }),
]

function props(over = {}) {
  const calls = []
  const record = (name) => (...args) => calls.push([name, ...args])
  return {
    calls,
    props: {
      fleet: FLEET,
      live: FLEET,
      summary: { up: 3, down: 0, unknown: 0, inactive: 0, pending: 0, live: 3 },
      visible: FLEET,
      loading: false,
      error: null,
      answeredAt: Date.now(),
      statusFilter: 'all',
      activeAlerts: { alerts: [], at: Date.now(), error: null },
      focus: 'all',
      onFocus: record('focus'),
      onOpenServer: record('open'),
      onOpenInterfaces: record('interfaces'),
      onStatusFilter: record('status'),
      onClearFilters: record('clear'),
      onAddDevice: record('add'),
      ...over,
    },
  }
}

async function mount(over = {}, who = ADMIN) {
  session = who
  const { calls, props: p } = props(over)
  const page = h(BoardLayoutProvider, null, h(NetworkOverview, p))
  const view = await render(h(AuthProvider, null, h(RefreshProvider, { refreshMs: 0 }, page)))
  cleanups.push(view.unmount)
  await settle()
  await settle()
  return { ...view, calls }
}

const keys = (root) => Array.from(root.querySelectorAll('[data-ud-key]')).map((el) => el.getAttribute('data-ud-key'))
const chips = (root) => Array.from(root.querySelectorAll('.net-chip')).map((c) => c.textContent.replace(/\s+/g, ' ').trim())
const tableRows = (root, key) =>
  Array.from(root.querySelectorAll(`[data-ud-key="${key}"] tbody tr`)).map((tr) =>
    Array.from(tr.children).map((c) => c.textContent.replace(/\s+/g, ' ').trim())
  )

test('the page: Devices, alerts, the port tables and Targets, and a panel for the UPS it has', async () => {
  const { container } = await mount()
  assert.deepEqual(keys(container), ['devices', 'alerts', 'portsDown', 'busiest', 'errors', 'targets', 'ups'])
  // No PDU, no sensor, no NAS in this fleet: no panel names them.
  for (const absent of ['pdu', 'sensors', 'nas']) assert.ok(!keys(container).includes(absent), absent)
  assert.equal(document.documentElement.getAttribute('data-ud-overview'), 'on')
})

test('the devices are sectioned by type, only the types present, in the contract order', async () => {
  const { container } = await mount()
  const sections = Array.from(container.querySelectorAll('[data-ud-key="devices"] .fleet-group-title')).map((t) =>
    t.textContent.replace(/\d+$/, '').trim()
  )
  assert.deepEqual(sections, ['Switches', 'Firewalls', 'UPSs'])
  assert.match(container.querySelector('[data-ud-key="devices"] .panel-title').textContent, /Devices/)
})

test('each type\'s list and table headings name its devices\' cells, not a server\'s', async () => {
  const withCpu = FLEET.map((d) => (d.id === 'fw' ? { ...d, cpu: 12, memory: 40 } : d))
  const { container } = await mount({ fleet: withCpu, live: withCpu, visible: withCpu })
  const heads = Array.from(container.querySelectorAll('[data-ud-key="devices"] .server-grid-head')).map((head) => [
    head.firstElementChild.textContent,
    ...Array.from(head.querySelectorAll('.server-grid-head-figures > span')).map((s) => s.textContent),
  ])
  // Switches, Firewalls, UPSs: the firewall reports HOST-RESOURCES-MIB.
  assert.deepEqual(heads, [
    ['Device', 'Ports up', 'Ports down', 'Uptime'],
    ['Device', 'Ports up', 'CPU', 'Memory'],
    ['Device', 'Ports up', 'Ports down', 'Uptime'],
  ])
})

test('the strip counts devices, each type, the ports, and the port facts', async () => {
  const { container } = await mount()
  assert.deepEqual(chips(container), [
    '3 devices',
    '1 Switch',
    '1 Firewall',
    '1 UPS',
    '55 of 59 ports up',
    '1 port lost its link',
    '1 link over 85%',
    '1 rebooted today',
  ])
})

test('a chip narrows the page to what it counts, and a count of none cannot be pressed', async () => {
  const { container, calls } = await mount()
  const chip = (text) => Array.from(container.querySelectorAll('.net-chip')).find((c) => c.textContent.includes(text))
  await click(chip('Firewall'))
  await click(chip('lost its link'))
  assert.deepEqual(calls.filter(([n]) => n === 'focus'), [['focus', 'type:firewall'], ['focus', 'lostLink']])
})

test('with a focus on, every panel lists only the devices it leaves', async () => {
  const { container } = await mount({ focus: 'type:firewall' })
  const sections = Array.from(container.querySelectorAll('[data-ud-key="devices"] .fleet-group-title'))
  assert.equal(sections.length, 1)
  assert.match(sections[0].textContent, /Firewalls/)
  // The switch's lost link and its errors are not the firewall's.
  assert.deepEqual(tableRows(container, 'portsDown'), [])
  assert.deepEqual(tableRows(container, 'busiest').map((r) => r[0]), ['fw-edge wan1'])
  assert.deepEqual(tableRows(container, 'errors').map((r) => r[0]), ['fw-edge port3'])
  // No UPS left on the page: no UPS panel.
  assert.ok(!keys(container).includes('ups'))
  const pressed = container.querySelector('.net-chip.is-on')
  assert.match(pressed.textContent, /Firewall/)
})

test('the port tables read every device at once, from two batched requests', async () => {
  const { container, calls } = await mount()
  assert.deepEqual(tableRows(container, 'portsDown'), [['core-sw1', 'Gi1/0/24', 'uplink to access-sw3', '12m']])
  assert.deepEqual(tableRows(container, 'busiest'), [
    ['fw-edge wan1', '1 Gb/s', '', '91%'],
    ['core-sw1 Te1/1/1', '10 Gb/s', '', '44%'],
  ])
  assert.deepEqual(tableRows(container, 'errors'), [
    ['core-sw1 Gi1/0/7', '1,204', '0'],
    ['fw-edge port3', '0', '388'],
  ])
  // The fullest link is past the alert's 85%.
  assert.ok(container.querySelector('[data-ud-key="busiest"] .net-bar-fill--crit'))
  // Two requests, however many devices: the links with the type readings,
  // and the port lists.
  const fleetWide = batches.filter((b) => b.includes('busiest') || b.includes('lostLink'))
  assert.equal(fleetWide.length, 2)
  assert.ok(fleetWide.some((b) => b.includes('busiest') && b.includes('saturated')))
  assert.ok(fleetWide.some((b) => b.includes('lostLink') && b.includes('errors') && b.includes('discards')))
  // A row opens its device at the Interfaces panel.
  await click(container.querySelector('[data-ud-key="portsDown"] .net-open'))
  assert.deepEqual(calls.filter(([n]) => n === 'interfaces'), [['interfaces', 'core']])
})

test('a reading this build does not define says "not reported" rather than a guess', async () => {
  const { container } = await mount()
  const ups = tableRows(container, 'ups')
  assert.equal(ups.length, 1)
  assert.equal(ups[0][0], 'ups-rack1')
  // Whichever UPS roles the network dialect lacks here read as not reported;
  // the ones it has read as a dash until the device answers.
  for (const cell of ups[0].slice(1)) assert.ok(cell === 'not reported' || cell === '—', cell)
})

test('no network devices: one card, with Add device for a writer', async () => {
  const empty = { fleet: [], live: [], visible: [], summary: { up: 0, down: 0, unknown: 0, live: 0 } }
  const { container, calls } = await mount(empty)
  assert.equal(keys(container).length, 0, 'no board: nothing to arrange')
  assert.match(container.querySelector('.net-empty h2').textContent, /No network devices yet/)
  assert.match(container.querySelector('.net-empty p').textContent, /SNMP v2c or v3 reachable on UDP 161/)
  const add = container.querySelector('.net-empty .primary-btn')
  await click(add)
  assert.deepEqual(calls.filter(([n]) => n === 'add'), [['add']])
  // Nothing is asked of Prometheus about ports nobody has.
  assert.equal(batches.filter((b) => b.includes('busiest')).length, 0)
})

test('a viewer sees the empty card without the button', async () => {
  const empty = { fleet: [], live: [], visible: [], summary: { up: 0, down: 0, unknown: 0, live: 0 } }
  const { container } = await mount(empty, VIEWER)
  assert.ok(container.querySelector('.net-empty'))
  assert.equal(container.querySelector('.net-empty .primary-btn'), null)
})

test('an inactive device says so in every panel that lists it, under every active device', async () => {
  // The firewall switched off: still scraped, so its fullest link is still
  // the fullest - and listed last.
  const fleet = FLEET.map((d) => (d.id === 'fw' ? { ...d, state: 'inactive' } : d))
  const { container } = await mount({ fleet, live: fleet, visible: fleet })
  assert.deepEqual(tableRows(container, 'busiest').map((r) => r[0]), ['core-sw1 Te1/1/1', 'fw-edgeInactive wan1'])
  assert.deepEqual(tableRows(container, 'errors').map((r) => r[0]), ['core-sw1 Gi1/0/7', 'fw-edgeInactive port3'])
  // The card's chip, inside the way to the device's page.
  const marked = container.querySelector('[data-ud-key="busiest"] tbody tr:last-child .net-open .server-status.status-parked')
  assert.equal(marked.textContent, 'Inactive')
  assert.ok(marked.querySelector('.dot-parked'))
  // Targets follow the page's order (switches, firewalls, UPSs) with the
  // firewall moved under the UPS.
  const targets = Array.from(container.querySelectorAll('[data-ud-key="targets"] .target-row')).map((r) => [
    r.querySelector('.target-name').textContent,
    r.querySelector('.status-parked')?.textContent ?? null,
  ])
  assert.deepEqual(targets, [['core-sw1', null], ['ups-rack1', null], ['fw-edge', 'Inactive']])
  // Its saturated link and its restart this morning are listed facts, not
  // news: the strip counts neither, and neither count can be pressed.
  assert.deepEqual(chips(container).slice(-3), ['1 port lost its link', '0 links over 85%', '0 rebooted today'])
  const chip = (text) => Array.from(container.querySelectorAll('.net-chip')).find((c) => c.textContent.includes(text))
  assert.ok(chip('over 85%').disabled && chip('rebooted').disabled)
  // Nothing marked on an active device's rows.
  assert.equal(container.querySelectorAll('[data-ud-key="portsDown"] .status-parked').length, 0)
  assert.equal(container.querySelectorAll('[data-ud-key="ups"] .status-parked').length, 0)
})

test("a type panel marks its inactive device and lists it under the type's active ones", async () => {
  const fleet = [
    ...FLEET.map((d) => (d.id === 'ups1' ? { ...d, state: 'inactive' } : d)),
    device('ups2', 'ups-rack2', 'ups'),
  ]
  const { container } = await mount({ fleet, live: fleet, visible: fleet })
  const rows = Array.from(container.querySelectorAll('[data-ud-key="ups"] tbody th')).map((th) => th.textContent)
  assert.deepEqual(rows, ['ups-rack2', 'ups-rack1Inactive'])
})

test('with every device active, no row anywhere carries a state chip', async () => {
  const { container } = await mount()
  assert.equal(container.querySelectorAll('.net-table .status-parked, .target-row .status-parked').length, 0)
  assert.deepEqual(
    Array.from(container.querySelectorAll('[data-ud-key="targets"] .target-name')).map((n) => n.textContent),
    ['core-sw1', 'fw-edge', 'ups-rack1']
  )
})

test('an inactive switch that lost a link is listed with its port, and not counted as news', async () => {
  const fleet = FLEET.map((d) => (d.id === 'core' ? { ...d, state: 'inactive' } : d))
  const { container } = await mount({ fleet, live: fleet, visible: fleet })
  assert.deepEqual(tableRows(container, 'portsDown'), [['core-sw1Inactive', 'Gi1/0/24', 'uplink to access-sw3', '12m']])
  const lost = Array.from(container.querySelectorAll('.net-chip')).find((c) => c.textContent.includes('lost'))
  assert.equal(lost.textContent.replace(/\s+/g, ' ').trim(), '0 ports lost their link')
  assert.ok(lost.disabled)
  assert.ok(!lost.classList.contains('net-chip--crit'), 'no red for a switch that is switched off')
})

test('Targets: an inactive device that does not answer is grey and not "down"; an active one is', async () => {
  silentTargets = new Set(['fw', 'ups1'])
  const fleet = FLEET.map((d) => (d.id === 'fw' ? { ...d, state: 'inactive' } : d))
  const { container } = await mount({ fleet, live: fleet, visible: fleet })
  const panel = container.querySelector('[data-ud-key="targets"]')
  const row = (name) =>
    Array.from(panel.querySelectorAll('.target-row')).find((r) => r.querySelector('.target-name').textContent === name)
  // The UPS is active and silent: down, red, counted.
  assert.ok(row('ups-rack1').classList.contains('target-down'))
  // The firewall is inactive and silent: the parked row, with its chip, and
  // the scrape's own word and error still there to read.
  const fw = row('fw-edge')
  assert.ok(fw.classList.contains('target-parked') && !fw.classList.contains('target-down'))
  assert.equal(fw.querySelector('.status-parked').textContent, 'Inactive')
  assert.equal(fw.querySelector('.target-health').textContent, 'down')
  assert.match(fw.title, /request timed out/)
  assert.deepEqual(
    Array.from(panel.querySelectorAll('.target-summary')).map((s) => s.textContent),
    ['1 up', '1 down']
  )
})

test('each type panel reads its figures as text and marks the one past its line', async () => {
  const { TypePanel } = await import('../src/components/network/TypePanels.jsx')
  const answered = { answered: true, error: null }
  const panel = async (type, reading, reported) => {
    document.body.innerHTML = ''
    const view = await render(
      h(TypePanel, {
        type,
        devices: [{ id: 'd1', name: `${type}-1`, state: 'active' }],
        readings: { byServer: new Map([['d1', reading]]), reported },
        batch: answered,
        onOpen() {},
      })
    )
    cleanups.push(view.unmount)
    return Array.from(document.querySelectorAll('tbody td'), (td) => [td.textContent, td.classList.contains('net-bad')])
  }
  assert.deepEqual(await panel('ups', { onBattery: 1, charge: 15, runtime: null }, { onBattery: true, charge: true, runtime: true }), [
    ['On battery', true],
    ['15%', true],
    ['—', false],
  ])
  assert.deepEqual(await panel('pdu', { load: 7.25 }, { load: true }), [['7.3 A', false]])
  assert.deepEqual(await panel('sensor', { temperature: 21 }, { temperature: true, humidity: false }), [
    ['21°C', false],
    ['not reported', false],
  ])
  const nas = await panel('nas', { used: 950, size: 1000 }, { used: true, size: true })
  assert.equal(nas.length, 3, 'used, size and the bar')
  assert.ok(document.querySelector('.net-bar-fill--crit'), 'a volume 95% full is past the disk line')
})

test('a type panel says what went wrong, and waits on its first answer with placeholders', async () => {
  const { TypePanel } = await import('../src/components/network/TypePanels.jsx')
  const props = { type: 'ups', devices: [{ id: 'd1', name: 'ups-1', state: 'active' }], readings: { byServer: new Map(), reported: { charge: true } }, onOpen() {} }
  let view = await render(h(TypePanel, { ...props, batch: { answered: false, error: 'prometheus refused' } }))
  cleanups.push(view.unmount)
  assert.equal(document.querySelector('.panel-error').textContent, 'prometheus refused')
  await view.unmount()
  cleanups.pop()
  view = await render(h(TypePanel, { ...props, batch: { answered: false, error: null } }))
  cleanups.push(view.unmount)
  assert.equal(document.querySelector('table'), null, 'no table before the first answer')
})
