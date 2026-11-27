// The "what changed" strip, rendered into jsdom: the chips it draws and where
// they link, Dismiss, and the slot end to end against a stubbed
// /api/prom/batch - the two steps it asks in, and nothing drawn at all when
// nothing changed.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let RefreshProvider
let ChangesStrip
let ChangesSlot
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
  ;({ ChangesRow: ChangesStrip } = await import('../src/components/ChangesStrip.jsx'))
  ;({ default: ChangesSlot } = await import('../src/components/ChangesSlot.jsx'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
  localStorage.clear()
})

const settle = () => inAct(() => new Promise((resolve) => setTimeout(resolve, 30)))

async function mount(element) {
  const view = await render(h(RefreshProvider, { refreshMs: 0 }, element))
  cleanups.push(view.unmount)
  await settle()
  return view
}

const chips = () => Array.from(document.querySelectorAll('.changes-chip'))

test('the strip draws one chip per event, each linking to its server, newest first', async () => {
  const now = Date.now()
  const events = [
    { kind: 'down', serverId: 'a1', name: 'vx-db', at: now - 23 * 60_000, count: 1, link: true },
    { kind: 'up', serverId: 'b2', name: 'cipl1235', at: now - 5 * 60_000 - 1000, count: 3, link: true },
    { kind: 'resolved', serverId: 'c3', name: 'nas', alert: 'HighMemoryLinux', at: now - 60_000 - 5000, count: 1, link: true },
    { kind: 'removed', serverId: 'gone', name: 'old-box', at: now - 40 * 60_000, count: 1, link: false },
  ]
  let dismissed = 0
  await mount(h(ChangesStrip, { events, more: 2, since: now - 3600_000, onDismiss: () => (dismissed += 1) }))

  const strip = document.querySelector('section.changes-strip')
  assert.equal(strip.getAttribute('aria-label'), 'What changed')
  assert.match(strip.textContent, /Last hour/)
  const text = chips().map((c) => c.textContent)
  assert.deepEqual(text, [
    'vx-db down 23m ago',
    'cipl1235 back 5m ago · 3 times',
    'HighMemoryLinux on nas resolved 1m ago',
    'old-box removed 40m ago',
  ])
  assert.deepEqual(
    chips().map((c) => c.getAttribute('href')),
    ['#/server/a1', '#/server/b2', '#/server/c3', null]
  )
  assert.equal(chips()[3].tagName, 'SPAN')
  assert.match(strip.textContent, /and 2 more/)

  const dismiss = Array.from(strip.querySelectorAll('button')).find((b) => b.textContent === 'Dismiss')
  await click(dismiss)
  assert.equal(dismissed, 1)
})

test('a window longer than the hour says where it starts', async () => {
  const now = Date.now()
  const events = [{ kind: 'added', serverId: 'n', name: 'new', at: now - 60_000, count: 1, link: true }]
  await mount(h(ChangesStrip, { events, since: now - 3 * 3600_000, onDismiss: () => {} }))
  assert.match(document.querySelector('.changes-strip-label').textContent, /^Since /)
})

/**
 * /api/prom/batch: `db` changed once in the window and is down since ten
 * minutes ago; `web` did not change. Every call is recorded.
 */
function prom({ quiet = false } = {}) {
  const before = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '').split('?')[0]
    if (path !== '/api/prom/batch') return { ok: false, status: 404, json: async () => ({ detail: 'not found' }) }
    const body = JSON.parse(init.body)
    calls.push(body)
    const out = {}
    for (const [key, query] of Object.entries(body.queries || {})) {
      const result =
        key === 'flaps' && !quiet
          ? [
              { metric: { server_id: 'db' }, value: [body.time, '1'] },
              { metric: { server_id: 'web' }, value: [body.time, '0'] },
            ]
          : []
      out[key] = { status: 'success', data: { resultType: 'vector', result }, query }
    }
    for (const [key, { start, end, step }] of Object.entries(body.ranges || {})) {
      let result = []
      if (key === 'up') {
        const values = []
        for (let t = start; t <= end; t += Number(step)) values.push([t, t < end - 600 ? '1' : '0'])
        result = [{ metric: { server_id: 'db' }, values }]
      }
      out[key] = { status: 'success', data: { resultType: 'matrix', result } }
    }
    return { ok: true, status: 200, json: async () => out }
  }
  cleanups.push(() => {
    globalThis.fetch = before
  })
  return calls
}

const FLEET = [
  { id: 'db', name: 'vx-db', state: 'active', created_at: '2020-01-01T00:00:00Z' },
  { id: 'web', name: 'web', state: 'active', created_at: '2020-01-01T00:00:00Z' },
]

test('the slot asks which machines moved, then only about them, and shows what it found', async () => {
  const calls = prom()
  await mount(h(ChangesSlot, { fleet: FLEET, answeredAt: Date.now() }))
  await settle()

  // First the instant batch, then the range batch with only `db` in it.
  const instant = calls.find((c) => c.queries)
  assert.match(instant.queries.flaps, /^changes\(max by \(server_id\) \(up\{job=~"unidash\|unidash_snmp"\}\)\[60m:1m\]\)$/)
  const range = calls.find((c) => c.ranges)
  assert.match(range.ranges.up.query, /server_id=~"db"/)
  assert.equal(range.ranges.up.step, '60')
  assert.equal(range.ranges.up.end - range.ranges.up.start, 3600)
  assert.match(range.ranges.alerts.query, /^max by \(server_id, alertname\) \(ALERTS/)

  assert.deepEqual(chips().map((c) => c.textContent.replace(/ \d+m ago/, '')), ['vx-db down'])
  assert.equal(localStorage.getItem('unidash.changesShown'), 'true')
  assert.ok(Number(localStorage.getItem('unidash.changesVisit')) > 0)

  // Dismiss: gone, and remembered, so a reload does not bring it back.
  const dismiss = Array.from(document.querySelectorAll('.changes-strip button')).find((b) => b.textContent === 'Dismiss')
  await click(dismiss)
  await settle()
  assert.equal(document.querySelector('.changes-strip'), null)
  assert.ok(Number(localStorage.getItem('unidash.changesDismissed')) > 0)
  assert.equal(localStorage.getItem('unidash.changesShown'), 'false')
})

test('a quiet fleet: no range for up at all, and nothing drawn', async () => {
  const calls = prom({ quiet: true })
  await mount(h(ChangesSlot, { fleet: FLEET, answeredAt: Date.now() }))
  await settle()
  const range = calls.find((c) => c.ranges)
  assert.ok(range, 'the alerts are still asked for')
  assert.equal(range.ranges.up, undefined)
  assert.equal(document.querySelector('.changes-strip'), null)
})

test('a strip shown last time holds its row open until the answer is in', async () => {
  localStorage.setItem('unidash.changesShown', 'true')
  // Nothing ever answers, so the slot waits.
  const before = globalThis.fetch
  globalThis.fetch = () => new Promise(() => {})
  cleanups.push(() => {
    globalThis.fetch = before
  })
  await mount(h(ChangesSlot, { fleet: FLEET, answeredAt: null }))
  const held = document.querySelector('.changes-strip--pending')
  assert.ok(held, 'the placeholder row is there')
  assert.equal(held.getAttribute('aria-hidden'), 'true')
})

test('a window reaching back to the last visit, when that was longer ago than the hour', async () => {
  localStorage.setItem('unidash.changesVisit', String(Date.now() - 3 * 3600_000))
  const calls = prom()
  await mount(h(ChangesSlot, { fleet: FLEET, answeredAt: Date.now() }))
  await settle()
  const instant = calls.find((c) => c.queries)
  assert.match(instant.queries.flaps, /\[18[01]m:1m\]/)
})
