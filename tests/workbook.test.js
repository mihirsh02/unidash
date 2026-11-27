// Export data (lib/workbook.js): the sheets a report becomes, from a report
// shaped like the owner's laptop - no network. The bytes themselves are the
// writer's business (tests/xlsx.test.js); here, what the sheets SAY.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { auditFileName, auditSheets, localDate, utcOffset, workbookFileName, workbookSheets } from '../src/lib/workbook.js'
import { buildWorkbook } from '../src/lib/xlsx.js'

const T = Date.UTC(2026, 8, 26, 8, 30, 0)
const GB = 1024 ** 3

const report = (over = {}) => ({
  server: {
    id: 's1',
    name: 'mihir',
    os: 'windows',
    status: 'up',
    state: 'active',
    domain: 'it',
    instance: '192.168.1.3:9182',
    addresses: ['192.168.1.2', '192.168.1.3'],
    address_seen: { '192.168.1.3': '2026-09-26T08:00:00Z' },
    port: 9182,
    lastSeen: T / 1000,
  },
  os: 'windows',
  exporter: 'Windows Exporter',
  servicesLabel: 'auto-start services',
  usageKey: 'name',
  generatedAt: T,
  at: T,
  live: true,
  rangeMinutes: 60,
  readings: [
    { key: 'uptime', label: 'Uptime', unit: 'seconds', value: 120000, at: T },
    { key: 'cpu', label: 'CPU in use', unit: '%', value: 37.24, at: T },
    { key: 'memory', label: 'Memory in use', unit: '%', value: 94.2, at: T },
    { key: 'disk', label: 'Fullest disk in use', unit: '%', value: 73.0, at: T },
    { key: 'memoryTotal', label: 'Memory installed', unit: 'bytes', value: 15.7 * GB, at: T },
  ],
  specs: [
    { label: 'Address', value: '192.168.1.3:9182' },
    { label: 'Runs on', value: 'Own hardware', platform: null },
  ],
  machine: [['manufacturer', 'Dell Inc.'], ['model', 'Latitude 3520']],
  partitions: [
    { name: 'C:', label: '', fs: 'NTFS', disk: 'KIOXIA', media: 'SSD', size: 237.4 * GB, used: 173.3 * GB, free: 64.1 * GB, percent: 73, system: false },
    { name: 'HarddiskVolume2', label: '', fs: 'FAT32', disk: 'KIOXIA', media: 'SSD', size: 0.2 * GB, used: null, free: null, percent: null, system: true },
  ],
  temperatures: [{ kind: 'cpu', sensor: 'CPU Package', value: 57 }],
  failing: ['AppXSvc', 'TrustedInstaller'],
  watched: 77,
  running: [{ name: 'windows_exporter', display: 'windows_exporter', cpu: 6.3, memory: 57 * 1024 * 1024, processes: null }],
  updates: [{ title: 'Dell Inc. - Monitor - 1.0.0.0', version: '', source: 'Driver', security: false }],
  updatesTracked: true,
  reboot: 0,
  checkedAt: T - 3600_000,
  alerts: [{ name: 'HighMemoryWindows', severity: 'warning', state: 'active', startsAt: T - 180_000, summary: 'mihir memory at 94%', value: '94%', threshold: '80%' }],
  targets: [{ labels: { instance: '192.168.1.3:9182', job: 'unidash', server_id: 's1' }, health: 'up', lastScrape: '2026-09-26T08:29:50Z', lastError: '' }],
  history: {
    start: T - 3600_000,
    end: T,
    step: 15,
    charts: [
      { title: 'CPU utilization', unit: 'percent', series: [{ name: 'CPU utilization', points: [{ t: T - 30_000, v: 30 }, { t: T, v: 37.2 }] }] },
      {
        title: 'Disk utilization',
        unit: 'percent',
        series: [
          { name: 'mihir · C:', points: [{ t: T, v: 73 }] },
          { name: 'mihir · D:', points: [{ t: T - 30_000, v: 18 }] },
        ],
      },
    ],
  },
  ...over,
})

const cellsOf = (row) => (Array.isArray(row) ? row : row.cells)
const text = (sheet) => sheet.rows.flatMap(cellsOf).map((c) => (c && typeof c === 'object' && !(c instanceof Date) ? c.v : c))
const sheet = (sheets, name) => sheets.find((s) => s.name === name)

test('one sheet per part of the page, in page order', () => {
  const sheets = workbookSheets(report())
  assert.deepEqual(sheets.map((s) => s.name), [
    'Overview', 'Specifications', 'Partitions', 'Readings', 'Temperatures', 'Services', 'Updates', 'Alerts', 'Addresses', 'Databases', 'Charts', 'Availability',
  ])
  for (const s of sheets) assert.match(s.tabColor, /^[0-9A-F]{6}$/)
})

test('the Overview carries the stat cards with the page\'s colours and a link back', () => {
  const sheets = workbookSheets(report(), { link: 'https://unidash.example/#/server/s1' })
  const ov = sheet(sheets, 'Overview')
  const values = text(ov)
  assert.equal(values[0], 'mihir')
  assert.ok(values.includes('Open this server in UniDash'))
  const link = ov.rows.flatMap(cellsOf).find((c) => c?.link)
  assert.equal(link.link, 'https://unidash.example/#/server/s1')
  // Memory at 94.2% against the 80/95 limits is a warning, coloured as one.
  const memRow = ov.rows.map(cellsOf).find((r) => r[0]?.v === 'Memory now')
  assert.equal(memRow[1].v, 94.2)
  assert.equal(memRow[1].style.numFmt, '0.0"%"')
  assert.equal(memRow[2].v, 'Warning')
  assert.equal(memRow[2].style.fill, 'FEF3C7')
})

test('partitions are numbers in GB with a total, a fill bar and a filter', () => {
  const p = sheet(workbookSheets(report()), 'Partitions')
  const c = p.rows.map(cellsOf).find((r) => r[0]?.v === 'C:')
  assert.ok(Math.abs(c[5].v - 237.4) < 1e-9)
  assert.equal(c[5].style.numFmt, '#,##0.00" GB"')
  assert.equal(c[8].v, 73)
  // Unknown usage is an empty cell, never 0%.
  const efi = p.rows.map(cellsOf).find((r) => r[0]?.v === 'HarddiskVolume2')
  assert.equal(efi[8].v, null)
  const total = p.rows.map(cellsOf).find((r) => r[0]?.v === 'Total')
  assert.match(total[5].formula, /^SUM\(F\d+:F\d+\)$/)
  assert.equal(p.dataBars.length, 1)
  assert.match(p.autoFilter, /^A\d+:J\d+$/)
})

test('swap in the partitions sheet is listed but kept out of the total', () => {
  const swapped = report()
  swapped.partitions = [...swapped.partitions, { name: 'Swap', label: '', fs: '', disk: '', media: 'memory', size: 16 * GB, used: 6 * GB, free: 10 * GB, percent: 37.5, system: false, swap: true }]
  const p = sheet(workbookSheets(swapped), 'Partitions')
  const total = p.rows.map(cellsOf).find((r) => r[0]?.v === 'Total')
  assert.ok(Math.abs(total[5].v - 237.6) < 1e-9, 'C: plus the EFI partition, no swap')
  assert.equal(total[5].formula, undefined)
  const swap = p.rows.map(cellsOf).find((r) => r[0]?.v === 'Swap')
  assert.equal(swap[9].v, 'Swap')
})

test('services name what is not running before what is', () => {
  const values = text(sheet(workbookSheets(report()), 'Services'))
  assert.ok(values.indexOf('AppXSvc') < values.indexOf('windows_exporter'))
  assert.ok(values.some((v) => typeof v === 'string' && /of 77 auto-start services/.test(v)))
})

test('the charts become one column per line, rows aligned on time', () => {
  const ch = sheet(workbookSheets(report()), 'Charts')
  const head = ch.rows.map(cellsOf).find((r) => r[0]?.v === 'Time')
  assert.deepEqual(head.map((c) => c.v), ['Time', 'CPU utilization (%)', 'mihir · C: (%)', 'mihir · D: (%)'])
  const data = ch.rows.map(cellsOf).slice(ch.rows.map(cellsOf).indexOf(head) + 1)
  assert.equal(data.length, 2)
  // D: only reported at the first time, C: only at the second.
  assert.deepEqual(data.map((r) => r.slice(1).map((c) => c.v)), [[30, null, 18], [37.2, 73, null]])
  assert.ok(data[0][0].v instanceof Date)
  assert.equal(ch.freeze.cols, 1)
})

test('a host that is down says its readings are the last known ones', () => {
  const values = text(sheet(workbookSheets(report({ live: false })), 'Overview'))
  assert.ok(values.some((v) => typeof v === 'string' && v.startsWith('Last known readings')))
})

test('alerts that could not be collected say so, not "nothing firing"', () => {
  const values = text(sheet(workbookSheets(report({ alerts: null })), 'Alerts'))
  assert.ok(values.includes('Not collected: Prometheus did not answer.'))
})

test('times are the local wall clock, and the offset is named', () => {
  const d = localDate(T)
  assert.equal(d.getTime(), T - new Date(T).getTimezoneOffset() * 60_000)
  assert.match(utcOffset(T), /^UTC[+-]\d{2}:\d{2}$/)
  assert.match(workbookFileName({ name: 'web 01/a' }, T), /^unidash-web-01-a-\d{4}-\d{2}-\d{2}-\d{4}\.xlsx$/)
})

test('the writer takes every sheet as laid out', () => {
  const bytes = buildWorkbook({ sheets: workbookSheets(report(), { link: 'https://unidash.example/#/server/s1' }), title: 'UniDash · mihir' })
  assert.ok(bytes instanceof Uint8Array)
  // A ZIP: local file header signature.
  assert.deepEqual([...bytes.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04])
})

test('the alert history is its own sheet after Alerts, and the Overview counts it', () => {
  const alertHistory = {
    days: 30,
    step: 7200,
    episodes: [
      { alertname: 'ServerDown', severity: 'critical', from: T - 3600_000, to: null, duration: 3600, firing: true },
      { alertname: 'HighMemoryWindows', severity: 'warning', from: T - 86400_000, to: T - 80000_000, duration: 6400, firing: false },
    ],
  }
  const sheets = workbookSheets(report({ alertHistory }))
  const names = sheets.map((s) => s.name)
  assert.equal(names[names.indexOf('Alerts') + 1], 'Alert history')
  const values = text(sheet(sheets, 'Alert history'))
  assert.ok(values.includes('ServerDown'))
  assert.ok(values.includes('CRITICAL'))
  assert.ok(values.includes('Yes'), 'the one still firing is marked')
  assert.ok(values.includes('1h 46m'))
  const overview = sheet(sheets, 'Overview').rows.map(cellsOf)
  const count = overview.find((r) => r[0]?.v === 'Alert episodes, 30 days')
  assert.equal(count[1].v, 2)
  assert.ok(text(sheet(sheets, 'Overview')).includes('2 episodes in the last 30 days'))
})

test('an alert history Prometheus would not give says so', () => {
  const values = text(sheet(workbookSheets(report({ alertHistory: null })), 'Alert history'))
  assert.ok(values.includes('Not collected: Prometheus did not answer.'))
})

// --- The audit log's export ---------------------------------------------------

const AUDIT = [
  { id: 2, at: '2026-09-26T08:30:00+00:00', actor: 'alice', action: 'user.created', subject: 'carol', detail: { role: 'viewer', domains: ['prod'] } },
  { id: 1, at: '2026-09-25T08:30:00+00:00', actor: null, action: 'login.failed', subject: 'mallory', detail: {} },
]

test('the audit export is one sheet: a row per entry under a frozen, filtered header', () => {
  const [s] = auditSheets(AUDIT, { generatedAt: T, filters: { range: '7d', actor: 'alice' } })
  assert.equal(s.name, 'Audit log')
  const values = text(s)
  assert.ok(values.includes('UniDash audit log'))
  assert.ok(values.some((v) => typeof v === 'string' && v.startsWith('Last 7 days · actor alice · generated')))
  assert.ok(values.includes('2 entries, newest first. Times are local (' + utcOffset(T) + ').'))
  const head = s.rows.findIndex((r) => cellsOf(r)[0]?.v === 'When') + 1
  assert.deepEqual(cellsOf(s.rows[head - 1]).map((c) => c.v), ['When', 'Who', 'Action', 'Subject', 'Detail'])
  const first = cellsOf(s.rows[head]).map((c) => c.v)
  assert.equal(first[0].getTime(), localDate(Date.parse(AUDIT[0].at)).getTime())
  assert.deepEqual(first.slice(1), ['alice', 'user.created', 'carol', 'role: Viewer · domains: prod'])
  assert.deepEqual(cellsOf(s.rows[head + 1]).map((c) => c.v).slice(1), ['', 'login.failed', 'mallory', ''])
  assert.deepEqual(s.freeze, { rows: head, cols: 0 })
  assert.equal(s.autoFilter, `A${head}:E${head + 2}`)
  assert.match(auditFileName(T), /^unidash-audit-\d{4}-\d{2}-\d{2}-\d{4}\.xlsx$/)
  assert.ok(buildWorkbook({ sheets: [s] }) instanceof Uint8Array)
})

test('an audit export cut short says how many there were', () => {
  const values = text(auditSheets(AUDIT, { generatedAt: T, total: 9000 })[0])
  assert.ok(values.some((v) => typeof v === 'string' && v.startsWith('2 of the 9000 entries selected')))
  const empty = text(auditSheets([], { generatedAt: T })[0])
  assert.ok(empty.includes('No entries match these filters.'))
})

// A network device: its ports get a sheet, and the sheets about parts a switch
// does not have are left out, as the page leaves out their panels.
const device = () =>
  report({
    server: { ...report().server, id: 'sw1', name: 'core-sw1', os: 'network', instance: '10.0.0.9:161', addresses: ['10.0.0.9'], address_seen: {} },
    os: 'network',
    exporter: 'SNMP Exporter',
    sheets: ['Interfaces'],
    partitions: [],
    temperatures: [],
    failing: [],
    running: [],
    updates: [],
    updatesTracked: false,
    interfaces: [
      { index: '3', name: 'Gi0/3', alias: '', type: 'ethernetCsmacd', virtual: false, oper: 'down', admin: 'enabled', operCode: 2, adminCode: 1, speed: 1e9, in: 0, out: 0, errors: 42, discards: null, problem: true },
      { index: '1', name: 'Gi0/1', alias: 'uplink', type: 'ethernetCsmacd', virtual: false, oper: 'up', admin: 'enabled', operCode: 1, adminCode: 1, speed: 1e9, in: 9.4e8, out: 1e8, errors: 0, discards: 7, problem: false },
    ],
  })

test('a network device gets an Interfaces sheet and none about disks, sensors, services or updates', () => {
  const sheets = workbookSheets(device())
  assert.deepEqual(sheets.map((s) => s.name), ['Overview', 'Specifications', 'Interfaces', 'Readings', 'Alerts', 'Addresses', 'Charts', 'Availability'])
  const contents = text(sheet(sheets, 'Overview'))
  assert.ok(contents.includes('2 interfaces: 1 up, 1 down'))
  assert.ok(!contents.includes('Partitions'))
})

test('the Interfaces sheet lists ports in the page order, in Mb/s, the lost link in red', () => {
  const ifs = sheet(workbookSheets(device()), 'Interfaces')
  const rows = ifs.rows.map(cellsOf)
  const gi3 = rows.find((r) => r[0]?.v === 'Gi0/3')
  const gi1 = rows.find((r) => r[0]?.v === 'Gi0/1')
  assert.ok(rows.indexOf(gi3) < rows.indexOf(gi1))
  assert.equal(gi3[3].v, 'down')
  assert.equal(gi3[3].style.fill, 'FEE2E2')
  assert.equal(gi3[8].v, 42)
  assert.equal(gi1[1].v, 'uplink')
  assert.equal(gi1[5].v, 1000)
  assert.equal(gi1[6].v, 940)
  assert.equal(gi1[6].style.numFmt, '#,##0.0" Mb/s"')
  assert.match(ifs.autoFilter, /^A\d+:J\d+$/)
})

test('a server report carries no Interfaces sheet', () => {
  const names = workbookSheets(report({ sheets: ['Partitions', 'Temperatures', 'Services', 'Updates'] })).map((s) => s.name)
  assert.ok(!names.includes('Interfaces'))
  assert.deepEqual(names, workbookSheets(report()).map((s) => s.name))
})

test('the Databases sheet is the panel as a table, numbers as numbers', () => {
  const databases = [
    {
      engine: 'postgres', name: 'orders', label: 'PostgreSQL · orders',
      status: { state: 'up', text: 'up', tone: 'ok' },
      reading: { up: 1, version: '17.2.0', connections: 42, maxConnections: 100, cacheHit: 0.9934, replica: 1, lag: 12.4, size: 3.5 * GB, deadlocks: 2, longest: 75.2, lockWaits: 0 },
    },
    {
      engine: 'mssql', name: null, label: 'SQL Server',
      status: { state: 'unknown', text: 'no readings yet', tone: 'none' },
      reading: {},
    },
  ]
  const db = sheet(workbookSheets(report({ databases })), 'Databases')
  const rows = db.rows.map(cellsOf)
  const pg = rows.find((r) => r[0]?.v === 'PostgreSQL · orders')
  assert.deepEqual(pg.slice(1, 9).map((c) => c.v), ['PostgreSQL', 'up', '17.2.0', 42, 100, 99.3, 'Replica', 12])
  assert.equal(pg[2].style.fill, 'DCFCE7', 'up is coloured as the page colours it')
  assert.ok(Math.abs(pg[9].v - 3.5) < 1e-9)
  assert.equal(pg[9].style.numFmt, '#,##0.00" GB"')
  const ms = rows.find((r) => r[0]?.v === 'SQL Server')
  // What the engine does not report is an empty cell, never a zero.
  assert.deepEqual(ms.slice(4).map((c) => c.v), [null, null, null, '', null, null, null, null, null])
  assert.ok(text(sheet(workbookSheets(report({ databases })), 'Overview')).includes('2 databases'))
})

test('a machine with no databases says so on the sheet', () => {
  const values = text(sheet(workbookSheets(report({ databases: [] })), 'Databases'))
  assert.ok(values.includes('This machine lists no databases.'))
  assert.ok(text(sheet(workbookSheets(report()), 'Overview')).includes('None listed'))
})

test('an Activity sheet when the export could read it: a session block, then its steps', () => {
  const at = (m) => `2026-10-29T0${m}:00:00Z`
  const activity = [
    { id: 1, at: at(1), kind: 'login', user: 'ann', source: '10.0.0.9', method: 'ssh', session: 's', detail: null },
    { id: 2, at: at(2), kind: 'command', user: 'ann', source: '10.0.0.9', method: 'ssh', session: 's', detail: 'df -h' },
    { id: 3, at: at(3), kind: 'logout', user: 'ann', source: '10.0.0.9', method: 'ssh', session: 's', detail: null },
  ]
  const sheets = workbookSheets({ ...report(), activity })
  const a = sheet(sheets, 'Activity')
  assert.ok(a, 'present when the account may see activity')
  const text = JSON.stringify(a)
  assert.match(text, /ann · from 10\.0\.0\.9 · ssh/)
  assert.match(text, /1 commands · 0 elevations/)
  assert.match(text, /df -h/)
  assert.equal(sheet(workbookSheets(report()), 'Activity'), undefined, 'no sheet for anyone else')
})
