// Session state after an answer and after a failure, and what each permits.
// The rule under test: a failure never grants anything. Pure functions from
// lib/session.js; no React.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ANONYMOUS, accessOf, sameSession, sessionAfterFailure, sessionFromResponse } from '../src/lib/session.js'

const viewer = sessionFromResponse({
  authenticated: true,
  user: 'vera',
  role: 'viewer',
  is_admin: false,
  can_write: false,
  auth_required: true,
})
const admin = sessionFromResponse({ authenticated: true, user: 'ada', is_admin: true, auth_required: true })

test('a failure before any answer is anonymous and grants nothing', () => {
  const state = sessionAfterFailure(ANONYMOUS, 'Cannot reach the UniDash API')
  assert.equal(state.loading, false)
  assert.equal(state.apiUnreachable, true)
  const access = accessOf(state)
  assert.equal(access.isAdmin, false, 'the old code read this as "no accounts exist, so admin"')
  assert.equal(access.canWrite, false)
})

test('a failure after a viewer session keeps the viewer, and never makes them admin', () => {
  const state = sessionAfterFailure(viewer, 'Cannot reach the UniDash API')
  assert.equal(state.authenticated, true, 'one failed refresh does not sign anybody out')
  assert.equal(state.user, 'vera')
  assert.equal(state.apiUnreachable, true)
  const access = accessOf(state)
  assert.equal(access.isAdmin, false)
  assert.equal(access.canWrite, false)
  assert.equal(access.isViewer, true)
})

test('a failure after an admin session keeps what was known, read-only', () => {
  const access = accessOf(sessionAfterFailure(admin, 'down'))
  assert.equal(access.isAdmin, true, 'kept, not gained')
  assert.equal(access.canWrite, false, 'nothing written now could be stored')
})

test('the next answer clears the outage', () => {
  const state = sessionFromResponse({ authenticated: true, user: 'ada', auth_required: true })
  assert.equal(state.apiUnreachable, false)
  assert.equal(accessOf(state).canWrite, true)
})

test('still loading grants nothing', () => {
  assert.equal(accessOf(ANONYMOUS).isAdmin, false)
  assert.equal(accessOf(ANONYMOUS).canWrite, false)
})

test('a backend without accounts: admin, and writable only when writes are opened', () => {
  const closed = sessionFromResponse({ authenticated: false, auth_required: false })
  assert.equal(accessOf(closed).isAdmin, true)
  assert.equal(accessOf(closed).canWrite, false)
  const open = sessionFromResponse({ authenticated: false, auth_required: false, writes_open: true })
  assert.equal(accessOf(open).canWrite, true)
})

test('a degraded database is read-only for everyone', () => {
  const state = sessionFromResponse({ authenticated: true, user: 'ada', auth_required: true, degraded: true })
  assert.equal(accessOf(state).canWrite, false)
})

test('a 401 anywhere is reported so the session gets re-checked', async () => {
  const { UNAUTHORIZED_EVENT, reportUnauthorized } = await import('../src/lib/unauthorized.js')
  const heard = []
  const target = new EventTarget()
  globalThis.window = target
  target.addEventListener(UNAUTHORIZED_EVENT, (e) => heard.push(e.type))
  try {
    reportUnauthorized()
    assert.deepEqual(heard, [UNAUTHORIZED_EVENT])
  } finally {
    delete globalThis.window
  }
  // With no window (node, a worker) it is a no-op rather than a crash.
  assert.doesNotThrow(() => reportUnauthorized())
})

test('the side comes from the session, and an older backend reads as it was', () => {
  const net = sessionFromResponse({ authenticated: true, user: 'nia', role: 'domain_admin', is_admin: false, can_write: true, side: 'network', auth_required: true })
  assert.equal(net.side, 'network')
  assert.equal(sessionFromResponse({ authenticated: true, is_admin: true, side: 'all' }).side, 'all')
  // No side at all: before sides existed, every account was on the servers
  // side, and an admin on both.
  assert.equal(viewer.side, 'servers')
  assert.equal(admin.side, 'all')
  // And a value that is not a side is not trusted as one.
  assert.equal(sessionFromResponse({ authenticated: true, is_admin: false, side: 'everything' }).side, 'servers')
})

test('a side admin manages its side and is not the super admin', () => {
  const server = accessOf(sessionFromResponse({
    authenticated: true, user: 'sid', role: 'side_admin', is_admin: false, is_side_admin: true, can_write: true,
    all_domains: true, side: 'servers', auth_required: true,
  }))
  assert.equal(server.isAdmin, false, 'no audit log, no stack pages, no switch')
  assert.equal(server.isSideAdmin, true)
  assert.equal(server.adminsServers, true, 'the domain list and the enrolment codes')
  assert.equal(server.managesAccounts, true)
  assert.equal(server.holdsAllDomains, true, 'offered every domain to hand on')
  const network = accessOf(sessionFromResponse({
    authenticated: true, user: 'nia', role: 'side_admin', is_admin: false, is_side_admin: true, can_write: true,
    side: 'network', auth_required: true,
  }))
  assert.equal(network.isAdmin, false)
  assert.equal(network.adminsServers, false, 'no domains on its side, and no agents')
  assert.equal(network.managesAccounts, true, 'the network viewers')
  // A backend that names the role and not yet the flag still says what it is.
  assert.equal(accessOf(sessionFromResponse({ authenticated: true, role: 'side_admin', is_admin: false, side: 'network', auth_required: true })).isSideAdmin, true)
  assert.equal(accessOf(admin).adminsServers, true)
  assert.equal(accessOf(viewer).adminsServers, false)
  assert.equal(accessOf(sessionAfterFailure(admin, 'down')).adminsServers, true, 'kept, like isAdmin - canWrite is what goes')
})

test('a network domain moderator - from before v12 - writes and still manages no accounts', () => {
  const net = sessionFromResponse({ authenticated: true, user: 'nia', role: 'domain_admin', is_admin: false, can_write: true, side: 'network', auth_required: true })
  const access = accessOf(net)
  assert.equal(access.canWrite, true)
  assert.equal(access.managesAccounts, false, 'the account routes refuse it; the menu should not offer them')
  const servers = sessionFromResponse({ authenticated: true, user: 'dan', role: 'domain_admin', is_admin: false, can_write: true, side: 'servers', auth_required: true })
  assert.equal(accessOf(servers).managesAccounts, true)
  assert.equal(accessOf(admin).managesAccounts, true)
  assert.equal(accessOf(viewer).managesAccounts, false)
  assert.equal(accessOf(sessionAfterFailure(admin, 'down')).managesAccounts, false, 'read-only while unreachable')
})

test('the same answer twice is the same session, a granted domain list compared by what it holds', () => {
  const answer = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, domains: ['d1', 'd2'], auth_required: true }
  const first = sessionFromResponse(answer)
  const again = sessionFromResponse({ ...answer, domains: ['d1', 'd2'] })
  assert.notEqual(first.domains, again.domains, 'a new array every time')
  assert.equal(sameSession(first, again), true)
  assert.equal(sameSession(first, sessionFromResponse({ ...answer, domains: ['d1'] })), false, 'a domain taken away')
  assert.equal(sameSession(first, sessionFromResponse({ ...answer, domains: ['d2', 'd1'] })), false, 'order is what it holds too')
  assert.equal(sameSession(first, sessionFromResponse({ ...answer, degraded: true })), false)
  assert.equal(sameSession(first, sessionAfterFailure(first, 'down')), false, 'an outage is news')
  assert.equal(sameSession(sessionAfterFailure(first, 'down'), sessionAfterFailure(first, 'down')), true)
  assert.equal(sameSession(ANONYMOUS, first), false)
})
