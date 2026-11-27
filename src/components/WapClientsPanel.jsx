import { figure } from '../lib/devicePanels'
import DevicePanel, { Figure } from './DevicePanel'
import { WapIcon } from './Icons'

/**
 * An access point, or the wireless controller in front of several: how many
 * clients are associated right now.
 *
 * @param readings  wapClients, from the page's instant batch
 */
export default function WapClientsPanel({ readings }) {
  const clients = figure(readings.wapClients)
  return (
    <DevicePanel
      className="wap-panel"
      icon={<WapIcon />}
      title="Wireless clients"
      infoLabel="About wireless clients"
      info="Associated now, every SSID added up: a UniFi access point's, a TP-Link EAP's own count, or every WLAN a Cisco wireless controller serves. Other makes do not publish a client count over SNMP."
      readings={readings}
      rows={1}
    >
      <dl className="device-figures">
        <Figure label="Associated now" value={clients == null ? '—' : Math.round(clients).toLocaleString()} />
      </dl>
    </DevicePanel>
  )
}
