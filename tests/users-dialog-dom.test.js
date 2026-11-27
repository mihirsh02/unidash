// The Users dialog's side-first flow (src/components/UsersDialog.jsx),
// rendered into jsdom against a stubbed API. A Super Admin is asked Servers
// or Network before anything else, and each side gets its own form; a domain
// admin is never asked. The list says each account's side, and moving an
// existing account goes through a confirmation that says what it loses. The
// request shapes are checked, since the API they are written against
// (backend/app/api/accounts.py) refuses domains for a network account.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let UsersDialog
let AuthProvider
let useAuth
let isAcceptable
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  ;({ default: UsersDialog } = await import('../src/components/UsersDialog.jsx'))
  ;({ AuthProvider, default: useAuth } = await import('../src/hooks/useAuth.js'))
  ;({ isAcceptable } = await import('../src/lib/password.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

const PASSWORD = 'Tq7!mZr2@Lw9x'
const DOMAINS = [
  { id: 'prod', name: 'Prod' },
  { id: 'lab', name: 'Lab' },
]
const USERS = [
  { username: 'ada', role: 'admin', domains: [], all_domains: false, side: 'all', created_at: null },
  { username: 'sam', role: 'viewer', domains: ['prod', 'lab'], all_domains: false, side: 'servers', created_at: null },
  { username: 'dan', role: 'domain_admin', domains: ['prod'], all_domains: false, side: 'servers', created_at: null },
  { username: 'nia', role: 'side_admin', domains: [], all_domains: false, side: 'network', created_at: null },
  { username: 'sid', role: 'side_admin', domains: [], all_domains: false, side: 'servers', created_at: null },
  { username: 'nov', role: 'viewer', domains: [], all_domains: false, side: 'network', created_at: null },
]

const SUPER = { authenticated: true, user: 'ada', role: 'admin', is_admin: true, can_write: true, side: 'all', auth_required: true }
const DOMAIN_ADMIN = {
  authenticated: true, user: 'dan', role: 'domain_admin', is_admin: false, can_write: true,
  is_domain_admin: true, domains: ['prod'], side: 'servers', auth_required: true,
}

const settle = () => inAct(() => new Promise((resolve) => setTimeout(resolve, 20)))

/** The session and the accounts, answered in memory; every call recorded. */
function api(session, users = USERS) {
  const before = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    const method = options.method || 'GET'
    const body = options.body ? JSON.parse(options.body) : null
    calls.push({ method, path, body })
    const reply = (status, json) => ({ ok: status < 400, status, statusText: '', json: async () => json })
    if (path === '/api/auth/session') return reply(200, session)
    if (path === '/api/users' && method === 'GET') return reply(200, users)
    if (path === '/api/users' && method === 'POST') return reply(201, { ...body, created_at: null })
    if (path.startsWith('/api/users/') && method === 'PATCH') return reply(200, { ...body, sessions_ended: true })
    if (path.startsWith('/api/users/') && method === 'DELETE') return reply(204, null)
    return reply(404, { detail: 'not found' })
  }
  cleanups.push(() => {
    globalThis.fetch = before
  })
  return calls
}

/** The dialog, once the session has answered - as it is in the app, where
 *  it opens from a menu the session decided to show. */
function Opened(props) {
  const { known } = useAuth()
  return known ? h(UsersDialog, props) : null
}

async function open(session, users) {
  const calls = api(session, users)
  const view = await render(h(AuthProvider, null, h(Opened, { domains: DOMAINS, currentUser: session.user, onClose() {} })))
  cleanups.push(view.unmount)
  await settle()
  return calls
}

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

const button = (label, root = document) =>
  Array.from(root.querySelectorAll('button')).find(
    (b) => b.getAttribute('aria-label') === label || b.textContent.trim() === label
  )
const radio = (value) => document.querySelector(`input[type="radio"][name="new-side"][value="${value}"]`)
const newForm = () => document.querySelector('form.users-form')
const roleOptions = (select) => Array.from(select.options).map((o) => [o.value, o.textContent])
const row = (name) =>
  Array.from(document.querySelectorAll('.user-row')).find((r) => r.querySelector('.domain-name-text')?.textContent === name)

async function fill(name) {
  const form = newForm()
  await type(form.querySelector('input[name="new-username"]'), name)
  await type(form.querySelector('input[type="password"]'), PASSWORD)
}

async function submit() {
  await inAct(() => {
    newForm().dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await settle()
}

test('the test password is one the form accepts', () => {
  assert.ok(isAcceptable(PASSWORD))
})

test('a super admin is asked the side first, and nothing else until it answers', async () => {
  await open(SUPER)
  const group = document.querySelector('fieldset.user-sides')
  assert.ok(group, 'the choice is a fieldset')
  assert.equal(group.querySelector('legend').textContent, 'What kind of account?')
  assert.ok(radio('servers') && radio('network') && radio('both') && radio('all'))
  // Each option says what it is in a line of its own.
  const blurbs = Array.from(group.querySelectorAll('.user-side-blurb')).map((b) => b.textContent)
  assert.equal(blurbs.length, 4)
  assert.ok(blurbs[1].includes('No domains'))
  assert.ok(blurbs[2].includes('Changes nothing'), 'a viewer of both sides')
  assert.ok(blurbs[3].includes('Both sides'), 'a Super Admin is a choice of its own')
  assert.equal(newForm(), null, 'no name, password or role before the side')
  assert.equal(document.querySelector('.user-grants'), null, 'nor the domain step')
  assert.ok(document.activeElement === radio('servers'), 'the first question has the focus')
})

test('network: a role of its own, no domain step, and no domains sent', async () => {
  const calls = await open(SUPER)
  await click(radio('network'))
  const form = newForm()
  assert.ok(form, 'the form appears once the side is chosen')
  const select = form.querySelector('select[name="role"]')
  assert.deepEqual(roleOptions(select), [['viewer', 'Viewer'], ['side_admin', 'Network admin']])
  assert.equal(document.querySelector('.user-grants'), null, 'no domain picker for a network account')
  assert.ok(document.querySelector('.users-pane--new .field-hint').textContent.includes('every network device'))

  await fill('nora')
  await choose(select, 'side_admin')
  const add = button('Add', form)
  assert.equal(add.disabled, false, 'no grant is needed')
  await submit()
  const post = calls.find((c) => c.method === 'POST' && c.path === '/api/users')
  assert.deepEqual(post.body, {
    username: 'nora', password: PASSWORD, role: 'side_admin', side: 'network', domains: [], all_domains: false,
  })
})

test("servers: today's roles and the domain step", async () => {
  const calls = await open(SUPER)
  await click(radio('servers'))
  const form = newForm()
  const select = form.querySelector('select[name="role"]')
  assert.deepEqual(roleOptions(select), [
    ['viewer', 'Viewer'], ['domain_admin', 'Domain moderator'], ['side_admin', 'Server admin'],
  ])
  assert.ok(document.querySelector('.user-grants'), 'a viewer is given domains')

  await fill('sally')
  assert.equal(button('Add', form).disabled, true, 'a servers viewer with no domain reaches nothing')
  await click(button('Domains this viewer may see'))
  const prod = Array.from(document.querySelectorAll('.domain-picker-option')).find((o) => o.textContent.includes('Prod'))
  await click(prod.querySelector('input'))
  assert.equal(button('Add', form).disabled, false)
  await submit()
  const post = calls.find((c) => c.method === 'POST' && c.path === '/api/users')
  assert.deepEqual(post.body, {
    username: 'sally', password: PASSWORD, role: 'viewer', side: 'servers', domains: ['prod'], all_domains: false,
  })
})

test('another Super Admin is a choice of its own: no role to pick, no domains, no side sent', async () => {
  const calls = await open(SUPER)
  await click(radio('all'))
  assert.equal(newForm().querySelector('select[name="role"]'), null, 'one role: nothing to pick')
  assert.ok(document.querySelector('.users-pane--new .field-hint').textContent.includes('both sides'))
  await fill('root2')
  assert.equal(document.querySelector('.user-grants'), null)
  await submit()
  const post = calls.find((c) => c.method === 'POST' && c.path === '/api/users')
  assert.equal('side' in post.body, false)
  assert.equal(post.body.role, 'admin')
})

test('servers and network: a viewer only, with domains, sent as side both', async () => {
  const calls = await open(SUPER)
  await click(radio('both'))
  const form = newForm()
  assert.equal(form.querySelector('select[name="role"]'), null, 'a viewer, with nothing to pick')
  assert.ok(document.querySelector('.user-grants'), 'its servers are still scoped to domains')
  await fill('bob')
  assert.equal(button('Add', form).disabled, true, 'it needs a grant like a servers viewer')
  await click(button('Domains this viewer may see'))
  const prod = Array.from(document.querySelectorAll('.domain-picker-option')).find((o) => o.textContent.includes('Prod'))
  await click(prod.querySelector('input'))
  await submit()
  const post = calls.find((c) => c.method === 'POST' && c.path === '/api/users')
  assert.deepEqual(post.body, {
    username: 'bob', password: PASSWORD, role: 'viewer', side: 'both', domains: ['prod'], all_domains: false,
  })
})

test('a viewer of both sides is listed as one, and can be put back on the servers side', async () => {
  const both = { username: 'bea', role: 'viewer', domains: ['prod'], all_domains: false, side: 'both', created_at: null }
  const calls = await open(SUPER, [...USERS, both])
  const heads = Array.from(document.querySelectorAll('.user-group-name')).map((n) => n.textContent)
  assert.equal(heads.at(-1), 'Servers and network · Viewer')
  assert.equal(row('bea').querySelector('.domain-desc').textContent, 'every network device · Prod')
  await click(button('Edit', row('bea')))
  const editor = row('bea').querySelector('.user-edit')
  const box = editor.querySelector('input[name="both-sides"]')
  assert.equal(box.checked, true)
  await click(box)
  await click(button('Save', editor))
  await settle()
  const patch = calls.find((c) => c.method === 'PATCH')
  assert.deepEqual(patch.body, { role: 'viewer', side: 'servers', domains: ['prod'], all_domains: false })
})

test('a servers viewer can be given the network side too', async () => {
  const calls = await open(SUPER)
  await click(button('Edit', row('sam')))
  const editor = row('sam').querySelector('.user-edit')
  await click(editor.querySelector('input[name="both-sides"]'))
  await click(button('Save', editor))
  await settle()
  const patch = calls.find((c) => c.method === 'PATCH')
  assert.deepEqual(patch.body, { role: 'viewer', side: 'both', domains: ['prod', 'lab'], all_domains: false })
  assert.ok(document.querySelector('.modal-notice').textContent.includes('moved to both sides'))
})

test('switching side drops what the other side cannot hold', async () => {
  await open(SUPER)
  await click(radio('all'))
  assert.equal(newForm().querySelector('select[name="role"]'), null, 'Super Admin: one role')
  await click(radio('network'))
  assert.deepEqual(roleOptions(newForm().querySelector('select[name="role"]')).map(([id]) => id).includes('admin'), false,
    'no Super Admin on the network form')
})

test('the list says every account’s side', async () => {
  await open(SUPER)
  const heads = Array.from(document.querySelectorAll('.user-group-name')).map((n) => n.textContent)
  assert.deepEqual(heads, [
    'Super Admin · both sides',
    'Servers · Server admin',
    'Servers · Domain moderator',
    'Servers · Viewer',
    'Network · Network admin',
    'Network · Viewer',
  ])
  assert.equal(row('nia').querySelector('.domain-desc').textContent, 'every network device')
  assert.equal(row('sid').querySelector('.domain-desc').textContent, 'every server')
  assert.equal(row('sam').querySelector('.domain-desc').textContent, 'Prod · Lab')
  // Searching by side finds the side.
  await type(document.querySelector('input[name="user-search"]'), 'network')
  const shown = Array.from(document.querySelectorAll('.domain-name-text')).map((n) => n.textContent)
  assert.deepEqual(shown.sort(), ['nia', 'nov'])
})

test('moving an account to the network side says what it loses, then sends it', async () => {
  const calls = await open(SUPER)
  await click(button('Edit', row('sam')))
  const editor = row('sam').querySelector('.user-edit')
  assert.ok(editor.querySelector('.user-side-chip').textContent === 'Servers')
  assert.ok(editor.querySelector('.domain-picker'), 'a servers viewer keeps its domain picker')

  await click(button('Move to network…', editor))
  const question = editor.querySelector('.user-edit-side--confirm')
  assert.ok(question, 'an in-dialog confirmation, not a browser prompt')
  assert.ok(question.textContent.includes('its domains (Prod, Lab)'), question.textContent)
  assert.ok(question.textContent.includes('signed out everywhere'))
  assert.ok(document.activeElement === button('Move to network', question), 'focus moves into the question')

  await click(button('Move to network', question))
  assert.equal(editor.querySelector('.domain-picker'), null, 'no domains on the network side')
  assert.ok(editor.textContent.includes('Moves when you save.'))
  const roleSelect = editor.querySelector('select[name="role"]')
  assert.ok(roleOptions(roleSelect).some(([v, label]) => v === 'side_admin' && label === 'Network admin'))

  await click(button('Save', editor))
  await settle()
  const patch = calls.find((c) => c.method === 'PATCH')
  assert.equal(patch.path, '/api/users/sam')
  assert.deepEqual(patch.body, { role: 'viewer', side: 'network', domains: [], all_domains: false })
  assert.ok(document.querySelector('.modal-notice').textContent.includes('moved to the network side'))
})

test('keeping the side closes the question and puts the focus back', async () => {
  await open(SUPER)
  await click(button('Edit', row('nia')))
  const editor = row('nia').querySelector('.user-edit')
  assert.ok(editor.querySelector('.user-side-chip').textContent === 'Network')
  await click(button('Move to servers…', editor))
  await click(button('Keep network', editor))
  assert.equal(editor.querySelector('.user-edit-side--confirm'), null)
  assert.ok(document.activeElement === button('Move to servers…', editor), 'back on the button that asked')
})

test('moving to the servers side needs a domain before it can be saved', async () => {
  await open(SUPER)
  await click(button('Edit', row('nov')))
  const editor = row('nov').querySelector('.user-edit')
  await click(button('Move to servers…', editor))
  await click(button('Move to servers', editor))
  assert.ok(editor.querySelector('.domain-picker'), 'the domain step appears')
  assert.equal(button('Save', editor).disabled, true)
})

test('an admin in the editor has no side to move', async () => {
  await open(SUPER)
  await click(button('Edit', row('ada')))
  const editor = row('ada').querySelector('.user-edit')
  assert.ok(editor.textContent.includes('Both sides'))
  assert.equal(button('Move to network…', editor), undefined)
})

test('a domain moderator is not asked the side, and sends servers', async () => {
  const calls = await open(DOMAIN_ADMIN, USERS.filter((u) => u.username === 'dan' || u.username === 'sam'))
  assert.equal(document.querySelector('fieldset.user-sides'), null)
  const form = newForm()
  assert.ok(form, 'straight to the form')
  assert.ok(document.activeElement === form.querySelector('input[name="new-username"]'))
  await fill('vic')
  await click(button('Domains this viewer may see'))
  const prod = Array.from(document.querySelectorAll('.domain-picker-option')).find((o) => o.textContent.includes('Prod'))
  await click(prod.querySelector('input'))
  await submit()
  const post = calls.find((c) => c.method === 'POST' && c.path === '/api/users')
  assert.equal(post.body.side, 'servers')
  assert.deepEqual(post.body.domains, ['prod'])

  // And its editor shows the side without a way to move it.
  await click(button('Edit', row('sam')))
  const editor = row('sam').querySelector('.user-edit')
  assert.equal(editor.querySelector('.user-side-chip').textContent, 'Servers')
  assert.equal(button('Move to network…', editor), undefined)
  await click(button('Save', editor))
  await settle()
  const patch = calls.find((c) => c.method === 'PATCH')
  assert.equal('side' in patch.body, false, 'a domain moderator never sends a side')
})

const SERVER_ADMIN = {
  authenticated: true, user: 'sid', role: 'side_admin', is_admin: false, is_side_admin: true, can_write: true,
  domains: [], all_domains: true, side: 'servers', auth_required: true,
}
const NETWORK_ADMIN = {
  authenticated: true, user: 'nia', role: 'side_admin', is_admin: false, is_side_admin: true, can_write: true,
  domains: [], all_domains: false, side: 'network', auth_required: true,
}

test('a Server admin is not asked the side, and is offered Domain moderator and Viewer with every domain', async () => {
  const mine = USERS.filter((u) => ['sid', 'sam', 'dan'].includes(u.username))
  const calls = await open(SERVER_ADMIN, mine)
  assert.equal(document.querySelector('fieldset.user-sides'), null, 'its side is fixed')
  const form = newForm()
  const select = form.querySelector('select[name="role"]')
  assert.deepEqual(roleOptions(select), [['viewer', 'Viewer'], ['domain_admin', 'Domain moderator']])
  const hint = document.querySelector('.users-pane--new .field-hint').textContent
  assert.ok(!hint.includes('Super Admin'), 'it is not told about a role it cannot give')

  await fill('dora')
  await choose(select, 'domain_admin')
  // It holds every server, so it is offered every domain.
  await click(button('Domains this account may see and change'))
  const names = Array.from(document.querySelectorAll('.domain-picker-option')).map((o) => o.textContent)
  assert.ok(names.some((n) => n.includes('Prod')) && names.some((n) => n.includes('Lab')), names.join(' | '))
  const lab = Array.from(document.querySelectorAll('.domain-picker-option')).find((o) => o.textContent.includes('Lab'))
  await click(lab.querySelector('input'))
  await submit()
  const post = calls.find((c) => c.method === 'POST' && c.path === '/api/users')
  assert.deepEqual(post.body, {
    username: 'dora', password: PASSWORD, role: 'domain_admin', side: 'servers', domains: ['lab'], all_domains: false,
  })

  // It may move a viewer to domain moderator, and never above; and it cannot edit itself here.
  assert.equal(button('Edit', row('sid')).disabled, true)
  await click(button('Edit', row('sam')))
  const editor = row('sam').querySelector('.user-edit')
  assert.deepEqual(roleOptions(editor.querySelector('select[name="role"]')), [['viewer', 'Viewer'], ['domain_admin', 'Domain moderator']])
  assert.equal(button('Move to network…', editor), undefined, 'only a Super Admin moves an account between sides')
})

test('a Network admin makes network viewers, with no domain step', async () => {
  const calls = await open(NETWORK_ADMIN, USERS.filter((u) => ['nia', 'nov'].includes(u.username)))
  assert.equal(document.querySelector('fieldset.user-sides'), null)
  const form = newForm()
  assert.ok(form.getAttribute('aria-label').includes('network'))
  assert.equal(form.querySelector('select[name="role"]'), null, 'one role, nothing to choose')
  assert.equal(document.querySelector('.user-grants'), null)
  await fill('nell')
  await submit()
  const post = calls.find((c) => c.method === 'POST' && c.path === '/api/users')
  assert.deepEqual(post.body, {
    username: 'nell', password: PASSWORD, role: 'viewer', side: 'network', domains: [], all_domains: false,
  })
})

test('a Super Admin moving a domain moderator to the network side makes it a Viewer there', async () => {
  const calls = await open(SUPER)
  await click(button('Edit', row('dan')))
  const editor = row('dan').querySelector('.user-edit')
  await click(button('Move to network…', editor))
  await click(button('Move to network', editor))
  const roleSelect = editor.querySelector('select[name="role"]')
  assert.equal(roleSelect.value, 'viewer', 'a network account is not a domain moderator')
  assert.deepEqual(roleOptions(roleSelect), [['viewer', 'Viewer'], ['side_admin', 'Network admin'], ['admin', 'Super Admin']])
  await click(button('Save', editor))
  await settle()
  const patch = calls.find((c) => c.method === 'PATCH')
  assert.deepEqual(patch.body, { role: 'viewer', side: 'network', domains: [], all_domains: false })
})

test('a row opens to say when the account was made, and the search narrows the list', async () => {
  await open(SUPER)
  await click(row('sam').querySelector('.user-main'))
  assert.match(row('sam').querySelector('.user-detail').textContent, /No creation date recorded/)
  await type(document.querySelector('input[name="user-search"]'), 'zzz')
  assert.match(document.querySelector('.panel-empty').textContent, /No account matches “zzz”/)
  await type(document.querySelector('input[name="user-search"]'), 'ni')
  assert.deepEqual(Array.from(document.querySelectorAll('.user-row .domain-name-text'), (n) => n.textContent), ['nia'])
})

test('a rename with a generated password sends both, and says the other sessions ended', async () => {
  const calls = await open(SUPER)
  await click(button('Edit', row('sid')))
  const editor = row('sid').querySelector('.user-edit')
  await type(editor.querySelector('input[name="username"]'), 'sid.kay')
  await click(button('Generate', editor))
  const password = editor.querySelector('input[name="new-password"]')
  assert.equal(password.type, 'text', 'what was made is shown')
  assert.ok(isAcceptable(password.value))
  await click(button('Save', editor))
  await settle()
  const patch = calls.find((c) => c.method === 'PATCH')
  assert.equal(patch.path, '/api/users/sid')
  assert.equal(patch.body.username, 'sid.kay')
  assert.equal(patch.body.password, password.value)
  assert.equal(document.querySelector('.modal-notice').textContent, 'sid saved. Their other sessions were signed out.')
})

test('delete asks first, Cancel backs out, and Delete sends it', async () => {
  const calls = await open(SUPER)
  assert.ok(button('Delete ada').disabled, 'not the account signed in')
  await click(button('Delete nov'))
  assert.match(row('nov').querySelector('.domain-confirm').textContent, /Delete nov\?/)
  await click(button('Cancel', row('nov')))
  assert.equal(row('nov').querySelector('.domain-confirm'), null)
  await click(button('Delete nov'))
  await click(button('Delete', row('nov').querySelector('.domain-confirm')))
  await settle()
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === '/api/users/nov'))
  assert.equal(document.querySelector('.modal-notice').textContent, 'nov deleted.')
})
