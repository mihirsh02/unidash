// A stored preference is a hint, never a crash: unreadable, invalid or
// hand-edited values fall back. localStorage is stubbed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readStored, writeStored } from '../src/lib/storage.js'
import { sanitizeLayout } from '../src/lib/views.js'

function withStorage(entries, fn, { throwing = false } = {}) {
  const saved = globalThis.window
  const map = new Map(entries)
  globalThis.window = {
    localStorage: throwing
      ? {
          getItem() {
            throw new Error('SecurityError')
          },
          setItem() {
            throw new Error('QuotaExceededError')
          },
        }
      : { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, v) },
  }
  try {
    fn(map)
  } finally {
    globalThis.window = saved
  }
}

test('readStored falls back on missing, corrupt, invalid and throwing values', () => {
  withStorage([['unidash.bad', '{not json'], ['unidash.num', '42'], ['unidash.str', '"x"']], () => {
    assert.equal(readStored('missing', 7), 7)
    assert.equal(readStored('bad', 7), 7, 'corrupt JSON')
    assert.equal(readStored('num', 7, (v) => v < 10), 7, 'rejected by the validator')
    assert.equal(readStored('num', 7, Number.isInteger), 42)
    assert.equal(
      readStored('str', 7, () => {
        throw new Error('validator bug')
      }),
      7,
      'a validator that throws is a rejection, not a crash'
    )
  })
  withStorage([], () => assert.equal(readStored('any', 'fallback'), 'fallback'), { throwing: true })
})

test('writeStored swallows a full or blocked store', () => {
  withStorage([], () => assert.doesNotThrow(() => writeStored('k', { a: 1 })), { throwing: true })
  withStorage([], (map) => {
    writeStored('k', { a: 1 })
    assert.equal(map.get('unidash.k'), '{"a":1}')
  })
})

test('sanitizeLayout keeps only well-formed entries and fields', () => {
  const spans = [2, 3, 4, 6]
  assert.deepEqual(sanitizeLayout(null, spans), {})
  assert.deepEqual(sanitizeLayout([1, 2], spans), {})
  assert.deepEqual(sanitizeLayout('servers', spans), {})
  const parsed = JSON.parse(
    '{"servers":{"span":6,"order":1,"view":"table","hidden":false},' +
      '"alerts":{"span":"wide","order":null,"hidden":true},' +
      '"services":{"hidden":true},' +
      '"targets":"x","updates":null,"__proto__":{"span":2}}'
  )
  const out = sanitizeLayout(parsed, spans)
  // Active alerts is pinned (views.js PINNED_PANELS): its stored hidden flag
  // is dropped, where an ordinary panel's is kept.
  assert.deepEqual(out, {
    servers: { span: 6, order: 1, view: 'table' },
    alerts: {},
    services: { hidden: true },
  })
  assert.equal(Object.getPrototypeOf(out), Object.prototype)
})
