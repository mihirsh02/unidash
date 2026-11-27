import { test } from 'node:test'
import assert from 'node:assert/strict'
import { widenRate } from '../src/lib/prometheus.js'

test('a chart rate window widens to the step once points are further apart than 5 minutes', () => {
  const q = 'rate(node_cpu_seconds_total[5m])'
  assert.equal(widenRate(q, 45), q)
  assert.equal(widenRate(q, 300), q)
  assert.equal(widenRate(q, 7560), 'rate(node_cpu_seconds_total[7560s])')
})

test('a subquery window widens too, keeping its resolution', () => {
  assert.equal(widenRate('deriv(x[90s])[5m:30s]', 7560), 'deriv(x[90s])[7560s:30s]')
})
