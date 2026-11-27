// The enrolment codes dialog, rendered into jsdom against a stubbed API: the
// code is shown once and can be copied (or selected when there is no
// clipboard), the list says what became of every code, and revoking goes
// through a confirmation. The request shapes are checked too, since the API
// they are written against is fixed.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let EnrolmentCodesDialog
let createEnrolmentCode
let BACKGROUND_HEADER
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  ;({ default: EnrolmentCodesDialog } = await import('../src/components/EnrolmentCodesDialog.jsx'))
  ;({ createEnrolmentCode } = await import('../src/lib/inventory.js'))
  ;({ BACKGROUND_HEADER } = await import('../src/lib/background.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

const BASE = '/api/agent/enrolment-codes'

const CODES = [
  { id: 'c1', note: 'web-01', created_at: '2026-09-24T09:00:00Z', expires_at: '2026-09-24T10:00:00Z', used_at: null, used_by: null, state: 'active' },
  { id: 'c2', note: 'db-02', created_at: '2026-09-23T09:00:00Z', expires_at: '2026-09-23T10:00:00Z', used_at: '2026-09-23T09:20:00Z', used_by: 'db-02.lan', state: 'used' },
  { id: 'c3', note: '', created_at: '2026-09-22T09:00:00Z', expires_at: '2026-09-22T09:15:00Z', used_at: null, used_by: null, state: 'expired' },
]

/**
 * A stand-in for the enrolment API. Holds its own list, so a create or a
 * revoke shows up on the next read the way the real one would.
 */
function api({ createStatus = 201, createBody = null } = {}) {
  const before = globalThis.fetch
  const calls = []
  let codes = CODES.map((c) => ({ ...c }))
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url)
    const method = options.method || 'GET'
    const body = options.body ? JSON.parse(options.body) : null
    calls.push({ method, path, headers: options.headers || {}, body })
    const reply = (status, json) => ({ ok: status < 400, status, json: async () => json })
    if (path === BASE && method === 'GET') return reply(200, codes)
    if (path === BASE && method === 'POST') {
      if (createStatus >= 400) return reply(createStatus, createBody)
      const created = {
        id: 'c9',
        code: 'ENR-7Q4K-X2MB-91TZ',
        note: body.note,
        created_at: '2026-09-24T11:00:00Z',
        expires_at: '2026-09-24T12:00:00Z',
      }
      codes = [{ ...created, code: undefined, used_at: null, used_by: null, state: 'active' }, ...codes]
      return reply(201, created)
    }
    const m = path.match(new RegExp(`^${BASE}/(.+)$`))
    if (m && method === 'DELETE') {
      codes = codes.map((c) => (c.id === m[1] ? { ...c, state: 'revoked' } : c))
      return { ok: true, status: 204, json: async () => null }
    }
    return reply(404, { detail: 'not found' })
  }
  cleanups.push(() => {
    globalThis.fetch = before
  })
  return calls
}

function clipboard(writeText) {
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: writeText ? { writeText } : undefined })
  cleanups.push(() => {
    Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: undefined })
  })
}

const settle = () => inAct(() => new Promise((resolve) => setTimeout(resolve, 20)))

async function open(onClose = () => {}) {
  const view = await render(h(EnrolmentCodesDialog, { onClose }))
  cleanups.push(view.unmount)
  await settle()
  return view
}

const rows = () => Array.from(document.querySelectorAll('.enrol-row'))
const row = (text) => rows().find((r) => r.textContent.includes(text))
const button = (text, root = document) =>
  Array.from(root.querySelectorAll('button')).find((b) => b.textContent.trim() === text)

async function type(input, value) {
  await inAct(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

async function choose(select, value) {
  await inAct(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set
    setter.call(select, value)
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}

async function submit() {
  await inAct(() => {
    document.querySelector('.enrol-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await settle()
}

test('lists every code with its state, and offers Revoke only on an active one', async () => {
  const calls = api()
  await open()
  assert.equal(rows().length, 3)
  assert.match(row('web-01').textContent, /Active/)
  assert.match(row('db-02').textContent, /Used .* by db-02\.lan/)
  assert.match(row('No note').textContent, /Expired/)
  assert.ok(button('Revoke', row('web-01')))
  assert.ok(!button('Revoke', row('db-02')))
  assert.ok(!button('Revoke', row('No note')))
  // The list is read on the dialog's own clock: marked, so it renews nothing.
  const list = calls.find((c) => c.method === 'GET')
  assert.equal(list.headers[BACKGROUND_HEADER], '1')
  // Nothing in the list is a code.
  assert.ok(!document.querySelector('.enrol-code'))
})

test('creating a code sends the lifetime and note, and shows the code once', async () => {
  const calls = api()
  clipboard(async () => {})
  await open()
  await choose(document.querySelector('.enrol-ttl select'), '240')
  await type(document.querySelector('.enrol-form input[type="text"]'), '  build-07  ')
  await submit()

  const post = calls.find((c) => c.method === 'POST')
  assert.equal(post.path, BASE)
  assert.deepEqual(post.body, { ttl_minutes: 240, note: 'build-07' })
  // A write is somebody using the page: not marked background.
  assert.equal(post.headers[BACKGROUND_HEADER], undefined)

  const code = document.querySelector('.enrol-code')
  assert.equal(code.value, 'ENR-7Q4K-X2MB-91TZ')
  assert.equal(code.readOnly, true)
  assert.match(document.querySelector('.enrol-issued').textContent, /not shown again/)
  assert.match(document.querySelector('.enrol-issued').textContent, /ENROLL_CODE/)
  assert.match(document.querySelector('.enrol-issued').textContent, /UNIDASH_ENROLL_CODE/)
  // The list was re-read and now holds the new code - by state, not by value.
  assert.equal(rows().length, 4)
  assert.ok(!document.querySelector('.enrol-list').textContent.includes('ENR-7Q4K'))
})

test('Copy puts the code on the clipboard', async () => {
  api()
  const copied = []
  clipboard(async (text) => {
    copied.push(text)
  })
  await open()
  await submit()
  await click(button('Copy'))
  await settle()
  assert.deepEqual(copied, ['ENR-7Q4K-X2MB-91TZ'])
  assert.match(document.querySelector('.enrol-issued [role="status"]').textContent, /Copied/)
})

test('with no clipboard, Copy selects the code so Ctrl+C finishes the job', async () => {
  api()
  clipboard(null)
  await open()
  await submit()
  await click(button('Copy'))
  await settle()
  const code = document.querySelector('.enrol-code')
  assert.ok(document.activeElement === code, 'focus went to the code')
  assert.equal(code.selectionStart, 0)
  assert.equal(code.selectionEnd, code.value.length)
  assert.match(document.querySelector('.enrol-issued [role="status"]').textContent, /Ctrl\+C/)
})

test('revoking asks first, then deletes and shows the new state', async () => {
  const calls = api()
  await open()
  await click(button('Revoke', row('web-01')))
  // The confirmation, not the request.
  assert.ok(!calls.some((c) => c.method === 'DELETE'))
  assert.match(row('web-01').textContent, /Revoke this code\?/)
  await click(button('Revoke', row('web-01')))
  await settle()
  const del = calls.find((c) => c.method === 'DELETE')
  assert.equal(del.path, `${BASE}/c1`)
  assert.match(row('web-01').textContent, /Revoked/)
  assert.ok(!button('Revoke', row('web-01')))
})

test('revoking the code on screen takes it off the screen', async () => {
  api()
  await open()
  await submit()
  assert.ok(document.querySelector('.enrol-code'))
  const fresh = rows()[0]
  await click(button('Revoke', fresh))
  await click(button('Revoke', rows()[0]))
  await settle()
  assert.ok(!document.querySelector('.enrol-code'))
})

test('a refused create says why and shows no code', async () => {
  api({ createStatus: 403, createBody: { detail: 'Administrators only' } })
  await open()
  await submit()
  assert.match(document.querySelector('.modal-error').textContent, /Administrators only/)
  assert.ok(!document.querySelector('.enrol-code'))
})

test('Escape and Done close the dialog', async () => {
  api()
  let closed = 0
  await open(() => {
    closed += 1
  })
  await inAct(() => {
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  await click(button('Done'))
  assert.equal(closed, 2)
})

test('the client keeps a lifetime and note inside what the API accepts', async () => {
  const calls = api()
  await createEnrolmentCode({ ttlMinutes: 99999, note: 'x'.repeat(200) })
  await createEnrolmentCode({ ttlMinutes: 0 })
  await createEnrolmentCode()
  const bodies = calls.filter((c) => c.method === 'POST').map((c) => c.body)
  assert.equal(bodies[0].ttl_minutes, 1440)
  assert.equal(bodies[0].note.length, 120)
  // 0 is not a lifetime; it falls back to the default rather than to 1 minute.
  assert.equal(bodies[1].ttl_minutes, 60)
  assert.deepEqual(bodies[2], { ttl_minutes: 60, note: '' })
})
