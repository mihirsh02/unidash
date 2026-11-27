// ---------------------------------------------------------------------------
// What a device type's own panel shows, from the roles it reads
// ---------------------------------------------------------------------------
// The UPS, PDU, sensor, NAS and access-point panels on a device's page
// (components/UpsPanel.jsx and the rest) each read their type's roles
// (metrics/network.js) out of the page's instant batch. This is the part of
// them that is arithmetic rather than drawing: which rows, in which order,
// and which reading is past its line.
//
// The lines are the alert rules' (prometheus/alert.rules.yml, "By device
// type"), so a panel colours a reading exactly when the rule would fire on it.
// ---------------------------------------------------------------------------

/** UPSBatteryLow: under ten minutes of runtime or 20% charge. UPSOverload: over 90% load. */
export const UPS_LIMITS = { runtimeSeconds: 600, chargePercent: 20, loadPercent: 90 }
/** SensorTemperatureHigh and SensorHumidityOutOfRange. */
export const SENSOR_LIMITS = { celsius: 32, humidityLow: 20, humidityHigh: 80 }
/** NASVolumeFull. */
export const NAS_VOLUME_LIMIT = 90

const numeric = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** The one figure of a one-series-per-device role, or null when it has none. */
export function figure(reading) {
  const row = reading?.data?.[0]
  return row ? numeric(row.value) : null
}

/**
 * Whether a panel's readings have anything in them, and whether the first
 * answer is still on its way. A panel draws nothing once every reading has
 * answered empty - the device does not report that - and holds its place
 * while the first answer is in flight, so the page does not jump.
 */
export function readingState(readings) {
  const list = Object.values(readings).filter(Boolean)
  const reported = list.some((r) => r.data?.length > 0)
  const error = list.find((r) => r.error)?.error || null
  const waiting = !reported && !error && list.some((r) => r.loading && !r.answered)
  return { reported, error, waiting }
}

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })

/** A list role's rows, by the label its items are named by. */
function named(reading, label) {
  return (reading?.data || [])
    .map((row) => ({ name: row.metric?.[label] || '', value: numeric(row.value) }))
    .filter((row) => row.name && row.value != null)
}

/** A UPS's figures, and which of them are past their line. */
export function upsFigures({ onBattery, runtime, charge, load, inputVoltage }) {
  const f = {
    onBattery: figure(onBattery),
    runtime: figure(runtime),
    charge: figure(charge),
    load: figure(load),
    inputVoltage: figure(inputVoltage),
  }
  return {
    ...f,
    lowRuntime: f.runtime != null && f.runtime < UPS_LIMITS.runtimeSeconds,
    lowCharge: f.charge != null && f.charge < UPS_LIMITS.chargePercent,
    overloaded: f.load != null && f.load > UPS_LIMITS.loadPercent,
  }
}

/** Amps to a tenth: a PDU's meters read to a tenth or a hundredth, and an outlet's load is small. */
export const formatAmps = (v) => (v == null || !Number.isFinite(v) ? '—' : `${v.toFixed(v >= 100 ? 0 : 1)} A`)

/** A PDU's outlets (or banks), in amps, in the PDU's own order of names. */
export function outletRows(reading) {
  return named(reading, 'outlet')
    .map(({ name, value }) => ({ name, amps: value }))
    .sort(byName)
}

/**
 * One row per sensor, its temperature and humidity side by side - a
 * temperature-and-humidity probe is one sensor with two readings, and most
 * vendors name both readings after it.
 */
export function sensorRows(temperatures, humidities) {
  const rows = new Map()
  for (const { name, value } of named(temperatures, 'sensor')) rows.set(name, { name, celsius: value, humidity: null })
  for (const { name, value } of named(humidities, 'sensor')) {
    rows.set(name, { ...(rows.get(name) || { name, celsius: null }), humidity: value })
  }
  return [...rows.values()]
    .map((row) => ({
      ...row,
      hot: row.celsius != null && row.celsius > SENSOR_LIMITS.celsius,
      humidityOut:
        row.humidity != null && (row.humidity < SENSOR_LIMITS.humidityLow || row.humidity > SENSOR_LIMITS.humidityHigh),
    }))
    .sort(byName)
}

/** A NAS's volumes: bytes used of bytes, and how full, fullest first. */
export function volumeRows(used, size) {
  const sizes = new Map(named(size, 'volume').map(({ name, value }) => [name, value]))
  return named(used, 'volume')
    .filter(({ name }) => sizes.get(name) > 0)
    .map(({ name, value }) => {
      const total = sizes.get(name)
      const percent = Math.max(0, Math.min(100, (100 * value) / total))
      return { name, used: value, size: total, percent, full: percent > NAS_VOLUME_LIMIT }
    })
    .sort((a, b) => b.percent - a.percent || byName(a, b))
}
