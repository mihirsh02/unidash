// The command palette and the page's shortcuts, rendered into jsdom: the
// combobox and its listbox, the keys that move through it, what a caller is
// offered, and the global shortcuts - including when they stay quiet.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let CommandPalette
let ShortcutsDialog
let useShortcuts
const cleanups = []

before(async () => {
  installDom()
  // reveal() scrolls the page, which jsdom does not lay out or scroll.
  window.scrollBy = () => {}
  ;({ createElement: h } = await import('react'))
  ;({ default: CommandPalette } = await import('../src/components/CommandPalette.jsx'))
  ;({ default: ShortcutsDialog } = await import('../src/components/ShortcutsDialog.jsx'))
  ;({ default: useShortcuts } = await import('../src/hooks/useShortcuts.js'))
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

async function type(input, value) {
  await inAct(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

async function press(key, init = {}, target = document.activeElement || document.body) {
  await inAct(() => {
    target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
  })
}

const FLEET = [
  { id: 'a', name: 'vx-db', addresses: ['10.0.0.5'], os: 'linux' },
  { id: 'b', name: 'nas', addresses: ['10.0.0.9'], os: 'linux' },
]
const VIEWER = { view: 'fleet', canWrite: false, isAdmin: false, authRequired: true, authenticated: true }
const ADMIN = { ...VIEWER, canWrite: true, isAdmin: true }

async function openPalette({ context = VIEWER, recent = [], onChoose = () => {}, onClose = () => {} } = {}) {
  await mount(h(CommandPalette, { fleet: FLEET, domains: [], recent, context, onChoose, onClose }))
  const input = document.querySelector('input[role="combobox"]')
  const list = document.querySelector('[role="listbox"]')
  return { input, list, options: () => Array.from(list.querySelectorAll('[role="option"]')) }
}

test('a combobox with focus in its field, a listbox, and the highlight announced', async () => {
  const { input, list, options } = await openPalette({ recent: ['b'] })
  assert.equal(document.activeElement, input)
  assert.equal(input.getAttribute('aria-controls'), list.id)
  assert.equal(input.getAttribute('aria-expanded'), 'true')
  assert.equal(input.getAttribute('aria-autocomplete'), 'list')
  // The recent server first, highlighted.
  assert.equal(options()[0].textContent.includes('nas'), true)
  assert.equal(options()[0].getAttribute('aria-selected'), 'true')
  assert.equal(input.getAttribute('aria-activedescendant'), options()[0].id)
  assert.equal(document.querySelector('[role="dialog"]').getAttribute('aria-modal'), 'true')
})

test('arrows move the highlight and wrap; Enter chooses it', async () => {
  const chosen = []
  const { input, options } = await openPalette({ onChoose: (e) => chosen.push(e) })
  await type(input, 'db')
  assert.equal(options()[0].querySelector('.palette-option-label').textContent, 'vx-db')
  await press('ArrowDown', {}, input)
  assert.equal(input.getAttribute('aria-activedescendant'), options()[1].id)
  await press('ArrowUp', {}, input)
  await press('ArrowUp', {}, input)
  assert.equal(input.getAttribute('aria-activedescendant'), options().at(-1).id)
  await press('ArrowDown', {}, input)
  await press('Enter', {}, input)
  assert.equal(chosen.length, 1)
  assert.equal(chosen[0].kind, 'server')
  assert.equal(chosen[0].id, 'a')
})

test('a click chooses an option; nothing matching says so', async () => {
  const chosen = []
  const { input, options } = await openPalette({ onChoose: (e) => chosen.push(e) })
  await type(input, 'refresh')
  await click(options()[0])
  assert.equal(chosen[0].id, 'refresh')
  await type(input, 'zzzz')
  assert.equal(options().length, 0)
  assert.match(document.querySelector('.palette-empty').textContent, /zzzz/)
  assert.match(document.querySelector('[role="status"]').textContent, /0 results/)
})

test('Escape closes it', async () => {
  let closed = 0
  const { input } = await openPalette({ onClose: () => (closed += 1) })
  await press('Escape', {}, input)
  assert.equal(closed, 1)
})

test('a viewer is not offered what a viewer cannot do; an admin is', async () => {
  const labels = (opts) => opts.map((o) => o.querySelector('.palette-option-label').textContent)
  const viewer = await openPalette()
  const seen = labels(viewer.options())
  for (const label of ['Add server', 'Scan network', 'Audit log', 'Users', 'Open the PromQL explorer']) {
    assert.ok(!seen.includes(label), label)
  }
  assert.ok(seen.includes('Change password'))
  await cleanups.pop()()
  document.body.innerHTML = ''

  const admin = await openPalette({ context: ADMIN })
  const all = labels(admin.options())
  for (const label of ['Add server', 'Scan network', 'Audit log', 'Users', 'Enrolment codes']) {
    assert.ok(all.includes(label), label)
  }
})

test('a server page action is offered only while its button is on the page', async () => {
  const button = document.body.appendChild(document.createElement('button'))
  button.setAttribute('data-command', 'maintenance')
  const { input, options } = await openPalette({ context: { ...ADMIN, view: 'server' } })
  await type(input, 'maintenance')
  assert.equal(options()[0].querySelector('.palette-option-label').textContent, 'Plan maintenance for this server')
  await cleanups.pop()()
  document.body.innerHTML = ''
  const again = await openPalette({ context: { ...ADMIN, view: 'server' } })
  await type(again.input, 'plan maintenance')
  assert.equal(again.options().length, 0)
})

test('the shortcuts dialog lists the keys and focuses its close button', async () => {
  await mount(h(ShortcutsDialog, { onClose: () => {} }))
  const rows = Array.from(document.querySelectorAll('.shortcut-table tr'))
  assert.ok(rows.length >= 6)
  assert.ok(rows.some((r) => r.textContent.includes('Ctrl') && r.textContent.includes('⌘')))
  assert.equal(document.activeElement.getAttribute('aria-label'), 'Close')
})

/** useShortcuts under a stand-in shell that records what it was asked to do. */
function Harness({ log, view = 'fleet', search = '', paletteOpen = false }) {
  useShortcuts({
    view,
    showFleet: () => log.push('fleet'),
    search,
    onClearSearch: () => log.push('clear'),
    paletteOpen,
    onPalette: () => log.push('palette'),
    onHelp: () => log.push('help'),
  })
  return h(
    'div',
    null,
    h('input', { id: 'fleet-search', type: 'search', defaultValue: search }),
    h('button', { id: 'card', type: 'button' }, 'card'),
    h('section', { 'data-ud-key': 'alerts' }, h('div', { className: 'fired-list' }))
  )
}

test('shortcuts: / focuses the search, ? opens help, Ctrl+K and Cmd+K the palette, g o the overview', async () => {
  const log = []
  await mount(h(Harness, { log }))
  document.getElementById('card').focus()
  await press('/')
  assert.equal(document.activeElement.id, 'fleet-search')
  // Typing in it is typing, not shortcuts - except the palette's.
  await press('?')
  await press('k', { ctrlKey: true })
  document.getElementById('card').focus()
  await press('?', { shiftKey: true })
  await press('k', { metaKey: true })
  await press('g')
  await press('o')
  assert.deepEqual(log, ['fleet', 'palette', 'help', 'palette', 'fleet'])
})

test('shortcuts: g a goes to the overview and takes focus to Active alerts', async () => {
  const log = []
  await mount(h(Harness, { log }))
  document.body.focus()
  await press('g')
  await press('a')
  assert.deepEqual(log, ['fleet'])
  const panel = document.querySelector('[data-ud-key="alerts"]')
  assert.equal(document.activeElement, panel)
  // Not left behind as a tab stop.
  await inAct(() => document.getElementById('card').focus())
  assert.equal(panel.hasAttribute('tabindex'), false)
})

test('shortcuts: Escape clears the search only when nothing else would take it', async () => {
  const log = []
  await mount(h(Harness, { log, search: 'web' }))
  document.getElementById('card').focus()
  await press('Escape')
  assert.deepEqual(log, ['clear'])
  // An open menu has it.
  const menu = document.body.appendChild(document.createElement('button'))
  menu.setAttribute('aria-expanded', 'true')
  await press('Escape')
  assert.deepEqual(log, ['clear'])
})

test('shortcuts: quiet while another dialog is up, and inside the palette only Ctrl+K is theirs', async () => {
  const log = []
  await mount(h(Harness, { log }))
  const dialog = document.body.appendChild(document.createElement('div'))
  dialog.setAttribute('aria-modal', 'true')
  document.getElementById('card').focus()
  await press('/')
  await press('k', { ctrlKey: true })
  await press('?')
  assert.deepEqual(log, [])
  dialog.remove()

  await cleanups.pop()()
  document.body.innerHTML = ''
  await mount(h(Harness, { log, paletteOpen: true }))
  const palette = document.body.appendChild(document.createElement('div'))
  palette.className = 'modal modal--palette'
  palette.setAttribute('aria-modal', 'true')
  document.getElementById('card').focus()
  await press('?')
  await press('k', { ctrlKey: true })
  assert.deepEqual(log, ['palette'])
})
