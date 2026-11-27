// The shell's dialogs (components/AppDialogs.jsx) against a real DOM: each
// one the shell can open is drawn when asked for, Escape shuts it by its own
// name, and the first-run setup is drawn with nothing asked for at all.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct } from './support/dom.js'

let h
let AppDialogs
let AuthProvider
let RefreshProvider
const cleanups = []

before(async () => {
  installDom()
  globalThis.fetch = async (url) => {
    const path = new URL(String(url), 'http://localhost').pathname
    if (path === '/api/auth/session') {
      return { ok: true, status: 200, json: async () => ({ authenticated: true, user: 'ann', role: 'admin', is_admin: true, can_write: true, auth_required: true }) }
    }
    return { ok: true, status: 200, json: async () => [] }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: AppDialogs } = await import('../src/components/AppDialogs.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

const settle = (ms = 100) => inAct(() => new Promise((r) => setTimeout(r, ms)))

async function mount(props) {
  const closed = []
  const view = await render(
    h(AuthProvider, null, h(RefreshProvider, { refreshMs: 0 },
      h(AppDialogs, {
        open: {},
        close: (name) => closed.push(name),
        setupRequired: false,
        domains: [],
        live: [],
        currentUser: 'ann',
        onAdded() {},
        onScanAdded() {},
        onDomainsChanged() {},
        ...props,
      })))
  )
  cleanups.push(view.unmount)
  await settle()
  return closed
}

const escape = () =>
  inAct(() => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))

test('nothing asked for, nothing drawn', async () => {
  await mount({})
  assert.equal(document.querySelector('[role="dialog"]'), null)
})

for (const name of ['adding', 'scanning', 'enrolling', 'managingUsers', 'managingDomains', 'signingIn', 'shortcuts', 'changingPassword']) {
  test(`${name} draws its dialog, and Escape closes it by that name`, async () => {
    const closed = await mount({ open: { [name]: true } })
    assert.ok(document.querySelector('[role="dialog"]'), 'a dialog is drawn')
    await escape()
    assert.deepEqual(closed, [name])
  })
}

test('the palette opens only with its list handed over', async () => {
  await mount({ open: { palette: true } })
  assert.equal(document.querySelector('[role="dialog"]'), null)
})

test('setup is drawn whenever no account exists, without being asked', async () => {
  await mount({ setupRequired: true })
  assert.ok(document.querySelector('[role="dialog"]'))
})
