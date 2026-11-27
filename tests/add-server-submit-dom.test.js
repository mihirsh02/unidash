// The Add-server dialog's request: what it sends for the plainest machine
// (nothing the backend would fill in itself), what it sends with a domain,
// a role and a database, what it offers on which OS, and what it does when
// the API says no. The network option has its own file (add-server-dom).
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let AddServerDialog
let AuthProvider
let requests = []
let answer = null
let session = null
const cleanups = []

before(async () => {
  installDom()
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname
    if (path === '/api/auth/session') {
      return session ? { ok: true, status: 200, json: async () => session } : { ok: false, status: 404, json: async () => ({}) }
    }
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path, method: init.method || 'GET', body })
    const { status, reply } = answer(body)
    return { ok: status < 400, status, statusText: '', json: async () => reply }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: AddServerDialog } = await import('../src/components/AddServerDialog.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  requests = []
  session = null
  document.body.innerHTML = ''
})

async function open(props = {}, { auth = false } = {}) {
  const added = []
  const closed = []
  const element = h(AddServerDialog, { onClose: () => closed.push(true), onAdded: (s) => added.push(s), ...props })
  const view = await render(auth ? h(AuthProvider, null, element) : element)
  cleanups.push(view.unmount)
  if (auth) await inAct(() => new Promise((r) => setTimeout(r, 20)))
  return { added, closed }
}

const field = (name) => document.querySelector(`[name="${name}"]`)
const submitButton = () => document.querySelector('.modal-actions button[type="submit"]')

async function type(name, value) {
  const input = field(name)
  await inAct(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

async function pick(name, value) {
  const select = field(name)
  await inAct(() => {
    select.value = value
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}

const chooseOs = (value) => inAct(() => document.querySelector(`input[name="os"][value="${value}"]`).click())
const submit = () =>
  inAct(async () => {
    document.querySelector('form.modal-body').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
    await new Promise((r) => setTimeout(r, 10))
  })

test('the plainest machine sends a name, an address and an OS, and nothing the backend fills in', async () => {
  answer = (body) => ({ status: 201, reply: { id: 'new-1', ...body } })
  const { added } = await open()
  assert.ok(document.activeElement === field('server-name'), 'the name field has focus')
  assert.ok(submitButton().disabled, 'nothing to add yet')

  await type('server-name', '  web-03 ')
  assert.ok(submitButton().disabled, 'an address is needed too')
  await type('address', ' 10.0.2.13 ')
  assert.ok(!submitButton().disabled)
  assert.match(document.querySelector('.modal-preview').textContent, /Prometheus will scrape 10\.0\.2\.13:9100\/metrics/)
  await submit()

  assert.deepEqual(requests, [{ path: '/api/servers', method: 'POST', body: { name: 'web-03', address: '10.0.2.13', os: 'linux' } }])
  assert.deepEqual(added, [{ id: 'new-1', name: 'web-03', address: '10.0.2.13', os: 'linux' }])
})

test('a domain, a role, a port and a database go with it when they are chosen', async () => {
  answer = (body) => ({ status: 201, reply: { id: 'new-2', ...body } })
  await open({ domains: [{ id: 'd1', name: 'Bangalore DC' }] })
  await type('server-name', 'sql-01')
  await type('address', 'sql-01.corp')
  await chooseOs('windows')
  assert.equal(field('port').placeholder, '9182')
  await type('port', '9200')
  await pick('domain', 'd1')
  await pick('role', 'database')
  await pick('db-engine', 'mssql')
  assert.match(document.querySelector('.db-add--dialog + .field-hint').textContent, /by the Windows agent's SQL Server counters\./)
  await type('db-name', ' orders ')
  assert.match(document.querySelector('.modal-preview').textContent, /sql-01\.corp:9200\/metrics/)
  await submit()

  assert.deepEqual(requests.at(-1).body, {
    name: 'sql-01',
    address: 'sql-01.corp',
    os: 'windows',
    port: 9200,
    domain: 'd1',
    role: 'database',
    databases: [{ engine: 'mssql', name: 'orders' }],
  })
})

test('SQL Server is offered on Windows only, and a network device has no role', async () => {
  answer = (body) => ({ status: 201, reply: body })
  await open()
  const engines = () => Array.from(field('db-engine').options).map((o) => o.value)
  assert.deepEqual(engines(), ['', 'postgres', 'mysql'])
  await chooseOs('windows')
  assert.deepEqual(engines(), ['', 'postgres', 'mysql', 'mssql'])
  await pick('db-engine', 'mssql')
  await pick('role', 'web')
  // Back to Linux: the SQL Server choice no longer applies, so it is dropped.
  await chooseOs('linux')
  assert.equal(field('db-engine').value, '')
  assert.ok(!field('db-name'))
})

test('Add device asks no role and no database, and sends its type', async () => {
  answer = (body) => ({ status: 201, reply: body })
  await open({ initialOs: 'network' })
  await inAct(() => document.querySelector('input[name="device-type"][value="router"]').click())
  assert.ok(!field('role'), 'a network device is what its type says')
  assert.ok(!field('db-engine'), 'and runs no database of ours')
  await type('server-name', 'core-sw')
  await type('address', '10.0.0.1')
  await submit()
  assert.deepEqual(requests.at(-1).body, { name: 'core-sw', address: '10.0.0.1', os: 'network', device_type: 'router' })
})

test('a database with no name is sent without one', async () => {
  answer = (body) => ({ status: 201, reply: body })
  await open()
  await type('server-name', 'pg-01')
  await type('address', '10.0.0.5')
  await pick('db-engine', 'postgres')
  assert.match(document.querySelector('.db-add--dialog + .field-hint').textContent, /by the agent \(as postgres_exporter\), once the agent lists it/)
  await submit()
  assert.deepEqual(requests.at(-1).body.databases, [{ engine: 'postgres', name: null }])
})

test('a refusal is shown in the dialog, which stays open to be corrected', async () => {
  answer = () => ({ status: 409, reply: { detail: 'A server with that address already exists' } })
  const { added } = await open()
  await type('server-name', 'web-03')
  await type('address', '10.0.2.13')
  await submit()
  assert.equal(document.querySelector('.modal-error').textContent, 'A server with that address already exists')
  assert.deepEqual(added, [])
  assert.equal(submitButton().textContent, 'Add server')
  assert.ok(!submitButton().disabled, 'ready to try again')
})

test('Cancel closes it without sending anything', async () => {
  answer = () => ({ status: 500, reply: {} })
  const { closed } = await open()
  await click(Array.from(document.querySelectorAll('.modal-actions button')).find((b) => b.textContent === 'Cancel'))
  assert.deepEqual(closed, [true])
  assert.equal(requests.length, 0)
})

test('a domain moderator is not shown ports, and the form sends none', async () => {
  session = { authenticated: true, user: 'dan', role: 'domain_admin', is_admin: false, is_domain_admin: true, can_write: true, auth_required: true }
  answer = (body) => ({ status: 201, reply: body })
  await open({}, { auth: true })
  assert.ok(!field('port'))
  assert.doesNotMatch(document.querySelector('.os-choices').textContent, /:9100/)
  await type('server-name', 'web-04')
  await type('address', '10.0.2.14')
  await submit()
  assert.ok(!('port' in requests.at(-1).body))
})

test('Add device sends no domain, and waits for its type', async () => {
  answer = (body) => ({ status: 201, reply: body })
  await open({ domains: [{ id: 'd1', name: 'Apps' }], initialOs: 'network' })
  assert.ok(!field('domain'), 'no domain to pick')
  assert.ok(submitButton().disabled, 'not until its type is chosen')
  await inAct(() => document.querySelector('input[name="device-type"][value="sensor"]').click())
  await type('server-name', 'env-01')
  await type('address', '192.0.2.40')
  assert.match(document.querySelector('.modal-preview').textContent, /snmp-exporter will ask 192\.0\.2\.40 over SNMP/)
  await submit()
  assert.deepEqual(requests.at(-1).body, { name: 'env-01', address: '192.0.2.40', os: 'network', device_type: 'sensor' })
})
