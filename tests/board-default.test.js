// The board a first-time visitor gets: the owner's own wall (views.js
// DEFAULT_SPAN and DEFAULT_ORDER). Pure - lib/board.js reads them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { orderOf, reorder, spanOf } from '../src/lib/board.js'

// The order the app draws them in (BOARD_PANELS), which the default overrides.
const KEYS = ['alerts', 'servers', 'targets', 'services', 'updates', 'signed-in']

test('Servers a third beside Active alerts, Targets and Services halves, Updates across', () => {
  const spans = Object.fromEntries(KEYS.map((k) => [k, spanOf({}, k)]))
  assert.deepEqual(spans, { servers: 2, alerts: 4, targets: 3, services: 3, updates: 6, 'signed-in': 6 })
  const ordered = [...KEYS].sort((a, b) => orderOf({}, KEYS, a) - orderOf({}, KEYS, b))
  assert.deepEqual(ordered, ['servers', 'alerts', 'targets', 'services', 'updates', 'signed-in'])
})

test('a saved layout still wins over the default', () => {
  const layout = { alerts: { order: 0, span: 6 }, servers: { order: 1, span: 6 } }
  assert.equal(spanOf(layout, 'servers'), 6)
  assert.equal(orderOf(layout, KEYS, 'alerts'), 0)
})

test('moving a panel from the default renumbers from the default order', () => {
  const next = reorder({}, KEYS, 'updates', 'servers')
  const ordered = [...KEYS].sort((a, b) => orderOf(next, KEYS, a) - orderOf(next, KEYS, b))
  assert.deepEqual(ordered, ['updates', 'servers', 'alerts', 'targets', 'services', 'signed-in'])
})
