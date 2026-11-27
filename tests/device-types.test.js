// Network device types: the one list (lib/deviceTypes.js), the roles each
// type's panel reads (metrics/network.js), and that those roles, the alert
// rules and the SNMP modules name the same series. A role that asks for a
// metric no module publishes returns nothing forever and looks like a device
// that reports nothing; a rule that folds different metrics from the role of
// the same figure fires on a number the page does not show.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  DEFAULT_DEVICE_TYPE,
  DEVICE_NEEDS,
  DEVICE_TYPE_KEYS,
  DEVICE_TYPES,
  deviceTypeInfo,
  deviceTypeLabel,
  deviceTypeOf,
} from '../src/lib/deviceTypes.js'
import { DIALECTS, fleetQuery } from '../src/metrics.js'
import {
  NAS_VOLUME_LIMIT,
  SENSOR_LIMITS,
  UPS_LIMITS,
  figure,
  formatAmps,
  outletRows,
  readingState,
  sensorRows,
  upsFigures,
  volumeRows,
} from '../src/lib/devicePanels.js'

const NET = DIALECTS.network
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

// --- the list -------------------------------------------------------------------

test('the nine types, their labels and their order are the contract', () => {
  assert.deepEqual(DEVICE_TYPE_KEYS, ['switch', 'router', 'firewall', 'nas', 'wap', 'nic', 'ups', 'pdu', 'sensor'])
  assert.deepEqual(
    DEVICE_TYPES.map((t) => [t.label, t.plural]),
    [
      ['Switch', 'Switches'],
      ['Router', 'Routers'],
      ['Firewall', 'Firewalls'],
      ['NAS', 'NAS'],
      ['Access point', 'Access points'],
      ['NIC', 'NICs'],
      ['UPS', 'UPSs'],
      ['PDU', 'PDUs'],
      ['Environmental sensor', 'Environmental sensors'],
    ]
  )
  assert.equal(DEFAULT_DEVICE_TYPE, 'switch')
  for (const t of DEVICE_TYPES) {
    assert.match(t.icon, /^[A-Z]\w+Icon$/, t.key)
    assert.ok(t.hint.length > 20 && t.hint.length < 120, `${t.key}: one line of help`)
  }
})

test('the same keys as the API', () => {
  const models = read('../backend/app/models.py')
  const block = models.slice(models.indexOf('class DeviceType'), models.indexOf('DEFAULT_DEVICE_TYPE ='))
  assert.deepEqual([...block.matchAll(/^ {4}(\w+) = "(\w+)"$/gm)].map((m) => m[2]), DEVICE_TYPE_KEYS)
})

test('a row is typed only when it is a network device, and a switch when it says nothing', () => {
  assert.equal(deviceTypeOf({ os: 'network', device_type: 'ups' }), 'ups')
  assert.equal(deviceTypeOf({ os: 'network' }), 'switch')
  assert.equal(deviceTypeOf({ os: 'network', device_type: 'toaster' }), 'switch', 'a type this build does not know')
  assert.equal(deviceTypeOf({ os: 'linux', device_type: 'ups' }), null)
  assert.equal(deviceTypeOf(null), null)
  assert.equal(deviceTypeLabel('ups'), 'UPS')
  assert.equal(deviceTypeLabel('ups', true), 'UPSs')
  assert.equal(deviceTypeLabel('sensor', true), 'Environmental sensors')
  assert.equal(deviceTypeLabel('toaster'), 'toaster')
  assert.equal(deviceTypeLabel(null), '')
  assert.equal(deviceTypeInfo('nope'), null)
})

test('what a device needs names SNMP, both credentials and the port', () => {
  assert.match(DEVICE_NEEDS, /SNMP/)
  assert.match(DEVICE_NEEDS, /\(v2c\) or v3 user/)
  assert.match(DEVICE_NEEDS, /UDP 161/)
  assert.equal(NET.needs, DEVICE_NEEDS)
})

test('only a UPS, a PDU and a sensor box are not for their ports or their processors', () => {
  const without = DEVICE_TYPES.filter((t) => !t.ports).map((t) => t.key)
  assert.deepEqual(without, ['ups', 'pdu', 'sensor'])
  assert.deepEqual(DEVICE_TYPES.filter((t) => !t.hostResources).map((t) => t.key), without)
})

test('every role a type panel reads is one the network dialect has', () => {
  for (const t of DEVICE_TYPES) {
    for (const role of t.roles) assert.equal(typeof NET[role], 'function', `${t.key}: ${role}`)
    assert.equal(t.roles.length > 0, t.panel != null, t.key)
  }
})

// --- the roles --------------------------------------------------------------------

const scoped = { server_id: 'u1' }
const FOLDED = ['upsOnBattery', 'upsRuntime', 'upsCharge', 'upsLoad', 'upsInputVoltage', 'pduLoad', 'wapClients']
const ONE_PER_DEVICE = [...FOLDED, 'sensorTemperature', 'sensorHumidity']
const LISTS = { pduOutletLoad: 'outlet', sensorTemperatures: 'sensor', sensorHumidities: 'sensor', nasStorageUsed: 'volume', nasStorageSize: 'volume' }

test('a figure per device is one series per device, whichever MIB answers', () => {
  for (const role of FOLDED) {
    const q = NET[role](scoped)
    // Every alternative is aggregated to the device, so `or` picks the
    // first that answers for each device and nothing is listed twice.
    const parts = q.split(/\) or \(/)
    assert.ok(parts.length >= 2, `${role} folds more than one MIB: ${q}`)
    for (const part of parts) assert.match(part, /(max|min|avg) by \(server_id, server_name\)/, `${role}: ${part}`)
  }
  for (const role of ONE_PER_DEVICE) assert.ok(fleetQuery(role), `${role} is a fleet query too, for the network side's panels`)
  // A sensor box's figure is its hottest sensor, and the average of its humidities.
  assert.ok(NET.sensorTemperature(scoped).startsWith('max by (server_id, server_name) (max by (server_id, server_name, sensor) ('))
  assert.ok(NET.sensorHumidity(scoped).startsWith('avg by (server_id, server_name) (max by (server_id, server_name, sensor) ('))
})

test('a list per device keys its rows by one label, whichever vendor named it', () => {
  for (const [role, label] of Object.entries(LISTS)) {
    const q = NET[role](scoped)
    assert.ok(q.startsWith(`max by (server_id, server_name, ${label}) (`), `${role}: ${q.slice(0, 80)}`)
  }
})

test('the vendor MIBs come first, the standard one only for a device none answered', () => {
  const runtime = NET.upsRuntime(scoped)
  assert.ok(runtime.indexOf('upsAdvBatteryRunTimeRemaining_seconds') < runtime.indexOf('upsEstimatedMinutesRemaining'))
  assert.match(runtime, /upsAdvanceBatteryRunTimeRemaining\{server_id="u1"\} \/ 100/, 'CyberPower counts in ticks')
  assert.match(runtime, /upsEstimatedMinutesRemaining\{server_id="u1"\} \* 60/, 'RFC 1628 in minutes')
  const onBattery = NET.upsOnBattery(scoped)
  assert.match(onBattery, /upsBasicOutputStatus\{server_id="u1",upsBasicOutputStatus="onBattery"\}/)
  assert.match(onBattery, /upsBaseOutputStatus\{server_id="u1"\} == bool 3/)
  assert.match(onBattery, /upsOutputSource\{server_id="u1"\} == bool 5/)
  // A list: the standard MIB's rows only for a device no vendor answered for.
  for (const role of ['sensorTemperatures', 'sensorHumidities', 'nasStorageUsed', 'nasStorageSize']) {
    assert.match(NET[role](scoped), /\) unless on \(server_id\) \(/, role)
  }
  assert.match(NET.sensorTemperatures(scoped), /entPhySensorValue\{server_id="u1",entPhySensorType="8"\}/)
  assert.match(NET.sensorHumidities(scoped), /entPhySensorType="9"/)
  assert.match(NET.nasStorageSize(scoped), /hrStorageType="1\.3\.6\.1\.2\.1\.25\.2\.1\.4"/, 'fixed disks only')
})

test('units: amps, celsius, percent and bytes, converted where the device counts otherwise', () => {
  const pdu = NET.pduLoad(scoped)
  assert.match(pdu, /rPDU2PhaseStatusCurrent\{server_id="u1"\} \/ 10/, 'APC: tenths')
  assert.match(pdu, /\(infeedLoadValue\{server_id="u1"\} >= 0\) \/ 100/, 'Sentry3: hundredths, negative is unmeasured')
  assert.match(pdu, /\/ on \(instance, pduId, inletId, sensorType\) group_left \(\) \(10 \^ inletSensorDecimalDigits/, 'Raritan: by its digits')
  const temps = NET.sensorTemperatures(scoped)
  assert.match(temps, /\(sensorProbeTempDegree\{server_id="u1"\} - 32\) \* 5 \/ 9/, 'AKCP in Fahrenheit')
  assert.match(temps, /10 \^ \(3 \* \(entPhySensorScale\{server_id="u1"\} - 9\) - clamp_min\(entPhySensorPrecision\{server_id="u1"\}, 0\)\)/)
  assert.match(NET.nasStorageUsed(scoped), /\* 1048576/, 'ReadyNAS: megabytes')
  // Every series scoped to the device, on both sides of every join: with the
  // strings, the join lists and the groupings taken out, every name left is
  // a function, an operator or a metric, and each metric carries the filter.
  const WORDS = new Set(['max', 'min', 'avg', 'sum', 'count', 'and', 'or', 'unless', 'bool', 'label_replace', 'clamp_min'])
  for (const role of [...ONE_PER_DEVICE, ...Object.keys(LISTS)]) {
    const bare = NET[role](scoped)
      .replace(/"[^"]*"/g, '""')
      .replace(/\b(on|by|group_left|without) \([^)]*\)/g, '')
    for (const [, name, labels] of bare.matchAll(/\b([a-zA-Z_]\w*)(\{[^}]*\})?/g)) {
      if (WORDS.has(name)) continue
      assert.ok(labels && labels.includes('server_id=""'), `${role}: ${name} unscoped`)
    }
  }
})

// --- the roles, the rules and the modules name the same series -------------------

const METRIC = /\b([a-zA-Z_][a-zA-Z0-9_]*)\{/g
const metricsOf = (q) => new Set([...q.matchAll(METRIC)].map((m) => m[1]))

const rules = read('../prometheus/alert.rules.yml')
function ruleExpr(alert) {
  const at = rules.indexOf(`- alert: ${alert}\n`)
  assert.ok(at >= 0, alert)
  return rules.slice(at, rules.indexOf('\n        labels:', at))
}

test('each rule folds the series its figure\'s role folds', () => {
  const pairs = {
    UPSOnBattery: ['upsOnBattery'],
    UPSBatteryLow: ['upsRuntime', 'upsCharge'],
    UPSOverload: ['upsLoad'],
    SensorTemperatureHigh: ['sensorTemperatures'],
    SensorHumidityOutOfRange: ['sensorHumidities'],
    NASVolumeFull: ['nasStorageUsed'],
  }
  for (const [alert, roles] of Object.entries(pairs)) {
    const expr = ruleExpr(alert)
    for (const role of roles) {
      for (const metric of metricsOf(NET[role]({ server_id: 'x' }))) {
        // The ratio needs no allocation units: they cancel.
        if (alert === 'NASVolumeFull' && metric === 'hrStorageAllocationUnits') continue
        assert.ok(expr.includes(metric), `${alert} leaves out ${metric}, which ${role} reads`)
      }
    }
    assert.match(expr, /and on \(server_id\) unidash_active/, `${alert} is scoped to active devices`)
  }
})

test('every series a role reads is one deploy/compose/snmp.yml publishes', () => {
  const snmp = read('../deploy/compose/snmp.yml')
  const published = new Set([...snmp.matchAll(/^ {4}- name: (\w+)$/gm)].map((m) => m[1]))
  const labels = new Set([...snmp.matchAll(/labelname: (\w+)$/gm)].map((m) => m[1]))
  const roles = [...new Set(DEVICE_TYPES.flatMap((t) => t.roles)), 'upsOnBattery', 'upsRuntime', 'upsCharge', 'upsLoad', 'upsInputVoltage', 'pduLoad', 'sensorTemperature', 'sensorHumidity']
  for (const role of roles) {
    const q = NET[role]({ server_id: 'x' })
    for (const metric of metricsOf(q)) assert.ok(published.has(metric), `${role}: no module publishes ${metric}`)
    // And the label each list is named by, and each join is made on.
    // A DisplayString column is a series of its own, labelled by its own name.
    const labelled = (l) => labels.has(l) || published.has(l)
    for (const m of q.matchAll(/"(\w+)", "\(\.\+\)"\)/g)) assert.ok(labelled(m[1]), `${role}: no module labels ${m[1]}`)
    for (const m of q.matchAll(/on \(instance, ([\w, ]+)\)/g)) {
      for (const label of m[1].split(', ')) assert.ok(labelled(label), `${role}: joins on ${label}, which no module labels`)
    }
  }
})

// --- what the panels make of the readings -------------------------------------------

const reading = (rows, extra = {}) => ({ data: rows.map(([metric, value]) => ({ metric, value })), loading: false, answered: true, error: null, ...extra })

test('a panel is drawn once something is reported, holds its place while the first answer is out', () => {
  assert.deepEqual(readingState({ a: reading([[{}, 1]]), b: reading([]) }), { reported: true, error: null, waiting: false })
  assert.deepEqual(readingState({ a: reading([]), b: reading([]) }), { reported: false, error: null, waiting: false })
  assert.deepEqual(readingState({ a: reading([], { loading: true, answered: false }) }), { reported: false, error: null, waiting: true })
  // A later refresh is loading too; that is not "the first answer".
  assert.equal(readingState({ a: reading([], { loading: true, answered: true }) }).waiting, false)
  assert.equal(readingState({ a: reading([], { error: 'boom' }) }).error, 'boom')
  assert.equal(figure(reading([[{}, '42.5']])), 42.5)
  assert.equal(figure(reading([])), null)
})

test('a UPS is past its lines where the rules are', () => {
  const f = upsFigures({
    onBattery: reading([[{}, 1]]),
    runtime: reading([[{}, UPS_LIMITS.runtimeSeconds - 1]]),
    charge: reading([[{}, UPS_LIMITS.chargePercent]]),
    load: reading([[{}, UPS_LIMITS.loadPercent + 1]]),
    inputVoltage: reading([]),
  })
  assert.deepEqual(
    [f.onBattery, f.lowRuntime, f.lowCharge, f.overloaded, f.inputVoltage],
    [1, true, false, true, null]
  )
})

test('outlets in their own order, sensors joined by name, volumes fullest first', () => {
  assert.deepEqual(
    outletRows(reading([[{ outlet: 'Outlet 10' }, 1], [{ outlet: 'Outlet 2' }, 2.5], [{}, 9]])).map((o) => [o.name, o.amps]),
    [['Outlet 2', 2.5], ['Outlet 10', 1]]
  )
  const sensors = sensorRows(
    reading([[{ sensor: 'Rack 4' }, SENSOR_LIMITS.celsius + 1], [{ sensor: 'Inlet' }, 22]]),
    reading([[{ sensor: 'Rack 4' }, 45], [{ sensor: 'Store' }, SENSOR_LIMITS.humidityLow - 1]])
  )
  assert.deepEqual(
    sensors.map((s) => [s.name, s.celsius, s.humidity, s.hot, s.humidityOut]),
    [
      ['Inlet', 22, null, false, false],
      ['Rack 4', 33, 45, true, false],
      ['Store', null, 19, false, true],
    ]
  )
  const volumes = volumeRows(
    reading([[{ volume: 'a' }, 50], [{ volume: 'b' }, 95], [{ volume: 'c' }, 1]]),
    reading([[{ volume: 'a' }, 100], [{ volume: 'b' }, 100], [{ volume: 'c' }, 0]])
  )
  assert.deepEqual(volumes.map((v) => [v.name, v.percent, v.full]), [['b', 95, 95 > NAS_VOLUME_LIMIT], ['a', 50, false]])
  assert.equal(formatAmps(3.456), '3.5 A')
  assert.equal(formatAmps(null), '—')
})
