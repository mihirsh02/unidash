// Virtual machines from their firmware: what each hypervisor and cloud writes
// in the DMI table, as node_exporter (node_dmi_info) and the Windows agent
// (unidash_machine_info) publish it - and the physical machines that must not
// be mistaken for one. Pure function from lib/virtualization.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HYPERVISORS, detectVirtualization } from '../src/lib/virtualization.js'

const AZURE_TAG = '7783-7084-3265-9085-8269-3286-77'
const key = (labels) => detectVirtualization(labels)?.key ?? null

// Linux: node_dmi_info's own label names.
const dmi = (system_vendor, product_name, extra = {}) => ({ system_vendor, product_name, ...extra })
// Windows: the agent's textfile pair.
const win = (manufacturer, model) => ({ manufacturer, model })

test('Hyper-V: Microsoft Corporation / Virtual Machine, on either exporter', () => {
  // A published asset tag that is not Azure's is somebody's own Hyper-V.
  assert.equal(key(dmi('Microsoft Corporation', 'Virtual Machine', { chassis_asset_tag: '4151-3213-6614-9431-7654-8012-44' })), 'hyperv')
  assert.equal(key(dmi('Microsoft Corporation', 'Virtual Machine', { bios_version: 'Hyper-V UEFI Release v4.1', chassis_asset_tag: '1234' })), 'hyperv')
  // No tag to read - the Windows metric never has one - so it could be either.
  assert.equal(key(win('Microsoft Corporation', 'Virtual Machine')), 'hyperv_azure')
  assert.equal(key(dmi('Microsoft Corporation', 'Virtual Machine')), 'hyperv_azure')
  assert.equal(detectVirtualization(win('Microsoft Corporation', 'Virtual Machine')).name, 'Hyper-V / Azure')
  assert.equal(detectVirtualization(win('Microsoft Corporation', 'Virtual Machine')).cloud, false)
})

test('Azure: the Hyper-V pair with Azure\'s fixed chassis asset tag', () => {
  const azure = detectVirtualization(dmi('Microsoft Corporation', 'Virtual Machine', { chassis_asset_tag: AZURE_TAG }))
  assert.deepEqual(azure, { key: 'azure', name: 'Microsoft Azure', cloud: true })
})

test('VMware, in every spelling of the product', () => {
  assert.equal(key(dmi('VMware, Inc.', 'VMware Virtual Platform')), 'vmware')
  assert.equal(key(dmi('VMware, Inc.', 'VMware7,1')), 'vmware')
  assert.equal(key(dmi('VMware, Inc.', 'VMware20,1')), 'vmware')
  assert.equal(key(win('VMware, Inc.', 'VMware7,1')), 'vmware')
  // The product alone is enough when the vendor label is missing.
  assert.equal(key({ product_name: 'VMware Virtual Platform' }), 'vmware')
  assert.equal(detectVirtualization(win('VMware, Inc.', 'VMware Virtual Platform')).cloud, false)
})

test('VirtualBox: innotek on older releases, Oracle on newer ones', () => {
  assert.equal(key(dmi('innotek GmbH', 'VirtualBox')), 'virtualbox')
  assert.equal(key(win('innotek GmbH', 'VirtualBox')), 'virtualbox')
  assert.equal(key(dmi('Oracle Corporation', 'VirtualBox', { board_vendor: 'Oracle Corporation', board_name: 'VirtualBox' })), 'virtualbox')
})

test('KVM and QEMU, and the stacks built on them', () => {
  assert.equal(key(dmi('QEMU', 'Standard PC (i440FX + PIIX, 1996)')), 'kvm')
  assert.equal(key(dmi('QEMU', 'Standard PC (Q35 + ICH9, 2009)')), 'kvm')
  assert.equal(key(dmi('QEMU', 'KVM Virtual Machine')), 'kvm')
  assert.equal(key(win('QEMU', 'Standard PC (Q35 + ICH9, 2009)')), 'kvm')
  assert.equal(key(dmi('Red Hat', 'KVM')), 'kvm')
  assert.equal(key(dmi('Red Hat', 'RHEL')), 'kvm')
  assert.equal(key(dmi('oVirt', 'oVirt Node')), 'kvm')
  // A vendor nobody recognises on a QEMU machine type is still QEMU.
  assert.equal(key(dmi('Proxmox Server Solutions GmbH', 'Standard PC (i440FX + PIIX, 1996)')), 'kvm')
  assert.equal(key(dmi('Nutanix', 'AHV')), 'kvm')
  assert.equal(detectVirtualization(dmi('QEMU', 'KVM')).name, 'KVM/QEMU')
})

test('Xen: the vendor, or an HVM guest product', () => {
  assert.equal(key(dmi('Xen', 'HVM domU')), 'xen')
  assert.equal(key(dmi('Xen', 'HVM domU', { bios_vendor: 'Xen', bios_version: '4.13.4' })), 'xen')
  assert.equal(key(win('Xen', 'HVM domU')), 'xen')
})

test('Parallels', () => {
  assert.equal(key(dmi('Parallels Software International Inc.', 'Parallels Virtual Platform')), 'parallels')
  assert.equal(key(dmi('Parallels International GmbH.', 'Parallels ARM Virtual Machine')), 'parallels')
  assert.equal(key(win('Parallels Software International Inc.', 'Parallels Virtual Platform')), 'parallels')
})

test('Amazon EC2: Nitro names itself; the old Xen fleet says so in the BIOS', () => {
  assert.equal(key(dmi('Amazon EC2', 'm5.large')), 'aws')
  assert.equal(key(dmi('Amazon EC2', 't3a.micro', { board_vendor: 'Amazon EC2' })), 'aws')
  assert.equal(key(dmi('Amazon EC2', 'c7g.16xlarge')), 'aws')
  assert.equal(key(win('Amazon EC2', 'm5.large')), 'aws')
  assert.equal(key({ product_name: 'Amazon EC2' }), 'aws')
  // Xen-based instances: vendor Xen, but an Amazon BIOS. Must not read as Xen.
  assert.equal(key(dmi('Xen', 'HVM domU', { bios_vendor: 'Xen', bios_version: '4.11.amazon' })), 'aws')
  assert.deepEqual(detectVirtualization(dmi('Amazon EC2', 'm5.large')), { key: 'aws', name: 'Amazon EC2', cloud: true })
})

test('Google Compute Engine, DigitalOcean and Oracle Cloud', () => {
  assert.equal(key(dmi('Google', 'Google Compute Engine')), 'gce')
  assert.equal(key(win('Google', 'Google Compute Engine')), 'gce')
  assert.equal(key(dmi('DigitalOcean', 'Droplet')), 'digitalocean')
  // Oracle Cloud's guests are QEMU underneath; the asset tag says whose.
  assert.equal(key(dmi('QEMU', 'Standard PC (i440FX + PIIX, 1996)', { chassis_asset_tag: 'OracleCloud.com' })), 'oracle')
  for (const k of ['gce', 'digitalocean', 'oracle']) assert.equal(HYPERVISORS[k].cloud, true, k)
})

test('every recognised name is listed, with a name and a kind', () => {
  for (const [k, v] of Object.entries(HYPERVISORS)) {
    assert.ok(v.name, k)
    assert.equal(typeof v.cloud, 'boolean', k)
  }
})

test('physical machines are not virtual machines', () => {
  const hardware = [
    dmi('Dell Inc.', 'Latitude 3520'),
    dmi('Dell Inc.', 'PowerEdge R740', { board_vendor: 'Dell Inc.', bios_vendor: 'Dell Inc.' }),
    win('Dell Inc.', 'OptiPlex 7090'),
    dmi('LENOVO', '20XW004GUS', { product_version: 'ThinkPad X1 Carbon Gen 9', board_vendor: 'LENOVO' }),
    win('LENOVO', '21CB0063US'),
    dmi('HP', 'HP EliteBook 840 G8 Notebook PC'),
    win('Hewlett-Packard', 'HP ProDesk 600 G1 SFF'),
    dmi('HPE', 'ProLiant DL380 Gen10'),
    // A board nobody filled in is a home-built PC, not a hypervisor.
    dmi('To be filled by O.E.M.', 'To be filled by O.E.M.', { board_vendor: 'ASUSTeK COMPUTER INC.' }),
    dmi('System manufacturer', 'System Product Name'),
    dmi('Default string', 'Default string'),
    // Microsoft makes hardware too; only "Virtual Machine" makes it a guest.
    win('Microsoft Corporation', 'Surface Laptop 4'),
    dmi('Microsoft Corporation', 'Surface Pro 8'),
    // Oracle sells real servers; the vendor alone is not VirtualBox or a cloud.
    dmi('Oracle Corporation', 'ORACLE SERVER X8-2'),
    dmi('Supermicro', 'SYS-5019C-M'),
    dmi('Apple Inc.', 'Mac14,2'),
    dmi('Raspberry Pi Foundation', 'Raspberry Pi 4 Model B'),
    // A company asset tag on real hardware is just an asset tag.
    dmi('Dell Inc.', 'Latitude 5440', { chassis_asset_tag: 'CIPL1235' }),
  ]
  for (const labels of hardware) assert.equal(detectVirtualization(labels), null, JSON.stringify(labels))
})

test('nothing to read is not a verdict', () => {
  assert.equal(detectVirtualization(undefined), null)
  assert.equal(detectVirtualization(null), null)
  assert.equal(detectVirtualization({}), null)
  assert.equal(detectVirtualization({ system_vendor: '', product_name: '  ' }), null)
})
