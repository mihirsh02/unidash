// The network scan (components/ScanDialog.jsx) against a real DOM and a
// stubbed API: the range it offers first, what a scan lists, and what adding
// the ticked machines sends - and says when some of them are refused.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let ScanDialog
let api = {}
let requests = []
const cleanups = []

const json = (status, body) => ({ ok: status < 400, status, statusText: '', json: async () => body })

before(async () => {
  installDom()
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path, body })
    const handler = api[path]
    return handler ? handler(body) : json(404, { detail: 'not found' })
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: ScanDialog } = await import('../src/components/ScanDialog.jsx'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  api = {}
  requests = []
  document.body.innerHTML = ''
})

const settle = (ms = 20) => inAct(() => new Promise((r) => setTimeout(r, ms)))
const buttonText = (text) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === text)

const FLEET = [
  { id: 'a', name: 'web-01', addresses: ['10.0.0.1', '192.168.5.9'] },
  { id: 'b', name: 'web-02', address: '10.0.0.2' },
]
const HITS = {
  addresses: 256,
  hits: [
    { address: '10.0.0.7', port: 9100, os: 'linux', exporter: 'node_exporter', hostname: 'DB-07' },
    { address: '10.0.0.8', port: 9200, os: 'windows', exporter: 'windows_exporter' },
    { address: '10.0.0.1', port: 9100, os: 'linux', exporter: 'node_exporter', known_id: 'a', known_as: 'web-01' },
  ],
}

async function mount(fleet = FLEET) {
  const added = []
  const view = await render(h(ScanDialog, { fleet, onClose() {}, onAdded: (servers) => added.push(...servers) }))
  cleanups.push(view.unmount)
  return added
}

async function scan() {
  api['/api/scan'] = () => json(200, HITS)
  await inAct(() => document.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
  await settle()
}

test("the range offered first is the /24 most of the fleet's addresses are on", async () => {
  await mount()
  assert.equal(document.querySelector('input[name="scan-range"]').value, '10.0.0.0/24')
})

test('an empty fleet offers no range, and Scan waits for one', async () => {
  await mount([])
  assert.equal(document.querySelector('input[name="scan-range"]').value, '')
  assert.ok(buttonText('Scan').disabled)
})

test('a scan lists the new machines ticked and the known ones apart', async () => {
  await mount()
  await scan()
  assert.deepEqual(requests.at(-1), { path: '/api/scan', body: { range: '10.0.0.0/24' } })
  assert.match(document.querySelector('.scan-summary').textContent, /256 addresses · 3 exporters found · 1 already monitored/)
  const picks = document.querySelectorAll('input[name="scan-pick"]')
  assert.equal(picks.length, 2)
  assert.ok([...picks].every((p) => p.checked), 'new machines are ticked')
  assert.match(document.querySelector('.scan-list--known').textContent, /web-01/)
  assert.ok(buttonText('Add 2 servers'))
  await click(picks[1])
  assert.ok(buttonText('Add 1 server'), 'unticking one leaves one')
})

test('a scan nothing answers says so; a refused one shows why', async () => {
  await mount()
  api['/api/scan'] = () => json(200, { addresses: 4, hits: [] })
  await inAct(() => document.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
  await settle()
  assert.match(document.querySelector('.panel-empty').textContent, /Nothing answered/)
  assert.ok(buttonText('Add selected').disabled)
  api['/api/scan'] = () => json(422, { detail: 'range too large' })
  await inAct(() => document.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
  await settle()
  assert.match(document.querySelector('.panel-error').textContent, /range too large/)
})

test('adding sends each ticked machine named by its hostname, with a port only when it is not the usual one', async () => {
  const added = await mount()
  await scan()
  api['/api/servers'] = (body) => json(201, { id: body.address, port: body.port ?? 9100, ...body })
  await click(buttonText('Add 2 servers'))
  await settle()
  const posted = requests.filter((r) => r.path === '/api/servers').map((r) => r.body)
  assert.deepEqual(posted, [
    { name: 'db-07', address: '10.0.0.7', os: 'linux' },
    { name: '10.0.0.8', address: '10.0.0.8', os: 'windows', port: 9200 },
  ])
  assert.deepEqual(added.map((s) => s.name), ['db-07', '10.0.0.8'])
  assert.match(document.querySelector('.detail-banner').textContent, /Added db-07, 10\.0\.0\.8\./)
  assert.equal(document.querySelectorAll('input[name="scan-pick"]').length, 0, 'both now read as monitored')
  assert.ok(buttonText('Done'))
})

test('when some are refused, the rest are still added and the refusal is shown', async () => {
  const added = await mount()
  await scan()
  api['/api/servers'] = (body) =>
    body.os === 'windows' ? json(409, { detail: 'address taken' }) : json(201, { id: 'n', port: 9100, ...body })
  await click(buttonText('Add 2 servers'))
  await settle()
  assert.match(document.querySelector('.panel-error').textContent, /address taken/)
  assert.deepEqual(added.map((s) => s.name), ['db-07'])
})
