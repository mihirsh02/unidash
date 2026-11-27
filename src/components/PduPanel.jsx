import { figure, formatAmps, outletRows } from '../lib/devicePanels'
import DevicePanel from './DevicePanel'
import { PduIcon } from './Icons'

/**
 * A PDU: the current it draws in total, and per outlet (or per bank) where
 * it meters them, in amps - the unit its breakers are sized in. Each
 * outlet's bar is against the busiest, so the one carrying the load reads
 * first; the alert on it (PDULoadHigh) goes by the PDU's own limits, which
 * only the PDU knows.
 *
 * @param readings  pduLoad and pduOutletLoad, from the page's instant batch
 */
export default function PduPanel({ readings }) {
  const total = figure(readings.pduLoad)
  const outlets = outletRows(readings.pduOutletLoad)
  const busiest = Math.max(0, ...outlets.map((o) => o.amps))
  return (
    <DevicePanel
      className="pdu-panel"
      icon={<PduIcon />}
      title="PDU load"
      infoLabel="About the PDU's load"
      info="In amps, as the PDU measures them: the total is every inlet, phase or feed added up. An alert goes out when the PDU itself reports a phase, bank, inlet or line past its load warning - the limit set on the PDU for the breaker behind it."
      aside={total != null && <span className="device-total">{formatAmps(total)} in all</span>}
      readings={readings}
    >
      {outlets.length > 0 ? (
        <ul className="temp-sensors device-rows">
          {outlets.map((o) => (
            <li key={o.name} className="temp-sensor">
              <span className="temp-sensor-name" title={o.name}>
                {o.name}
              </span>
              <span className="temp-bar" aria-hidden="true">
                <span className="temp-bar-fill fill-ok" style={{ width: `${busiest > 0 ? (100 * o.amps) / busiest : 0}%` }} />
              </span>
              <span className="temp-sensor-value">{formatAmps(o.amps)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="device-note">This PDU meters its inlet only, not each outlet.</p>
      )}
    </DevicePanel>
  )
}
