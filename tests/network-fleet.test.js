// Every network device's ports at once (lib/interfaces.js, the fleet-wide
// half) and the questions they are folded from (lib/networkFleet.js): what
// the network overview's Ports down, Busiest links, Errors and discards and
// type panels draw. Pure - the queries' answers are written out here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { busiestLinks, devicesIn, errorsAndDiscards, portsDown } from '../src/lib/interfaces.js'
import {
  LINK_QUERIES,
  PORT_QUERIES,
  TYPE_READINGS,
  foldTypeReadings,
  typeQueries,
} from '../src/lib/networkFleet.js'
import { DIALECTS } from '../src/metrics.js'

const port = (serverId, serverName, ifIndex, ifName, ifAlias = '') => ({
  server_id: serverId,
  server_name: serverName,
  ifIndex: String(ifIndex),
  ifName,
  ifAlias,
  ifDescr: ifName,
})
const row = (metric, value) => ({ metric, value })

const CORE = (i, name, alias) => port('core', 'core-sw1', i, name, alias)
const EDGE = (i, name, alias) => port('edge', 'fw-edge', i, name, alias)

test('ports that lost their link: the newest outage first, only for the devices shown', () => {
  const rows = [
    row(CORE(24, 'Gi1/0/24', 'uplink to access-sw3'), 720),
    row(CORE(31, 'Gi1/0/31', 'printer, 2nd floor'), 3 * 3600),
    row(EDGE(3, 'port3'), 60),
    // Not a fleet port at all: no server_id, or no ifIndex.
    row({ ifIndex: '9', ifName: 'x' }, 10),
    row({ server_id: 'core', ifName: 'y' }, 10),
  ]
  const all = portsDown(rows)
  assert.deepEqual(all.map((r) => [r.serverName, r.name, r.downFor]), [
    ['fw-edge', 'port3', 60],
    ['core-sw1', 'Gi1/0/24', 720],
    ['core-sw1', 'Gi1/0/31', 10800],
  ])
  assert.equal(all[1].alias, 'uplink to access-sw3')
  assert.deepEqual(portsDown(rows, new Set(['core'])).map((r) => r.name), ['Gi1/0/24', 'Gi1/0/31'])
  assert.deepEqual(portsDown(rows, new Set()), [])
})

test('busiest links: the fullest first, each with its own speed', () => {
  const util = [
    row(CORE(1, 'Te1/1/1'), 0.87),
    row(EDGE(1, 'wan1'), 0.91),
    row(port('dist', 'dist-sw2', 1, 'Gi1/0/1'), 0.44),
  ]
  const speeds = [row(CORE(1, 'Te1/1/1'), 10000), row(EDGE(1, 'wan1'), 1000)]
  const links = busiestLinks(util, speeds)
  assert.deepEqual(links.map((l) => [l.serverName, l.name, l.share, l.speed]), [
    ['fw-edge', 'wan1', 0.91, 1e9],
    ['core-sw1', 'Te1/1/1', 0.87, 1e10],
    // A port whose speed did not come back reads as not known, never as 0.
    ['dist-sw2', 'Gi1/0/1', 0.44, null],
  ])
  assert.deepEqual(busiestLinks(util, speeds, new Set(['edge'])).map((l) => l.name), ['wan1'])
})

test('errors and discards: one row per port, whichever list named it, errors first', () => {
  const errors = [row(CORE(7, 'Gi1/0/7'), 1204.4), row(CORE(8, 'Gi1/0/8'), 2)]
  const discards = [row(EDGE(3, 'port3'), 388), row(CORE(8, 'Gi1/0/8'), 5000)]
  const rows = errorsAndDiscards(errors, discards)
  assert.deepEqual(rows.map((r) => [r.name, r.errors, r.discards]), [
    ['Gi1/0/7', 1204, null],
    ['Gi1/0/8', 2, 5000],
    ['port3', null, 388],
  ])
  assert.deepEqual(errorsAndDiscards(errors, discards, new Set(['edge'])).map((r) => r.name), ['port3'])
})

test('devicesIn names the devices a list mentions', () => {
  const set = devicesIn([row(CORE(1, 'a'), 1), row(CORE(2, 'b'), 1), row(EDGE(1, 'c'), 1), row({}, 1)])
  assert.deepEqual([...set].sort(), ['core', 'edge'])
})

test('every fleet-wide question keeps server_id, so the API can scope its answer', () => {
  // Per-machine folds (max without instance) and counts by server_id keep
  // the label; a bare count() or sum() across devices would drop it, and the
  // API refuses to hand a scoped caller an answer it cannot attribute.
  for (const [key, query] of Object.entries({ ...LINK_QUERIES, ...PORT_QUERIES })) {
    assert.ok(!/\b(count|sum)\s*\(/.test(query.replace(/count by \(server_id\)/g, '')), `${key}: ${query}`)
    assert.ok(/max without \(instance\)|count by \(server_id\)/.test(query), key)
  }
  // Loopbacks, VLANs and tunnels are left out of every list, as on a
  // device's own Interfaces panel.
  for (const key of ['busiest', 'saturated', 'lostLink', 'errors', 'discards']) {
    const query = { ...LINK_QUERIES, ...PORT_QUERIES }[key]
    assert.match(query, /unless on \(instance, ifIndex\) ifType_info\{ifType=~"softwareLoopback/, key)
  }
  // The same shapes as the alert rules: 85% of the link, a link up in the
  // last day.
  assert.match(LINK_QUERIES.saturated, /> 0\.85/)
  assert.match(PORT_QUERIES.lostLink, /\[1d:1m\]/)
})

test('the type panels ask only the roles the dialect defines, and fold each device to one figure', () => {
  const dialect = {
    upsOnBattery: (f) => `ups_on_battery${JSON.stringify(f)}`,
    upsRuntime: () => 'ups_runtime_seconds',
    pduLoad: () => 'pdu_load_amps',
  }
  const asked = typeQueries(dialect, ['ups', 'pdu', 'switch'])
  assert.deepEqual(asked, {
    'ups.onBattery': 'ups_on_battery{}',
    'ups.runtime': 'ups_runtime_seconds',
    // A role this build does not have is not asked, and reads "not reported".
    'ups.charge': null,
    'pdu.load': 'pdu_load_amps',
  })

  const answers = {
    'ups.onBattery': [row({ server_id: 'u1' }, '0'), row({ server_id: 'u2' }, '1')],
    'ups.runtime': [row({ server_id: 'u1' }, '1800'), row({ server_id: 'u1' }, '1200'), row({ server_id: 'u2' }, 'NaN')],
    'pdu.load': [row({ server_id: 'p1' }, '4.5'), row({ server_id: 'p1' }, '3.25')],
  }
  const rowsOf = (key) => answers[key] || []
  const ups = foldTypeReadings('ups', rowsOf, asked)
  assert.deepEqual(ups.reported, { onBattery: true, runtime: true, charge: false })
  // A UPS's runtime is its shortest estimate; a reading that is not a
  // number is no reading.
  assert.deepEqual(ups.byServer.get('u1'), { onBattery: 0, runtime: 1200 })
  assert.deepEqual(ups.byServer.get('u2'), { onBattery: 1 })
  // A PDU's banks add up.
  assert.deepEqual(foldTypeReadings('pdu', rowsOf, asked).byServer.get('p1'), { load: 7.75 })
  assert.deepEqual(Object.keys(TYPE_READINGS), ['ups', 'pdu', 'sensor', 'nas'])
})

test('the role names the type panels read are the contract\'s', () => {
  const roles = Object.values(TYPE_READINGS).flat().map((r) => r.role)
  assert.deepEqual(roles, [
    'upsOnBattery',
    'upsRuntime',
    'upsCharge',
    'pduLoad',
    'sensorTemperature',
    'sensorHumidity',
    'nasStorageUsed',
    'nasStorageSize',
  ])
  // Whatever the dialect has today, asking never throws.
  assert.doesNotThrow(() => typeQueries(DIALECTS.network, ['ups', 'pdu', 'sensor', 'nas']))
})
