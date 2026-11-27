import { parkedLast } from '../../lib/fleet'
import { formatBytes, formatCelsius, formatDuration } from '../../lib/format'
import { deviceTypeLabel } from '../../lib/deviceTypes'
import { ROLE_DEFAULTS } from '../../lib/thresholds'
import { SENSOR_LIMITS, UPS_LIMITS } from '../../lib/devicePanels'
import BoardPanel from '../BoardPanel'
import Skeleton from '../Skeleton'
import StateChip from '../StateChip'
import { BoltIcon, DiskIcon, GaugeIcon, ThermometerIcon } from '../Icons'

// ---------------------------------------------------------------------------
// The types whose summary is not their ports: a UPS, a PDU, an environmental
// sensor, a NAS. One table per type, a row per device of that type, each
// figure read from a role of the network dialect (lib/networkFleet.js
// TYPE_READINGS). A figure whose role this build does not define reads "not
// reported"; one the device did not answer reads as a dash.
// ---------------------------------------------------------------------------

const pct = (v) => `${Math.round(v)}%`

// A NAS's volumes fill like a server's disks, and are read against the same
// limits a general server's disk is.
const DISK = ROLE_DEFAULTS.general.disk
const fillTone = (share) => (share * 100 >= DISK.crit ? 'crit' : share * 100 >= DISK.warn ? 'warn' : 'ok')

/**
 * Each type's panel: its title, its icon, and its columns. `show` turns a
 * figure into text, `bad` says when it is the one to look at.
 */
const TYPE_PANELS = Object.freeze({
  ups: {
    title: 'UPS',
    sub: 'on mains or on battery, now',
    Icon: BoltIcon,
    columns: [
      {
        field: 'onBattery',
        label: 'Power',
        show: (v) => (v >= 1 ? 'On battery' : 'On mains'),
        bad: (v) => v >= 1,
      },
      // The lines UPSBatteryLow fires at (lib/devicePanels.js, from
      // alert.rules.yml), so a reading is marked exactly when it alerts.
      // Ten minutes is about what it takes to shut a rack down cleanly.
      { field: 'charge', label: 'Charge', num: true, show: pct, bad: (v) => v < UPS_LIMITS.chargePercent },
      { field: 'runtime', label: 'Runtime', num: true, show: (v) => formatDuration(v), bad: (v) => v < UPS_LIMITS.runtimeSeconds },
    ],
  },
  pdu: {
    title: 'PDU load',
    sub: 'amps drawn, all banks',
    Icon: GaugeIcon,
    columns: [{ field: 'load', label: 'Load', num: true, show: (v) => `${v.toFixed(1)} A` }],
  },
  sensor: {
    title: 'Environment',
    sub: 'the warmest probe, the room humidity',
    Icon: ThermometerIcon,
    columns: [
      // SensorTemperatureHigh's line: the top of ASHRAE's allowable range
      // for class A1 equipment (the recommended one ends at 27°C). The
      // humidity is the average of the device's probes (sensorHumidity), so
      // it is marked on the high side of SensorHumidityOutOfRange only; the
      // device's page marks each probe on both.
      { field: 'temperature', label: 'Temperature', num: true, show: formatCelsius, bad: (v) => v > SENSOR_LIMITS.celsius },
      { field: 'humidity', label: 'Humidity', num: true, show: pct, bad: (v) => v > SENSOR_LIMITS.humidityHigh },
    ],
  },
  nas: {
    title: 'NAS storage',
    sub: 'used of all volumes',
    Icon: DiskIcon,
    columns: [
      { field: 'used', label: 'Used', num: true, show: formatBytes },
      { field: 'size', label: 'Size', num: true, show: formatBytes },
    ],
    share: (r) => (r.used != null && r.size ? r.used / r.size : null),
  },
})

/**
 * One type's devices and their readings.
 *
 * @param type      a TYPE_PANELS key
 * @param devices   that type's devices on the page, in the page's order; an
 *                  inactive one is marked, and listed under the active ones
 * @param readings  lib/networkFleet.js foldTypeReadings for the type
 * @param batch     the batch slice the readings came from, for loading and errors
 */
export function TypePanel({ type, devices, readings, batch, onOpen }) {
  const spec = TYPE_PANELS[type]
  const { byServer, reported } = readings
  const Icon = spec.Icon
  const anyReported = spec.columns.some((c) => reported[c.field])
  const first = !batch.answered

  return (
    <BoardPanel className="panel net-panel">
      <div className="panel-head">
        <div className={`panel-title panel-title--net-${type}`}>
          <Icon />
          <span>{spec.title}</span>
        </div>
        <span className="panel-sub">{spec.sub}</span>
      </div>
      {batch.error ? (
        <div className="panel-empty panel-error">{batch.error}</div>
      ) : first && anyReported ? (
        <Skeleton rows={Math.max(1, Math.min(devices.length, 4))} pair={false} />
      ) : (
        <div className="iface-table-wrap">
          <table className="iface-table net-table">
            <thead>
              <tr>
                <th scope="col">{deviceTypeLabel(type)}</th>
                {spec.columns.map((c) => (
                  <th key={c.field} scope="col" className={c.num ? 'iface-num' : undefined}>
                    {c.label}
                  </th>
                ))}
                {spec.share && (
                  <th scope="col" className="net-use">
                    <span className="visually-hidden">Share used</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {parkedLast(devices).map((d) => {
                const r = byServer.get(d.id) || {}
                const share = spec.share?.(r) ?? null
                return (
                  <tr key={d.id}>
                    <th scope="row">
                      <button type="button" className="net-open" onClick={() => onOpen(d.id)} title={`Open ${d.name}`}>
                        <span className="net-dev">{d.name}</span>
                        <StateChip server={d} />
                      </button>
                    </th>
                    {spec.columns.map((c) => {
                      const v = r[c.field]
                      const cls = [c.num && 'iface-num', v != null && c.bad?.(v) && 'net-bad', !reported[c.field] && 'net-unreported']
                        .filter(Boolean)
                        .join(' ')
                      return (
                        <td key={c.field} className={cls || undefined}>
                          {!reported[c.field] ? 'not reported' : v == null ? '—' : c.show(v)}
                        </td>
                      )
                    })}
                    {spec.share && (
                      <td className="net-use">
                        {share != null && (
                          <span className="net-bar" aria-hidden="true">
                            <span
                              className={`net-bar-fill net-bar-fill--${fillTone(share)}`}
                              style={{ width: `${Math.min(100, Math.round(share * 100))}%` }}
                            />
                          </span>
                        )}
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </BoardPanel>
  )
}
