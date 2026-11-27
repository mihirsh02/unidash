// What people did about alerts, as the dashboard shows it: the Active alerts
// panel's "Handled" tab, the cards that say what somebody else just did, and
// "While you were away" - src/lib/handled.js, HandledList, AlertNews and
// useAlertNews against a stubbed /api/alerts/events.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let useEffect
let lib
let ActiveAlertsPanel
let AlertNews
let useAlertNews
let RefreshProvider
let AuthProvider
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h, useEffect } = await import('react'))
  lib = await import('../src/lib/handled.js')
  ;({ default: ActiveAlertsPanel } = await import('../src/components/ActiveAlertsPanel.jsx'))
  AlertNews = await import('../src/components/AlertNews.jsx')
  ;({ default: useAlertNews } = await import('../src/hooks/useAlertNews.js'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

const settle = (ms = 30) => inAct(() => new Promise((resolve) => setTimeout(resolve, ms)))

async function mount(element) {
  const view = await render(element)
  cleanups.push(view.unmount)
  return view
}

function api(handler) {
  const before = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    const method = options.method || 'GET'
    const body = options.body ? JSON.parse(options.body) : null
    calls.push({ method, path, body })
    const [status, json] = handler(method, path, body) || [404, { detail: 'not found' }]
    return { ok: status < 400, status, statusText: '', json: async () => json }
  }
  cleanups.push(() => {
    globalThis.fetch = before
  })
  return calls
}

const button = (text, root = document) => Array.from(root.querySelectorAll('button')).find((b) => b.textContent.trim() === text || b.getAttribute('aria-label') === text)
const today = new Date().toISOString()
const ev = (id, kind, by, extra = {}) => ({ id, at: today, kind, by, alertname: 'HostDown', server_id: 's1', ...extra })
const NAMES = { s1: 'vaishnavi', s2: 'mihir' }
const nameOf = (id) => NAMES[id] || null

// --- The wording ---------------------------------------------------------------

test('an event reads as a sentence, a silence with its end, one with no server as everywhere', () => {
  assert.equal(lib.eventSentence(ev(1, 'acknowledged', 'mihir'), nameOf), 'mihir acknowledged HostDown on vaishnavi')
  const later = new Date(Date.now() + 2 * 3600e3).toISOString()
  assert.match(lib.eventSentence(ev(2, 'silenced', 'amit', { ends_at: later }), nameOf), /^amit silenced HostDown on vaishnavi until /)
  assert.equal(lib.eventSentence(ev(3, 'unsilenced', 'amit', { server_id: null }), nameOf), 'amit lifted the silence on HostDown everywhere')
  assert.equal(lib.eventSentence(ev(4, 'unacknowledged', null), nameOf), 'Someone took back the acknowledgement of HostDown on vaishnavi')
})

test('news is other people’s, not shown before, oldest first', () => {
  const seen = new Set([2])
  const news = lib.newsFrom([ev(3, 'acknowledged', 'amit'), ev(2, 'acknowledged', 'amit'), ev(4, 'silenced', 'me'), ev(1, 'silenced', 'bo')], { me: 'me', seen })
  assert.deepEqual(news.map((e) => e.id), [1, 3])
  assert.deepEqual(lib.actorsOf([ev(1, 'acknowledged', 'zed'), ev(2, 'acknowledged', 'amit'), ev(3, 'silenced', 'zed')]), ['amit', 'zed'])
})

// --- The cards ------------------------------------------------------------------

test('a card names who did what, opens the server, and goes when dismissed', async () => {
  const opened = []
  const dismissed = []
  await mount(h(AlertNews.NewsCards, {
    cards: [ev(7, 'acknowledged', 'mihir', { note: 'rebooting it' })],
    nameOf,
    onOpen: (id) => opened.push(id),
    onDismiss: (id) => dismissed.push(id),
  }))
  const card = document.querySelector('.news-card')
  assert.match(card.textContent, /mihir acknowledged HostDown on vaishnavi/)
  assert.match(card.textContent, /rebooting it/)
  assert.equal(document.querySelector('.news-cards').getAttribute('aria-live'), 'polite')
  await click(button('Open', card))
  await click(button('Dismiss', card))
  assert.deepEqual(opened, ['s1'])
  assert.deepEqual(dismissed, [7])
})

test('while you were away lists what happened, and says how many more', async () => {
  let marked = 0
  const events = Array.from({ length: 8 }, (_, i) => ev(10 - i, 'acknowledged', 'amit'))
  await mount(h(AlertNews.AwayCard, { events, nameOf, onOpen: () => {}, onDismiss: () => (marked += 1) }))
  const card = document.querySelector('.away-card')
  assert.match(card.querySelector('.away-title').textContent, /While you were away · 8/)
  assert.equal(card.querySelectorAll('.away-row').length, 6)
  assert.match(card.querySelector('.away-more').textContent, /and 2 more/)
  await click(button('Mark seen', card))
  assert.equal(marked, 1)
})

test('nothing away, no card', async () => {
  const { container } = await mount(h(AlertNews.AwayCard, { events: [], nameOf, onDismiss: () => {} }))
  assert.equal(container.querySelector('.away-card'), null)
})

// --- The Handled tab -------------------------------------------------------------

const SESSION = { authenticated: true, user: 'alice', role: 'admin', is_admin: true, can_write: true, auth_required: true }

test('the Handled tab lists the last 7 days, 30 on asking, filtered to a person', async () => {
  const calls = api((method, path) => {
    if (path === '/api/auth/session') return [200, SESSION]
    if (path.startsWith('/api/alerts/events')) {
      return [200, { latest_id: 3, events: [ev(3, 'silenced', 'amit', { note: 'patching' }), ev(2, 'acknowledged', 'mihir'), ev(1, 'acknowledged', 'amit', { server_id: 'elsewhere' })] }]
    }
    return null
  })
  const shown = [{ id: 's1', name: 'vaishnavi' }]
  const { container } = await mount(
    h(AuthProvider, null, h(RefreshProvider, { refreshMs: 0 },
      h(ActiveAlertsPanel, { shown, activeAlerts: { alerts: [], error: null, unreachable: false, at: 1 }, ready: true })))
  )
  await settle()
  await click(button('Handled', container))
  await settle()
  assert.ok(calls.some((c) => c.path === '/api/alerts/events?days=7'))
  // Only the grid's machines: the event on a server not shown is left out.
  const rows = Array.from(container.querySelectorAll('.handled-row')).map((r) => r.textContent)
  assert.equal(rows.length, 2)
  assert.match(rows[0], /amit silenced HostDown on vaishnavi/)
  assert.match(rows[0], /patching/)
  await click(button('30 days', container))
  await settle()
  assert.ok(calls.some((c) => c.path === '/api/alerts/events?days=30'))
  const select = container.querySelector('.handled-person')
  assert.deepEqual(Array.from(select.options).map((o) => o.value), ['', 'amit', 'mihir'])
  await inAct(() => {
    select.value = 'mihir'
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  assert.equal(container.querySelectorAll('.handled-row').length, 1)
  await click(button('Active', container))
  assert.equal(container.querySelectorAll('.handled-row').length, 0)
})

test('signed out, there is no Handled tab', async () => {
  const { container } = await mount(
    h(RefreshProvider, { refreshMs: 0 }, h(ActiveAlertsPanel, { activeAlerts: { alerts: [], error: null, unreachable: false, at: 1 }, ready: true }))
  )
  assert.equal(button('Handled', container), undefined)
})

// --- Live, and while away -----------------------------------------------------------

function Probe({ me, onNews }) {
  const news = useAlertNews({ enabled: true, me })
  useEffect(() => {
    onNews(news)
  })
  return null
}

test('on arrival, other people’s events since last time; then each new one as a card, marked seen', async () => {
  let polls = 0
  const calls = api((method, path) => {
    if (path === '/api/alerts/events/unseen') {
      return [200, { latest_id: 5, events: [ev(5, 'acknowledged', 'amit'), ev(4, 'silenced', 'me')] }]
    }
    if (path.startsWith('/api/alerts/events?after=')) {
      polls += 1
      return polls === 1
        ? [200, { latest_id: 7, events: [ev(7, 'silenced', 'bo'), ev(6, 'acknowledged', 'me')] }]
        : [200, { latest_id: 7, events: [] }]
    }
    if (method === 'POST' && path === '/api/alerts/events/seen') return [204, null]
    return null
  })
  const out = { current: null }
  await mount(h(RefreshProvider, { refreshMs: 80 }, h(Probe, { me: 'me', onNews: (n) => (out.current = n) })))
  await settle(40)
  assert.deepEqual(out.current.away.map((e) => e.id), [5], 'my own silence is not news to me')
  await settle(250)
  assert.deepEqual(out.current.cards.map((e) => e.id), [7])
  const seen = calls.find((c) => c.method === 'POST' && c.path === '/api/alerts/events/seen')
  assert.deepEqual(seen.body, { id: 7 })
  await inAct(() => out.current.dismissAway())
  assert.deepEqual(out.current.away, [])
})
