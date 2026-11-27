// The Partitions list (lib/partitions.js), from the series production hosts
// actually publish: a Windows laptop with a lettered C: and D:, its EFI and
// recovery partitions, and an info series reported twice (with and without
// its label); a Linux box with /, /boot and /boot/efi on one NVMe drive.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parentDisk, partitionRows } from '../src/lib/partitions.js'
import { DIALECTS, roleQueries } from '../src/metrics.js'

const s = (metric, value) => ({ metric, value })

test('Windows: every volume, lettered first, with its label, file system and drive', () => {
  const rows = partitionRows('windows', {
    sizes: [
      s({ volume: 'HarddiskVolume5' }, 929038336),
      s({ volume: 'D:' }, 1000202043392),
      s({ volume: 'C:' }, 254900436992),
      s({ volume: 'HarddiskVolume2' }, 205520896),
    ],
    free: [s({ volume: 'C:' }, 81600000000), s({ volume: 'D:' }, 827900000000)],
    info: [
      s({ volume: 'D:', disk: '0', filesystem: 'NTFS' }, 1),
      s({ volume: 'D:', disk: '0', filesystem: 'NTFS', volume_name: 'New Volume' }, 1),
      s({ volume: 'C:', disk: '1', filesystem: 'NTFS' }, 1),
      s({ volume: 'HarddiskVolume2', disk: '1', filesystem: 'FAT32' }, 1),
    ],
    disks: [
      s({ disk: '0', model: 'TOSHIBA MQ04ABF100', media_type: 'HDD' }, 1),
      s({ disk: '1', model: 'KBG50ZNS256G NVMe KIOXIA 256GB', media_type: 'SSD' }, 1),
    ],
  })
  assert.deepEqual(rows.map((r) => r.name), ['C:', 'D:', 'HarddiskVolume2', 'HarddiskVolume5'])
  const [c, d, efi, recovery] = rows
  assert.equal(c.disk, 'KBG50ZNS256G NVMe KIOXIA 256GB')
  assert.equal(c.media, 'SSD')
  assert.equal(c.used, 254900436992 - 81600000000)
  assert.ok(Math.abs(c.percent - 67.99) < 0.01)
  // The labelled copy of D:'s info series wins.
  assert.equal(d.label, 'New Volume')
  assert.equal(d.media, 'HDD')
  assert.equal(efi.fs, 'FAT32')
  assert.equal(efi.system, true)
  // No free-space reading: size stands, usage is unknown rather than 100%.
  assert.equal(recovery.used, null)
  assert.equal(recovery.percent, null)
  assert.equal(recovery.disk, '')
})

test('Linux: each mount once, the root first and /boot last, on its drive', () => {
  const fs = (device, mountpoint, fstype) => ({ device, mountpoint, fstype })
  const rows = partitionRows('linux', {
    sizes: [
      s(fs('/dev/nvme0n1p1', '/boot/efi', 'vfat'), 1124999168),
      s(fs('/dev/nvme0n1p3', '/', 'ext4'), 97829425152),
      s(fs('/dev/nvme0n1p3', '/', 'ext4'), 97829425152),
      s(fs('/dev/sda1', '/data', 'xfs'), 1000000000000),
      s(fs('/dev/nvme0n1p2', '/boot', 'ext4'), 1929834496),
    ],
    free: [s(fs('/dev/nvme0n1p3', '/', 'ext4'), 40000000000)],
    disks: [
      s({ device: 'nvme0n1', model: 'P0327 Phison 1024GB', rotational: '0' }, 1),
      s({ device: 'sda', model: 'TOSHIBA_MQ04ABF100', rotational: '1' }, 1),
    ],
  })
  assert.deepEqual(rows.map((r) => r.name), ['/', '/data', '/boot', '/boot/efi'])
  assert.equal(rows[0].label, '/dev/nvme0n1p3')
  assert.equal(rows[0].media, 'SSD')
  assert.equal(rows[1].disk, 'TOSHIBA MQ04ABF100')
  assert.equal(rows[1].media, 'HDD')
  assert.equal(rows[2].system, true)
})

test('a WSL virtual disk is named virtual, not HDD', () => {
  const rows = partitionRows('linux', {
    sizes: [s({ device: '/dev/sdc', mountpoint: '/', fstype: 'ext4' }, 1)],
    disks: [s({ device: 'sdc', model: 'Virtual_Disk', rotational: '1' }, 1)],
  })
  assert.equal(rows[0].media, 'Virtual')
})

test('the parent disk of a partition, as the PromQL join derives it', () => {
  assert.equal(parentDisk('/dev/nvme0n1p3'), 'nvme0n1')
  assert.equal(parentDisk('/dev/sda2'), 'sda')
  assert.equal(parentDisk('/dev/xvdb1'), 'xvdb')
  assert.equal(parentDisk('/dev/sdc'), 'sdc')
  assert.equal(parentDisk('/dev/mapper/root'), 'mapper/root')
})

test('swap is one more row, last, marked, and not a disk', () => {
  const rows = partitionRows('linux', {
    sizes: [s({ device: '/dev/sda1', mountpoint: '/', fstype: 'ext4' }, 100)],
    swap: { total: [s({}, 16000217088)], free: [s({}, 9231200256)] },
  })
  assert.deepEqual(rows.map((r) => [r.name, r.swap]), [['/', false], ['Swap', true]])
  assert.equal(rows[1].used, 16000217088 - 9231200256)
  assert.equal(rows[1].media, 'memory')
  // Windows calls it the page file; a host reporting none lists none.
  assert.equal(partitionRows('windows', { swap: { total: [s({}, 4294967296)], free: [] } })[0].name, 'Page file')
  assert.deepEqual(partitionRows('windows', { swap: { total: [], free: [] } }), [])
  assert.deepEqual(partitionRows('linux', { swap: { total: [s({}, 0)] } }), [])
})

test('nothing reported, nothing listed', () => {
  assert.deepEqual(partitionRows('windows'), [])
  assert.deepEqual(partitionRows('linux', {}), [])
})

test('the partition queries are scoped to the machine and exist for every dialect', () => {
  for (const [os, dialect] of Object.entries(DIALECTS)) {
    for (const role of ['partitions', 'partitionsFree', 'partitionInfo', 'partitionDisks', 'swapTotal', 'swapFree']) {
      assert.ok(role in dialect, `${os} names ${role}`)
    }
  }
  const q = roleQueries({ id: 'abc123', os: 'windows', addresses: ['10.0.0.1'], port: 9182 })
  assert.match(q('partitions'), /server_id="abc123"/)
  // Every volume: the storage rows' filter on unlettered volumes is not here.
  assert.doesNotMatch(q('partitions'), /HarddiskVolume/)
  const l = roleQueries({ id: 'l1', os: 'linux', addresses: ['10.0.0.2'], port: 9100 })
  assert.match(l('partitions'), /fstype!~/)
})

test('the Windows page file is read from the pagefile collector, every file summed per machine', () => {
  const q = roleQueries({ id: 'w1', os: 'windows', addresses: ['10.0.0.1'], port: 9182 })
  // windows_exporter 0.31.8's names (docs/collector.pagefile.md), one series
  // per page file under a `file` label: summed, so two files are one row.
  assert.match(q('swapTotal'), /sum by \(server_id, instance\) \(windows_pagefile_limit_bytes\{[^}]*server_id="w1"/)
  assert.match(q('swapFree'), /sum by \(server_id, instance\) \(windows_pagefile_free_bytes\{/)
  // And the os collector's names for an exporter from before 0.30.
  assert.match(q('swapTotal'), / or .*windows_os_paging_limit_bytes/)
  assert.match(q('swapFree'), / or .*windows_os_paging_free_bytes/)
})
