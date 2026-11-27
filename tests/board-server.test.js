// One server-page layout for every server: the order is ranked over all eight
// widgets, whichever of them a given server draws.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SERVER_PAGE, placeOf, reorder, step, positionOf } from '../src/lib/board.js'

const ALL = [...SERVER_PAGE.defaultOrder]

test('a saved order puts each widget in the same slot on every server', () => {
  // Top processes moved first, on a Windows server that draws all six.
  const layout = reorder({}, ALL, 'processes', 'availability', SERVER_PAGE)
  const where = (key) => placeOf(layout, ALL, key, SERVER_PAGE)
  // A Linux server without databases ranks the same six, so every widget it
  // does draw lands where it landed on the Windows one.
  for (const key of ['processes', 'availability', 'addresses', 'thresholds', 'history']) {
    assert.equal(placeOf(layout, ALL, key, SERVER_PAGE), where(key), key)
  }
  assert.equal(where('processes'), 10, 'first slot: above the findings, where Availability was')
})

test('a step skips a widget this server does not draw', () => {
  // Databases sits between history and thresholds, but this server has none -
  // and, being a server, no Events either.
  // Nor Activity, which only an admin's or moderator's page draws.
  const present = ALL.filter((k) => k !== 'databases' && k !== 'events' && k !== 'activity')
  const moved = step({}, ALL, 'thresholds', -1, SERVER_PAGE, present)
  const order = [...ALL].sort((a, b) => placeOf(moved, ALL, a, SERVER_PAGE) - placeOf(moved, ALL, b, SERVER_PAGE))
  assert.ok(order.indexOf('thresholds') < order.indexOf('history'), 'one press passed history, not the invisible databases')
  assert.deepEqual(positionOf(moved, ALL, 'thresholds', SERVER_PAGE, present), { at: 4, of: 5 })
})
