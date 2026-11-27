// ---------------------------------------------------------------------------
// The Linux dialect: node_exporter on :9100, process-exporter on :9256, and
// the unidash agent's textfile metrics. One object, `linux`, keyed by role;
// metrics.js puts it into DIALECTS. The filters and joins below are the
// Linux-only parts; what every dialect shares is in promql.js.
// ---------------------------------------------------------------------------

import { RATE, perMachine, selector, since, sumPerMachine, sumRates, temps } from './promql.js'

// The machine's own connections only. Loopback carries no real traffic, and
// the interfaces container and VM runtimes create - Docker's docker0 and its
// br-* networks, one veth* per container, libvirt, LXC, Kubernetes CNIs - are
// the same bytes again on their way to a physical NIC: a Docker host
// (Vaishnavi, 2026-09-28) drew 28 lines where it has two connections.
// VPN tunnels (tun*, wg*, tailscale*) are kept: they are connections.
// Loop, RAM, optical and floppy devices are not disks anyone watches.
const REAL_DISKS = { device: ['!~', 'loop.*|ram.*|sr.*|fd.*'] }

const REAL_NICS = {
  device: ['!~', 'lo|docker[0-9]+|br-[0-9a-f]+|veth.*|virbr.*|vnet[0-9]+|lxcbr.*|lxc.*|podman.*|cni.*|flannel.*|cali.*|vxlan.*|kube.*|cilium.*|weave.*|tunl0'],
}
// Pseudo-filesystems are not disks, and neither are remote shares (nfs,
// cifs, fuse) or the initramfs. The host's drives that WSL mounts over 9p or
// drvfs at /mnt/<letter> ARE kept: a WSL machine's own disk is a sparse file
// on the host's drive, so the host drive's fill is the real constraint on it
// and is what its card should report. WSL's second 9p mount, the driver
// store under /usr/lib/wsl, is the same host drive again and is dropped so
// it is not counted twice. The alert rules exclude 9p entirely instead: the
// host itself alerts on that drive, and a second alert from WSL would be the
// same fact twice.
const REAL_FS = {
  fstype: ['!~', 'tmpfs|overlay|squashfs|ramfs|rootfs|nfs.*|cifs|smb.*|fuse.*|autofs'],
  mountpoint: ['!~', '/usr/lib/wsl/.*'],
}

// An NVMe drive's hwmon entry has its Composite reading - the drive's own
// summary, which the NVMe spec requires and which the drive throttles on -
// and then the raw sensors behind it, "Sensor 1", "Sensor 2"; the agent
// publishes them all, and each drew a second line and a second panel row for
// the one disk. Only Composite is kept: over a week in this fleet Sensor 1
// stayed within 1°C of it, and a Sensor 2 that strayed 7°C is a spot on the
// board, not the drive's temperature. `unless` with no `on` drops exactly
// those series. (Windows needs none of this: its agent names one reading per
// drive, after the model.)
const NVME_RAW_SENSORS = { kind: 'ssd', sensor: ['=~', 'Sensor [0-9]+'] }
const oneReadingPerDrive = (expr, f) => `(${expr} unless ${temps({ ...f, ...NVME_RAW_SENSORS })})`

// The host drives mounted into a WSL machine, by drive letter. Their
// device is "C:\" rather than a block device, so they never join to
// node_disk_info and the per-kind storage split cannot place them; the specs
// panel lists them as their own rows instead.
const HOST_MOUNTS = { fstype: ['=~', '9p|drvfs'], mountpoint: ['=~', '/mnt/[a-zA-Z]'] }

// --- What each process group or service costs --------------------------------
// One expression per dialect, written once and grouped two ways: `by (name)`
// for the Services panel's list of one scrape (usageCpu, usageMemory), and
// `by (instance, name)` for the Top processes chart (processCpu,
// processMemory), whose history spans address changes and is folded per
// address (foldAddresses) - summing across addresses first would add a
// machine scraped at two of them to itself. See the dialects below for what
// each expression measures.
const linuxProcessCpu = (f, by) =>
  `sum by (${by}) (rate(${selector('namedprocess_namegroup_cpu_seconds_total', f)}${RATE})) * 100`
const linuxProcessMemory = (f, by) =>
  `sum by (${by}) (${selector('namedprocess_namegroup_memory_bytes', { memtype: 'resident', ...f })})`

// The boot selector; see `since` in promql.js for why it is one selector.
const LINUX_BOOT = (f) => selector('node_boot_time_seconds', f)

// --- Filesystems, resolved to the disk underneath them ----------------------
//
// A filesystem reports the partition it lives on (`/dev/nvme0n1p3`), while
// node_disk_info reports the whole disk (`nvme0n1`) and whether it spins. To
// ask "how full are the SSDs", the two have to be joined, and that means
// deriving the parent disk's name from the partition's: drop `/dev/`, then trim
// the partition suffix - `p3` for NVMe, trailing digits for sd/vd/hd/xvd. A
// device that is already a whole disk passes through all three untouched.
const diskOfFilesystem = (expr) =>
  // Parenthesised on the way in: callers pass expressions like "a - b", and
  // `*` binds tighter than `-`, so an unwrapped one would join only its right
  // half and quietly compute something else.
  `label_replace(label_replace(label_replace((${expr}), "disk", "$1", "device", "/dev/(.*)"), "disk", "$1", "disk", "(nvme[0-9]+n[0-9]+)p[0-9]+"), "disk", "$1", "disk", "(sd[a-z]+|vd[a-z]+|hd[a-z]+|xvd[a-z]+)[0-9]+")`

// The kind of disk a filesystem sits on: `kind` is the kernel's `rotational`
// flag ("0" solid-state, "1" spinning) except for a disk whose model names it
// as virtual - Hyper-V and WSL present their VHDX files as "Virtual_Disk" and
// flag them rotational, which would file a file on an SSD under HDD. Those
// become kind "virtual", and the specs panel says so rather than guessing.
const diskKinds = (f) =>
  `label_replace(label_replace(label_replace(${selector('node_disk_info', f)}, "disk", "$1", "device", "(.*)"), "kind", "$1", "rotational", "(.*)"), "kind", "virtual", "model", "Virtual.*")`

// Split by that kind, which is the whole point of the join. Filesystems that
// resolve to no disk - the host mounts above, rootfs, network mounts - match
// nothing and drop out of the split; the host mounts get their own rows.
const byDiskKind = (expr, f) =>
  sumPerMachine(
    `${diskOfFilesystem(expr)} * on (instance, disk) group_left(kind) max by (instance, disk, kind) (${diskKinds(f)})`,
    'server_id, kind'
  )

// One filesystem can be mounted in several places (a WSL root is mounted twice),
// and summing the raw series counts its capacity once per mount. Collapsing to
// one value per device first is what stops a 1TB disk reading as 2TB.
// `instance` is kept alongside the id because byDiskKind joins this result
// with node_disk_info on (instance, disk).
const perDevice = (metric, f) =>
  `max by (server_id, instance, device) (${selector(metric, { ...REAL_FS, ...f })})`

export const linux = {
  label: 'Linux',
  exporter: 'Node Exporter',
  port: 9100,
  cpu: (f) =>
    `100 - (avg by (server_id, server_name) (rate(${selector('node_cpu_seconds_total', { mode: 'idle', ...f })}${RATE})) * 100)`,
  memory: (f) =>
    `(1 - ${selector('node_memory_MemAvailable_bytes', f)} / ${selector('node_memory_MemTotal_bytes', f)}) * 100`,
  disk: (f) =>
    `100 - (${selector('node_filesystem_avail_bytes', { ...REAL_FS, ...f })} / ${selector('node_filesystem_size_bytes', { ...REAL_FS, ...f })} * 100)`,
  // The whole machine's storage as one number - every real filesystem's used
  // bytes over every real filesystem's capacity - which is what the fleet
  // card's Disk ring shows. `disk` above stays per-mountpoint, because the
  // detail panel and the alert rules both want the fullest volume named.
  //
  // Folded `by (server_id, device)` and not by instance: a machine with two
  // addresses reports the same filesystems twice, and summing the raw series
  // would read its capacity as double.
  diskOverall: (f) =>
    `100 * (1 - sum by (server_id) (max by (server_id, device) (${selector('node_filesystem_avail_bytes', { ...REAL_FS, ...f })})) / sum by (server_id) (max by (server_id, device) (${selector('node_filesystem_size_bytes', { ...REAL_FS, ...f })})))`,
  diskIo: (f) => `rate(${selector('node_disk_io_time_seconds_total', { ...REAL_DISKS, ...f })}${RATE}) * 100`,
  diskRead: (f) => `rate(${selector('node_disk_read_bytes_total', { ...REAL_DISKS, ...f })}${RATE})`,
  diskWrite: (f) => `rate(${selector('node_disk_written_bytes_total', { ...REAL_DISKS, ...f })}${RATE})`,
  netRx: (f) => `rate(${selector('node_network_receive_bytes_total', { ...REAL_NICS, ...f })}${RATE})`,
  netTx: (f) => `rate(${selector('node_network_transmit_bytes_total', { ...REAL_NICS, ...f })}${RATE})`,
  // Time spent per completed request, in ms; an idle disk (no requests) has
  // no latency rather than 0/0.
  diskLatency: (raw) => {
    const f = { ...REAL_DISKS, ...raw }
    return `(rate(${selector('node_disk_read_time_seconds_total', f)}${RATE}) + rate(${selector('node_disk_write_time_seconds_total', f)}${RATE})) * 1000 / ((rate(${selector('node_disk_reads_completed_total', f)}${RATE}) + rate(${selector('node_disk_writes_completed_total', f)}${RATE})) > 0)`
  },
  diskQueue: (f) => selector('node_disk_io_now', { ...REAL_DISKS, ...f }),
  netErrors: (f) =>
    sumRates(
      ['receive_errs', 'receive_drop', 'transmit_errs', 'transmit_drop'].map((n) => `node_network_${n}_total`),
      { ...REAL_NICS, ...f }
    ),
  // Share of every CPU's time, by mode: avg across CPUs, a line per mode.
  cpuWait: (f) =>
    `avg by (server_id, server_name, mode) (rate(${selector('node_cpu_seconds_total', { mode: ['=~', 'steal|iowait|irq|softirq'], ...f })}${RATE})) * 100`,
  // unidash-agent's PSI counter: seconds some task waited, per second.
  cpuPressure: (f) => `rate(${selector('node_pressure_cpu_waiting_seconds_total', f)}${RATE}) * 100`,
  load: (f) => selector('node_load1', f),
  loadTitle: 'Load average (1m)',
  uptime: (f) => since(LINUX_BOOT(f)),
  // The moment itself, not the duration since it: the specs panel asks "when
  // did this last restart", which is a fixed point a person can line up
  // against a change window or a patch night.
  bootTime: LINUX_BOOT,
  // --- Pending updates ---------------------------------------------------
  // From node_exporter's textfile collector - the apt/yum scripts in its
  // text_collector_examples, which this fleet runs as updates.prom.
  //
  // A different shape from Windows: the stock apt script reports *counts*,
  // not one series per update, so a Linux host can say "41 pending, 3 of
  // them security" but cannot name them. The panel handles both shapes
  // rather than pretending they are the same.
  //
  // `updates` is the exception: one series per pending package, carrying
  // the package name and the version it is moving to. Only hosts whose
  // textfile script publishes this have it, so a host without it still gets
  // the count and the panel says that names are not available.
  // apt on Debian/Ubuntu, yum/dnf on RHEL and its kin (unidash-agent emits
  // both under the same package/new_version labels).
  updates: (f) => perMachine(`${selector('apt_package_upgrade_info', f)} or ${selector('yum_package_upgrade_info', f)}`),
  // Summed because the upstream script emits one series per origin
  // (Debian-Security, Ubuntu-updates, ...) on some versions and a single
  // unlabelled series on others.
  updateCount: (f) =>
    sumPerMachine(`${selector('apt_upgrades_pending', f)} or ${selector('yum_upgrades_pending', f)}`, 'server_id, server_name'),
  updatesSecurity: (f) =>
    sumPerMachine(
      `${selector('apt_security_upgrades_pending', f)} or ${selector('yum_security_upgrades_pending', f)}`,
      'server_id, server_name'
    ),
  // Freshness is the mtime of the .prom file, not the scrape time: the
  // textfile collector re-reads the file on every scrape, so the scrape says
  // nothing about when apt last looked. Matched by filename, so a file named
  // something else reads as "never checked" while the counts still work.
  updatesCheckedAt: (f) =>
    `max by (server_id, server_name) (${selector('node_textfile_mtime_seconds', { file: ['=~', '.*(update|apt|yum).*'], ...f })})`,
  // When packages last changed, from apt's history log or rpm's install times.
  updatesInstalledAt: (f) => selector('updates_last_install_timestamp_seconds', f),
  // A package run has no one name; Windows names its KB.
  updatesLastInstalled: null,
  // Debian and friends drop a flag file after a kernel or libc update.
  // windows_exporter exposes no equivalent, so the chip is Linux-only.
  rebootRequired: (f) => selector('node_reboot_required', f),
  // No Linux equivalent, deliberately. Windows can say "the update collector
  // is on and erroring" because windows_exporter publishes a success flag per
  // collector. Linux updates arrive as a file, and the nearest signals are
  // both host-wide: node_textfile_scrape_error carries no `file` label (unlike
  // node_textfile_mtime_seconds, which does - see updatesCheckedAt above), so
  // a parse error in the temperature .prom would make this panel blame the
  // update script. The two commonest real failures - the script never
  // installed, or its timer stopped - leave that metric at 0 anyway.
  //
  // Null rather than the approximation: the same call as diskKinds on the
  // Windows dialect, where a guess dressed up as a fact would be worse than
  // admitting the gap.
  updatesCollectorStatus: null,

  // systemd is the Linux answer to the Windows service collector, and a
  // failed unit is the same question: something that should be up is not.
  // Needs node_exporter's --collector.systemd, which is off by default, so
  // hosts without it read as "not reporting" rather than "all healthy".
  servicesFailing: (f) => perMachine(`${selector('node_systemd_unit_state', { state: 'failed', ...f })} == 1`),
  servicesWatched: (f) =>
    `count by (server_id, server_name) (${perMachine(`${selector('node_systemd_unit_state', { state: 'active', ...f })} == 1`)})`,
  servicesLabel: 'systemd units',

  // --- What is running, and what it costs --------------------------------
  // From unidash-agent's process groups (namedprocess_*), on the host's own
  // port with everything else. These are groups by process name, not systemd
  // units, so the panel calls them processes rather than services.
  usageTitle: 'Processes',
  usageKey: 'groupname',
  usageList: (f) => selector('namedprocess_namegroup_num_procs', f),
  usageCpu: (f) => linuxProcessCpu(f, 'groupname'),
  // Resident set, which is the figure that answers "what is using the RAM".
  usageMemory: (f) => linuxProcessMemory(f, 'groupname'),
  // The same two per address, for the Top processes chart (topProcessesQuery).
  processCpu: (f) => linuxProcessCpu(f, 'instance, groupname'),
  processMemory: (f) => linuxProcessMemory(f, 'instance, groupname'),
  osInfo: (f) => selector('node_uname_info', f),

  // --- Specifications ----------------------------------------------------
  // What the machine *is*, rather than what it is doing: constants that only
  // change when someone changes the hardware. Counted from the per-CPU
  // series rather than read from node_cpu_info, which needs a collector that
  // is off by default - counting works wherever the CPU panel works.
  cores: (f) =>
    `count by (server_id) (count by (server_id, cpu) (${selector('node_cpu_seconds_total', f)}))`,
  memoryTotal: (f) => selector('node_memory_MemTotal_bytes', f),
  // Swap, for the Partitions list: the one "partition" that is not a disk.
  swapTotal: (f) => perMachine(selector('node_memory_SwapTotal_bytes', f)),
  swapFree: (f) => perMachine(selector('node_memory_SwapFree_bytes', f)),
  // Every real filesystem added up, matching what the disk percentage is a
  // percentage of.
  diskTotal: (f) => sumPerMachine(perDevice('node_filesystem_size_bytes', f)),
  // Used, not free: the same subtraction the disk percentage is built from,
  // so "X of Y occupied" and "Z% full" can never disagree.
  diskUsed: (f) =>
    `${sumPerMachine(perDevice('node_filesystem_size_bytes', f))} - ${sumPerMachine(perDevice('node_filesystem_avail_bytes', f))}`,
  // The same two numbers again, split by the kind of disk they sit on, so an
  // SSD filling up is not hidden inside a fleet of roomy spinning disks.
  // The label the storage split is keyed on. Linux can answer the question
  // directly - the kernel says whether each disk spins - so this is the
  // honest answer rather than an inference from the model name; a virtual
  // disk is called that, see diskKinds.
  diskGroupBy: 'kind',
  // The kernel answers this directly, so there is nothing to prefer over it.
  diskTotalByMedia: null,
  diskUsedByMedia: null,
  // uname already supplies the hostname and domain, so there is no separate
  // host-info series to read on Linux.
  hostInfo: null,
  // The CPU model, which needs node_exporter's --collector.cpu.info: it is
  // off by default and publishes nothing at all when it is. Asked for anyway,
  // so the row appears the moment a host turns it on rather than needing a
  // code change to notice.
  cpuInfo: (f) => selector('node_cpu_info', f),
  coresPhysical: null,
  coresLogical: null,
  // What the machine is, from DMI - the vendor's own name for the box.
  // windows_exporter has no equivalent without its `cs` collector.
  machineInfo: (f) => selector('node_dmi_info', f),
  diskTotalByKind: (f) => byDiskKind(perDevice('node_filesystem_size_bytes', f), f),
  diskUsedByKind: (f) =>
    byDiskKind(
      `${perDevice('node_filesystem_size_bytes', f)} - ${perDevice('node_filesystem_avail_bytes', f)}`,
      f
    ),
  // A host's drive mounted into this (WSL) machine, per drive letter: the
  // drive its own virtual disk actually lives on. Windows has no
  // equivalent; on a bare-metal Linux host these simply return nothing.
  diskHostTotal: (f) =>
    sumPerMachine(selector('node_filesystem_size_bytes', { ...HOST_MOUNTS, ...f }), 'server_id, mountpoint'),
  diskHostUsed: (f) =>
    sumPerMachine(`${selector('node_filesystem_size_bytes', { ...HOST_MOUNTS, ...f })} - ${selector('node_filesystem_avail_bytes', { ...HOST_MOUNTS, ...f })}`, 'server_id, mountpoint'),
  // --- Partitions ----------------------------------------------------------
  // Every real mount, one series each, for the Partitions popover and the
  // export (lib/partitions.js): capacity, space left, and the drives they
  // sit on. Per machine, so a laptop answering at two addresses lists each
  // mount once.
  partitions: (f) => perMachine(selector('node_filesystem_size_bytes', { ...REAL_FS, ...f })),
  partitionsFree: (f) => perMachine(selector('node_filesystem_avail_bytes', { ...REAL_FS, ...f })),
  partitionInfo: null,
  partitionDisks: (f) => perMachine(selector('node_disk_info', f)),
  // The distribution's own name for itself ("Ubuntu 26.04.1 LTS"), which
  // node_uname_info does not carry.
  distro: (f) => selector('node_os_info', f),

  // --- Temperatures ------------------------------------------------------
  // Every sensor the host's script classified, for the panel - one reading
  // per NVMe drive (oneReadingPerDrive).
  temperatures: (f) => perMachine(oneReadingPerDrive(temps(f), f)),
  agentHealth: (f) => perMachine(selector('unidash_temperature_source_info', f)),
  // The charts split the same readings in two: the chips (CPU, GPU,
  // memory) and the drives. One chart held them all and the drives' flat
  // 30-40 degree lines squashed the CPU's swings into the top of the plot.
  // Memory is deliberately NOT in here - see memoryTemperatures below.
  chipTemperatures: (f) => perMachine(temps({ kind: ['=~', 'cpu|gpu'], ...f })),
  memoryTemperatures: (f) => perMachine(temps({ kind: 'memory', ...f })),
  driveTemperatures: (f) => perMachine(oneReadingPerDrive(temps({ kind: ['=~', 'ssd|hdd'], ...f }), f)),
}
