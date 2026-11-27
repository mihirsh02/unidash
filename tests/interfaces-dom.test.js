// The Interfaces panel on a network device's page, rendered against a stubbed
// API: one instant batch for the table, then one range query for the chart,
// narrowed to the ports the table found busiest.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let InterfacesPanel
let ServerDetail
let view = null
let requests = []

const NOW = Math.floor(Date.now() / 1000)

const port = (ifIndex, ifName, ifAlias = '') => ({ server_id: 'sw-1', ifIndex: String(ifIndex), ifName, ifAlias, ifDescr: ifName })
const PORTS = { 1: port(1, 'Gi0/1', 'uplink to core'), 2: port(2, 'Gi0/2'), 3: port(3, 'Gi0/3'), 10: port(10, 'Vlan10') }

// What each interface role answers, by batch key (lib/interfaces.js INTERFACE_ROLES).
const INSTANT = {
  oper: [[1, 1], [2, 1], [3, 2], [10, 1]],
  admin: [[1, 1], [2, 1], [3, 1], [10, 1]],
  speed: [[1, 1000], [2, 1000], [3, 1000], [10, 0]],
  type: [[1, 1, 'ethernetCsmacd'], [2, 1, 'ethernetCsmacd'], [3, 1, 'ethernetCsmacd'], [10, 1, 'propVirtual']],
  in: [[1, 940e6], [2, 12e6], [10, 5e6]],
  out: [[1, 100e6], [2, 1e6]],
  errors: [[1, 0], [3, 42]],
  discards: [[1, 7]],
}

function answer(body) {
  const out = {}
  for (const key of Object.keys(body.queries || {})) {
    const rows = INSTANT[key] || []
    out[key] = {
      status: 'success',
      data: {
        resultType: 'vector',
        result: rows.map(([i, v, ifType]) => ({ metric: { ...PORTS[i], ...(ifType ? { ifType } : {}) }, value: [NOW, String(v)] })),
      },
    }
  }
  for (const key of Object.keys(body.ranges || {})) {
    const wanted = /ifIndex=~"([^"]*)"/.exec(body.ranges[key].query)
    const indexes = wanted ? wanted[1].split('|') : []
    out[key] = {
      status: 'success',
      data: {
        resultType: 'matrix',
        result: key === 'traffic'
          ? indexes.map((i) => ({ metric: PORTS[i], values: [[NOW - 120, '1000'], [NOW - 60, '2000'], [NOW, '3000']] }))
          : [{ metric: { server_id: 'sw-1' }, values: [[NOW - 60, '1'], [NOW, '2']] }],
      },
    }
  }
  return out
}

before(async () => {
  installDom()
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 })
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path, body })
    const ok = path.startsWith('/api/prom/batch')
    return { ok, status: ok ? 200 : 404, statusText: '', json: async () => (ok ? answer(body) : { detail: 'not in this test' }) }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: InterfacesPanel } = await import('../src/components/InterfacesPanel.jsx'))
  ;({ default: ServerDetail } = await import('../src/components/ServerDetail.jsx'))
})

afterEach(async () => {
  await view?.unmount()
  view = null
  requests = []
  document.body.innerHTML = ''
})

const SWITCH = {
  id: 'sw-1',
  name: 'core-sw1',
  os: 'network',
  status: 'up',
  state: 'active',
  addresses: ['10.0.0.9'],
  instance: '10.0.0.9:161',
  activeAddress: '10.0.0.9',
  targets: [{ instance: '10.0.0.9:161', address: '10.0.0.9', health: 'up' }],
  guests: [],
  lastSeen: null,
}

const settle = () => inAct(() => new Promise((resolve) => setTimeout(resolve, 40)))

async function openPanel() {
  view = await render(h(InterfacesPanel, { server: SWITCH, rangeMinutes: 30 }))
  await settle()
}

const batches = () => requests.filter((r) => r.path === '/api/prom/batch')

test('the table lists the enabled port with no link first, then the busiest', async () => {
  await openPanel()
  const names = Array.from(view.container.querySelectorAll('tbody .iface-name')).map((e) => e.textContent)
  assert.deepEqual(names, ['Gi0/3', 'Gi0/1', 'Gi0/2'], 'the VLAN interface waits behind its toggle')
  const first = view.container.querySelector('tbody tr')
  assert.ok(first.classList.contains('iface-row--down'))
  assert.match(first.textContent, /down/)
  assert.match(first.textContent, /enabled/)
  assert.match(first.textContent, /42/, 'errors over the range')
  const busy = view.container.querySelectorAll('tbody tr')[1]
  assert.match(busy.textContent, /uplink to core/)
  assert.match(busy.textContent, /940 Mb\/s/)
  assert.match(busy.textContent, /1 Gb\/s/)
  // How the table is ordered and counted, behind the "i" after the title.
  const tip = view.container.querySelector('.panel-title .info-tip')
  assert.equal(tip.getAttribute('aria-label'), 'About interfaces')
  assert.match(document.getElementById(tip.getAttribute('aria-describedby')).textContent, /listed first, then the busiest/)
  assert.equal(view.container.querySelector('p.finding-note'), null)
})

test('the head sums the ports up: up, down', async () => {
  await openPanel()
  const sub = view.container.querySelector('.panel-head .panel-sub')
  assert.equal(sub.textContent, '2 up, 1 down')
  assert.ok(sub.classList.contains('iface-summary--down'))
})

test('virtual interfaces are shown on request', async () => {
  await openPanel()
  const toggle = view.container.querySelector('.iface-toggle')
  assert.match(toggle.textContent, /Show 1 virtual interface/)
  await click(toggle)
  const names = Array.from(view.container.querySelectorAll('tbody .iface-name')).map((e) => e.textContent)
  assert.ok(names.includes('Vlan10'))
})

test('the table is one instant batch over the page range, the chart one range query of the busiest ports', async () => {
  await openPanel()
  const instant = batches().filter((r) => r.body.queries)
  assert.equal(instant.length, 1)
  assert.deepEqual(Object.keys(instant[0].body.queries).sort(), ['admin', 'discards', 'errors', 'in', 'oper', 'out', 'speed', 'type'])
  assert.match(instant[0].body.queries.errors, /\[30m\]/)
  const ranged = batches().filter((r) => r.body.ranges)
  assert.equal(ranged.length, 1)
  assert.match(ranged[0].body.ranges.traffic.query, /ifIndex=~"1\|2"/, 'the ports carrying traffic, not the VLAN')
  assert.equal(view.container.querySelectorAll('.iface-chart .chart-svg').length, 1)
})

test('a device that answers with no interfaces says so', async () => {
  const saved = { ...INSTANT }
  for (const key of Object.keys(INSTANT)) INSTANT[key] = []
  try {
    await openPanel()
    assert.match(view.container.textContent, /No interfaces reported/)
    assert.equal(view.container.querySelector('.info-tip'), null, 'no table, nothing to say about one')
    assert.equal(view.container.querySelector('.panel-sub').textContent, 'not reporting')
    assert.equal(view.container.querySelector('.iface-chart'), null)
  } finally {
    Object.assign(INSTANT, saved)
  }
})

test('a network device page shows Interfaces and no disk, services, updates or temperatures', async () => {
  const noop = () => {}
  view = await render(
    h(ServerDetail, {
      server: SWITCH,
      fleet: [SWITCH],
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
    })
  )
  await settle()
  const titles = Array.from(view.container.querySelectorAll('.panel-title span')).map((e) => e.textContent)
  assert.ok(titles.includes('Interfaces'), titles.join(', '))
  for (const absent of ['Services', 'Updates', 'Temperatures', 'Processes']) assert.ok(!titles.includes(absent), absent)
  assert.doesNotMatch(view.container.querySelector('.stat-grid').textContent, /Fullest disk/)
  // No disk charts either: the dialect has no such roles.
  const charts = batches().find((r) => r.body.ranges && 'netRx' in r.body.ranges)
  assert.ok(charts, 'the device-wide traffic charts')
  for (const role of ['disk', 'diskIo', 'diskRead', 'chipTemperatures']) assert.ok(!(role in charts.body.ranges), role)
})
