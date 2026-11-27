// Who signed in to a server and what they ran: the rules in src/lib/activity.js
// and the Activity panel on the server page (src/components/ActivityPanel.jsx),
// rendered into jsdom against a stubbed API with the requests checked - the
// route it reads is backend/app/api/activity.py.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let lib
let ActivityPanel
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  lib = await import('../src/lib/activity.js')
  ;({ default: ActivityPanel } = await import('../src/components/ActivityPanel.jsx'))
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

async function mount(server = { id: 'web-1', name: 'web-1', os: 'linux' }) {
  const view = await render(h(ActivityPanel, { server }))
  cleanups.push(view.unmount)
  await settle()
  return view
}

const COUNTS = { login: 3, logout: 1, failed_login: 2, command: 7, elevation: 1, session_disconnect: 0, session_reconnect: 0 }
const OPEN = [{ id: 9, at: '2026-10-28T08:00:00+00:00', kind: 'login', user: 'ann', source: '10.0.0.9', method: 'ssh', session: '41', detail: null }]
const EVENTS = [
  { id: 3, at: '2026-10-28T09:02:00+00:00', kind: 'command', user: 'ann', source: '10.0.0.9', method: 'ssh', session: '41', detail: 'systemctl restart nginx --no-block' },
  { id: 2, at: '2026-10-28T09:01:00+00:00', kind: 'failed_login', user: 'root', source: '203.0.113.7', method: 'ssh', session: null, detail: 'bad password' },
  { id: 1, at: '2026-10-28T08:00:00+00:00', kind: 'login', user: 'ann', source: '10.0.0.9', method: 'ssh', session: '41', detail: null },
]
const ANSWER = { events: EVENTS, counts_24h: COUNTS, open_sessions: OPEN, retention_days: 30 }

test('each chip asks the API for its kinds; a failed sign-in is a warning', () => {
  assert.deepEqual(lib.ACTIVITY_FILTERS.map((f) => f.label), ['All', 'Sign-ins', 'Failed', 'Commands', 'Elevation'])
  assert.equal(lib.activitySeverity('failed_login'), 'warning')
  assert.equal(lib.activityKindLabel('something_new'), 'something_new')
  assert.equal(lib.monthArchiveHref('2026-01'), '/api/admin/activity-archives/month/2026-01')
  assert.equal(lib.monthName('2026-01'), 'January 2026')
})

test('the panel shows the day\'s counts, a filter per kind with its count, and sessions', async () => {
  const asked = api((path) => (path.startsWith('/api/servers/web-1/activity') ? [200, ANSWER] : null))
  const view = await mount()
  assert.equal(asked[0], '/api/servers/web-1/activity?limit=500')
  assert.equal(view.container.querySelector('#activity-web-1').textContent, 'Activity')
  assert.match(view.container.querySelector('.activity-counts').textContent, /3 sign-ins · 2 failed · 7 commands · 1 elevations in 24h/)
  const chips = () => [...view.container.querySelectorAll('.history-range-btn')]
  assert.deepEqual(chips().map((b) => b.textContent), ['All', 'With commands (1)', 'With elevation', 'Still signed in (1)', 'Failed sign-ins (1)'])
  assert.equal(view.container.querySelector('.activity-open, .activity-failed'), null, 'no strips: the filters hold them')
  const sessions = [...view.container.querySelectorAll('.activity-session-row')]
  assert.equal(sessions.length, 1, "ann's sign-in and command are one session")
  assert.match(sessions[0].querySelector('summary').textContent, /ann from 10\.0\.0\.9 · ssh.*still signed in.*1 command/)
  const steps = [...sessions[0].querySelectorAll('.activity-step')]
  assert.deepEqual(steps.map((s) => s.querySelector('.alert-severity').textContent), ['Sign-in', 'Command'])
  assert.equal(steps[1].querySelector('code').textContent, 'systemctl restart nginx --no-block')

  // Failed sign-ins: a filter of their own, a row per user and address.
  await click(chips().find((b) => b.textContent.startsWith('Failed')))
  const failed = [...view.container.querySelectorAll('.activity-session-row')]
  assert.equal(failed.length, 1)
  assert.match(failed[0].querySelector('summary').textContent, /root from 203\.0\.113\.7 · ssh.*1 failed/)
})

test('a filter narrows the sessions without asking again', async () => {
  const asked = api((path) => (path.startsWith('/api/servers/web-1/activity') ? [200, ANSWER] : null))
  const view = await mount()
  const el = [...view.container.querySelectorAll('.history-range-btn')].find((b) => b.textContent === 'With elevation')
  await click(el)
  await settle()
  assert.equal(asked.length, 1)
  assert.match(view.container.querySelector('.activity-empty').textContent, /No sessions match/)
  assert.equal(view.container.querySelector('a[download]'), null, 'its data goes out in the Export data workbook')
})

test('a server the account may not see hides the panel', async () => {
  api(() => [403, { detail: 'no' }])
  const view = await mount()
  assert.equal(view.container.querySelector('.activity-panel'), null)
})

test('empty, it says what is needed for it to fill', async () => {
  api(() => [200, { events: [], counts_24h: {}, open_sessions: [], retention_days: 30 }])
  const view = await mount()
  assert.match(view.container.querySelector('.activity-empty').textContent,
    /No activity reported yet — needs unidash-agent with activity auditing on\./)
  assert.equal(view.container.querySelector('.activity-open'), null, 'no strip with nobody in it')
})
