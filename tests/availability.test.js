// Availability (lib/availability.js): two sums over the recorded `up` turned
// into a percentage and a downtime, rolled up per domain and for the fleet.
// Also the route to the view, and the Top processes queries (metrics.js),
// which are text handed to Prometheus and are tested as that text.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  UP_STEP_SECONDS,
  WINDOWS,
  availabilityLevel,
  availabilityOf,
  availabilityQueries,
  availabilityText,
  coverageText,
  downtimeText,
  foldAvailability,
  formatPercent,
  groupAvailability,
  rollUp,
} from '../src/lib/availability.js'
import { formatRoute, parseRoute } from '../src/lib/route.js'
import { DIALECTS, TOP_PROCESSES, rangeQueryFor, topProcessesQuery } from '../src/metrics.js'

const WEEK = 7 * 86400 / UP_STEP_SECONDS // samples in a full week

test('a week with an hour down: the share, the downtime, the whole window covered', () => {
  const a = availabilityOf(WEEK - 120, WEEK)
  assert.equal(a.downSeconds, 3600)
  assert.equal(a.coveredSeconds, 7 * 86400)
  assert.ok(Math.abs(a.percent - 99.4047) < 0.001)
  assert.equal(availabilityText(a), '99.4%, down 1h')
  assert.equal(coverageText(a, 7 * 86400), '')
})

test('nothing recorded is no figure, not 0% or 100%', () => {
  assert.equal(availabilityOf(0, 0), null)
  assert.equal(availabilityOf(null, undefined), null)
  assert.equal(availabilityText(null), 'No record')
  assert.equal(availabilityLevel(null), null)
})

test('a server that was down at all never reads 100%', () => {
  assert.equal(formatPercent(99.996), '99.9%')
  assert.equal(formatPercent(100), '100%')
  assert.equal(formatPercent(12.34), '12.3%')
  assert.equal(downtimeText(availabilityOf(WEEK, WEEK)), 'never down')
  assert.equal(downtimeText(availabilityOf(WEEK - 1, WEEK)), 'down 30s')
})

test('a server added three days ago says how much of the window its figure covers', () => {
  const a = availabilityOf(3 * 2880, 3 * 2880)
  assert.equal(coverageText(a, 7 * 86400), 'of 3d recorded')
})

test('the colour steps: green from 99.9, amber from 99, red below', () => {
  assert.equal(availabilityLevel(availabilityOf(9990, 10000)), 'ok')
  assert.equal(availabilityLevel(availabilityOf(9950, 10000)), 'warn')
  assert.equal(availabilityLevel(availabilityOf(9000, 10000)), 'crit')
})

test('a roll-up weighs each server by how long it was recorded', () => {
  // A week at 100% and a day at 50%: most of the time was up.
  const week = availabilityOf(WEEK, WEEK)
  const day = availabilityOf(1440, 2880)
  const all = rollUp([week, day, null])
  assert.equal(all.samples, WEEK + 2880)
  assert.equal(all.downSeconds, 1440 * UP_STEP_SECONDS)
  assert.ok(all.percent > 93 && all.percent < 94)
  assert.equal(rollUp([null, undefined]), null)
})

test('the queries: two sums per window over the recorded series, one server or all', () => {
  const all = availabilityQueries()
  assert.deepEqual(Object.keys(all), ['d7_up', 'd7_samples', 'd30_up', 'd30_samples'])
  assert.equal(all.d7_up, 'sum by (server_id) (sum_over_time(unidash_up_by_server[7d]))')
  assert.equal(all.d30_samples, 'sum by (server_id) (count_over_time(unidash_up_by_server[30d]))')
  const one = availabilityQueries('ab"c')
  assert.equal(one.d7_samples, 'sum by (server_id) (count_over_time(unidash_up_by_server{server_id="ab\\"c"}[7d]))')
  // No 90 days: Prometheus keeps 30.
  assert.deepEqual(WINDOWS.map((w) => w.range), ['7d', '30d'])
})

test('the batch folds to one entry per server per window', () => {
  const rows = {
    d7_up: [{ metric: { server_id: 'a' }, value: WEEK - 120 }],
    d7_samples: [{ metric: { server_id: 'a' }, value: WEEK }, { metric: { server_id: 'b' }, value: 100 }],
    d30_up: [],
    d30_samples: [{ metric: { server_id: 'a' }, value: 0 }],
  }
  const byServer = foldAvailability((k) => rows[k])
  assert.equal(byServer.a.d7.downSeconds, 3600)
  // b has samples but no `up` row: every sample said down.
  assert.equal(byServer.b.d7.percent, 0)
  assert.equal(byServer.a.d30, null)
})

test('the view groups by domain, worst first, the unfiled last', () => {
  const servers = [
    { id: '1', name: 'web', domain: 'd1' },
    { id: '2', name: 'db', domain: 'd1' },
    { id: '3', name: 'lap', domain: null },
    { id: '4', name: 'new', domain: 'd1' },
    { id: '5', name: 'mail', domain: 'd2' },
  ]
  const byServer = {
    1: { d7: availabilityOf(WEEK, WEEK) },
    2: { d7: availabilityOf(WEEK - 600, WEEK) },
    3: { d7: availabilityOf(WEEK, WEEK) },
  }
  const groups = groupAvailability(servers, [{ id: 'd2', name: 'Mail' }, { id: 'd1', name: 'Apps' }], byServer)
  assert.deepEqual(groups.map((g) => g.name), ['Apps', 'Mail', 'No domain'])
  assert.deepEqual(groups[0].servers.map((s) => s.name), ['db', 'web', 'new'])
  assert.equal(groups[0].total.d7.samples, 2 * WEEK)
  assert.equal(groups[1].total.d7, null)
})

test("an inactive machine goes under its domain's active ones, whatever its figures", () => {
  const servers = [
    { id: '1', name: 'web', domain: 'd1', state: 'active' },
    { id: '2', name: 'spare', domain: 'd1', state: 'inactive' },
    { id: '3', name: 'db', domain: 'd1', state: 'active' },
  ]
  const byServer = {
    1: { d7: availabilityOf(WEEK, WEEK) },
    // The worst week of the three, recorded before it was switched off.
    2: { d7: availabilityOf(WEEK - 6000, WEEK) },
    3: { d7: availabilityOf(WEEK - 600, WEEK) },
  }
  const [apps] = groupAvailability(servers, [{ id: 'd1', name: 'Apps' }], byServer)
  assert.deepEqual(apps.servers.map((s) => s.name), ['db', 'web', 'spare'])
})

test('the view has a route of its own', () => {
  assert.deepEqual(parseRoute('#/availability'), { view: 'availability', id: null })
  assert.equal(formatRoute({ view: 'availability' }), '#/availability')
})

test('top processes: per address, folded, ranked by their peak over the range', () => {
  const linux = { id: 'l1', os: 'linux', activeAddress: '10.0.0.1' }
  const q = topProcessesQuery(linux, 'processCpu', 60)
  const expr = rangeQueryFor(linux, 'processCpu')
  // The history is by id, never the active address: an address change must
  // not cut the chart short.
  assert.doesNotMatch(q, /instance=~/)
  assert.match(expr, /^max without \(instance\) \(sum by \(instance, groupname\) \(rate\(namedprocess_namegroup_cpu_seconds_total\{server_id="l1"\}\[5m\]\)\) \* 100\)$/)
  assert.equal(q, `${expr} and on (groupname) topk(${TOP_PROCESSES}, max_over_time((${expr})[3600s:45s] @ end()))`)
  // The subquery is never finer than the scrape.
  assert.match(topProcessesQuery(linux, 'processMemory', 15), /\[900s:30s\] @ end\(\)/)
  assert.match(topProcessesQuery(linux, 'processMemory', 15), /memtype="resident"/)
})

test('top services on Windows: the Services panel expression, grouped per address', () => {
  const win = { id: 'w1', os: 'windows' }
  const q = topProcessesQuery(win, 'processCpu', 60)
  assert.match(q, /and on \(name\) topk\(8,/)
  assert.match(q, /^max without \(instance\) \(sum by \(instance, name\) \(\(\(sum by \(instance, process_id\) \(deriv\(quantile_over_time\(0\.5, windows_process_cpu_time_total/)
  // Each counter is smoothed to the median of three samples before the
  // difference: one wild sample from the exporter must not become a spike.
  assert.match(DIALECTS.windows.usageCpu({ server_id: 'w1' }), /deriv\(quantile_over_time\(0\.5, windows_process_cpu_time_total\{server_id="w1"\}\[90s\]\)\[5m:30s\]\)/)
  // The panel's own list is the same expression, grouped by name alone.
  const f = { server_id: 'w1' }
  assert.equal(DIALECTS.windows.usageCpu(f), DIALECTS.windows.processCpu(f).replace('sum by (instance, name)', 'sum by (name)'))
  assert.equal(DIALECTS.linux.usageMemory(f), DIALECTS.linux.processMemory(f).replace('sum by (instance, groupname)', 'sum by (groupname)'))
  assert.equal(topProcessesQuery({ id: 'n1', os: 'network' }, 'processCpu', 60), null)
})
