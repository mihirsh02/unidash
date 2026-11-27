import { formatCelsius } from '../lib/format'
import { SENSOR_LIMITS, sensorRows } from '../lib/devicePanels'
import DevicePanel from './DevicePanel'
import { SensorIcon } from './Icons'

/**
 * An environmental sensor box: every probe it reports, its temperature and
 * humidity side by side, a reading past its alert line in red.
 *
 * @param readings  sensorTemperatures and sensorHumidities, from the page's
 *                  instant batch
 */
export default function SensorsPanel({ readings }) {
  const rows = sensorRows(readings.sensorTemperatures, readings.sensorHumidities)
  const hottest = rows.reduce((top, r) => (r.celsius != null && (top == null || r.celsius > top) ? r.celsius : top), null)
  const anyHumidity = rows.some((r) => r.humidity != null)
  return (
    <DevicePanel
      className="sensors-panel"
      icon={<SensorIcon />}
      title="Sensors"
      infoLabel="About the sensors"
      info={`In degrees Celsius and percent relative humidity, whichever unit the probe is set to: AKCP, NetBotz, APC's own probes, or the standard ENTITY-SENSOR-MIB. An alert goes out above ${SENSOR_LIMITS.celsius}°C or outside ${SENSOR_LIMITS.humidityLow}-${SENSOR_LIMITS.humidityHigh}% humidity.`}
      aside={hottest != null && <span className={`device-total${hottest > SENSOR_LIMITS.celsius ? ' text-crit' : ''}`}>{formatCelsius(hottest)} hottest</span>}
      readings={readings}
    >
      <table className="device-table">
        <thead>
          <tr>
            <th scope="col">Sensor</th>
            <th scope="col" className="device-num">Temperature</th>
            {anyHumidity && (
              <th scope="col" className="device-num">
                Humidity
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.name}>
              <th scope="row" title={r.name}>
                {r.name}
              </th>
              <td className={`device-num${r.hot ? ' text-crit' : ''}`}>{r.celsius == null ? '—' : formatCelsius(r.celsius)}</td>
              {anyHumidity && (
                <td className={`device-num${r.humidityOut ? ' text-crit' : ''}`}>
                  {r.humidity == null ? '—' : `${Math.round(r.humidity)}%`}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </DevicePanel>
  )
}
