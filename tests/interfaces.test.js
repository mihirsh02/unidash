// A network device's interfaces as rows (lib/interfaces.js): the join on
// ifIndex, the reading order, the summary and the bit-rate formatting. The
// panel and the workbook both draw from these, so this is where their order
// and their counts are pinned.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { busiestInterfaces, formatBits, interfaceRows, interfaceSummary, summaryText } from '../src/lib/interfaces.js'

const port = (ifIndex, ifName, extra = {}) => ({ ifIndex: String(ifIndex), ifName, ifAlias: '', ifDescr: ifName, ...extra })

/** The instant rows each role returns, keyed as INTERFACE_ROLES is. */
function device() {
  const ports = {
    1: port(1, 'Gi0/1', { ifAlias: 'uplink to core' }),
    2: port(2, 'Gi0/2'),
    3: port(3, 'Gi0/3'),
    4: port(4, 'Gi0/4'),
    10: port(10, 'Vlan10'),
  }
  const rows = (pairs) => pairs.map(([i, value, extra = {}]) => ({ metric: { ...ports[i], ...extra }, value }))
  return {
    // Gi0/1 up and busy, Gi0/2 up and quiet, Gi0/3 enabled but no link,
    // Gi0/4 switched off, Vlan10 up (virtual).
    oper: rows([[1, 1], [2, 1], [3, 2], [4, 2], [10, 1]]),
    admin: rows([[1, 1], [2, 1], [3, 1], [4, 2], [10, 1]]),
    speed: rows([[1, 1000], [2, 100], [3, 1000], [4, 0], [10, 0]]),
    type: rows([[1, 1, { ifType: 'ethernetCsmacd' }], [2, 1, { ifType: 'ethernetCsmacd' }], [3, 1, { ifType: 'ethernetCsmacd' }], [4, 1, { ifType: 'ethernetCsmacd' }], [10, 1, { ifType: 'propVirtual' }]]),
    in: rows([[1, 400e6], [2, 2000], [10, 390e6]]),
    out: rows([[1, 100e6], [2, 1000], [10, 90e6]]),
    errors: rows([[1, 0], [3, 12]]),
    discards: rows([[1, 3]]),
  }
}

const rowsOf = (answers) => (key) => answers[key] || []

test('interfaces are joined on ifIndex, with their names and figures', () => {
  const rows = interfaceRows(rowsOf(device()))
  const gi1 = rows.find((r) => r.name === 'Gi0/1')
  assert.equal(gi1.alias, 'uplink to core')
  assert.equal(gi1.oper, 'up')
  assert.equal(gi1.admin, 'enabled')
  assert.equal(gi1.speed, 1e9, 'ifHighSpeed is Mbit/s')
  assert.equal(gi1.in, 400e6)
  assert.equal(gi1.discards, 3)
  const gi4 = rows.find((r) => r.name === 'Gi0/4')
  assert.equal(gi4.speed, null, 'a speed of 0 is "not reported", not a link of no width')
  assert.equal(gi4.admin, 'disabled')
  assert.equal(gi4.errors, null, 'not reported is not zero')
  assert.equal(rows.find((r) => r.name === 'Vlan10').virtual, true)
})

test('an enabled port with no link comes first, then the busiest', () => {
  const rows = interfaceRows(rowsOf(device()))
  assert.deepEqual(rows.map((r) => r.name), ['Gi0/3', 'Gi0/1', 'Vlan10', 'Gi0/2', 'Gi0/4'])
  assert.deepEqual(rows.map((r) => r.problem), [true, false, false, false, false])
  // Dormant is a state a device chooses, not a lost link.
  const dormant = interfaceRows(rowsOf({ oper: [{ metric: port(7, 'Di0'), value: 5 }], admin: [{ metric: port(7, 'Di0'), value: 1 }] }))
  assert.equal(dormant[0].problem, false)
  assert.equal(dormant[0].oper, 'dormant')
})

test('a port with no name is named by its description, then its index', () => {
  const rows = interfaceRows(rowsOf({
    oper: [
      { metric: { ifIndex: '8', ifDescr: 'GigabitEthernet0/8' }, value: 1 },
      { metric: { ifIndex: '9' }, value: 1 },
      { metric: {}, value: 1 },
    ],
  }))
  assert.deepEqual(rows.map((r) => r.name).sort(), ['#9', 'GigabitEthernet0/8'])
})

test('the summary counts ports, not VLANs, and says disabled only when there are any', () => {
  const summary = interfaceSummary(interfaceRows(rowsOf(device())))
  assert.deepEqual(summary, { up: 2, down: 1, disabled: 1, virtual: 1 })
  assert.equal(summaryText(summary), '2 up, 1 down, 1 disabled')
  assert.equal(summaryText({ up: 24, down: 2, disabled: 0 }), '24 up, 2 down')
})

test('the chart takes the busiest physical ports that carry anything', () => {
  const rows = interfaceRows(rowsOf(device()))
  assert.deepEqual(busiestInterfaces(rows, 5), ['1', '2'])
  assert.deepEqual(busiestInterfaces(rows, 1), ['1'])
})

test('bit rates are written the way links are sold', () => {
  assert.equal(formatBits(0), '0 b/s')
  assert.equal(formatBits(1e9), '1 Gb/s')
  assert.equal(formatBits(9.4e8), '940 Mb/s')
  assert.equal(formatBits(1.25e9), '1.25 Gb/s')
  assert.equal(formatBits(12.5e6), '12.5 Mb/s')
  assert.equal(formatBits(1e7), '10 Mb/s')
  assert.equal(formatBits(999), '999 b/s')
  assert.equal(formatBits(null), '—')
  assert.equal(formatBits(undefined), '—')
})
