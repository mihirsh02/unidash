// The PromQL builders. Their output is text handed to Prometheus, so the
// tests read that text: the escaping is right, every dialect query for a
// server is scoped to it, and the fleet union covers every dialect.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DETAIL_PANELS,
  DIALECTS,
  dialectFor,
  escapeLabel,
  escapeRegex,
  fleetQuery,
  fleetTemperatures,
  foldAddresses,
  historyScopeFor,
  rangeQueryFor,
  roleQueries,
  scopeFor,
  selector,
} from '../src/metrics.js'

test('escapeLabel escapes exactly what would end a PromQL string literal', () => {
  assert.equal(escapeLabel('plain'), 'plain')
  assert.equal(escapeLabel('a"b'), 'a\\"b')
  assert.equal(escapeLabel('back\\slash'), 'back\\\\slash')
  assert.equal(escapeLabel('two\nlines'), 'two\\nlines')
  // Backslashes first, so the backslash added for the quote is not doubled.
  assert.equal(escapeLabel('\\"'), '\\\\\\"')
  assert.equal(escapeLabel(42), '42', 'non-strings are stringified')
})

test('escapeRegex makes an id match only itself inside =~', () => {
  assert.equal(escapeRegex('deadbeef01'), 'deadbeef01', 'hex ids pass through unchanged')
  assert.equal(escapeRegex('a.b+c'), 'a\\.b\\+c')
  assert.equal(escapeRegex('x|y'), 'x\\|y')
  assert.equal(escapeRegex('(1)[2]{3}^$*?'), '\\(1\\)\\[2\\]\\{3\\}\\^\\$\\*\\?')
})

test('selector renders equality, the other matchers, and skips null labels', () => {
  assert.equal(selector('up'), 'up', 'no labels, no braces')
  assert.equal(selector('up', { job: 'unidash' }), 'up{job="unidash"}')
  assert.equal(
    selector('m', { a: '1', b: ['!=', '2'], c: ['=~', 'x.*'], d: ['!~', 'y|z'] }),
    'm{a="1",b!="2",c=~"x.*",d!~"y|z"}'
  )
  assert.equal(selector('m', { a: '1', gone: null, missing: undefined }), 'm{a="1"}')
  assert.equal(selector('m', { a: 'q"uo\\te' }), 'm{a="q\\"uo\\\\te"}', 'values are escaped for the literal')
  // Regex patterns are written as patterns: only literal-breaking characters change.
  assert.equal(selector('m', { a: ['=~', 'a.*|b+'] }), 'm{a=~"a.*|b+"}')
})

test('every dialect query for one server carries its server_id filter', () => {
  const id = 'abc123'
  for (const [os, dialect] of Object.entries(DIALECTS)) {
    for (const [role, build] of Object.entries(dialect)) {
      if (typeof build !== 'function') continue
      const promql = build({ server_id: id })
      assert.equal(typeof promql, 'string', `${os}.${role} returns a string`)
      assert.match(promql, /server_id="abc123"/, `${os}.${role} is scoped to the server`)
    }
  }
})

test('a quoted server id cannot escape the selector', () => {
  const promql = DIALECTS.linux.cpu({ server_id: 'x"} or up{' })
  assert.match(promql, /server_id="x\\"} or up\{"/)
  // The injected text stays inside one string literal: count the unescaped quotes.
  const unescaped = promql.replace(/\\"/g, '').match(/"/g).length
  assert.equal(unescaped % 2, 0, 'string literals stay balanced')
})

test('fleetQuery unions every dialect that defines the role, and is null when none does', () => {
  const cpu = fleetQuery('cpu')
  assert.match(cpu, /node_cpu_seconds_total/)
  assert.match(cpu, /windows_cpu_time_total/)
  assert.match(cpu, /hrProcessorLoad/, 'a network device with HOST-RESOURCES-MIB has a CPU too')
  assert.equal(cpu.split(' or ').length, 3)

  const net = fleetQuery('netRx')
  assert.equal(net.split(' or ').length, 3, 'all three dialects report network traffic')

  assert.equal(fleetQuery('no-such-role'), null)
  assert.equal(fleetQuery('servicesFailing').includes('unless on (instance, name)'), true, 'the Windows set difference survives the union')
})

test('dialectFor falls back to Linux for an unknown OS and labels each dialect', () => {
  assert.equal(dialectFor('windows'), DIALECTS.windows)
  assert.equal(dialectFor('something-else'), DIALECTS.linux)
  assert.equal(dialectFor(undefined), DIALECTS.linux)
  assert.deepEqual(
    Object.values(DIALECTS).map((d) => d.label),
    ['Linux', 'Windows', 'Network device']
  )
})

test('service ignore list is applied inside the Windows service queries', () => {
  const q = DIALECTS.windows.servicesFailing({ server_id: 'id' })
  assert.match(q, /name!~"/)
  assert.match(q, /DoSvc/)
  assert.match(q, /start_mode="auto"/)
})

test('the fleet card and the detail page select the same temperature sensors', () => {
  // The bug this pins: the card built its own query without the readings-only
  // filter, so one host showed its DIMM as 46°C on the detail page and 85°C on
  // the card - the card had picked up "Thermal Sensor Critical High Limit".
  const card = fleetTemperatures('unidash')
  const detail = DIALECTS.windows.chipTemperatures({ server_id: 'abc' })
  const fleetRow = DIALECTS.linux.temperatures({ server_id: 'abc' })
  for (const query of [card, detail, fleetRow]) {
    assert.match(query, /sensor!~"\.\*\(Limit\|Resolution\|Threshold\)\.\*"/)
  }
})

test('memory temperature is its own chart, never mixed with the processors', () => {
  // The bug this pins: `anish` had a memory sensor and it was drawn on the
  // same axes as the CPU. Memory warns at 70C and a CPU at 80 (config.js), so
  // a DIMM in trouble sits low and quiet under a healthy CPU line on a shared
  // scale - the one reading you needed is the one the scale hides.
  for (const os of ['linux', 'windows']) {
    const chip = DIALECTS[os].chipTemperatures({ server_id: 'abc' })
    const mem = DIALECTS[os].memoryTemperatures({ server_id: 'abc' })
    assert.ok(!chip.includes('memory'), `${os}: memory must not be in the processor chart`)
    assert.match(chip, /kind=~"cpu\|gpu"/)
    assert.match(mem, /kind="memory"/)
  }
})

test('every temperature kind still reaches exactly one detail chart', () => {
  // Splitting memory out must not drop a kind on the floor: the union of the
  // three charts has to be the whole set the fleet card selects on.
  const roles = ['chipTemperatures', 'memoryTemperatures', 'driveTemperatures']
  const titles = DETAIL_PANELS.filter((p) => roles.includes(p.role)).map((p) => p.title)
  assert.deepEqual(titles, [
    'Processor temperatures',
    'Memory temperatures',
    'Drive temperatures',
  ])
  const all = roles.map((r) => DIALECTS.linux[r]({ server_id: 'abc' })).join(' ')
  for (const kind of ['cpu', 'gpu', 'memory', 'ssd', 'hdd']) {
    assert.ok(all.includes(kind), `${kind} is charted nowhere`)
  }
})

test('limits and sensor attributes are excluded, readings are not', () => {
  const query = fleetTemperatures('unidash')
  assert.ok(query.includes('unidash_temperature_celsius'))
  assert.ok(query.includes('kind=~"cpu|gpu|memory|ssd|hdd"'))
  assert.ok(!query.includes('sensor=~'), 'must exclude, not whitelist')
})

test('scopeFor reads a machine through its one active address', () => {
  // Wired and Wi-Fi at once: both addresses are scraped, so by id alone every
  // series - every stopped service - came back twice.
  const scope = scopeFor({ id: 'abc', activeAddress: '172.23.4.109' })
  const q = selector('windows_service_state', scope)
  assert.equal(
    q,
    String.raw`windows_service_state{server_id="abc",instance=~"172\\.23\\.4\\.109(:[0-9]+)?|\\[172\\.23\\.4\\.109\\](:[0-9]+)?"}`
  )
  // No address known yet: the id alone, as before.
  assert.deepEqual(scopeFor({ id: 'abc' }), { server_id: 'abc' })
})

// --- Range queries: by id, folded across addresses ---------------------------

const balanced = (s) => {
  let depth = 0
  for (const ch of s) {
    if (ch === '(') depth += 1
    if (ch === ')') depth -= 1
    if (depth < 0) return false
  }
  return depth === 0
}

test('historyScopeFor ignores the active address', () => {
  // A laptop that moved networks an hour ago: scoped to today's address, its
  // chart started at the move and everything before it was gone.
  assert.deepEqual(historyScopeFor({ id: 'abc', activeAddress: '10.0.0.5' }), { server_id: 'abc' })
})

test('foldAddresses wraps the whole expression, so a ratio divides per address first', () => {
  const expr = DIALECTS.linux.memory({ server_id: 'abc' })
  const folded = foldAddresses(expr)
  assert.equal(folded, `max without (instance) (${expr})`)
  assert.ok(balanced(folded))
})

test('every range query a chart can ask is by id, never by address, and folded once', () => {
  for (const os of Object.keys(DIALECTS)) {
    for (const panel of DETAIL_PANELS) {
      const server = { id: 'abc', os, activeAddress: '10.0.0.5' }
      const q = rangeQueryFor(server, panel.role)
      if (!DIALECTS[os][panel.role]) {
        assert.equal(q, null, `${os}.${panel.role} has no builder, so no query`)
        continue
      }
      assert.ok(q.startsWith('max without (instance) ('), `${os}.${panel.role} is folded`)
      assert.ok(q.endsWith(')'), `${os}.${panel.role} closes its fold`)
      assert.ok(balanced(q), `${os}.${panel.role} parentheses balance`)
      assert.match(q, /server_id="abc"/, `${os}.${panel.role} is scoped to the server`)
      assert.ok(!q.includes('10.0.0.5') && !q.includes(String.raw`10\\.0\\.0\\.5`), `${os}.${panel.role} is not narrowed to one address`)
      assert.ok(!/instance=~/.test(q), `${os}.${panel.role} carries no instance matcher`)
    }
  }
})

test('rangeQueryFor falls back to the Linux dialect like dialectFor does', () => {
  assert.equal(
    rangeQueryFor({ id: 'x', os: 'plan9' }, 'cpu'),
    foldAddresses(dialectFor('plan9').cpu({ server_id: 'x' }))
  )
})

// --- Network devices -----------------------------------------------------------

const NET = DIALECTS.network
const scoped = { server_id: 'sw1' }

test('a network row is reached on SNMP port 161 and says what it needs', () => {
  assert.equal(NET.port, 161)
  assert.match(NET.needs, /\(v2c\) or v3 user/)
  assert.match(NET.needs, /UDP 161 reachable from the UniDash host/)
})

test('a network device reads CPU and memory from HOST-RESOURCES-MIB', () => {
  assert.equal(NET.cpu(scoped), 'avg by (server_id, server_name) (hrProcessorLoad{server_id="sw1"})')
  const memory = NET.memory(scoped)
  // RAM only, each pool turned into bytes by its own allocation units.
  assert.match(memory, /hrStorageUsed\{hrStorageType="1\.3\.6\.1\.2\.1\.25\.2\.1\.2",server_id="sw1"\} \* hrStorageAllocationUnits/)
  assert.match(memory, /hrStorageSize\{hrStorageType="1\.3\.6\.1\.2\.1\.25\.2\.1\.2",server_id="sw1"\} \* hrStorageAllocationUnits/)
  assert.ok(memory.startsWith('100 * '))
  assert.match(NET.memoryTotal(scoped), /^max without \(instance\) \(sum by \(server_id, server_name, instance\)/)
  assert.equal(NET.cores(scoped), 'count by (server_id) (max without (instance) (hrProcessorLoad{server_id="sw1"}))')
})

test('a network device names itself from sysName and describes itself from sysDescr', () => {
  assert.equal(NET.hostInfo(scoped), 'label_replace(sysName{server_id="sw1"}, "hostname", "$1", "sysName", "(.*)")')
  assert.equal(NET.description(scoped), 'sysDescr{server_id="sw1"}')
  assert.equal(NET.uptime(scoped), 'sysUpTime{server_id="sw1"} / 100')
})

test('a network device has no disks, services, updates, partitions or sensors', () => {
  for (const role of ['disk', 'diskOverall', 'servicesFailing', 'updateCount', 'partitions', 'temperatures']) {
    assert.equal(NET[role], null, role)
  }
})

test('the device-wide traffic is its physical ports added up, in bytes', () => {
  const rx = NET.netRx(scoped)
  assert.ok(rx.startsWith('max by (server_id, server_name) (sum by (server_id, server_name, instance) ('), rx)
  assert.match(rx, /rate\(ifHCInOctets\{server_id="sw1"\}\[5m\]\)/)
  assert.match(rx, /unless on \(instance, ifIndex\) ifType_info\{ifType=~"softwareLoopback\|propVirtual\|l2vlan\|l3ipvlan\|tunnel",server_id="sw1"\}/)
  assert.doesNotMatch(rx, /\* 8/, 'bytes, like the servers\' network charts')
  assert.equal(DETAIL_PANELS.find((p) => p.role === 'netRx').unit, 'bytes/sec')
})

test('every interface role is one series per port, folded across addresses', () => {
  for (const role of ['interfaces', 'interfaceAdmin', 'interfaceSpeed', 'interfaceType', 'interfaceIn', 'interfaceOut', 'interfaceErrors', 'interfaceDiscards']) {
    const q = NET[role](scoped, '30m')
    assert.ok(q.startsWith('max without (instance) ('), role)
    assert.ok(balanced(q), role)
  }
  assert.match(NET.interfaceIn(scoped), /rate\(ifHCInOctets\{server_id="sw1"\}\[5m\]\) \* 8/, 'bits a second')
  // Errors and discards over the page's range, both directions together.
  assert.match(NET.interfaceErrors(scoped, '30m'), /increase\(ifInErrors\{server_id="sw1"\}\[30m\]\) \+ increase\(ifOutErrors\{server_id="sw1"\}\[30m\]\)/)
  assert.match(NET.interfaceDiscards(scoped), /\[1h\]/, 'an hour when no range is given')
})

test('the busiest-ports chart is narrowed by ifIndex in both directions', () => {
  const q = NET.interfaceTraffic({ server_id: 'sw1', ifIndex: ['=~', '1|5'] })
  assert.equal(q.match(/ifIndex=~"1\|5"/g).length, 2)
  assert.ok(balanced(q))
})

test('the fleet card counts enabled physical ports up and not up', () => {
  const up = fleetQuery('interfacesUp')
  const down = fleetQuery('interfacesDown')
  assert.equal(up.split(' or ').length, 1, 'only the network dialect has ports')
  assert.match(up, /^\(count by \(server_id\) \(max without \(instance\)/)
  assert.match(up, /ifOperStatus == 1 and on \(instance, ifIndex\) ifAdminStatus == 1/)
  assert.match(down, /ifOperStatus != 1 and on \(instance, ifIndex\) ifAdminStatus == 1/)
  for (const q of [up, down]) {
    assert.match(q, /unless on \(instance, ifIndex\) ifType_info\{ifType=~"/)
    assert.ok(balanced(q))
  }
})

test('the device page scopes interface queries to its one active address', () => {
  const q = roleQueries({ id: 'sw1', os: 'network', activeAddress: '10.0.0.9' })
  assert.match(q('interfaces'), /instance=~"10\\\\.0\\\\.0\\\\.9\(:\[0-9\]\+\)\?/)
  assert.equal(q('servicesFailing'), null)
})

test('every query every dialect builds has balanced brackets', () => {
  // The unit tests compare strings, and a string can be wrong PromQL: a stray
  // ')' in the Windows service-CPU expression passed every other test and
  // was refused by Prometheus as a parse error. A bracket count is the one
  // syntax check that needs no parser.
  const filters = [{}, { server_id: 'a' }, { server_id: 'a', instance: '10.0.0.1:9182' }]
  const balanced = (q) => {
    const stack = []
    const pairs = { ')': '(', ']': '[', '}': '{' }
    let quoted = false
    for (let i = 0; i < q.length; i++) {
      const ch = q[i]
      if (ch === '"' && q[i - 1] !== '\\') quoted = !quoted
      if (quoted) continue
      if ('([{'.includes(ch)) stack.push(ch)
      else if (ch in pairs && stack.pop() !== pairs[ch]) return false
    }
    return stack.length === 0 && !quoted
  }
  for (const [os, dialect] of Object.entries(DIALECTS)) {
    for (const [role, build] of Object.entries(dialect)) {
      if (typeof build !== 'function') continue
      for (const f of filters) {
        const q = build(f)
        if (typeof q !== 'string') continue
        assert.ok(balanced(q), `${os}.${role}: ${q}`)
      }
    }
  }
})

test('Linux network charts leave out loopback and container and VM interfaces, and keep the real ones', () => {
  // Vaishnavi, 2026-09-28: a Docker host drew 28 lines for two connections.
  const matcher = DIALECTS.linux.netRx({}).match(/device!~"([^"]+)"/)[1]
  const dropped = new RegExp(`^(?:${matcher})$`)
  for (const nic of ['lo', 'docker0', 'br-2df45c80f9f6', 'veth133b86d', 'virbr0', 'vnet3', 'cni0', 'flannel.1', 'cali1a2b', 'kube-ipvs0']) {
    assert.ok(dropped.test(nic), `${nic} is not a connection`)
  }
  for (const nic of ['enp44s0', 'wlp0s20f3', 'eth0', 'eno1', 'ens160', 'bond0', 'wwan0', 'tun0', 'wg0', 'tailscale0']) {
    assert.ok(!dropped.test(nic), `${nic} is a connection`)
  }
  assert.equal(DIALECTS.linux.netTx({}).match(/device!~"([^"]+)"/)[1], matcher, 'RX and TX filter the same')
})

test('Linux drive temperatures keep one reading per NVMe drive, its Composite', () => {
  for (const role of ['temperatures', 'driveTemperatures']) {
    const q = DIALECTS.linux[role]({ server_id: 's1' })
    assert.match(q, / unless unidash_temperature_celsius\{sensor=~"Sensor \[0-9\]\+",server_id="s1",kind="ssd"\}/, role)
  }
  assert.doesNotMatch(DIALECTS.linux.chipTemperatures({}), /unless/, 'the chips are untouched')
})
