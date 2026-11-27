// The two sides of the dashboard (lib/side.js), the device types they group
// by (lib/deviceTypes.js), and the network side's own address (lib/route.js).
// Pure: the switch and the page that use these have tests of their own.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEVICE_TYPES, deviceTypeLabel, deviceTypeOf } from '../src/lib/deviceTypes.js'
import { NETWORK, OVERVIEW, formatRoute, parseRoute } from '../src/lib/route.js'
import {
  FOCUS_ALL,
  applyFocus,
  deviceCells,
  deviceHeading,
  fixedSide,
  isFocus,
  isSide,
  portTotals,
  rebootedToday,
  sideFleet,
  typeFocus,
  typeGroups,
} from '../src/lib/side.js'

const server = (id, os = 'linux', extra = {}) => ({ id, name: id, os, device_type: null, status: 'up', ...extra })
const device = (id, type, extra = {}) => server(id, 'network', { device_type: type, ...extra })

test('#/network is the network side, and writes back as itself', () => {
  assert.deepEqual(parseRoute('#/network'), NETWORK)
  assert.deepEqual(parseRoute('#network'), NETWORK)
  assert.equal(formatRoute(NETWORK), '#/network')
  // The servers' overview is still #/, and nothing else moved.
  assert.equal(formatRoute(OVERVIEW), '#/')
  assert.deepEqual(parseRoute('#/networks'), OVERVIEW)
})

test('an admin has both sides; every other account is held to its own', () => {
  assert.equal(fixedSide('all', true), null)
  assert.equal(fixedSide('both', false), null, 'a viewer of both sides switches')
  assert.equal(fixedSide('network', false), 'network')
  assert.equal(fixedSide('servers', false), 'servers')
  // An API older than sides says nothing: an admin keeps both, anyone else
  // - a viewer, a domain moderator, a browser nobody is signed in on - is on
  // the servers side, which is all that API ever showed them.
  assert.equal(fixedSide(null, true), null)
  assert.equal(fixedSide(undefined, false), 'servers')
  assert.equal(fixedSide('nonsense', false), 'servers')
  assert.ok(isSide('servers') && isSide('network') && !isSide('all'))
})

test('each side is its half of the inventory', () => {
  const fleet = [server('a'), device('sw', 'switch'), server('w', 'windows'), device('ups', 'ups')]
  assert.deepEqual(sideFleet(fleet, 'servers').map((s) => s.id), ['a', 'w'])
  assert.equal(sideFleet(fleet, 'all'), fleet)
  assert.deepEqual(sideFleet(fleet, 'network').map((s) => s.id), ['sw', 'ups'])
})

test('a device type is read from the row, and a network row without one is a switch', () => {
  assert.equal(deviceTypeOf(device('x', 'firewall')), 'firewall')
  assert.equal(deviceTypeOf(device('x', null)), 'switch')
  assert.equal(deviceTypeOf(device('x', 'toaster')), 'switch')
  assert.equal(deviceTypeOf(server('x')), null)
  assert.deepEqual(
    DEVICE_TYPES.map((t) => t.key),
    ['switch', 'router', 'firewall', 'nas', 'wap', 'nic', 'ups', 'pdu', 'sensor']
  )
  assert.equal(deviceTypeLabel('wap'), 'Access point')
  assert.equal(deviceTypeLabel('sensor', true), 'Environmental sensors')
  assert.equal(deviceTypeLabel('nas', true), 'NAS')
})

test('only the types that have a device are listed, in the contract order', () => {
  const groups = typeGroups([
    device('u1', 'ups'),
    server('srv'),
    device('s1', 'switch'),
    device('f1', 'firewall'),
    device('s2', 'switch'),
  ])
  assert.deepEqual(groups.map((g) => g.key), ['switch', 'firewall', 'ups'])
  assert.deepEqual(groups[0].servers.map((s) => s.id), ['s1', 's2'])
  assert.equal(groups[0].plural, 'Switches')
  assert.deepEqual(typeGroups([server('only-a-server')]), [])
})

test('a focus narrows the devices to a type, a port fact, or a restart today', () => {
  const list = [
    device('s1', 'switch', { uptime: 3600 }),
    device('s2', 'switch', { uptime: 90 * 86400 }),
    device('f1', 'firewall', { uptime: 7200, status: 'down' }),
  ]
  const ids = (xs) => xs.map((s) => s.id)
  assert.equal(applyFocus(list, FOCUS_ALL), list)
  assert.deepEqual(ids(applyFocus(list, typeFocus('firewall'))), ['f1'])
  // A device that is down reports no uptime worth believing: not "rebooted".
  assert.deepEqual(ids(applyFocus(list, 'rebooted')), ['s1'])
  assert.ok(rebootedToday(list[0]) && !rebootedToday(list[1]) && !rebootedToday(list[2]))
  assert.deepEqual(ids(applyFocus(list, 'lostLink', { lostLink: new Set(['s2']) })), ['s2'])
  // Not answered yet: nothing is hidden on a guess.
  assert.equal(applyFocus(list, 'saturated', {}), list)
  assert.ok(isFocus('all') && isFocus('type:ups') && isFocus('lostLink'))
  assert.ok(!isFocus('type:toaster') && !isFocus('everything'))
})

test('ports up are counted over the devices that report them', () => {
  assert.deepEqual(
    portTotals([
      device('a', 'switch', { interfacesUp: 46, interfacesDown: 2 }),
      device('b', 'switch', { interfacesUp: 8, interfacesDown: 0 }),
      device('c', 'ups', { interfacesUp: null, interfacesDown: null }),
    ]),
    { up: 54, enabled: 56 }
  )
  assert.deepEqual(portTotals([]), { up: 0, enabled: 0 })
})

test('an inactive device that restarted is not news: not rebooted today, not on that focus', () => {
  const restarted = { id: 'x', status: 'up', uptime: 3600, state: 'active' }
  const spare = { ...restarted, id: 'y', state: 'inactive' }
  assert.ok(rebootedToday(restarted))
  assert.ok(!rebootedToday(spare))
  assert.deepEqual(applyFocus([restarted, spare], 'rebooted').map((d) => d.id), ['x'])
})

test('a device\'s cells, and the headings over a group of them, name what the rows draw', () => {
  const plain = device('sw', 'switch', { interfacesUp: 20, interfacesDown: 4, uptime: 86400 })
  const hrmib = device('fw', 'firewall', { interfacesUp: 4, interfacesDown: 0, cpu: 30, memory: 61 })
  assert.deepEqual(deviceCells(plain), ['portsUp', 'portsDown', 'uptime'])
  assert.deepEqual(deviceCells(hrmib), ['portsUp', 'cpu', 'memory'])
  assert.deepEqual(deviceHeading([plain]), { row: 'Device', figures: ['Ports up', 'Ports down', 'Uptime'] })
  assert.deepEqual(deviceHeading([hrmib]).figures, ['Ports up', 'CPU', 'Memory'])
  // Some report a CPU and some do not: the place names both, in the same
  // order whichever device comes first.
  assert.deepEqual(deviceHeading([plain, hrmib]).figures, ['Ports up', 'CPU / Ports down', 'Memory / Uptime'])
  assert.deepEqual(deviceHeading([hrmib, plain]).figures, ['Ports up', 'CPU / Ports down', 'Memory / Uptime'])
  // CPU without memory is its own mix.
  const cpuOnly = device('r', 'router', { interfacesUp: 2, cpu: 5 })
  assert.deepEqual(deviceHeading([cpuOnly]).figures, ['Ports up', 'CPU', 'Uptime'])
  // Nothing yet (the first paint): what a device draws before its readings.
  assert.deepEqual(deviceHeading([]).figures, ['Ports up', 'Ports down', 'Uptime'])
})
