import assert from 'node:assert/strict'
import { test } from 'node:test'

import { diagnose, readScrapeError, summarise } from '../src/lib/incident.js'

// The PDF renderer needs a browser; everything that decides WHAT the report
// says does not, and that is the part worth pinning.

test('summarise reports min, max, mean and the last reading', () => {
  const s = summarise([{ t: 1, v: 10 }, { t: 2, v: 30 }, { t: 3, v: 20 }])
  assert.equal(s.min, 10)
  assert.equal(s.max, 30)
  assert.equal(s.mean, 20)
  assert.equal(s.last, 20)
  assert.equal(s.count, 3)
})

test('summarise returns null rather than NaN for an empty window', () => {
  assert.equal(summarise([]), null)
  assert.equal(summarise(undefined), null)
})

test('a timeout and a refused connection are told apart', () => {
  // The distinction that matters most in the whole report: a timeout means
  // nothing answered, a refusal means the machine answered and the exporter
  // was not running. They send you to different places.
  const timeout = readScrapeError('Get "http://10.0.0.4:9182/metrics": context deadline exceeded')
  assert.match(timeout.headline, /did not answer within the scrape timeout/)

  const refused = readScrapeError('dial tcp 10.0.0.4:9182: connect: connection refused')
  assert.match(refused.headline, /nothing was listening/)
  assert.match(refused.meaning, /exporter service being stopped/)
})

test('dns, routing, tls and auth failures each get their own reading', () => {
  assert.match(readScrapeError('dial tcp: lookup nope: no such host').headline, /did not resolve/)
  assert.match(readScrapeError('connect: no route to host').headline, /no network route/)
  assert.match(readScrapeError('x509: certificate has expired').headline, /TLS handshake/)
  assert.match(readScrapeError('server returned HTTP status 401 Unauthorized').headline, /unauthorised/)
})

test('an unrecognised error still produces a reading, never null', () => {
  assert.match(readScrapeError('something strange').headline, /scrape failed/i)
})

test('no error at all is null, not a guess', () => {
  assert.equal(readScrapeError(''), null)
  assert.equal(readScrapeError(null), null)
})

test('diagnose names the numbers it saw', () => {
  const signals = diagnose({
    lastError: 'context deadline exceeded',
    stats: {
      memory: { min: 80, max: 98.4, mean: 92, last: 98.4, count: 10 },
      disk: { min: 40, max: 41, mean: 40, last: 41, count: 10 },
      cpu: { min: 5, max: 20, mean: 10, last: 8, count: 10 },
    },
    alerts: [],
  })
  const kinds = signals.map((s) => s.kind)
  assert.ok(kinds.includes('scrape'))
  assert.ok(kinds.includes('memory'))
  // Disk and CPU were unremarkable, so they must not be mentioned: a report
  // that lists every metric whether or not it did anything is noise.
  assert.ok(!kinds.includes('disk'))
  assert.ok(!kinds.includes('cpu'))
  assert.match(signals.find((s) => s.kind === 'memory').text, /98\.4%/)
})

test('diagnose says plainly when nothing stands out', () => {
  const signals = diagnose({ lastError: null, stats: {}, alerts: [] })
  assert.equal(signals.length, 1)
  assert.equal(signals[0].kind, 'none')
  assert.match(signals[0].text, /without a visible warning/)
})

test('a reboot is reported only when uptime is shorter than the outage', () => {
  const base = { lastError: null, stats: {}, alerts: [] }
  const rebooted = diagnose({ ...base, rebooted: true, uptimeNow: 300 })
  assert.ok(rebooted.some((s) => s.kind === 'reboot'))
  assert.ok(!diagnose({ ...base, rebooted: false, uptimeNow: 999999 }).some((s) => s.kind === 'reboot'))
})

test('a sustained CPU average and a brief spike are different findings', () => {
  const sustained = diagnose({
    lastError: null,
    alerts: [],
    stats: { cpu: { min: 88, max: 99, mean: 94, last: 99, count: 10 } },
  })
  assert.match(sustained.find((s) => s.kind === 'cpu').text, /averaged/)

  const spike = diagnose({
    lastError: null,
    alerts: [],
    stats: { cpu: { min: 2, max: 99.2, mean: 12, last: 3, count: 10 } },
  })
  assert.match(spike.find((s) => s.kind === 'cpu').text, /peaked/)
})
