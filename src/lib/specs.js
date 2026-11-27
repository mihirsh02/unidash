import { dialectFor, platformInfo } from '../metrics.js'
import { formatBytes, formatDateTime } from './format.js'
import { detectVirtualization } from './virtualization.js'

// The Specifications panel's rows, worked out from its one batch of queries
// (components/SpecsPanel.jsx draws them; lib/workbook.js exports them).

/**
 * "71.2 / 915.8 GB", or "103 GB / 1.08 TB" when the two need different units.
 *
 * Sharing one unit is what makes the pair readable at a glance: the eye
 * compares two bare numbers far faster than two numbers wearing different
 * suffixes. formatBytes picks a unit per value, so they only share one when
 * they happen to land in the same band - and when they do not, saying both is
 * better than forcing a unit and printing "0.1 / 1.08 TB".
 */
function occupancy(used, total) {
  if (total == null) return null
  const totalText = formatBytes(total)
  if (used == null) return totalText

  const usedText = formatBytes(used)
  const usedUnit = usedText.slice(usedText.lastIndexOf(' ') + 1)
  const totalUnit = totalText.slice(totalText.lastIndexOf(' ') + 1)

  if (usedUnit === totalUnit) {
    return `${usedText.slice(0, usedText.lastIndexOf(' '))} / ${totalText}`
  }
  return `${usedText} / ${totalText}`
}

// The kernel's rotational flag, plus "virtual" for a disk whose model says it
// is a VHDX behind a hypervisor - see diskKinds in metrics.js. A virtual disk
// is a sparse file whose ceiling is not real capacity, so it is named as such
// rather than filed under HDD because Hyper-V flags it as spinning.
const KIND_NAME = { '0': 'SSD', '1': 'HDD', virtual: 'Virtual disk' }

/**
 * SSD, HDD or neither, from a Windows drive's model name.
 *
 * Windows does not report the medium. windows_exporter's diskdrive collector
 * publishes the model, the caption and the device id, and nothing else - there
 * is no rotation rate, no media type, nothing to read the answer off. Linux
 * needs none of this: the kernel states it outright through `rotational`.
 *
 * So the name is matched against what names actually say, in two directions:
 *   - words that name the medium outright ("... NVMe ...", "Samsung SSD 870")
 *   - vendors and families that only ever meant one thing: Micron, Crucial,
 *     KIOXIA and SanDisk ship solid-state only, while Seagate's ST-prefixed
 *     models, HGST, Hitachi and Toshiba's MQ/DT/MG families are spinning disks.
 *
 * Anything that matches neither is called "Disk", not "HDD". Defaulting to HDD
 * is what put "2500 Micron 1024GB" - an NVMe SSD whose name never says so -
 * under the wrong heading. A drive we cannot identify should say so rather than
 * assert the more surprising of the two answers.
 *
 * This is a heuristic and will meet a model it has not seen. The deterministic
 * fix is a textfile collector on the host publishing MediaType from
 * `Get-PhysicalDisk`; with that in place this function can be retired.
 */
function nameForModel(model) {
  const m = (model || '').toLowerCase()

  if (/nvme|ssd|solid.?state/.test(m)) return 'SSD'
  if (/micron|crucial|kioxia|sk ?hynix|sandisk|samsung|intel ssdpe/.test(m)) return 'SSD'
  if (/^st\d|seagate|hgst|hitachi|barracuda|ironwolf|toshiba (mq|dt|mg|hd)|wdc wd|hdd|\d{4,5} ?rpm/.test(m)) {
    return 'HDD'
  }
  return 'Disk'
}

/**
 * Capacity and usage per kind of disk, from the two split queries.
 *
 * Paired on the grouping label rather than on position: the two queries are
 * separate round trips and either can come back first, short, or - on a machine
 * whose disks are all alike - with a single series. Several drives can map to
 * one kind, so capacities are added rather than overwritten. A kind with
 * capacity but no usable usage figure is still worth showing, so `used` may be
 * null while `total` may not.
 */
function splitByKind(totals, used, groupBy) {
  if (!totals?.length || !groupBy) return []

  const nameFor = (key) => {
    // `media_type` is already the answer, in Windows' own words. Only
    // "Unspecified" needs translating - it means the drive did not say.
    if (groupBy === 'media_type') return !key || key === 'Unspecified' ? 'Disk' : key
    if (groupBy === 'kind') return KIND_NAME[key] ?? `kind=${key}`
    return nameForModel(key)
  }

  const usedByKind = new Map()
  for (const row of used ?? []) {
    const name = nameFor(row.metric[groupBy])
    usedByKind.set(name, (usedByKind.get(name) ?? 0) + row.value)
  }

  const totalByKind = new Map()
  for (const row of totals) {
    const name = nameFor(row.metric[groupBy])
    totalByKind.set(name, (totalByKind.get(name) ?? 0) + row.value)
  }

  return [...totalByKind]
    .filter(([, total]) => total > 0)
    .map(([name, total]) => ({ name, total, used: usedByKind.get(name) ?? null }))
    // Alphabetical: a stable order beats whatever order the series came back
    // in, which would otherwise reshuffle the rows between refreshes.
    .sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * What a machine *is*, as opposed to what it is currently doing.
 *
 * Everything here comes from the same exporter as the graphs, so there is no
 * second source of truth to drift: the core count is counted from the very
 * series the CPU chart averages, and the memory and disk figures are the
 * denominators under the percentages on the cards. Read together, the panel
 * explains those percentages - 73% of 16 GB is a different problem from 73%
 * of 128 GB.
 *
 * A row whose metric the exporter does not publish is dropped rather than
 * shown as a dash: collectors differ between hosts and exporter versions, and
 * a short panel is more honest than a padded one.
 */
// What this panel will show to somebody who has not signed in.
//
// An ALLOW-list, not a deny-list. Every other row here is a specification of a
// real machine - its processor, its memory, its disks, its build number, the
// port its exporter answers on - and a deny-list would need extending every
// time a row is added, silently leaking until somebody noticed. Three rows
// survive because none of them helps anyone reach or fingerprint the box:
// which operating system it runs, which domain it is filed under, and when it
// last rebooted.
//
// The API withholds most of the underlying series from an anonymous caller
// anyway (backend/app/redact.py drops the `_info` families), so several of
// these rows would come back empty regardless. This is the part that does not
// depend on that: `Exporter` is built from a constant in this file, not from
// a metric, and would have gone on printing the port whatever the API did.
export const PUBLIC_SPEC_ROWS = new Set(['Operating system', 'Domain', 'Last reboot'])

/** Each fact the panel asks for, and the dialect role that answers it. */
export const SPEC_ROLES = {
  cores: 'cores',
  memory: 'memoryTotal',
  disk: 'diskTotal',
  diskUsed: 'diskUsed',
  diskTotalByKind: 'diskTotalByKind',
  diskUsedByKind: 'diskUsedByKind',
  diskTotalByMedia: 'diskTotalByMedia',
  diskUsedByMedia: 'diskUsedByMedia',
  hostTotal: 'diskHostTotal',
  hostUsed: 'diskHostUsed',
  distro: 'distro',
  osInfo: 'osInfo',
  hostInfo: 'hostInfo',
  cpuInfo: 'cpuInfo',
  coresPhysical: 'coresPhysical',
  coresLogical: 'coresLogical',
  machineInfo: 'machineInfo',
  bootTime: 'bootTime',
  // A network device's own line about itself (sysDescr).
  description: 'description',
  // For the Partitions window, not for a row of the panel.
  partitions: 'partitions',
  partitionsFree: 'partitionsFree',
  partitionInfo: 'partitionInfo',
  partitionDisks: 'partitionDisks',
  swapTotal: 'swapTotal',
  swapFree: 'swapFree',
}


/**
 * The panel's rows, as data: `[{ label, value, platform? }]`, value always
 * text. The Specifications panel draws them and the workbook export writes
 * them, so the two cannot disagree about what a machine is.
 *
 * @param rowsOf  (key of SPEC_ROLES) -> { data: [{ metric, value }] }
 */
export function specRows(server, rowsOf) {
  const dialect = dialectFor(server.os)
  const cores = rowsOf('cores')
  const memory = rowsOf('memory')
  const disk = rowsOf('disk')
  const diskUsed = rowsOf('diskUsed')
  const diskTotalByKind = rowsOf('diskTotalByKind')
  const diskUsedByKind = rowsOf('diskUsedByKind')
  const diskTotalByMedia = rowsOf('diskTotalByMedia')
  const diskUsedByMedia = rowsOf('diskUsedByMedia')
  const hostTotal = rowsOf('hostTotal')
  const hostUsed = rowsOf('hostUsed')
  const distro = rowsOf('distro')
  const osInfo = rowsOf('osInfo')
  const hostInfo = rowsOf('hostInfo')
  const cpuInfo = rowsOf('cpuInfo')
  const coresPhysical = rowsOf('coresPhysical')
  const coresLogical = rowsOf('coresLogical')
  const machineInfo = rowsOf('machineInfo')
  const bootTime = rowsOf('bootTime')
  const description = rowsOf('description')

  const first = (r) => (r.data.length ? r.data[0] : null)
  const value = (r) => first(r)?.value ?? null
  const labels = (r) => first(r)?.metric ?? {}

  const uname = labels(osInfo)
  const release = labels(distro)
  const host = labels(hostInfo)
  const cpu = labels(cpuInfo)
  const dmi = labels(machineInfo)

  // When this machine last came up, as a moment - the thing you line up
  // against a patch night or a change window.
  //
  // Only the moment. How long it has been up is the Uptime stat card directly
  // above this panel, from the same series (`uptime` is `time() - bootTime`),
  // and saying it twice on one screen invites the two to disagree by a minute
  // at a rounding boundary. The "reboot required" flag is likewise already a
  // chip in the Updates panel below, so it is not repeated here either.
  const bootedAt = value(bootTime)
  const lastReboot = bootedAt == null ? null : formatDateTime(bootedAt * 1000)

  // The vendor's name for the box. DMI calls the pair system_vendor and
  // product_name; the Windows textfile metric calls them manufacturer and
  // model. The model usually stands alone ("Latitude 3520"), so the vendor is
  // prefixed only when the model does not already say who made it.
  const vendor = dmi.system_vendor || dmi.manufacturer || ''
  const product = dmi.product_name || dmi.model || ''
  const machine = product
    ? product.toLowerCase().includes(vendor.split(' ')[0].toLowerCase())
      ? product
      : [vendor, product].filter(Boolean).join(' ')
    : null

  // What the machine runs on. The fleet has already decided (useFleet:
  // the kernel, then the firmware, then the agent's word), and that is
  // what the card and the header show; this row agrees with them. The one
  // addition is a machine that is down: the fleet reads the firmware at
  // `now`, when a silent host has no series left, while this panel reads it
  // at the moment the host was last seen - so a guest still says so here.
  const virtualization = server.virtualization || (server.os === 'network' ? null : detectVirtualization(dmi))
  const runsOnServer = { ...server, platform: server.platform || (virtualization ? 'vm' : null), virtualization }
  const runsOn = platformInfo(runsOnServer)

  // windows_cpu_info reports the WMI architecture code, not a name.
  const WIN_ARCH = { '0': 'x86', '5': 'ARM', '6': 'ia64', '9': 'x64', '12': 'ARM64' }

  // Logical processors from the CPU-info collector where it is enabled, else
  // the count of per-core series, which is always there.
  const logical = value(coresLogical) ?? value(cores)
  const physical = value(coresPhysical)

  // Windows has two ways to answer this and they are not equal. When the host
  // publishes its media types through the textfile collector, that is Windows'
  // own answer and it is used. Only a host that does not falls back to reading
  // the medium out of the drive's model name, which is a guess - and the guess
  // is what called an NVMe Micron a spinning disk.
  const split = diskTotalByMedia.data.length
    ? splitByKind(diskTotalByMedia.data, diskUsedByMedia.data, 'media_type')
    : splitByKind(diskTotalByKind.data, diskUsedByKind.data, dialect.diskGroupBy)

  // A WSL machine's real storage is the host drive its virtual disk lives on,
  // mounted at /mnt/<letter>. One row per drive, named by its letter, so the
  // panel reads "Host drive C:  101.0 / 254.9 GB" above the virtual disk's
  // own, notional, figures.
  const hostUsedBy = new Map(hostUsed.data.map((row) => [row.metric.mountpoint, row.value]))
  const hostDrives = hostTotal.data
    .map((row) => {
      const letter = (row.metric.mountpoint || '').replace(/^\/mnt\//, '').toUpperCase()
      return { name: `Host drive ${letter}:`, total: row.value, used: hostUsedBy.get(row.metric.mountpoint) ?? null }
    })
    .sort((a, b) => a.name.localeCompare(b.name))

  // Inventory facts first - they are true whether or not Prometheus has ever
  // scraped this host - then the measured ones.
  // The one address the machine is being read through: the one answering, or
  // for a machine that is down the one it last answered at (useFleet picks
  // it, and every panel on this page is scoped to it - see scopeFor). A
  // machine on wired and Wi-Fi at once answers at both, but it is one machine.
  // Every address, quiet ones included, is in the Addresses panel, which is
  // where they can be removed or promoted.
  const rows = [
    { label: 'Address', value: server.instance },
    // No serial number here, deliberately: the machine's BIOS serial is the
    // key an announcing agent identifies itself by, so it stays inside the
    // API and is neither returned to the browser nor shown.
    { label: 'Exporter', value: `${dialect.exporter} · port ${dialect.port}` },
    {
      label: 'Operating system',
      value: release.pretty_name || uname.product || dialect.label,
    },
    { label: 'Hostname', value: host.hostname || uname.nodename || null },
    // A network device's vendor, model and software in one line (sysDescr) -
    // the nearest SNMP has to the Kernel and Build rows below.
    { label: 'Description', value: labels(description).sysDescr || null },
    { label: 'Kernel', value: uname.release && !uname.product ? uname.release : null },
    {
      label: 'Build',
      value: uname.product ? uname.build_number && `build ${uname.build_number}` : null,
    },
    { label: 'Architecture', value: uname.machine || WIN_ARCH[cpu.architecture] || null },
    // uname answers "(none)" rather than an empty string on a host with no NIS
    // domain, which is not a domain and not worth a row.
    {
      label: 'Domain',
      value: [host.domain, uname.domainname].find((d) => d && d !== '(none)') || null,
    },
    { label: 'Last reboot', value: lastReboot },
    // The model where the exporter publishes one, and always the core counts.
    // Physical and logical differ on anything with hyperthreading, and the
    // difference is the point - 4 cores presenting as 8 is worth knowing.
    { label: 'Model', value: machine },
    // Only once there is something to say: "Own hardware" on a machine whose
    // firmware has not been read yet would be a guess, so the row waits for
    // the Model row's own data.
    // Text for the export; the panel draws the platform's mark from
    // `platform` in its place.
    {
      label: 'Runs on',
      value: runsOn ? runsOn.long : machine ? 'Own hardware' : null,
      platform: runsOn ? runsOnServer : null,
    },
    // windows_cpu_info calls it `name`; node_cpu_info calls it `model_name`.
    { label: 'Processor', value: cpu.name || cpu.model_name || null },
    {
      label: 'CPU',
      value:
        logical == null
          ? null
          : physical != null && physical !== logical
            ? `${physical} cores · ${logical} threads`
            : `${logical} logical core${logical === 1 ? '' : 's'}`,
    },
    { label: 'Memory', value: value(memory) != null ? formatBytes(value(memory)) : null },
    // Storage is reported per kind of disk. An SSD filling up is not the same
    // event as a spinning archive disk filling up, and one total hides which
    // of the two is happening.
    ...hostDrives.map(({ name, used, total }) => ({ label: name, value: occupancy(used, total) })),
    ...split.map(({ name, used, total }) => ({ label: name, value: occupancy(used, total) })),
    // Only when the per-disk split is unavailable - a host without the disk
    // collectors - so the capacity is still reported rather than lost.
    {
      label: 'Storage',
      value: split.length ? null : occupancy(value(diskUsed), value(disk)),
    },
  ].filter((row) => row.value)
  return rows
}
