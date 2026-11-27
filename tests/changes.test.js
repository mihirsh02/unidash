// The "what changed" strip's rules (src/lib/changes.js): the window, the
// queries, and the folding of `up`, ALERTS and the inventory into events.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ALERTS_RANGE,
  MAX_EVENTS,
  changedIds,
  eventText,
  flapsQuery,
  foldAdded,
  foldAlerts,
  foldChanges,
  foldRemoved,
  foldUp,
  isStamp,
  seenQuery,
  upRangeQuery,
  windowStart,
} from '../src/lib/changes.js'

const MIN = 60_000
// A minute-aligned end, and a window of the last hour.
const END_S = 1_790_000_040 - (1_790_000_040 % 60)
const END = END_S * 1000
const SINCE = END - 60 * MIN

const server = (id, over = {}) => ({ id, name: id, state: 'active', created_at: '2020-01-01T00:00:00Z', ...over })
const byId = (...servers) => new Map(servers.map((s) => [s.id, s]))

/** `up` sampled every minute across the window: `values` from the start, the last one held. */
function upSeries(id, values) {
  const points = []
  for (let t = SINCE, i = 0; t <= END; t += MIN, i += 1) {
    points.push({ t, v: values[Math.min(i, values.length - 1)] })
  }
  return { metric: { server_id: id }, points }
}

/** ALERTS present at the given minute offsets from the window's start. */
const alertSeries = (id, alertname, minutes) => ({
  metric: { server_id: id, alertname },
  points: minutes.map((m) => ({ t: SINCE + m * MIN, v: 1 })),
})

test('the window is the last hour, or back to the last look when that is longer ago, capped at a day', () => {
  assert.equal(windowStart(END_S), END_S - 3600)
  // A visit ten minutes ago is inside the hour: still the hour.
  assert.equal(windowStart(END_S, END - 10 * MIN), END_S - 3600)
  // Three hours ago: back to then, to the minute.
  assert.equal(windowStart(END_S, END - 180 * MIN - 20_000), END_S - 181 * 60)
  // A week ago: a day.
  assert.equal(windowStart(END_S, END - 7 * 24 * 60 * MIN), END_S - 86400)
  // A dismissal after that visit is the later look: the hour again.
  assert.equal(windowStart(END_S, END - 180 * MIN, END - 5 * MIN), END_S - 3600)
  assert.equal(windowStart(END_S, null, null), END_S - 3600)
})

test('the queries take the fleet job as a regex, and the range asks only about machines that moved', () => {
  assert.equal(flapsQuery(60), 'changes(max by (server_id) (up{job=~"unidash|unidash_snmp"})[60m:1m])')
  assert.match(seenQuery(90), /^max by \(server_id, server_name\) \(max_over_time\(timestamp\(up\{job=~"unidash|unidash_snmp"\}\)\[90m:1m\]\)\)$/)
  assert.equal(upRangeQuery([]), null)
  assert.equal(upRangeQuery(['b2', 'a.1']), 'max by (server_id) (up{job=~"unidash|unidash_snmp", server_id=~"a\\\\.1|b2"})')
  assert.match(ALERTS_RANGE, /ALERTS\{alertstate="firing", server_id!=""\}/)
  assert.deepEqual(
    changedIds([
      { metric: { server_id: 'a' }, value: 2 },
      { metric: { server_id: 'b' }, value: 0 },
      { metric: {}, value: 3 },
    ]),
    ['a']
  )
})

test('a machine that went down and stayed down is one down event at the moment it fell', () => {
  const events = foldUp([upSeries('db', [1, 1, 1, 0])], byId(server('db')), SINCE)
  assert.deepEqual(events, [{ kind: 'down', at: SINCE + 3 * MIN, serverId: 'db', name: 'db', count: 1, link: true }])
})

test('a machine that flapped is one chip: its latest change, with how many there were', () => {
  const events = foldUp([upSeries('web', [1, 0, 1, 0, 0, 1])], byId(server('web')), SINCE)
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'up')
  assert.equal(events[0].at, SINCE + 5 * MIN)
  assert.equal(events[0].count, 4)
})

test('a steady machine, a parked one and one the inventory does not hold say nothing', () => {
  const events = foldUp(
    [upSeries('steady', [1]), upSeries('laptop', [1, 0, 1]), upSeries('gone', [1, 0])],
    byId(server('steady'), server('laptop', { state: 'inactive' })),
    SINCE
  )
  assert.deepEqual(events, [])
})

test('a machine added in the window whose first scrapes failed did not come back - it arrived', () => {
  const fresh = server('new', { created_at: new Date(SINCE + 10 * MIN).toISOString() })
  assert.deepEqual(foldUp([upSeries('new', [0, 0, 1])], byId(fresh), SINCE), [])
  // Its later fall is real.
  const events = foldUp([upSeries('new', [0, 1, 1, 0])], byId(fresh), SINCE)
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'down')
  assert.equal(events[0].count, 1)
})

test('an alert that started and resolved within the window is one resolved event', () => {
  const events = foldAlerts([alertSeries('nas', 'HighMemoryLinux', [10, 11, 12, 13])], byId(server('nas')), {
    sinceMs: SINCE,
    endMs: END,
  })
  assert.deepEqual(events, [
    { kind: 'resolved', at: SINCE + 13 * MIN, serverId: 'nas', name: 'nas', alert: 'HighMemoryLinux', count: 1, link: true },
  ])
})

test('an alert still firing started in the window, or said nothing if it was already firing', () => {
  const all = Array.from({ length: 61 }, (_, i) => i)
  const late = all.slice(40)
  const events = foldAlerts(
    [alertSeries('a', 'HighCPULinux', late), alertSeries('b', 'DiskFullLinux', all)],
    byId(server('a'), server('b')),
    { sinceMs: SINCE, endMs: END }
  )
  assert.deepEqual(events.map((e) => [e.serverId, e.kind, e.at]), [['a', 'alerting', SINCE + 40 * MIN]])
})

test('an alert already firing when the window opened that has since resolved is news', () => {
  const events = foldAlerts([alertSeries('a', 'HighCPULinux', [0, 1, 2, 3])], byId(server('a')), { sinceMs: SINCE, endMs: END })
  assert.equal(events[0].kind, 'resolved')
})

test('several episodes of one alert are one chip: the latest, with how many there were', () => {
  const events = foldAlerts([alertSeries('a', 'HighCPULinux', [5, 6, 7, 30, 31, 32, 60])], byId(server('a')), {
    sinceMs: SINCE,
    endMs: END,
  })
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'alerting')
  assert.equal(events[0].at, END)
  assert.equal(events[0].count, 3)
})

test('ServerDown is left to the down chip, and alerts for unknown machines are dropped', () => {
  const events = foldAlerts(
    [alertSeries('a', 'ServerDown', [10, 11]), alertSeries('ghost', 'HighCPULinux', [10, 11])],
    byId(server('a')),
    { sinceMs: SINCE, endMs: END }
  )
  assert.deepEqual(events, [])
})

test('machines added in the window come from the inventory', () => {
  const fleet = [
    server('old'),
    server('new', { created_at: new Date(SINCE + 5 * MIN).toISOString() }),
    server('broken', { created_at: 'not a date' }),
  ]
  assert.deepEqual(foldAdded(fleet, SINCE, END), [
    { kind: 'added', at: SINCE + 5 * MIN, serverId: 'new', name: 'new', count: 1, link: true },
  ])
})

test('removed: archived, trashed, and gone from the inventory - the last named as Prometheus knew it', () => {
  const trashedAt = SINCE + 20 * MIN
  const seen = [
    { metric: { server_id: 'arch', server_name: 'arch' }, value: (SINCE + 15 * MIN) / 1000 },
    { metric: { server_id: 'bin', server_name: 'bin' }, value: (SINCE + 19 * MIN) / 1000 },
    { metric: { server_id: 'ghost', server_name: 'old-box' }, value: (SINCE + 30 * MIN) / 1000 },
    { metric: { server_id: 'live', server_name: 'live' }, value: END / 1000 },
    // Still being scraped, so not gone, whatever the inventory says.
    { metric: { server_id: 'lag', server_name: 'lag' }, value: END / 1000 },
  ]
  const events = foldRemoved(
    seen,
    byId(server('arch', { state: 'archived' }), server('bin', { state: 'trashed', trashed_at: new Date(trashedAt).toISOString() }), server('live')),
    { sinceMs: SINCE, endMs: END }
  )
  assert.deepEqual(
    events.map((e) => [e.serverId, e.name, e.at, e.link]),
    [
      ['arch', 'arch', SINCE + 15 * MIN, true],
      ['bin', 'bin', trashedAt, true],
      ['ghost', 'old-box', SINCE + 30 * MIN, false],
    ]
  )
})

test('foldChanges: newest first, nothing from before a Dismiss, no removals before the inventory answers', () => {
  const fleet = [server('db'), server('new', { created_at: new Date(SINCE + 50 * MIN).toISOString() })]
  const input = {
    fleet,
    up: [upSeries('db', [1, 1, 1, 1, 1, 0])],
    alerts: [],
    seen: [{ metric: { server_id: 'ghost', server_name: 'ghost' }, value: (SINCE + 30 * MIN) / 1000 }],
    sinceMs: SINCE,
    endMs: END,
  }
  const before = foldChanges(input)
  assert.deepEqual(before.events.map((e) => e.kind), ['added', 'down'])
  const after = foldChanges({ ...input, inventoryAnswered: true })
  assert.deepEqual(after.events.map((e) => e.kind), ['added', 'removed', 'down'])
  const dismissed = foldChanges({ ...input, inventoryAnswered: true, dismissedMs: SINCE + 20 * MIN })
  assert.deepEqual(dismissed.events.map((e) => e.kind), ['added', 'removed'])
  assert.equal(dismissed.more, 0)
})

test('foldChanges keeps at most MAX_EVENTS and counts the rest', () => {
  const fleet = Array.from({ length: MAX_EVENTS + 3 }, (_, i) =>
    server(`s${i}`, { created_at: new Date(SINCE + (i + 1) * MIN).toISOString() })
  )
  const { events, more } = foldChanges({ fleet, sinceMs: SINCE, endMs: END })
  assert.equal(events.length, MAX_EVENTS)
  assert.equal(more, 3)
  assert.equal(events[0].serverId, `s${MAX_EVENTS + 2}`)
})

test('what a chip says', () => {
  const base = { serverId: 'x', name: 'vx-db', count: 1, link: true, at: 0 }
  assert.equal(eventText({ ...base, kind: 'down' }, '23m ago'), 'vx-db down 23m ago')
  assert.equal(eventText({ ...base, kind: 'up', count: 4 }, '5m ago'), 'vx-db back 5m ago · 4 times')
  assert.equal(eventText({ ...base, kind: 'resolved', alert: 'HighMemory' }, '1m ago'), 'HighMemory on vx-db resolved 1m ago')
  assert.equal(eventText({ ...base, kind: 'alerting', alert: 'HighCPU' }, '2m ago'), 'HighCPU on vx-db started 2m ago')
  assert.equal(eventText({ ...base, kind: 'added' }, '9m ago'), 'vx-db added 9m ago')
  assert.equal(eventText({ ...base, kind: 'removed' }, '9m ago'), 'vx-db removed 9m ago')
  assert.ok(isStamp(1) && !isStamp(0) && !isStamp('5') && !isStamp(null))
})
