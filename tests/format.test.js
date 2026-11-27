// Formatting helpers. Anything locale-dependent (toLocaleString, the time
// formatters) is left out so the suite passes on any machine.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatAxis, formatBytes, formatDuration, formatRelative, formatValue, levelFor, thresholdStatus, utc } from '../src/lib/format.js'

test('formatValue renders by unit and dashes out missing values', () => {
  assert.equal(formatValue(null), '—')
  assert.equal(formatValue(undefined, 'percent'), '—')
  assert.equal(formatValue(NaN, 'percent'), '—')
  assert.equal(formatValue(12.345, 'percent'), '12.3%')
  assert.equal(formatValue(1, 'updown'), 'Up')
  assert.equal(formatValue(0, 'updown'), 'Down')
  assert.equal(formatValue(41.6, 'celsius'), '42°C', 'whole degrees')
  assert.equal(formatValue(1536, 'bytes'), '1.50 KB')
  assert.equal(formatValue(2048, 'bytes/sec'), '2.00 KB/s')
  assert.equal(formatValue(3.14159, 'no-such-unit'), '3.14', 'unknown unit falls back to raw')
})

test('formatBytes picks a unit per value and one decimal past 10', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512.0 B')
  assert.equal(formatBytes(10 * 1024 ** 3), '10.0 GB')
  assert.equal(formatBytes(1.5 * 1024 ** 4), '1.50 TB')
  assert.equal(formatBytes(Infinity), '—')
})

test('formatDuration spans milliseconds to days', () => {
  assert.equal(formatDuration(0), '0s')
  assert.equal(formatDuration(0.0042), '4.2ms')
  assert.equal(formatDuration(0.25), '250ms')
  assert.equal(formatDuration(5.5), '5.5s')
  assert.equal(formatDuration(42), '42s')
  assert.equal(formatDuration(90061), '1d 1h 1m')
  assert.equal(formatDuration(3600), '1h')
  assert.equal(formatDuration(NaN), '—')
})

test('formatRelative reads as "ago" at every scale and never goes negative', () => {
  assert.equal(formatRelative(0), '0s ago')
  assert.equal(formatRelative(-3), '0s ago', 'a clock a few seconds ahead is not "in the future"')
  assert.equal(formatRelative(59.6), '60s ago')
  assert.equal(formatRelative(61), '1m ago')
  assert.equal(formatRelative(3599), '59m ago')
  assert.equal(formatRelative(3600), '60m ago', 'exactly an hour is still minutes')
  assert.equal(formatRelative(7380), '2h 3m ago')
})

test('formatRelative switches to days past the first one', () => {
  assert.equal(formatRelative(86399), '23h 59m ago', 'just under a day is still hours')
  assert.equal(formatRelative(86400), '1d ago')
  assert.equal(formatRelative(144 * 3600 + 180), '6d ago', 'not "144h 3m ago"')
  assert.equal(formatRelative(2 * 86400 + 5 * 3600 + 59), '2d 5h ago')
})

test('thresholdStatus compares against operator/value pairs, worst first', () => {
  const t = { warn: { operator: '>', value: 80 }, crit: { operator: '>', value: 95 } }
  assert.equal(thresholdStatus(50, t), 'ok')
  assert.equal(thresholdStatus(80, t), 'ok', 'strictly greater')
  assert.equal(thresholdStatus(81, t), 'warn')
  assert.equal(thresholdStatus(96, t), 'crit')
  assert.equal(thresholdStatus(null, t), null)
  assert.equal(thresholdStatus(NaN, t), null)
  assert.equal(thresholdStatus(42), 'ok', 'no thresholds at all is fine')

  const low = { warn: { operator: '<', value: 20 }, crit: { operator: '<', value: 5 } }
  assert.equal(thresholdStatus(10, low), 'warn')
  assert.equal(thresholdStatus(1, low), 'crit')
})

test('levelFor uses inclusive warn/crit ceilings', () => {
  const t = { warn: 80, crit: 90 }
  assert.equal(levelFor(79.9, t), 'ok')
  assert.equal(levelFor(80, t), 'warn')
  assert.equal(levelFor(90, t), 'crit')
  assert.equal(levelFor(50, undefined), null)
  assert.equal(levelFor(null, t), null)
})

test('a temperature below one degree keeps its decimal', () => {
  // Rounding 0.2 to "0" reports a sensor that answered as one that did not,
  // which is the same lie as showing missing data as zero.
  assert.equal(formatValue(0.2, 'celsius'), '0.2°C')
  assert.equal(formatValue(0.9, 'celsius'), '0.9°C')
  assert.equal(formatValue(-0.3, 'celsius'), '-0.3°C')
})

test('a real temperature is still whole degrees', () => {
  // Sensors are not accurate to a tenth, and a decimal implies they are.
  assert.equal(formatValue(48.2, 'celsius'), '48°C')
  assert.equal(formatValue(54.6, 'celsius'), '55°C')
  assert.equal(formatValue(1.4, 'celsius'), '1°C')
  assert.equal(formatValue(0, 'celsius'), '0°C')
})

test('the chart axis rounds the same way as the cards', () => {
  assert.equal(formatAxis(0.2, 'celsius'), '0.2°')
  assert.equal(formatAxis(48.2, 'celsius'), '48°')
})

test('utc sorts like ISO 8601 but reads like a time', () => {
  assert.equal(utc(Date.UTC(2026, 8, 19, 9, 40, 12)), '2026-09-19 09:40:12')
  assert.equal(utc(null), '')
  assert.equal(utc('not a time'), '')
})
