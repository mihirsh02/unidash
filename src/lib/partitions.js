/**
 * Every partition a machine reports, one row each, for the Specifications
 * panel's Partitions popover and the workbook export.
 *
 * The panel's storage rows answer "how full is each KIND of disk" and leave
 * out what does not help with that question: Windows' unlettered system
 * partitions (EFI, recovery), and on Linux the individual mounts. This is the
 * other question - what is actually on the disks - so nothing real is
 * dropped here. Only what is not a partition at all stays out: the
 * pseudo-filesystems (tmpfs, overlay, squashfs) and network shares, which
 * the Linux query already filters (REAL_FS in metrics.js).
 *
 * Pure, so it is tested without Prometheus. Each input is the `data` of one
 * instant query (`[{ metric, value }]`):
 *
 *   sizes  capacity per volume / mount       windows_logical_disk_size_bytes,
 *                                            node_filesystem_size_bytes
 *   free   space left, same keys             windows_logical_disk_free_bytes,
 *                                            node_filesystem_avail_bytes
 *   info   Windows only: file system, label  windows_logical_disk_info
 *          and the disk index of each volume
 *   disks  the drives: model, and SSD/HDD    unidash_physical_disk_info (Windows,
 *          where the host says               by index), node_disk_info (Linux,
 *                                            by device)
 *   swap   { total, free }: swap on Linux,   node_memory_Swap*_bytes,
 *          the page file on Windows          windows_pagefile_{limit,free}_bytes
 *          (every page file, summed)         (the pagefile collector; the os
 *                                            collector's paging_* before 0.30)
 *
 * Swap is listed last, as one more row: it is the one "partition" that is
 * not a disk, and the reader asking "what is on this machine's storage"
 * wants it in the same list. `swap: true` marks it so a total of disk space
 * can leave it out.
 *
 * @returns {{ name, label, fs, disk, media, size, used, free, percent, system, swap }[]}
 */
export function partitionRows(os, { sizes = [], free = [], info = [], disks = [], swap = null } = {}) {
  const rows = os === 'windows' ? windowsRows(sizes, free, info, disks) : linuxRows(sizes, free, disks)
  const swapRow = swapOf(os, swap)
  return swapRow ? [...rows, swapRow] : rows
}

function swapOf(os, swap) {
  const total = finite(swap?.total?.[0]?.value)
  if (!total) return null
  const left = finite(swap?.free?.[0]?.value)
  return {
    ...row({ name: os === 'windows' ? 'Page file' : 'Swap', media: 'memory', size: total, left }),
    swap: true,
  }
}

const finite = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)

function row({ name, label, fs, disk, media, size, left, system = false }) {
  const used = size != null && left != null ? Math.max(0, size - left) : null
  return {
    name,
    label: label || '',
    fs: fs || '',
    disk: disk || '',
    media: media || '',
    size,
    used,
    free: left,
    percent: size && used != null ? (used / size) * 100 : null,
    system,
    swap: false,
  }
}

// --- Windows ----------------------------------------------------------------

// A volume with no letter is named after its device, "HarddiskVolume2". Those
// are the EFI and recovery partitions Windows keeps out of Explorer; they are
// listed, but last and marked, because nobody stores anything on them.
const LETTERED = /^[A-Z]:$/i

function windowsRows(sizes, free, info, disks) {
  const freeBy = new Map(free.map((r) => [r.metric.volume, finite(r.value)]))

  // One info series per volume - except that an exporter upgrade, or two
  // addresses answering with different versions, can report the same volume
  // with and without its label. The one that says more wins.
  const infoBy = new Map()
  for (const r of info) {
    const m = r.metric || {}
    const had = infoBy.get(m.volume)
    if (!had || Object.keys(m).length > Object.keys(had).length) infoBy.set(m.volume, m)
  }
  const diskBy = new Map(disks.map((r) => [String(r.metric.disk), r.metric]))

  const seen = new Set()
  const rows = []
  for (const r of sizes) {
    const volume = r.metric.volume
    if (!volume || seen.has(volume)) continue
    seen.add(volume)
    const meta = infoBy.get(volume) || {}
    const drive = meta.disk != null ? diskBy.get(String(meta.disk)) : null
    const media = drive?.media_type && drive.media_type !== 'Unspecified' ? drive.media_type : ''
    rows.push(
      row({
        name: volume,
        label: meta.volume_name,
        fs: meta.filesystem,
        disk: drive?.model || (meta.disk != null ? `Disk ${meta.disk}` : ''),
        media,
        size: finite(r.value),
        left: freeBy.get(volume) ?? null,
        system: !LETTERED.test(volume),
      })
    )
  }
  return rows.sort(
    (a, b) => Number(a.system) - Number(b.system) || a.name.localeCompare(b.name, undefined, { numeric: true })
  )
}

// --- Linux ------------------------------------------------------------------

// The whole disk a partition lives on, the same walk diskOfFilesystem does in
// PromQL: /dev/nvme0n1p3 -> nvme0n1, /dev/sda2 -> sda.
export function parentDisk(device) {
  const d = String(device || '').replace(/^\/dev\//, '')
  const nvme = d.match(/^(nvme\d+n\d+)p\d+$/)
  if (nvme) return nvme[1]
  const plain = d.match(/^((?:sd|vd|hd|xvd)[a-z]+)\d+$/)
  return plain ? plain[1] : d
}

// What the kernel says about the drive: rotational 0 is solid-state. Hyper-V's
// and WSL's virtual disks say they spin; calling one an HDD would be wrong in
// the other direction, so they are named for what they are.
function linuxMedia(meta) {
  if (!meta) return ''
  if (/^virtual/i.test(meta.model || '')) return 'Virtual'
  if (meta.rotational === '0') return 'SSD'
  if (meta.rotational === '1') return 'HDD'
  return ''
}

function linuxRows(sizes, free, disks) {
  const key = (m) => `${m.device}\u0000${m.mountpoint}`
  const freeBy = new Map(free.map((r) => [key(r.metric), finite(r.value)]))
  const diskBy = new Map(disks.map((r) => [r.metric.device, r.metric]))

  const seen = new Set()
  const rows = []
  for (const r of sizes) {
    const m = r.metric || {}
    if (!m.mountpoint || seen.has(key(m))) continue
    seen.add(key(m))
    const drive = diskBy.get(parentDisk(m.device))
    rows.push(
      row({
        name: m.mountpoint,
        label: m.device,
        fs: m.fstype,
        disk: drive?.model ? drive.model.replace(/_/g, ' ') : '',
        media: linuxMedia(drive),
        size: finite(r.value),
        left: freeBy.get(key(m)) ?? null,
        // /boot and /boot/efi are the Linux counterparts of Windows' system
        // partitions: real, small, and never where anything is kept.
        system: /^\/boot(\/|$)/.test(m.mountpoint),
      })
    )
  }
  // The root first, then by mount point, with /boot last like Windows'
  // system partitions.
  return rows.sort(
    (a, b) =>
      Number(a.system) - Number(b.system) ||
      Number(b.name === '/') - Number(a.name === '/') ||
      a.name.localeCompare(b.name)
  )
}
