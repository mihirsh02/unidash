// ---------------------------------------------------------------------------
// A network device's interfaces, as rows
// ---------------------------------------------------------------------------
// The Interfaces panel (components/InterfacesPanel.jsx) draws these and the
// workbook export (lib/workbook.js) writes them, from the same batch of
// instant queries - the network dialect's interface* roles in metrics.js -
// so the two cannot disagree about which port is down.
// ---------------------------------------------------------------------------

import { VIRTUAL_IFTYPES } from '../metrics.js'

export { formatBits } from './format.js'

/** IF-MIB's ifOperStatus values. */
const OPER_STATUS = {
  1: 'up',
  2: 'down',
  3: 'testing',
  4: 'unknown',
  5: 'dormant',
  6: 'not present',
  7: 'lower layer down',
}

/** IF-MIB's ifAdminStatus values. */
const ADMIN_STATUS = { 1: 'enabled', 2: 'disabled', 3: 'testing' }

/** The interface kinds that are not a port (metrics.js VIRTUAL_IFTYPES). */
const VIRTUAL = new RegExp(`^(?:${VIRTUAL_IFTYPES})$`)

/** Each fact the panel asks for, and the network dialect role that answers it. */
export const INTERFACE_ROLES = {
  oper: 'interfaces',
  admin: 'interfaceAdmin',
  speed: 'interfaceSpeed',
  type: 'interfaceType',
  in: 'interfaceIn',
  out: 'interfaceOut',
  errors: 'interfaceErrors',
  discards: 'interfaceDiscards',
}

const finite = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null)

/**
 * One row per interface: `{ index, name, alias, descr, type, virtual, oper,
 * admin, operCode, adminCode, speed, in, out, errors, discards, problem }`.
 * Speeds and rates are bits a second; errors and discards are counts over the
 * page's range. A figure the device did not report is null, never 0.
 *
 * Ordered for reading: an enabled interface with no link first (`problem`) -
 * the only row that is news - then by traffic, busiest first, then by name.
 * Disabled and idle ports sink to the bottom by that rule alone.
 *
 * @param rowsOf (key of INTERFACE_ROLES) -> [{ metric, value }]
 */
export function interfaceRows(rowsOf) {
  const byIndex = new Map()
  const at = (metric) => {
    const index = metric?.ifIndex
    if (index == null || index === '') return null
    let row = byIndex.get(index)
    if (!row) {
      row = { index, name: '', alias: '', descr: '', type: '', operCode: null, adminCode: null, speed: null, in: null, out: null, errors: null, discards: null }
      byIndex.set(index, row)
    }
    // Every series carries the names; whichever arrives first fills them.
    row.name ||= metric.ifName || ''
    row.alias ||= metric.ifAlias || ''
    row.descr ||= metric.ifDescr || ''
    return row
  }

  for (const r of rowsOf('oper')) {
    const row = at(r.metric)
    if (row) row.operCode = finite(r.value)
  }
  for (const r of rowsOf('admin')) {
    const row = at(r.metric)
    if (row) row.adminCode = finite(r.value)
  }
  for (const r of rowsOf('type')) {
    const row = at(r.metric)
    if (row) row.type = r.metric.ifType || ''
  }
  for (const [key, scale] of [['speed', 1e6], ['in', 1], ['out', 1], ['errors', 1], ['discards', 1]]) {
    for (const r of rowsOf(key)) {
      const row = at(r.metric)
      const v = finite(r.value)
      // A speed of 0 is "the device does not say", not a link of no width.
      if (row) row[key] = v == null ? null : key === 'speed' && v === 0 ? null : v * scale
    }
  }

  const rows = [...byIndex.values()].map((row) => {
    const oper = OPER_STATUS[row.operCode] ?? (row.operCode == null ? 'unknown' : `status ${row.operCode}`)
    const admin = ADMIN_STATUS[row.adminCode] ?? (row.adminCode == null ? null : `status ${row.adminCode}`)
    return {
      ...row,
      name: row.name || row.descr || `#${row.index}`,
      virtual: VIRTUAL.test(row.type),
      oper,
      admin,
      // Enabled and not up. dormant is a state a device chooses (a dial-on-
      // demand link waiting for traffic), so it is not a problem.
      problem: row.adminCode === 1 && row.operCode != null && row.operCode !== 1 && row.operCode !== 5,
    }
  })

  const traffic = (r) => (r.in ?? 0) + (r.out ?? 0)
  return rows.sort(
    (a, b) =>
      Number(b.problem) - Number(a.problem) ||
      traffic(b) - traffic(a) ||
      a.name.localeCompare(b.name, undefined, { numeric: true })
  )
}

/**
 * "24 up, 2 down": ports only, as the fleet card counts them. `down` is
 * enabled and not up, `disabled` switched off, `virtual` the rest.
 */
export function interfaceSummary(rows) {
  const out = { up: 0, down: 0, disabled: 0, virtual: 0 }
  for (const r of rows) {
    if (r.virtual) out.virtual += 1
    else if (r.adminCode === 2) out.disabled += 1
    else if (r.operCode === 1) out.up += 1
    else if (r.adminCode === 1) out.down += 1
  }
  return out
}

/** The summary as a phrase: "24 up, 2 down, 4 disabled". */
export function summaryText({ up, down, disabled }) {
  return [`${up} up`, `${down} down`, ...(disabled ? [`${disabled} disabled`] : [])].join(', ')
}

/** The busiest `n` ports right now, for the traffic chart: their ifIndex values. */
export function busiestInterfaces(rows, n = 5) {
  return rows
    .filter((r) => !r.virtual && (r.in ?? 0) + (r.out ?? 0) > 0)
    .sort((a, b) => (b.in ?? 0) + (b.out ?? 0) - ((a.in ?? 0) + (a.out ?? 0)))
    .slice(0, n)
    .map((r) => r.index)
}

// ---------------------------------------------------------------------------
// Every device's ports at once, for the network side
// ---------------------------------------------------------------------------
// The network overview's Ports down, Busiest links and Errors and discards
// panels draw these, from the fleet-wide queries in lib/networkFleet.js. Each
// row is one port of one device - `{ key, serverId, serverName, index, name,
// alias }` and the figures its panel reads - restricted to the devices the
// page is showing (`ids`, a Set of server ids; null for all of them), the way
// every panel under the grid follows the page's filters.
// ---------------------------------------------------------------------------

/** One port of one device, as the rows below are keyed. */
const portKey = (serverId, index) => `${serverId}\u0000${index}`

function portOf(metric) {
  const serverId = metric?.server_id
  const index = metric?.ifIndex
  if (!serverId || index == null || index === '') return null
  return {
    key: portKey(serverId, index),
    serverId,
    serverName: metric.server_name || serverId,
    index,
    name: metric.ifName || metric.ifDescr || `#${index}`,
    alias: metric.ifAlias || '',
  }
}

const wanted = (ids, port) => port && (!ids || ids.has(port.serverId))
const byDeviceThenName = (a, b) =>
  a.serverName.localeCompare(b.serverName, undefined, { numeric: true }) ||
  a.name.localeCompare(b.name, undefined, { numeric: true })

/**
 * Ports that lost their link: `{ ...port, downFor }` in seconds, the newest
 * outage first - the port that went dark a minute ago is the one somebody is
 * standing next to.
 */
export function portsDown(rows, ids = null) {
  const out = []
  for (const r of rows) {
    const port = portOf(r.metric)
    const downFor = finite(r.value)
    if (!wanted(ids, port) || downFor == null) continue
    out.push({ ...port, downFor: Math.max(0, downFor) })
  }
  return out.sort((a, b) => a.downFor - b.downFor || byDeviceThenName(a, b))
}

/**
 * The busiest links: `{ ...port, share, speed }`, share a fraction of the
 * link's speed (its busier direction), speed in bits a second or null, the
 * fullest first.
 *
 * @param speedRows  the same ports' ifHighSpeed, in Mbit/s
 */
export function busiestLinks(rows, speedRows = [], ids = null) {
  const speeds = new Map()
  for (const r of speedRows) {
    const port = portOf(r.metric)
    const v = finite(r.value)
    if (port && v) speeds.set(port.key, v * 1e6)
  }
  const out = []
  for (const r of rows) {
    const port = portOf(r.metric)
    const share = finite(r.value)
    if (!wanted(ids, port) || share == null) continue
    out.push({ ...port, share: Math.max(0, share), speed: speeds.get(port.key) ?? null })
  }
  return out.sort((a, b) => b.share - a.share || byDeviceThenName(a, b))
}

/**
 * Ports counting errors or discards: `{ ...port, errors, discards }`, each a
 * count over the queries' hour or null where that port counted none. One row
 * per port whichever list named it.
 */
export function errorsAndDiscards(errorRows, discardRows, ids = null) {
  const byKey = new Map()
  const add = (rows, field) => {
    for (const r of rows) {
      const port = portOf(r.metric)
      const v = finite(r.value)
      if (!wanted(ids, port) || v == null) continue
      if (!byKey.has(port.key)) byKey.set(port.key, { ...port, errors: null, discards: null })
      byKey.get(port.key)[field] = Math.round(v)
    }
  }
  add(errorRows, 'errors')
  add(discardRows, 'discards')
  const weight = (r) => (r.errors ?? 0) + (r.discards ?? 0)
  // The most errors first, then the most of both: a damaged frame is a fault
  // in the cable or the optic, where a discard is usually congestion.
  return [...byKey.values()].sort(
    (a, b) => (b.errors ?? 0) - (a.errors ?? 0) || weight(b) - weight(a) || byDeviceThenName(a, b)
  )
}

/** The devices a fleet-wide list names, as a Set of server ids. */
export const devicesIn = (rows) => new Set(rows.map((r) => r.metric?.server_id).filter(Boolean))
