// The audit log (the admin panel's tab), rendered into jsdom against a stubbed /api/audit:
// the rows and their detail, every filter turning into the query the route
// takes, paging, and the export reading every row the filters select.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let AuditLog
let BACKGROUND_HEADER
let lib
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  ;({ default: AuditLog } = await import('../src/components/AuditLog.jsx'))
  ;({ BACKGROUND_HEADER } = await import('../src/lib/background.js'))
  lib = await import('../src/lib/audit.js')
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

const ENTRY = (id, over = {}) => ({
  id,
  at: `2026-09-26T0${id % 10}:00:00+00:00`,
  actor: 'alice',
  action: 'user.created',
  subject: `user-${id}`,
  detail: { role: 'viewer', domains: ['prod', 'lab'], all_domains: false },
  ...over,
})

/** A stand-in for /api/audit: 120 rows, sliced by limit and offset. */
function api({ status = 200 } = {}) {
  const before = globalThis.fetch
  const calls = []
  const rows = Array.from({ length: 120 }, (_, i) => ENTRY(120 - i))
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(String(url), 'http://localhost')
    calls.push({ path: u.pathname, query: Object.fromEntries(u.searchParams), headers: options.headers || {} })
    if (status >= 400) return { ok: false, status, statusText: 'Nope', json: async () => ({ detail: 'The audit log is unreadable: gone' }) }
    const limit = Number(u.searchParams.get('limit') || 100)
    const offset = Number(u.searchParams.get('offset') || 0)
    const body = {
      total: rows.length,
      limit,
      offset,
      actions: ['login', 'server.created', 'user.created'],
      entries: rows.slice(offset, offset + limit),
    }
    return { ok: true, status: 200, json: async () => body }
  }
  cleanups.push(() => {
    globalThis.fetch = before
  })
  return calls
}

const settle = () => inAct(() => new Promise((resolve) => setTimeout(resolve, 20)))

async function open() {
  const view = await render(h(AuditLog))
  cleanups.push(view.unmount)
  await settle()
  return view
}

const rows = () => Array.from(document.querySelectorAll('.audit-table tbody tr'))
const button = (text) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === text)
const last = (calls) => calls[calls.length - 1].query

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
  await settle()
}

async function submit() {
  await inAct(() => {
    document.querySelector('.audit-filters').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await settle()
}

test('opens on the last seven days, newest first, a page of fifteen', async () => {
  const calls = api()
  await open()
  const q = last(calls)
  assert.equal(calls[0].path, '/api/audit')
  assert.equal(q.limit, '15')
  assert.equal(q.offset, '0')
  assert.equal(q.actor, undefined)
  assert.equal(q.action, undefined)
  const since = Date.parse(q.since)
  assert.ok(Math.abs(Date.now() - 7 * 86400_000 - since) < 60_000, q.since)
  // Asked for by a person, so it is not marked as background polling.
  assert.equal(calls[0].headers[BACKGROUND_HEADER], undefined)

  assert.equal(rows().length, 15)
  assert.match(document.querySelector('.audit-status').textContent, /1–15 of 120, newest first/)
  const cells = rows()[0].querySelectorAll('td')
  assert.equal(cells.length, 6)
  assert.equal(cells[1].textContent, 'alice')
  assert.equal(cells[2].textContent, 'Accounts', 'the category has a column of its own')
  assert.equal(cells[3].textContent, 'user.created')
  assert.equal(cells[4].textContent, 'user-120')
  assert.match(cells[5].textContent, /role.*Viewer/)
  assert.match(cells[5].textContent, /domains.*prod, lab/)
  assert.match(cells[5].textContent, /all_domains.*no/)
  assert.ok(cells[0].querySelector('time').getAttribute('datetime'))
})

test('the table is labelled for assistive tech and the section has its title', async () => {
  api()
  await open()
  // A section of the admin panel, not a dialog: there is no modal any more.
  assert.equal(document.querySelector('[role="dialog"]'), null)
  const section = document.querySelector('section.audit-log')
  assert.equal(section.getAttribute('aria-labelledby'), 'audit-title')
  assert.equal(document.getElementById('audit-title').textContent, 'Audit log')
  const heads = Array.from(document.querySelectorAll('.audit-table th[scope="col"]')).map((th) => th.textContent)
  assert.deepEqual(heads, ['When', 'Who', 'Category', 'Action', 'Subject', 'Detail'])
  assert.ok(document.querySelector('.audit-table caption'))
  assert.deepEqual(Array.from(rows()[0].querySelectorAll('td')).map((td) => td.dataset.label), heads)
  assert.ok(document.activeElement === document.querySelector('input[name="audit-actor"]'), 'focus starts on the first filter')
})

test('the action list comes from the log, and choosing one filters at once', async () => {
  const calls = api()
  await open()
  const select = document.querySelector('select[name="audit-action"]')
  const options = Array.from(select.options).map((o) => o.textContent)
  const pad = ' '.repeat(4)
  assert.deepEqual(options, [
    'Any action',
    'Accounts',
    `${pad}login`,
    `${pad}user.created`,
    'Servers & agents',
    `${pad}server.created`,
    'Type an action…',
  ])
  await choose(select, 'server.created')
  assert.equal(last(calls).action, 'server.created')
  assert.equal(last(calls).offset, '0')
  // The category's own name is the choice for all of it.
  const accounts = Array.from(select.options).find((o) => o.textContent === 'Accounts')
  await choose(select, accounts.value)
  assert.equal(last(calls).action, 'user.*,users.*,login.*', 'a category asks for all its families')
})

test('categories: families map to one, unknown ones are Other, and an export names a category', () => {
  assert.equal(lib.auditCategory('users.imported').label, 'Accounts')
  assert.equal(lib.auditCategory('login').label, 'Accounts')
  assert.equal(lib.auditCategory('brand_new.thing').id, 'other')
  const accounts = lib.AUDIT_CATEGORIES[0]
  assert.equal(lib.categoryFilter(accounts), 'user.*,users.*,login.*')
  assert.equal(lib.filtersText({ action: lib.categoryFilter(accounts), range: '7d' }), 'Last 7 days · accounts actions')
  assert.equal(lib.filtersText({ action: 'login', range: '7d' }), 'Last 7 days · action login')
})

test('each row names its category beside its action', async () => {
  api()
  await open()
  const chips = Array.from(document.querySelectorAll('.audit-table .audit-category')).map((c) => c.textContent)
  assert.ok(chips.length > 0)
  assert.ok(chips.every((c) => ['Accounts', 'Servers & agents'].includes(c)), chips.join(', '))
})

test('an action typed by hand applies on Enter', async () => {
  const calls = api()
  await open()
  await choose(document.querySelector('select[name="audit-action"]'), 'other action')
  assert.equal(last(calls).action, undefined, 'Other with nothing typed is no filter')
  await type(document.querySelector('input[name="audit-action-other"]'), ' user.* ')
  const before = calls.length
  await settle()
  assert.equal(calls.length, before, 'typing alone does not re-read the log')
  await submit()
  assert.equal(last(calls).action, 'user.*')
})

test('who and when filter the query; all drops since', async () => {
  const calls = api()
  await open()
  await type(document.querySelector('input[name="audit-actor"]'), 'bob')
  await submit()
  assert.equal(last(calls).actor, 'bob')
  await choose(document.querySelector('select[name="audit-range"]'), '24h')
  const since = Date.parse(last(calls).since)
  assert.ok(Math.abs(Date.now() - 86400_000 - since) < 60_000)
  assert.equal(last(calls).actor, 'bob', 'the other filters stay')
  await choose(document.querySelector('select[name="audit-range"]'), 'all')
  assert.equal(last(calls).since, undefined)
})

test('Older and Newer page through, Newest and Oldest jump, and a new filter starts again at the newest', async () => {
  const calls = api()
  await open()
  const page = () => document.querySelector('.audit-page').textContent
  assert.equal(button('‹ Newer').disabled, true)
  assert.equal(button('« Newest').disabled, true)
  assert.equal(page(), 'Page 1 of 8')
  await click(button('Older ›'))
  await settle()
  assert.equal(last(calls).offset, '15')
  assert.match(document.querySelector('.audit-status').textContent, /16–30 of 120/)
  assert.equal(page(), 'Page 2 of 8')
  await click(button('Oldest »'))
  await settle()
  assert.equal(last(calls).offset, '105')
  assert.equal(rows().length, 15)
  assert.equal(page(), 'Page 8 of 8')
  assert.equal(button('Older ›').disabled, true)
  assert.equal(button('Oldest »').disabled, true)
  await click(button('‹ Newer'))
  await settle()
  assert.equal(last(calls).offset, '90')
  await click(button('« Newest'))
  await settle()
  assert.equal(last(calls).offset, '0')
  await click(button('Older ›'))
  await settle()
  await choose(document.querySelector('select[name="audit-action"]'), 'login')
  assert.equal(last(calls).offset, '0')
})

test('a failure says what the API said', async () => {
  api({ status: 503 })
  await open()
  assert.match(document.querySelector('[role="alert"]').textContent, /unreadable/)
  assert.equal(rows().length, 0)
})

test('Export data reads every selected row and hands over a workbook', async () => {
  const calls = api()
  const made = []
  const { createObjectURL, revokeObjectURL } = URL
  URL.createObjectURL = (blob) => {
    made.push(blob)
    return 'blob:audit'
  }
  URL.revokeObjectURL = () => {}
  cleanups.push(() => {
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL
  })
  const clicked = []
  const anchorClick = window.HTMLAnchorElement.prototype.click
  window.HTMLAnchorElement.prototype.click = function () {
    clicked.push(this.download)
  }
  cleanups.push(() => {
    window.HTMLAnchorElement.prototype.click = anchorClick
  })

  await open()
  await click(button('Export data'))
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 200)))
  const exportCall = calls.find((c) => c.query.limit === '1000')
  assert.ok(exportCall, 'the export reads in pages of a thousand')
  assert.equal(exportCall.query.offset, '0')
  assert.ok(exportCall.query.since, 'with the same filters as the table')
  assert.equal(made.length, 1)
  assert.equal(made[0].type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  assert.match(clicked[0], /^unidash-audit-\d{4}-\d{2}-\d{2}-\d{4}\.xlsx$/)
})

test('the query builder leaves empty filters out and trims the rest', () => {
  const now = Date.parse('2026-09-26T12:00:00Z')
  assert.deepEqual(lib.auditQuery({ actor: '  ', action: '', range: 'all' }, { offset: 0, now }), { limit: 15, offset: 0 })
  assert.deepEqual(lib.auditQuery({ actor: ' bob ', action: 'user.*', range: '24h' }, { offset: 15, now }), {
    limit: 15,
    offset: 15,
    actor: 'bob',
    action: 'user.*',
    since: '2026-09-25T12:00:00.000Z',
  })
})

test('detail reads compactly whatever shape it has', () => {
  assert.equal(lib.detailText({ role: 'viewer', domains: ['a', 'b'], password_changed: true, n: 3 }),
    'role: Viewer · domains: a, b · password_changed: yes · n: 3')
  assert.equal(lib.detailText({ addresses: [], extra: { x: 1 }, gone: null }), 'addresses: none · extra: {"x":1} · gone: —')
  assert.equal(lib.detailText(null), '')
  assert.equal(lib.detailText('plain'), 'plain')
  // An account's role reads as the Users list names it, by the side beside
  // it; a server's role - written under the same key - is left alone.
  assert.equal(lib.detailText({ role: 'side_admin', side: 'network' }), 'role: Network admin · side: network')
  assert.equal(lib.detailText({ role: 'side_admin', side: 'servers' }), 'role: Server admin · side: servers')
  assert.equal(lib.detailText({ role: 'database' }), 'role: database')
})

test('the export stops at its ceiling and says how many there were', async () => {
  const asked = []
  const fetchPage = async (query) => {
    asked.push(query.offset)
    return { total: 12_000, entries: Array.from({ length: query.limit }, (_, i) => ({ id: query.offset + i })) }
  }
  const { entries, total } = await lib.fetchAllAudit(fetchPage, { range: 'all' }, { now: 0 })
  assert.equal(entries.length, lib.EXPORT_MAX_ROWS)
  assert.equal(total, 12_000)
  assert.deepEqual(asked, [0, 1000, 2000, 3000, 4000])
})
