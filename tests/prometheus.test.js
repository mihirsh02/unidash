// The pure half of the Prometheus client: response normalisation, series
// naming and the host:port helpers. The fetching functions read
// window.location and are not exercised here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PrometheusError,
  hostOf,
  normalizeInstant,
  normalizeRange,
  portOf,
  seriesName,
  withPort,
} from '../src/lib/prometheus.js'
import { targetsOf } from '../src/lib/inventory.js'

test('normalizeInstant maps a vector and drops non-numeric samples', () => {
  const rows = normalizeInstant({
    resultType: 'vector',
    result: [
      { metric: { server_id: 'a' }, value: [1700000000, '12.5'] },
      { metric: { server_id: 'b' }, value: [1700000000, 'NaN'] },
      { metric: { server_id: 'c' }, value: [1700000000, '+Inf'] },
      { value: [1700000001, '1'] },
    ],
  })
  assert.deepEqual(rows, [
    { metric: { server_id: 'a' }, value: 12.5, timestamp: 1700000000000 },
    { metric: {}, value: 1, timestamp: 1700000001000 },
  ])
  assert.deepEqual(normalizeInstant(null), [])
  assert.deepEqual(normalizeInstant({}), [])
})

test('normalizeRange maps a matrix, drops NaN points and empty series', () => {
  const series = normalizeRange({
    resultType: 'matrix',
    result: [
      { metric: { device: 'sda' }, values: [[1, '1'], [2, 'NaN'], [3, '3']] },
      { metric: { device: 'sdb' }, values: [[1, 'NaN']] },
      { metric: { device: 'sdc' } },
    ],
  })
  assert.deepEqual(series, [
    { metric: { device: 'sda' }, points: [{ t: 1000, v: 1 }, { t: 3000, v: 3 }] },
  ])
  assert.deepEqual(normalizeRange(undefined), [])
})

test('seriesName prefers server_name, then names the part, and falls back', () => {
  assert.equal(seriesName({ server_name: 'app-01', instance: '10.0.0.1:9100' }), 'app-01')
  assert.equal(seriesName({ instance: '10.0.0.1:9100' }), '10.0.0.1:9100')
  assert.equal(seriesName({ server_name: 'app-01', mountpoint: '/' }), 'app-01 · /')
  assert.equal(seriesName({ server_name: 'app-01', device: 'eth0' }), 'app-01 · eth0')
  assert.equal(seriesName({ server_name: 'app-01', kind: 'cpu', sensor: 'Package id 0' }), 'app-01 · CPU · Package id 0')
  assert.equal(seriesName({ sensor: 'zone0' }), 'zone0', 'a sensor without a kind is named as itself')
  assert.equal(seriesName({ job: 'prometheus' }), 'prometheus')
  assert.equal(seriesName({ __name__: 'up' }), 'up')
  assert.equal(seriesName({}, 'CPU'), 'CPU')
  assert.equal(seriesName(null), 'value')
})

test('hostOf strips the port from IPv4, hostname and bracketed IPv6 instances', () => {
  assert.equal(hostOf('10.0.0.5:9100'), '10.0.0.5')
  assert.equal(hostOf('web-01.example.com:9182'), 'web-01.example.com')
  assert.equal(hostOf('[2001:db8::1]:9100'), '2001:db8::1')
  assert.equal(hostOf('[::1]:9116'), '::1')
  assert.equal(hostOf('web-01'), 'web-01', 'no port at all')
  assert.equal(hostOf('2001:db8::1'), '2001:db8::1', 'a bare IPv6 address keeps its last group')
  assert.equal(hostOf('[2001:db8::1]'), '2001:db8::1', 'brackets without a port')
  assert.equal(hostOf(''), '')
  assert.equal(hostOf(undefined), '')
})

test('portOf is the other half of the instance', () => {
  assert.equal(portOf('10.0.0.5:9100'), '9100')
  assert.equal(portOf('[2001:db8::1]:9182'), '9182')
  assert.equal(portOf('web-01'), '')
  assert.equal(portOf('2001:db8::1'), '', 'a bare IPv6 address has no port to read')
  assert.equal(portOf('[2001:db8::1]'), '')
})

test('withPort brackets IPv6 and round-trips through hostOf', () => {
  assert.equal(withPort('10.0.0.5', 9100), '10.0.0.5:9100')
  assert.equal(withPort('2001:db8::1', 9100), '[2001:db8::1]:9100')
  assert.equal(withPort('[2001:db8::1]', 9100), '[2001:db8::1]:9100', 'already bracketed is left alone')
  for (const host of ['10.0.0.5', 'web-01', '2001:db8::1', '::1']) {
    assert.equal(hostOf(withPort(host, 9100)), host)
    assert.equal(portOf(withPort(host, 9100)), '9100')
  }
})

test('targetsOf names every address as Prometheus will, primary first', () => {
  assert.deepEqual(
    targetsOf({ address: '10.0.0.5', addresses: ['10.0.0.5', '2001:db8::1'], port: 9182 }),
    ['10.0.0.5:9182', '[2001:db8::1]:9182']
  )
  assert.deepEqual(targetsOf({ address: 'web-01', addresses: [], port: 9100 }), ['web-01:9100'], 'an empty list falls back to the primary')
})

test('PrometheusError carries status and cause', () => {
  const cause = new TypeError('fetch failed')
  const err = new PrometheusError('Cannot reach Prometheus', { status: 502, cause })
  assert.equal(err.name, 'PrometheusError')
  assert.equal(err.message, 'Cannot reach Prometheus')
  assert.equal(err.status, 502)
  assert.equal(err.cause, cause)
  assert.ok(err instanceof Error)
})
