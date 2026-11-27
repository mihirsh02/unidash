// The background mark (lib/background.js): every poll carries it, so the API
// does not renew the session on it; writes, sign-in and the keepalive do not.
// fetch is stubbed; nothing here touches a network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BACKGROUND_HEADER, withBackground } from '../src/lib/background.js'
import { fetchTargets, queryBatch, queryInstant, queryRange } from '../src/lib/prometheus.js'
import { fetchAlerts } from '../src/lib/alertmanager.js'
import { fetchDomains, listServers, setServerName } from '../src/lib/inventory.js'
import { fetchSession, login } from '../src/lib/auth.js'
import { fetchApiHealth, fetchConfig } from '../src/lib/diagnostics.js'

/** Run `fn` with fetch recording each request's headers; returns them. */
async function headersOf(fn, body = { status: 'success', data: { result: [], activeTargets: [] } }) {
  const seen = []
  const beforeFetch = globalThis.fetch
  const beforeWindow = globalThis.window
  globalThis.window = { location: { origin: 'http://unidash.test' } }
  globalThis.fetch = (_url, init = {}) => {
    seen.push(init.headers || {})
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })
  }
  try {
    await fn()
  } finally {
    globalThis.fetch = beforeFetch
    globalThis.window = beforeWindow
  }
  return seen
}

const marked = (headers) => headers[BACKGROUND_HEADER] === '1'

test('withBackground adds the mark without touching the object it was given', () => {
  const base = { Accept: 'application/json' }
  const out = withBackground(base)
  assert.equal(out[BACKGROUND_HEADER], '1')
  assert.equal(base[BACKGROUND_HEADER], undefined)
  assert.equal(withBackground(base, false), base)
})

test('every Prometheus read the refresh clock sends is marked', async () => {
  const seen = await headersOf(async () => {
    await queryInstant('up', 1)
    await queryRange('up', { start: 0, end: 60, step: 15 })
    await queryBatch({ a: 'up' }, 1)
    await fetchTargets()
  })
  assert.equal(seen.length, 4)
  assert.ok(seen.every(marked))
})

test('a query somebody ran by hand goes out unmarked', async () => {
  const seen = await headersOf(async () => {
    await queryInstant('up', 1, undefined, { background: false })
    await queryRange('up', { start: 0, end: 60, step: 15 }, undefined, { background: false })
  })
  assert.equal(seen.length, 2)
  assert.ok(seen.every((h) => !marked(h)))
})

test('alert, inventory and diagnostics polls are marked', async () => {
  const seen = await headersOf(async () => {
    await fetchAlerts()
    await listServers()
    await fetchDomains()
    await fetchApiHealth()
    await fetchConfig()
  }, [])
  assert.equal(seen.length, 5)
  assert.ok(seen.every(marked))
})

test('writes, sign-in and the keepalive renew the session: unmarked', async () => {
  const seen = await headersOf(async () => {
    await setServerName('a', 'new')
    await login('ada', 'pw')
    await fetchSession()
  }, {})
  assert.equal(seen.length, 3)
  assert.ok(seen.every((h) => !marked(h)))
})

test('a session re-check sent by a timer asks without renewing', async () => {
  const [h] = await headersOf(() => fetchSession(undefined, { background: true }), {})
  assert.ok(marked(h))
})
