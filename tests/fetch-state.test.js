// What a fetch hook keeps when a request fails, when it starts a new one, and
// the stale-data line built from both. Pure functions from lib/fetchState.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  initialFetchState,
  isUnreachable,
  nextRequest,
  settleFetch,
  staleMessage,
} from '../src/lib/fetchState.js'

const servers = [{ id: 'a' }, { id: 'b' }]

test('a failure keeps the last good data and when it was taken', () => {
  let state = initialFetchState([])
  state = settleFetch(state, 'k1', { data: servers }, 1000)
  assert.deepEqual(state, { data: servers, error: null, unreachable: false, at: 1000, key: 'k1' })

  state = settleFetch(state, 'k2', { error: Object.assign(new Error('Cannot reach the UniDash API'), { status: null }) }, 2000)
  assert.equal(state.data, servers, 'one failed /api/servers must not empty the fleet')
  assert.equal(state.at, 1000, '`at` still says when the data on screen arrived')
  assert.equal(state.error, 'Cannot reach the UniDash API')
  assert.equal(state.unreachable, true)
  assert.equal(state.key, 'k2', 'the failed key is settled, so it is not loading forever')
})

test('a failure before anything arrived leaves the starting value', () => {
  const state = settleFetch(initialFetchState([]), 'k1', { error: new Error('HTTP 500') }, 5)
  assert.deepEqual(state.data, [])
  assert.equal(state.at, null)
  assert.equal(state.unreachable, false, 'a 500 is an answer, not silence')
})

test('the next success clears the error', () => {
  let state = settleFetch(initialFetchState([]), 'k1', { error: new Error('Cannot reach Prometheus') })
  state = settleFetch(state, 'k2', { data: servers }, 9)
  assert.equal(state.error, null)
  assert.equal(state.unreachable, false)
  assert.equal(state.at, 9)
})

test('isUnreachable: silence and gateway errors, not refusals', () => {
  assert.equal(isUnreachable({ message: 'Cannot reach the UniDash API', status: null }), true)
  assert.equal(isUnreachable({ message: 'Cannot reach Prometheus', status: 502 }), true)
  assert.equal(isUnreachable({ message: 'HTTP 504', status: 504 }), true)
  assert.equal(isUnreachable({ message: 'Sign in to see this', status: 401 }), false)
  assert.equal(isUnreachable({ message: 'HTTP 500', status: 500 }), false)
  assert.equal(isUnreachable(new TypeError('x is undefined')), false)
})

test('a tick does not abort a request still running for the same question', () => {
  assert.equal(nextRequest(null, 'fleet'), 'start')
  assert.equal(nextRequest({ identity: 'fleet' }, 'fleet'), 'wait')
  assert.equal(nextRequest({ identity: 'instant|now|up' }, 'instant|now|cpu'), 'start')
})

test('staleMessage names one source and the older timestamp', () => {
  const at = (ms) => `T${ms}`
  assert.equal(staleMessage({ down: false }, { down: false }, at), null)
  assert.equal(
    staleMessage({ down: true, at: 500 }, { down: false, at: 100 }, at),
    'Showing data from T500 — the API is not answering. Retrying.'
  )
  assert.equal(
    staleMessage({ down: false, at: 500 }, { down: true, at: 100 }, at),
    'Showing data from T100 — Prometheus is not answering. Retrying.'
  )
  assert.equal(
    staleMessage({ down: true, at: 500 }, { down: true, at: 100 }, at),
    'Showing data from T100 — the API is not answering. Retrying.',
    'Prometheus is reached through the API, so only the API is named'
  )
  assert.equal(staleMessage({ down: true, at: null }, { down: false }, at), 'The API is not answering. Retrying.')
})
