// ---------------------------------------------------------------------------
// Platforms: what a machine runs on, when it is not its own hardware
// ---------------------------------------------------------------------------
// Orthogonal to the dialect. A WSL distribution is Linux - same exporter,
// same queries - but it lives inside a Windows machine and is gone when
// that machine is. The inventory carries `platform` when the machine's own
// agent said so; for a row that never announces, the kernel gives it away.
// A virtual machine is the same idea one level down: same OS, same queries,
// but on hardware that is somebody's software - named by the firmware table
// the hypervisor hands it (lib/virtualization.js).

// Imported with its extension so this module also loads under plain Node -
// the test runner (tests/) loads it through metrics.js, and Node's ESM
// resolver does not guess extensions the way Vite does.
import { detectVirtualization } from '../lib/virtualization.js'

export const PLATFORMS = {
  wsl: { label: 'WSL', long: 'Windows Subsystem for Linux' },
  vm: { label: 'VM', long: 'Virtual machine' },
}

/** WSL kernels are Microsoft builds: "6.6.87.2-microsoft-standard-WSL2". */
export function isWslKernel(release) {
  return /microsoft|wsl/i.test(release || '')
}

/** Whether the DMI labels name anything at all - a maker, a product, a BIOS. */
const hasFirmware = (machine) =>
  !!machine && Object.values(machine).some((v) => typeof v === 'string' && v.trim() !== '')

/**
 * What to call the machine's platform, worked out from the machine itself.
 * In order: a WSL kernel; a hypervisor's firmware (`machine`, the DMI
 * labels); firmware that names a real maker, which is hardware whatever the
 * inventory says. Only a machine with no firmware to read - never scraped, or
 * silent - falls back to the inventory, which is what its own agent announced
 * (the WSL agent says so when it registers). Otherwise null: hardware.
 *
 * There is no admin override any more. The inventory can still carry a value
 * written by hand in an older release; detection outranks it, so a wrong
 * guess cannot stick. An SNMP device has no firmware table to read, and a
 * Windows box no Linux kernel, so each check only asks the dialect that can
 * answer.
 */
export function platformOf(server, kernel, machine) {
  if (server?.os === 'linux' && isWslKernel(kernel)) return 'wsl'
  if (server?.os !== 'network') {
    if (detectVirtualization(machine)) return 'vm'
    if (hasFirmware(machine)) return null
  }
  if (server?.platform && PLATFORMS[server.platform]) return server.platform
  return null
}

/**
 * Everything the page draws for a machine's platform, in one place so the
 * card, the server menu, the detail header and the Specifications row name
 * it the same way: which mark (`icon`: wsl, vm or cloud), the short word, and
 * the long form for a tooltip or an accessible name. null for a machine on
 * its own hardware.
 *
 * `server.virtualization` is what the firmware said (useFleet), and names the
 * hypervisor even when the platform was set by hand: an admin saying "this is
 * a VM" does not stop the page from knowing it is a VMware one.
 */
export function platformInfo(server) {
  const key = server?.platform
  if (key === 'wsl') return { key, icon: 'wsl', label: PLATFORMS.wsl.label, long: PLATFORMS.wsl.long, name: null }
  if (key !== 'vm') return null
  const virt = server.virtualization || null
  // A hypervisor guest's mark says which OS is in the box: vm-linux,
  // vm-windows - and its long form says it in words, so a tooltip reads
  // "Linux · Virtual machine · VMware" rather than leaving the OS to the icon.
  const guest = { linux: 'Linux', windows: 'Windows' }[server.os]
  const vmIcon = guest ? `vm-${server.os}` : 'vm'
  const long = (what) => (guest ? `${guest} · ${what}` : what)
  if (!virt) return { key, icon: vmIcon, label: PLATFORMS.vm.label, long: long(PLATFORMS.vm.long), name: null }
  return {
    key,
    icon: virt.cloud ? 'cloud' : vmIcon,
    label: virt.name,
    long: long(`${virt.cloud ? 'Cloud virtual machine' : 'Virtual machine'} · ${virt.name}`),
    name: virt.name,
  }
}
