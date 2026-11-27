// ---------------------------------------------------------------------------
// Virtual machines: telling a guest from a box of its own, from its firmware
// ---------------------------------------------------------------------------
// Pure, so it can be tested without Prometheus or React.
//
// A hypervisor hands its guests a made-up machine - a DMI table that names
// the hypervisor as the vendor and "Virtual Machine" or an instance type as
// the product - and both exporters already publish that table: Linux as
// `node_dmi_info{system_vendor, product_name, board_vendor, bios_version,
// chassis_asset_tag, ...}`, Windows as the agent's textfile
// `unidash_machine_info{manufacturer, model}` (metrics.js machineInfo). So
// whether a machine is virtual costs no new scrape: it is the model row the
// Specifications panel has always shown, read for what it gives away.
//
// Matched on what the vendors actually write, never on a loose "virtual"
// anywhere: a physical Microsoft Surface says "Microsoft Corporation" too,
// Oracle sells real servers, and "To be filled by O.E.M." is a motherboard
// nobody filled in, not a hypervisor. Each rule below names the fields and
// the words it trusts, and anything that matches none of them is hardware.
// ---------------------------------------------------------------------------

/**
 * Azure's guests are Hyper-V guests - same vendor, same "Virtual Machine" -
 * and the one thing that tells them apart is this constant, which Azure puts
 * in every VM's chassis asset tag. It is the same string on every Azure VM,
 * not a per-machine serial, which is why it is safe to name here.
 */
const AZURE_ASSET_TAG = '7783-7084-3265-9085-8269-3286-77'

/**
 * Every hypervisor and cloud this recognises, as shown to a person. `cloud`
 * picks the icon: a cloud for a provider's instance, the framed-screen mark
 * for a hypervisor someone runs themselves.
 */
export const HYPERVISORS = {
  aws: { name: 'Amazon EC2', cloud: true },
  azure: { name: 'Microsoft Azure', cloud: true },
  gce: { name: 'Google Compute Engine', cloud: true },
  digitalocean: { name: 'DigitalOcean', cloud: true },
  oracle: { name: 'Oracle Cloud', cloud: true },
  alibaba: { name: 'Alibaba Cloud', cloud: true },
  hetzner: { name: 'Hetzner Cloud', cloud: true },
  // Hyper-V whose guest does not say whether it is on Azure: Windows'
  // manufacturer/model pair carries no asset tag, so both are possible.
  hyperv_azure: { name: 'Hyper-V / Azure', cloud: false },
  hyperv: { name: 'Hyper-V', cloud: false },
  vmware: { name: 'VMware', cloud: false },
  virtualbox: { name: 'VirtualBox', cloud: false },
  kvm: { name: 'KVM/QEMU', cloud: false },
  xen: { name: 'Xen', cloud: false },
  parallels: { name: 'Parallels', cloud: false },
  openstack: { name: 'OpenStack', cloud: false },
}

const lower = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '')

/**
 * The DMI fields, whichever exporter they came from, lower-cased once.
 * `hasAssetTag` records whether the chassis tag was published at all:
 * Prometheus drops an empty label, and the Windows metric never has one, so
 * "no tag" and "a tag that is not Azure's" are different answers.
 */
function fieldsOf(labels) {
  const l = labels || {}
  return {
    vendor: lower(l.system_vendor || l.sys_vendor || l.manufacturer),
    product: lower(l.product_name || l.model),
    version: lower(l.product_version),
    family: lower(l.product_family),
    board: lower(l.board_vendor),
    boardName: lower(l.board_name),
    bios: lower(l.bios_vendor),
    biosVersion: lower(l.bios_version),
    chassis: lower(l.chassis_vendor),
    assetTag: lower(l.chassis_asset_tag),
    hasAssetTag: typeof l.chassis_asset_tag === 'string',
  }
}

// An EC2 instance type as a product name: "m5.large", "t3a.micro",
// "c7g.16xlarge", "m6i.metal". Only trusted together with an Amazon vendor -
// on its own "a1.large" could be anything.
const EC2_INSTANCE_TYPE = /^[a-z][a-z0-9-]*\.(nano|micro|small|medium|large|metal|[0-9]*xlarge)(-[a-z0-9]+)?$/

/**
 * What the machine runs on, from its DMI labels: `{ key, name, cloud }` from
 * HYPERVISORS, or null for hardware - including when there are no labels to
 * read, which is a machine we know nothing about rather than a guest.
 *
 * Order matters where one product builds on another: EC2's older instances
 * are Xen guests and its newer ones KVM guests, Oracle Cloud runs on KVM, and
 * VirtualBox is published by Oracle - so the clouds are asked first, and
 * VirtualBox before anything keyed on Oracle.
 */
export function detectVirtualization(labels) {
  const f = fieldsOf(labels)
  const all = [f.vendor, f.product, f.version, f.family, f.board, f.boardName, f.bios, f.biosVersion, f.chassis]
  if (!all.some(Boolean) && !f.assetTag) return null
  const any = (re) => all.some((v) => re.test(v))
  const hit = (key) => ({ key, ...HYPERVISORS[key] })

  // --- Clouds ---------------------------------------------------------------
  // Amazon names itself as the vendor on Nitro ("Amazon EC2", product the
  // instance type), and in the BIOS version on the older Xen fleet
  // ("4.11.amazon", vendor "Xen").
  if (/^amazon ec2$/.test(f.vendor) || /^amazon ec2$/.test(f.board) || f.product === 'amazon ec2') return hit('aws')
  if (/amazon/.test(f.biosVersion) || /amazon/.test(f.bios)) return hit('aws')
  if (/^amazon/.test(f.vendor) && EC2_INSTANCE_TYPE.test(f.product)) return hit('aws')

  if (f.vendor === 'google' || f.product === 'google compute engine' || f.board === 'google') return hit('gce')
  if (f.vendor === 'digitalocean' || (f.product === 'droplet' && /digitalocean/.test(f.board + f.bios))) return hit('digitalocean')
  // Oracle Cloud's guests are KVM, and say whose cloud they are in the asset
  // tag. A bare "Oracle Corporation" vendor is not enough: that is also every
  // Oracle/Sun server ever sold, and VirtualBox.
  if (/oraclecloud/.test(f.assetTag) || /oracle cloud/.test(f.product)) return hit('oracle')
  if (/^alibaba cloud/.test(f.vendor) || /alibaba cloud/.test(f.product)) return hit('alibaba')
  if (f.vendor === 'hetzner' && f.product === 'vserver') return hit('hetzner')

  // --- Microsoft: Hyper-V, and Azure on top of it ----------------------------
  // "Virtual Machine" is the whole tell. A Surface is Microsoft hardware and
  // must stay hardware, so the vendor alone never decides it.
  if (/^microsoft( corporation)?$/.test(f.vendor) && f.product === 'virtual machine') {
    if (f.assetTag === AZURE_ASSET_TAG) return hit('azure')
    // With the tag published and not Azure's, it is somebody's own Hyper-V;
    // without one there is nothing to tell the two apart by.
    return hit(f.hasAssetTag ? 'hyperv' : 'hyperv_azure')
  }
  if (/^hyper-v/.test(f.biosVersion) && f.product === 'virtual machine') return hit('hyperv')

  // --- Hypervisors people run themselves -------------------------------------
  // VMware: "VMware, Inc." as the vendor, or the product in any of its
  // spellings - "VMware Virtual Platform", "VMware7,1", "VMware20,1".
  if (/^vmware/.test(f.vendor) || /^vmware/.test(f.product) || /^vmware/.test(f.board)) return hit('vmware')
  // VirtualBox: innotek on older releases, Oracle on newer ones - but always
  // "VirtualBox" in the product or board name.
  if (/^innotek/.test(f.vendor) || /^innotek/.test(f.board) || f.product === 'virtualbox' || f.boardName === 'virtualbox') {
    return hit('virtualbox')
  }
  if (/^parallels/.test(f.vendor) || /^parallels/.test(f.product) || /^parallels/.test(f.board)) return hit('parallels')
  if (/^xen$/.test(f.vendor) || /hvm domu/.test(f.product) || /^xen$/.test(f.bios)) return hit('xen')
  if (/^openstack/.test(f.vendor) || /^openstack/.test(f.product)) return hit('openstack')
  // KVM and QEMU, and the stacks built on them: Red Hat's (RHEL/RHV, "KVM"
  // or "RHEL" as the product), oVirt, Proxmox (a QEMU vendor), Nutanix AHV,
  // and QEMU's bare "Standard PC (i440FX + PIIX, 1996)" / "(Q35 + ICH9, 2009)".
  if (/^qemu/.test(f.vendor) || /^qemu/.test(f.board) || /^(kvm|qemu)\b/.test(f.product)) return hit('kvm')
  if (/^red hat/.test(f.vendor) && /^(kvm|rhel|rhev|openstack|ovirt)/.test(f.product)) return hit('kvm')
  if (/^ovirt/.test(f.vendor) || /^ovirt/.test(f.product)) return hit('kvm')
  if (/^nutanix/.test(f.vendor) && /^ahv/.test(f.product)) return hit('kvm')
  if (/^standard pc \((i440fx|q35)/.test(f.product)) return hit('kvm')
  if (f.vendor === 'bochs' || f.bios === 'bochs') return hit('kvm')
  if (any(/^kvm$/)) return hit('kvm')

  return null
}
