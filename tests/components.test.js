// Components rendered by React into jsdom: what a person would see, for the
// states that are easy to get wrong and hard to reach by hand - a panel that
// throws, an inventory that never answered, a viewer's version of a message
// written for an administrator, the count on the admin's config badge.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let PanelBoundary
let FleetOverview
let StackPanel
let AuthProvider
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  ;({ default: PanelBoundary } = await import('../src/components/PanelBoundary.jsx'))
  ;({ default: FleetOverview } = await import('../src/components/FleetOverview.jsx'))
  ;({ default: StackPanel } = await import('../src/components/StackPanel.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

async function mount(element) {
  const view = await render(element)
  cleanups.push(view.unmount)
  return view
}

/** React reports every caught render error on the console; keep the output clean. */
function quietly() {
  const before = console.error
  console.error = () => {}
  cleanups.push(() => {
    console.error = before
  })
}

/** Answer fetch by path. Anything not listed is a 404. */
function serve(routes) {
  const before = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '').split('?')[0]
    seen.push(path)
    const body = routes[path]
    return {
      ok: body !== undefined,
      status: body !== undefined ? 200 : 404,
      statusText: body !== undefined ? 'OK' : 'Not Found',
      json: async () => body ?? { detail: 'not found' },
    }
  }
  cleanups.push(() => {
    globalThis.fetch = before
  })
  return seen
}

/** Let pending fetches and the renders they cause finish. */
const settle = () => inAct(() => new Promise((resolve) => setTimeout(resolve, 20)))

// --- PanelBoundary ----------------------------------------------------------

function Bomb({ error }) {
  if (error) throw error
  return h('p', { className: 'fine' }, 'drawn')
}

test('PanelBoundary adds nothing around a panel that draws', async () => {
  const { container } = await mount(h(PanelBoundary, { title: 'Temperatures' }, h(Bomb)))
  // No wrapper: the board's layout sees the panel itself.
  assert.equal(container.innerHTML, '<p class="fine">drawn</p>')
})

test('PanelBoundary keeps a failure to its own panel and says what happened', async () => {
  quietly()
  const { container } = await mount(
    h('div', null, [
      h(PanelBoundary, { key: 'a', title: 'Temperatures' }, h(Bomb, { error: new Error('no sensor') })),
      h(PanelBoundary, { key: 'b', title: 'Services' }, h(Bomb)),
    ])
  )
  const crashed = container.querySelector('.panel-crashed')
  assert.equal(crashed.getAttribute('role'), 'alert')
  assert.equal(crashed.querySelector('.panel-title').textContent, 'Temperatures')
  assert.match(crashed.textContent, /\(no sensor\)/)
  // The neighbour is untouched.
  assert.equal(container.querySelector('.fine').textContent, 'drawn')
})

test('PanelBoundary tries again on its button, and on a new resetKey', async () => {
  quietly()
  let error = new Error('once')
  function Flaky() {
    if (error) throw error
    return h('p', { className: 'fine' }, 'recovered')
  }
  const view = await mount(h(PanelBoundary, { title: 'Chart', resetKey: 'a' }, h(Flaky)))
  assert.ok(view.container.querySelector('.panel-crashed'))
  error = null
  await click(view.container.querySelector('.panel-crashed button'))
  assert.equal(view.container.querySelector('.fine').textContent, 'recovered')

  error = new Error('again')
  await view.rerender(h(PanelBoundary, { title: 'Chart', resetKey: 'a' }, h(Flaky, { n: 2 })))
  assert.ok(view.container.querySelector('.panel-crashed'))
  error = null
  await view.rerender(h(PanelBoundary, { title: 'Chart', resetKey: 'b' }, h(Flaky, { n: 3 })))
  assert.equal(view.container.querySelector('.fine').textContent, 'recovered')
})

test('PanelBoundary passes a stale chunk on to the root boundary', async () => {
  quietly()
  const { Component } = await import('react')
  const reached = []
  class Root extends Component {
    state = { error: null }
    static getDerivedStateFromError(error) {
      return { error }
    }
    componentDidCatch(error) {
      reached.push(error.message)
    }
    render() {
      return this.state.error ? h('p', { className: 'root-caught' }, 'reloading') : this.props.children
    }
  }
  const stale = new TypeError('Failed to fetch dynamically imported module: /assets/ServerDetail-abc.js')
  const { container } = await mount(h(Root, null, h(PanelBoundary, { title: 'Chart' }, h(Bomb, { error: stale }))))
  assert.ok(container.querySelector('.panel-crashed') === null, 'the panel kept a redeploy to itself')
  assert.ok(container.querySelector('.root-caught'))
  assert.deepEqual(reached, [stale.message])
})

// --- FleetOverview's empty states ------------------------------------------

const SUMMARY = { up: 0, down: 0, unknown: 0, inactive: 0, pending: 0 }

function fleetProps(overrides) {
  return {
    fleet: [],
    live: [],
    summary: SUMMARY,
    visible: [],
    loading: false,
    error: null,
    answeredAt: 1,
    onOpenServer: () => {},
    groupBy: 'none',
    groups: [],
    statusFilter: 'all',
    onStatusFilter: () => {},
    onClearFilters: () => {},
    ...overrides,
  }
}

test('FleetOverview does not call an inventory that never answered empty', async () => {
  const { container } = await mount(h(FleetOverview, fleetProps({ error: 'Cannot reach the UniDash API', answeredAt: null })))
  assert.match(container.querySelector('h2').textContent, /Can.t load the servers/)
  assert.equal(container.querySelector('.empty-state').getAttribute('role'), 'status')
  assert.doesNotMatch(container.textContent, /No servers yet/)
})

test('FleetOverview points an administrator at Add server when there are none', async () => {
  const { container } = await mount(h(FleetOverview, fleetProps()))
  assert.equal(container.querySelector('h2').textContent, 'No servers yet')
  assert.match(container.textContent, /Add server/)
})

test('FleetOverview tells a viewer why their list is empty, without the button they lack', async () => {
  serve({
    '/api/auth/session': {
      authenticated: true,
      user: 'vera',
      role: 'viewer',
      is_admin: false,
      can_write: false,
      auth_required: true,
    },
  })
  const { container } = await mount(h(AuthProvider, null, h(FleetOverview, fleetProps())))
  await settle()
  assert.equal(container.querySelector('h2').textContent, 'No servers yet')
  assert.match(container.textContent, /None of the domains you can see/)
  assert.doesNotMatch(container.textContent, /Add server/)
})

test('FleetOverview says a filter matched nothing, and offers the way out', async () => {
  let cleared = 0
  const server = { id: 's1', name: 'web', status: 'up', state: 'active', targets: [] }
  const { container } = await mount(
    h(FleetOverview, fleetProps({ fleet: [server], live: [server], onClearFilters: () => cleared++ }))
  )
  assert.match(container.querySelector('.panel-empty').textContent, /No servers match this filter/)
  await click(container.querySelector('.panel-empty button'))
  assert.equal(cleared, 1)
})

test('FleetOverview says an empty trash is empty, not that a filter failed', async () => {
  const server = { id: 's1', name: 'web', status: 'up', state: 'active', targets: [] }
  const { container } = await mount(
    h(FleetOverview, fleetProps({ fleet: [server], live: [server], statusFilter: 'trashed' }))
  )
  const empty = container.querySelector('.panel-empty')
  assert.match(empty.textContent, /Nothing here\./)
  assert.equal(empty.querySelector('button').textContent, 'Back to the fleet')
})

// --- The Monitoring stack tab's configuration block -------------------------

const configBlock = (container) => container.querySelector('.stack-config')

test('The stack panel lists configuration problems, counting errors and warnings but not info', async () => {
  serve({
    '/api/config': {
      problems: [
        { level: 'error', name: 'UNIDASH_SECRET_KEY', message: 'is not set' },
        { level: 'warning', name: 'UNIDASH_RATE_LIMIT', message: 'is off' },
        { level: 'info', name: 'DOCKER', message: 'running in Docker' },
      ],
    },
  })
  const { container } = await mount(h(StackPanel))
  await settle()
  const block = configBlock(container)
  // Info is not a problem, and is not listed.
  assert.equal(block.querySelector('.stack-service-state').textContent, '2 problems')
  assert.ok(block.querySelector('.stack-service-state').classList.contains('text-crit'))
  assert.equal(block.querySelectorAll('li').length, 2)
})

test('The stack panel shows warnings alone in the warning colour, and no block when all is well', async () => {
  serve({ '/api/config': { problems: [{ level: 'warning', name: 'TZ', message: 'is not set' }] } })
  const first = await mount(h(StackPanel))
  await settle()
  assert.ok(configBlock(first.container).querySelector('.stack-service-state').classList.contains('text-warn'))
  assert.equal(configBlock(first.container).querySelector('.stack-service-state').textContent, '1 problem')

  serve({ '/api/config': { problems: [{ level: 'info', name: 'X', message: 'fine' }] } })
  const second = await mount(h(StackPanel))
  await settle()
  assert.ok(configBlock(second.container) === null, 'a block with nothing to say')
})

test('The stack panel never asks a viewer about the configuration', async () => {
  const seen = serve({
    '/api/auth/session': { authenticated: true, user: 'vera', is_admin: false, can_write: false, auth_required: true },
    '/api/config': { problems: [{ level: 'error', name: 'X', message: 'secret' }] },
  })
  const { container } = await mount(h(AuthProvider, null, h(StackPanel)))
  await settle()
  assert.ok(configBlock(container) === null, 'a viewer was shown the configuration')
  assert.ok(!seen.includes('/api/config'))
})

// --- The Monitoring stack tab's layout picker --------------------------------

test('The stack layout picker lives in the panel heading and sets its layout through React', async () => {
  serve({ '/api/config': { problems: [] } })
  const { container } = await mount(h(StackPanel))
  await settle()
  const pop = container.querySelector('.stack-board')
  assert.ok(pop, 'the panel drew')
  // Rendered by StackPanel itself, at the end of the heading, rather than
  // patched in from outside the app.
  assert.ok(pop.querySelector('.stack-title .ud-stack-views-btn'), 'the picker is in the heading')
  const before = pop.getAttribute('data-ud-stack-view')
  assert.ok(before, 'the board carries its layout')

  await click(pop.querySelector('.ud-stack-views-btn'))
  const table = [...pop.querySelectorAll('[role="menuitemradio"]')].find((b) => /table/i.test(b.textContent))
  await click(table)
  assert.equal(container.querySelector('.stack-board').getAttribute('data-ud-stack-view'), 'table')
  assert.ok(!container.querySelector('.ud-stack-views-menu'), 'the menu closes on a choice')
  const stored = Object.keys(localStorage).filter((k) => k.endsWith('stackview')).map((k) => localStorage.getItem(k))
  assert.ok(stored.some((v) => v.includes('table')), 'the choice is remembered')
})

// --- The Monitoring stack tab's Backups block ---------------------------------

/** The value of the tab's row labelled `label`, or null when there is none. */
function rowValue(pop, label) {
  const row = [...pop.querySelectorAll('.stack-row')].find((r) => r.querySelector('.stack-label')?.textContent === label)
  return row ? row.querySelector('.stack-value') : null
}

async function openBackups(jobs) {
  const now = Math.floor(Date.now() / 1000)
  serve({
    '/api/config': { problems: [] },
    '/api/health': { version: 'test', database: { reachable: true, latency_ms: 2 } },
    '/api/backups': { configured: true, present: true, started: now - 86400, heartbeat: now - 30, jobs: jobs(now), downtime: null },
  })
  const { container } = await mount(h(StackPanel))
  await settle()
  await settle()
  return container.querySelector('.stack-board')
}

test('The Backups block says when the monthly rehearsal failed, and why', async () => {
  const pop = await openBackups((now) => ({
    backup: { last_success: now - 3600, last_exit_code: 0 },
    rehearsal: {
      last_success: now - 40 * 86400,
      last_failure: now - 7200,
      last_exit_code: 1,
      last_reason: 'the API reads accounts [alice], the dump holds [alice, bob]',
    },
  }))
  const value = rowValue(pop, 'Restore rehearsal')
  assert.match(value.textContent, /^FAILED /)
  assert.ok(value.classList.contains('text-crit'))
  assert.equal(rowValue(pop, 'Rehearsal failure').textContent, 'the API reads accounts [alice], the dump holds [alice, bob]')
})

test('The Backups block shows a passed rehearsal quietly, and one never run as such', async () => {
  const passed = await openBackups((now) => ({
    backup: { last_success: now - 3600, last_exit_code: 0 },
    rehearsal: { last_success: now - 86400, last_failure: now - 40 * 86400, last_exit_code: 0, last_reason: null },
  }))
  assert.match(rowValue(passed, 'Restore rehearsal').textContent, /^passed /)
  assert.ok(rowValue(passed, 'Restore rehearsal').classList.contains('text-ok'))
  assert.equal(rowValue(passed, 'Rehearsal failure'), null, 'an old failure is not news')
  document.body.innerHTML = ''

  const never = await openBackups((now) => ({ backup: { last_success: now - 3600, last_exit_code: 0 } }))
  assert.equal(rowValue(never, 'Restore rehearsal').textContent, 'not yet run')
})

test('The Backups block shows the history the newest backup holds, amber when a part is missing', async () => {
  const whole = await openBackups((now) => ({
    backup: { last_success: now - 3600, last_exit_code: 0, last_tsdb_ok: true, last_tsdb_bytes: 734003200, last_alertmanager_ok: true },
  }))
  assert.match(rowValue(whole, 'History').textContent, /^TSDB .+ · silences$/)
  assert.ok(!rowValue(whole, 'History').classList.contains('text-warn'))
  document.body.innerHTML = ''

  const partial = await openBackups((now) => ({
    backup: { last_success: now - 3600, last_exit_code: 0, last_tsdb_ok: false, last_tsdb_bytes: null, last_alertmanager_ok: true },
  }))
  assert.equal(rowValue(partial, 'History').textContent, 'no TSDB · silences')
  assert.ok(rowValue(partial, 'History').classList.contains('text-warn'))
  document.body.innerHTML = ''

  // A stack that keeps no history (no data volumes mounted) has no row for it.
  const none = await openBackups((now) => ({ backup: { last_success: now - 3600, last_exit_code: 0 } }))
  assert.equal(rowValue(none, 'History'), null)
})
