// queryBatch: one request for many queries, and a member that fails must not
// take the others with it. fetch is stubbed; nothing here touches a network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PrometheusError, queryBatch, queryRangeBatch } from '../src/lib/prometheus.js'

const envelope = (result) => ({ status: 'success', data: { resultType: 'vector', result } })
const failure = (error) => ({ status: 'error', errorType: 'execution', error })

function withFetch(impl, fn) {
  const before = globalThis.fetch
  globalThis.fetch = impl
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = before
    })
}

const ok = (body, status = 200) =>
  Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) })

test('queryBatch keeps the members that answered and names the ones that did not', async () => {
  await withFetch(
    () =>
      ok({
        cores: envelope([{ metric: {}, value: [1, '8'] }]),
        disks: failure('many-to-many matching not allowed'),
        memory: envelope([{ metric: {}, value: [1, '16']}]),
      }),
    async () => {
      const { data, errors, error } = await queryBatch({ cores: 'a', disks: 'b', memory: 'c' }, 1)
      assert.equal(data.cores.result[0].value[1], '8')
      assert.equal(data.memory.result[0].value[1], '16')
      assert.deepEqual(data.disks, { result: [] }, 'a failed member is an empty slice, not a missing key')
      assert.deepEqual(errors, { disks: 'many-to-many matching not allowed' })
      assert.equal(error, 'many-to-many matching not allowed')
    }
  )
})

test('queryBatch reports no error when every member answers', async () => {
  await withFetch(
    () => ok({ a: envelope([]) }),
    async () => {
      const { errors, error } = await queryBatch({ a: 'x' }, 1)
      assert.deepEqual(errors, {})
      assert.equal(error, null)
    }
  )
})

test('queryBatch posts every query with the time, once', async () => {
  const calls = []
  await withFetch(
    (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) })
      return ok({ a: envelope([]), b: envelope([]) })
    },
    async () => {
      await queryBatch({ a: 'up', b: 'down' }, 1234)
      assert.equal(calls.length, 1)
      assert.ok(calls[0].url.endsWith('/prom/batch'))
      assert.deepEqual(calls[0].body, { queries: { a: 'up', b: 'down' }, time: 1234 })
    }
  )
})

test('queryBatch fails as a whole only when the API itself does', async () => {
  await withFetch(
    () => ok({}, 502),
    async () => {
      await assert.rejects(queryBatch({ a: 'x' }, 1), (err) => err instanceof PrometheusError && err.status === 502)
    }
  )
  await withFetch(
    () => Promise.reject(new TypeError('fetch failed')),
    async () => {
      await assert.rejects(queryBatch({ a: 'x' }, 1), /Cannot reach the UniDash API/)
    }
  )
})

// queryRangeBatch: the server page's charts as one request.
const matrix = (result) => ({ status: 'success', data: { resultType: 'matrix', result } })

test('queryRangeBatch posts every chart as a range member, once, through the batch route', async () => {
  const calls = []
  await withFetch(
    (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) })
      return ok({ cpu: matrix([]), disk: matrix([]) })
    },
    async () => {
      await queryRangeBatch({
        cpu: { query: 'up', start: 100, end: 700, step: 60 },
        disk: { query: 'down', start: 100, end: 700, step: 60 },
      })
      assert.equal(calls.length, 1)
      assert.ok(calls[0].url.endsWith('/prom/batch'))
      // The step as Prometheus reads it; no `queries` and no `time`, which
      // belong to the instant members.
      assert.deepEqual(calls[0].body, {
        ranges: {
          cpu: { query: 'up', start: 100, end: 700, step: '60' },
          disk: { query: 'down', start: 100, end: 700, step: '60' },
        },
      })
    }
  )
})

test('queryRangeBatch keeps the charts that answered and names the one that did not', async () => {
  const series = { metric: { server_id: 'a' }, values: [[1, '2']] }
  await withFetch(
    () => ok({ cpu: matrix([series]), temps: failure('a range query may cover at most 31 days') }),
    async () => {
      const { data, errors, error } = await queryRangeBatch({
        cpu: { query: 'a', start: 0, end: 60, step: 15 },
        temps: { query: 'b', start: 0, end: 60, step: 15 },
      })
      assert.deepEqual(data.cpu.result, [series])
      assert.deepEqual(data.temps, { result: [] })
      assert.deepEqual(errors, { temps: 'a range query may cover at most 31 days' })
      assert.equal(error, 'a range query may cover at most 31 days')
    }
  )
})

test('queryRangeBatch reports a lapsed session the way every other read does', async () => {
  await withFetch(
    () => ok({ detail: 'Not signed in' }, 401),
    async () => {
      await assert.rejects(
        queryRangeBatch({ cpu: { query: 'a', start: 0, end: 60, step: 15 } }),
        (err) => err instanceof PrometheusError && err.signedOut === true
      )
    }
  )
})
