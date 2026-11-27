// The browser error reporter (src/lib/clientErrors.js): what it sends, what
// it holds back, and that nothing it does can throw into the page that is
// already failing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEDUPE_MS,
  REPORTS_PER_LOAD,
  REPORT_PATH,
  buildId,
  createReporter,
  manyLines,
  oneLine,
} from '../src/lib/clientErrors.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function reporter(overrides = {}) {
  const sent = []
  let clock = 1_000_000
  const report = createReporter({
    transport: (body) => {
      sent.push(body)
      return Promise.resolve({ ok: true })
    },
    now: () => clock,
    page: () => '#/server/web-01',
    version: 'BPto9Yer',
    online: () => true,
    ...overrides,
  })
  return { report, sent, advance: (ms) => (clock += ms) }
}

test('a render error is sent with its page, build, source and both stacks', async () => {
  const { report, sent } = reporter()
  const error = new TypeError("Cannot read properties of undefined (reading 'value')")
  assert.equal(report({ kind: 'render', error, source: 'Updates panel', componentStack: '\n    at UpdatesPanel' }), true)
  await tick()
  assert.equal(sent.length, 1)
  const body = sent[0]
  assert.equal(body.kind, 'render')
  assert.equal(body.message, "Cannot read properties of undefined (reading 'value')")
  assert.equal(body.page, '#/server/web-01')
  assert.equal(body.version, 'BPto9Yer')
  assert.equal(body.source, 'Updates panel')
  assert.match(body.stack, /TypeError/)
  assert.match(body.stack, /\n {4}at UpdatesPanel$/)
})

test('the same message is sent once a minute, a different one at once', async () => {
  const { report, sent, advance } = reporter()
  const error = new Error('boom')
  assert.equal(report({ kind: 'render', error }), true)
  assert.equal(report({ kind: 'render', error }), false)
  advance(DEDUPE_MS - 1)
  assert.equal(report({ kind: 'render', error: new Error('boom') }), false)
  assert.equal(report({ kind: 'render', error: new Error('bang') }), true)
  // The same words as another kind are another fault.
  assert.equal(report({ kind: 'rejection', error }), true)
  advance(1)
  assert.equal(report({ kind: 'render', error }), true)
  await tick()
  assert.deepEqual(sent.map((b) => `${b.kind} ${b.message}`), ['render boom', 'render bang', 'rejection boom', 'render boom'])
})

test('a page load sends a capped number of reports', async () => {
  const { report, sent } = reporter()
  for (let i = 0; i < REPORTS_PER_LOAD + 10; i++) report({ kind: 'unhandled', error: new Error(`error ${i}`) })
  await tick()
  assert.equal(sent.length, REPORTS_PER_LOAD)
})

test('a failing transport is silent, and a throwing one too', async () => {
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  globalThis.process.on('unhandledRejection', onUnhandled)
  try {
    const rejecting = reporter({ transport: () => Promise.reject(new TypeError('Failed to fetch')) })
    assert.equal(rejecting.report({ kind: 'render', error: new Error('a') }), true)
    const throwing = reporter({
      transport: () => {
        throw new Error('no fetch here')
      },
    })
    assert.doesNotThrow(() => throwing.report({ kind: 'render', error: new Error('b') }))
    const brokenPage = reporter({
      page: () => {
        throw new Error('no location')
      },
    })
    assert.equal(brokenPage.report({ kind: 'render', error: new Error('c') }), false)
    await tick()
    await tick()
    assert.deepEqual(unhandled, [])
  } finally {
    globalThis.process.off('unhandledRejection', onUnhandled)
  }
})

test('offline, nothing is sent', async () => {
  const { report, sent } = reporter({ online: () => false })
  assert.equal(report({ kind: 'render', error: new Error('x') }), false)
  await tick()
  assert.equal(sent.length, 0)
})

test('a superseded request and a stale chunk are not faults', async () => {
  const { report, sent } = reporter()
  const abort = new Error('The operation was aborted')
  abort.name = 'AbortError'
  assert.equal(report({ kind: 'rejection', error: abort }), false)
  assert.equal(report({ kind: 'rejection', error: new TypeError('Failed to fetch dynamically imported module: /assets/x.js') }), false)
  await tick()
  assert.equal(sent.length, 0)
})

test('a rejection that is not an Error still says something', async () => {
  const { report, sent } = reporter()
  report({ kind: 'rejection', error: 'plain string' })
  report({ kind: 'rejection', error: undefined })
  await tick()
  assert.deepEqual(sent.map((b) => b.message), ['plain string', 'Unknown error'])
  assert.equal(sent[0].stack, undefined)
  assert.equal(sent[0].source, undefined)
})

test('fields are flattened and cut to what the server accepts', async () => {
  const { report, sent } = reporter({ page: () => `#/x\n${'p'.repeat(300)}` })
  const error = new Error(`line one\nline two\u0000\u001b[31m ${'m'.repeat(600)}`)
  error.stack = `Error: x\r\n    at a\tb\u0007\n${'s'.repeat(5000)}`
  report({ kind: 'render', error, source: `file.js\n${'q'.repeat(300)}` })
  await tick()
  const body = sent[0]
  // eslint-disable-next-line no-control-regex
  const controls = /[\u0000-\u001f\u007f-\u009f]/
  assert.ok(!controls.test(body.message) && !controls.test(body.page) && !controls.test(body.source))
  assert.ok(body.message.startsWith('line one line two [31m'))
  assert.equal(Array.from(body.message).length, 500)
  assert.equal(Array.from(body.page).length, 200)
  assert.equal(Array.from(body.source).length, 200)
  assert.equal(Array.from(body.stack).length, 4000)
  assert.ok(body.stack.startsWith('Error: x\n    at a b \n'), JSON.stringify(body.stack.slice(0, 30)))
})

test('cutting never splits a character in two', () => {
  assert.equal(oneLine('ab😀cd', 3), 'ab😀')
  assert.equal(manyLines('😀\n😀', 2), '😀\n')
})

test('the build is the entry chunk\'s hash, and dev outside a build', () => {
  assert.equal(buildId('https://unidash/assets/index-BPto9Yer.js'), 'BPto9Yer')
  assert.equal(buildId('https://unidash/assets/index-B_x-9Yer.js?v=1'), 'B_x-9Yer')
  assert.equal(buildId('file:///src/lib/clientErrors.js'), 'dev')
})

test('the real transport posts JSON with keepalive, marked as background', async () => {
  const before = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 204 }
  }
  try {
    const report = createReporter({ page: () => '#/', online: () => true })
    report({ kind: 'unhandled', error: new Error('real') })
    await tick()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, REPORT_PATH)
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.keepalive, true)
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json')
    assert.equal(calls[0].init.headers['X-UniDash-Background'], '1')
    assert.equal(JSON.parse(calls[0].init.body).message, 'real')
  } finally {
    globalThis.fetch = before
  }
})
