// The first-run tour: when it is offered and what remembers it
// (lib/tour.js, hooks/useTour.js), the welcome card and the steps
// (components/Tour.jsx) against a real DOM, the steps it leaves out, and the
// two ways to replay it - the user menu and the command palette.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let Tour
let useTour
let UserMenu
let AuthContextProvider
let tour
let palette
const cleanups = []

// jsdom lays nothing out, so every element has an empty box - which the tour
// reads as "not on screen". Everything but what a test marks absent gets one.
const BOX = { left: 40, top: 200, right: 340, bottom: 300, width: 300, height: 100, x: 40, y: 200 }
const NONE = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }

before(async () => {
  installDom()
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return this.hasAttribute('data-absent') ? NONE : BOX
  }
  window.HTMLElement.prototype.scrollIntoView = function () {}
  // And a size, which is how the dialog's focus trap tells a reachable
  // control from a hidden one (hooks/useDialog.js).
  for (const [prop, size] of [['offsetWidth', 100], ['offsetHeight', 40]]) {
    Object.defineProperty(window.HTMLElement.prototype, prop, {
      configurable: true,
      get() {
        return this.hasAttribute('data-absent') ? 0 : size
      },
    })
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: Tour } = await import('../src/components/Tour.jsx'))
  ;({ default: useTour } = await import('../src/hooks/useTour.js'))
  ;({ default: UserMenu } = await import('../src/components/UserMenu.jsx'))
  tour = await import('../src/lib/tour.js')
  palette = await import('../src/lib/palette.js')
  globalThis.fetch = async (url) => {
    const path = new URL(String(url), 'http://localhost').pathname
    if (path === '/api/auth/session') {
      return { ok: true, status: 200, json: async () => ({ authenticated: true, user: 'vera', role: 'viewer', can_write: false, auth_required: true }) }
    }
    return { ok: false, status: 404, statusText: '', json: async () => ({}) }
  }
  ;({ AuthProvider: AuthContextProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
  window.localStorage.clear()
})

// In short steps, each its own act(): the tour is a chain of timers that each
// set state that starts the next, and inside one long act() React holds the
// renders - and so the next timer - until it ends.
async function wait(ms) {
  for (let left = ms; left > 0; left -= 20) await inAct(() => new Promise((r) => setTimeout(r, Math.min(20, left))))
}
const buttonText = (text) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === text)
const card = () => document.querySelector('.tour-card')
const count = () => document.querySelector('.tour-count')?.textContent.replace(/\s+/g, ' ')
const title = () => card()?.querySelector('h2').textContent

/** The overview as far as the tour looks at it: a card, the alerts, the ball, the search. */
function page({ changes = false } = {}) {
  const root = document.body.appendChild(document.createElement('div'))
  root.id = 'page'
  root.innerHTML = `
    <header class="topbar"></header>
    <button class="actions-ball" aria-label="Fleet actions"></button>
    <div class="changes-strip"${changes ? '' : ' data-absent'}></div>
    <section data-ud-key="alerts"></section>
    <div class="server-card card-skeleton"></div>
    <div class="server-card"></div>
    <label class="toolbar-search"><input></label>`
  return root
}

// --- when it is offered -------------------------------------------------------------

test('offered to a signed-in first visit only, and never after it was skipped or finished here', () => {
  assert.equal(tour.shouldOffer({ authenticated: false, seen: false }), false, 'a signed-out browser')
  assert.equal(tour.shouldOffer({ authenticated: true, seen: false }), true)
  assert.equal(tour.shouldOffer({ authenticated: true, seen: true }), false)
  // The flag the QA scripts write, as Skip does.
  assert.equal(tour.shouldOffer({ authenticated: true }), true)
  tour.markSeen()
  assert.equal(window.localStorage.getItem('unidash.tourSeen'), 'true')
  assert.equal(tour.shouldOffer({ authenticated: true }), false)
})

test('?tour=off suppresses it for that load, for tools that cannot reach the storage first', () => {
  assert.equal(tour.shouldOffer({ authenticated: true, seen: false, search: '?tour=off' }), false)
  assert.equal(tour.shouldOffer({ authenticated: true, seen: false, search: '?a=1&tour=off' }), false)
  assert.equal(tour.shouldOffer({ authenticated: true, seen: false, search: '?tour=offline' }), true)
})

const ids = (steps) => steps.map((s) => s.id)

test("a super admin's tour: every step, the side switch and the accounts", () => {
  const steps = tour.stepsFor({ side: 'servers', canSwitch: true, canWrite: true, isAdmin: true, managesAccounts: true })
  assert.deepEqual(ids(steps), ['servers', 'alerts', 'changes', 'fleet-actions', 'side', 'palette', 'actions', 'accounts'])
  assert.deepEqual(ids(tour.STEPS), ids(steps), 'STEPS is that tour')
  assert.match(steps[0].text, /Every server UniDash watches/)
  const accounts = steps.find((s) => s.id === 'accounts')
  assert.equal(accounts.title, 'The admin panel')
  // The menu holds one entry for a Super Admin, not Users and the Audit log.
  assert.match(accounts.text, /^Your menu holds the Admin panel: Users .* the Audit log/)
  // Each found by a class or an attribute, never by heading text.
  for (const step of steps) assert.doesNotMatch(step.target, /:contains|text/i, step.id)
})

test("a viewer's tour names its domains and offers no action it cannot take", () => {
  const steps = tour.stepsFor({ side: 'servers', domainNames: ['Prod', 'Lab'] })
  assert.deepEqual(ids(steps), ['servers', 'alerts', 'changes', 'fleet-actions', 'palette', 'actions'])
  assert.match(steps[0].text, /The servers in your domains, Prod, Lab/)
  assert.doesNotMatch(steps.find((s) => s.id === 'alerts').text, /Acknowledge one/)
  assert.match(steps.find((s) => s.id === 'actions').text, /its export/)
  assert.doesNotMatch(steps.find((s) => s.id === 'fleet-actions').text, /Cliq/, 'nothing a viewer cannot send')
})

test("a domain moderator's tour ends at its viewers, without the side switch", () => {
  const steps = tour.stepsFor({ side: 'servers', canWrite: true, managesAccounts: true, allDomains: true })
  assert.ok(!ids(steps).includes('side'))
  assert.match(steps[0].text, /^Every server,/)
  assert.match(steps.find((s) => s.id === 'alerts').text, /Acknowledge one/)
  assert.equal(steps.at(-1).title, 'Your viewers')
})

test("a side admin's tour is its side's, with that side's accounts and no switch or stack", () => {
  const server = tour.stepsFor({ side: 'servers', canWrite: true, isSideAdmin: true, managesAccounts: true, allDomains: true })
  assert.deepEqual(ids(server), ['servers', 'alerts', 'changes', 'fleet-actions', 'palette', 'actions', 'accounts'])
  assert.match(server[0].text, /^Every server UniDash watches/)
  assert.doesNotMatch(server.find((s) => s.id === 'fleet-actions').text, /Cliq/, 'sending is the super admin’s')
  const serverAccounts = server.at(-1)
  assert.equal(serverAccounts.title, 'Server accounts')
  assert.match(serverAccounts.text, /domain moderators and viewers on the servers side/)
  assert.doesNotMatch(serverAccounts.text, /Audit log/)

  const network = tour.stepsFor({ side: 'network', canWrite: true, isSideAdmin: true, managesAccounts: true })
  assert.deepEqual(ids(network), ['servers', 'summary', 'alerts', 'ports', 'fleet-actions', 'palette', 'actions', 'accounts'])
  assert.match(network[0].text, /^Every network device UniDash watches/)
  assert.equal(network.at(-1).title, 'Network accounts')
  assert.match(network.at(-1).text, /viewers on the network side/)
})

test("a network account's tour goes round the network side", () => {
  const steps = tour.stepsFor({ side: 'network', canWrite: true })
  assert.deepEqual(ids(steps), ['servers', 'summary', 'alerts', 'ports', 'fleet-actions', 'palette', 'actions'])
  assert.equal(steps[0].view, 'network', 'it starts on the network side')
  assert.match(steps[0].text, /grouped by kind/)
  assert.equal(steps.find((s) => s.id === 'actions').title, 'Device actions')
})

test('the plan leaves out what is not on the page, and the ball without a server to show it on', () => {
  const present = (s) => s.id !== 'changes'
  // servers alerts [changes] fleet-actions side palette actions accounts
  assert.deepEqual(tour.planSteps(tour.STEPS, { present, hasServer: true }), [0, 1, 3, 4, 5, 6, 7])
  assert.deepEqual(tour.planSteps(tour.STEPS, { present, hasServer: false }), [0, 1, 3, 4, 5, 7])
})

test('the coach card goes under its target, else over it, else beside it, and never under the top bar', () => {
  const card = { width: 300, height: 150 }
  const view = { width: 1440, height: 900 }
  assert.deepEqual(tour.placeCard({ left: 1300, top: 200, right: 1400, bottom: 260 }, card, view), { left: 1128, top: 272 })
  assert.deepEqual(tour.placeCard({ left: 100, top: 700, right: 400, bottom: 800 }, card, view), { left: 100, top: 538 })
  assert.deepEqual(tour.placeCard({ left: 100, top: 120, right: 600, bottom: 880 }, card, view, { top: 96 }), { left: 612, top: 120 })
  assert.deepEqual(tour.placeCard({ left: 20, top: 20, right: 180, bottom: 60 }, card, view, { top: 0 }), { left: 20, top: 72 })
  // A whole-width target taller than the window: over its foot.
  assert.deepEqual(tour.placeCard({ left: 0, top: 50, right: 1440, bottom: 2000 }, card, view, { top: 96 }), { left: 12, top: 738 })
})

// --- the hook: first visit, skip, replay ----------------------------------------------

function Harness({ ready }) {
  const { tour: up, replay, close } = useTour(ready)
  return h('div', null, h('span', { id: 'state' }, String(up)), h('button', { id: 'replay', onClick: replay }), h('button', { id: 'close', onClick: close }))
}
const state = () => document.getElementById('state').textContent

test('the first signed-in visit gets the welcome once the page is ready; closing it remembers it', async () => {
  const view = await render(h(Harness, { ready: false }))
  cleanups.push(view.unmount)
  await wait(900)
  assert.equal(state(), 'null', 'not before the page has something to show')
  await view.rerender(h(Harness, { ready: true }))
  await wait(900)
  assert.equal(state(), 'welcome')
  await click(document.getElementById('close'))
  assert.equal(state(), 'null')
  assert.equal(window.localStorage.getItem('unidash.tourSeen'), 'true')

  // The next load in this browser is not offered it; a replay still works.
  await view.unmount()
  cleanups.pop()
  const again = await render(h(Harness, { ready: true }))
  cleanups.push(again.unmount)
  await wait(900)
  assert.equal(state(), 'null')
  await click(document.getElementById('replay'))
  assert.equal(state(), 'steps', 'a replay starts at the first step')
})

test('"Take the tour" is in the user menu, signed in', async () => {
  let replayed = 0
  const view = await render(h(AuthContextProvider, null, h(UserMenu, { onSignIn() {}, onChangePassword() {}, onTour: () => (replayed += 1) })))
  cleanups.push(view.unmount)
  await wait(30)
  await click(document.querySelector('.user-menu-button'))
  await click(buttonText('Take the tour'))
  assert.equal(replayed, 1)
  assert.equal(document.querySelector('.user-menu-list'), null, 'the menu closes behind it')
})

test('and in the command palette, for anyone signed in', () => {
  const ctx = (over) => ({ view: 'fleet', canWrite: false, isAdmin: false, authRequired: true, authenticated: false, page: new Set(), ...over })
  assert.ok(!palette.actionsFor(ctx()).some((a) => a.id === 'tour'), 'not signed out')
  const entry = palette.actionsFor(ctx({ authenticated: true })).find((a) => a.id === 'tour')
  assert.equal(entry.label, 'Take the tour')
  const calls = []
  entry.run({ tour: () => calls.push('tour') })
  assert.deepEqual(calls, ['tour'])
})

// --- the card ------------------------------------------------------------------------------

async function mountTour(props) {
  const calls = { go: [], close: 0 }
  const make = (over = {}) =>
    h(Tour, {
      view: 'fleet',
      serverId: 's1',
      onGo: (...a) => calls.go.push(a),
      onClose: () => (calls.close += 1),
      ...props,
      ...over,
    })
  const view = await render(make())
  cleanups.push(view.unmount)
  return { calls, rerender: (over) => view.rerender(make(over)) }
}

test('the welcome: take the tour, or "Not the first time? Skip."', async () => {
  page()
  const { calls } = await mountTour({ start: 'welcome' })
  assert.equal(title(), 'Welcome to UniDash')
  assert.equal(card().getAttribute('role'), 'dialog')
  assert.equal(card().getAttribute('aria-modal'), 'true')
  assert.ok(buttonText('Take the tour'))
  await click(buttonText('Not the first time? Skip.'))
  assert.equal(calls.close, 1)
})

test('Escape skips, and focus is kept in the card', async () => {
  page()
  const { calls } = await mountTour({ start: 'welcome' })
  await wait(10)
  assert.ok(card().contains(document.activeElement), 'focus starts in the card')
  // A focus that lands behind it is pulled back in.
  await inAct(() => document.querySelector('.toolbar-search input').focus())
  assert.ok(card().contains(document.activeElement))
  await inAct(() => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  assert.equal(calls.close, 1)
})

test('the steps: counted without what is missing, Back and Next, the ball on a server page, Done', async () => {
  page()
  const { calls, rerender } = await mountTour({ start: 'welcome' })
  await click(buttonText('Take the tour'))
  await wait(250)
  // No "what changed" today: five steps, not six.
  assert.equal(title(), 'Your servers')
  assert.equal(count(), '1 / 5')
  assert.ok(buttonText('Back').disabled)
  assert.ok(document.querySelector('.tour-spot').style.width, 'the spotlight is placed')
  assert.ok(document.activeElement === buttonText('Next'))

  await click(buttonText('Next'))
  await wait(250)
  assert.equal(title(), 'Active alerts')
  assert.equal(count(), '2 / 5')
  await click(buttonText('Back'))
  await wait(250)
  assert.equal(title(), 'Your servers')
  await click(buttonText('Next'))
  await click(buttonText('Next'))
  await wait(250)
  assert.equal(title(), 'Overview actions')
  await click(buttonText('Next'))
  await wait(250)
  assert.equal(title(), 'Ctrl K')

  // The last step is on a server's page: the tour goes there first.
  await click(buttonText('Next'))
  await wait(50)
  assert.deepEqual(calls.go.at(-1), ['server', 's1'])
  const ball = document.body.appendChild(document.createElement('button'))
  ball.className = 'actions-ball'
  await rerender({ view: 'server' })
  await wait(250)
  assert.equal(title(), 'Server actions')
  assert.equal(count(), '5 / 5')
  await click(buttonText('Done'))
  assert.equal(calls.close, 1)
})

test('a replay starts at the first step, going to the overview first', async () => {
  page()
  const { calls, rerender } = await mountTour({ start: 'steps', view: 'server' })
  await wait(50)
  assert.deepEqual(calls.go[0], ['fleet'])
  await rerender({ view: 'fleet' })
  await wait(250)
  assert.equal(title(), 'Your servers')
  assert.equal(count(), '1 / 5')
})

test('a step whose part of the page has gone by the time it is reached is skipped', async () => {
  const root = page({ changes: true })
  const { calls } = await mountTour({ start: 'steps', serverId: null })
  await wait(250)
  assert.equal(count(), '1 / 5', 'the strip is there; no server for the ball')
  await click(buttonText('Next'))
  await wait(250)
  root.querySelector('.changes-strip').setAttribute('data-absent', '')
  await click(buttonText('Next'))
  await wait(3400)
  assert.equal(title(), 'Overview actions')
  assert.equal(count(), '3 / 4')
  await click(buttonText('Next'))
  await wait(250)
  await click(buttonText('Done'))
  assert.equal(calls.close, 1)
})

test('nothing to show at all closes it rather than showing an empty card', async () => {
  const root = page()
  for (const el of root.querySelectorAll('*')) el.setAttribute('data-absent', '')
  const { calls } = await mountTour({ start: 'steps', serverId: null })
  await wait(3400)
  assert.equal(calls.close, 1)
})
