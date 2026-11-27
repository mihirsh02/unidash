// ---------------------------------------------------------------------------
// The two sides of the dashboard: servers, and network devices
// ---------------------------------------------------------------------------
// The switch in the top bar (components/SideSwitch.jsx) changes the whole
// page between them. The server side is the dashboard as it always was; the
// network side is the network devices alone, with a page of its own
// (components/NetworkOverview.jsx) at #/network.
//
// Which side an account is on is the session's to say (`side`): a network
// account is always on the network side and a servers account always on the
// servers side, and neither is offered the switch; a global admin (`"all"`)
// has both. The API enforces what each account may read - this only decides
// what the page offers. Pure functions here; hooks/useSide.js holds the
// state.
// ---------------------------------------------------------------------------

import { DEVICE_TYPES, deviceTypeOf } from './deviceTypes.js'
import { isParked } from './fleet.js'

export const SIDES = Object.freeze(['servers', 'network'])
export const isSide = (value) => SIDES.includes(value)

/**
 * The side an account is held to, or null when it may switch.
 *
 * An API from before accounts had sides says nothing: an admin then has
 * both, and anyone else is on the servers side, which is all such an API
 * ever showed them. A browser nobody is signed in on is not an admin either,
 * so it stays on the servers side too.
 *
 * @param sessionSide  the session's `side`: 'servers' | 'network' | 'all' | undefined
 * @param isAdmin      whether the session is a global admin (lib/session.js accessOf)
 */
export function fixedSide(sessionSide, isAdmin) {
  if (sessionSide === 'servers' || sessionSide === 'network') return isAdmin ? null : sessionSide
  if (sessionSide === 'all' || sessionSide === 'both') return null
  return isAdmin ? null : 'servers'
}

/** Is this row a network device? */
export const isNetworkRow = (server) => server?.os === 'network'

/**
 * The fleet as one side shows it. The server side is the inventory exactly
 * as it always was - the owner's rule is that it does not change - and the
 * network side is its network devices.
 */
// Each side is its own half of the inventory: the network side its devices,
// the server side everything else. (The bell and a machine's own page still
// reach the whole fleet, so an alert is never hidden by being on the other
// side.)
export const sideFleet = (fleet, side) =>
  side === 'network' ? fleet.filter(isNetworkRow) : side === 'servers' ? fleet.filter((s) => !isNetworkRow(s)) : fleet

/**
 * The types that have at least one device, in DEVICE_TYPES' order, each with
 * its devices: `[{ key, label, plural, servers }]`. A type with none is not
 * listed at all - nowhere on the network side names a kind of device the
 * fleet does not have.
 */
export function typeGroups(servers) {
  const byType = new Map()
  for (const s of servers) {
    const key = deviceTypeOf(s)
    if (!key) continue
    if (!byType.has(key)) byType.set(key, [])
    byType.get(key).push(s)
  }
  return DEVICE_TYPES.filter((t) => byType.has(t.key)).map((t) => ({ ...t, servers: byType.get(t.key) }))
}

// --- What the network page is narrowed to ----------------------------------
//
// The rail's types and the summary strip's chips each filter the page to what
// they count. One value, because picking one replaces the other: 'all',
// 'type:<key>', 'lostLink' (a port lost its link), 'saturated' (a link over
// 85%) or 'rebooted' (up less than a day).

export const FOCUS_ALL = 'all'
const FOCUS_FACTS = ['lostLink', 'saturated', 'rebooted']

export const typeFocus = (key) => `type:${key}`

export function isFocus(value) {
  if (value === FOCUS_ALL || FOCUS_FACTS.includes(value)) return true
  return typeof value === 'string' && value.startsWith('type:') && DEVICE_TYPES.some((t) => typeFocus(t.key) === value)
}

/** A day, in seconds: a device up for less has restarted "today". */
const REBOOT_WINDOW_S = 86400

/**
 * Has the device restarted in the last day? Only a device answering says, and
 * only an active one counts: an inactive device's restart is not news, so it
 * is neither in the strip's count nor on the page that count opens.
 */
export const rebootedToday = (server) =>
  !isParked(server) && server.status === 'up' && server.uptime != null && Number.isFinite(server.uptime) && server.uptime < REBOOT_WINDOW_S

/**
 * The devices a focus keeps.
 *
 * @param facts  { lostLink: Set<server id>, saturated: Set<server id> } -
 *               the devices the fleet-wide interface queries named
 */
export function applyFocus(servers, focus, facts = {}) {
  if (!focus || focus === FOCUS_ALL) return servers
  if (focus.startsWith('type:')) {
    const key = focus.slice(5)
    return servers.filter((s) => deviceTypeOf(s) === key)
  }
  if (focus === 'rebooted') return servers.filter(rebootedToday)
  const ids = facts[focus]
  return ids ? servers.filter((s) => ids.has(s.id)) : servers
}

/**
 * Ports up, of the enabled ones, over the devices given - the same counts
 * each device's card draws (fleetBatch interfacesUp / interfacesDown). A
 * device that reports none adds nothing.
 */
export function portTotals(servers) {
  let up = 0
  let enabled = 0
  for (const s of servers) {
    if (s.interfacesUp == null) continue
    up += s.interfacesUp
    enabled += s.interfacesUp + (s.interfacesDown ?? 0)
  }
  return { up, enabled }
}

// --- What a device's three cells hold ---------------------------------------
//
// A device's card and row fill the servers' CPU / Memory / Disk places with
// figures of its own (components/fleetOverview/figures.jsx NetworkRings), and
// which ones depends on the device: its ports always come first, then its CPU
// and memory where it reports them (HOST-RESOURCES-MIB), and where it does
// not, its ports down and how long it has been up. The card and the column
// headings over it both ask here, so a heading cannot name a figure the row
// under it does not draw.

/** Each cell's word, as the ring says it and a heading names it. */
const DEVICE_CELL_LABELS = Object.freeze({
  portsUp: 'Ports up',
  cpu: 'CPU',
  portsDown: 'Ports down',
  memory: 'Memory',
  uptime: 'Uptime',
})

// Per place, what it can hold: the figure a device reports first, its
// stand-in second - the order a mixed heading names them in.
const DEVICE_PLACES = Object.freeze([['portsUp'], ['cpu', 'portsDown'], ['memory', 'uptime']])

/** The three cells one device draws, as DEVICE_CELL_LABELS keys. */
export const deviceCells = (server) => [
  'portsUp',
  server.cpu != null ? 'cpu' : 'portsDown',
  server.memory != null ? 'memory' : 'uptime',
]

/**
 * The list and table views' headings over a group of devices (TableHead):
 * the row's own column, then each place's figure. A place where some devices
 * report a CPU and some do not names both, "CPU / Ports down" - each row's
 * value says which it is, a percentage or a count - rather than one word that
 * is wrong for half the rows. A group with nothing in it yet (the first paint)
 * gets the stand-ins, which is what a device draws before its readings land.
 */
export function deviceHeading(servers) {
  const drawn = DEVICE_PLACES.map(() => new Set())
  for (const s of servers) deviceCells(s).forEach((key, i) => drawn[i].add(key))
  return {
    row: 'Device',
    figures: DEVICE_PLACES.map((keys, i) => {
      const named = keys.filter((k) => drawn[i].has(k))
      return (named.length ? named : keys.slice(-1)).map((k) => DEVICE_CELL_LABELS[k]).join(' / ')
    }),
  }
}
