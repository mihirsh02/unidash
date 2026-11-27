// The fleet batch folded per server: one failed member must not blank the
// others, and keeps its own last values. Pure function from lib/fleetMetrics.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MACHINE_LABELS, foldFleetMetrics } from '../src/lib/fleetMetrics.js'

const ROLES = ['up', 'cpu', 'temps', 'kernel']
const row = (metric, value) => ({ metric, value })

const rows = {
  up: [row({ server_id: 'a' }, 1), row({ server_id: 'b' }, 0)],
  cpu: [row({ server_id: 'a' }, 12.5)],
  temps: [row({ server_id: 'a', kind: 'cpu' }, 61)],
  kernel: [row({ server_id: 'a', release: '6.6.87-microsoft-standard-WSL2' }, 1)],
}

test('every member answering folds into one entry per server', () => {
  assert.deepEqual(foldFleetMetrics(ROLES, rows), {
    a: { up: 1, cpu: 12.5, temps: { cpu: 61 }, kernel: '6.6.87-microsoft-standard-WSL2' },
    b: { up: 0 },
  })
})

test('a failed member keeps its previous values and the rest are fresh', () => {
  const previous = { a: { up: 1, cpu: 3, temps: { cpu: 55 } }, c: { temps: { disk: 40 } } }
  const out = foldFleetMetrics(
    ROLES,
    { ...rows, temps: [] },
    { temps: 'many-to-many matching not allowed' },
    previous
  )
  assert.equal(out.a.cpu, 12.5, 'the members that answered are taken fresh')
  assert.deepEqual(out.a.temps, { cpu: 55 }, 'the failed one is carried over, not blanked')
  assert.deepEqual(out.c, { temps: { disk: 40 } })
  assert.equal(out.b.up, 0)
})

test('a failed member with no history is simply absent', () => {
  const out = foldFleetMetrics(ROLES, { ...rows, kernel: [] }, { kernel: 'boom' })
  assert.equal(out.a.kernel, undefined)
  assert.equal(out.a.up, 1)
})

test('only every member failing is an error', () => {
  const errors = Object.fromEntries(ROLES.map((r) => [r, `${r} failed`]))
  assert.throws(() => foldFleetMetrics(ROLES, {}, errors), /up failed/)
})

test('rows without a server_id are not fleet machines', () => {
  const out = foldFleetMetrics(['up'], { up: [row({ job: 'prometheus' }, 1)] })
  assert.deepEqual(out, {})
})

// --- The platform member: kernel and firmware in one ---------------------------

const PLATFORM_ROLES = ['up', 'platform']

test('the platform member splits into the kernel and the machine by their labels', () => {
  const out = foldFleetMetrics(PLATFORM_ROLES, {
    up: [row({ server_id: 'a' }, 1), row({ server_id: 'w' }, 1)],
    platform: [
      row({ server_id: 'a', release: '6.8.0-45-generic' }, 1),
      row({ server_id: 'a', system_vendor: 'VMware, Inc.', product_name: 'VMware7,1', bios_version: 'VMW71.00V' }, 1),
      row({ server_id: 'w', manufacturer: 'Amazon EC2', model: 'm5.large' }, 1),
    ],
  })
  assert.equal(out.a.kernel, '6.8.0-45-generic')
  assert.deepEqual(out.a.machine, { system_vendor: 'VMware, Inc.', product_name: 'VMware7,1', bios_version: 'VMW71.00V' })
  assert.deepEqual(out.w.machine, { manufacturer: 'Amazon EC2', model: 'm5.large' })
  assert.equal(out.w.kernel, undefined)
})

test('only the named DMI labels are kept - no serials, no UUIDs', () => {
  assert.ok(!MACHINE_LABELS.some((l) => /serial|uuid/.test(l)))
  const out = foldFleetMetrics(['platform'], {
    platform: [row({ server_id: 'a', system_vendor: 'Dell Inc.', product_serial: '4KT5NL3', product_uuid: 'x-y' }, 1)],
  })
  assert.deepEqual(out.a.machine, { system_vendor: 'Dell Inc.' })
})

test('what a machine is survives it going quiet; anything new replaces it', () => {
  const previous = { a: { up: 1, kernel: '6.8.0', machine: { system_vendor: 'QEMU' } } }
  // The member answered, but a machine that stopped answering has no series.
  const quiet = foldFleetMetrics(PLATFORM_ROLES, { up: [row({ server_id: 'a' }, 0)], platform: [] }, {}, previous)
  assert.equal(quiet.a.up, 0, 'the live figure is fresh')
  assert.equal(quiet.a.kernel, '6.8.0')
  assert.deepEqual(quiet.a.machine, { system_vendor: 'QEMU' })
  // The machine says something else now: that is what it is.
  const changed = foldFleetMetrics(
    PLATFORM_ROLES,
    { up: [row({ server_id: 'a' }, 1)], platform: [row({ server_id: 'a', system_vendor: 'Dell Inc.' }, 1)] },
    {},
    previous
  )
  assert.deepEqual(changed.a.machine, { system_vendor: 'Dell Inc.' })
  assert.equal(changed.a.kernel, '6.8.0', 'the half it did not answer is still kept')
  // A failed platform member keeps both halves too.
  const failed = foldFleetMetrics(PLATFORM_ROLES, { up: [row({ server_id: 'a' }, 1)] }, { platform: 'boom' }, previous)
  assert.deepEqual(failed.a.machine, { system_vendor: 'QEMU' })
  assert.equal(failed.a.kernel, '6.8.0')
})

test('live figures are never carried like that', () => {
  const previous = { a: { up: 1, cpu: 40 } }
  const out = foldFleetMetrics(['up', 'cpu', 'platform'], { up: [row({ server_id: 'a' }, 1)], cpu: [], platform: [] }, {}, previous)
  assert.equal(out.a.cpu, undefined, 'a CPU reading that stopped is gone, not frozen')
})
