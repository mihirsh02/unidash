// A network device's traps and syslog: the rules in src/lib/deviceEvents.js,
// and the Events panel on the device page (src/components/DeviceEventsPanel.jsx),
// rendered into jsdom against a stubbed API with the requests checked - the
// route it reads is backend/app/device_events.py.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let lib
let DeviceEventsPanel
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  lib = await import('../src/lib/deviceEvents.js')
  ;({ default: DeviceEventsPanel } = await import('../src/components/DeviceEventsPanel.jsx'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

const settle = () => inAct(() => new Promise((resolve) => setTimeout(resolve, 20)))

/** Answer fetch from `handler(path)` -> [status, json]; record every path asked. */
function api(handler) {
  const before = globalThis.fetch
  const asked = []
  globalThis.fetch = async (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    asked.push(path)
    const [status, json] = handler(path) || [404, { detail: 'not found' }]
    return { ok: status < 400, status, statusText: '', json: async () => json }
  }
  cleanups.push(() => {
    globalThis.fetch = before
  })
  return asked
}

async function mount(server = { id: 'sw-1', name: 'core-sw1', os: 'network' }) {
  const view = await render(h(DeviceEventsPanel, { server }))
  cleanups.push(view.unmount)
  await settle()
  return view
}

const RECEIVER = { address: null, trap_port: 162, syslog_port: 514, retention_days: 30 }

const EVENTS = [
  { id: 3, at: '2026-09-27T10:02:00+00:00', source: 'trap', kind: 'link_up', severity: 5, port: 'Gi0/2', message: 'Link up on Gi0/2', trap_oid: '1.3.6.1.6.3.1.1.5.4' },
  { id: 2, at: '2026-09-27T10:01:00+00:00', source: 'trap', kind: 'link_down', severity: 4, port: 'Gi0/2', message: 'Link down on Gi0/2', trap_oid: '1.3.6.1.6.3.1.1.5.3' },
  { id: 1, at: '2026-09-27T09:00:00+00:00', source: 'syslog', kind: 'syslog', severity: 3, port: null, message: '%SYS-3-CPUHOG: task ran for 2000ms', app: null },
]

// --- the rules ---------------------------------------------------------------

test('severities read as the pill colours: errors critical, warnings warning, a link back up good news', () => {
  assert.equal(lib.severityOf({ kind: 'syslog', severity: 2 }), 'critical')
  assert.equal(lib.severityOf({ kind: 'link_down', severity: 4 }), 'warning')
  assert.equal(lib.severityOf({ kind: 'link_up', severity: 2 }), 'info')
  assert.equal(lib.severityOf({ kind: 'syslog', severity: 6 }), 'info')
  assert.equal(lib.severityOf({ kind: 'syslog', severity: 7 }), 'none')
  assert.equal(lib.severityOf({ kind: 'trap', severity: null }), 'none')
  assert.equal(lib.severityName(4), 'warning')
  assert.equal(lib.kindLabel('auth_failure'), 'Auth failure')
  assert.equal(lib.kindLabel('something_new'), 'something_new')
})

test('where to send: the address the API names, else the host the page came from', () => {
  assert.deepEqual(lib.sendTo(RECEIVER, 'unidash.example'), {
    host: 'unidash.example', trapPort: 162, syslogPort: 514, retentionDays: 30,
  })
  assert.equal(lib.sendTo({ ...RECEIVER, address: '172.23.4.10', trap_port: 1162 }, 'unidash.example').host, '172.23.4.10')
  assert.equal(lib.sendTo({ ...RECEIVER, trap_port: 1162 }, 'x').trapPort, 1162)
})

// --- the panel ---------------------------------------------------------------

test('the panel lists the device\'s events newest first, each with its kind and source', async () => {
  const asked = api((path) => (path.startsWith('/api/servers/sw-1/events') ? [200, { events: EVENTS, receiver: RECEIVER }] : null))
  const view = await mount()
  assert.equal(asked[0], '/api/servers/sw-1/events')
  const rows = [...view.container.querySelectorAll('.events-row')]
  assert.equal(rows.length, 3)
  assert.match(rows[0].textContent, /Link up/)
  assert.match(rows[0].textContent, /Link up on Gi0\/2/)
  assert.match(rows[0].textContent, /trap/)
  assert.ok(rows[0].querySelector('.alert-severity-info'), 'a link back up is good news')
  assert.ok(rows[1].querySelector('.alert-severity-warning'))
  assert.match(rows[2].textContent, /CPUHOG/)
  assert.match(rows[2].textContent, /syslog/)
  assert.ok(rows[2].querySelector('.alert-severity-critical'))
  assert.equal(view.container.querySelector('#events-sw-1').textContent, 'Events')
})

test('the Link filter asks the API for link changes only', async () => {
  const asked = api((path) => {
    if (path === '/api/servers/sw-1/events?kind=link') return [200, { events: EVENTS.slice(0, 2), receiver: RECEIVER }]
    if (path === '/api/servers/sw-1/events') return [200, { events: EVENTS, receiver: RECEIVER }]
    return null
  })
  const view = await mount()
  const link = [...view.container.querySelectorAll('.history-range-btn')].find((b) => b.textContent === 'Link')
  await click(link)
  await settle()
  assert.equal(asked.at(-1), '/api/servers/sw-1/events?kind=link')
  assert.equal(link.getAttribute('aria-pressed'), 'true')
  assert.equal(view.container.querySelectorAll('.events-row').length, 2)
})

test('empty, it says how to point the device at UniDash: the address and both ports', async () => {
  api(() => [200, { events: [], receiver: { ...RECEIVER, trap_port: 10162 } }])
  const view = await mount()
  const empty = view.container.querySelector('.events-empty')
  assert.ok(empty, 'the empty state, not a list')
  assert.match(empty.textContent, /Nothing received from this device in the last 30 days/)
  // jsdom's page is http://localhost/, and no address was configured.
  const codes = [...empty.querySelectorAll('code')].map((c) => c.textContent)
  assert.deepEqual(codes, ['localhost udp/10162', 'localhost udp/514'])
  assert.match(empty.textContent, /v1 or v2c/)
  assert.match(empty.textContent, /anything else is dropped/)
})

test('an address the API names is the one it tells the operator', async () => {
  api(() => [200, { events: [], receiver: { ...RECEIVER, address: '172.23.4.10' } }])
  const view = await mount()
  const codes = [...view.container.querySelectorAll('.events-empty code')].map((c) => c.textContent)
  assert.deepEqual(codes, ['172.23.4.10 udp/162', '172.23.4.10 udp/514'])
})

test('a refusal is shown as what the API said', async () => {
  api(() => [503, { detail: 'Device events are kept in the database, which is unreachable right now.' }])
  const view = await mount()
  assert.match(view.container.querySelector('.panel-error').textContent, /unreachable right now/)
})
