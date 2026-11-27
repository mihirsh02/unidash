// Optimistic edits: layered per field, settled one at a time, and rolled back
// one at a time. Pure functions from lib/optimistic.js; no React.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EDIT_LIMIT_MS, ackEdit, addEdit, applyEdits, removeEdit, settleEdits } from '../src/lib/optimistic.js'

const agrees = (_key, actual, expected) => JSON.stringify(actual ?? null) === JSON.stringify(expected ?? null)
const rows = [
  { id: 'a', name: 'old', domain: null },
  { id: 'b', name: 'other', domain: null },
]

test('a rename then a domain change both show, neither replacing the other', () => {
  let edits = addEdit({}, 'a', 1, { fields: { name: 'new' } })
  edits = addEdit(edits, 'a', 2, { fields: { domain: 'prod' } })
  const [a, b] = applyEdits(rows, edits)
  assert.deepEqual(a, { id: 'a', name: 'new', domain: 'prod' })
  assert.equal(b, rows[1], 'an untouched row is passed through as is')
})

test('rolling back the second edit keeps the first', () => {
  let edits = addEdit({}, 'a', 1, { fields: { name: 'new' } })
  edits = addEdit(edits, 'a', 2, { fields: { domain: 'prod' } })
  edits = removeEdit(edits, 'a', 2)
  assert.deepEqual(applyEdits(rows, edits)[0], { id: 'a', name: 'new', domain: null })
  edits = removeEdit(edits, 'a', 1)
  assert.deepEqual(edits, {}, 'the last edit gone takes the server entry with it')
})

test('removing an edit that is not there returns the same object', () => {
  const edits = addEdit({}, 'a', 1, { fields: { name: 'new' } })
  assert.equal(removeEdit(edits, 'a', 99), edits)
  assert.equal(removeEdit(edits, 'zzz', 1), edits)
})

test('a deletion hides the row until it is rolled back', () => {
  let edits = addEdit({}, 'b', 1, { deleted: true })
  assert.deepEqual(applyEdits(rows, edits).map((r) => r.id), ['a'])
  edits = removeEdit(edits, 'b', 1)
  assert.deepEqual(applyEdits(rows, edits).map((r) => r.id), ['a', 'b'])
})

test('each edit settles on its own when the inventory agrees with it', () => {
  let edits = addEdit({}, 'a', 1, { fields: { name: 'new' } })
  edits = addEdit(edits, 'a', 2, { fields: { domain: 'prod' } })
  // The rename has landed; the domain change has not.
  const fetched = [{ id: 'a', name: 'new', domain: null }]
  edits = settleEdits(edits, fetched, agrees)
  assert.deepEqual(edits.a.map((e) => e.token), [2])
  assert.deepEqual(applyEdits(fetched, edits)[0], { id: 'a', name: 'new', domain: 'prod' })
})

test('nothing settled returns the same object, so a state updater does not re-render', () => {
  const edits = addEdit({}, 'a', 1, { fields: { name: 'new' } })
  assert.equal(settleEdits(edits, rows, agrees), edits)
})

test('an older edit to the same field goes when a newer one settles', () => {
  let edits = addEdit({}, 'a', 1, { fields: { name: 'first' } })
  edits = addEdit(edits, 'a', 2, { fields: { name: 'second' } })
  edits = settleEdits(edits, [{ id: 'a', name: 'second', domain: null }], agrees)
  assert.deepEqual(edits, {}, '"first" can never agree again and must not resurface')
})

test('a deletion settles once the row is gone', () => {
  const edits = addEdit({}, 'b', 1, { deleted: true })
  assert.deepEqual(settleEdits(edits, [rows[0]], agrees), {})
})

// --- Settling on the server's answer, and on a time limit --------------------

test('an acknowledged edit settles on the first read sent after its write, agreeing or not', () => {
  // The page guessed the merged address order; the API orders by freshness.
  let edits = addEdit({}, 'a', 1, { fields: { addresses: ['10.0.0.1', '10.0.0.2'] } }, 1000)
  const served = [{ id: 'a', addresses: ['10.0.0.2', '10.0.0.1'] }]
  // A read that was already out before the write succeeded does not count.
  assert.equal(settleEdits(edits, served, agrees, { answeredFor: 4, now: 1500 }), edits)
  edits = ackEdit(edits, 'a', 1, 5)
  assert.equal(settleEdits(edits, served, agrees, { answeredFor: 4, now: 1500 }), edits, 'answer to an older read')
  assert.deepEqual(settleEdits(edits, served, agrees, { answeredFor: 5, now: 1500 }), {}, 'the server wins')
})

test('an edit whose request has not come back is not settled by a read', () => {
  const edits = addEdit({}, 'a', 1, { fields: { name: 'guess' } }, 1000)
  assert.equal(settleEdits(edits, rows, agrees, { answeredFor: 99, now: 2000 }), edits)
})

test('any edit gives way to the server after EDIT_LIMIT_MS', () => {
  const edits = addEdit({}, 'a', 1, { fields: { name: 'guess' } }, 1000)
  assert.equal(settleEdits(edits, rows, agrees, { now: 1000 + EDIT_LIMIT_MS - 1 }), edits)
  assert.deepEqual(settleEdits(edits, rows, agrees, { now: 1000 + EDIT_LIMIT_MS }), {})
})

test('ackEdit marks only its own edit and leaves an unknown token alone', () => {
  let edits = addEdit({}, 'a', 1, { fields: { name: 'n' } }, 0)
  edits = addEdit(edits, 'a', 2, { fields: { domain: 'd' } }, 0)
  const acked = ackEdit(edits, 'a', 2, 7)
  assert.deepEqual(acked.a.map((e) => e.ack), [undefined, 7])
  assert.equal(ackEdit(edits, 'a', 99, 7), edits)
  assert.equal(ackEdit(edits, 'zzz', 1, 7), edits)
})
