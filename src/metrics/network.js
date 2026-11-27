// ---------------------------------------------------------------------------
// The network-device dialect: every device type (switches to sensors) read
// over SNMP by snmp_exporter. One object, `network`, keyed by role;
// metrics.js puts it into DIALECTS. What every dialect shares is in
// promql.js.
// ---------------------------------------------------------------------------

import { RATE, countPerMachine, perMachine, selector, since, sumPerMachine } from './promql.js'
import { DEVICE_NEEDS } from '../lib/deviceTypes.js'

// --- Network devices ------------------------------------------------------
//
// snmp_exporter publishes each MIB object under its own name, one series per
// table row, with the row's names as labels: ifOperStatus{ifIndex="3",
// ifName="Gi0/3", ifAlias="uplink", ...}. deploy/compose/snmp.yml lists what
// is read.

// RAM is the storage pool HOST-RESOURCES-MIB types hrStorageRam. Each pool
// counts in its own allocation units, so each becomes bytes before pools are
// added up - summing the raw counts would add 4 KB units to 1 KB ones.
const RAM = { hrStorageType: '1.3.6.1.2.1.25.2.1.2' }
const ramBytes = (metric, f) =>
  `sum by (server_id, server_name, instance) (${selector(metric, { ...RAM, ...f })} * ${selector('hrStorageAllocationUnits', { ...RAM, ...f })})`

// Loopbacks, VLAN interfaces and tunnels. Their state follows a physical
// port's, and their traffic is counted again on the port it crosses, so the
// device-wide figures leave them out. The same list as NetworkInterfaceDown
// in alert.rules.yml.
export const VIRTUAL_IFTYPES = 'softwareLoopback|propVirtual|l2vlan|l3ipvlan|tunnel'
const physicalOnly = (expr, f) =>
  `(${expr}) unless on (instance, ifIndex) ${selector('ifType_info', { ifType: ['=~', VIRTUAL_IFTYPES], ...f })}`

// Enabled (admin status up) physical interfaces whose operational status
// compares as given: '== 1' is up.
const enabledWhere = (cmp, f) =>
  physicalOnly(`${selector('ifOperStatus', f)} ${cmp} and on (instance, ifIndex) ${selector('ifAdminStatus', f)} == 1`, f)

// --- Device types -----------------------------------------------------------
//
// A UPS, a PDU, a sensor box, a NAS and an access point each say what they
// say in their vendor's MIB, and most also in a standard one: RFC 1628 for a
// UPS, ENTITY-SENSOR-MIB for a sensor, HOST-RESOURCES-MIB for a NAS's
// volumes. The unidash_snmp job asks a device for every module its type may
// implement (deploy/compose/snmp.yml), and a device answers for at most one
// vendor. So each role below is the vendors' alternatives followed by the
// standard one, first answer wins, and the rest of the app asks for
// `upsRuntime` without knowing whose UPS it is.
//
// A figure per device folds with `or`: every alternative is aggregated by
// (server_id, server_name), so a device that answers the first is not
// looked for in the second. `max`, because a device reachable at two
// addresses publishes every series twice (promql.js, perMachine).
const DEVICE = 'server_id, server_name'
const perDevice = (agg, expr) => `${agg} by (${DEVICE}) (${expr})`
const firstOf = (...alternatives) => alternatives.map((a) => `(${a})`).join(' or ')

// A list per device - sensors, volumes, outlets - cannot fold that way: two
// alternatives name the same volume differently (Synology's "Volume 1",
// HOST-RESOURCES-MIB's "/volume1"), so `or` would list it twice. The
// vendors' answers are taken as they are (no one device answers two
// vendors), and the standard MIB's only for a device no vendor answered for.
const preferring = (vendors, standard) => `(${vendors}) or ((${standard}) unless on (server_id) (${vendors}))`
// One row per (device, `label`): the item's own name under one label,
// whichever vendor's column it came from, and one row however many
// addresses reported it.
const listed = (label, expr) => `max by (${DEVICE}, ${label}) (${expr})`
const named = (expr, label, from, as = '$1') => `label_replace(${expr}, "${label}", "${as}", "${from}", "(.+)")`
// A DisplayString column is published as a constant 1 with the string as a
// label; multiplying by it moves that label onto a reading from the same row.
const withName = (expr, nameMetric, on, f) => `(${expr}) * on (instance, ${on}) group_left (${nameMetric}) ${selector(nameMetric, f)}`

// ENTITY-SENSOR-MIB (RFC 3433): the reading, of the type given by the label
// entPhySensorType (8 celsius, 9 percentRH), times 10^(3 x (scale - 9)), with
// `precision` decimal places when that is 1..9 (0 and below do not move the
// point). Only sensors whose status is ok(1): an unavailable one still
// reports a value, and it is not a reading.
const entitySensor = (type, f) => {
  const g = { ...f }
  const on = 'on (instance, entPhysicalIndex)'
  return named(
    `${selector('entPhySensorValue', { ...g, entPhySensorType: String(type) })}` +
      ` * ${on} group_left () (10 ^ (3 * (${selector('entPhySensorScale', g)} - 9) - clamp_min(${selector('entPhySensorPrecision', g)}, 0)))` +
      ` and ${on} ${selector('entPhySensorOperStatus', g)} == 1`,
    'sensor',
    'entPhysicalName',
  )
}

// Each vendor's temperature readings, in degrees Celsius, one per sensor.
const temperatureReadings = (f) =>
  [
    // AKCP sensorProbe: in the unit the probe is set to, fahr(0) or
    // celsius(1); a probe that is offline(2) is not read.
    named(
      `(${selector('sensorProbeTempDegree', f)} + 0 and on (instance, sensorProbeTempIndex) ${selector('sensorProbeTempDegreeType', f)} == 1` +
        ` or (${selector('sensorProbeTempDegree', f)} - 32) * 5 / 9 and on (instance, sensorProbeTempIndex) ${selector('sensorProbeTempDegreeType', f)} == 0)` +
        ` and on (instance, sensorProbeTempIndex) ${selector('sensorProbeTempOnline', f)} == 1`,
      'sensor',
      'sensorProbeTempDescription',
    ),
    // APC NetBotz: tenths of a degree, scaled to degrees by the module.
    named(selector('tempSensorValue', f), 'sensor', 'tempSensorLabel'),
    // APC's own probes: a rack PDU's (tenths of a degree), and a management
    // card's or monitoring unit's (in the unit it is set to, celsius(1) or
    // fahrenheit(2)); a probe that is notPresent(1) or disconnected(1) is not read.
    named(
      withName(
        `${selector('rPDU2SensorTempHumidityStatusTempC', f)} / 10 and on (instance, rPDU2SensorTempHumidityStatusIndex) ${selector('rPDU2SensorTempHumidityStatusTempStatus', f)} != 1`,
        'rPDU2SensorTempHumidityStatusName',
        'rPDU2SensorTempHumidityStatusIndex',
        f,
      ),
      'sensor',
      'rPDU2SensorTempHumidityStatusName',
    ),
    named(
      withName(
        `(${selector('iemStatusProbeCurrentTemp', f)} + 0 and on (instance, iemStatusProbeNumber) ${selector('iemStatusProbeTempUnits', f)} == 1` +
          ` or (${selector('iemStatusProbeCurrentTemp', f)} - 32) * 5 / 9 and on (instance, iemStatusProbeNumber) ${selector('iemStatusProbeTempUnits', f)} == 2)` +
          ` and on (instance, iemStatusProbeNumber) ${selector('iemStatusProbeStatus', f)} == 2`,
        'iemStatusProbeName',
        'iemStatusProbeNumber',
        f,
      ),
      'sensor',
      'iemStatusProbeName',
    ),
  ].join(' or ')

// And their humidity readings, in percent relative humidity.
const humidityReadings = (f) =>
  [
    named(
      `${selector('sensorProbeHumidityPercent', f)} and on (instance, sensorProbeHumidityIndex) ${selector('sensorProbeHumidityOnline', f)} == 1`,
      'sensor',
      'sensorProbeHumidityDescription',
    ),
    named(selector('humiSensorValue', f), 'sensor', 'humiSensorLabel'),
    named(
      withName(
        `${selector('rPDU2SensorTempHumidityStatusRelativeHumidity', f)} and on (instance, rPDU2SensorTempHumidityStatusIndex) ${selector('rPDU2SensorTempHumidityStatusHumidityStatus', f)} != 1`,
        'rPDU2SensorTempHumidityStatusName',
        'rPDU2SensorTempHumidityStatusIndex',
        f,
      ),
      'sensor',
      'rPDU2SensorTempHumidityStatusName',
    ),
    // A management card's temperature-only probe reports its humidity as 0,
    // which no room is.
    named(
      withName(
        `${selector('iemStatusProbeCurrentHumid', f)} > 0 and on (instance, iemStatusProbeNumber) ${selector('iemStatusProbeStatus', f)} == 2`,
        'iemStatusProbeName',
        'iemStatusProbeNumber',
        f,
      ),
      'sensor',
      'iemStatusProbeName',
    ),
  ].join(' or ')

const sensorTemperatures = (f) => listed('sensor', preferring(temperatureReadings(f), entitySensor(8, f)))
const sensorHumidities = (f) => listed('sensor', preferring(humidityReadings(f), entitySensor(9, f)))

// Raritan's readings are integers to be divided by 10^digits, and the digits
// are in the configuration table (raritan_pdu2_digits in snmp.yml). Without
// them there is no value rather than a value a thousand times too big.
const raritanAmps = (reading, digits, on, f) =>
  `${selector(reading, { ...f, sensorType: 'rmsCurrent' })} / on (instance, pduId, ${on}, sensorType) group_left () (10 ^ ${selector(digits, { ...f, sensorType: 'rmsCurrent' })})`

// A NAS volume's size and use, in bytes, one row per volume (label `volume`).
const FIXED_DISK = { hrStorageType: '1.3.6.1.2.1.25.2.1.4' }
const nasVolumes = (f, used) => {
  // Synology: RAID sizes, in bytes.
  const synology = named(
    used
      ? `${selector('raidTotalSize', f)} - on (instance, raidIndex) group_left () ${selector('raidFreeSize', f)}`
      : selector('raidTotalSize', f),
    'volume',
    'raidName',
  )
  // ReadyNAS: megabytes, and the name on a series of its own.
  const readyMb = used
    ? `${selector('volumeSize', f)} - on (instance, volumeNumber) group_left () ${selector('volumeFreeSpace', f)}`
    : selector('volumeSize', f)
  const readynas = named(withName(`(${readyMb}) * 1048576`, 'volumeName', 'volumeNumber', f), 'volume', 'volumeName')
  // Anything else that implements HOST-RESOURCES-MIB: its fixed-disk
  // storage, each pool in its own allocation units.
  const units = selector('hrStorageAllocationUnits', { ...FIXED_DISK, ...f })
  const standard = named(
    `${selector(used ? 'hrStorageUsed' : 'hrStorageSize', { ...FIXED_DISK, ...f })} * on (instance, hrStorageIndex) group_left () ${units}`,
    'volume',
    'hrStorageDescr',
  )
  return listed('volume', preferring(`${synology} or ${readynas}`, standard))
}

export const network = {
  label: 'Network device',
  exporter: 'SNMP Exporter',
  // SNMP's own port, on the device. The exporter itself runs in the stack
  // and is not what a row points at (backend/app/models.py DEFAULT_PORTS).
  port: 161,
  // What the Add-server dialog says a device needs before it can be read.
  // Every type needs the same (lib/deviceTypes.js DEVICE_NEEDS); the
  // Add-server dialog says it once the type is chosen.
  needs: DEVICE_NEEDS,
  // A switch without HOST-RESOURCES-MIB publishes no processor or memory
  // figures, and many do not implement it. Said in the Specifications panel
  // when neither row came back, rather than leaving the reader to wonder.
  inventoryNote:
    'This device reports no processor or memory figures: it does not implement HOST-RESOURCES-MIB, which many switches do not.',
  // Processor and memory from HOST-RESOURCES-MIB, where the device has it
  // (firewalls, routers, some switches). hrProcessorLoad is already a
  // percentage per CPU, averaged over the last minute by the device.
  cpu: (f) => `avg by (server_id, server_name) (${selector('hrProcessorLoad', f)})`,
  memory: (f) => `100 * ${ramBytes('hrStorageUsed', f)} / ${ramBytes('hrStorageSize', f)}`,
  disk: null,
  diskOverall: null,
  diskIo: null,
  diskRead: null,
  diskWrite: null,
  // The device's traffic: every physical interface added up, in bytes like
  // the servers' network charts (the Interfaces panel speaks bits, the
  // way link speeds are quoted). Virtual interfaces are left out because
  // their traffic is also counted on the port it crosses.
  netRx: (f) => sumPerMachine(physicalOnly(`rate(${selector('ifHCInOctets', f)}${RATE})`, f), 'server_id, server_name'),
  netTx: (f) => sumPerMachine(physicalOnly(`rate(${selector('ifHCOutOctets', f)}${RATE})`, f), 'server_id, server_name'),
  load: null,
  loadTitle: null,
  uptime: (f) => `${selector('sysUpTime', f)} / 100`,
  // The one dialect where the elapsed time is the primitive and the moment is
  // derived, not the other way round. sysUpTime is in hundredths of a second
  // and wraps after ~497 days; a device up longer than that reports a boot
  // time wrong by whole wrap periods, which is a limit of the counter rather
  // than of this query.
  bootTime: (f) => since(`(${selector('sysUpTime', f)} / 100)`),
  updates: null,
  updateCount: null,
  updatesCheckedAt: null,
  updatesInstalledAt: null,
  updatesLastInstalled: null,
  updatesSecurity: null,
  rebootRequired: null,
  updatesCollectorStatus: null,
  servicesFailing: null,
  servicesWatched: null,
  servicesLabel: null,
  osInfo: null,

  usageTitle: null,
  usageKey: null,
  usageList: null,
  usageCpu: null,
  usageMemory: null,
  processCpu: null,
  processMemory: null,
  // Counted from the per-CPU load series, as the servers' cores are counted
  // from theirs; RAM is the hrStorageRam pool's size. Both absent on a device
  // without HOST-RESOURCES-MIB, and the panel then says why (inventoryNote).
  cores: (f) => `count by (server_id) (${perMachine(selector('hrProcessorLoad', f))})`,
  memoryTotal: (f) => perMachine(ramBytes('hrStorageSize', f)),
  swapTotal: null,
  swapFree: null,
  diskTotal: null,
  diskUsed: null,
  diskGroupBy: null,
  diskTotalByMedia: null,
  diskUsedByMedia: null,
  diskTotalByKind: null,
  diskUsedByKind: null,
  diskHostTotal: null,
  diskHostUsed: null,
  partitions: null,
  partitionsFree: null,
  partitionInfo: null,
  partitionDisks: null,
  // What the device calls itself (sysName), under the label the servers'
  // name comes in - so the Specifications row and the page's "reports
  // itself as" read it without a case of their own.
  hostInfo: (f) => `label_replace(${selector('sysName', f)}, "hostname", "$1", "sysName", "(.*)")`,
  // sysDescr: the vendor's one line about the box and its software
  // ("Cisco IOS Software, C2960 Software ... Version 15.2(7)E8").
  description: (f) => selector('sysDescr', f),
  cpuInfo: null,
  coresPhysical: null,
  coresLogical: null,
  machineInfo: null,
  distro: null,
  temperatures: null,
  chipTemperatures: null,
  memoryTemperatures: null,
  driveTemperatures: null,

  // --- Interfaces ----------------------------------------------------------
  // One series per interface for each, keyed by ifIndex and carrying ifName,
  // ifAlias and ifDescr as labels (deploy/compose/snmp.yml). The Interfaces
  // panel and the export join them on ifIndex (lib/interfaces.js). Per
  // machine, like every list here, so a device reachable at two addresses
  // lists each port once.
  interfaces: (f) => perMachine(selector('ifOperStatus', f)),
  interfaceAdmin: (f) => perMachine(selector('ifAdminStatus', f)),
  // Mbit/s, as the device reports it; 0 for an interface with no speed.
  interfaceSpeed: (f) => perMachine(selector('ifHighSpeed', f)),
  interfaceType: (f) => perMachine(selector('ifType_info', f)),
  // Bits a second, the unit a link's speed is quoted in.
  interfaceIn: (f) => perMachine(`rate(${selector('ifHCInOctets', f)}${RATE}) * 8`),
  interfaceOut: (f) => perMachine(`rate(${selector('ifHCOutOctets', f)}${RATE}) * 8`),
  // Over the page's range, both directions together: a count of damaged or
  // dropped frames is read as "any, and how many", not as a rate.
  interfaceErrors: (f, range = '1h') =>
    perMachine(`increase(${selector('ifInErrors', f)}[${range}]) + increase(${selector('ifOutErrors', f)}[${range}])`),
  interfaceDiscards: (f, range = '1h') =>
    perMachine(`increase(${selector('ifInDiscards', f)}[${range}]) + increase(${selector('ifOutDiscards', f)}[${range}])`),
  // The chart of the busiest ports: in and out together, per interface. The
  // panel narrows `f` to the interfaces it picked (an ifIndex matcher).
  interfaceTraffic: (f) =>
    `(rate(${selector('ifHCInOctets', f)}${RATE}) + rate(${selector('ifHCOutOctets', f)}${RATE})) * 8`,
  // For the fleet card: enabled physical interfaces that are up, and that
  // are not. "Not up" includes a port nobody has plugged anything into -
  // on an access switch that is most of them - so the card shows it as a
  // count and not as an alarm; NetworkInterfaceDown is what alarms, for a
  // port that had a link and lost it.
  interfacesUp: (f) => countPerMachine(enabledWhere('== 1', f)),
  interfacesDown: (f) => countPerMachine(enabledWhere('!= 1', f)),

  // --- Per device type -------------------------------------------------------
  // What a UPS, a PDU, a sensor box, a NAS and an access point report, in
  // one unit whoever made the box (see "Device types" above). One series per
  // device (server_id, server_name) unless the role says it lists. Each is
  // absent for a device that reports none of its alternatives, which is how
  // the device page knows not to draw the panel.

  // UPS. 1 while the UPS runs on its battery, 0 on mains: APC's output
  // state onBattery, CyberPower's and PowerCom's upsBaseOutputStatus
  // onBattery(3), RFC 1628's upsOutputSource battery(5).
  upsOnBattery: (f) =>
    firstOf(
      perDevice('max', selector('upsBasicOutputStatus', { ...f, upsBasicOutputStatus: 'onBattery' })),
      perDevice('max', `${selector('upsBaseOutputStatus', f)} == bool 3`),
      perDevice('max', `${selector('upsOutputSource', f)} == bool 5`),
    ),
  // Seconds of battery left at the present load. APC's is already seconds
  // (the module scales its ticks), CyberPower's is in ticks (hundredths of
  // a second), RFC 1628's in whole minutes. PowerCom's MIB has none.
  upsRuntime: (f) =>
    firstOf(
      perDevice('max', selector('upsAdvBatteryRunTimeRemaining_seconds', f)),
      perDevice('max', `${selector('upsAdvanceBatteryRunTimeRemaining', f)} / 100`),
      perDevice('max', `${selector('upsEstimatedMinutesRemaining', f)} * 60`),
    ),
  // Battery charge, percent of full. APC's high-precision column first
  // (tenths, scaled by the module), then its whole-percent one.
  upsCharge: (f) =>
    firstOf(
      perDevice('max', selector('upsHighPrecBatteryCapacity', f)),
      perDevice('max', selector('upsAdvBatteryCapacity', f)),
      perDevice('max', selector('upsAdvanceBatteryCapacity', f)),
      perDevice('max', selector('upsSmartBatteryCapacity', f)),
      perDevice('max', selector('upsEstimatedChargeRemaining', f)),
    ),
  // Output load, percent of what the UPS is rated for; for RFC 1628's
  // per-phase figures the most loaded phase, which is the one that trips.
  upsLoad: (f) =>
    firstOf(
      perDevice('max', selector('upsHighPrecOutputLoad', f)),
      perDevice('max', selector('upsAdvOutputLoad', f)),
      perDevice('max', selector('upsAdvanceOutputLoad', f)),
      perDevice('max', selector('upsSmartOutputLoad', f)),
      perDevice('max', selector('upsOutputPercentLoad', f)),
    ),
  // Input (utility) voltage, volts. CyberPower and PowerCom report tenths;
  // for RFC 1628's per-phase lines the lowest, the one nearest to dropping out.
  upsInputVoltage: (f) =>
    firstOf(
      perDevice('max', selector('upsHighPrecInputLineVoltage', f)),
      perDevice('max', selector('upsAdvInputLineVoltage', f)),
      perDevice('max', `${selector('upsAdvanceInputLineVoltage', f)} / 10`),
      perDevice('max', `${selector('upsSmartInputLineVoltage', f)} / 10`),
      perDevice('min', selector('upsInputVoltage', f)),
    ),

  // PDU. The current it draws, in AMPS (not percent: only some PDUs know
  // their own rating, and amps are what a breaker is sized in). The total
  // is every inlet, phase or feed added up: APC rPDU2 phases (tenths),
  // Raritan inlets (scaled by their decimal digits), ServerTech Sentry3
  // feeds and Sentry4 lines (hundredths; a negative value is "not
  // measured"), Liebert lines (hundredths), InfraPower's main load.
  pduLoad: (f) =>
    firstOf(
      sumPerMachine(`${selector('rPDU2PhaseStatusCurrent', f)} / 10`, DEVICE),
      sumPerMachine(raritanAmps('measurementsInletSensorValue', 'inletSensorDecimalDigits', 'inletId', f), DEVICE),
      sumPerMachine(`(${selector('infeedLoadValue', f)} >= 0) / 100`, DEVICE),
      sumPerMachine(`(${selector('st4LineCurrent', f)} >= 0) / 100`, DEVICE),
      sumPerMachine(`${selector('lgpPduPsLineEntryEcHundredths', f)} / 100`, DEVICE),
      sumPerMachine(selector('pduMainLoadAmp', f), DEVICE),
    ),
  // And per outlet, where the PDU meters its outlets - or per bank, for an
  // APC that meters banks rather than outlets - in amps, one row per outlet
  // under `outlet` (its name where it has one). Absent for a PDU that only
  // meters its inlet.
  pduOutletLoad: (f) =>
    listed(
      'outlet',
      [
        named(`${selector('rPDU2BankStatusCurrent', f)} / 10`, 'outlet', 'rPDU2BankStatusIndex', 'Bank $1'),
        named(
          named(raritanAmps('measurementsOutletSensorValue', 'outletSensorDecimalDigits', 'outletId', f), 'outlet', 'outletLabel'),
          'outlet',
          'outletName',
        ),
        named(
          withName(`(${selector('outletLoadValue', f)} >= 0) / 100`, 'outletName', 'towerIndex, infeedIndex, outletIndex', f),
          'outlet',
          'outletName',
        ),
        named(`(${selector('st4OutletCurrent', f)} >= 0) / 100`, 'outlet', 'st4OutletName'),
        named(`${selector('lgpPduRcpEntryEcHundredths', f)} / 100`, 'outlet', 'lgpPduRcpEntrySysAssignLabel'),
      ].join(' or '),
    ),

  // Environmental sensors: temperature in degrees CELSIUS and relative
  // humidity in PERCENT, from AKCP sensorProbe, APC NetBotz, APC's own
  // probes (rack PDUs, management cards, monitoring units) and, for a device
  // none of them answers for, ENTITY-SENSOR-MIB. The -s roles list every
  // sensor under `sensor`; the device's figure is its hottest sensor, and
  // its humidity the average of its sensors - the room, not one corner.
  sensorTemperatures,
  sensorHumidities,
  sensorTemperature: (f) => perDevice('max', sensorTemperatures(f)),
  sensorHumidity: (f) => perDevice('avg', sensorHumidities(f)),

  // NAS volumes, in BYTES, one row per volume under `volume`: Synology's
  // RAID groups, ReadyNAS volumes, or - for any other NAS that implements
  // HOST-RESOURCES-MIB - its fixed-disk storage.
  nasStorageUsed: (f) => nasVolumes(f, true),
  nasStorageSize: (f) => nasVolumes(f, false),

  // Wireless clients associated now, per device: every SSID of a UniFi
  // access point added up, a TP-Link EAP's own count, a Cisco wireless
  // controller's stations on every WLAN it serves.
  wapClients: (f) =>
    firstOf(
      sumPerMachine(selector('unifiVapNumStations', f), DEVICE),
      perDevice('max', selector('clientCount', f)),
      sumPerMachine(selector('bsnDot11EssNumberOfMobileStations', f), DEVICE),
    ),
}
