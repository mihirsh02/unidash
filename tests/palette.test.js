// The command palette's list (src/lib/palette.js), the shortcut rules
// (src/lib/shortcuts.js) and the recent-servers list (hooks/useRecentServers.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ACTIONS, MAX_RESULTS, actionsFor, commandsOnPage, matchScore, paletteEntries } from '../src/lib/palette.js'
import { CHORD_MS, SHORTCUTS, isTyping, resolveKey } from '../src/lib/shortcuts.js'
import { RECENT_MAX, isRecentList, pushRecent } from '../src/hooks/useRecentServers.js'

const ctx = (over = {}) => ({
  view: 'fleet',
  canWrite: false,
  isAdmin: false,
  authRequired: true,
  authenticated: false,
  page: new Set(),
  ...over,
})
const ids = (actions) => actions.map((a) => a.id)

test('matching: whole words by their start beat a substring, which beats letters in order', () => {
  assert.equal(matchScore('vx', 'vx-db'), 4)
  assert.equal(matchScore('db', 'vx-db'), 3)
  assert.equal(matchScore('x-d', 'vx-db'), 2)
  assert.equal(matchScore('vxd', 'vx-db'), 1)
  assert.equal(matchScore('zz', 'vx-db'), 0)
  // Every word must be found, in any order.
  assert.ok(matchScore('db prod', 'prod-db-02') > 0)
  assert.equal(matchScore('db stage', 'prod-db-02'), 0)
  // Case does not matter; an empty query matches everything.
  assert.equal(matchScore('VX', 'vx-db'), 4)
  assert.equal(matchScore('  ', 'anything'), 1)
  assert.equal(matchScore('a', ''), 0)
  // A later occurrence at a word start is found past an earlier mid-word one.
  assert.equal(matchScore('ab', 'cab ab'), 3)
})

test('a signed-out reader is offered the views and nothing that changes anything', () => {
  const offered = ids(actionsFor(ctx()))
  assert.deepEqual(offered, ['overview', 'alerts', 'search', 'refresh', 'layout', 'signin', 'shortcuts'])
})

test('a viewer: the account menu, no writes, no admin tools', () => {
  const offered = ids(actionsFor(ctx({ authenticated: true })))
  assert.ok(offered.includes('password') && offered.includes('signout'))
  for (const id of ['add', 'scan', 'domains', 'users', 'audit', 'enrol', 'query', 'signin']) {
    assert.ok(!offered.includes(id), id)
  }
})

test('a domain moderator writes but gets no audit log, PromQL or enrolment codes', () => {
  const offered = ids(actionsFor(ctx({ authenticated: true, canWrite: true })))
  for (const id of ['add', 'scan', 'domains', 'users']) assert.ok(offered.includes(id), id)
  for (const id of ['audit', 'query', 'enrol']) assert.ok(!offered.includes(id), id)
})

test('a Server admin gets the enrolment codes and Users, and still no audit log or PromQL', () => {
  const offered = ids(actionsFor(ctx({ authenticated: true, canWrite: true, adminsServers: true, managesAccounts: true })))
  for (const id of ['add', 'scan', 'domains', 'users', 'enrol']) assert.ok(offered.includes(id), id)
  for (const id of ['audit', 'query']) assert.ok(!offered.includes(id), id)
  // A Network admin: its side's add, its Users, none of the servers side's tools.
  const network = ids(actionsFor(ctx({ authenticated: true, canWrite: true, side: 'network', adminsServers: false, managesAccounts: true })))
  for (const id of ['add-device', 'users']) assert.ok(network.includes(id), id)
  for (const id of ['enrol', 'audit', 'query', 'add', 'scan', 'domains']) assert.ok(!network.includes(id), id)
})

test('a global admin gets everything the rail and the account menu have', () => {
  const offered = ids(actionsFor(ctx({ authenticated: true, canWrite: true, isAdmin: true })))
  for (const id of ['add', 'scan', 'domains', 'users', 'audit', 'query', 'enrol', 'password', 'signout']) {
    assert.ok(offered.includes(id), id)
  }
})

test('with no accounts on the backend there is no account menu to stand in for', () => {
  const offered = ids(actionsFor(ctx({ authRequired: false, canWrite: true, isAdmin: true })))
  for (const id of ['users', 'audit', 'password', 'signout', 'signin']) assert.ok(!offered.includes(id), id)
  assert.ok(offered.includes('add'))
})

test('page actions follow the controls on screen, and Edit layout the two boards', () => {
  const server = ctx({ view: 'server', authenticated: true, canWrite: true, page: new Set(['maintenance', 'export-data']) })
  const offered = ids(actionsFor(server))
  assert.ok(offered.includes('maintenance') && offered.includes('export'))
  assert.ok(!offered.includes('incident'))
  // A server's page has a board of its own now: its widgets.
  assert.ok(offered.includes('layout'))
  assert.ok(!ids(actionsFor(ctx({ view: 'promql', isAdmin: true }))).includes('layout'))
  assert.ok(!ids(actionsFor(ctx({ view: 'fleet' }))).includes('maintenance'))
})

test('every action is complete, and ids are unique', () => {
  assert.equal(new Set(ids(ACTIONS)).size, ACTIONS.length)
  for (const a of ACTIONS) {
    assert.equal(typeof a.label, 'string', a.id)
    assert.equal(typeof a.when, 'function', a.id)
    assert.equal(typeof a.run, 'function', a.id)
  }
})

test('each action runs the handler its button would', () => {
  const calls = []
  const h = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) })
  const run = (id) => {
    calls.length = 0
    ACTIONS.find((a) => a.id === id).run(h)
    return calls[0]
  }
  assert.deepEqual(run('query'), ['go', 'promql'])
  assert.deepEqual(run('add'), ['dialog', 'adding'])
  assert.deepEqual(run('audit'), ['go', 'admin:audit'], 'the audit log is a tab of the admin panel')
  assert.deepEqual(run('admin'), ['go', 'admin:users'])
  // Users is the dialog for a side or domain moderator, and the admin panel's tab
  // for a Super Admin - where their own menu takes them.
  assert.deepEqual(run('users'), ['dialog', 'managingUsers'])
  calls.length = 0
  ACTIONS.find((a) => a.id === 'users').run(h, { isAdmin: true })
  assert.deepEqual(calls[0], ['go', 'admin:users'])
  calls.length = 0
  ACTIONS.find((a) => a.id === 'users').run(h, { isAdmin: false, managesAccounts: true })
  assert.deepEqual(calls[0], ['dialog', 'managingUsers'])
  assert.deepEqual(run('maintenance'), ['press', 'maintenance'])
  assert.deepEqual(run('export'), ['press', 'export-data'])
  assert.deepEqual(run('alerts'), ['showAlerts'])
  assert.deepEqual(run('layout'), ['editLayout'])
  assert.deepEqual(run('signout'), ['signOut'])
})

const fleet = [
  { id: 'a', name: 'vx-db', hostname: 'VX-DB-01', addresses: ['10.0.0.5'], os: 'linux', domain: 'd1' },
  { id: 'b', name: 'nas', addresses: ['10.0.0.9'], os: 'linux' },
  { id: 'c', name: 'cipl1235', addresses: [], os: 'windows' },
  { id: 'z', name: 'old', addresses: [], os: 'linux', state: 'archived' },
]
const domains = [{ id: 'd1', name: 'Production' }]

test('nothing typed: recent servers first, then the actions, then the fleet with parked machines last', () => {
  const actions = actionsFor(ctx())
  const entries = paletteEntries({ fleet, domains, recent: ['c', 'gone', 'a'], actions })
  assert.deepEqual(entries.slice(0, 2).map((e) => [e.id, e.group]), [['c', 'Recent'], ['a', 'Recent']])
  assert.deepEqual(entries.slice(2, 2 + actions.length).map((e) => e.kind), actions.map(() => 'action'))
  assert.deepEqual(entries.slice(2 + actions.length).map((e) => e.id), ['b', 'z'])
  assert.match(entries.at(-1).detail, /Archived/)
})

test('typing finds servers by name, hostname, address and domain, and actions by their words', () => {
  const actions = actionsFor(ctx({ authenticated: true, canWrite: true }))
  const first = (query) => paletteEntries({ fleet, domains, actions, query })[0]
  assert.equal(first('nas').id, 'b')
  assert.equal(first('10.0.0.5').id, 'a')
  assert.equal(first('vx-db-01').id, 'a')
  assert.equal(first('production').id, 'a')
  assert.equal(first('add serv').id, 'add')
  assert.equal(first('logout').id, 'signout')
  assert.deepEqual(paletteEntries({ fleet, domains, actions, query: 'qqqq' }), [])
})

test('a recent server wins a tie, and a match on the label beats one on an address', () => {
  const two = [
    { id: 'x', name: 'web-1', addresses: [] },
    { id: 'y', name: 'web-2', addresses: [] },
  ]
  assert.equal(paletteEntries({ fleet: two, recent: ['y'], query: 'web' })[0].id, 'y')
  const addr = [
    { id: 'p', name: 'printer', addresses: ['db.lan'] },
    { id: 'q', name: 'db-main', addresses: [] },
  ]
  assert.equal(paletteEntries({ fleet: addr, query: 'db' })[0].id, 'q')
})

test('the list is capped', () => {
  const many = Array.from({ length: MAX_RESULTS + 10 }, (_, i) => ({ id: `s${i}`, name: `srv-${i}`, addresses: [] }))
  assert.equal(paletteEntries({ fleet: many }).length, MAX_RESULTS)
  assert.equal(paletteEntries({ fleet: many, query: 'srv' }).length, MAX_RESULTS)
})

test('commandsOnPage reads the enabled data-command controls', () => {
  const doc = {
    querySelectorAll: (sel) => {
      assert.equal(sel, '[data-command]:not([disabled])')
      return [{ getAttribute: () => 'maintenance' }, { getAttribute: () => 'export-data' }]
    },
  }
  assert.deepEqual([...commandsOnPage(doc)], ['maintenance', 'export-data'])
  assert.deepEqual([...commandsOnPage(null)], [])
})

const key = (k, mods = {}) => ({ key: k, ctrlKey: false, metaKey: false, altKey: false, ...mods })

test('shortcuts: single keys, and Ctrl+K / Cmd+K even while typing', () => {
  assert.equal(resolveKey(key('/')).command, 'search')
  assert.equal(resolveKey(key('?', { shiftKey: true })).command, 'help')
  assert.equal(resolveKey(key('Escape')).command, 'escape')
  assert.equal(resolveKey(key('k', { ctrlKey: true })).command, 'palette')
  assert.equal(resolveKey(key('K', { metaKey: true })).command, 'palette')
  assert.equal(resolveKey(key('k', { ctrlKey: true }), { typing: true }).command, 'palette')
  assert.equal(resolveKey(key('k', { ctrlKey: true, altKey: true })).command, null)
  // Typing, or another modifier, and the plain keys are not shortcuts.
  assert.equal(resolveKey(key('/'), { typing: true }).command, null)
  assert.equal(resolveKey(key('Escape'), { typing: true }).command, null)
  assert.equal(resolveKey(key('/', { ctrlKey: true })).command, null)
  assert.equal(resolveKey(key('x')).command, null)
})

test('shortcuts: g then o or a, within the chord time', () => {
  const g = resolveKey(key('g'), { now: 1000 })
  assert.equal(g.command, null)
  assert.deepEqual(g.pending, { key: 'g', at: 1000 })
  assert.equal(resolveKey(key('o'), { pending: g.pending, now: 1500 }).command, 'overview')
  assert.equal(resolveKey(key('a'), { pending: g.pending, now: 1500 }).command, 'alerts')
  assert.equal(resolveKey(key('o'), { pending: g.pending, now: 1000 + CHORD_MS + 1 }).command, null)
  assert.equal(resolveKey(key('a')).command, null)
  // Anything else between ends the chord.
  const x = resolveKey(key('x'), { pending: g.pending, now: 1100 })
  assert.equal(x.pending, null)
})

test('isTyping: text fields, selects, textareas and editable regions; not buttons or checkboxes', () => {
  assert.ok(isTyping({ tagName: 'INPUT', type: 'search' }))
  assert.ok(isTyping({ tagName: 'INPUT' }))
  assert.ok(isTyping({ tagName: 'TEXTAREA' }))
  assert.ok(isTyping({ tagName: 'SELECT' }))
  assert.ok(isTyping({ tagName: 'DIV', isContentEditable: true }))
  assert.ok(!isTyping({ tagName: 'INPUT', type: 'checkbox' }))
  assert.ok(!isTyping({ tagName: 'BUTTON' }))
  assert.ok(!isTyping(null))
})

test('the help table names every shortcut resolveKey knows', () => {
  const listed = SHORTCUTS.map((s) => s.keys.join(' '))
  for (const keys of ['Ctrl K', '/', 'g o', 'g a', 'Esc', '?']) assert.ok(listed.includes(keys), keys)
})

test('recent servers: newest first, once each, five at most', () => {
  let list = []
  for (const id of ['a', 'b', 'c', 'b', 'd', 'e', 'f']) list = pushRecent(list, id)
  assert.deepEqual(list, ['f', 'e', 'd', 'b', 'c'])
  assert.equal(list.length, RECENT_MAX)
  assert.equal(pushRecent(list, 'f'), list)
  assert.equal(pushRecent(list, null), list)
  assert.ok(isRecentList(['a', 'b']))
  assert.ok(!isRecentList(['a', 3]))
  assert.ok(!isRecentList(['a', '']))
  assert.ok(!isRecentList('a'))
  assert.ok(!isRecentList(['1', '2', '3', '4', '5', '6']))
})

test('a network admin writes but is not offered Users', () => {
  const offered = ids(actionsFor(ctx({ authenticated: true, canWrite: true, managesAccounts: false })))
  assert.ok(offered.includes('add'))
  assert.ok(!offered.includes('users'))
  // A context from before the flag keeps what canWrite gave it.
  assert.ok(ids(actionsFor(ctx({ authenticated: true, canWrite: true }))).includes('users'))
})

test('each side offers its own Add, and the network side no domains', () => {
  const writer = { canWrite: true, isAdmin: true, authenticated: true, authRequired: true }
  const servers = ids(actionsFor(ctx({ ...writer, side: 'servers' })))
  assert.ok(servers.includes('add') && !servers.includes('add-device'))
  assert.ok(servers.includes('domains'))
  const network = ids(actionsFor(ctx({ ...writer, side: 'network', view: 'network' })))
  assert.ok(network.includes('add-device') && !network.includes('add'), 'Add device, not Add server')
  assert.ok(!network.includes('domains'), 'network devices have no domains')
})
