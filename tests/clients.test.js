// How the API clients turn a response into an error: the status carried, the
// detail unpacked, a network failure named. fetch is stubbed; nothing here
// touches a network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AuthError, fetchSession, login } from '../src/lib/auth.js'
import { InventoryError, deleteServer, listServers, setServerName } from '../src/lib/inventory.js'

function withFetch(impl, fn) {
  const before = globalThis.fetch
  globalThis.fetch = impl
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = before
    })
}

const respond = (status, body) =>
  Promise.resolve({
    ok: status < 400,
    status,
    json: () => (body === undefined ? Promise.reject(new SyntaxError('no body')) : Promise.resolve(body)),
  })

test('auth: a 401 is an AuthError carrying the status and the server detail', async () => {
  await withFetch(
    () => respond(401, { detail: 'Wrong username or password' }),
    async () => {
      await assert.rejects(login('ada', 'nope'), (err) => {
        assert.ok(err instanceof AuthError)
        assert.equal(err.status, 401)
        assert.equal(err.message, 'Wrong username or password')
        return true
      })
    }
  )
})

test('auth: a failed fetch is "Cannot reach", with no status', async () => {
  await withFetch(
    () => Promise.reject(new TypeError('Failed to fetch')),
    async () => {
      await assert.rejects(fetchSession(), (err) => {
        assert.ok(err instanceof AuthError)
        assert.equal(err.status, null)
        assert.match(err.message, /Cannot reach the UniDash API/)
        return true
      })
    }
  )
})

test('auth: an abort is passed through untouched', async () => {
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
  await withFetch(
    () => Promise.reject(abort),
    async () => {
      await assert.rejects(fetchSession(), (err) => err === abort)
    }
  )
})

test('auth: a non-JSON error body falls back to the status', async () => {
  await withFetch(
    () => respond(502),
    async () => {
      await assert.rejects(fetchSession(), (err) => err.status === 502 && err.message === 'HTTP 502')
    }
  )
})

test('inventory: a 401 is an InventoryError carrying the status', async () => {
  await withFetch(
    () => respond(401, { detail: 'Not signed in' }),
    async () => {
      await assert.rejects(setServerName('abc', 'x'), (err) => {
        assert.ok(err instanceof InventoryError)
        assert.equal(err.status, 401)
        assert.equal(err.message, 'Not signed in')
        return true
      })
    }
  )
})

test('inventory: FastAPI validation errors are unpacked per field', async () => {
  const detail = [
    { loc: ['body', 'name'], msg: 'String should have at most 64 characters' },
    { loc: [], msg: 'something else' },
  ]
  await withFetch(
    () => respond(422, { detail }),
    async () => {
      await assert.rejects(
        setServerName('abc', 'x'.repeat(80)),
        (err) => err.status === 422 && err.message === 'name: String should have at most 64 characters; something else'
      )
    }
  )
})

test('inventory: a failed fetch is "Cannot reach", and a 204 is null', async () => {
  await withFetch(
    () => Promise.reject(new TypeError('Failed to fetch')),
    async () => {
      await assert.rejects(listServers(), (err) => err instanceof InventoryError && err.status === null)
    }
  )
  await withFetch(
    () => Promise.resolve({ ok: true, status: 204, json: () => Promise.reject(new Error('no body')) }),
    async () => {
      assert.equal(await deleteServer('abc'), null)
    }
  )
})
