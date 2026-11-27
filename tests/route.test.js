// The view in the URL's hash: parsed and written back by lib/route.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OVERVIEW, formatRoute, parseRoute, sameRoute } from '../src/lib/route.js'

test('no hash, #, #/ and anything unknown are the overview', () => {
  for (const hash of ['', '#', '#/', '#/nowhere', '#/server/', '#/server', null, undefined]) {
    assert.deepEqual(parseRoute(hash), OVERVIEW, String(hash))
  }
})

test('the explorer and a server page parse, with or without the leading slash', () => {
  assert.deepEqual(parseRoute('#/query'), { view: 'promql', id: null })
  assert.deepEqual(parseRoute('#query'), { view: 'promql', id: null })
  assert.deepEqual(parseRoute('#/server/abc123'), { view: 'server', id: 'abc123' })
  assert.deepEqual(parseRoute('#/server/abc123/'), { view: 'server', id: 'abc123' })
})

test('a server id round-trips through the hash, escaping included', () => {
  for (const id of ['abc123', 'a b/c?d#e', 'ünï']) {
    const hash = formatRoute({ view: 'server', id })
    assert.deepEqual(parseRoute(hash), { view: 'server', id })
  }
})

test('a malformed escape in a hand-edited link falls back to the overview', () => {
  assert.deepEqual(parseRoute('#/server/%E0%A4%A'), OVERVIEW)
})

test('formatRoute writes every view, and a server with no id is the overview', () => {
  assert.equal(formatRoute(OVERVIEW), '#/')
  assert.equal(formatRoute({ view: 'promql' }), '#/query')
  assert.equal(formatRoute({ view: 'server', id: 'x' }), '#/server/x')
  assert.equal(formatRoute({ view: 'server', id: null }), '#/')
  assert.equal(formatRoute(), '#/')
})

test('sameRoute compares view and id', () => {
  assert.ok(sameRoute(OVERVIEW, { view: 'fleet' }))
  assert.ok(!sameRoute({ view: 'server', id: 'a' }, { view: 'server', id: 'b' }))
  assert.ok(!sameRoute(OVERVIEW, { view: 'promql', id: null }))
})

test('the admin panel and its tabs round-trip; an unknown tab is its first', async () => {
  const { parseRoute, formatRoute, ADMIN_TABS } = await import('../src/lib/route.js')
  assert.deepEqual(parseRoute('#/admin'), { view: 'admin', id: 'users' })
  for (const tab of ADMIN_TABS) assert.deepEqual(parseRoute(formatRoute({ view: 'admin', id: tab })), { view: 'admin', id: tab })
  assert.equal(formatRoute({ view: 'admin', id: 'users' }), '#/admin')
  assert.equal(formatRoute({ view: 'admin', id: 'storage' }), '#/admin/storage')
  assert.deepEqual(parseRoute('#/admin/nope'), { view: 'admin', id: 'users' })
})

test('the admin panel words its backups and requests', async () => {
  const lib = await import('../src/lib/adminPanel.js')
  // The Storage tab's sizes are lib/format.js's, as on the Monitoring stack tab.
  assert.equal(lib.formatBytes, undefined, 'no second formatBytes')
  const { formatBytes } = await import('../src/lib/format.js')
  assert.equal(formatBytes(318_000_000), '303.3 MB')
  assert.equal(formatBytes(1_234_000_000), '1.15 GB')
  assert.equal(formatBytes(null), '—')
  const runs = lib.sortRuns([{ name: 'pre-restore-2026-09-20T101010Z' }, { name: '2026-09-27T023033Z' }, { name: '2026-09-26T023033Z' }])
  assert.deepEqual(runs.map((r) => r.name), ['2026-09-27T023033Z', '2026-09-26T023033Z', 'pre-restore-2026-09-20T101010Z'])
  assert.equal(lib.runLabel({ kind: 'run', verified: true, newest: true }), 'newest · kept')
  assert.equal(lib.runLabel({ kind: 'run', verified: false }), 'failed')
  assert.equal(lib.runLabel({ kind: 'snapshot' }), 'restore snapshot')
  assert.equal(lib.pending([{ finished_at: '2026' }, { finished_at: null }]), true)
  assert.match(lib.requestText({ kind: 'backup', started_at: null }), /waiting for the scheduler/)
  assert.match(lib.requestText({ kind: 'delete_backup', target: '2026-09-26T023033Z', started_at: 'x', finished_at: 'y', ok: false, result: 'kept' }), /refused or failed: kept/)
  assert.equal(lib.requestText({ kind: 'restart', target: 'api', started_at: null }), 'Restart api — waiting for the control service')
  assert.equal(
    lib.requestText({ kind: 'prune_images', started_at: 'x', finished_at: 'y', ok: true, result: 'deleted 4 old image tags' }),
    'Delete old images — done: deleted 4 old image tags',
  )
  assert.match(lib.requestText({ kind: 'prune_build_cache', started_at: 'x', finished_at: null }), /^Clear build cache — running$/)
  assert.ok(lib.RESTART_WARNING.web && !lib.RESTART_WARNING.prometheus, 'only where a restart is felt')
})

test('a finished request leaves the panel 30 seconds after it finished; one on its way stays', async () => {
  const lib = await import('../src/lib/adminPanel.js')
  const now = Date.parse('2026-09-27T12:00:00Z')
  const requests = [
    { id: 1, finished_at: null },
    { id: 2, finished_at: '2026-09-27T11:59:50Z' },
    { id: 3, finished_at: '2026-09-27T11:59:20Z' },
  ]
  assert.deepEqual(lib.recentRequests(requests, now).map((r) => r.id), [1, 2])
  assert.equal(lib.nextExpiry(lib.recentRequests(requests, now), now), 20000, 'the one that finished 10s ago goes in 20s')
  assert.equal(lib.nextExpiry([{ finished_at: null }], now), null, 'nothing to time')
  // Drawn against a clock 15 seconds behind the real time (the refresh
  // clock's last tick), the one that finished 40 seconds ago is still on
  // show: it is due now, not left without a timer.
  const shownLate = lib.recentRequests(requests, now - 15000)
  assert.deepEqual(shownLate.map((r) => r.id), [1, 2, 3])
  assert.equal(lib.nextExpiry(shownLate, now), 0, 'past its 30 seconds: due at once')
  assert.deepEqual(lib.recentRequests(requests, now + 20000).map((r) => r.id), [1])
})
