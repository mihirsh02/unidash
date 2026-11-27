// Account roles (src/lib/accountRoles.js): what each is called, and which
// ones each caller is offered to hand out. The API decides the same with
// accounts._guard_creates (backend/tests/test_side_admins.py); this is the
// list the Users dialog draws its role select from.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { accountRoleLabel, isAccountRole, isScopedRole, reachOf, rolesToGive } from '../src/lib/accountRoles.js'

test('the side admin is named for its side', () => {
  assert.equal(accountRoleLabel('side_admin', 'servers'), 'Server admin')
  assert.equal(accountRoleLabel('side_admin', 'network'), 'Network admin')
  assert.equal(accountRoleLabel('admin', 'all'), 'Super Admin')
  assert.equal(accountRoleLabel('domain_admin', 'servers'), 'Domain moderator')
  assert.equal(accountRoleLabel('viewer', 'network'), 'Viewer')
  // What the network side's admin was stored as before schema v12.
  assert.equal(accountRoleLabel('domain_admin', 'network'), 'Network admin')
  // A role a later backend adds is shown as itself rather than vanishing.
  assert.equal(accountRoleLabel('auditor', 'servers'), 'auditor')
})

test("who may hand out what: the owner's ladder", () => {
  const superAdmin = { isAdmin: true }
  assert.deepEqual(rolesToGive(superAdmin, 'servers'), ['viewer', 'domain_admin', 'side_admin'])
  assert.deepEqual(rolesToGive(superAdmin, 'all'), ['admin'], 'another Super Admin: its own choice, both sides')
  assert.deepEqual(rolesToGive(superAdmin, 'network'), ['viewer', 'side_admin'])

  const serverAdmin = { isSideAdmin: true, side: 'servers' }
  assert.deepEqual(rolesToGive(serverAdmin, 'servers'), ['viewer', 'domain_admin'])
  assert.deepEqual(rolesToGive(serverAdmin, 'network'), [], 'nothing on the other side')

  const networkAdmin = { isSideAdmin: true, side: 'network' }
  assert.deepEqual(rolesToGive(networkAdmin, 'network'), ['viewer'])
  assert.deepEqual(rolesToGive(networkAdmin, 'servers'), [])

  const domainAdmin = { side: 'servers' }
  assert.deepEqual(rolesToGive(domainAdmin, 'servers'), ['viewer'])
  assert.deepEqual(rolesToGive(domainAdmin, 'network'), [])
})

test('only a servers domain moderator or viewer is scoped by domains', () => {
  assert.equal(isScopedRole('viewer'), true)
  assert.equal(isScopedRole('domain_admin', 'servers'), true)
  assert.equal(isScopedRole('side_admin', 'servers'), false, 'the Server admin holds every server by role')
  assert.equal(isScopedRole('viewer', 'network'), false)
  assert.equal(isScopedRole('admin'), false)
})

test('reach, and which values are account roles at all', () => {
  assert.equal(reachOf('side_admin', 'servers'), 'every server')
  assert.equal(reachOf('side_admin', 'network'), 'every network device')
  assert.equal(reachOf('viewer', 'network'), 'every network device')
  assert.equal(reachOf('viewer', 'servers'), null, 'its domains say it')
  assert.ok(isAccountRole('side_admin'))
  assert.ok(!isAccountRole('database'), 'a server role is not an account role')
})
