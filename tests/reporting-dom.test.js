// The reporting pieces rendered into jsdom: the server page's Availability
// strip and Top processes chart, the fleet's Availability view, the
// overviews' action ball - Export data (signed in only), and the Weekly
// digest and Monthly report sent to Cliq now (DigestAction) - and the
// Availability view's Monthly report download (signed in only).
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let AvailabilityPanel
let AvailabilityView
let TopProcessesPanel
let FleetToolbar
let FleetActions
let DigestAction
let sendDigest
let sendMonthlyReport
let AuthProvider
let RefreshProvider
const cleanups = []
let requests = []

const WEEK = 20160
const NOW = Math.floor(Date.now() / 1000)

before(async () => {
  installDom()
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 })
  ;({ createElement: h } = await import('react'))
  ;({ default: AvailabilityPanel } = await import('../src/components/AvailabilityPanel.jsx'))
  ;({ default: AvailabilityView } = await import('../src/components/AvailabilityView.jsx'))
  ;({ default: TopProcessesPanel } = await import('../src/components/TopProcessesPanel.jsx'))
  ;({ default: FleetToolbar } = await import('../src/components/FleetToolbar.jsx'))
  ;({ default: FleetActions } = await import('../src/components/FleetActions.jsx'))
  ;({ default: DigestAction } = await import('../src/components/DigestAction.jsx'))
  ;({ sendDigest, sendMonthlyReport } = await import('../src/lib/diagnostics.js'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  requests = []
  document.body.innerHTML = ''
})

const vector = (rows) => ({ status: 'success', data: { resultType: 'vector', result: rows.map(([m, v]) => ({ metric: m, value: [NOW, String(v)] })) } })

/** The API: availability for two machines, a session as given, the digest as given. */
function serve({ session = null, digest = { delivered: true, status: 200 } } = {}) {
  const before = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '').split('?')[0]
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path, method: init.method || 'GET', body })
    if (path === '/api/prom/batch') {
      const out = {}
      for (const [k, q] of Object.entries(body.queries || {})) {
        const one = q.match(/server_id="([^"]+)"/)?.[1]
        const rows = [
          [{ server_id: 'a' }, k.endsWith('_samples') ? WEEK : WEEK - 120],
          [{ server_id: 'b' }, WEEK],
        ].filter(([m]) => !one || m.server_id === one)
        out[k] = vector(rows)
      }
      return { ok: true, status: 200, json: async () => out }
    }
    if (path === '/api/auth/session' && session) return { ok: true, status: 200, json: async () => session }
    if (path === '/api/digest/send' || path === '/api/reports/monthly/send') {
      return digest instanceof Error
        ? { ok: false, status: 502, statusText: 'Bad Gateway', json: async () => ({ detail: digest.message }) }
        : { ok: true, status: 200, json: async () => digest }
    }
    return { ok: false, status: 404, json: async () => ({ detail: 'not found' }) }
  }
  cleanups.push(() => {
    globalThis.fetch = before
  })
}

async function mount(element) {
  const view = await render(h(RefreshProvider, { refreshMs: 0 }, element))
  cleanups.push(view.unmount)
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 30)))
  return view
}

const button = (root, text) => Array.from(root.querySelectorAll('button')).find((b) => b.textContent.trim().startsWith(text))

test('the server page says how much of the week and the month the machine answered', async () => {
  serve()
  const { container } = await mount(h(AvailabilityPanel, { server: { id: 'a', name: 'web-01' } }))
  const figures = Array.from(container.querySelectorAll('.availability-figure'))
  assert.equal(figures.length, 2, 'a 7-day and a 30-day figure, and no 90-day one')
  assert.match(figures[0].textContent, /7 days99\.4%down 1h/)
  assert.ok(figures[0].classList.contains('is-warn'), 'amber: under 99.9, over 99')
  // Asked about this machine alone.
  const asked = requests.find((r) => r.path === '/api/prom/batch')
  assert.ok(Object.values(asked.body.queries).every((q) => q.includes('server_id="a"')))
  assert.match(container.textContent, /Inactive time/)
})

test('the fleet view rolls machines up per domain, worst first, and opens a server', async () => {
  serve()
  const opened = []
  const servers = [
    { id: 'b', name: 'mail', domain: 'd1', state: 'active' },
    { id: 'a', name: 'web', domain: 'd1', state: 'active' },
    { id: 'c', name: 'spare', domain: null, state: 'inactive' },
  ]
  const { container } = await mount(
    h(AvailabilityView, { servers, domains: [{ id: 'd1', name: 'Apps' }], onOpenServer: (id) => opened.push(id), onBack() {} })
  )
  const groups = Array.from(container.querySelectorAll('.availability-domain th')).map((th) => th.firstChild.textContent)
  assert.deepEqual(groups, ['Apps', 'No domain'])
  const names = Array.from(container.querySelectorAll('tbody tr:not(.availability-domain) th .link-btn')).map((b) => b.textContent)
  assert.deepEqual(names, ['web', 'mail', 'spare'])
  assert.match(container.textContent, /Inactive · not counted/)
  // The fleet's own figure: two weeks recorded, one hour down.
  assert.match(container.querySelector('.availability-fleet').textContent, /Fleet, 7 days99\.7%down in all 1h/)
  await click(button(container, 'web'))
  assert.deepEqual(opened, ['a'])
})

function range(names, unit = 1) {
  return {
    data: names.map((name, i) => ({ metric: { groupname: name }, points: [{ t: 1_700_000_000_000, v: (i + 1) * unit }, { t: 1_700_000_060_000, v: (i + 2) * unit }] })),
    loading: false,
    error: null,
    window: { start: 1_700_000_000, end: 1_700_000_060, step: 60 },
  }
}

test('top processes: one line per group, heaviest first in the legend, CPU or memory', async () => {
  const groups = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
  const { container } = await mount(
    h(TopProcessesPanel, {
      readings: { cpu: range(groups), memory: range(['java', 'postgres'], 1024 ** 3) },
      title: 'Top processes',
      usageKey: 'groupname',
    })
  )
  const legend = () => Array.from(container.querySelectorAll('.chart-legend-item')).map((i) => i.textContent)
  assert.deepEqual(legend(), ['h', 'g', 'f', 'e', 'd', 'c', 'b', 'a'])
  // Eight colours for eight lines.
  const colours = new Set(Array.from(container.querySelectorAll('.chart-line')).map((l) => l.getAttribute('stroke')))
  assert.equal(colours.size, 8)
  assert.match(container.textContent, /CPU is a share of one core/)
  await click(button(container, 'Memory'))
  assert.deepEqual(legend(), ['postgres', 'java'])
  assert.equal(button(container, 'Memory').getAttribute('aria-pressed'), 'true')
  assert.match(container.textContent, /resident set/)
})

test('top processes: the CPU/Memory switch sits by the title, leaving the corner to Separate', async () => {
  // The chart's Separate button is absolutely placed in the panel's top-right
  // corner; with the switch at the right end of the head the two overlapped.
  const { container } = await mount(
    h(TopProcessesPanel, {
      readings: { cpu: range(['a', 'b']), memory: range(['a', 'b'], 1024 ** 3) },
      title: 'Top services',
      usageKey: 'groupname',
    })
  )
  const panel = container.querySelector('.top-processes')
  assert.ok(panel.querySelector('.panel-title .top-processes-toggle'), 'inside the title group')
  assert.ok(panel.querySelector(':scope > .ud-separate-btn'), 'Separate keeps its corner')
})

test('top processes is left out for a host that reports none', async () => {
  const none = { data: [], loading: false, error: null, window: null }
  const { container } = await mount(h(TopProcessesPanel, { readings: { cpu: none, memory: none }, title: 'Top processes', usageKey: 'groupname' }))
  assert.equal(container.querySelector('.top-processes'), null)
})

const TOOLBAR = {
  search: '', onSearchChange() {}, sortBy: 'status', onSortChange() {},
  unhealthyOnly: false, onUnhealthyToggle() {}, domains: [{ id: 'd1', name: 'Apps' }], domainFilter: 'all',
  onDomainFilter() {}, onManageDomains() {},
}
const FLEET = [{ id: 'a', name: 'web', domain: 'd1' }, { id: 'b', name: 'mail', domain: null }]
const DOMAINS = [{ id: 'd1', name: 'Apps' }]

test('the overview ball offers Export data to a signed-in reader, for the domain picked, and nothing to send', async () => {
  serve()
  await mount(h(FleetActions, { fleet: FLEET, domains: DOMAINS, domainFilter: 'd1', authenticated: true, canSend: false }))
  // The dock is rendered into <body>, beside the test's container.
  const ball = document.querySelector('.actions-ball')
  assert.equal(ball.getAttribute('aria-label'), 'Fleet actions')
  await click(ball)
  const exportButton = button(document.querySelector('.actions-panel'), 'Export data')
  assert.ok(exportButton, 'no Export data for a signed-in viewer')
  assert.match(exportButton.title, /^Download 1 server \(apps\)/)
  assert.equal(button(document.querySelector('.actions-panel'), 'Weekly digest'), undefined, 'a viewer cannot send')
})

test("a Super Admin's ball also sends the digest and the monthly report", async () => {
  serve()
  await mount(h(FleetActions, { fleet: FLEET, domains: DOMAINS, domainFilter: 'all', network: true, authenticated: true, canSend: true }))
  assert.equal(document.querySelector('.actions-ball').getAttribute('aria-label'), 'Network actions')
  const panel = document.querySelector('.actions-panel')
  assert.ok(button(panel, 'Weekly digest') && button(panel, 'Monthly report'))
  await click(button(panel, 'Weekly digest'))
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 10)))
  assert.deepEqual(requests.filter((r) => r.path === '/api/digest/send').map((r) => r.method), ['POST'])
})

test('a signed-out wall gets no ball, and the toolbar has no Export data at all', async () => {
  serve({ session: { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true } })
  await mount(h(FleetActions, { fleet: FLEET, domains: DOMAINS, domainFilter: 'all', authenticated: false, canSend: false }))
  assert.equal(document.querySelector('.actions-ball'), null)
  const { container } = await mount(h(AuthProvider, null, h(FleetToolbar, TOOLBAR)))
  assert.equal(button(container, 'Export data'), undefined, 'it moved to the ball')
})

test('Send weekly digest now posts once and says what happened', async () => {
  serve()
  const { container } = await mount(h(DigestAction, { label: 'Weekly digest', send: sendDigest }))
  await click(button(container, 'Weekly digest'))
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 10)))
  const posts = requests.filter((r) => r.path === '/api/digest/send')
  assert.deepEqual(posts.map((r) => r.method), ['POST'])
  assert.match(container.querySelector('.digest-action-note').textContent, /Sent to Cliq/)
})

test('a digest the API only logged, or could not send, is said as such', async () => {
  serve({ digest: { delivered: false, reason: 'no-url' } })
  let view = await mount(h(DigestAction, { label: 'Send weekly digest now', send: sendDigest }))
  await click(button(view.container, 'Send weekly digest now'))
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 10)))
  assert.match(view.container.textContent, /no Cliq webhook is configured/)
  while (cleanups.length) await cleanups.pop()()

  serve({ digest: new Error('Cliq delivery failed: no route') })
  view = await mount(h(DigestAction, { label: 'Send weekly digest now', send: sendDigest }))
  await click(button(view.container, 'Send weekly digest now'))
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 10)))
  const note = view.container.querySelector('.digest-action-note')
  assert.match(note.textContent, /no route/)
  assert.ok(note.classList.contains('text-crit'))
})

const SIGNED_IN = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true }
const VIEW = { servers: [{ id: 'a', name: 'web', domain: 'd1', state: 'active' }], domains: [{ id: 'd1', name: 'Apps' }], onBack() {} }

test('the Availability view offers a monthly report to a signed-in reader, last month by default', async () => {
  serve({ session: SIGNED_IN })
  const { container } = await mount(h(AuthProvider, null, h(AvailabilityView, VIEW)))
  const picker = container.querySelector('.availability-monthly input[type="month"]')
  assert.ok(picker, 'no month picker')
  const last = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1)
  assert.equal(picker.value, `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, '0')}`)
  const download = button(container, 'Monthly report')
  assert.equal(download.dataset.command, 'monthly-report', 'the palette presses it by name')
  assert.match(download.title, /as an Excel workbook/)
  // Nothing is asked until it is pressed.
  assert.ok(!requests.some((r) => r.path.startsWith('/api/reports/')))
})

test('a signed-out wall gets no monthly report', async () => {
  serve({ session: { authenticated: false, user: null, auth_required: true } })
  const { container } = await mount(h(AuthProvider, null, h(AvailabilityView, VIEW)))
  assert.equal(container.querySelector('.availability-monthly'), null)
})

test('Send monthly report now posts to its own route', async () => {
  serve()
  const { container } = await mount(h(DigestAction, { label: 'Send monthly report now', send: sendMonthlyReport }))
  await click(button(container, 'Send monthly report now'))
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 10)))
  assert.deepEqual(requests.filter((r) => r.method === 'POST').map((r) => r.path), ['/api/reports/monthly/send'])
  assert.match(container.querySelector('.digest-action-note').textContent, /Sent to Cliq/)
})
