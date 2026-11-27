// ---------------------------------------------------------------------------
// The Windows dialect: windows_exporter on :9182 and the unidash agent's
// textfile metrics. One object, `windows`, keyed by role; metrics.js puts it
// into DIALECTS. The filters and joins below are the Windows-only parts; what
// every dialect shares is in promql.js.
// ---------------------------------------------------------------------------

// Imported with its extension so this module also loads under plain Node -
// the test runner (tests/) loads it through metrics.js, and Node's ESM
// resolver does not guess extensions the way Vite does.
import { SERVICE_IGNORE } from '../config.js'
import { RATE, perMachine, selector, since, sumPerMachine, sumRates, temps } from './promql.js'

// One `name!~"..."` matcher covering every service we do not want to hear about.
// Applied inside the query so the browser never receives the noise, rather than
// filtered after the fact.
const IGNORED_SERVICES = { name: ['!~', SERVICE_IGNORE.join('|')] }

// windows_exporter reports every volume including unlettered system/recovery
// partitions (HarddiskVolume2, HarddiskVolume5). They are small, always near
// full, and would otherwise dominate the disk panel and trip disk alerts.
const REAL_VOLUMES = { volume: ['!~', 'HarddiskVolume.*'] }

// What each service costs, in the same two groupings as the Linux process
// groups - see linuxProcessCpu in linux.js for why there are two.
//
// Each process's counter is first smoothed to the median of its last three
// samples (quantile_over_time over 90s, at the 30s scrape interval), and the
// slope is taken over that (deriv, per second, so widenRate can stretch the
// [5m:30s] window to a long chart's step with nothing to rescale). windows_exporter now and then reports
// another process's counter for ONE scrape: CryptSvc's went 5.2, 318.5, 5.2
// seconds on 2026-09-26, and for the 30 seconds that sample was the newest
// in the window, delta() read it as 104% of a core - on every service in
// that svchost, and on windows_exporter itself, at once. The median drops a
// single wild sample in either direction and costs one sample of lag.
// Checked with promtool against that exact sequence: 116% before, 0 after,
// and a process really using one core still reads 100%.
const windowsServiceCpu = (f, by) =>
  `sum by (${by}) (((sum by (instance, process_id) (deriv(quantile_over_time(0.5, ${selector('windows_process_cpu_time_total', f)}[90s])[5m:30s]))) >= 0 <= on (instance) group_left() count by (instance) (${selector('windows_cpu_time_total', { mode: 'idle', ...f })})) * on (instance, process_id) group_right() (${selector('windows_service_process', f)} * 0 + 1)) * 100`
const windowsServiceMemory = (f, by) =>
  `sum by (${by}) (${selector('windows_process_working_set_bytes', f)} * on (instance, process_id) group_right() (${selector('windows_service_process', f)} * 0 + 1))`

// The boot selector; see `since` in promql.js for why it is one selector.
const WINDOWS_BOOT = (f) => selector('windows_system_boot_time_timestamp', f)

// Windows walks the other way round: a volume knows its disk *index*, and
// the agent's unidash_physical_disk_info is keyed by that index, carrying the
// drive's model and media type. Volumes with no drive letter (EFI, recovery)
// are already filtered out by the caller. By model, for the fallback below.
const byDriveModel = (expr, f) =>
  sumPerMachine(
    `((${expr}) * on (instance, volume) group_left(disk) ${selector('windows_logical_disk_info', f)}) * on (instance, disk) group_left(model) ${selector('unidash_physical_disk_info', f)}`,
    'server_id, model'
  )

// The authoritative version of the same walk: the drive's media type as
// Windows reports it (Get-PhysicalDisk), rather than guessed from its model.
const byDriveMedia = (expr, f) =>
  sumPerMachine(
    `((${expr}) * on (instance, volume) group_left(disk) ${selector('windows_logical_disk_info', f)}) * on (instance, disk) group_left(media_type) ${selector('unidash_physical_disk_info', f)}`,
    'server_id, media_type'
  )

// Windows additionally has the exporter's own `thermalzone` collector, which
// is cheap and needs no script. ACPI zones are the platform's view of the
// CPU/board temperature, so they are filed under `cpu` with the zone path as
// the sensor name; the script's readings, where the host has them, sit next
// to them.
const windowsThermalZones = (f) =>
  `label_replace(label_replace(${selector('windows_thermalzone_temperature_celsius', f)}, "kind", "cpu", "", ""), "sensor", "$1", "name", "(.*)")`

export const windows = {
  label: 'Windows',
  exporter: 'Windows Exporter',
  port: 9182,
  cpu: (f) =>
    `100 - (avg by (server_id, server_name) (rate(${selector('windows_cpu_time_total', { mode: 'idle', ...f })}${RATE})) * 100)`,
  memory: (f) =>
    `(1 - ${selector('windows_memory_available_bytes', f)} / ${selector('windows_memory_physical_total_bytes', f)}) * 100`,
  disk: (f) =>
    `100 - (${selector('windows_logical_disk_free_bytes', { ...REAL_VOLUMES, ...f })} / ${selector('windows_logical_disk_size_bytes', { ...REAL_VOLUMES, ...f })} * 100)`,
  // Every real volume added up - see the Linux twin for why this exists and
  // why it folds by volume rather than by instance.
  diskOverall: (f) =>
    `100 * (1 - sum by (server_id) (max by (server_id, volume) (${selector('windows_logical_disk_free_bytes', { ...REAL_VOLUMES, ...f })})) / sum by (server_id) (max by (server_id, volume) (${selector('windows_logical_disk_size_bytes', { ...REAL_VOLUMES, ...f })})))`,
  // No direct io_time equivalent: idle_seconds is the inverse, so busy% is
  // 100 - idle%.
  diskIo: (f) =>
    `100 - (rate(${selector('windows_logical_disk_idle_seconds_total', { ...REAL_VOLUMES, ...f })}${RATE}) * 100)`,
  diskRead: (f) => `rate(${selector('windows_logical_disk_read_bytes_total', { ...REAL_VOLUMES, ...f })}${RATE})`,
  diskWrite: (f) => `rate(${selector('windows_logical_disk_write_bytes_total', { ...REAL_VOLUMES, ...f })}${RATE})`,
  netRx: (f) => `rate(${selector('windows_net_bytes_received_total', f)}${RATE})`,
  netTx: (f) => `rate(${selector('windows_net_bytes_sent_total', f)}${RATE})`,
  // unidash-agent's disk counters: time per completed request in ms (an idle
  // volume has none rather than 0/0) and requests in flight.
  diskLatency: (f) => {
    const v = { ...REAL_VOLUMES, ...f }
    return `(rate(${selector('windows_logical_disk_read_seconds_total', v)}${RATE}) + rate(${selector('windows_logical_disk_write_seconds_total', v)}${RATE})) * 1000 / ((rate(${selector('windows_logical_disk_reads_total', v)}${RATE}) + rate(${selector('windows_logical_disk_writes_total', v)}${RATE})) > 0)`
  },
  diskQueue: (f) => selector('windows_logical_disk_requests_queued', { ...REAL_VOLUMES, ...f }),
  // The drives under the volumes, one line each (disk="0", "1", ...).
  physicalDiskBusy: (f) => `100 - (rate(${selector('windows_physical_disk_idle_seconds_total', f)}${RATE}) * 100)`,
  physicalDiskThroughput: (f) =>
    `rate(${selector('windows_physical_disk_read_bytes_total', f)}${RATE}) + rate(${selector('windows_physical_disk_write_bytes_total', f)}${RATE})`,
  netErrors: (f) =>
    sumRates(
      ['received_errors', 'received_discarded', 'outbound_errors', 'outbound_discarded'].map((n) => `windows_net_packets_${n}_total`),
      f
    ),
  // Windows has no load average. Processor queue length is the accepted
  // analogue: threads waiting on a core.
  // Deferred procedure calls and interrupts: drivers' time, a line each.
  cpuWait: (f) =>
    `avg by (server_id, server_name, mode) (rate(${selector('windows_cpu_time_total', { mode: ['=~', 'dpc|interrupt'], ...f })}${RATE})) * 100`,
  load: (f) => selector('windows_system_processor_queue_length', f),
  loadTitle: 'Processor queue length',
  uptime: (f) => since(WINDOWS_BOOT(f)),
  // See bootTime on the Linux dialect.
  bootTime: WINDOWS_BOOT,

  // Windows Update, from windows_exporter's `update` collector. It publishes
  // one info series per pending update, so the presence of a series *is* the
  // pending state - no series means nothing is waiting, which is why the
  // panel also reads updatesCheckedAt: without it there is no way to tell
  // "nothing pending" from "the collector never ran".
  //
  // `updates` keeps the raw series because their labels carry the update's
  // name (title/id) and Microsoft's severity; updateCount folds them into one
  // number per host. server_name is preserved in the grouping so the summary
  // can say "app-01" rather than "10.0.2.13:9182".
  updates: (f) => perMachine(selector('windows_update_pending_info', f)),
  updateCount: (f) =>
    `count by (server_id, server_name) (${perMachine(selector('windows_update_pending_info', f))})`,
  updatesCheckedAt: (f) => selector('windows_update_scrape_timestamp_seconds', f),
  // Written by the UniDash agent from the newest hotfix's InstalledOn.
  updatesInstalledAt: (f) => selector('updates_last_install_timestamp_seconds', f),
  // ...and which update that was: its title and KB number, as labels.
  updatesLastInstalled: (f) => selector('windows_update_last_install_info', f),
  // Windows carries a severity on each pending update instead of a separate
  // security count, and windows_exporter exposes no reboot-pending flag.
  updatesSecurity: null,
  rebootRequired: null,
  // Enabled but failing, which is not the same as switched off and does not
  // look different from it: a collector that errors publishes no series at
  // all, so the panel sees the same nothing either way and would otherwise
  // tell someone to enable a collector that is already on.
  //
  // windows_exporter publishes a success flag per collector whether or not
  // that collector produced anything, so this is the one signal that
  // separates the two cases. Seen on this fleet: the `update` collector
  // erroring on every scrape with the Windows Update Agent's search throwing,
  // for hours, behind a panel that read "is the collector enabled?".
  //
  // The raw flag, not `== 0`: its absence is a third state, and a panel that
  // can only see "failing or not" has to guess which of the other two it is
  // looking at. 0 is on and erroring, 1 is on and fine, missing means the
  // collector is not in the enabled list or the host is not being scraped -
  // three different things to tell an operator, and only the metric knows
  // which.
  updatesCollectorStatus: (f) =>
    selector('windows_exporter_collector_success', { collector: 'update', ...f }),

  // Services, from the `service` collector. The interesting set is not every
  // service - a host runs a couple of hundred - but the ones Windows was told
  // to start automatically and which are not running. `unless` is a set
  // operation: take the auto-start services, remove those whose state is
  // running, and what is left is the problem. Filtering server-side matters
  // here; the alternative is shipping ~200 series per host to the browser on
  // every refresh only to discard almost all of them.
  servicesFailing: (f) =>
    `${selector('windows_service_start_mode', { start_mode: 'auto', ...IGNORED_SERVICES, ...f })} == 1` +
    ` unless on (instance, name) ${selector('windows_service_state', { state: 'running' })} == 1`,
  servicesWatched: (f) =>
    `count by (server_id, server_name) (${perMachine(`${selector('windows_service_start_mode', { start_mode: 'auto', ...IGNORED_SERVICES, ...f })} == 1`)})`,
  servicesLabel: 'auto-start services',

  // --- What each service costs -------------------------------------------
  // windows_service_process ties a service to the PID hosting it, and the
  // process collector measures that PID. Joined on process_id, that gives a
  // per-service figure.
  //
  // One caveat the numbers cannot express: svchost hosts many services in a
  // single process - five in one, on this fleet - and the process collector
  // measures the process, not the services inside it. Each of those services
  // is therefore shown its host process's usage, not its own share. The panel
  // says so rather than pretending the split is known.
  //
  // `* 0 + 1` turns the service series into a plain multiplier: its value is
  // a start timestamp, and multiplying by that would be meaningless.
  usageTitle: 'Services',
  usageKey: 'name',
  usageList: (f) =>
    `max by (server_id, server_name, name, display_name) (${selector('windows_service_state', { state: 'running', ...f })} == 1)`,
  // delta, not rate, and bounded. windows_exporter now and then reports
  // another process's counter under a PID for one scrape - 0.375s, then
  // 2637.8s, then 0.375s again - and rate reads each drop back as a
  // counter reset and adds the whole jump: SensorService showed 2349% of a
  // core on an 8-thread laptop, Dnscache 525% when it was using 0.4%. A
  // PID's counter never really resets (a new process is a new series), so
  // delta over the window is the honest figure and a spike inside it
  // cancels out. A spike at either end of the window still survives
  // delta: negative at the start, far beyond the machine at the end - so
  // anything below zero or above the logical core count is dropped for
  // that refresh rather than shown.
  usageCpu: (f) => windowsServiceCpu(f, 'name'),
  usageMemory: (f) => windowsServiceMemory(f, 'name'),
  // Per service over time, for the Top processes chart - the same delta
  // and the same bounds, so a PID glitch is dropped there as it is here.
  processCpu: (f) => windowsServiceCpu(f, 'instance, name'),
  processMemory: (f) => windowsServiceMemory(f, 'instance, name'),
  // Build number and edition, for the detail header. Pairs with the updates
  // panel: "KB5034123 pending" means more next to the build it applies to.
  osInfo: (f) => selector('windows_os_info', f),

  // --- Specifications ----------------------------------------------------
  // windows_exporter's `cs` collector would give logical processors and
  // physical memory directly, but it is not enabled on this fleet, so cores
  // are counted from the per-core CPU series the CPU panel already uses.
  cores: (f) =>
    `count by (server_id) (count by (server_id, core) (${selector('windows_cpu_time_total', f)}))`,
  memoryTotal: (f) => selector('windows_memory_physical_total_bytes', f),
  // The page file. windows_exporter moved it from the os collector
  // (windows_os_paging_*) to a pagefile collector of its own in 0.30, off
  // by default; setup-windows-exporter.ps1 turns it on. The pinned 0.31.8
  // publishes windows_pagefile_limit_bytes and _free_bytes with a `file`
  // label, one series per page file, so they are summed per machine - a
  // host with page files on C: and D: has one Page file row, their total.
  // The os collector's names are still read for a host on an exporter from
  // before 0.30, and a host publishing neither lists no page file rather
  // than a guess from the commit limit.
  swapTotal: (f) =>
    `${sumPerMachine(selector('windows_pagefile_limit_bytes', f))} or ${sumPerMachine(selector('windows_os_paging_limit_bytes', f))}`,
  swapFree: (f) =>
    `${sumPerMachine(selector('windows_pagefile_free_bytes', f))} or ${sumPerMachine(selector('windows_os_paging_free_bytes', f))}`,
  diskTotal: (f) =>
    sumPerMachine(selector('windows_logical_disk_size_bytes', { ...REAL_VOLUMES, ...f })),
  diskUsed: (f) =>
    `${sumPerMachine(selector('windows_logical_disk_size_bytes', { ...REAL_VOLUMES, ...f }))} - ${sumPerMachine(selector('windows_logical_disk_free_bytes', { ...REAL_VOLUMES, ...f }))}`,
  // --- Storage by kind of disk ------------------------------------------
  // Windows has no equivalent of Linux's `rotational`; the agent's
  // unidash_physical_disk_info says the media type where Windows knows it
  // (diskTotalByMedia, preferred). The fallback is keyed on the drive
  // *model*; the specs
  // panel reads the medium off the model name where the name is unambiguous
  // - "... NVMe ..." is an SSD, "TOSHIBA MQ04ABF100" is not saying - and
  // calls the rest "Disk". A guess dressed up as a fact would be worse.
  diskGroupBy: 'model',
  // Both walks below start the same way: a volume carries a `disk` index and
  // drives are named PHYSICALDRIVE<index>, so C: can be walked back to the
  // drive it lives on and its capacity counted against that drive.
  //
  // Preferred when the host publishes it: the medium as Windows itself
  // reports it (Get-PhysicalDisk's MediaType, via the textfile collector),
  // with nothing inferred. Empty on a host without that script, which is
  // what makes the model-based pair further down the fallback rather than
  // a duplicate.
  diskTotalByMedia: (f) => byDriveMedia(selector('windows_logical_disk_size_bytes', { ...REAL_VOLUMES, ...f }), f),
  diskUsedByMedia: (f) =>
    byDriveMedia(
      `${selector('windows_logical_disk_size_bytes', { ...REAL_VOLUMES, ...f })} - ${selector('windows_logical_disk_free_bytes', { ...REAL_VOLUMES, ...f })}`,
      f
    ),
  diskHostTotal: null,
  diskHostUsed: null,
  // Every volume, the unlettered EFI and recovery partitions included: the
  // storage rows leave those out (REAL_VOLUMES), the Partitions list is
  // where they belong. Labels and file systems come from the info series,
  // the drive from the host's own media-type script.
  partitions: (f) => perMachine(selector('windows_logical_disk_size_bytes', f)),
  partitionsFree: (f) => perMachine(selector('windows_logical_disk_free_bytes', f)),
  partitionInfo: (f) => perMachine(selector('windows_logical_disk_info', f)),
  partitionDisks: (f) => perMachine(selector('unidash_physical_disk_info', f)),
  diskTotalByKind: (f) => byDriveModel(selector('windows_logical_disk_size_bytes', { ...REAL_VOLUMES, ...f }), f),
  diskUsedByKind: (f) =>
    byDriveModel(
      `${selector('windows_logical_disk_size_bytes', { ...REAL_VOLUMES, ...f })} - ${selector('windows_logical_disk_free_bytes', { ...REAL_VOLUMES, ...f })}`,
      f
    ),

  // --- The rest of the inventory -----------------------------------------
  // windows_exporter publishes far more about the machine than node_exporter
  // does; these are the parts worth a row. Each is read defensively, because
  // the collectors behind them are enabled per host - `cpu_info` is present
  // on some of this fleet and absent on others.
  hostInfo: (f) => selector('windows_os_hostname', f),
  // windows_exporter publishes no machine model - every candidate collector
  // (baseboard, bios, chassis, computer_system, motherboard, product,
  // smbios) is unknown to it, and `cs` carries only hostname, processors and
  // memory. The model lives in WMI, so a host publishes it through the
  // exporter's textfile collector; see textfile/. Absent until a
  // host does, which costs the row and nothing else.
  machineInfo: (f) => selector('unidash_machine_info', f),
  cpuInfo: (f) => selector('windows_cpu_info', f),
  coresPhysical: (f) => sumPerMachine(selector('windows_cpu_info_core', f)),
  coresLogical: (f) => sumPerMachine(selector('windows_cpu_info_logical_processor', f)),
  // windows_os_info already names the edition; the header reads it.
  distro: null,

  // --- Temperatures ------------------------------------------------------
  // The script's classified readings, plus the exporter's ACPI zones.
  temperatures: (f) => perMachine(`${temps(f)} or ${windowsThermalZones(f)}`),
  // What unidash-agent says about its own collectors: which temperature
  // sources answered, the BMC's state, why the update search failed.
  agentHealth: (f) =>
    perMachine(
      `${selector('unidash_temperature_source_info', f)} or ${selector('unidash_ipmi_status', f)} or ${selector('windows_update_error_info', f)}`
    ),
  // The ACPI zones join the processors, not the memory: windowsThermalZones
  // labels itself kind="cpu" because that is the board/CPU reading.
  chipTemperatures: (f) =>
    `${temps({ kind: ['=~', 'cpu|gpu'], ...f })} or ${windowsThermalZones(f)}`,
  memoryTemperatures: (f) => perMachine(temps({ kind: 'memory', ...f })),
  driveTemperatures: (f) => perMachine(temps({ kind: ['=~', 'ssd|hdd'], ...f })),
}
