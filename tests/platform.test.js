// Platforms: telling a WSL distribution from a Linux box, and grouping it
// as its own kind of machine; and a virtual machine from its firmware.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PLATFORMS, isWslKernel, platformInfo, platformOf } from '../src/metrics.js'
import { groupServers } from '../src/lib/fleet.js'

test('isWslKernel recognises Microsoft kernel builds and nothing else', () => {
  assert.equal(isWslKernel('6.18.33.2-microsoft-standard-WSL2'), true)
  assert.equal(isWslKernel('5.15.90.1-microsoft-standard'), true)
  assert.equal(isWslKernel('6.8.0-45-generic'), false)
  assert.equal(isWslKernel(''), false)
  assert.equal(isWslKernel(undefined), false)
})

test('platformOf reads the kernel only for Linux, and falls back to the inventory', () => {
  assert.equal(platformOf({ os: 'linux', platform: 'wsl' }, '6.8.0-generic'), 'wsl')
  assert.equal(platformOf({ os: 'linux', platform: null }, '6.18.33.2-microsoft-standard-WSL2'), 'wsl')
  assert.equal(platformOf({ os: 'linux' }, '6.8.0-generic'), null)
  // A Windows box never has a Linux kernel to read; whatever label leaks in is ignored.
  assert.equal(platformOf({ os: 'windows' }, 'microsoft'), null)
  // An unknown platform word from a newer backend is not shown as anything.
  assert.equal(platformOf({ os: 'linux', platform: 'hyperv' }, ''), null)
  assert.equal(platformOf(undefined, undefined), null)
})

test('groupServers by OS gives WSL its own group right after Linux', () => {
  const server = (over) => ({ id: 'x', os: 'linux', status: 'up', state: 'active', ...over })
  const fleet = [
    server({ id: 'w', os: 'windows' }),
    server({ id: 'l' }),
    server({ id: 'g', platform: 'wsl' }),
  ]
  const groups = groupServers(fleet, 'os')
  assert.deepEqual(groups.map((g) => g.key), ['linux', 'wsl', 'windows'])
  assert.deepEqual(groups.map((g) => g.label), ['Linux', PLATFORMS.wsl.label, 'Windows'])
  assert.deepEqual(groups.map((g) => g.servers.map((s) => s.id)), [['l'], ['g'], ['w']])
  // No WSL machine, no WSL heading.
  assert.deepEqual(groupServers([server({ id: 'l' })], 'os').map((g) => g.key), ['linux'])
})

// --- Virtual machines ---------------------------------------------------------

const VMWARE = { system_vendor: 'VMware, Inc.', product_name: 'VMware7,1' }
const EC2 = { manufacturer: 'Amazon EC2', model: 'm5.large' }
const DELL = { system_vendor: 'Dell Inc.', product_name: 'Latitude 3520' }

test('platformOf: a WSL kernel, then the firmware, and the inventory only when there is nothing to read', () => {
  // The machine outranks the inventory: a VM picked by hand in an older
  // release does not survive firmware that names a real maker, nor a stored
  // WSL a firmware table and a stock kernel.
  assert.equal(platformOf({ os: 'linux', platform: 'vm' }, '6.8.0-generic', DELL), null)
  assert.equal(platformOf({ os: 'windows', platform: 'vm' }, undefined, DELL), null)
  assert.equal(platformOf({ os: 'linux', platform: 'wsl' }, '6.8.0-generic', VMWARE), 'vm')
  // Nothing to read - never scraped, or silent: the inventory, i.e. what the
  // machine's own agent announced, stands.
  assert.equal(platformOf({ os: 'linux', platform: 'wsl' }, undefined, undefined), 'wsl')
  assert.equal(platformOf({ os: 'windows', platform: 'vm' }, undefined, {}), 'vm')
  // WSL before the firmware: a WSL2 distribution is a Hyper-V guest too.
  const hyperv = { system_vendor: 'Microsoft Corporation', product_name: 'Virtual Machine' }
  assert.equal(platformOf({ os: 'linux' }, '6.6.87.2-microsoft-standard-WSL2', hyperv), 'wsl')
  // Then the firmware, on Linux and on Windows alike.
  assert.equal(platformOf({ os: 'linux' }, '6.8.0-generic', VMWARE), 'vm')
  assert.equal(platformOf({ os: 'windows' }, undefined, EC2), 'vm')
  // Hardware, or nothing known, is null.
  assert.equal(platformOf({ os: 'linux' }, '6.8.0-generic', DELL), null)
  assert.equal(platformOf({ os: 'windows' }, undefined, undefined), null)
  // An SNMP device has no firmware table; nothing that leaks in counts.
  assert.equal(platformOf({ os: 'network' }, undefined, VMWARE), null)
})

test('platformInfo names the mark, the word and the long form', () => {
  assert.equal(platformInfo({ platform: null }), null)
  assert.equal(platformInfo(undefined), null)
  assert.deepEqual(platformInfo({ platform: 'wsl' }), {
    key: 'wsl',
    icon: 'wsl',
    label: 'WSL',
    long: 'Windows Subsystem for Linux',
    name: null,
  })
  // A hypervisor someone runs: the framed-box mark.
  const vmware = platformInfo({ platform: 'vm', virtualization: { key: 'vmware', name: 'VMware', cloud: false } })
  assert.equal(vmware.icon, 'vm')
  assert.equal(vmware.label, 'VMware')
  assert.equal(vmware.long, 'Virtual machine · VMware')
  // The guest's OS picks the box's contents.
  const vmw = { key: 'vmware', name: 'VMware', cloud: false }
  assert.equal(platformInfo({ platform: 'vm', os: 'linux', virtualization: vmw }).icon, 'vm-linux')
  assert.equal(platformInfo({ platform: 'vm', os: 'windows', virtualization: vmw }).icon, 'vm-windows')
  // ...and the long form says it too, so the tooltip reads whole: what it is, then what it runs on.
  assert.equal(platformInfo({ platform: 'vm', os: 'linux', virtualization: vmw }).long, 'Linux · Virtual machine · VMware')
  assert.equal(platformInfo({ platform: 'vm', os: 'windows', virtualization: null }).long, 'Windows · Virtual machine')
  assert.equal(platformInfo({ platform: 'vm', os: 'windows', virtualization: { key: 'aws', name: 'Amazon EC2', cloud: true } }).long, 'Windows · Cloud virtual machine · Amazon EC2')
  // A cloud's instance: the cloud mark.
  const aws = platformInfo({ platform: 'vm', virtualization: { key: 'aws', name: 'Amazon EC2', cloud: true } })
  assert.equal(aws.icon, 'cloud')
  assert.equal(aws.long, 'Cloud virtual machine · Amazon EC2')
  // Marked a VM by hand, firmware silent: still a VM, just unnamed.
  assert.deepEqual(platformInfo({ platform: 'vm', virtualization: null }), {
    key: 'vm',
    icon: 'vm',
    label: 'VM',
    long: 'Virtual machine',
    name: null,
  })
})

test('groupServers leaves a VM with its operating system', () => {
  const fleet = [
    { id: 'l', os: 'linux', status: 'up', state: 'active', platform: 'vm' },
    { id: 'w', os: 'windows', status: 'up', state: 'active', platform: 'vm' },
  ]
  assert.deepEqual(groupServers(fleet, 'os').map((g) => g.key), ['linux', 'windows'])
})
