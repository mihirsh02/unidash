// The two findings panels - Updates and Services - against a real DOM and a
// stubbed API, on the overview (a row per host with something to say) and on
// a server's own page. What is pinned is what each state reads as: a host
// with work waiting, one that is clean, one whose collector is failing, one
// that has never reported, and the panel still asking or unable to ask. The
// shared row (HostRow) and the capped list with its "+N more" (FindingItems)
// are exercised through them, as a reader meets them.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let UpdatesPanel
let ServerUpdates
let ServicesPanel
let ServerServices
let RefreshProvider
let AuthProvider
let answers = {}
let hold = null
let failWith = null
let session = null
let requests = []
const cleanups = []

const NOW = Math.floor(Date.now() / 1000)

const vector = (rows) => ({
  status: 'success',
  data: { resultType: 'vector', result: rows.map(([metric, v]) => ({ metric, value: [NOW, String(v)] })) },
})

before(async () => {
  installDom()
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path, body })
    if (path === '/api/auth/session') {
      return session ? { ok: true, status: 200, json: async () => session } : { ok: false, status: 404, json: async () => ({}) }
    }
    if (path !== '/api/prom/batch') return { ok: false, status: 404, json: async () => ({}) }
    if (hold) await hold
    if (failWith) return { ok: false, status: failWith, json: async () => ({}) }
    const out = {}
    for (const key of Object.keys(body.queries)) out[key] = vector(answers[key] || [])
    return { ok: true, status: 200, json: async () => out }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: UpdatesPanel, ServerUpdates } = await import('../src/components/UpdatesPanel.jsx'))
  ;({ default: ServicesPanel, ServerServices } = await import('../src/components/ServicesPanel.jsx'))
  ;({ RefreshProvider } = await import('../src/hooks/usePrometheus.js'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  answers = {}
  hold = null
  failWith = null
  session = null
  requests = []
  document.body.innerHTML = ''
})

async function mount(element, { auth = false } = {}) {
  const inner = h(RefreshProvider, { refreshMs: 0 }, element)
  const view = await render(auth ? h(AuthProvider, null, inner) : inner)
  cleanups.push(view.unmount)
  await inAct(() => new Promise((r) => setTimeout(r, 30)))
  return view.container
}

const texts = (root, sel) => Array.from(root.querySelectorAll(sel)).map((el) => el.textContent.trim())
const rowOf = (root, name) =>
  Array.from(root.querySelectorAll('.host-row')).find((r) => r.querySelector('.host-row-name').textContent === name)
const button = (root, text) => Array.from(root.querySelectorAll('button')).find((b) => b.textContent.includes(text))

const srv = (id, name, os) => ({ id, name, os, instance: `${id}.lan:9100` })
const FLEET = [
  srv('w1', 'win-01', 'windows'),
  srv('l1', 'lin-01', 'linux'),
  srv('l2', 'lin-02', 'linux'),
  srv('w2', 'win-02', 'windows'),
  srv('w3', 'win-03', 'windows'),
  srv('l3', 'lin-03', 'linux'),
  // A switch has no updates and no services, so it is never a row.
  srv('sw', 'core-switch', 'network'),
]

// --- Updates, the fleet --------------------------------------------------------

function fleetUpdates() {
  const named = (i, extra) => [{ server_id: 'w1', id: `u${i}`, title: `Update ${String.fromCharCode(71 - i)}`, ...extra }, 1]
  answers = {
    named: [
      named(0, { category: 'Drivers' }),
      named(1, { category: 'Security Updates', severity: 'Important' }),
      named(2, { category: 'Update Rollups' }),
      named(3, { category: 'Security Updates', severity: 'Critical' }),
      named(4, { category: 'Feature Packs' }),
      named(5, { category: 'Something New' }),
      named(6, {}),
    ],
    counts: [[{ server_id: 'l1' }, 3], [{ server_id: 'l2' }, 0]],
    // Security counts and reboots come from apt; Windows reports neither.
    security: [[{ server_id: 'l1' }, 1]],
    reboots: [[{ server_id: 'l1' }, 1]],
    checked: [[{ server_id: 'w1' }, NOW - 3600], [{ server_id: 'l1' }, NOW - 120], [{ server_id: 'l2' }, NOW - 60]],
    // win-02's collector errors; win-03's is fine but has nothing yet.
    status: [[{ server_id: 'w2' }, 0], [{ server_id: 'w3' }, 1]],
  }
}

test('updates: hosts with work waiting first, the clean one counted but not listed', async () => {
  fleetUpdates()
  const root = await mount(h(UpdatesPanel, { fleet: FLEET }))
  assert.equal(root.querySelector('.panel-summary').textContent, '10 pending')
  assert.equal(texts(root, '.panel-stats .panel-sub')[0], '1 of 6 up to date')
  assert.deepEqual(texts(root, '.host-row-name'), ['win-01', 'lin-01', 'lin-03', 'win-02', 'win-03'])
  assert.ok(!rowOf(root, 'lin-02'), 'an up-to-date host is the normal case, not a row')
})

test('updates: a Windows host names them worst first, five at a time', async () => {
  fleetUpdates()
  const root = await mount(h(UpdatesPanel, { fleet: FLEET }))
  const row = rowOf(root, 'win-01')
  assert.ok(row.classList.contains('host-row--pending'))
  assert.equal(row.querySelector('.host-row-addr').textContent, 'w1.lan:9100')
  assert.deepEqual(texts(row, '.finding-flags .finding-tag'), ['7 updates'])
  assert.equal(row.querySelector('.host-aside').textContent, 'checked 1h 0m ago')

  // Rated ones first, worst first; the rest by name so a refresh does not
  // reshuffle them. Microsoft's severity when it rated one, the category
  // otherwise - in the singular, since the chip labels one update; a
  // category this does not know, as sent.
  const items = () => Array.from(row.querySelectorAll('.finding-item:not(.finding-item--more)'))
  const read = (li) => [li.querySelector('.finding-tag--box')?.textContent ?? null, li.querySelector('.finding-title').textContent]
  assert.deepEqual(items().map(read), [
    ['critical', 'Update D'],
    ['important', 'Update F'],
    [null, 'Update A'],
    ['Something New', 'Update B'],
    ['Feature pack', 'Update C'],
  ])
  assert.ok(items()[0].querySelector('.finding-tag--crit'))
  assert.ok(items()[1].querySelector('.finding-tag--warn'))

  // The rest fold into a count, and unfold in place.
  const more = button(row, 'more waiting to install')
  assert.equal(more.textContent, '+2 more waiting to install')
  assert.equal(more.getAttribute('aria-expanded'), 'false')
  assert.equal(more.getAttribute('aria-controls'), row.querySelector('.finding-items').id)
  await click(more)
  assert.deepEqual(items().slice(5).map(read), [['Update rollup', 'Update E'], ['Driver', 'Update G']])
  assert.equal(more.textContent, 'Show fewer')
  assert.equal(more.getAttribute('aria-expanded'), 'true')
  await click(more)
  assert.equal(row.querySelectorAll('.finding-item:not(.finding-item--more)').length, 5)
})

test('updates: a Linux host says how many, how many are security fixes, and how to list them', async () => {
  fleetUpdates()
  const root = await mount(h(UpdatesPanel, { fleet: FLEET }))
  const row = rowOf(root, 'lin-01')
  assert.deepEqual(texts(row, '.finding-flags .finding-tag'), ['3 updates', '1 security', 'reboot required'])
  assert.match(row.querySelector('.finding-note').textContent, /3 updates pending — run sudo apt update on the host machine\./)
  assert.equal(row.querySelector('.host-aside').textContent, 'checked 2m ago')
})

test('updates: a host with no data says why as far as the metrics show, and no further', async () => {
  fleetUpdates()
  const root = await mount(h(UpdatesPanel, { fleet: FLEET }))
  const failing = rowOf(root, 'win-02')
  assert.ok(failing.classList.contains('host-row--unknown'))
  assert.equal(failing.querySelector('.finding-flags').textContent, 'collector failing')
  assert.match(failing.textContent, /windows_exporter_collector_success is 0/)
  assert.match(failing.textContent, /the error is in its log on that host/)
  assert.equal(failing.querySelector('.host-aside').textContent, 'never checked')

  const quiet = rowOf(root, 'win-03')
  assert.equal(quiet.querySelector('.finding-flags').textContent, 'not reporting')
  assert.match(quiet.textContent, /check succeeded, but it has published no update data\s+yet/)

  assert.match(rowOf(root, 'lin-03').textContent, /The agent asks apt or dnf once an hour/)
})

test('updates: a Windows host with no collector status at all', async () => {
  const root = await mount(h(UpdatesPanel, { fleet: [srv('w9', 'win-09', 'windows')] }))
  assert.match(root.textContent, /no check status either/)
  assert.equal(texts(root, '.panel-stats .panel-sub')[0], '1 host')
  assert.equal(root.querySelector('.panel-summary').textContent, 'all up to date')
})

test("updates: the grid's own order is kept when the panel follows it", async () => {
  fleetUpdates()
  const shown = [FLEET[5], FLEET[0], FLEET[1]]
  const root = await mount(h(UpdatesPanel, { fleet: FLEET, shown }))
  assert.deepEqual(texts(root, '.host-row-name'), ['lin-03', 'win-01', 'lin-01'])
})

test('updates: every other state of the panel as a whole', async () => {
  // Nothing in the fleet can answer.
  let root = await mount(h(UpdatesPanel, { fleet: [FLEET[6]] }))
  assert.equal(root.querySelector('.panel-empty').textContent, 'No hosts in the fleet report updates')
  assert.equal(root.querySelector('.panel-sub').textContent, 'Windows Update · apt/yum')
  assert.ok(!requests.some((r) => r.path === '/api/prom/batch'), 'and nothing is asked')

  // Everyone is up to date: one host, then several.
  answers = { counts: [[{ server_id: 'l1' }, 0], [{ server_id: 'l2' }, 0]], checked: [[{ server_id: 'l1' }, NOW], [{ server_id: 'l2' }, NOW]] }
  root = await mount(h(UpdatesPanel, { fleet: [FLEET[1]] }))
  assert.equal(root.querySelector('.panel-empty').textContent, 'The only host reporting updates is up to date.')
  root = await mount(h(UpdatesPanel, { fleet: [FLEET[1], FLEET[2]] }))
  assert.equal(root.querySelector('.panel-empty').textContent, 'All 2 hosts are up to date.')

  // The API failing.
  failWith = 500
  root = await mount(h(UpdatesPanel, { fleet: FLEET }))
  assert.equal(root.querySelector('.panel-error').textContent, 'HTTP 500')
})

test('updates: still asking is said as such, not as "not reporting"', async () => {
  let release
  hold = new Promise((r) => {
    release = r
  })
  const root = await mount(h(UpdatesPanel, { fleet: FLEET }))
  assert.equal(root.querySelector('.panel-empty').textContent, 'Checking update state…')
  release()
})

// --- Updates, one server -------------------------------------------------------

test("updates on a server's page: every named update, with the pair of counts", async () => {
  answers = {
    named: [
      [{ server_id: 'l1', title: 'KB1', category: 'Updates' }, 1],
      [{ server_id: 'l1', package: 'libssh-4', new_version: '0.10.6', current_version: '0.10.5' }, 1],
      [{ server_id: 'l1', id: '6f1c-guid' }, 1],
      [{ server_id: 'l1' }, 1],
    ],
    security: [[{ server_id: 'l1' }, 1]],
    reboot: [[{ server_id: 'l1' }, 1]],
    checked: [[{ server_id: 'l1' }, NOW - 300]],
  }
  const root = await mount(h(ServerUpdates, { server: srv('l1', 'lin-01', 'linux') }))
  assert.equal(root.querySelector('.panel-sub').textContent, 'checked 5m ago')
  assert.deepEqual(texts(root, '.finding-flags--detail .finding-tag'), ['4 updates', '1 security', 'reboot required'])
  // No cap on its own page, and a name for every row however little it has.
  assert.deepEqual(texts(root, '.finding-title'), ['6f1c-guid', 'KB1', 'libssh-4', 'Unnamed update'])
  const version = root.querySelector('.update-version')
  assert.equal(version.textContent, '0.10.6')
  assert.equal(version.title, '0.10.5 → 0.10.6')
  assert.ok(!root.querySelector('.finding-more-btn'))
})

test("updates on a server's page: counts only, nothing pending, never checked, failing", async () => {
  const linux = srv('l1', 'lin-01', 'linux')
  answers = { counts: [[{ server_id: 'l1' }, 12]], checked: [[{ server_id: 'l1' }, NOW - 60]] }
  let root = await mount(h(ServerUpdates, { server: linux }))
  assert.match(root.querySelector('.panel-empty').textContent, /12 updates pending — run sudo apt update on the host machine to list them\./)

  answers = { counts: [[{ server_id: 'l1' }, 0]], checked: [[{ server_id: 'l1' }, NOW - 60]] }
  root = await mount(h(ServerUpdates, { server: linux }))
  assert.equal(root.querySelector('.panel-empty').textContent, 'No updates pending')

  answers = { status: [[{ server_id: 'w2' }, 0]] }
  root = await mount(h(ServerUpdates, { server: srv('w2', 'win-02', 'windows') }))
  assert.equal(root.querySelector('.panel-sub').textContent, 'never checked')
  assert.match(root.querySelector('.panel-empty').textContent, /Windows Update check failing on this host/)

  failWith = 503
  root = await mount(h(ServerUpdates, { server: linux }))
  assert.equal(root.querySelector('.panel-error').textContent, 'HTTP 503')
})

test("updates on a server's page: a skeleton while the first answer is on its way", async () => {
  let release
  hold = new Promise((r) => {
    release = r
  })
  const root = await mount(h(ServerUpdates, { server: srv('l1', 'lin-01', 'linux') }))
  assert.equal(root.querySelector('.panel-sub').textContent, 'checking…')
  assert.ok(root.querySelector('.skeleton, [class*="skeleton"]'))
  release()
})

// --- Services, the fleet -------------------------------------------------------

function fleetServices() {
  const unit = (i) => [{ server_id: 'l1', name: `unit-${i}.service`, type: 'service' }, 1]
  answers = {
    failing: [
      [{ server_id: 'w1', name: 'MSSQLSERVER', display_name: 'SQL Server (MSSQLSERVER)' }, 1],
      [{ server_id: 'w1', name: 'Spooler' }, 1],
      ...Array.from({ length: 7 }, (_, i) => unit(i)),
    ],
    watched: [[{ server_id: 'w1' }, 120], [{ server_id: 'l1' }, 300], [{ server_id: 'l2' }, 50]],
  }
}

test('services: the hosts with something not running, worst first, and the ones not reporting', async () => {
  fleetServices()
  const fleet = [FLEET[0], FLEET[1], FLEET[2], FLEET[3], FLEET[5], FLEET[6]]
  const root = await mount(h(ServicesPanel, { fleet }))
  assert.equal(root.querySelector('.panel-summary').textContent, '9 not running')
  assert.equal(texts(root, '.panel-stats .panel-sub')[0], '1 of 5 all running')
  assert.deepEqual(texts(root, '.host-row-name'), ['lin-01', 'win-01', 'lin-03', 'win-02'])

  const win = rowOf(root, 'win-01')
  assert.equal(win.querySelector('.host-chip').textContent, '2 not running')
  assert.ok(win.querySelector('.host-chip--pending'))
  assert.equal(win.querySelector('.host-aside').textContent, 'of 120 auto-start services')
  // The friendlier name, with the short one in the tooltip.
  const sql = win.querySelector('.finding-title')
  assert.equal(sql.textContent, 'SQL Server (MSSQLSERVER)')
  assert.equal(sql.title, 'MSSQLSERVER')

  const lin = rowOf(root, 'lin-01')
  assert.equal(lin.querySelector('.host-aside').textContent, 'of 300 systemd units')
  assert.equal(texts(lin, '.finding-item:not(.finding-item--more) .finding-tag')[0], 'service')
  const more = button(lin, 'more not running')
  assert.equal(more.textContent, '+2 more not running')
  await click(more)
  assert.equal(lin.querySelectorAll('.finding-item:not(.finding-item--more)').length, 7)

  const silentWin = rowOf(root, 'win-02')
  assert.equal(silentWin.querySelector('.host-chip').textContent, 'not reporting')
  assert.ok(silentWin.classList.contains('host-row--unknown'))
  assert.match(silentWin.textContent, /the agent publishes it on every scrape/)
  assert.match(rowOf(root, 'lin-03').textContent, /the agent reads systemd on every scrape/)
  // The note column is there even when empty, so the chips line up.
  assert.equal(silentWin.querySelector('.host-aside').textContent, '')
})

test('services: every other state of the panel as a whole', async () => {
  let root = await mount(h(ServicesPanel, { fleet: [FLEET[6]] }))
  assert.equal(root.querySelector('.panel-empty').textContent, 'No hosts in the fleet report services')
  assert.equal(root.querySelector('.panel-sub').textContent, 'service · systemd collectors')

  answers = { watched: [[{ server_id: 'l1' }, 10], [{ server_id: 'l2' }, 20]] }
  root = await mount(h(ServicesPanel, { fleet: [FLEET[1], FLEET[2]] }))
  assert.equal(root.querySelector('.panel-summary').textContent, 'all running')
  assert.equal(root.querySelector('.panel-empty').textContent, 'Everything that should be running is running on all 2 hosts.')

  // A host where all runs, drawn in the grid's order: its chip says so.
  fleetServices()
  root = await mount(h(ServicesPanel, { fleet: FLEET, shown: [FLEET[3], FLEET[0]] }))
  assert.deepEqual(texts(root, '.host-row-name'), ['win-02', 'win-01'])

  failWith = 500
  root = await mount(h(ServicesPanel, { fleet: FLEET }))
  assert.equal(root.querySelector('.panel-error').textContent, 'HTTP 500')
})

test('services: still asking is said as such', async () => {
  let release
  hold = new Promise((r) => {
    release = r
  })
  const root = await mount(h(ServicesPanel, { fleet: FLEET }))
  assert.equal(root.querySelector('.panel-empty').textContent, 'Checking services…')
  release()
})

// --- Services, one server ------------------------------------------------------

test("services on a Windows server's page: what is down first, then everything running, sortable", async () => {
  answers = {
    failing: [[{ server_id: 'w1', name: 'Spooler', display_name: 'Print Spooler' }, 1]],
    watched: [[{ server_id: 'w1' }, 80]],
    running: [
      [{ server_id: 'w1', name: 'WinDefend', display_name: 'Defender' }, 1],
      [{ server_id: 'w1', name: 'Dnscache', display_name: 'DNS Client' }, 1],
      [{ server_id: 'w1', name: 'W32Time' }, 1],
    ],
    cpu: [[{ server_id: 'w1', name: 'WinDefend' }, 12], [{ server_id: 'w1', name: 'Dnscache' }, 0.4]],
    memory: [[{ server_id: 'w1', name: 'WinDefend' }, 200 * 2 ** 20], [{ server_id: 'w1', name: 'W32Time' }, 4 * 2 ** 20]],
  }
  const root = await mount(h(ServerServices, { server: srv('w1', 'win-01', 'windows') }))
  assert.equal(root.querySelector('.panel-title span').textContent, 'Services')
  assert.equal(root.querySelector('.panel-sub').textContent, '3 running')
  const down = root.querySelector('.finding-items:not(.service-usage) .finding-item')
  assert.equal(down.textContent, 'Print Spoolernot running')

  const names = () => texts(root, '.service-usage .finding-item:not(.service-head) .finding-title')
  // CPU, busiest first; a service with no reading goes last, not first.
  assert.deepEqual(names(), ['Defender', 'DNS Client', 'W32Time'])
  const cells = Array.from(root.querySelectorAll('.service-usage .finding-item:not(.service-head)')).map((li) =>
    texts(li, '.service-metric')
  )
  assert.equal(cells[0][1], '200.0 MB')
  assert.equal(cells[2][0], '—', 'a missing figure keeps its cell, so the columns stay put')
  assert.ok(root.querySelector('.service-metric--busy'))

  const cpu = button(root, 'CPU')
  assert.equal(cpu.getAttribute('aria-label'), 'CPU, sorted descending. Click to reverse.')
  await click(button(root, 'Name'))
  assert.deepEqual(names(), ['Defender', 'DNS Client', 'W32Time'].sort((a, b) => a.localeCompare(b)))
  assert.equal(button(root, 'Name').getAttribute('aria-label'), 'Name, sorted ascending. Click to reverse.')
  await click(button(root, 'Name'))
  assert.deepEqual(names(), ['W32Time', 'DNS Client', 'Defender'])
  await click(button(root, 'RAM'))
  assert.deepEqual(names(), ['Defender', 'W32Time', 'DNS Client'])
  assert.equal(button(root, 'CPU').getAttribute('aria-label'), 'Sort by CPU')

  assert.match(root.querySelector('p.finding-note').textContent, /svchost/)
})

test("services on a Linux server's page: process groups with their counts", async () => {
  answers = {
    watched: [[{ server_id: 'l1' }, 200]],
    running: [[{ server_id: 'l1', groupname: 'chrome' }, 20], [{ server_id: 'l1', groupname: 'sshd' }, 1]],
    cpu: [[{ server_id: 'l1', groupname: 'chrome' }, 30]],
  }
  const root = await mount(h(ServerServices, { server: srv('l1', 'lin-01', 'linux') }))
  assert.equal(root.querySelector('.panel-title span').textContent, 'Processes')
  assert.deepEqual(texts(root, '.service-name .finding-tag'), ['×20'], 'one process is not worth a count')
  assert.match(root.querySelector('p.finding-note').textContent, /CPU is share of one core\. Processes/)
})

test("services on a server's page: unit state only, nothing at all, and the notes that say why", async () => {
  const linux = srv('l1', 'lin-01', 'linux')
  // systemd units, but no process groups: named for what they are.
  answers = { running: [[{ server_id: 'l1', name: 'nginx.service', type: 'service' }, 1]] }
  let root = await mount(h(ServerServices, { server: linux }))
  assert.equal(texts(root, '.service-name .finding-tag')[0], 'service')
  assert.match(root.querySelector('p.finding-note').textContent, /Unit state only — per-unit CPU and memory need unidash-agent\./)
  assert.ok(!root.querySelector('.service-head'), 'no columns to head')

  answers = { watched: [[{ server_id: 'l1' }, 90]] }
  root = await mount(h(ServerServices, { server: linux }))
  assert.equal(root.querySelector('.panel-sub').textContent, '90 systemd units')
  assert.equal(root.querySelector('.panel-empty').textContent, 'No process data — is unidash-agent up to date?')

  answers = { watched: [[{ server_id: 'w1' }, 90]] }
  root = await mount(h(ServerServices, { server: srv('w1', 'win-01', 'windows') }))
  assert.equal(root.querySelector('.panel-empty').textContent, 'Everything that should be running is running')

  answers = {}
  root = await mount(h(ServerServices, { server: srv('w1', 'win-01', 'windows') }))
  assert.equal(root.querySelector('.panel-sub').textContent, 'not reporting')
  assert.equal(root.querySelector('.panel-empty').textContent, 'No service data — is the service collector enabled?')
  root = await mount(h(ServerServices, { server: linux }))
  assert.equal(root.querySelector('.panel-empty').textContent, 'No unit data from the agent')

  failWith = 500
  root = await mount(h(ServerServices, { server: linux }))
  assert.equal(root.querySelector('.panel-error').textContent, 'HTTP 500')
})

test("services on a server's page: a skeleton while the first answer is on its way", async () => {
  let release
  hold = new Promise((r) => {
    release = r
  })
  const root = await mount(h(ServerServices, { server: srv('l1', 'lin-01', 'linux') }))
  assert.equal(root.querySelector('.panel-sub').textContent, 'checking…')
  release()
})

// --- Inactive machines, in both panels -------------------------------------------

test('updates: an inactive host says so and goes under every active one, the grid\'s order kept', async () => {
  fleetUpdates()
  // lin-03 first in the grid's order - a status sort puts an inactive "down"
  // machine there once the grid is grouped - and switched off.
  const spare = { ...FLEET[5], state: 'inactive', status: 'down' }
  const shown = [spare, FLEET[0], FLEET[1]]
  const root = await mount(h(UpdatesPanel, { fleet: FLEET, shown }))
  assert.deepEqual(texts(root, '.host-row-name'), ['win-01', 'lin-01', 'lin-03'])
  // The card's own chip, beside the name, on that row alone.
  assert.deepEqual(texts(root, '.host-row-head .status-parked'), ['Inactive'])
  const chip = rowOf(root, 'lin-03').querySelector('.server-status.status-parked')
  assert.ok(chip.querySelector('.status-dot.dot-parked'))
  assert.equal(chip.title, 'Scrape status: Unreachable')
})

test('services: an inactive host goes under the active ones in the worst-first order as well', async () => {
  fleetServices()
  // lin-01 has the most not running, and would lead the list.
  const fleet = [FLEET[0], { ...FLEET[1], state: 'inactive' }, FLEET[2], FLEET[3], FLEET[5]]
  const root = await mount(h(ServicesPanel, { fleet }))
  assert.deepEqual(texts(root, '.host-row-name'), ['win-01', 'lin-03', 'win-02', 'lin-01'])
  assert.deepEqual(texts(root, '.status-parked'), ['Inactive'])
  assert.ok(rowOf(root, 'lin-01').querySelector('.status-parked'))
  // Still listed, but not counted: its seven units are out of the headline,
  // and it is out of the hosts that headline is about.
  assert.equal(root.querySelector('.panel-summary').textContent, '2 not running')
  assert.equal(texts(root, '.panel-stats .panel-sub')[0], '1 of 4 all running')
})

test('updates: an inactive host with updates waiting is listed, last, and left out of the counts', async () => {
  fleetUpdates()
  // lin-01: three pending and a reboot due, on a machine switched off.
  const fleet = FLEET.map((s) => (s.id === 'l1' ? { ...s, state: 'inactive' } : s))
  const root = await mount(h(UpdatesPanel, { fleet }))
  assert.deepEqual(texts(root, '.host-row-name'), ['win-01', 'lin-03', 'win-02', 'win-03', 'lin-01'])
  assert.ok(rowOf(root, 'lin-01').querySelector('.status-parked'))
  // 10 with it; the up-to-date host is one of the five active ones.
  assert.equal(root.querySelector('.panel-summary').textContent, '7 pending')
  assert.equal(texts(root, '.panel-stats .panel-sub')[0], '1 of 5 up to date')
})
