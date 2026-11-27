import { formatBytes } from '../lib/format'
import { NAS_VOLUME_LIMIT, volumeRows } from '../lib/devicePanels'
import DevicePanel from './DevicePanel'
import { NasIcon } from './Icons'

/**
 * A NAS's volumes, fullest first: how much of each is used, of how much.
 *
 * @param readings  nasStorageUsed and nasStorageSize, from the page's
 *                  instant batch
 */
export default function NasStoragePanel({ readings }) {
  const volumes = volumeRows(readings.nasStorageUsed, readings.nasStorageSize)
  return (
    <DevicePanel
      className="nas-panel"
      icon={<NasIcon />}
      title="Storage"
      infoLabel="About the storage"
      info={`Each volume as the NAS reports it: a Synology's storage pools, a ReadyNAS's volumes, or any other NAS's fixed disks from HOST-RESOURCES-MIB. An alert goes out when one is more than ${NAS_VOLUME_LIMIT}% full.`}
      aside={<span className="device-total">{volumes.length} volume{volumes.length === 1 ? '' : 's'}</span>}
      readings={readings}
    >
      <ul className="temp-sensors device-rows device-rows--wide">
        {volumes.map((v) => (
          <li key={v.name} className="temp-sensor">
            <span className="temp-sensor-name" title={v.name}>
              {v.name}
            </span>
            <span className="temp-bar" aria-hidden="true">
              <span className={`temp-bar-fill fill-${v.full ? 'crit' : 'ok'}`} style={{ width: `${v.percent}%` }} />
            </span>
            <span className={`temp-sensor-value${v.full ? ' text-crit' : ''}`}>{Math.round(v.percent)}%</span>
            <span className="device-row-sub">
              {formatBytes(v.used)} of {formatBytes(v.size)}
            </span>
          </li>
        ))}
      </ul>
    </DevicePanel>
  )
}
