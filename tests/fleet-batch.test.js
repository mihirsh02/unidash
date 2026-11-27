// The fleet batch asks for the figures Prometheus records (the unidash-fleet
// group in prometheus/alert.rules.yml) and falls back to the raw expressions
// only for a figure the recording cannot answer. fetch is stubbed; the counts
// here are what one refresh tick sends.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FLEET_QUERIES, RAW_FIGURES, RECORDED, fetchFleetMetrics, unrecorded } from '../src/lib/fleetBatch.js'

const envelope = (result) => ({ status: 'success', data: { resultType: 'vector', result } })
const sample = (server_id, value) => ({ metric: { server_id }, value: [1, String(value)] })

/** A stand-in for /api/prom/batch: `answers(query)` is each member's result. */
function withBatch(answers, fn) {
  const before = globalThis.fetch
  const batches = []
  globalThis.fetch = async (url, init) => {
    const { queries } = JSON.parse(init.body)
    batches.push(queries)
    const body = Object.fromEntries(Object.entries(queries).map(([key, q]) => [key, answers(q, key)]))
    return { ok: true, status: 200, json: async () => body }
  }
  return Promise.resolve()
    .then(() => fn(batches))
    .finally(() => {
      globalThis.fetch = before
    })
}

test('CPU, memory and disk are read from the recorded series, one query each for the whole fleet', () => {
  // The recorded series for the server dialects, and a network device's
  // own CPU and memory beside them (the recording rules do not cover SNMP).
  assert.equal(FLEET_QUERIES.cpu, 'max by (server_id) (unidash:cpu_percent) or max by (server_id) (avg by (server_id, server_name) (hrProcessorLoad))')
  assert.match(FLEET_QUERIES.memory, /^max by \(server_id\) \(unidash:memory_percent\) or max by \(server_id\) \(100 \* .*hrStorageUsed/)
  assert.equal(FLEET_QUERIES.disk, 'max by (server_id) (unidash:disk_percent)')
  // No server dialect's own metric is left in the three.
  for (const role of Object.keys(RECORDED)) {
    assert.doesNotMatch(FLEET_QUERIES[role], /node_|windows_/, role)
  }
})

test('the fallback is the expression the cards asked before the rules existed', () => {
  assert.match(RAW_FIGURES.cpu, /node_cpu_seconds_total.* or .*windows_cpu_time_total/)
  assert.match(RAW_FIGURES.memory, /node_memory_MemAvailable_bytes.* or .*windows_memory_available_bytes/)
  assert.match(RAW_FIGURES.disk, /node_filesystem_avail_bytes.* or .*windows_logical_disk_free_bytes/)
})

test('a figure is asked again only when it answered empty while something is up', () => {
  const up = [{ metric: { server_id: 'a' }, value: 1 }]
  assert.deepEqual(unrecorded({ up, cpu: [], memory: [], disk: [] }), ['cpu', 'memory', 'disk'])
  assert.deepEqual(unrecorded({ up, cpu: [{ value: 5 }], memory: [], disk: [{ value: 1 }] }), ['memory'])
  // A failed member keeps its last values; asking it again would not help.
  assert.deepEqual(unrecorded({ up, cpu: [], memory: [], disk: [] }, { cpu: 'boom' }), ['memory', 'disk'])
  // Nothing up, nothing to record: an empty fleet is not asked twice a tick.
  assert.deepEqual(unrecorded({ up: [{ value: 0 }], cpu: [], memory: [], disk: [] }), [])
  assert.deepEqual(unrecorded({ up: [], cpu: [], memory: [], disk: [] }), [])
})

test('with the rules recording, one tick is one request', async () => {
  await withBatch(
    (q) => envelope(q.includes('unidash:') || q.includes('up{') ? [sample('a', q.includes('up{') ? 1 : 42)] : []),
    async (batches) => {
      const got = await fetchFleetMetrics(1)
      assert.equal(batches.length, 1)
      assert.equal(got.a.cpu, 42)
      assert.equal(got.a.disk, 42)
    }
  )
})

test('a fresh Prometheus with nothing recorded yet is asked the raw figures, in one more request', async () => {
  await withBatch(
    (q) => {
      if (q.includes('up{')) return envelope([sample('a', 1)])
      if (q.includes('unidash:')) return envelope([])
      return envelope([sample('a', q.includes('cpu') ? 12 : 34)])
    },
    async (batches) => {
      const got = await fetchFleetMetrics(1)
      assert.equal(batches.length, 2)
      assert.deepEqual(Object.keys(batches[1]).sort(), ['cpu', 'disk', 'memory'])
      assert.equal(batches[1].cpu, RAW_FIGURES.cpu)
      assert.equal(got.a.cpu, 12)
      assert.equal(got.a.memory, 34)
    }
  )
})

test('a fallback that fails keeps the last values, as any failed member does', async () => {
  const before = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (url, init) => {
    calls += 1
    if (calls > 1) return { ok: false, status: 503, json: async () => ({}) }
    const { queries } = JSON.parse(init.body)
    const body = Object.fromEntries(
      Object.entries(queries).map(([key, q]) => [key, envelope(q.includes('up{') ? [sample('a', 1)] : [])])
    )
    return { ok: true, status: 200, json: async () => body }
  }
  try {
    const got = await fetchFleetMetrics(1, undefined, { a: { cpu: 7, memory: 8, disk: 9 } })
    assert.equal(calls, 2)
    assert.equal(got.a.up, 1)
    assert.equal(got.a.cpu, 7)
    assert.equal(got.a.disk, 9)
  } finally {
    globalThis.fetch = before
  }
})
