// Edit layout against a real DOM: the edit bar across the top of the page
// (Widgets, the page's switches, Undo, Reset with its question, Done, and
// Escape), the strip each panel carries while editing (Drag and the arrow
// keys, the widths, Hide, and no Hide on a pinned panel), and the second
// board - a server page's widgets, which hide, move and resize like the
// overview's panels, are remembered in this browser under their own key and
// are the same on every server's page. "Graphs on a server" is on that
// page's bar now, and not on the overview's.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, click, inAct } from './support/dom.js'

let h
let BoardLayoutProvider
let BoardSlot
let BoardPanel
let BoardWidget
let EditBar
let EditLayoutButton
let PanelBoundary
let ServerDetail
let AuthProvider
let mounted = null
let session = null

const NOW = Math.floor(Date.now() / 1000)

before(async () => {
  installDom()
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 })
  // Only the real server page asks for anything; every question gets an
  // empty answer, which is all its sections need to be drawn.
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname
    const body = init.body ? JSON.parse(init.body) : null
    if (path === '/api/prom/batch') {
      const out = {}
      for (const key of Object.keys(body.queries || {})) out[key] = { status: 'success', data: { resultType: 'vector', result: [{ metric: { server_id: 'srv-1' }, value: [NOW, '42'] }] } }
      for (const key of Object.keys(body.ranges || {})) out[key] = { status: 'success', data: { resultType: 'matrix', result: [] } }
      return { ok: true, status: 200, json: async () => out }
    }
    if (path === '/api/auth/session' && session) return { ok: true, status: 200, json: async () => session }
    return { ok: false, status: 404, statusText: '', json: async () => ({ detail: 'not in this test' }) }
  }
  ;({ createElement: h } = await import('react'))
  ;({ BoardLayoutProvider, BoardSlot } = await import('../src/hooks/useBoardLayout.js'))
  ;({ default: BoardPanel, BoardWidget } = await import('../src/components/BoardPanel.jsx'))
  ;({ default: EditBar } = await import('../src/components/EditBar.jsx'))
  ;({ EditLayoutButton } = await import('../src/components/BoardControls.jsx'))
  ;({ default: PanelBoundary } = await import('../src/components/PanelBoundary.jsx'))
  ;({ default: ServerDetail } = await import('../src/components/ServerDetail.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  await mounted?.unmount()
  mounted = null
  session = null
  document.body.innerHTML = ''
})

// --- the two pages, as the app composes them ----------------------------------

const overviewPanel = (id, heading) =>
  h(
    BoardSlot,
    { id, key: id },
    h(BoardPanel, { className: 'panel' }, h('div', { className: 'panel-head' }, h('div', { className: 'panel-title' }, heading)))
  )

/** The overview: the edit bar, four panels, and the footer's Edit layout. */
function overview() {
  return h(
    BoardLayoutProvider,
    null,
    h(
      'main',
      { className: 'content' },
      h(EditBar, { scope: 'overview' }),
      h('div', { className: 'fleet' }, overviewPanel('servers', 'Servers 3')),
      h('div', { className: 'overview-alerts' }, overviewPanel('alerts', 'Active alerts 1')),
      h('div', { className: 'overview-bottom' }, overviewPanel('targets', 'Targets'), overviewPanel('services', 'Services 2'))
    ),
    h('footer', { className: 'page-footer' }, h(EditLayoutButton, { scope: 'overview' }))
  )
}

/** A section as a server page's panels draw theirs: a plain `.panel`. */
const section = (name) => h('section', { className: `panel ${name}-panel` }, h('div', { className: 'panel-title' }, name))

/**
 * A server's page, laid out as ServerDetail lays out its body: the fixed
 * sections and the eight widgets between them. `server` only changes the key,
 * as the app remounts the page for each server.
 */
function serverPage({ server = 'srv-1', databases = true } = {}) {
  return h(
    BoardLayoutProvider,
    null,
    h(
      'main',
      { className: 'content' },
      h(EditBar, { scope: 'server' }),
      h(
        'div',
        { className: 'server-detail', key: server },
        h(
          'div',
          { className: 'detail-body' },
          h('div', { className: 'stat-grid' }),
          h(BoardWidget, { id: 'availability' }, section('availability')),
          h('div', { className: 'detail-findings' }),
          // A network device's traps and syslog, under its Interfaces; drawn
          // here on every page, like databases, so all seven are in play.
          h(BoardWidget, { id: 'events' }, section('events')),
          h(BoardWidget, { id: 'addresses' }, section('addresses')),
          h(BoardWidget, { id: 'thresholds' }, section('thresholds')),
          h(BoardWidget, { id: 'history' }, section('history')),
          // DatabasePanel draws nothing on a machine with none.
          h(BoardWidget, { id: 'databases' }, databases ? section('database') : null),
          // The super admin's Activity, drawn here as for an admin on a server.
          h(BoardWidget, { id: 'activity' }, section('activity')),
          h('div', { className: 'chart-grid' }),
          h(BoardWidget, { id: 'processes' }, section('processes'))
        )
      )
    ),
    h('footer', { className: 'page-footer' }, h(EditLayoutButton, { scope: 'server' }))
  )
}

async function mount(page, stored = {}) {
  localStorage.clear()
  for (const [k, v] of Object.entries(stored)) localStorage.setItem(`unidash.${k}`, JSON.stringify(v))
  mounted = await render(page)
}

// --- finding things ---------------------------------------------------------------

const panelOf = (key) => document.querySelector(`[data-ud-key="${key}"]`)
const bar = () => document.querySelector('.ud-editbar')
const barButton = (text) =>
  Array.from(bar().querySelectorAll('button')).find((b) => b.textContent.replace(/\s+/g, ' ').trim().startsWith(text))
const named = (root, name) => root.querySelector(`[aria-label="${name}"]`)
const onStrip = (key, name) => named(panelOf(key).querySelector(':scope > .ud-strip'), name)
const stored = (k) => JSON.parse(localStorage.getItem(`unidash.${k}`))
const attr = (name) => document.documentElement.getAttribute(`data-${name}`)
const span = (key) => panelOf(key).style.getPropertyValue('--ud-span')
const place = (key) => Number(panelOf(key).style.getPropertyValue('--ud-order'))

const keydown = (key, target = document.activeElement) =>
  inAct(() => {
    target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })

/** Into edit mode the way a reader gets there: the footer's Edit layout. */
async function startEditing() {
  await click(document.querySelector('.ud-edit-layout'))
}

/** Open one of the bar's pickers and pick from it. */
async function choose(pickerName, option) {
  await click(Array.from(bar().querySelectorAll('.ud-sel')).find((b) => b.getAttribute('aria-label').startsWith(pickerName)))
  const list = bar().querySelector('.ud-bar-menu:not([hidden])')
  await click(Array.from(list.querySelectorAll('button')).find((b) => b.querySelector('.ud-menu-name').textContent === option))
}

// --- the edit bar ------------------------------------------------------------------

test('the overview bar holds Widgets, Board, Align, Undo, Reset and Done, and no Graphs', async () => {
  await mount(overview())
  assert.equal(bar(), null, 'nothing until editing starts')
  await startEditing()
  assert.ok(bar())
  assert.equal(bar().getAttribute('role'), 'region')
  assert.equal(bar().getAttribute('aria-label'), 'Editing layout')
  const pickers = Array.from(bar().querySelectorAll('.ud-sel')).map((b) => b.textContent.replace(/\s+/g, ' ').trim())
  assert.deepEqual(pickers, ['Widgets 4/4', 'Board', 'Equal height'])
  assert.ok(!bar().textContent.includes('Graphs'), 'Graphs on a server has left the overview')
  assert.ok(barButton('↶ Undo').disabled, 'nothing to undo yet')
  assert.ok(barButton('Reset'))
  assert.ok(barButton('Done'))
  // Every control has a name of its own.
  for (const b of bar().querySelectorAll('button')) assert.ok(b.getAttribute('aria-label') || b.textContent.trim(), b.outerHTML)

  // Stacked has no rows to equalise, so Align goes with it.
  await choose('Panels', 'Stacked')
  assert.equal(attr('ud-board'), 'off')
  assert.equal(stored('board'), 'off')
  assert.deepEqual(
    Array.from(bar().querySelectorAll('.ud-sel')).map((b) => b.textContent.replace(/\s+/g, ' ').trim()),
    ['Widgets 4/4', 'Stacked']
  )
})

test('Undo steps back through this session, one change at a time, and forgets it on Done', async () => {
  await mount(overview())
  await startEditing()
  await click(onStrip('targets', 'Full width'))
  await keydown('ArrowLeft', onStrip('services', 'Move Services: drag the panel, or press the arrow keys'))
  await choose('Panels', 'Stacked')
  assert.equal(span('targets'), '6')
  const moved = place('services')
  assert.ok(moved < place('targets'))
  assert.equal(attr('ud-board'), 'off')

  await click(barButton('↶ Undo'))
  assert.equal(attr('ud-board'), 'on', 'the switch first')
  assert.equal(place('services'), moved)
  await click(barButton('↶ Undo'))
  assert.ok(place('services') > place('targets'), 'then the move')
  assert.equal(span('targets'), '6')
  await click(barButton('↶ Undo'))
  assert.equal(span('targets'), '3', 'then the width')
  assert.ok(barButton('↶ Undo').disabled, 'and then there is nothing left')

  // A change made, Done pressed: the next session starts with nothing to undo.
  await click(onStrip('targets', 'Full width'))
  assert.ok(!barButton('↶ Undo').disabled)
  await click(barButton('Done'))
  await startEditing()
  assert.ok(barButton('↶ Undo').disabled)
  assert.equal(span('targets'), '6', 'the layout itself is kept')
})

test('Reset asks in the bar first; Cancel keeps the layout, Reset layout restores the default', async () => {
  await mount(overview(), { layout: { targets: { span: 6, order: 0 }, services: { hidden: true } }, board: 'off' })
  await startEditing()
  await click(barButton('Reset'))
  // The question replaces Undo, Reset and Done, and focus goes to the safe answer.
  const ask = bar().querySelector('.ud-editbar-confirm')
  assert.ok(ask)
  assert.match(ask.textContent, /Put the overview back as it came\?/)
  assert.equal(barButton('Done'), undefined)
  assert.ok(document.activeElement === barButton('Cancel'))
  assert.equal(span('targets'), '6', 'nothing changes on the question alone')

  await click(barButton('Cancel'))
  assert.equal(bar().querySelector('.ud-editbar-confirm'), null)
  assert.ok(document.activeElement === barButton('Reset'), 'focus back where it was')
  assert.equal(span('targets'), '6')

  await click(barButton('Reset'))
  await click(barButton('Reset layout'))
  assert.equal(span('targets'), '3')
  assert.ok(!panelOf('services').hasAttribute('data-ud-hidden'))
  assert.equal(attr('ud-board'), 'on')
  assert.deepEqual(stored('layout'), {})
  assert.ok(document.activeElement === barButton('Reset'))
  // A reset is itself a step: Undo takes it back.
  await click(barButton('↶ Undo'))
  assert.equal(span('targets'), '6')
  assert.equal(attr('ud-board'), 'off')
})

test('Escape ends editing - after closing an open picker, or answering the reset question', async () => {
  await mount(overview())
  await startEditing()
  // A bar picker open, focus in it: Escape closes the picker only.
  await click(named(bar(), 'Panels: Board'))
  const list = bar().querySelector('.ud-bar-menu:not([hidden])')
  assert.ok(list)
  assert.ok(list.contains(document.activeElement), 'focus is in the list')
  await keydown('Escape')
  assert.ok(bar().querySelector('.ud-bar-menu:not([hidden])') === null)
  assert.ok(document.activeElement === named(bar(), 'Panels: Board'))
  assert.equal(attr('ud-edit'), 'on')

  // A panel's view picker opened by the mouse, focus gone elsewhere.
  await click(panelOf('targets').querySelector('.ud-strip .ud-view-btn'))
  document.body.focus()
  await keydown('Escape', document.body)
  assert.equal(panelOf('targets').querySelector('.ud-menu').hidden, true)
  assert.equal(attr('ud-edit'), 'on')

  // The reset question: Escape is "no".
  await click(barButton('Reset'))
  await keydown('Escape')
  assert.equal(bar().querySelector('.ud-editbar-confirm'), null)
  assert.equal(attr('ud-edit'), 'on')

  // Nothing open: Escape is Done.
  await keydown('Escape', document.body)
  assert.equal(attr('ud-edit'), 'off')
  assert.equal(bar(), null)
})

test('the bar chooses the colour scheme: one press recolours the page, and it is remembered', async () => {
  await mount(overview())
  await startEditing()
  const group = bar().querySelector('[role="radiogroup"][aria-label="Colours"]')
  const swatch = (name) => group.querySelector(`[aria-label="${name}"]`)
  assert.deepEqual(
    Array.from(group.querySelectorAll('[role="radio"]')).map((b) => b.getAttribute('aria-label')),
    ['Aurora', 'Glacier', 'Ember', 'Jade', 'Orchid', 'Graphite']
  )
  assert.equal(swatch('Graphite').getAttribute('aria-checked'), 'true')

  await click(swatch('Ember'))
  assert.equal(document.documentElement.dataset.scheme, 'ember')
  assert.equal(swatch('Ember').getAttribute('aria-checked'), 'true')
  assert.equal(swatch('Graphite').getAttribute('aria-checked'), 'false')
  assert.equal(JSON.parse(localStorage.getItem('unidash.colourScheme')), 'ember')
})

test('Done ends editing, and the strips go with it', async () => {
  await mount(overview())
  await startEditing()
  assert.equal(document.querySelectorAll('.ud-strip').length, 4)
  await click(barButton('Done'))
  assert.equal(attr('ud-edit'), 'off')
  assert.equal(document.querySelectorAll('.ud-strip').length, 0)
  // Back to the floating view picker, and nothing else.
  assert.equal(panelOf('targets').querySelectorAll(':scope > .ud-tools button').length, 4)
  assert.ok(panelOf('targets').lastElementChild.classList.contains('ud-tools'))
})

// --- the strip ---------------------------------------------------------------------

test('each panel strip: Drag, Width, View and Hide, named for the panel, first in the panel', async () => {
  await mount(overview())
  await startEditing()
  const strip = panelOf('targets').firstElementChild
  assert.ok(strip.classList.contains('ud-strip'), 'above the heading, inside the panel')
  assert.equal(strip.getAttribute('aria-label'), 'Layout of Targets')
  assert.ok(named(strip, 'Move Targets: drag the panel, or press the arrow keys'))
  assert.equal(named(strip, 'Width of Targets').getAttribute('role'), 'group')
  assert.ok(named(strip, 'View of Targets: Rows'))
  assert.match(named(strip, 'View of Targets: Rows').textContent, /View: Rows/)
  assert.ok(named(strip, 'Hide Targets'))
  // No floating toolbar while the strip is up.
  assert.equal(panelOf('targets').querySelector(':scope > .ud-tools'), null)
})

test('Hide takes a panel off the board and the Widgets picker brings it back; pinned panels have no Hide', async () => {
  await mount(overview())
  await startEditing()
  assert.equal(onStrip('alerts', 'Hide Active alerts'), null)
  assert.equal(onStrip('servers', 'Hide Servers'), null)
  // They can still be moved and resized.
  assert.ok(onStrip('servers', 'Move Servers: drag the panel, or press the arrow keys'))
  assert.ok(onStrip('alerts', 'Full width'))

  await click(onStrip('services', 'Hide Services'))
  assert.ok(panelOf('services').hasAttribute('data-ud-hidden'))
  assert.equal(stored('layout').services.hidden, true)
  assert.ok(document.activeElement === bar().querySelector('.ud-editbar-widgets'), 'focus goes where it comes back from')
  assert.match(bar().querySelector('.ud-editbar-widgets').textContent, /3\/4/)

  await click(bar().querySelector('.ud-editbar-widgets'))
  const boxes = Array.from(bar().querySelectorAll('.ud-bar-menu .ud-widget'))
  assert.deepEqual(boxes.map((b) => b.textContent), ['Active alerts', 'Servers', 'Targets', 'Services'])
  const services = boxes[3].querySelector('input')
  assert.equal(services.checked, false)
  assert.equal(boxes[0].querySelector('input').disabled, true, 'pinned')
  await click(services)
  assert.ok(!panelOf('services').hasAttribute('data-ud-hidden'))
  assert.ok(bar().querySelector('.ud-bar-menu:not([hidden])'), 'the list stays open for the next tick')
})

test('a drag shows which side of the panel under it the dragged one will land', async () => {
  await mount(overview())
  await startEditing()
  const drag = async (type, el, data) =>
    inAct(() => {
      const event = new window.Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'dataTransfer', { value: { setData: (k, v) => (data[k] = v), getData: (k) => data[k] ?? '' } })
      el.dispatchEvent(event)
    })
  const data = {}
  // Services (last) over Servers (first): it lands before it.
  await drag('dragstart', panelOf('services'), data)
  await drag('dragover', panelOf('servers'), data)
  assert.equal(panelOf('servers').getAttribute('data-ud-drop'), 'before')
  // Over Services itself: no line.
  await drag('dragover', panelOf('services'), data)
  assert.equal(panelOf('services').getAttribute('data-ud-drop'), null)
  await drag('dragend', panelOf('services'), data)
  // Servers (first) over Targets: after it.
  await drag('dragstart', panelOf('servers'), data)
  await drag('dragover', panelOf('targets'), data)
  assert.equal(panelOf('targets').getAttribute('data-ud-drop'), 'after')
  await drag('drop', panelOf('targets'), data)
  await drag('dragend', panelOf('servers'), data)
  assert.equal(document.querySelectorAll('[data-ud-drop]').length, 0)
  assert.ok(place('servers') > place('targets'))
})

// --- a server page's widgets -------------------------------------------------------

test('a server page starts as it was drawn: every widget full width, in its own place', async () => {
  await mount(serverPage())
  assert.equal(attr('ud-detail'), 'on')
  assert.equal(attr('ud-overview'), 'off', 'the overview grid stays off')
  const keys = ['availability', 'events', 'addresses', 'processes', 'history', 'databases', 'thresholds']
  assert.deepEqual(keys.map(span), ['6', '6', '6', '6', '6', '6', '6'])
  // The slots between the fixed sections (stat cards 0, findings 20, charts 50),
  // the reference panels last.
  assert.deepEqual(keys.map(place), [10, 35, 40, 60, 61, 62, 63])
  // Outside edit mode a widget is a wrapper and the section, and no controls.
  const wrapper = panelOf('availability')
  assert.equal(wrapper.className, 'ud-slot')
  assert.equal(wrapper.querySelectorAll('.ud-tools, .ud-strip').length, 0)
  assert.ok(wrapper.querySelector(':scope > .ud-slot-body > section.availability-panel'))
  assert.ok(!wrapper.querySelector('section').hasAttribute('data-ud-key'), 'the section itself is not a board item')
  // A widget that drew nothing is still a widget: an empty body the page
  // collapses (fleet.css), which can be moved like the rest.
  await mounted.unmount()
  await mount(serverPage({ databases: false }))
  assert.equal(panelOf('databases').querySelector('.ud-slot-body').childElementCount, 0)
})

test('server widgets hide, move and resize, in half or full width, with no view picker', async () => {
  await mount(serverPage())
  await startEditing()
  assert.ok(panelOf('history').classList.contains('panel'), 'the wrapper is the frame while editing')
  assert.ok(panelOf('history').firstElementChild.classList.contains('ud-strip'))
  // Half and full, nothing between.
  assert.deepEqual(
    Array.from(panelOf('history').querySelectorAll('.ud-width button')).map((b) => b.getAttribute('aria-label')),
    ['Half', 'Full width']
  )
  assert.equal(panelOf('history').querySelector('.ud-view-btn'), null)

  await click(onStrip('history', 'Half'))
  assert.equal(span('history'), '3')

  // Top processes to the top, with the keyboard: it takes Availability's
  // place above the findings, and Availability moves down a slot.
  const drag = onStrip('processes', 'Move Top processes: drag the panel, or press the arrow keys')
  for (let i = 0; i < 7; i += 1) await keydown('ArrowUp', drag)
  assert.equal(place('processes'), 10)
  assert.equal(place('availability'), 35)
  assert.equal(place('activity'), 60, 'and the last widget takes the slot under the charts')
  assert.equal(bar().querySelector('[aria-live]').textContent, 'Top processes, 1 of 8')

  await click(onStrip('addresses', 'Hide Addresses'))
  assert.ok(panelOf('addresses').hasAttribute('data-ud-hidden'))
  assert.match(bar().querySelector('.ud-editbar-widgets').textContent, /7\/8/)

  // Its own key; the overview's layout is not touched.
  const saved = stored('serverLayout')
  assert.equal(saved.history.span, 3)
  assert.equal(saved.addresses.hidden, true)
  assert.equal(saved.processes.order, 0)
  assert.equal(localStorage.getItem('unidash.layout'), '{}')
})

test('two changes in one task both land: neither starts from a stale layout', async () => {
  await mount(serverPage())
  await startEditing()
  // Both clicks before React has rendered either, as a script's would be.
  await inAct(() => {
    for (const key of ['thresholds', 'history']) {
      onStrip(key, 'Half').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
    }
  })
  assert.equal(span('thresholds'), '3')
  assert.equal(span('history'), '3')
  await click(barButton('↶ Undo'))
  assert.equal(span('history'), '6')
  assert.equal(span('thresholds'), '3', 'one step back is one change')
})

test('the server layout is remembered in this browser and is the same on every server', async () => {
  await mount(serverPage({ server: 'srv-1' }), { serverLayout: { thresholds: { hidden: true }, history: { span: 3 } } })
  assert.ok(panelOf('thresholds').hasAttribute('data-ud-hidden'))
  // Another server's page: the page is remounted, the layout is the same.
  await mounted.rerender(serverPage({ server: 'srv-2' }))
  assert.ok(panelOf('thresholds').hasAttribute('data-ud-hidden'))
  assert.equal(span('history'), '3')
  // And after a reload.
  await mounted.unmount()
  mounted = await render(serverPage({ server: 'srv-3' }))
  assert.ok(panelOf('thresholds').hasAttribute('data-ud-hidden'))
  // Widths it does not offer are dropped on the way in.
  await mounted.unmount()
  await mount(serverPage(), { serverLayout: { history: { span: 2 }, availability: { span: 4 } } })
  assert.equal(span('history'), '6')
  assert.equal(span('availability'), '6')
})

test('Graphs on a server is on the server page bar, is remembered, and undoes', async () => {
  await mount(serverPage())
  await startEditing()
  const pickers = Array.from(bar().querySelectorAll('.ud-sel')).map((b) => b.textContent.replace(/\s+/g, ' ').trim())
  assert.deepEqual(pickers, ['Widgets 8/8', 'Graphs: Auto-fit'])
  assert.ok(!bar().textContent.includes('Equal height'), 'the overview switches are not here')
  assert.equal(bar().querySelector('.ud-editbar-hint'), null)

  await click(named(bar(), 'Graphs: Auto-fit'))
  assert.deepEqual(
    Array.from(bar().querySelectorAll('.ud-bar-menu:not([hidden]) .ud-menu-name')).map((n) => n.textContent),
    ['Auto-fit', 'Stacked', 'Three up', 'Focus']
  )
  await click(Array.from(bar().querySelectorAll('.ud-bar-menu:not([hidden]) button')).find((b) => b.textContent.startsWith('Three up')))
  assert.equal(attr('ud-charts'), 'dense')
  assert.equal(stored('charts'), 'dense')
  assert.ok(named(bar(), 'Graphs: Three up'))
  await click(barButton('↶ Undo'))
  assert.equal(attr('ud-charts'), 'auto')

  // Reset puts it back too, with the widgets.
  await choose('Graphs', 'Focus')
  await click(onStrip('history', 'Half'))
  await click(barButton('Reset'))
  assert.match(bar().querySelector('.ud-editbar-confirm').textContent, /every server page/)
  await click(barButton('Reset layout'))
  assert.equal(attr('ud-charts'), 'auto')
  assert.equal(span('history'), '6')
})

test('a crashed widget keeps its slot and is not a second board item inside it', async () => {
  const quiet = console.error
  console.error = () => {}
  try {
    const Bomb = () => {
      throw new Error('bad rows')
    }
    localStorage.clear()
    mounted = await render(
      h(
        BoardLayoutProvider,
        null,
        h('main', { className: 'content' }, h('div', { className: 'detail-body' },
          h(BoardWidget, { id: 'history' }, h(PanelBoundary, { title: 'Alert history' }, h(Bomb)))))
      )
    )
    assert.equal(document.querySelectorAll('[data-ud-key]').length, 1)
    assert.ok(panelOf('history').querySelector('.panel-crashed'))
  } finally {
    console.error = quiet
  }
})

test('outside a board a BoardWidget draws its section bare, as the page always did', async () => {
  mounted = await render(h('div', { className: 'detail-body' }, h(BoardWidget, { id: 'history' }, section('history'))))
  const body = mounted.container.querySelector('.detail-body')
  assert.equal(body.children.length, 1)
  assert.ok(body.firstElementChild.classList.contains('history-panel'))
})

test('the real server page puts its widgets on the board, in the order it draws them', async () => {
  localStorage.clear()
  session = { authenticated: true, user: 'ada', role: 'admin', is_admin: true, can_write: true, auth_required: true }
  const server = {
    id: 'srv-1', name: 'web-01', os: 'windows', status: 'up', state: 'active', role: 'general',
    addresses: ['10.0.0.1'], instance: '10.0.0.1:9182', activeAddress: '10.0.0.1',
    targets: [{ instance: '10.0.0.1:9182', address: '10.0.0.1', health: 'up' }], guests: [], lastSeen: null,
  }
  mounted = await render(
    h(AuthProvider, null, h(BoardLayoutProvider, null,
      h('main', { className: 'content' }, h(ServerDetail, { server, fleet: [server], rangeMinutes: 60, domains: [] }))))
  )
  await inAct(() => new Promise((r) => setTimeout(r, 60)))
  const keys = Array.from(document.querySelectorAll('.detail-body > [data-ud-key]')).map((el) => el.getAttribute('data-ud-key'))
  // Signed in as the admin on a Windows machine, so Activity is drawn too.
  assert.deepEqual(keys, ['availability', 'addresses', 'thresholds', 'history', 'databases', 'activity', 'processes'])
  // Drawn in source order; placed by slot: thresholds, history and databases
  // at the foot, under Top processes.
  assert.deepEqual(keys.map(place), [10, 40, 63, 61, 62, 41, 60])
  // The fixed sections are not board items.
  for (const fixed of ['.stat-grid', '.detail-findings', '.chart-grid']) {
    assert.ok(!document.querySelector(fixed).hasAttribute('data-ud-key'), fixed)
  }
})
