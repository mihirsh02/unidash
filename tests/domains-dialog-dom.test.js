// The domains dialog (components/DomainsDialog.jsx) against a real DOM and a
// stubbed API: adding, renaming in place, deleting with the count said
// first, and a domain's maintenance windows in place of the list.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let DomainsDialog
let AuthProvider
let RefreshProvider
let api = {}
let writes = []
const cleanups = []

const ADMIN = { authenticated: true, user: 'ann', role: 'admin', is_admin: true, can_write: true, auth_required: true, side: 'all' }
const json = (status, body) => ({ ok: status < 400, status, statusText: '', json: async () => body })

before(async () => {
  installDom()
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname
    const method = init.method || 'GET'
    const body = init.body ? JSON.parse(init.body) : null
    if (method !== 'GET') writes.push({ method, path, body })
    if (path === '/api/auth/session') return json(200, ADMIN)
    const handler = api[`${method} ${path}`]
    return handler ? handler(body) : json(method === 'GET' ? 200 : 404, method === 'GET' ? [] : { detail: 'not found' })
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: DomainsDialog } = await import('../src/components/DomainsDialog.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  api = {}
  writes = []
  document.body.innerHTML = ''
})

const settle = (ms = 30) => inAct(() => new Promise((r) => setTimeout(r, ms)))
const buttonText = (text) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === text)
const key = (el, k) => inAct(() => el.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true })))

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

const DOMAINS = [
  { id: 'prod', name: 'Production', description: 'Paged 24/7' },
  { id: 'lab', name: 'Lab' },
]
const FLEET = [{ id: 1, domain: 'prod' }, { id: 2, domain: 'prod' }]

async function mount(domains = DOMAINS) {
  const state = { changed: 0, closed: 0 }
  const view = await render(
    h(AuthProvider, null, h(RefreshProvider, { refreshMs: 0 },
      h(DomainsDialog, { domains, fleet: FLEET, onClose: () => (state.closed += 1), onChanged: async () => (state.changed += 1) })))
  )
  cleanups.push(view.unmount)
  await settle()
  return state
}

const row = (name) => Array.from(document.querySelectorAll('.domain-row')).find((r) => r.querySelector('.domain-name-text')?.textContent === name)

test('each domain is listed with how many servers are in it', async () => {
  await mount()
  assert.match(row('Production').textContent, /Paged 24\/7.*2 servers/)
  assert.match(row('Lab').textContent, /0 servers/)
  assert.match(row('Production').querySelector('.danger').title, /its 2 servers stay, unassigned/)
})

test('with none yet, the dialog says so', async () => {
  await mount([])
  assert.match(document.querySelector('.panel-empty').textContent, /No domains yet/)
})

test('Add posts the trimmed name and description, then clears the form for the next', async () => {
  const state = await mount()
  api['POST /api/domains'] = () => json(201, { id: 'stage' })
  const name = document.querySelector('input[name="domain-name"]')
  assert.ok(document.activeElement === name, 'focus starts on the name')
  await type(name, ' Staging ')
  await type(document.querySelector('input[name="domain-description"]'), '  ')
  await inAct(() => name.form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
  await settle()
  assert.deepEqual(writes, [{ method: 'POST', path: '/api/domains', body: { name: 'Staging', description: null } }])
  assert.equal(state.changed, 1)
  assert.equal(name.value, '')
})

test('a refused add shows the reason and keeps what was typed', async () => {
  await mount()
  api['POST /api/domains'] = () => json(409, { detail: 'that name is taken' })
  const name = document.querySelector('input[name="domain-name"]')
  await type(name, 'Lab')
  await inAct(() => name.form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
  await settle()
  assert.match(document.querySelector('.panel-error').textContent, /that name is taken/)
  assert.equal(name.value, 'Lab')
})

test('a name is renamed in place: Enter saves, Escape backs out without closing the dialog', async () => {
  const state = await mount()
  api['PATCH /api/domains/lab'] = () => json(200, {})
  await click(row('Lab').querySelector('.domain-name'))
  let input = document.querySelector('input[aria-label="Rename Lab"]')
  await key(input, 'Escape')
  assert.equal(document.querySelector('.domain-rename'), null)
  assert.equal(state.closed, 0, 'the dialog stays')

  await click(row('Lab').querySelector('.domain-name'))
  input = document.querySelector('.domain-rename')
  await type(input, 'Test lab')
  await key(input, 'Enter')
  await settle()
  assert.deepEqual(writes, [{ method: 'PATCH', path: '/api/domains/lab', body: { name: 'Test lab' } }])
  assert.equal(document.querySelector('.domain-rename'), null)
})

test('delete says how many servers it unassigns, Keep backs out, Delete removes it', async () => {
  const state = await mount()
  api['DELETE /api/domains/prod'] = () => json(204, null)
  await click(row('Production').querySelector('.danger'))
  assert.match(row('Production').querySelector('.domain-confirm').textContent, /Unassign 2 and delete\?/)
  await click(buttonText('Keep'))
  assert.equal(document.querySelector('.domain-confirm'), null)
  await click(row('Production').querySelector('.danger'))
  await click(buttonText('Delete'))
  await settle()
  assert.deepEqual(writes, [{ method: 'DELETE', path: '/api/domains/prod', body: null }])
  assert.equal(state.changed, 1)
  assert.equal(document.querySelector('.domain-confirm'), null)
})

test("a domain's maintenance windows open in place of the list, and Domains goes back", async () => {
  await mount()
  await click(document.querySelector('button[aria-label="Maintenance windows for Production"]'))
  await settle()
  assert.match(document.querySelector('[role="dialog"]').textContent, /Maintenance · Production/)
  assert.equal(document.querySelector('.domain-list'), null)
  await click(buttonText('Domains'))
  assert.ok(document.querySelector('.domain-list'))
})

test("a domain's window must be 5 minutes to 30 days, or under a week when it repeats", async () => {
  await mount()
  await click(document.querySelector('button[aria-label="Maintenance windows for Production"]'))
  await settle()
  await choose(document.querySelector('select[name="maintenance-when"]'), 'at')
  assert.ok(document.querySelector('input[name="maintenance-at"]').value, 'a time is offered, an hour on')
  await choose(document.querySelector('select[name="maintenance-duration"]'), 'custom')
  await type(document.querySelector('input[name="maintenance-hours"]'), '0')
  assert.equal(document.querySelector('.field-hint--warn').textContent, 'A window lasts from 5 minutes to 30 days.')
  await click(document.querySelector('input[name="maintenance-weekly"]'))
  assert.equal(document.querySelector('.field-hint--warn').textContent, 'A weekly window lasts from 5 minutes to just under a week.')
  await type(document.querySelector('input[name="maintenance-hours"]'), '2')
  assert.equal(document.querySelector('.field-hint--warn'), null)
  assert.ok(buttonText('Plan window').disabled, 'still no reason given')
})
