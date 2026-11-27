// lib/inventory.js pickActiveAddress: the one address a machine is shown at.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_ADDRESSES, pickActiveAddress } from '../src/lib/inventory.js'

const office = { address: '172.23.4.91', health: 'up' }
const home = { address: '192.168.1.2', health: 'up' }

test('a machine keeps two addresses at most', () => {
  assert.equal(MAX_ADDRESSES, 2)
})

test('the one answering is shown, whichever it is in the list', () => {
  assert.equal(pickActiveAddress([{ ...office, health: 'down' }, home]).address, '192.168.1.2')
  assert.equal(pickActiveAddress([office, { ...home, health: 'down' }]).address, '172.23.4.91')
})

test('both answering: the one the machine reported most recently', () => {
  const seen = { '172.23.4.91': '2026-09-25T08:00:00Z', '192.168.1.2': '2026-09-25T20:00:00Z' }
  assert.equal(pickActiveAddress([office, home], seen).address, '192.168.1.2')
  assert.equal(pickActiveAddress([home, office], seen).address, '192.168.1.2')
})

test('both answering and reported together, or never: the inventory order, primary first', () => {
  const same = { '172.23.4.91': '2026-09-25T20:00:00Z', '192.168.1.2': '2026-09-25T20:00:00Z' }
  assert.equal(pickActiveAddress([office, home], same).address, '172.23.4.91')
  assert.equal(pickActiveAddress([office, home], {}).address, '172.23.4.91')
})

test('neither answering: the most recently reported', () => {
  const down = [{ ...office, health: 'down' }, { ...home, health: 'down' }]
  const seen = { '192.168.1.2': '2026-09-25T20:00:00Z' }
  assert.equal(pickActiveAddress(down, seen).address, '192.168.1.2')
})

test('no addresses is null, not a throw', () => {
  assert.equal(pickActiveAddress([]), null)
  assert.equal(pickActiveAddress(undefined), null)
})
