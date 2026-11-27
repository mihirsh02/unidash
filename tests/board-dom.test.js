// The board against a real DOM (jsdom) and a real React root: the layout
// provider, the panels that render their own toolbars, the rail's board
// menu (Edit layout, behind the three dots on the server-count line), and
// the edit bar at the top of the page, whose Widgets picker is the one
// checklist of panels. This replaces the old Dock test - the dock found panels the
// app had drawn and patched them; now the page below is React from top to
// bottom, written the way OverviewView, Sidebar and DashboardContent compose
// it. The edit bar and the strips have tests of their own in
// edit-bar-dom.test.js; what is here is the overview's board.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, click, inAct } from './support/dom.js'

let h
let BoardLayoutProvider
let BoardSlot
let BoardPanel
let EditLayoutButton
let PanelBoundary
let Sidebar
let EditBar
let mounted = null

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  ;({ BoardLayoutProvider, BoardSlot } = await import('../src/hooks/useBoardLayout.js'))
  ;({ default: BoardPanel } = await import('../src/components/BoardPanel.jsx'))
  ;({ EditLayoutButton } = await import('../src/components/BoardControls.jsx'))
  ;({ default: PanelBoundary } = await import('../src/components/PanelBoundary.jsx'))
  ;({ default: Sidebar } = await import('../src/components/Sidebar.jsx'))
  ;({ default: EditBar } = await import('../src/components/EditBar.jsx'))
})

afterEach(async () => {
  await mounted?.unmount()
  mounted = null
  document.body.innerHTML = ''
})

/** A panel as the overview's panels draw themselves: a BoardPanel root. */
function Panel({ name, heading }) {
  return h(
    BoardPanel,
    { className: 'panel' },
    h('div', { className: 'panel-head' }, h('div', { className: `panel-title panel-title--${name}` }, heading))
  )
}

const slot = (id, heading) => h(BoardSlot, { id, key: id }, h(Panel, { name: id, heading }))

/** The page footer, as PageFooter composes it: the count, then Edit layout. */
function Footer() {
  return h(
    'footer',
    { className: 'page-footer' },
    h('span', { className: 'page-footer-count' }, '3 servers monitored'),
    h(EditLayoutButton, null)
  )
}

/** The overview: panels in their wrappers, then the footer. */
function page({ panels = ['alerts', 'targets', 'services'] } = {}) {
  const has = (k) => panels.includes(k)
  return h(
    BoardLayoutProvider,
    null,
    h(
      'div',
      { className: 'app' },
      h(
        'main',
        { className: 'content' },
        h(EditBar, { scope: 'overview' }),
        h('div', { className: 'overview-alerts' }, has('alerts') && slot('alerts', 'Active alerts 3')),
        h(
          'div',
          { className: 'overview-bottom' },
          has('targets') && slot('targets', 'Targets'),
          has('services') && slot('services', 'Services 2')
        )
      ),
      h(Footer)
    )
  )
}

async function mount({ layout = null, ...options } = {}) {
  localStorage.clear()
  if (layout) localStorage.setItem('unidash.layout', JSON.stringify(layout))
  mounted = await render(page(options))
}

const panelOf = (key) => document.querySelector(`.panel[data-ud-key="${key}"]`)
const order = (key) => Number(panelOf(key).style.getPropertyValue('--ud-order'))
const orders = () => ['alerts', 'targets', 'services'].map(order)
/** A control on a panel's strip (edit mode), by the name it is read out by. */
const onStrip = (key, name) => panelOf(key).querySelector(`:scope > .ud-strip [aria-label="${name}"]`)
/** Focus a panel's Drag button and press arrow keys on it. */
async function arrows(key, label, ...keys) {
  onStrip(key, `Move ${label}: drag the panel, or press the arrow keys`).focus()
  for (const k of keys) await keydown(k)
}
const layoutButton = () => document.querySelector('.ud-edit-layout')
const editing = () => click(layoutButton())
/** The edit bar's Widgets picker: into edit mode if need be, and open it. */
async function openWidgets() {
  if (!document.querySelector('.ud-editbar')) await editing()
  const picker = document.querySelector('.ud-editbar-widgets')
  if (picker.getAttribute('aria-expanded') !== 'true') await click(picker)
}
/** The tally on the edit bar's Widgets picker. */
const widgetsTally = () => document.querySelector('.ud-editbar-count').textContent
const keydown = (key) =>
  inAct(() => {
    document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }))
  })
const checkbox = (label) =>
  Array.from(document.querySelectorAll('.ud-widget'))
    .find((w) => w.textContent.includes(label))
    .querySelector('input')
const stored = () => JSON.parse(localStorage.getItem('unidash.layout'))

/** A drag event carrying what a browser's DataTransfer would. */
async function drag(type, el, data = {}) {
  await inAct(() => {
    const event = new window.Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', {
      value: { setData: (k, v) => (data[k] = v), getData: (k) => data[k] ?? '' },
    })
    el.dispatchEvent(event)
  })
}

test('every panel gets one toolbar, its slot key, and the board switches on', async () => {
  await mount()
  for (const key of ['alerts', 'targets', 'services']) {
    const el = panelOf(key)
    assert.ok(el, `${key} is on the board`)
    assert.equal(el.querySelectorAll(':scope > .ud-tools').length, 1, `${key} toolbar`)
    // The toolbar is the panel's last child, never inside its head.
    assert.ok(el.lastElementChild.classList.contains('ud-tools'))
  }
  // Keyed by the slot, not by the heading: "Services 2" is still services.
  assert.equal(panelOf('services').getAttribute('data-ud-view'), 'rows')
  assert.equal(document.documentElement.getAttribute('data-ud-overview'), 'on')
  assert.equal(document.documentElement.getAttribute('data-ud-board'), 'on')
})

test('with no panel on the page the board is off, so .content is not a grid', async () => {
  await mount({ panels: [] })
  assert.equal(document.documentElement.getAttribute('data-ud-overview'), 'off')
  await mounted.rerender(page())
  assert.equal(document.documentElement.getAttribute('data-ud-overview'), 'on')
  await mounted.rerender(page({ panels: [] }))
  assert.equal(document.documentElement.getAttribute('data-ud-overview'), 'off')
})

test('the dock draws its ways in as one group, and Edit layout on a page with a board', async () => {
  localStorage.clear()
  const noop = () => {}
  mounted = await render(
    h(
      BoardLayoutProvider,
      null,
      h(Sidebar, {
        fleet: [],
        summary: {},
        view: 'fleet',
        selectedId: null,
        statusFilter: 'all',
        onStatusFilter: noop,
        onSelectServer: noop,
        onShowFleet: noop,
        onShowHome: noop,
        onShowQuery: noop,
        onAddServer: noop,
        onScan: noop,
        onEnrolmentCodes: noop,
      })
    )
  )
  assert.ok(document.querySelector('.sidebar .ud-edit-layout'))
  assert.ok(!document.querySelector('.sidebar .ud-widget-list'))
  // The three ways in share one group, in order.
  const actions = document.querySelector('.sidebar-actions')
  assert.deepEqual(
    Array.from(actions.children).map((b) => b.textContent.trim()),
    ['Add server', 'Scan network', 'Enrolment codes']
  )
  assert.ok(Array.from(actions.children).every((b) => b.classList.contains('sidebar-add')))
})

test('Edit layout is a pressed button: it brings the edit bar, and takes it away again', async () => {
  await mount()
  const button = layoutButton()
  assert.equal(button.getAttribute('aria-pressed'), 'false')
  assert.equal(button.textContent, 'Edit layout')
  assert.equal(document.querySelector('.ud-editbar'), null)

  await click(button)
  assert.equal(button.getAttribute('aria-pressed'), 'true')
  assert.equal(button.textContent, 'Editing layout')
  assert.ok(button.classList.contains('is-editing'))
  assert.ok(document.querySelector('.ud-editbar'), 'the edit bar is up')

  await click(button)
  assert.equal(button.getAttribute('aria-pressed'), 'false')
  assert.equal(document.querySelector('.ud-editbar'), null)
})

test('hiding a panel from the edit bar\'s Widgets list marks it hidden and remembers it', async () => {
  await mount()
  await openWidgets()
  assert.match(widgetsTally(), /3\/3/)
  // Named by the board, in page order - not read off the heading's tally.
  assert.deepEqual(
    Array.from(document.querySelectorAll('.ud-widget-name')).map((n) => n.textContent),
    ['Active alerts', 'Targets', 'Services']
  )

  await click(checkbox('Targets'))
  assert.ok(panelOf('targets').hasAttribute('data-ud-hidden'))
  assert.ok(!panelOf('services').hasAttribute('data-ud-hidden'))
  assert.match(widgetsTally(), /2\/3/)
  assert.equal(stored().targets.hidden, true)

  // And back.
  await click(checkbox('Targets'))
  assert.ok(!panelOf('targets').hasAttribute('data-ud-hidden'))
  assert.match(widgetsTally(), /3\/3/)
})

test('a pinned panel cannot be hidden, from the list or from a stored layout', async () => {
  // A layout from before the pin, or edited by hand, that hides the alerts.
  await mount({ layout: { alerts: { hidden: true } } })
  assert.ok(!panelOf('alerts').hasAttribute('data-ud-hidden'), 'the stored layout won')
  await openWidgets()
  const alerts = checkbox('Active alerts')
  assert.equal(alerts.disabled, true)
  assert.equal(alerts.checked, true)
})

// The ↑ and ↓ buttons that used to do this went with the old toolbar; the
// keyboard's way is the strip's Drag button and the arrow keys.
test('moving a panel later swaps it with its neighbour and nothing else', async () => {
  await mount()
  await editing()
  assert.deepEqual(orders(), [0, 1, 2])
  await arrows('targets', 'Targets', 'ArrowRight')
  assert.deepEqual(orders(), [0, 2, 1])
  assert.equal(stored().targets.order, 2)
  // Focus stays on the button, so the next press moves the same panel.
  assert.ok(document.activeElement === onStrip('targets', 'Move Targets: drag the panel, or press the arrow keys'))
  // Already last: a second press changes nothing.
  await keydown('ArrowDown')
  assert.deepEqual(orders(), [0, 2, 1])
  // And earlier again puts everything back.
  await keydown('ArrowUp')
  assert.deepEqual(orders(), [0, 1, 2])
})

test('moving skips a hidden neighbour rather than appearing to do nothing', async () => {
  await mount({ layout: { targets: { hidden: true } } })
  await editing()
  await arrows('alerts', 'Active alerts', 'ArrowRight')
  // Past the hidden Targets panel, to after Services.
  assert.ok(order('alerts') > order('services'))
})

test('dropping one panel on another moves it there and renumbers the rest', async () => {
  await mount()
  const data = {}
  await drag('dragstart', panelOf('services'), data)
  assert.ok(panelOf('services').classList.contains('ud-dragging'))
  await drag('dragover', panelOf('alerts'), data)
  assert.ok(panelOf('alerts').classList.contains('ud-drop'))
  await drag('drop', panelOf('alerts'), data)
  await drag('dragend', panelOf('services'), data)
  assert.deepEqual(orders(), [1, 2, 0])
  assert.equal(document.querySelectorAll('.ud-drop, .ud-dragging').length, 0)
})

// The ◄ ½ ► steps were replaced by the four widths, chosen outright.
test('the width choices set the span, and say which is in use', async () => {
  await mount()
  await editing()
  const span = () => panelOf('targets').style.getPropertyValue('--ud-span')
  const width = (name) => panelOf('targets').querySelector(`.ud-width [aria-label="${name}"]`)
  // Targets starts at half the row, beside Services (views.js DEFAULT_SPAN).
  assert.equal(span(), '3')
  assert.equal(width('Half').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(
    Array.from(panelOf('targets').querySelectorAll('.ud-width button')).map((b) => b.textContent),
    ['⅓', '½', '⅔', 'Full']
  )
  await click(width('Two thirds'))
  assert.equal(span(), '4')
  assert.equal(width('Two thirds').getAttribute('aria-pressed'), 'true')
  assert.equal(width('Half').getAttribute('aria-pressed'), 'false')
  await click(width('Full width'))
  assert.equal(span(), '6')
  await click(width('A third'))
  assert.equal(span(), '2')
  assert.equal(stored().targets.span, 2)
})

test('the view picker opens one menu, applies a view, and closes on Escape or a click away', async () => {
  await mount()
  const button = (key) => panelOf(key).querySelector('.ud-view-btn')
  const menu = (key) => panelOf(key).querySelector('.ud-menu')

  await click(button('targets'))
  assert.equal(menu('targets').hidden, false)
  assert.equal(button('targets').getAttribute('aria-expanded'), 'true')
  assert.ok(panelOf('targets').classList.contains('ud-open'))
  // Focus lands on the view in use.
  assert.ok(document.activeElement === menu('targets').querySelector('[aria-pressed="true"]'))

  // Opening another closes the first: one at a time.
  await click(button('services'))
  assert.equal(menu('targets').hidden, true)
  assert.equal(menu('services').hidden, false)

  // Escape from inside the menu closes it and hands focus back.
  await inAct(() => {
    document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  assert.equal(menu('services').hidden, true)
  assert.ok(document.activeElement === button('services'))

  // A click anywhere else closes it too.
  await click(button('services'))
  await click(document.body)
  assert.equal(menu('services').hidden, true)

  // Picking a view applies it, remembers it, and closes the menu.
  await click(button('services'))
  const dense = Array.from(menu('services').querySelectorAll('button')).find((b) => /Dense/.test(b.textContent))
  await click(dense)
  assert.equal(panelOf('services').getAttribute('data-ud-view'), 'dense')
  assert.equal(stored().services.view, 'dense')
  assert.equal(menu('services').hidden, true)
  assert.match(button('services').textContent, /Dense/)
})

test('a panel that arrives later joins the list in page order', async () => {
  // No Targets panel yet - as when its data has not answered.
  await mount({ panels: ['alerts', 'services'] })
  await openWidgets()
  assert.match(widgetsTally(), /2\/2/)
  await mounted.rerender(page())
  assert.match(widgetsTally(), /3\/3/)
  // Where the app draws it, not appended at the end.
  assert.deepEqual(orders(), [0, 1, 2])
})

test('Edit layout switches the page into edit mode and back', async () => {
  await mount()
  assert.equal(document.documentElement.getAttribute('data-ud-edit'), 'off')
  assert.equal(document.querySelector('.ud-editbar'), null)
  await editing()
  assert.equal(document.documentElement.getAttribute('data-ud-edit'), 'on')
  assert.ok(layoutButton().classList.contains('is-editing'))
  assert.ok(document.querySelector('.ud-editbar'))
  // Escape on the page ends it too, and the footer's button says so.
  await keydown('Escape')
  assert.equal(document.documentElement.getAttribute('data-ud-edit'), 'off')
  assert.equal(document.querySelector('.ud-editbar'), null)
  assert.equal(layoutButton().getAttribute('aria-pressed'), 'false')
})

test('a panel that crashed keeps its key, place and toolbar', async () => {
  const quiet = console.error
  console.error = () => {}
  try {
    localStorage.clear()
    localStorage.setItem('unidash.layout', JSON.stringify({ targets: { span: 2 } }))
    const Bomb = () => {
      throw new Error('bad series')
    }
    mounted = await render(
      h(
        BoardLayoutProvider,
        null,
        h('main', { className: 'content' }, h(BoardSlot, { id: 'targets' }, h(PanelBoundary, { title: 'Targets' }, h(Bomb))))
      )
    )
    const el = panelOf('targets')
    assert.ok(el.classList.contains('panel-crashed'))
    assert.equal(el.style.getPropertyValue('--ud-span'), '2')
    assert.equal(el.querySelectorAll(':scope > .ud-tools').length, 1)
  } finally {
    console.error = quiet
  }
})

test('outside a board a BoardPanel is the plain section it replaced', async () => {
  mounted = await render(h(Panel, { name: 'services', heading: 'Services' }))
  const section = mounted.container.querySelector('section')
  assert.equal(section.className, 'panel')
  assert.ok(!section.hasAttribute('data-ud-key'))
  assert.equal(section.querySelectorAll('.ud-tools').length, 0)
})
