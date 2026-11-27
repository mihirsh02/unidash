// What the server page says about a machine's UniDash agent (lib/agentVersion.js):
// the version it reported against the one the API ships for its OS - and the
// Monitoring stack tab's list of outside watchers (lib/diagnostics.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agentStatus } from '../src/lib/agentVersion.js'
import { watchersOf } from '../src/lib/diagnostics.js'

const shipped = { windows: '2026.09.26', linux: '2026.09.26' }

test('the shipped version is current, and offers nothing to do', () => {
  const s = agentStatus({ os: 'windows', agent_version: '2026.09.26' }, shipped)
  assert.equal(s.text, 'Agent 2026.09.26 (current)')
  assert.equal(s.detail, '2026.09.26 (current)')
  assert.equal(s.current, true)
  assert.equal(s.canUpdate, false)
  assert.equal(s.requested, false)
})

test('another version offers the update, once', () => {
  const s = agentStatus({ os: 'linux', agent_version: '2026.08.01' }, shipped)
  assert.equal(s.text, 'Agent 2026.08.01, update available (2026.09.26)')
  assert.equal(s.current, false)
  assert.equal(s.canUpdate, true)
  const asked = agentStatus({ os: 'linux', agent_version: '2026.08.01', agent_update_requested: true }, shipped)
  assert.equal(asked.text, 'Agent 2026.08.01, update to 2026.09.26 requested')
  assert.equal(asked.canUpdate, false, 'asked already')
  assert.equal(asked.requested, true, 'so it can be withdrawn')
})

test('a request left on a row that is now current is not shown as pending', () => {
  const s = agentStatus({ os: 'linux', agent_version: '2026.09.26', agent_update_requested: true }, shipped)
  assert.equal(s.requested, false)
  assert.equal(s.canUpdate, false)
})

test('without the shipped versions the version is shown, uncompared', () => {
  for (const known of [null, {}, { windows: '2026.09.26' }]) {
    const s = agentStatus({ os: 'linux', agent_version: '2026.08.01' }, known)
    assert.equal(s.text, 'Agent 2026.08.01')
    assert.equal(s.current, null)
    assert.equal(s.canUpdate, false)
  }
})

test('a row whose agent never reported a version has no agent line', () => {
  assert.equal(agentStatus({ os: 'windows' }, shipped), null)
  assert.equal(agentStatus({ os: 'network', agent_version: null }, shipped), null)
  assert.equal(agentStatus(null, shipped), null)
})

// The Monitoring stack tab's Outside check block, from the API's watcher gauge.

test('the outside watchers are listed by name, the most recently heard first', () => {
  const rows = [
    { metric: { server_id: 'a1', server_name: 'lap' }, value: 1000 },
    { metric: { server_id: 'b2', server_name: 'srv' }, value: 2000 },
    { metric: { server_id: 'c3' }, value: 1500 },
  ]
  assert.deepEqual(watchersOf(rows), [
    { id: 'b2', name: 'srv', seen: 2000 },
    { id: 'c3', name: 'c3', seen: 1500 },
    { id: 'a1', name: 'lap', seen: 1000 },
  ])
  assert.deepEqual(watchersOf([]), [])
  assert.deepEqual(watchersOf(), [])
})
