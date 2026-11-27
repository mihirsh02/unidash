// The network side's board (lib/board.js NETWORK): its own panels, defaults
// and stored layout, so arranging one side never moves the other - checked
// as data, and against a real provider in jsdom.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct } from './support/dom.js'
import {
  NETWORK,
  OVERVIEW,
  SCOPES,
  SERVER_PAGE,
  hasViews,
  hiddenOf,
  orderOf,
  reorder,
  spanOf,
  toggleHidden,
  viewOf,
} from '../src/lib/board.js'

const KEYS = NETWORK.panels.map((p) => p.key)

test('the network board keeps its layout under a key of its own', () => {
  assert.equal(SCOPES.network, NETWORK)
  const keys = [OVERVIEW.storageKey, SERVER_PAGE.storageKey, NETWORK.storageKey]
  assert.equal(new Set(keys).size, 3)
  assert.equal(NETWORK.storageKey, 'networkLayout')
})

test('it starts as drawn: Devices a third beside Active alerts, then halves', () => {
  assert.deepEqual(KEYS, [
    'devices', 'alerts', 'portsDown', 'busiest', 'errors', 'targets', 'ups', 'pdu', 'sensors', 'nas',
  ])
  assert.equal(spanOf({}, 'devices', NETWORK), 2)
  assert.equal(spanOf({}, 'alerts', NETWORK), 4)
  for (const key of KEYS.slice(2)) assert.equal(spanOf({}, key, NETWORK), 3, key)
  // A panel with no saved place sorts where the page draws it.
  assert.deepEqual(KEYS.map((k) => orderOf({}, KEYS, k, NETWORK)), KEYS.map((_, i) => i))
})

test('Devices and Active alerts cannot be hidden; the rest can', () => {
  const layout = {}
  assert.equal(toggleHidden(layout, 'devices', NETWORK), layout)
  assert.equal(toggleHidden(layout, 'alerts', NETWORK), layout)
  assert.ok(!hiddenOf({ devices: { hidden: true } }, 'devices', NETWORK))
  const hidden = toggleHidden({}, 'portsDown', NETWORK)
  assert.ok(hiddenOf(hidden, 'portsDown', NETWORK))
})

test('the card and list views ride on the panels that are the overview\'s own', () => {
  assert.ok(hasViews('devices', NETWORK) && hasViews('alerts', NETWORK) && hasViews('targets', NETWORK))
  assert.ok(!hasViews('portsDown', NETWORK) && !hasViews('ups', NETWORK))
  // Devices draws the Servers panel's cards, so it has the card catalogue.
  assert.equal(viewOf({}, 'devices', null, NETWORK), 'grid')
  assert.equal(viewOf({ devices: { view: 'table' } }, 'devices', null, NETWORK), 'table')
  assert.equal(viewOf({}, 'alerts', null, NETWORK), 'rows')
  assert.equal(viewOf({}, 'busiest', 'table', NETWORK), undefined)
  // The other boards read their views as they always did.
  assert.equal(hasViews('servers', OVERVIEW), true)
  assert.equal(hasViews('history', SERVER_PAGE), false)
})

test('a move is a move on this board alone', () => {
  const moved = reorder({}, KEYS, 'targets', 'devices', NETWORK)
  assert.equal(orderOf(moved, KEYS, 'targets', NETWORK), 0)
  assert.equal(orderOf(moved, KEYS, 'devices', NETWORK), 1)
})

// --- In a provider ------------------------------------------------------------

let h
let BoardLayoutProvider
let BoardSlot
let BoardPanel
let useBoardLayout
let mounted = null

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  ;({ BoardLayoutProvider, BoardSlot, default: useBoardLayout } = await import('../src/hooks/useBoardLayout.js'))
  ;({ default: BoardPanel } = await import('../src/components/BoardPanel.jsx'))
})

afterEach(async () => {
  await mounted?.unmount()
  mounted = null
  seen.length = 0
  localStorage.clear()
  document.body.innerHTML = ''
  document.documentElement.removeAttribute('data-ud-board')
  document.documentElement.removeAttribute('data-ud-overview')
})

const seen = []
const boards = () => seen.at(-1)
function Grab() {
  seen.push({ network: useBoardLayout('network'), overview: useBoardLayout('overview') })
  return null
}

const panel = (id, scope) =>
  h(BoardSlot, { id, scope, key: id }, h(BoardPanel, { className: 'panel' }, h('div', { className: 'panel-head' }, id)))

async function mountNetwork(keys = ['devices', 'alerts', 'portsDown']) {
  mounted = await render(h(BoardLayoutProvider, null, h(Grab), ...keys.map((k) => panel(k, 'network'))))
  return mounted.container
}

test('the network overview is a board: its panels are on the grid, in their own places', async () => {
  const root = await mountNetwork()
  assert.equal(document.documentElement.getAttribute('data-ud-overview'), 'on')
  const devices = root.querySelector('[data-ud-key="devices"]')
  assert.ok(devices, 'the Devices panel carries its key')
  assert.equal(devices.getAttribute('data-ud-span'), '2')
  assert.equal(devices.getAttribute('data-ud-view'), 'grid')
  assert.equal(root.querySelector('[data-ud-key="portsDown"]').getAttribute('data-ud-view'), null)
  assert.deepEqual(boards().network.present, ['devices', 'alerts', 'portsDown'])
  assert.deepEqual(boards().overview.present, [])
})

test('arranging the network side is stored apart, and its Stacked does not stack the servers', async () => {
  await mountNetwork()
  await inAct(() => boards().network.setEdit(true))
  await inAct(() => boards().network.setSpan('portsDown', 6))
  await inAct(() => boards().network.setSetting('board', 'off'))
  assert.equal(document.documentElement.getAttribute('data-ud-board'), 'off')
  const stored = JSON.parse(localStorage.getItem('unidash.networkLayout'))
  assert.deepEqual(stored, { portsDown: { span: 6 } })
  assert.equal(localStorage.getItem('unidash.layout'), '{}')
  assert.equal(JSON.parse(localStorage.getItem('unidash.networkBoard')), 'off')
  // The servers' overview keeps its own switch where it was.
  assert.equal(JSON.parse(localStorage.getItem('unidash.board')), 'on')
  assert.equal(boards().overview.board, 'on')
  assert.equal(boards().network.board, 'off')
  // Undo takes back the switch and the width, in that order.
  await inAct(() => boards().network.undo())
  assert.equal(document.documentElement.getAttribute('data-ud-board'), 'on')
  await inAct(() => boards().network.undo())
  assert.deepEqual(JSON.parse(localStorage.getItem('unidash.networkLayout')), {})
})

test('with the servers\' overview on screen, its own switches are the ones in force', async () => {
  localStorage.setItem('unidash.networkBoard', JSON.stringify('off'))
  mounted = await render(h(BoardLayoutProvider, null, h(Grab), panel('servers', 'overview'), panel('alerts', 'overview')))
  assert.equal(document.documentElement.getAttribute('data-ud-board'), 'on')
  assert.equal(document.documentElement.getAttribute('data-ud-overview'), 'on')
  assert.deepEqual(boards().network.present, [])
})
