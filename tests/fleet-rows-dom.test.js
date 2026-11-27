// The Servers panel's rows and marks, rendered by React into jsdom: the table
// view's Last known column, the column headings the row views share (over
// servers, and over the network side's devices) and its sort orders, and the
// virtual-machine marks on a card, in the server menu, on the detail header
// and in its Runs-on control. jsdom has no layout, so what is checked here is
// what is in the DOM - the words, the names a screen reader hears, the
// classes the stylesheets key on - and the layout itself is measured in a
// real browser.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let FleetOverview
let PlatformMark
let ServerMenu
let ServerDetail
let lastKnown
let FleetToolbar
let deviceHeading
let isSortOption
let isNetworkSortOption
const cleanups = []

before(async () => {
  installDom()
  // Nothing here needs Prometheus to answer: a down card's remembered rings
  // ask it, and are told no.
  globalThis.fetch = async () => ({ ok: false, status: 404, statusText: '', json: async () => ({}) })
  ;({ createElement: h } = await import('react'))
  ;({ default: FleetOverview } = await import('../src/components/FleetOverview.jsx'))
  ;({ default: PlatformMark } = await import('../src/components/PlatformMark.jsx'))
  ;({ default: ServerMenu } = await import('../src/components/ServerMenu.jsx'))
  ;({ default: ServerDetail } = await import('../src/components/ServerDetail.jsx'))
  ;({ lastKnown } = await import('../src/lib/fleet.js'))
  ;({ default: FleetToolbar } = await import('../src/components/FleetToolbar.jsx'))
  ;({ deviceHeading } = await import('../src/lib/side.js'))
  ;({ isSortOption, isNetworkSortOption } = await import('../src/config.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

/**
 * What a button's name computes to from its content: its text, less anything
 * inside aria-hidden, with a space between elements - enough of the
 * accessible-name algorithm for a card, which has no labels or images of its
 * own that are not hidden.
 */
function nameFromContent(el) {
  const parts = []
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) parts.push(child.textContent)
      else if (child.nodeType === 1 && child.getAttribute('aria-hidden') !== 'true') {
        parts.push(' ')
        walk(child)
        parts.push(' ')
      }
    }
  }
  walk(el)
  return parts.join('').replace(/\s+/g, ' ').trim()
}

async function mount(element) {
  const view = await render(element)
  cleanups.push(view.unmount)
  return view
}

const NOW_S = Math.floor(Date.now() / 1000)
// 3h 5m and half a minute ago: a minute boundary crossed mid-test still
// reads "3h 5m ago".
const THREE_HOURS_AGO = NOW_S - (3 * 3600 + 5 * 60 + 30)

const VMWARE = { key: 'vmware', name: 'VMware', cloud: false }
const EC2 = { key: 'aws', name: 'Amazon EC2', cloud: true }

const server = (over) => ({
  os: 'linux',
  status: 'up',
  state: 'active',
  instance: '10.0.0.1',
  targets: [],
  platform: null,
  virtualization: null,
  lastSeen: null,
  lastSeenPending: false,
  ...over,
})

const FLEET = [
  server({ id: 'up', name: 'web-01', platform: 'vm', virtualization: VMWARE, cpu: 12, memory: 40, disk: 55 }),
  server({ id: 'cloud', name: 'api-01', os: 'windows', platform: 'vm', virtualization: EC2, cpu: 3, memory: 20, disk: 10 }),
  server({ id: 'gone', name: 'db-01', status: 'down', lastSeen: THREE_HOURS_AGO, databases: [{ engine: 'postgres', port: null, name: 'orders' }] }),
  server({ id: 'never', name: 'new-01', status: 'down' }),
  server({ id: 'fresh', name: 'new-02', status: 'unknown' }),
]

function fleetView() {
  return h(FleetOverview, {
    fleet: FLEET,
    live: FLEET,
    summary: { up: 2, down: 2, unknown: 1, inactive: 0, pending: 0 },
    visible: FLEET,
    loading: false,
    error: null,
    answeredAt: 1,
    onOpenServer: () => {},
    groupBy: 'none',
    groups: [{ key: 'all', label: null, servers: FLEET }],
    statusFilter: 'all',
    onStatusFilter: () => {},
    onClearFilters: () => {},
  })
}

const cardOf = (container, name) =>
  Array.from(container.querySelectorAll('.server-card')).find((c) => c.querySelector('.server-card-name')?.textContent === name)

// --- Last known ----------------------------------------------------------------

test('lastKnown: Active, how long ago, Never - and a dash where never would be a guess', () => {
  const now = NOW_S * 1000
  assert.equal(lastKnown(server({ status: 'up' }), now).text, 'Active')
  const gone = lastKnown(server({ status: 'down', lastSeen: THREE_HOURS_AGO }), now)
  assert.equal(gone.text, '3h 5m ago')
  assert.match(gone.title, /^Last answered /, 'the exact moment is the tooltip')
  assert.equal(lastKnown(server({ status: 'down' }), now).text, 'Never')
  assert.match(lastKnown(server({ status: 'down' }), now).title, /7 days/)
  // Still being looked up: neither an age nor "never" yet.
  assert.equal(lastKnown(server({ status: 'down', lastSeenPending: true }), now).text, '…')
  // Never scraped yet, on a new row.
  assert.equal(lastKnown(server({ status: 'unknown' }), now).text, 'Never')
  // Not scraped at all, or Prometheus silent: not "never".
  assert.equal(lastKnown(server({ status: 'unknown', state: 'archived' }), now).text, '—')
  assert.equal(lastKnown(server({ status: 'unknown', promSilent: true }), now).text, '—')
})

test('every card carries its Last known cell, and the heading names the column', async () => {
  const { container } = await mount(fleetView())
  const seen = (name) => cardOf(container, name).querySelector('.server-card-seen')
  assert.match(seen('web-01').textContent, /Active$/)
  assert.match(seen('db-01').textContent, /3h 5m ago$/)
  assert.match(seen('db-01').title, /^Last answered /)
  assert.match(seen('new-01').textContent, /Never$/)
  assert.match(seen('new-02').textContent, /Never$/)
  // Stale is its own class, for the stylesheet's amber.
  assert.ok(seen('db-01').classList.contains('seen-down'))
  // Read with its column's name, since the heading row is presentation only.
  assert.match(seen('web-01').querySelector('.visually-hidden').textContent, /Last known/)

  const head = container.querySelector('.server-grid-head')
  assert.equal(head.getAttribute('role'), 'presentation')
  assert.deepEqual(
    Array.from(head.querySelectorAll('.server-grid-head-figures > span')).map((s) => s.textContent),
    ['CPU', 'Memory', 'Disk']
  )
  assert.equal(head.querySelector('.server-grid-head-seen').textContent, 'Last known')
  // The servers' heading is exactly what it was: the row's word, no hover
  // text on any figure, and the unlabelled final column.
  assert.equal(head.firstElementChild.textContent, 'Server')
  assert.equal(head.querySelectorAll('[title]').length, 0)
  assert.equal(head.lastElementChild.textContent, '')
})

test('the per-ring labels stay in the DOM for a screen reader', async () => {
  const { container } = await mount(fleetView())
  const labels = Array.from(cardOf(container, 'web-01').querySelectorAll('.ring-label')).map((l) => l.textContent)
  assert.deepEqual(labels, ['CPU', 'Memory', 'Disk'])
})

// --- Virtual machine marks -------------------------------------------------------

test('a VM card shows the VM mark, a cloud one the cloud mark, each named', async () => {
  const { container } = await mount(fleetView())
  const vm = cardOf(container, 'web-01')
  const icon = vm.querySelector('.server-card-icon')
  assert.ok(icon.classList.contains('os-vm-linux'))
  assert.equal(icon.title, 'Linux · Virtual machine · VMware')
  // The card's name comes from its content, with the rest of the card
  // aria-hidden (FleetOverview ServerCard): the platform is said in words
  // nobody sees, after the name and the status.
  assert.equal(vm.getAttribute('aria-label'), null)
  assert.equal(nameFromContent(vm), 'web-01 Healthy , Linux · Virtual machine · VMware')
  // The OS stays in the words on the foot, with what it runs on.
  assert.equal(vm.querySelector('.server-card-plat').textContent, 'linux · VMware')

  const cloud = cardOf(container, 'api-01')
  assert.ok(cloud.querySelector('.server-card-icon').classList.contains('os-cloud'))
  assert.equal(cloud.querySelector('.server-card-icon').title, 'Windows · Cloud virtual machine · Amazon EC2')
  assert.equal(cloud.querySelector('.server-card-plat').textContent, 'windows · Amazon EC2')

  // Hardware keeps its OS mark and says nothing extra.
  const plain = cardOf(container, 'db-01')
  assert.ok(plain.querySelector('.server-card-icon').classList.contains('os-linux'))
  assert.equal(nameFromContent(plain), 'db-01 Unreachable')
})

test('PlatformMark is a named image, or nothing for own hardware', async () => {
  const { container } = await mount(
    h('div', null, h(PlatformMark, { server: FLEET[0] }), h(PlatformMark, { server: FLEET[2] }))
  )
  const marks = container.querySelectorAll('.platform-mark')
  assert.equal(marks.length, 1, 'hardware gets no mark')
  assert.equal(marks[0].getAttribute('role'), 'img')
  assert.equal(marks[0].getAttribute('aria-label'), 'Linux · Virtual machine · VMware')
  assert.ok(marks[0].querySelector('svg'))
})

test('the server menu marks the VMs among its rows', async () => {
  const { container } = await mount(
    h(ServerMenu, { fleet: FLEET, selectedId: null, view: 'fleet', onSelectServer: () => {}, onShowFleet: () => {} })
  )
  await click(container.querySelector('.server-menu-button'))
  const row = (name) =>
    Array.from(container.querySelectorAll('.menu-row')).find((r) => r.querySelector('.menu-row-name')?.textContent === name)
  assert.equal(row('web-01').querySelector('.platform-mark').getAttribute('aria-label'), 'Linux · Virtual machine · VMware')
  assert.equal(row('api-01').querySelector('.platform-mark').getAttribute('aria-label'), 'Windows · Cloud virtual machine · Amazon EC2')
  assert.equal(row('db-01').querySelector('.platform-mark'), null)
})

// --- The detail page ---------------------------------------------------------------

async function openDetail(target) {
  const noop = () => {}
  const view = await mount(
    h(ServerDetail, {
      server: target,
      fleet: FLEET,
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
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 20)))
  return view
}

test('the detail header names the hypervisor, and Runs on only asks for the host machine', async () => {
  const detected = { ...FLEET[0] }
  const { container } = await openDetail(detected)

  const mark = container.querySelector('.detail-name .platform-mark')
  assert.equal(mark.title, 'Linux · Virtual machine · VMware')
  assert.match(mark.textContent, /VMware/)

  // The picker is in the action panel, which is rendered into <body>.
  const group = document.querySelector('.actions-panel .detail-runs-on-control')
  assert.equal(group.getAttribute('role'), 'group')
  assert.equal(group.getAttribute('aria-label'), 'Runs on')
  // What kind of machine it is comes from the machine itself; there is no
  // select for it to be overridden by hand.
  assert.equal(document.querySelector('select[name="platform"]'), null)
  assert.equal(group.querySelectorAll('select').length, 1)
  assert.ok(group.querySelector('select[aria-label="Runs on: host machine"]'), 'the host picker is still there')
})

test('a machine on its own hardware gets no mark and no kind-of-machine control', async () => {
  const box = server({ id: 'win', name: 'win-01', os: 'windows' })
  const { container } = await openDetail(box)
  assert.equal(container.querySelector('.detail-name .platform-mark'), null)
  assert.equal(container.querySelector('select[name="platform"]'), null)
})

// --- Network devices -------------------------------------------------------------

function fleetOf(servers, extra = {}) {
  return h(FleetOverview, {
    fleet: servers,
    live: servers,
    summary: { up: servers.length, down: 0, unknown: 0, inactive: 0, pending: 0 },
    visible: servers,
    loading: false,
    error: null,
    answeredAt: 1,
    onOpenServer: () => {},
    groupBy: 'none',
    groups: [{ key: 'all', label: null, servers }],
    statusFilter: 'all',
    onStatusFilter: () => {},
    onClearFilters: () => {},
    ...extra,
  })
}

const cellsOf = (card) =>
  Array.from(card.querySelectorAll('.server-card-rings > .ring')).map((r) => [
    r.querySelector('.ring-label').textContent,
    r.querySelector('.ring-value').textContent,
  ])

test('a switch card counts its ports and says how long it has been up, in the rings\' three places', async () => {
  const sw = server({ id: 'sw', name: 'core-sw1', os: 'network', instance: '10.0.0.9:161', interfacesUp: 24, interfacesDown: 2, uptime: 12 * 86400 + 3600 })
  const { container } = await mount(fleetOf([sw]))
  const card = cardOf(container, 'core-sw1')
  assert.deepEqual(cellsOf(card), [['Ports up', '24/26'], ['Ports down', '2'], ['Uptime', '12d']])
  // Unused ports are not an alarm: no warning tone for "down", and the arc is
  // green only when every enabled port is up.
  assert.equal(card.querySelectorAll('.ring-crit, .ring-warn').length, 0)
  assert.equal(card.querySelector('.ring .ring-ok'), null)
  assert.equal(card.querySelector('.ring').title, '24 of 26 enabled ports up')
})

test('a device with HOST-RESOURCES-MIB shows its CPU and memory beside the ports', async () => {
  const fw = server({ id: 'fw', name: 'edge-fw1', os: 'network', instance: '10.0.0.1:161', interfacesUp: 4, interfacesDown: 0, cpu: 30, memory: 61 })
  const { container } = await mount(fleetOf([fw]))
  const card = cardOf(container, 'edge-fw1')
  assert.deepEqual(cellsOf(card), [['Ports up', '4/4'], ['CPU', '30%'], ['Memory', '61%']])
  assert.ok(card.querySelector('.ring-ok'), 'every enabled port up is green')
})

test('a server card keeps its three rings', async () => {
  const { container } = await mount(fleetOf([server({ id: 'l', name: 'web-02', cpu: 5, memory: 6, disk: 7 })]))
  assert.deepEqual(cellsOf(cardOf(container, 'web-02')).map(([label]) => label), ['CPU', 'Memory', 'Disk'])
})

// --- The row views' headings over devices -----------------------------------------

const headOf = (root) => {
  const head = root.querySelector('.server-grid-head')
  return {
    row: head.firstElementChild.textContent,
    figures: Array.from(head.querySelectorAll('.server-grid-head-figures > span')).map((s) => s.textContent),
    titles: Array.from(head.querySelectorAll('.server-grid-head-figures > span')).map((s) => s.getAttribute('title')),
    seen: head.querySelector('.server-grid-head-seen').textContent,
    cells: head.children.length,
  }
}

test('over devices the headings name the device\'s own cells, the words each ring carries', async () => {
  const sw = server({ id: 'sw', name: 'core-sw1', os: 'network', interfacesUp: 24, interfacesDown: 2, uptime: 86400 })
  const { container } = await mount(fleetOf([sw], { headingFor: deviceHeading, noun: 'devices', title: 'Devices' }))
  const head = headOf(container)
  assert.equal(head.row, 'Device')
  assert.deepEqual(head.figures, ['Ports up', 'Ports down', 'Uptime'])
  // Word for word what the row's own (visually hidden) ring labels say.
  assert.deepEqual(cellsOf(cardOf(container, 'core-sw1')).map(([label]) => label), head.figures)
  // The same columns as the servers' - Last known, and the unlabelled last
  // one - so the widths are the same ones.
  assert.equal(head.seen, 'Last known')
  assert.equal(head.cells, 4)
  assert.deepEqual(head.titles, [null, null, null])
})

test('a group whose devices differ names both figures a place holds, whole on hover', async () => {
  const sw = server({ id: 'sw', name: 'core-sw1', os: 'network', interfacesUp: 24, interfacesDown: 2, uptime: 86400 })
  const fw = server({ id: 'fw', name: 'edge-fw1', os: 'network', interfacesUp: 4, interfacesDown: 0, cpu: 30, memory: 61 })
  const { container } = await mount(fleetOf([sw, fw], { headingFor: deviceHeading }))
  const head = headOf(container)
  assert.deepEqual(head.figures, ['Ports up', 'CPU / Ports down', 'Memory / Uptime'])
  assert.deepEqual(head.titles, [null, 'CPU / Ports down', 'Memory / Uptime'])
})

test('the placeholder rows of a first paint carry the device headings too', async () => {
  const { container } = await mount(
    fleetOf([], { headingFor: deviceHeading, loading: true, fleet: [], live: [], visible: [], groups: [] })
  )
  assert.ok(container.querySelector('.server-grid[aria-busy="true"]'))
  assert.deepEqual(headOf(container).figures, ['Ports up', 'Ports down', 'Uptime'])
})

test('the toolbar orders devices by their columns, and servers exactly as before', async () => {
  const toolbar = (network) =>
    h(FleetToolbar, {
      search: '', onSearchChange() {}, sortBy: 'status', onSortChange() {}, unhealthyOnly: false,
      onUnhealthyToggle() {}, domains: [], domainFilter: 'all', onDomainFilter() {}, onManageDomains() {}, network,
    })
  const options = (root) => Array.from(root.querySelectorAll('select[name="sort"] option')).map((o) => [o.value, o.textContent])

  const servers = await mount(toolbar(false))
  assert.deepEqual(options(servers.container), [
    ['status', 'Status (down first)'],
    ['name', 'Name'],
    ['address', 'IP address'],
    ['cpu', 'CPU load'],
    ['memory', 'Memory load'],
    ['disk', 'Disk usage'],
  ])
  assert.equal(servers.container.querySelector('select[name="sort"]').getAttribute('aria-label'), 'Sort servers by')

  const devices = await mount(toolbar(true))
  assert.deepEqual(options(devices.container), [
    ['status', 'Status (down first)'],
    ['name', 'Name'],
    ['address', 'IP address'],
    ['portsUp', 'Ports up (lowest share first)'],
    ['cpu', 'CPU load'],
    ['portsDown', 'Ports down (most first)'],
    ['memory', 'Memory load'],
    ['uptime', 'Uptime (shortest first)'],
  ])
  assert.equal(devices.container.querySelector('select[name="sort"]').getAttribute('aria-label'), 'Sort devices by')
  // A device order a server has no column for is not a server order.
  assert.ok(isNetworkSortOption('uptime') && !isSortOption('uptime'))
  assert.ok(isSortOption('disk') && !isNetworkSortOption('disk'))
})

// --- Databases --------------------------------------------------------------------

test('a card whose machine runs a watched database carries a DB mark, in its foot line', async () => {
  const { container } = await mount(fleetView())
  const mark = cardOf(container, 'db-01').querySelector('.server-card-plat .server-card-db')
  assert.equal(mark.textContent, 'DB')
  assert.equal(mark.title, 'PostgreSQL · orders')
  // Inside the platform line, not a line of its own; and only where it applies.
  assert.equal(cardOf(container, 'db-01').querySelector('.server-card-foot > .server-card-db'), null)
  assert.equal(cardOf(container, 'web-01').querySelector('.server-card-db'), null)
})
