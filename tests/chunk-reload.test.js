// Reloading once for a chunk a redeploy renamed, and never in a loop.
// sessionStorage and window.location are stubbed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clearReloadFlag, isChunkLoadError, reloadOnce } from '../src/lib/chunkReload.js'

function withBrowser({ storage = new Map(), throwing = false } = {}, fn) {
  const reloads = { count: 0 }
  const saved = { sessionStorage: globalThis.sessionStorage, window: globalThis.window }
  globalThis.sessionStorage = throwing
    ? {
        getItem() {
          throw new Error('SecurityError')
        },
        setItem() {
          throw new Error('SecurityError')
        },
        removeItem() {
          throw new Error('SecurityError')
        },
      }
    : {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      }
  globalThis.window = { location: { reload: () => (reloads.count += 1) } }
  try {
    fn(reloads, storage)
  } finally {
    globalThis.sessionStorage = saved.sessionStorage
    globalThis.window = saved.window
  }
}

test('the first chunk failure reloads, the second in the same tab does not', () => {
  withBrowser({}, (reloads) => {
    assert.equal(reloadOnce(), true)
    assert.equal(reloads.count, 1)
    assert.equal(reloadOnce(), false, 'a broken build must not reload in a loop')
    assert.equal(reloads.count, 1)
  })
})

test('clearing the flag after a good mount allows the next deploy its reload', () => {
  withBrowser({}, (reloads) => {
    reloadOnce()
    clearReloadFlag()
    assert.equal(reloadOnce(), true)
    assert.equal(reloads.count, 2)
  })
})

test('storage that throws still gets one attempt', () => {
  withBrowser({ throwing: true }, (reloads) => {
    assert.equal(reloadOnce(), true)
    assert.equal(reloads.count, 1)
    assert.doesNotThrow(() => clearReloadFlag())
  })
})

test('isChunkLoadError recognises each browser wording, and nothing else', () => {
  assert.ok(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /assets/x.js')))
  assert.ok(isChunkLoadError(new TypeError('Importing a module script failed.')))
  assert.ok(isChunkLoadError({ name: 'ChunkLoadError', message: '' }))
  assert.ok(isChunkLoadError(new ReferenceError('__VITE_PRELOAD__ is not defined')))
  assert.ok(!isChunkLoadError(new TypeError('Cannot read properties of undefined')))
  assert.ok(!isChunkLoadError(null))
})
