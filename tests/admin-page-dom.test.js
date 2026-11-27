// The admin panel (components/AdminPage.jsx) against a real DOM and a stubbed
// API: where the keyboard focus goes around its two-step confirms. Each one
// swaps the button pressed for a Keep / Restart (or Delete, Clear) group and
// back again, and the focused control is gone both times - without help the
// focus would fall to <body>. Then what each tab sends and says: the
// restarts, the storage clean-ups, the agents behind, and the Cliq targets.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let AdminPage
let AuthProvider
let RefreshProvider
let routes = {}
let calls = []
const cleanups = []

const ADMIN = { authenticated: true, user: 'ann', role: 'admin', is_admin: true, can_write: true, auth_required: true }

before(async () => {
  installDom()
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname
    const method = init.method || 'GET'
    if (method !== 'GET') calls.push({ method, path, body: init.body ? JSON.parse(init.body) : null })
    const route = routes[`${method} ${path}`] ?? routes[path]
    if (route === undefined) return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({ detail: 'not found' }) }
    return { ok: true, status: 200, statusText: '', json: async () => route }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: AdminPage } = await import('../src/components/AdminPage.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  routes = {}
  calls = []
  localStorage.clear()
  document.body.innerHTML = ''
})

const settle = (ms = 30) => inAct(() => new Promise((r) => setTimeout(r, ms)))

function stubbed() {
  routes = {
    '/api/auth/session': ADMIN,
    '/api/admin/services': {
      can_restart: true,
      requests: [],
      services: [
        { name: 'api', about: 'The API', detail: '', state: 'up', restartable: true },
        { name: 'prometheus', about: 'Metrics', detail: '', state: 'up', restartable: true },
      ],
    },
    '/api/admin/storage': {
      database_bytes: 1000,
      metrics_bytes: 1000,
      requests: [],
      backups: {
        bytes: 3000,
        runs: [
          { name: '2026-09-27T023033Z', kind: 'run', verified: true, newest: true, bytes: 1000 },
          { name: '2026-09-26T023033Z', kind: 'run', verified: true, bytes: 1000 },
          { name: '2026-09-25T023033Z', kind: 'run', verified: false, bytes: 1000 },
        ],
      },
      docker: { running: true, keep_releases: 3, images: { bytes: 5000, reclaimable_bytes: 2000, delete: 2 }, build_cache: { bytes: 800, unused_bytes: 400 } },
    },
  }
}

async function mount(tab) {
  const page = h(AdminPage, { tab, onTab: () => {}, onBack: () => {}, domains: [], currentUser: 'ann' })
  const view = await render(h(AuthProvider, null, h(RefreshProvider, { refreshMs: 0 }, page)))
  cleanups.push(view.unmount)
  await settle(60)
  return view.container
}

const byLabel = (root, label) => root.querySelector(`button[aria-label="${label}"]`)
const buttonIn = (root, text) => Array.from(root.querySelectorAll('button')).find((b) => b.textContent.trim() === text)

test("a restart's confirm takes the focus to Keep, and Keep gives it back to Restart", async () => {
  stubbed()
  const root = await mount('services')
  const restart = byLabel(root, 'Restart api')
  assert.ok(restart, 'the restart button is drawn')
  restart.focus()
  await click(restart)
  const group = root.querySelector('.admin-confirm')
  assert.ok(group, 'the confirm opened')
  assert.ok(document.activeElement === buttonIn(group, 'Keep'), 'focus on Keep, not <body>')
  await click(buttonIn(group, 'Keep'))
  assert.ok(!root.querySelector('.admin-confirm'), 'the confirm closed')
  assert.ok(document.activeElement === byLabel(root, 'Restart api'), 'focus back on the Restart that asked')
})

test("the storage tab's confirms do the same, each back to its own button", async () => {
  stubbed()
  const root = await mount('storage')
  for (const [open, keep] of [
    ['Delete failed runs (1)', 'Keep'],
    ['Clear build cache', 'Keep'],
  ]) {
    await click(buttonIn(root, open))
    const group = root.querySelector('.admin-confirm')
    assert.ok(group, `${open}: the confirm opened`)
    assert.ok(document.activeElement === buttonIn(group, keep), `${open}: focus on Keep`)
    await click(buttonIn(group, keep))
    assert.ok(document.activeElement === buttonIn(root, open), `${open}: focus back on the button`)
  }
  const label = `Delete the backup of ${root.querySelectorAll('.admin-row-name')[1].textContent}`
  assert.ok(byLabel(root, label), "an older run's own Delete")
  await click(byLabel(root, label))
  assert.ok(document.activeElement === buttonIn(root.querySelector('.admin-confirm'), 'Keep'), 'a run: focus on Keep')
  await click(buttonIn(root.querySelector('.admin-confirm'), 'Keep'))
  assert.ok(document.activeElement === byLabel(root, label), 'a run: focus back on its Delete')
})

test('the Agents tab says what the version on offer is and how machines update themselves', async () => {
  stubbed()
  routes['/api/admin/agents'] = { machines: 0, behind: [], all: [], latest: { windows: { agent: '2026.09.27' } } }
  const root = await mount('agents')
  const hint = root.querySelector('.admin-section .admin-hint').textContent
  assert.match(hint, /where its update stands against the version on offer/)
  assert.match(hint, /fetches the signed installer at its next check-in/)
  assert.match(hint, /the one in the repository at this deploy/)
  assert.match(hint, /reports each step here/)
  assert.match(root.textContent, /No machine has an agent answering yet/)
})

async function type(input, value) {
  await inAct(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

function cliq() {
  stubbed()
  routes['/api/admin/cliq-channels'] = {
    setting: false,
    channels: [
      { id: 1, kind: 'channel', name: 'Ops', link: 'https://cliq.zoho.com/…abc', default: true, added_by: 'ann' },
      { id: 2, kind: 'channel', name: 'NOC', link: 'https://cliq.zoho.com/…def' },
    ],
  }
}

const status = (root) => root.querySelector('[role="status"]')?.textContent

test('the Cliq tab lists webhooks and bots apart, and says the reports go to the default one', async () => {
  cliq()
  const root = await mount('cliq')
  const hooks = root.querySelector('ul[aria-label="Webhooks"]')
  assert.equal(hooks.querySelectorAll('li').length, 2)
  assert.match(hooks.querySelector('li').textContent, /Ops.*Default/)
  assert.ok(!byLabel(root, 'Make Ops the default'), 'the default has no Make default')
  assert.ok(byLabel(root, 'Make NOC the default'))
  assert.match(root.textContent, /No bot yet\./)
  assert.doesNotMatch(root.textContent, /none is set/)
})

test('with no default set, the Cliq tab says the reports go to every target', async () => {
  cliq()
  routes['/api/admin/cliq-channels'] = { setting: true, channels: [] }
  const root = await mount('cliq')
  assert.match(root.textContent, /none is set, so they go to all of them/)
  assert.match(root.textContent, /and to the channel in the settings/)
  assert.match(root.textContent, /Only the channel in the settings so far\./)
})

test('adding a bot posts its name, link and kind, then empties the form and says to test it', async () => {
  cliq()
  routes['POST /api/admin/cliq-channels'] = { id: 3, kind: 'bot', name: 'UniDash bot' }
  const root = await mount('cliq')
  const name = root.querySelector('input[name="cliq-bot-name"]')
  const url = root.querySelector('input[name="cliq-bot-url"]')
  const add = buttonIn(root, 'Add bot')
  assert.ok(add.disabled, 'nothing to add yet')
  await type(name, ' UniDash bot ')
  await type(url, 'https://cliq.zoho.com/x/api/v2/bots/unidash/incoming?zapikey=k')
  assert.ok(!add.disabled)
  await inAct(() => add.closest('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
  await settle()
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: '/api/admin/cliq-channels',
      body: { name: 'UniDash bot', url: 'https://cliq.zoho.com/x/api/v2/bots/unidash/incoming?zapikey=k', kind: 'bot' },
    },
  ])
  assert.equal(status(root), 'UniDash bot added. Send a test to see it arrive.')
  assert.equal(name.value, '')
  assert.equal(url.value, '')
})

test('Test, the weekly digest and the monthly report each post to their own row and say what happened', async () => {
  cliq()
  routes['POST /api/admin/cliq-channels/2/test'] = { delivered: true }
  routes['POST /api/admin/cliq-channels/2/digest'] = { delivered: false }
  routes['POST /api/admin/cliq-channels/2/monthly'] = { delivered: true }
  const root = await mount('cliq')
  await click(byLabel(root, 'Send a test to NOC'))
  await settle()
  assert.equal(status(root), 'A test line went to NOC.')
  await click(byLabel(root, 'Send the weekly digest to NOC'))
  await settle()
  assert.equal(status(root), 'Dry run is on: the weekly digest for NOC was logged, not sent.')
  await click(byLabel(root, 'Send the monthly report to NOC'))
  await settle()
  assert.equal(status(root), "Last month's report went to NOC.")
  assert.deepEqual(
    calls.map((c) => c.path),
    ['/api/admin/cliq-channels/2/test', '/api/admin/cliq-channels/2/digest', '/api/admin/cliq-channels/2/monthly'],
  )
})

test('a topic chip toggles what a target receives, and a row without topics receives everything', async () => {
  cliq()
  routes['PATCH /api/admin/cliq-channels/2'] = { id: 2 }
  const root = await mount('cliq')
  const info = byLabel(root, 'Info to NOC')
  assert.equal(info.getAttribute('aria-pressed'), 'true')
  await click(info)
  await settle()
  assert.deepEqual(calls, [
    { method: 'PATCH', path: '/api/admin/cliq-channels/2', body: { topics: ['critical', 'warning', 'resolved', 'notes'] } },
  ])
  assert.equal(status(root), 'NOC no longer receives info.')
})

test('Make default patches the row and says where the reports go now', async () => {
  cliq()
  routes['PATCH /api/admin/cliq-channels/2'] = { id: 2 }
  const root = await mount('cliq')
  await click(byLabel(root, 'Make NOC the default'))
  await settle()
  assert.deepEqual(calls, [{ method: 'PATCH', path: '/api/admin/cliq-channels/2', body: { default: true } }])
  assert.match(status(root), /^NOC is the default/)
})

test('Rename edits the name in place: Enter saves a new one, Escape and an unchanged name send nothing', async () => {
  cliq()
  routes['PATCH /api/admin/cliq-channels/2'] = { id: 2 }
  const root = await mount('cliq')
  const key = (input, k) => inAct(() => input.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true })))

  await click(byLabel(root, 'Rename NOC'))
  let input = root.querySelector('input[aria-label="New name for NOC"]')
  assert.equal(input.value, 'NOC')
  await key(input, 'Escape')
  assert.ok(!root.querySelector('.admin-rename'), 'Escape closes it')

  await click(byLabel(root, 'Rename NOC'))
  await key(root.querySelector('.admin-rename'), 'Enter')
  assert.equal(calls.length, 0, 'the same name is not sent')

  await click(byLabel(root, 'Rename NOC'))
  input = root.querySelector('.admin-rename')
  await type(input, 'Network')
  await key(input, 'Enter')
  await settle()
  assert.deepEqual(calls, [{ method: 'PATCH', path: '/api/admin/cliq-channels/2', body: { name: 'Network' } }])
  assert.equal(status(root), 'NOC is now Network.')
})

test("deleting a Cliq target warns first, Keep goes back, and a refused Delete shows the API's reason", async () => {
  cliq()
  const root = await mount('cliq')
  await click(byLabel(root, 'Delete NOC'))
  const group = root.querySelector('.admin-confirm')
  assert.match(group.closest('li').textContent, /Alerts stop going to this channel the moment it is deleted\./)
  assert.ok(document.activeElement === buttonIn(group, 'Keep'))
  await click(buttonIn(group, 'Keep'))
  assert.ok(document.activeElement === byLabel(root, 'Delete NOC'), 'focus back on Delete')
  await click(byLabel(root, 'Delete NOC'))
  await click(buttonIn(root.querySelector('.admin-confirm'), 'Delete'))
  await settle()
  assert.deepEqual(calls, [{ method: 'DELETE', path: '/api/admin/cliq-channels/2', body: null }])
  assert.ok(!root.querySelector('.admin-confirm'), 'the confirm closed')
  assert.match(root.querySelector('.panel-error').textContent, /not found/)
})

test('the Agents tab lists every machine with its status, live, and offers to update or retry', async () => {
  stubbed()
  const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString()
  const machine = (id, name, status, extra = {}) => ({
    id, name, os: 'linux', domain: null, state: 'active', agent_seen: minutesAgo(1),
    version: '2026.09.20', latest: '2026.09.27', requested: false, update: null, behind: [], status, ...extra,
  })
  routes['/api/admin/agents'] = {
    machines: 8,
    spread: 45,
    latest: { linux: { agent: '2026.09.27' } },
    behind: [],
    all: [
      machine(1, 'rolled-back', 'failed', {
        requested: true,
        update: { version: '2026.09.27', status: 'failed', detail: 'did not stay up; the previous version is back', at: minutesAgo(3) },
      }),
      machine(2, 'app-1', 'installing', {
        requested: true,
        update: { version: '2026.09.27', status: 'installing', detail: null, at: minutesAgo(1) },
      }),
      machine(3, 'asked', 'waiting', { requested: true }),
      machine(4, 'collected', 'waiting', { requested: true, version: '2026.11.02.6', offered: minutesAgo(2) }),
      machine(6, 'collected-old', 'waiting', { requested: true, offered: minutesAgo(2) }),
      machine(7, 'db-1', 'behind', { domain: 'corp', state: 'maintenance', version: null }),
      machine(8, 'never', 'unenrolled', { agent_seen: null, requested: true }),
      machine(5, 'done', 'ok', { version: '2026.09.27', update: { version: '2026.09.27', status: 'ok', detail: null, at: minutesAgo(12) } }),
    ],
  }
  const root = await mount('agents')
  const rows = [...root.querySelectorAll('ul[aria-label="Machines with an agent"] li')]
  assert.equal(rows.length, 8)
  assert.match(rows[0].textContent, /rolled-back.*2026\.09\.27 did not stay up; the previous version is back, 3m ago.*Failed/)
  assert.ok(rows[0].classList.contains('admin-row--down'))
  assert.match(rows[1].textContent, /app-1.*installing, started 1m ago.*Installing/)
  assert.ok(rows[1].classList.contains('admin-row--info'))
  assert.match(rows[2].textContent, /update requested, waiting for its next check-in.*Waiting/)
  assert.match(rows[3].textContent, /collected.*offer collected 2m ago, starting within 45 s.*Waiting/)
  assert.match(rows[4].textContent, /collected-old.*offer collected 2m ago, starting within 10 min/)
  assert.match(rows[5].textContent, /db-1.*Linux · corp · maintenance · checked in 1m ago.*agent no version reported → 2026\.09\.27.*Behind/)
  assert.match(rows[6].textContent, /never.*never checked in; install the current package on it once to enrol it.*Not checking in/)
  assert.doesNotMatch(rows[6].textContent, /checked in \d/)
  assert.match(rows[7].textContent, /done.*agent 2026\.09\.27 · updated 12m ago.*Up to date/)
  assert.ok(rows[7].classList.contains('admin-row--up'))
  assert.match(root.textContent, /Up to date1 of 8/)
  assert.match(root.textContent, /Updating now11 failed · 3 waiting/)
  assert.match(root.textContent, /Linux latest2026\.09\.27agent/)
  assert.ok(buttonIn(root, 'Update 1 machine'), 'the machines behind that nobody asked yet')
  assert.ok(buttonIn(root, 'Retry 1 failed'), 'the ones whose update rolled back')
})

test('a confirmed restart posts it', async () => {
  stubbed()
  routes['POST /api/admin/services/api/restart'] = { id: 9 }
  const root = await mount('services')
  await click(byLabel(root, 'Restart api'))
  await click(buttonIn(root.querySelector('.admin-confirm'), 'Restart'))
  await settle()
  assert.deepEqual(calls, [{ method: 'POST', path: '/api/admin/services/api/restart', body: null }])
})

test('a restart under way is listed with who asked, and its button waits', async () => {
  stubbed()
  routes['/api/admin/services'].requests = [{ id: 9, kind: 'restart', target: 'api', by: 'ann', requested_at: new Date().toISOString() }]
  const root = await mount('services')
  assert.equal(byLabel(root, 'Restart api').textContent, 'Restarting…')
  assert.ok(byLabel(root, 'Restart api').disabled)
  assert.match(root.querySelector('ul[aria-label="Restarts asked for"]').textContent, /· ann/)
})

test("the storage tab's actions each post their own request once confirmed", async () => {
  stubbed()
  const root = await mount('storage')
  await click(buttonIn(root, 'Back up now'))
  await settle()
  for (const [open, path] of [
    ['Delete failed runs (1)', '/api/admin/backups/failed/delete'],
    ['Clear build cache', '/api/admin/build-cache/prune'],
  ]) {
    await click(buttonIn(root, open))
    await click(buttonIn(root.querySelector('.admin-confirm'), open === 'Clear build cache' ? 'Clear' : 'Delete'))
    await settle()
    assert.equal(calls.at(-1).path, path)
  }
  const images = Array.from(root.querySelectorAll('button')).find((b) => b.textContent.startsWith('Delete old images'))
  await click(images)
  assert.match(root.querySelector('.admin-confirm').textContent, /Delete 2 old image tags\? The newest 3 releases stay/)
  await click(buttonIn(root.querySelector('.admin-confirm'), 'Delete'))
  await settle()
  const run = root.querySelectorAll('.admin-row-name')[1].textContent
  await click(byLabel(root, `Delete the backup of ${run}`))
  await click(buttonIn(root.querySelector('.admin-confirm'), 'Delete'))
  await settle()
  assert.deepEqual(
    calls.map((c) => c.path),
    [
      '/api/admin/backups',
      '/api/admin/backups/failed/delete',
      '/api/admin/build-cache/prune',
      '/api/admin/images/prune',
      '/api/admin/backups/2026-09-26T023033Z',
    ],
  )
  assert.match(root.querySelector('[role="alert"]').textContent, /not found/, 'the refused delete is shown')
})

test('with the control service down, the storage tab says so and keeps its clean-ups off', async () => {
  stubbed()
  routes['/api/admin/storage'] = { ...routes['/api/admin/storage'], backups: { bytes: 0, runs: [] }, docker: { running: false } }
  const root = await mount('storage')
  assert.match(root.textContent, /The control service is not running/)
  assert.match(root.textContent, /No backups are listed yet/)
  assert.ok(buttonIn(root, 'Clear build cache').disabled)
  assert.ok(buttonIn(root, 'Delete failed runs').disabled)
})

test('the Archives tab lists a download per month', async () => {
  stubbed()
  routes['/api/admin/activity-archives/months'] = [{ month: '2026-09', servers: 2, files: 40, bytes: 2048 }]
  const root = await mount('archives')
  assert.match(root.querySelector('.admin-row').textContent, /September 2026.*2 servers · 40 files/)
  // A button, styled like the rest; pressing it follows the month's link.
  const followed = []
  const click0 = window.HTMLAnchorElement.prototype.click
  window.HTMLAnchorElement.prototype.click = function () {
    followed.push([this.getAttribute('href'), this.getAttribute('download')])
  }
  try {
    await click(buttonIn(root, 'Download'))
  } finally {
    window.HTMLAnchorElement.prototype.click = click0
  }
  assert.deepEqual(followed, [['/api/admin/activity-archives/month/2026-09', 'activity-2026-09.tar']])
})
