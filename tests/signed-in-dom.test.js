// The fleet page's Signed in now card (src/components/SignedInPanel.jsx):
// every open session across the servers the account may change, read from
// GET /api/activity/signed-in (backend/app/api/activity.py).
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct } from './support/dom.js'

let h
let SignedInPanel
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  ;({ default: SignedInPanel } = await import('../src/components/SignedInPanel.jsx'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

const settle = () => inAct(() => new Promise((resolve) => setTimeout(resolve, 20)))

function api(answer) {
  const before = globalThis.fetch
  const asked = []
  globalThis.fetch = async (url) => {
    asked.push(String(url).replace(/^https?:\/\/[^/]+/, ''))
    return { ok: true, status: 200, statusText: '', json: async () => answer }
  }
  cleanups.push(() => {
    globalThis.fetch = before
  })
  return asked
}

const SESSIONS = [
  { server_id: 'web-1', server_name: 'web-1', id: 9, at: '2026-10-28T08:00:00+00:00', kind: 'login', user: 'ann', source: '10.0.0.9', method: 'ssh', session: '41', detail: null },
  { server_id: 'db-1', server_name: 'db-1', id: 4, at: '2026-10-28T07:00:00+00:00', kind: 'login', user: 'cy', source: null, method: 'console', session: '2', detail: null },
]

test('the card lists each open session with its user, server and source', async () => {
  const asked = api({ sessions: SESSIONS })
  const opened = []
  const view = await render(h(SignedInPanel, { onOpenServer: (id) => opened.push(id) }))
  cleanups.push(view.unmount)
  await settle()
  assert.equal(asked[0], '/api/activity/signed-in')
  assert.match(view.container.querySelector('.panel-head').textContent, /Signed in now2 sessions/)
  const rows = [...view.container.querySelectorAll('.signed-in-row')]
  assert.equal(rows.length, 2)
  assert.match(rows[0].textContent, /ann on web-1ssh · from 10\.0\.0\.9 · since/)
  assert.match(rows[1].textContent, /cy on db-1console · since/)
  await inAct(() => rows[0].querySelector('button').click())
  assert.deepEqual(opened, ['web-1'])
})

test('nobody signed in says so', async () => {
  api({ sessions: [] })
  const view = await render(h(SignedInPanel, {}))
  cleanups.push(view.unmount)
  await settle()
  assert.match(view.container.textContent, /nobody/)
  assert.match(view.container.textContent, /Nobody is signed in to any server right now\./)
})
