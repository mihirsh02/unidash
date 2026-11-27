// Pure fleet-list logic: filtering, sorting, grouping and the summary. These
// import src/lib/fleet.js straight into Node - it pulls in metrics.js and
// config.js, all plain ESM with no DOM, CSS or JSX.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PROM_SILENT_TEXT,
  STATUS_TEXT,
  prometheusSilent,
  statusText,
  filterServers,
  filterByStatus,
  fleetSummary,
  groupServers,
  isStateView,
  liveFleet,
  parkedLast,
  sortServers,
} from '../src/lib/fleet.js'

const server = (over) => ({
  id: 'id',
  name: 'host',
  address: '10.0.0.1',
  addresses: ['10.0.0.1'],
  instance: '10.0.0.1:9100',
  os: 'linux',
  status: 'up',
  state: 'active',
  cpu: null,
  memory: null,
  disk: null,
  ...over,
})

const domains = [
  { id: 'prod', name: 'Production' },
  { id: 'blr', name: 'Bangalore DC' },
]

test('filterServers matches name, address, instance, OS, domain id and domain name', () => {
  const fleet = [
    server({ id: 'a', name: 'web-01', address: '10.0.0.2', domain: 'prod', os: 'linux' }),
    server({ id: 'b', name: 'db-01', address: '10.0.0.3', domain: 'blr', os: 'windows', addresses: ['10.0.0.3', '192.168.1.9'] }),
  ]
  const ids = (q) => filterServers(fleet, q, domains).map((s) => s.id)

  assert.deepEqual(ids(''), ['a', 'b'], 'blank query is a no-op')
  assert.deepEqual(ids('  WEB '), ['a'], 'trimmed and case-insensitive')
  assert.deepEqual(ids('192.168'), ['b'], 'every address, not only the primary')
  assert.deepEqual(ids('windows'), ['b'])
  assert.deepEqual(ids('blr'), ['b'], 'domain id')
  assert.deepEqual(ids('bangalore'), ['b'], 'domain display name')
  assert.deepEqual(ids('production'), ['a'])
  assert.deepEqual(ids('nothing-here'), [])
})

test('sortServers by metric is descending with missing values last', () => {
  const fleet = [
    server({ id: 'none', cpu: null }),
    server({ id: 'low', cpu: 10 }),
    server({ id: 'nan', cpu: NaN }),
    server({ id: 'high', cpu: 90 }),
  ]
  assert.deepEqual(
    sortServers(fleet, 'cpu').map((s) => s.id),
    ['high', 'low', 'none', 'nan']
  )
})

test('sortServers by address orders IPv4 numerically and hostnames after', () => {
  const fleet = [
    server({ id: 'ten', address: '10.0.0.10' }),
    server({ id: 'host', address: 'zeta.example' }),
    server({ id: 'two', address: '10.0.0.2' }),
    server({ id: 'other', address: '9.255.255.255' }),
  ]
  assert.deepEqual(
    sortServers(fleet, 'address').map((s) => s.id),
    ['other', 'two', 'ten', 'host']
  )
})

test('sortServers by status puts down first, then unknown, then up; parked machines after all of them', () => {
  const fleet = [
    server({ id: 'up', status: 'up', name: 'b' }),
    server({ id: 'inactive-down', status: 'down', state: 'inactive' }),
    server({ id: 'unknown', status: 'unknown' }),
    server({ id: 'down', status: 'down' }),
    server({ id: 'up2', status: 'up', name: 'a' }),
  ]
  assert.deepEqual(
    sortServers(fleet, 'status').map((s) => s.id),
    ['down', 'unknown', 'up2', 'up', 'inactive-down']
  )
})

test('sortServers by name is natural (web-2 before web-10) and does not mutate the input', () => {
  const fleet = [server({ id: 'a', name: 'web-10' }), server({ id: 'b', name: 'web-2' })]
  const sorted = sortServers(fleet, 'name')
  assert.deepEqual(sorted.map((s) => s.id), ['b', 'a'])
  assert.deepEqual(fleet.map((s) => s.id), ['a', 'b'])
})

test('sortServers by a device column: the ports up by share, the ports down, the uptime - worst first, missing and parked last', () => {
  const dev = (over) => server({ os: 'network', interfacesUp: null, interfacesDown: null, uptime: null, ...over })
  const fleet = [
    dev({ id: 'all-up', interfacesUp: 8, interfacesDown: 0, uptime: 90 * 86400 }),
    dev({ id: 'big', interfacesUp: 40, interfacesDown: 8, uptime: 3600 }),
    dev({ id: 'none', uptime: 7200 }),
    dev({ id: 'half', interfacesUp: 2, interfacesDown: 2, uptime: 86400 }),
    // No down series beside an up one is none down, as the card counts it.
    dev({ id: 'no-down', interfacesUp: 5 }),
    dev({ id: 'spare', state: 'inactive', interfacesUp: 0, interfacesDown: 24, uptime: 60 }),
  ]
  const ids = (key) => sortServers(fleet, key).map((s) => s.id)
  // A share, not a count: 8 of 8 is better off than 40 of 48.
  assert.deepEqual(ids('portsUp'), ['half', 'big', 'all-up', 'no-down', 'none', 'spare'])
  assert.deepEqual(ids('portsDown'), ['big', 'half', 'all-up', 'no-down', 'none', 'spare'])
  // Shortest first: the device that just restarted is the one to look at.
  assert.deepEqual(ids('uptime'), ['big', 'none', 'half', 'all-up', 'no-down', 'spare'])
})

test('groupServers by OS follows the dialect order and drops empty groups', () => {
  const fleet = [server({ id: 'w', os: 'windows' }), server({ id: 'l', os: 'linux' })]
  const groups = groupServers(fleet, 'os')
  assert.deepEqual(groups.map((g) => g.key), ['linux', 'windows'])
  assert.deepEqual(groups.map((g) => g.label), ['Linux', 'Windows'])
  assert.deepEqual(groups.map((g) => g.servers.map((s) => s.id)), [['l'], ['w']])
})

test('groupServers by domain keeps store order and files unknown domains under "No domain"', () => {
  const fleet = [
    server({ id: 'a', domain: 'blr' }),
    server({ id: 'b', domain: 'prod' }),
    server({ id: 'c', domain: 'deleted-domain' }),
    server({ id: 'd', domain: null }),
  ]
  const groups = groupServers(fleet, 'domain', domains)
  assert.deepEqual(groups.map((g) => g.key), ['prod', 'blr', 'none'])
  assert.deepEqual(groups.at(-1).servers.map((s) => s.id), ['c', 'd'])
  // An "Unassigned" heading over nothing is noise - it only appears with members.
  assert.deepEqual(groupServers([server({ id: 'a', domain: 'prod' })], 'domain', domains).map((g) => g.key), ['prod'])
})

test('groupServers by domain shows no heading when every server is in the one domain the account sees', () => {
  // An account granted one domain is given only that domain: a single
  // heading over the whole wall would say nothing it does not already know.
  const one = [{ id: 'prod', name: 'Production' }]
  const fleet = [server({ id: 'a', domain: 'prod' }), server({ id: 'b', domain: 'prod' })]
  assert.deepEqual(groupServers(fleet, 'domain', one), [{ key: 'prod', label: null, servers: fleet }])
  // Two groups keep their headings, even for that account (a stray unassigned machine).
  const withStray = [...fleet, server({ id: 'c', domain: null })]
  assert.deepEqual(groupServers(withStray, 'domain', one).map((g) => g.label), ['Production', 'No domain'])
})

test('groupServers with no grouping yields one unlabelled group', () => {
  const fleet = [server({ id: 'a' })]
  assert.deepEqual(groupServers(fleet, 'none'), [{ key: 'all', label: null, servers: fleet }])
})

test('fleetSummary tallies scrape status for active machines only, and every state', () => {
  const fleet = [
    server({ id: 'a', status: 'up' }),
    server({ id: 'b', status: 'down' }),
    server({ id: 'c', status: 'down', state: 'inactive' }),
    server({ id: 'd', status: 'unknown', state: 'pending' }),
    server({ id: 'e', status: 'down', state: 'archived' }),
    server({ id: 'f', status: 'down', state: 'trashed' }),
    server({ id: 'g', status: 'up', state: 'not-a-real-state' }),
  ]
  const s = fleetSummary(fleet)
  assert.equal(s.up, 2, 'an unknown state counts as active')
  assert.equal(s.down, 1, 'a parked machine reading down is not an outage')
  assert.equal(s.unknown, 0)
  assert.equal(s.total, 3)
  assert.equal(s.active, 3)
  assert.equal(s.inactive, 1)
  assert.equal(s.pending, 1)
  assert.equal(s.archived, 1)
  assert.equal(s.trashed, 1)
  assert.equal(s.live, 5, 'everything not archived or trashed')
})

test('liveFleet drops archived and trashed; isStateView names exactly their views', () => {
  const fleet = [
    server({ id: 'a' }),
    server({ id: 'b', state: 'inactive' }),
    server({ id: 'c', state: 'archived' }),
    server({ id: 'd', state: 'trashed' }),
  ]
  assert.deepEqual(liveFleet(fleet).map((s) => s.id), ['a', 'b'])
  assert.equal(isStateView('archived'), true)
  assert.equal(isStateView('trashed'), true)
  assert.equal(isStateView('inactive'), false)
  assert.equal(isStateView('all'), false)
  assert.equal(isStateView('down'), false)
})

test('filterByStatus: a state view shows only that state, a status view starts from the live fleet', () => {
  const fleet = [
    server({ id: 'a', status: 'down' }),
    server({ id: 'b', status: 'down', state: 'inactive' }),
    server({ id: 'c', status: 'down', state: 'trashed' }),
  ]
  assert.deepEqual(filterByStatus(fleet, 'trashed').map((s) => s.id), ['c'])
  assert.deepEqual(filterByStatus(fleet, 'down').map((s) => s.id), ['a'], 'a parked machine is not "down"')
  assert.deepEqual(filterByStatus(fleet, 'all').map((s) => s.id), ['a', 'b'])
})

test('prometheusSilent: only when metrics and targets both fail and neither ever answered', () => {
  const err = new Error('Cannot reach Prometheus')
  assert.equal(prometheusSilent({ metricsError: err, metricsAt: null, targetsError: err, targetsAt: null }), true)
  // Answered once: a later failure is a stale page, not a silent Prometheus.
  assert.equal(prometheusSilent({ metricsError: err, metricsAt: 5, targetsError: err, targetsAt: null }), false)
  assert.equal(prometheusSilent({ metricsError: err, metricsAt: null, targetsError: err, targetsAt: 5 }), false)
  // One of the two still answering (or not yet asked): not silent.
  assert.equal(prometheusSilent({ metricsError: err, metricsAt: null, targetsError: null, targetsAt: null }), false)
  assert.equal(prometheusSilent({ metricsError: null, metricsAt: null, targetsError: null, targetsAt: null }), false)
})

test('statusText names a silent Prometheus instead of a first scrape', () => {
  assert.equal(statusText({ status: 'unknown', promSilent: true }), PROM_SILENT_TEXT)
  assert.equal(statusText({ status: 'unknown' }), STATUS_TEXT.unknown)
  assert.equal(statusText({ status: 'up', promSilent: true }), STATUS_TEXT.up)
})

test('parkedLast puts parked machines under the fleet proper and keeps the order within each', () => {
  const rows = [
    server({ id: 'a', name: 'spare', state: 'inactive' }),
    server({ id: 'b', name: 'web-2' }),
    server({ id: 'c', name: 'new', state: 'pending' }),
    server({ id: 'd', name: 'web-1' }),
    server({ id: 'e', name: 'old', state: 'inactive' }),
  ]
  // The panel's own order among the active ones and among the parked ones;
  // pending before inactive, as the grid ranks them.
  assert.deepEqual(parkedLast(rows).map((s) => s.name), ['web-2', 'web-1', 'new', 'spare', 'old'])
  // A new array: the panel's list is not reordered under it.
  assert.equal(rows[0].name, 'spare')
  // An all-active list comes back in the order it went in.
  const active = rows.filter((s) => s.state === 'active')
  assert.deepEqual(parkedLast(active), active)
})

test("parkedLast finds a row's machine through serverOf, and an unknown machine stays where it is", () => {
  const fleet = new Map([
    ['sw', server({ id: 'sw', state: 'inactive' })],
    ['core', server({ id: 'core' })],
  ])
  const ports = [
    { key: 1, serverId: 'sw' },
    { key: 2, serverId: 'gone' },
    { key: 3, serverId: 'core' },
    { key: 4, serverId: 'sw' },
  ]
  assert.deepEqual(parkedLast(ports, (p) => fleet.get(p.serverId)).map((p) => p.key), [2, 3, 1, 4])
  assert.deepEqual(parkedLast([]), [])
})
