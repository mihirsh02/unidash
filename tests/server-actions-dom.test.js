// The server page's action ball (components/ServerActions.jsx) against a
// real DOM: who is given which groups, how it opens and closes and where
// focus goes, and that the command palette still finds the buttons inside
// it while it is closed. What each control does once pressed is pinned in
// server-detail-actions-dom.test.js, through the page.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let ServerActions
let commandsOnPage
const cleanups = []
let calls = []

before(async () => {
  installDom()
  // An export pressed here builds its workbook; nothing answers it.
  globalThis.fetch = async () => ({ ok: false, status: 404, statusText: '', json: async () => ({ detail: 'not in this test' }) })
  ;({ createElement: h } = await import('react'))
  ;({ default: ServerActions } = await import('../src/components/ServerActions.jsx'))
  ;({ commandsOnPage } = await import('../src/lib/palette.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  calls = []
  document.body.innerHTML = ''
})

const SERVER = { id: 'srv-1', name: 'web-01', os: 'linux', status: 'up', state: 'active', role: 'general', addresses: [], targets: [] }
const WRITER = { canWrite: true, authenticated: true }
const VIEWER = { canWrite: false, authenticated: true }
const SIGNED_OUT = { canWrite: false, authenticated: false }

async function mount(who, server = SERVER) {
  const record = (name) => (...args) => {
    calls.push([name, ...args.map((a) => (a && typeof a === 'object' && 'id' in a ? a.id : a))])
    return Promise.resolve()
  }
  const view = await render(
    h(ServerActions, {
      server,
      fleet: [server],
      domains: [{ id: 'd1', name: 'Apps' }],
      ...who,
      asOf: null,
      rangeMinutes: 60,
      attempt: (p) => p,
      onDomainChange: record('domain'),
      onHostChange: record('host'),
      onRoleChange: record('role'),
      onStateChange: record('state'),
      onDelete: record('delete'),
      onPlan: record('plan'),
    })
  )
  cleanups.push(view.unmount)
  return view
}

const ball = () => document.querySelector('.actions-ball')
const panel = () => document.querySelector('.actions-panel')
const groups = () => Array.from(document.querySelectorAll('.actions-group-title'), (g) => g.textContent)
const buttonText = (text) => Array.from(document.querySelectorAll('.actions-panel button')).find((b) => b.textContent.trim() === text)
const key = (k, target = document) =>
  inAct(() => target.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true })))
const press = (el) => inAct(() => el.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true })))

// --- who is given what --------------------------------------------------------

test('a writer gets the three groups: the files, the settings and the lifecycle', async () => {
  await mount(WRITER)
  assert.deepEqual(groups(), ['Export', 'This server', 'Lifecycle'])
  for (const text of ['Export data', 'Maintenance', 'Mark inactive', 'Archive', 'Delete']) assert.ok(buttonText(text), text)
  for (const label of ['Domain', 'Runs on: host machine', 'Role']) assert.ok(document.querySelector(`.actions-panel [aria-label="${label}"]`), label)
  assert.ok(!buttonText('Incident PDF'), 'an answering host has no incident to report')
})

test('a down host adds the incident report to Export', async () => {
  await mount(WRITER, { ...SERVER, status: 'down' })
  assert.ok(buttonText('Incident PDF'))
})

test('a viewer gets Export and nothing else', async () => {
  await mount(VIEWER)
  assert.deepEqual(groups(), ['Export'])
  assert.deepEqual(Array.from(document.querySelectorAll('.actions-panel button, .actions-panel select'), (b) => b.textContent.trim()), ['Export data'])
})

test('a signed-out browser gets no ball at all', async () => {
  const view = await mount(SIGNED_OUT)
  assert.equal(ball(), null)
  assert.equal(panel(), null)
  assert.equal(view.container.innerHTML, '')
})

// --- opening and closing --------------------------------------------------------

test('the ball is a named toggle for a labelled panel, rendered into <body>', async () => {
  const view = await mount(WRITER)
  assert.ok(!view.container.contains(ball()), 'portalled out of the page, which is a containing block for fixed')
  assert.equal(ball().getAttribute('aria-label'), 'Server actions')
  assert.equal(ball().getAttribute('aria-expanded'), 'false')
  assert.equal(ball().getAttribute('aria-controls'), panel().id)
  assert.equal(panel().getAttribute('aria-label'), 'Server actions')
  assert.ok(panel().hidden, 'closed to begin with')
})

test('opening moves focus into the panel; the ball again closes it and takes focus back', async () => {
  await mount(WRITER)
  await click(ball())
  assert.equal(ball().getAttribute('aria-expanded'), 'true')
  assert.ok(!panel().hidden)
  assert.ok(document.activeElement === buttonText('Export data'), 'focus on the first control')
  await click(ball())
  assert.ok(panel().hidden)
  assert.ok(document.activeElement === ball())
})

test('Escape closes it and gives focus back to the ball', async () => {
  await mount(WRITER)
  await click(ball())
  await key('Escape')
  assert.ok(panel().hidden)
  assert.equal(ball().getAttribute('aria-expanded'), 'false')
  assert.ok(document.activeElement === ball())
})

test('a press outside closes it, a press inside does not', async () => {
  await mount(WRITER)
  const outside = document.body.appendChild(document.createElement('div'))
  await click(ball())
  await press(buttonText('Archive'))
  assert.ok(!panel().hidden, 'inside')
  await press(outside)
  assert.ok(panel().hidden, 'outside')
})

test('tabbing on out of the panel closes it', async () => {
  await mount(WRITER)
  const after = document.body.appendChild(document.createElement('button'))
  await click(ball())
  await inAct(() => {
    buttonText('Delete').dispatchEvent(new window.FocusEvent('focusout', { bubbles: true, relatedTarget: after }))
  })
  assert.ok(panel().hidden)
})

test('the controls act as they did in the header, and the panel stays open for the next', async () => {
  await mount(WRITER)
  await click(ball())
  await click(buttonText('Mark inactive'))
  assert.deepEqual(calls, [['state', 'srv-1', 'inactive']])
  assert.ok(!panel().hidden)
})

test('Maintenance closes the panel and opens its dialog from the ball, so focus has somewhere to go back to', async () => {
  await mount(WRITER)
  await click(ball())
  await click(buttonText('Maintenance'))
  assert.deepEqual(calls, [['plan']])
  assert.ok(panel().hidden)
  assert.ok(document.activeElement === ball())
})

// --- the command palette -------------------------------------------------------

test('closed, the palette still finds and presses the page commands', async () => {
  await mount(WRITER, { ...SERVER, status: 'down' })
  const page = commandsOnPage(document)
  for (const command of ['maintenance', 'export-data', 'incident-pdf']) assert.ok(page.has(command), command)
  // As Dashboard.jsx's press() does it.
  await inAct(() => document.querySelector('[data-command="maintenance"]').click())
  assert.deepEqual(calls, [['plan']])
  assert.ok(panel().hidden, 'Maintenance is a dialog; the panel stays shut')
})

test('an export pressed from the palette opens the panel, so its progress is seen', async () => {
  await mount(VIEWER)
  await inAct(() => document.querySelector('[data-command="export-data"]').click())
  assert.ok(!panel().hidden)
  assert.equal(ball().getAttribute('aria-expanded'), 'true')
})

test('each lifecycle state offers its own way back, and the trash offers permanent deletion', async () => {
  for (const [state, press, call] of [
    ['pending', 'Approve', ['state', 'srv-1', 'active']],
    ['inactive', 'Reactivate', ['state', 'srv-1', 'active']],
    ['archived', 'Restore', ['state', 'srv-1', 'active']],
    ['trashed', 'Delete permanently', ['delete', 'srv-1']],
  ]) {
    const view = await mount(WRITER, { ...SERVER, state })
    await click(ball())
    assert.equal(!!buttonText('Archive'), state === 'pending' || state === 'inactive', `${state}: Archive`)
    await click(buttonText(press))
    assert.deepEqual(calls.at(-1), call, state)
    await view.unmount()
    cleanups.pop()
  }
  await mount(WRITER)
  await click(ball())
  await click(buttonText('Archive'))
  await click(buttonText('Delete'))
  assert.deepEqual(calls.slice(-2), [['state', 'srv-1', 'archived'], ['state', 'srv-1', 'trashed']])
})
