// Signing in and changing your own password, against a real DOM and a
// stubbed API: components/LoginDialog.jsx, components/ChangePasswordDialog.jsx
// and the new-password field it shares with every other place that sets one
// (components/PasswordField.jsx).
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let LoginDialog
let ChangePasswordDialog
let AuthProvider
let session = null
let api = {}
let posts = []
const cleanups = []

const ANN = { authenticated: true, user: 'ann.lee', role: 'viewer', can_write: false, auth_required: true, password_changed_at: '2026-03-04T10:00:00Z' }
const json = (status, body) => ({ ok: status < 400, status, statusText: '', json: async () => body })

before(async () => {
  installDom()
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname
    if (path === '/api/auth/session') return json(200, session)
    const body = init.body ? JSON.parse(init.body) : null
    posts.push({ path, body })
    return api[path] ? api[path](body) : json(404, { detail: 'not found' })
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: LoginDialog } = await import('../src/components/LoginDialog.jsx'))
  ;({ default: ChangePasswordDialog } = await import('../src/components/ChangePasswordDialog.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  session = null
  api = {}
  posts = []
  document.body.innerHTML = ''
})

const settle = (ms = 30) => inAct(() => new Promise((r) => setTimeout(r, ms)))
const buttonText = (text) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === text)
const submit = (form) => inAct(() => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))

async function type(input, value) {
  await inAct(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

async function mount(component, props) {
  const view = await render(h(AuthProvider, null, h(component, props)))
  cleanups.push(view.unmount)
  await settle()
}

// --- signing in ----------------------------------------------------------------

test('sign-in asks for both halves before it sends anything', async () => {
  session = { authenticated: false, auth_required: true }
  await mount(LoginDialog, { onClose() {} })
  assert.ok(document.activeElement === document.querySelector('input[name="username"]'), 'focus on the username')
  await submit(document.querySelector('form'))
  assert.match(document.querySelector('.panel-error').textContent, /Enter your username and password/)
  assert.equal(posts.length, 0)
})

test('sign-in sends the trimmed name, and on success says so to the shell', async () => {
  session = { authenticated: false, auth_required: true }
  let signedIn = 0
  api['/api/auth/login'] = () => {
    session = ANN
    return json(200, {})
  }
  await mount(LoginDialog, { onClose() {}, onSignedIn: () => (signedIn += 1) })
  await type(document.querySelector('input[name="username"]'), ' ann.lee ')
  await type(document.querySelector('input[name="password"]'), 'secret')
  await submit(document.querySelector('form'))
  await settle()
  assert.deepEqual(posts, [{ path: '/api/auth/login', body: { username: 'ann.lee', password: 'secret' } }])
  assert.equal(signedIn, 1)
})

test('a refused sign-in shows the reason and empties the password', async () => {
  session = { authenticated: false, auth_required: true }
  api['/api/auth/login'] = () => json(401, { detail: 'Wrong username or password' })
  await mount(LoginDialog, { onClose() {} })
  await type(document.querySelector('input[name="username"]'), 'ann.lee')
  await type(document.querySelector('input[name="password"]'), 'nope')
  await submit(document.querySelector('form'))
  await settle()
  assert.match(document.querySelector('.panel-error').textContent, /Wrong username or password/)
  assert.equal(document.querySelector('input[name="password"]').value, '')
})

// --- changing your password ------------------------------------------------------

const GOOD = 'Tq9!mWz4#Lp'

test('the change dialog says when the password was last changed, and Change waits for a good, matching one', async () => {
  session = ANN
  await mount(ChangePasswordDialog, { onClose() {} })
  assert.match(document.querySelector('.password-age').textContent, /Last changed .*2026/)
  const change = buttonText('Change password')
  await type(document.querySelector('input[name="current-password"]'), 'old')
  await type(document.querySelector('.password-input'), 'short')
  assert.match(document.querySelector('.field-hint--warn').textContent, /\.$/, 'the first thing missing is said')
  assert.ok(change.disabled)
  await type(document.querySelector('.password-input'), GOOD)
  await type(document.querySelector('input[name="confirm-password"]'), `${GOOD}x`)
  assert.equal(document.querySelector('.field-hint--warn').textContent, 'Does not match.')
  assert.ok(change.disabled)
  await type(document.querySelector('input[name="confirm-password"]'), GOOD)
  assert.ok(!change.disabled)
})

test('a change sends the current and new password and then says it is done', async () => {
  session = ANN
  api['/api/auth/password'] = () => json(200, {})
  await mount(ChangePasswordDialog, { onClose() {} })
  await type(document.querySelector('input[name="current-password"]'), 'old')
  await type(document.querySelector('.password-input'), GOOD)
  await type(document.querySelector('input[name="confirm-password"]'), GOOD)
  await submit(document.querySelector('form'))
  await settle()
  assert.deepEqual(posts, [{ path: '/api/auth/password', body: { current_password: 'old', new_password: GOOD } }])
  assert.match(document.querySelector('.modal-body').textContent, /Password changed for ann\.lee/)
})

test('a refused change shows why and empties the current password', async () => {
  session = ANN
  api['/api/auth/password'] = () => json(400, { detail: 'Current password is wrong' })
  await mount(ChangePasswordDialog, { onClose() {} })
  await type(document.querySelector('input[name="current-password"]'), 'old')
  await type(document.querySelector('.password-input'), GOOD)
  await type(document.querySelector('input[name="confirm-password"]'), GOOD)
  await submit(document.querySelector('form'))
  await settle()
  assert.match(document.querySelector('.panel-error').textContent, /Current password is wrong/)
  assert.equal(document.querySelector('input[name="current-password"]').value, '')
})

test('Generate fills in a password that passes, shows it, and Copy puts it on the clipboard', async () => {
  session = { ...ANN, password_changed_at: null }
  const copied = []
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => copied.push(t) } })
  await mount(ChangePasswordDialog, { onClose() {} })
  assert.equal(document.querySelector('.password-age'), null, 'never changed, nothing said')
  await click(buttonText('Generate'))
  const input = document.querySelector('.password-input')
  assert.equal(input.type, 'text', 'shown')
  assert.equal(document.querySelectorAll('.password-rule:not(.password-rule--met)').length, 0)
  await click(buttonText('Copy'))
  assert.deepEqual(copied, [input.value])
  assert.ok(buttonText('Copied'))
  await click(buttonText('Hide'))
  assert.equal(input.type, 'password')
})
