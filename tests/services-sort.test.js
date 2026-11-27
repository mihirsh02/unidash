// Sorting the running-services list by a clicked column heading.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { sortServiceUsage } from '../src/lib/fleet.js'

const ROWS = [
  { label: 'BESClient', cpu: 2.0, memory: 10.2e6 },
  { label: 'CSFalconService', cpu: 1.4, memory: 60.4e6 },
  { label: 'WSearch', cpu: 1.0, memory: 48.6e6 },
  { label: 'Idle', cpu: 0, memory: 1e6 },
  { label: 'Spooler', cpu: null, memory: null },
]

const names = (list) => list.map((r) => r.label)

test('CPU descending is the default order', () => {
  assert.deepEqual(names(sortServiceUsage(ROWS)), [
    'BESClient',
    'CSFalconService',
    'WSearch',
    'Idle',
    'Spooler',
  ])
})

test('each column sorts both ways', () => {
  assert.deepEqual(names(sortServiceUsage(ROWS, { key: 'cpu', dir: 'asc' })).slice(0, 4), [
    'Idle',
    'WSearch',
    'CSFalconService',
    'BESClient',
  ])
  assert.deepEqual(names(sortServiceUsage(ROWS, { key: 'memory', dir: 'desc' })).slice(0, 2), [
    'CSFalconService',
    'WSearch',
  ])
  assert.deepEqual(names(sortServiceUsage(ROWS, { key: 'name', dir: 'asc' })), [
    'BESClient',
    'CSFalconService',
    'Idle',
    'Spooler',
    'WSearch',
  ])
  assert.deepEqual(names(sortServiceUsage(ROWS, { key: 'name', dir: 'desc' }))[0], 'WSearch')
})

test('a service with no figure sorts last in BOTH directions', () => {
  // The point of the rule: ascending by CPU would otherwise open with every
  // unmeasured row and bury the real zeroes, which are what was asked for.
  for (const dir of ['asc', 'desc']) {
    for (const key of ['cpu', 'memory']) {
      const last = names(sortServiceUsage(ROWS, { key, dir })).at(-1)
      assert.equal(last, 'Spooler', `${key} ${dir}: unmeasured row must be last`)
    }
  }
})

test('a real zero is not treated as missing', () => {
  const asc = names(sortServiceUsage(ROWS, { key: 'cpu', dir: 'asc' }))
  assert.equal(asc[0], 'Idle', '0% is a reading and sorts first ascending')
  assert.ok(asc.indexOf('Idle') < asc.indexOf('Spooler'))
})

test('memory breaks a CPU tie, then the name', () => {
  const tied = [
    { label: 'b-small', cpu: 5, memory: 10 },
    { label: 'a-big', cpu: 5, memory: 900 },
    { label: 'c-same', cpu: 5, memory: 10 },
  ]
  assert.deepEqual(names(sortServiceUsage(tied, { key: 'cpu', dir: 'desc' })), [
    'a-big',
    'b-small',
    'c-same',
  ])
})

test('the order is stable across refreshes, whatever order the rows arrive in', () => {
  // The list is rebuilt from Prometheus every tick and the rows come back in
  // no particular order; identical readings must not shuffle under the cursor.
  const shuffled = [ROWS[3], ROWS[1], ROWS[4], ROWS[0], ROWS[2]]
  assert.deepEqual(names(sortServiceUsage(ROWS)), names(sortServiceUsage(shuffled)))
})

test('the input array is not mutated', () => {
  const before = names(ROWS)
  sortServiceUsage(ROWS, { key: 'name', dir: 'desc' })
  assert.deepEqual(names(ROWS), before)
})

test('an empty or unknown sort falls back to the default rather than throwing', () => {
  assert.deepEqual(sortServiceUsage([], {}), [])
  assert.equal(names(sortServiceUsage(ROWS, { key: 'nonsense', dir: 'desc' }))[0], 'BESClient')
})
