// ---------------------------------------------------------------------------
// The network side's questions: every device's ports at once
// ---------------------------------------------------------------------------
// Ports down, Busiest links and Errors and discards list interfaces across the
// whole network fleet. Asked the way the device page asks its own (IF-MIB, as
// deploy/compose/snmp.yml reads it) but once for every device rather than
// once per device: a handful of queries in two batches, whatever the size of
// the fleet, each ranking and filtering in Prometheus so what comes back is
// the rows the panels draw and not every port of every switch - a 48-port
// access switch is fifty series a role, and the whole fleet's raw tables
// would be megabytes a tick.
//
// Every query goes through /api/prom/batch like any other, so the API
// confines it to what the caller may see before Prometheus runs it; every
// answer keeps `server_id` for the same reason (backend/app/prom.py).
//
// The shapes follow the interface alerts in prometheus/alert.rules.yml, so a
// row here and a firing alert say the same thing about the same port:
// NetworkInterfaceDown, NetworkLinkSaturated, NetworkInterfaceErrors.
// ---------------------------------------------------------------------------

import { RATE, perMachine, selector } from '../metrics/promql.js'
import { VIRTUAL_IFTYPES } from '../metrics/network.js'

const VIRTUAL = selector('ifType_info', { ifType: ['=~', VIRTUAL_IFTYPES] })
// Loopbacks, VLAN interfaces and tunnels follow a physical port and count its
// traffic again, so none of the fleet-wide lists names them.
const physical = (expr) => `(${expr}) unless on (instance, ifIndex) ${VIRTUAL}`

/** The labels one port is known by; `instance` goes when the addresses fold. */
const PORT = 'server_id, server_name, instance, ifIndex, ifName, ifAlias, ifDescr'

/** How many rows a ranked list keeps: a panel's worth, not the fleet's. */
export const TOP_PORTS = 10

/** A link this full is saturated - NetworkLinkSaturated's 85%. */
export const SATURATED = 0.85

// Each port's busier direction as a share of its speed, per address. In and
// out are labelled apart before they meet: their rates otherwise carry
// identical labels and `or` would keep only the first. A port that reports no
// speed (0) is left out rather than read as infinitely full.
const utilisation = physical(
  `max by (${PORT}) (` +
    `label_replace(rate(ifHCInOctets${RATE}), "direction", "in", "", "")` +
    ` or label_replace(rate(ifHCOutOctets${RATE}), "direction", "out", "", "")` +
    `) * 8 / on (instance, ifIndex) group_left() (ifHighSpeed * 1e6 > 0)`
)
const busiest = `topk(${TOP_PORTS}, ${perMachine(utilisation)})`

/**
 * Asked on every tick: the busiest links, their speeds, and how many links
 * each device has over SATURATED.
 */
export const LINK_QUERIES = Object.freeze({
  busiest,
  // The same ports' speeds, in Mbit/s as the device reports them. A second
  // member rather than a label: a value cannot ride on a label, and the two
  // are evaluated at the same instant, so they rank the same ports.
  busiestSpeed: perMachine(`ifHighSpeed and on (server_id, ifIndex) (${busiest})`),
  saturated: `count by (server_id) (${perMachine(utilisation)} > ${SATURATED})`,
})

/**
 * Asked once a minute: ports that lost their link, and the ports counting
 * errors or discards over the last hour.
 *
 * lostLink is NetworkInterfaceDown without its five-minute wait: enabled,
 * physical, not up (dormant is a state a device chooses, not a fault), and up
 * at some point in the last day - a port dark for longer is unused or already
 * known about. Its value is how long ago it was last seen up, to the minute,
 * which is what the panel's "Down for" says. The day-long subquery is the one
 * costly question here, which is why this batch is on a slower clock than
 * the links: a port's outage measured in minutes does not need a fresh
 * answer every fifteen seconds.
 */
export const PORT_QUERIES = Object.freeze({
  lostLink: perMachine(
    physical(
      `(time() - max_over_time(timestamp(ifOperStatus == 1)[1d:1m]))` +
        ` and on (instance, ifIndex) (ifOperStatus != 1 and ifOperStatus != 5)` +
        ` and on (instance, ifIndex) ifAdminStatus == 1`
    )
  ),
  errors: `topk(${TOP_PORTS * 2}, ${perMachine(physical('increase(ifInErrors[1h]) + increase(ifOutErrors[1h])'))} >= 1)`,
  discards: `topk(${TOP_PORTS * 2}, ${perMachine(physical('increase(ifInDiscards[1h]) + increase(ifOutDiscards[1h])'))} >= 1)`,
})

/** How often PORT_QUERIES are asked again. */
export const PORT_QUERIES_EVERY_MS = 60_000

// --- What a UPS, a PDU, a sensor or a NAS says about itself -----------------
//
// The kinds of device whose summary is not their ports. Each reading is a
// role of the network dialect (metrics/network.js), which knows the MIB it
// comes from; this names the roles each type's panel reads and how several
// series of one device fold into its one figure - a PDU's banks add up, a
// sensor probe's hottest reading is the one that matters, a UPS's runtime is
// its shortest estimate. A role the dialect does not define is not asked,
// and its figure reads "not reported".
//
//   onBattery  1 while the UPS runs on its battery, else 0
//   runtime    seconds of battery left
//   charge     percent of a full battery
//   load       amps drawn through the PDU
//   temperature, humidity   degrees Celsius, percent relative humidity
//   used, size bytes of the NAS's storage

export const TYPE_READINGS = Object.freeze({
  ups: [
    { field: 'onBattery', role: 'upsOnBattery', fold: 'max' },
    { field: 'runtime', role: 'upsRuntime', fold: 'min' },
    { field: 'charge', role: 'upsCharge', fold: 'min' },
  ],
  pdu: [{ field: 'load', role: 'pduLoad', fold: 'sum' }],
  sensor: [
    { field: 'temperature', role: 'sensorTemperature', fold: 'max' },
    { field: 'humidity', role: 'sensorHumidity', fold: 'max' },
  ],
  nas: [
    { field: 'used', role: 'nasStorageUsed', fold: 'sum' },
    { field: 'size', role: 'nasStorageSize', fold: 'sum' },
  ],
})

/** The batch key a reading is asked under. */
const readingKey = (type, field) => `${type}.${field}`

/**
 * The fleet-wide queries for the types present, keyed `type.field`: every
 * device of the type in one query per reading. Null for a reading whose role
 * the dialect lacks, which a batch leaves out.
 *
 * @param dialect  the network dialect (metrics.js DIALECTS.network)
 * @param types    the type keys that have a device
 */
export function typeQueries(dialect, types) {
  const out = {}
  for (const type of types) {
    for (const { field, role } of TYPE_READINGS[type] || []) {
      const build = dialect?.[role]
      out[readingKey(type, field)] = typeof build === 'function' ? build({}) : null
    }
  }
  return out
}

const FOLDS = {
  max: (a, b) => Math.max(a, b),
  min: (a, b) => Math.min(a, b),
  sum: (a, b) => a + b,
}

/**
 * One type's readings per device: Map server id -> { field: number | null }.
 * `reported[field]` says whether the role exists at all, so a panel can tell
 * "this build cannot ask" (not reported) from "asked, and the device said
 * nothing" (a dash).
 *
 * @param rowsOf   (key) -> [{ metric, value }], as useQueryMany's rows
 * @param asked    the typeQueries result, to know which roles were asked
 */
export function foldTypeReadings(type, rowsOf, asked) {
  const readings = TYPE_READINGS[type] || []
  const byServer = new Map()
  const reported = {}
  for (const { field, fold } of readings) {
    const key = readingKey(type, field)
    reported[field] = Boolean(asked[key])
    if (!asked[key]) continue
    for (const r of rowsOf(key)) {
      const id = r.metric?.server_id
      const v = r.value == null ? NaN : Number(r.value)
      if (!id || !Number.isFinite(v)) continue
      if (!byServer.has(id)) byServer.set(id, {})
      const entry = byServer.get(id)
      entry[field] = entry[field] == null ? v : FOLDS[fold](entry[field], v)
    }
  }
  return { byServer, reported }
}
