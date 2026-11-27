// lib/early.js: a request started before the code that wants it has loaded,
// handed to the first ask for it and to nobody after.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { earlySettled, startEarly, takeEarly, takeSettled } from '../src/lib/early.js'

test('the first ask takes the early answer, the next one does not', async () => {
  let calls = 0
  startEarly('t1', () => {
    calls += 1
    return Promise.resolve('answer')
  }, 1000)
  assert.equal(await takeEarly('t1', 1500), 'answer')
  assert.equal(takeEarly('t1', 1600), null)
  assert.equal(calls, 1)
})

test('a second start while one is waiting does not ask again', () => {
  let calls = 0
  const request = () => {
    calls += 1
    return Promise.resolve(calls)
  }
  startEarly('t2', request, 0)
  startEarly('t2', request, 10)
  assert.equal(calls, 1)
  takeEarly('t2', 20)
})

test('a stale early answer is dropped, so the caller asks the network', () => {
  startEarly('t3', () => Promise.resolve('old'), 0)
  assert.equal(takeEarly('t3', 60_000), null)
  // ...and it is gone, not waiting for the next caller.
  assert.equal(takeEarly('t3', 60_001), null)
})

test('a failed early request reaches whoever takes it, and nobody else', async () => {
  startEarly('t4', () => Promise.reject(new Error('down')), 0)
  await assert.rejects(takeEarly('t4', 1), /down/)
})

test('nothing started means nothing to take', () => {
  assert.equal(takeEarly('never'), null)
})

test('an answer already in is taken whole, once; one in flight is left for takeEarly', async () => {
  startEarly('t5', () => Promise.resolve({ rows: [1] }), 0)
  assert.equal(takeSettled('t5', 1), null, 'not settled until the promise has resolved')
  await earlySettled(['t5'], 1000)
  assert.deepEqual(takeSettled('t5', 2), { value: { rows: [1] } })
  assert.equal(takeSettled('t5', 3), null)
  assert.equal(takeEarly('t5', 4), null)
})

test('a failed early answer is not a starting state', async () => {
  startEarly('t6', () => Promise.reject(new Error('down')), 0)
  await earlySettled(['t6'], 1000)
  assert.equal(takeSettled('t6', 1), null)
})

test('earlySettled gives up at its cap and never rejects', async () => {
  startEarly('t7', () => new Promise(() => {}), 0)
  const started = Date.now()
  await earlySettled(['t7', 'nothing-under-this-key'], 30)
  assert.ok(Date.now() - started < 1000)
  takeEarly('t7')
})
