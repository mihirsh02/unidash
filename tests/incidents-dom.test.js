// Handling an alert from the dashboard: the rules in src/lib/incidents.js, the
// Active alerts panel's actions and their dialogs, the maintenance panel and
// the fleet card's "In maintenance" tag - rendered into jsdom against a
// stubbed API, with the request shapes checked, since the API they are
// written against (backend/app/incidents.py, maintenance.py) is fixed.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let lib
let am
let ActiveAlertsPanel
let AlertActionDialog
let MaintenancePanel
let FleetOverview
let AuthProvider
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  lib = await import('../src/lib/incidents.js')
  am = await import('../src/lib/alertmanager.js')
  ;({ default: ActiveAlertsPanel } = await import('../src/components/ActiveAlertsPanel.jsx'))
  ;({ default: AlertActionDialog } = await import('../src/components/AlertActionDialog.jsx'))
  ;({ default: MaintenancePanel } = await import('../src/components/MaintenancePanel.jsx'))
  ;({ default: FleetOverview } = await import('../src/components/FleetOverview.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

const settle = () => inAct(() => new Promise((resolve) => setTimeout(resolve, 20)))

async function mount(element) {
  const view = await render(element)
  cleanups.push(view.unmount)
  return view
}

/** Answer fetch from `handler(method, path, body)` -> [status, json]; record every call. */
function api(handler) {
  const before = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    const method = options.method || 'GET'
    const body = options.body ? JSON.parse(options.body) : null
    calls.push({ method, path, body })
    const [status, json] = handler(method, path, body) || [404, { detail: 'not found' }]
    return { ok: status < 400, status, statusText: '', json: async () => json }
  }
  cleanups.push(() => {
    globalThis.fetch = before
  })
  return calls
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

async function submit(form) {
  await inAct(() => {
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await settle()
}

const button = (label, root = document) =>
  Array.from(root.querySelectorAll('button')).find(
    (b) => b.getAttribute('aria-label') === label || b.textContent.trim() === label
  )

const ALERT = {
  fingerprint: 'k1',
  amFingerprint: 'aaaa000000000001',
  name: 'HighMemory',
  severity: 'warning',
  host: 'web-01',
  summary: 'memory at 97%',
  startsAt: Date.now() - 60_000,
  state: 'active',
  labels: { alertname: 'HighMemory', server_id: 's1', server_name: 'web-01', severity: 'warning' },
  acknowledged: null,
  silence: null,
}

// --- The rules ---------------------------------------------------------------

test('a silence is this alert on this server, or this alert everywhere', () => {
  assert.deepEqual(lib.silenceMatchers(ALERT, 'server'), [
    { name: 'alertname', value: 'HighMemory' },
    { name: 'server_id', value: 's1' },
  ])
  assert.deepEqual(lib.silenceMatchers(ALERT, 'everywhere'), [{ name: 'alertname', value: 'HighMemory' }])
  assert.deepEqual(lib.silenceMatchers({ labels: { alertname: 'PrometheusDown' } }, 'server'), [
    { name: 'alertname', value: 'PrometheusDown' },
  ])
  assert.equal(lib.matcherText({ name: 'server_id', value: 'a|b', isRegex: true }), 'server_id=~"a|b"')
})

test('who may handle an alert: a writer, and an admin for one about no server', () => {
  const stack = { labels: { alertname: 'PrometheusDown' } }
  assert.equal(lib.mayHandle(ALERT, { canWrite: true, isAdmin: false }), true)
  assert.equal(lib.mayHandle(stack, { canWrite: true, isAdmin: false }), false)
  assert.equal(lib.mayHandle(stack, { canWrite: true, isAdmin: true }), true)
  assert.equal(lib.mayHandle(ALERT, { canWrite: false, isAdmin: false }), false)
})

test('the row says who acknowledged and who silenced, and until when', () => {
  const now = Date.parse('2026-09-26T12:10:00Z')
  const acked = { ...ALERT, acknowledged: { by: 'mihir', at: '2026-09-26T12:05:00Z', note: null } }
  assert.deepEqual(lib.handledText(acked, now), ['acknowledged by mihir 5m ago'])
  assert.deepEqual(lib.handledText({ ...acked, acknowledged: { at: '2026-09-26T12:05:00Z' } }, now), ['acknowledged 5m ago'])
  const silenced = { ...ALERT, state: 'silenced', silence: { endsAt: '2026-09-26T18:00:00Z', createdBy: 'mihir' } }
  assert.match(lib.handledText(silenced, now)[0], /^silenced until .+ by mihir$/)
  assert.match(lib.handledText({ ...silenced, silence: { endsAt: '2026-09-26T18:00:00Z', maintenance: true } }, now)[0], /^maintenance until /)
  assert.deepEqual(lib.handledText(ALERT, now), [])
})

test('custom lengths are minutes, and nonsense is nothing', () => {
  assert.equal(lib.minutesOf('2', 'hours'), 120)
  assert.equal(lib.minutesOf('1.5', 'days'), 2160)
  assert.equal(lib.minutesOf('45', 'minutes'), 45)
  assert.equal(lib.minutesOf('', 'hours'), null)
  assert.equal(lib.minutesOf('-3', 'hours'), null)
})

test('the maintenance body names one scope, and a zone only for a weekly window', () => {
  const at = new Date('2026-09-27T20:30:00Z')
  assert.deepEqual(lib.maintenanceBody({ serverId: 's1', minutes: 60, reason: ' kernel ' }), {
    server_id: 's1', duration_minutes: 60, recurrence: 'none', reason: 'kernel',
  })
  assert.deepEqual(lib.maintenanceBody({ domainId: 'prod', startAt: at, minutes: 180, weekly: true, reason: 'patching', zone: 'Asia/Kolkata' }), {
    domain_id: 'prod', duration_minutes: 180, recurrence: 'weekly', reason: 'patching',
    starts_at: '2026-09-27T20:30:00.000Z', timezone: 'Asia/Kolkata',
  })
  assert.equal(lib.weeklyText({ weekday: 6, local_time: '23:00', duration_minutes: 180, timezone: 'Mars/Base' }, () => '3h'),
    'every Sunday at 23:00 for 3h (Mars/Base)')
})

test('an acknowledged alert sorts after the unacknowledged ones of its severity, before the silenced', () => {
  const a = (fingerprint, severity, extra = {}) => ({ fingerprint, severity, state: 'active', startsAt: 1, ...extra })
  const sorted = [
    a('warn-acked', 'warning', { acknowledged: { by: 'x' } }),
    a('warn-silenced', 'warning', { state: 'silenced' }),
    a('warn', 'warning'),
    a('crit-acked', 'critical', { acknowledged: { by: 'x' } }),
    a('warn-pending', 'warning', { state: 'pending' }),
  ].sort(am.compareAlerts)
  assert.deepEqual(sorted.map((x) => x.fingerprint), ['crit-acked', 'warn', 'warn-pending', 'warn-acked', 'warn-silenced'])
})

test("Alertmanager's answer brings the fingerprint, the acknowledgement and the silence", () => {
  const rule = { ...ALERT, amFingerprint: undefined, acknowledged: undefined, silence: undefined }
  const held = [{
    fingerprint: 'aaaa000000000001',
    labels: { ...ALERT.labels, cluster: 'x' },
    status: { state: 'suppressed', silencedBy: ['s-1'], inhibitedBy: [] },
    acknowledged: { by: 'mihir', at: '2026-09-26T12:05:00Z' },
    silence: { id: 's-1', endsAt: '2026-09-26T18:00:00Z' },
  }]
  const [merged] = am.withAlertmanagerState([rule], held)
  assert.equal(merged.state, 'silenced')
  assert.equal(merged.amFingerprint, 'aaaa000000000001')
  assert.equal(merged.acknowledged.by, 'mihir')
  assert.equal(merged.silence.id, 's-1')
})

// --- The Active alerts panel ---------------------------------------------------

function panel(alerts, wrap = (x) => x) {
  return mount(wrap(h(ActiveAlertsPanel, { activeAlerts: { alerts, error: null, unreachable: false, at: 1 }, ready: true })))
}

test('a writer gets Acknowledge and Silence on a firing alert', async () => {
  const { container } = await panel([ALERT])
  assert.ok(button('Acknowledge memory at 97%', container))
  assert.ok(button('Silence memory at 97%', container))
})

test('a viewer gets no actions at all', async () => {
  api((method, path) =>
    path === '/api/auth/session'
      ? [200, { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true }]
      : null
  )
  const { container } = await panel([ALERT], (el) => h(AuthProvider, null, el))
  await settle()
  assert.equal(container.querySelectorAll('.fired-action').length, 0)
  assert.equal(container.querySelectorAll('.fired-actions').length, 0)
})

test('acknowledging asks for an optional note, posts it, and says so on the row', async () => {
  const calls = api((method, path, body) =>
    method === 'POST' && path === '/api/alerts/ack'
      ? [201, { acknowledged: [{ fingerprint: body.fingerprint, by: 'alice', at: new Date().toISOString(), note: body.note }] }]
      : null
  )
  const { container } = await panel([ALERT])
  await click(button('Acknowledge memory at 97%', container))
  await settle()
  await settle()
  const dialog = document.querySelector('[role="dialog"]')
  assert.ok(dialog, 'no dialog opened')
  assert.match(dialog.textContent, /Acknowledge alert/)
  await type(dialog.querySelector('input[name="ack-note"]'), 'looking at it')
  await submit(dialog.querySelector('form'))
  const post = calls.find((c) => c.method === 'POST')
  assert.deepEqual(post.body, { fingerprint: 'aaaa000000000001', note: 'looking at it' })
  assert.equal(document.querySelector('[role="dialog"]'), null)
  assert.match(container.querySelector('.fired-meta').textContent, /acknowledged by alice/)
  assert.equal(button('Remove the acknowledgement of memory at 97%', container).getAttribute('aria-pressed'), 'true')
})

test('an acknowledgement is taken back with one press', async () => {
  const calls = api((method) => (method === 'DELETE' ? [204, null] : null))
  const acked = { ...ALERT, acknowledged: { by: 'alice', at: new Date().toISOString() } }
  const { container } = await panel([acked])
  assert.match(container.querySelector('.fired-meta').textContent, /acknowledged by alice/)
  await click(button('Remove the acknowledgement of memory at 97%', container))
  await settle()
  assert.equal(calls[0].path, '/api/alerts/ack/aaaa000000000001')
  assert.doesNotMatch(container.querySelector('.fired-meta').textContent, /acknowledged/)
})

test('a silenced alert says until when and by whom, and offers Unsilence', async () => {
  const calls = api((method) => (method === 'DELETE' ? [204, null] : null))
  const silenced = { ...ALERT, state: 'silenced', silence: { id: 's-1', endsAt: '2099-01-01T18:00:00Z', createdBy: 'mihir' } }
  const { container } = await panel([silenced])
  assert.match(container.querySelector('.fired-meta').textContent, /silenced until .* by mihir/)
  assert.ok(!button('Silence memory at 97%', container))
  await click(button('Unsilence memory at 97%', container))
  await settle()
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [['DELETE', '/api/alerts/silence/s-1']])
  assert.equal(container.querySelector('.fired-title .finding-tag'), null, 'still tagged silenced')
})

test('a maintenance silence is lifted from the window, not the row', async () => {
  const held = { ...ALERT, state: 'silenced', silence: { id: 's-2', endsAt: '2099-01-01T18:00:00Z', maintenance: true } }
  const { container } = await panel([held])
  assert.ok(!button('Unsilence memory at 97%', container))
  assert.match(container.querySelector('.fired-meta').textContent, /maintenance until/)
})

test('a refused action says why', async () => {
  api(() => [403, { detail: 'This account may not acknowledge alerts for a server outside its domains' }])
  const acked = { ...ALERT, acknowledged: { by: 'alice', at: new Date().toISOString() } }
  const { container } = await panel([acked])
  await click(button('Remove the acknowledgement of memory at 97%', container))
  await settle()
  assert.match(container.querySelector('.fired-action-error').textContent, /outside its domains/)
})

// --- The Silence dialog ----------------------------------------------------------

test('the Silence dialog shows its matchers, needs a reason, and sends the duration', async () => {
  const calls = api((method, path, body) =>
    method === 'POST' && path === '/api/alerts/silence' ? [201, { id: 'new-1', endsAt: '2099-01-01T00:00:00Z', echo: body }] : null
  )
  let done = null
  await mount(h(AlertActionDialog, { kind: 'silence', alert: ALERT, onClose: () => {}, onDone: (p) => (done = p) }))
  const dialog = document.querySelector('[role="dialog"]')
  const codes = Array.from(dialog.querySelectorAll('.alert-action-matchers code')).map((c) => c.textContent)
  assert.deepEqual(codes, ['alertname="HighMemory"', 'server_id="s1"'])
  const go = button('Silence', dialog)
  assert.equal(go.disabled, true, 'a silence without a reason')
  // The admin's other choice: this alert everywhere.
  await click(dialog.querySelector('input[value="everywhere"]'))
  assert.deepEqual(Array.from(dialog.querySelectorAll('.alert-action-matchers code')).map((c) => c.textContent), ['alertname="HighMemory"'])
  await click(dialog.querySelector('input[value="server"]'))
  await choose(dialog.querySelector('select[name="silence-duration"]'), 'custom')
  await type(dialog.querySelector('input[name="silence-amount"]'), '10')
  await choose(dialog.querySelector('select[name="silence-unit"]'), 'minutes')
  assert.match(dialog.textContent, /from 15 minutes to 30 days/)
  await type(dialog.querySelector('input[name="silence-amount"]'), '3')
  await choose(dialog.querySelector('select[name="silence-unit"]'), 'hours')
  await type(dialog.querySelector('input[name="silence-reason"]'), 'deploying')
  await submit(dialog.querySelector('form'))
  const post = calls.find((c) => c.method === 'POST')
  assert.deepEqual(post.body, {
    matchers: [{ name: 'alertname', value: 'HighMemory' }, { name: 'server_id', value: 's1' }],
    duration_minutes: 180,
    comment: 'deploying',
  })
  assert.equal(done.state, 'silenced')
  assert.equal(done.silence.id, 'new-1')
})

test('a domain moderator is not offered "everywhere"', async () => {
  api((method, path) =>
    path === '/api/auth/session'
      ? [200, { authenticated: true, user: 'dora', role: 'domain_admin', is_admin: false, can_write: true, is_domain_admin: true, auth_required: true }]
      : null
  )
  await mount(h(AuthProvider, null, h(AlertActionDialog, { kind: 'silence', alert: ALERT, onClose: () => {}, onDone: () => {} })))
  await settle()
  const dialog = document.querySelector('[role="dialog"]')
  assert.equal(dialog.querySelector('input[value="everywhere"]'), null)
  assert.equal(dialog.querySelectorAll('.alert-action-matchers code').length, 2)
})

// --- Maintenance ------------------------------------------------------------------

const WINDOWS = [
  {
    id: 'w1', server_id: 's1', domain_id: null, recurrence: 'none', reason: 'kernel update', created_by: 'alice',
    starts_at: '2026-09-26T10:00:00+00:00', ends_at: '2099-01-01T12:00:00+00:00', state: 'active',
    current: { starts_at: '2026-09-26T10:00:00+00:00', ends_at: '2099-01-01T12:00:00+00:00' }, next: null,
  },
  {
    id: 'w2', server_id: null, domain_id: 'prod', recurrence: 'weekly', weekday: 6, local_time: '23:00',
    duration_minutes: 180, timezone: 'UTC', reason: 'patch night', created_by: 'alice',
    starts_at: '2026-09-27T23:00:00+00:00', ends_at: null, state: 'upcoming', current: null,
    next: { starts_at: '2099-01-04T23:00:00+00:00', ends_at: '2099-01-05T02:00:00+00:00' },
  },
]

function maintenanceApi() {
  let windows = WINDOWS.map((w) => ({ ...w }))
  return api((method, path, body) => {
    if (method === 'GET' && path.startsWith('/api/maintenance')) return [200, windows]
    if (method === 'POST' && path === '/api/maintenance') {
      const made = { ...body, id: 'w9', state: 'active', created_by: 'alice', current: { starts_at: 'x', ends_at: '2099-01-01T00:00:00Z' }, next: null, starts_at: 'x', ends_at: '2099-01-01T00:00:00Z' }
      windows = [...windows, made]
      return [201, made]
    }
    const m = path.match(/^\/api\/maintenance\/(\w+)$/)
    if (m && method === 'PATCH') {
      windows = windows.filter((w) => w.id !== m[1])
      return [200, {}]
    }
    if (m && method === 'DELETE') {
      windows = windows.filter((w) => w.id !== m[1])
      return [204, null]
    }
    return null
  })
}

test('the maintenance panel lists open and planned windows, the domain one marked', async () => {
  const calls = maintenanceApi()
  await mount(h(MaintenancePanel, { serverId: 's1', scopeName: 'web-01', canEdit: true, now: Date.now() }))
  await settle()
  assert.equal(calls[0].path, '/api/maintenance?server_id=s1')
  const rows = Array.from(document.querySelectorAll('.maint-row'))
  assert.equal(rows.length, 2)
  assert.match(rows[0].textContent, /Open.*kernel update.*Now, until/)
  assert.match(rows[1].textContent, /Planned.*patch night.*every Sunday at 23:00 for 3h.*whole domain/)
  // The domain's window is changed from the Domains dialog, not here.
  assert.ok(button('End now', rows[0]))
  assert.equal(rows[1].querySelector('button'), null)
})

test('planning a window posts its scope, length, repeat and reason', async () => {
  const calls = maintenanceApi()
  let changed = 0
  await mount(h(MaintenancePanel, { serverId: 's1', scopeName: 'web-01', canEdit: true, now: Date.now(), onChanged: () => changed++ }))
  await settle()
  const form = document.querySelector('.maint-form')
  const go = button('Plan window', form)
  assert.equal(go.disabled, true)
  await choose(form.querySelector('select[name="maintenance-duration"]'), '240')
  await click(form.querySelector('input[name="maintenance-weekly"]'))
  await type(form.querySelector('input[name="maintenance-reason"]'), 'disk swap')
  await submit(form)
  const post = calls.find((c) => c.method === 'POST')
  assert.equal(post.body.server_id, 's1')
  assert.equal(post.body.duration_minutes, 240)
  assert.equal(post.body.recurrence, 'weekly')
  assert.equal(post.body.reason, 'disk swap')
  assert.ok(post.body.timezone, 'a weekly window carries the browser zone')
  assert.equal('starts_at' in post.body, false, 'starting now sends no start')
  assert.equal(changed, 1)
  assert.equal(document.querySelectorAll('.maint-row').length, 3)
})

test('ending a window early is a PATCH to now', async () => {
  const calls = maintenanceApi()
  await mount(h(MaintenancePanel, { serverId: 's1', scopeName: 'web-01', canEdit: true, now: Date.now() }))
  await settle()
  await click(button('End now', document.querySelector('.maint-row')))
  await settle()
  const patch = calls.find((c) => c.method === 'PATCH')
  assert.equal(patch.path, '/api/maintenance/w1')
  assert.ok(Math.abs(Date.parse(patch.body.ends_at) - Date.now()) < 5000)
})

test('someone who may not change them sees the list and no form', async () => {
  maintenanceApi()
  await mount(h(MaintenancePanel, { serverId: 's1', scopeName: 'web-01', canEdit: false, now: Date.now() }))
  await settle()
  assert.equal(document.querySelectorAll('.maint-row').length, 2)
  assert.equal(document.querySelector('.maint-form'), null)
  assert.equal(document.querySelectorAll('.maint-row button').length, 0)
})

test('a domain panel lists only the domain\'s windows', async () => {
  const calls = maintenanceApi()
  await mount(h(MaintenancePanel, { domainId: 'prod', scopeName: 'every server in prod', canEdit: true, now: Date.now() }))
  await settle()
  assert.equal(calls[0].path, '/api/maintenance?domain_id=prod')
  const rows = Array.from(document.querySelectorAll('.maint-row'))
  assert.equal(rows.length, 1)
  assert.ok(button('Cancel the window: patch night', rows[0]))
})

// --- The fleet card ----------------------------------------------------------------

test('a server in maintenance carries the tag, quiet like a parked one', async () => {
  api(() => null)
  const server = {
    id: 's1', name: 'web-01', status: 'up', state: 'active', targets: [], os: 'linux',
    in_maintenance: { until: '2099-01-01T12:00:00Z', reason: 'kernel update' },
  }
  const other = { id: 's2', name: 'web-02', status: 'up', state: 'active', targets: [], os: 'linux' }
  const { container } = await mount(
    h(FleetOverview, {
      fleet: [server, other], live: [server, other], visible: [server, other],
      summary: { total: 2, up: 2, down: 0, unknown: 0, inactive: 0, pending: 0, archived: 0, trashed: 0 },
      loading: false, error: null, answeredAt: 1, onOpenServer: () => {}, groupBy: 'none',
      groups: [{ key: 'all', label: null, servers: [server, other] }],
      statusFilter: 'all', onStatusFilter: () => {}, onClearFilters: () => {},
    })
  )
  const cards = Array.from(container.querySelectorAll('.server-card'))
  const card = cards.find((c) => c.textContent.includes('web-01'))
  assert.ok(card.className.includes('card-inactive'))
  const tag = card.querySelector('.status-maintenance')
  assert.equal(tag.textContent.trim(), 'In maintenance')
  assert.match(tag.getAttribute('title'), /kernel update/)
  const plain = cards.find((c) => c.textContent.includes('web-02'))
  assert.equal(plain.querySelector('.status-maintenance'), null)
})
