import { formatDuration } from '../lib/format'
import { UPS_LIMITS, upsFigures } from '../lib/devicePanels'
import DevicePanel, { Figure } from './DevicePanel'
import { UpsIcon } from './Icons'

const percent = (v) => (v == null ? '—' : `${Math.round(v)}%`)

/**
 * A UPS: on mains or on battery, how long the battery would last at the
 * present load, how charged it is, the load, and the utility voltage.
 * Whichever MIB the UPS answers (metrics/network.js, "UPS"); a figure it
 * does not report is a dash, and a UPS that reports none has no panel.
 *
 * @param readings  upsOnBattery, upsRuntime, upsCharge, upsLoad and
 *                  upsInputVoltage, from the page's instant batch
 */
export default function UpsPanel({ readings }) {
  const { onBattery, runtime, charge, load, inputVoltage, lowRuntime, lowCharge, overloaded } = upsFigures({
    onBattery: readings.upsOnBattery,
    runtime: readings.upsRuntime,
    charge: readings.upsCharge,
    load: readings.upsLoad,
    inputVoltage: readings.upsInputVoltage,
  })
  const state =
    onBattery == null ? null : (
      <span className={`device-state device-state--${onBattery >= 1 ? 'crit' : 'ok'}`}>
        {onBattery >= 1 ? 'On battery' : 'On mains'}
      </span>
    )
  return (
    <DevicePanel
      className="ups-panel"
      icon={<UpsIcon />}
      title="UPS"
      infoLabel="About the UPS"
      info={`Read from the UPS's network card: APC, CyberPower or PowerCom's own MIB, or the standard UPS-MIB (RFC 1628) - whichever it answers. Runtime is the UPS's own estimate at the present load. An alert goes out when it runs on battery, under ${UPS_LIMITS.runtimeSeconds / 60} minutes or ${UPS_LIMITS.chargePercent}% charge, or over ${UPS_LIMITS.loadPercent}% load.`}
      aside={state}
      readings={readings}
    >
      <dl className="device-figures">
        <Figure label="Runtime left" value={runtime == null ? '—' : formatDuration(runtime)} tone={lowRuntime ? 'crit' : null} />
        <Figure label="Charge" value={percent(charge)} tone={lowCharge ? 'crit' : null} bar={charge} />
        <Figure label="Load" value={percent(load)} tone={overloaded ? 'warn' : null} bar={load} />
        <Figure label="Input" value={inputVoltage == null ? '—' : `${Math.round(inputVoltage)} V`} />
      </dl>
    </DevicePanel>
  )
}
