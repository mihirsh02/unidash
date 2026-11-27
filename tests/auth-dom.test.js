// The session provider (hooks/useAuth.js) against a real DOM and a stubbed
// /api/auth/session: a re-check whose answer has not changed - the window
// regaining focus, the minute's keepalive - leaves the page alone, and one
// that has changed reaches it. And the two ways a session is asked again
// without anyone pressing anything: a poll's 401, and an API coming back.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct } from './support/dom.js'
import { UNAUTHORIZED_EVENT } from '../src/lib/unauthorized.js'

let h
let AuthProvider
let useAuth
let session = null
let asked = 0
const cleanups = []

before(async () => {
  installDom()
  globalThis.fetch = async (url) => {
    const path = new URL(String(url), 'http://localhost').pathname
    if (path === '/api/auth/session') {
      asked += 1
      if (session === 'down') throw new TypeError('Failed to fetch')
      // A new object, with a new domains array, on every answer - as the
      // network gives them.
      return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(session)) }
    }
    return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({ detail: 'not in this test' }) }
  }
  ;({ createElement: h } = await import('react'))
  ;({ AuthProvider, default: useAuth } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  session = null
  asked = 0
  document.body.innerHTML = ''
})

const settle = (ms = 30) => inAct(() => new Promise((r) => setTimeout(r, ms)))

test('a re-check with the same answer re-renders nothing; a changed one does', async () => {
  session = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, domains: ['d1'], auth_required: true }
  const seen = []
  function Probe() {
    const auth = useAuth()
    seen.push(auth.domains)
    return null
  }
  const view = await render(h(AuthProvider, null, h(Probe)))
  cleanups.push(view.unmount)
  await settle()
  const renders = seen.length
  const domains = seen.at(-1)
  assert.deepEqual(domains, ['d1'])

  // Coming back to the window asks again (refresh); the answer is the same.
  await inAct(() => window.dispatchEvent(new window.Event('focus')))
  await settle()
  assert.equal(asked, 2, 'the focus did ask')
  assert.equal(seen.length, renders, 'nothing re-rendered')
  assert.ok(seen.at(-1) === domains, 'the same domains, the same array')

  session = { ...session, domains: ['d1', 'd2'] }
  await inAct(() => window.dispatchEvent(new window.Event('focus')))
  await settle()
  assert.ok(seen.length > renders, 'a changed answer reaches the page')
  assert.deepEqual(seen.at(-1), ['d1', 'd2'])
})

test('a 401 from a poll asks the session again, once however many arrive together', async () => {
  session = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true }
  let latest
  function Probe() {
    latest = useAuth()
    return null
  }
  const view = await render(h(AuthProvider, null, h(Probe)))
  cleanups.push(view.unmount)
  await settle()
  assert.equal(asked, 1)
  session = { authenticated: false, auth_required: true }
  await inAct(() => {
    for (let i = 0; i < 5; i += 1) window.dispatchEvent(new window.Event(UNAUTHORIZED_EVENT))
  })
  await settle()
  assert.equal(asked, 2, 'one question for the lot')
  assert.equal(latest.authenticated, false, 'and the answer reaches the page')
})

test('while the API is not answering, coming back to the tab asks again, and the answer clears it', async () => {
  session = 'down'
  let latest
  function Probe() {
    latest = useAuth()
    return null
  }
  const view = await render(h(AuthProvider, null, h(Probe)))
  cleanups.push(view.unmount)
  await settle()
  assert.equal(latest.apiUnreachable, true)
  session = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true }
  await inAct(() => document.dispatchEvent(new window.Event('visibilitychange')))
  await settle()
  assert.equal(latest.apiUnreachable, false)
  assert.equal(latest.user, 'vera')
})
