import { platformInfo } from '../metrics'
import { CloudIcon, VmIcon, VmLinuxIcon, VmWindowsIcon, WslIcon } from './Icons'

const ICON = { wsl: WslIcon, vm: VmIcon, 'vm-linux': VmLinuxIcon, 'vm-windows': VmWindowsIcon, cloud: CloudIcon }

/**
 * The small mark for what a machine runs on - WSL, a hypervisor, a cloud -
 * beside its name wherever a name is listed outside the cards: the server
 * menu and the detail header. The cards draw the same mark in their own
 * icon tile (FleetOverview), from the same metrics.js platformInfo.
 *
 * `role="img"` with the long form as its name, and the same words as its
 * tooltip: "Virtual machine · VMware", "Cloud virtual machine · Amazon EC2".
 * A machine on its own hardware gets nothing - absence is the common case,
 * and a mark on every row would stop meaning anything.
 *
 * `withLabel` puts words after the mark for the places with room to say it
 * rather than only show it: `'short'` (or true) the short word - "VMware",
 * "WSL" - and `'long'` the whole phrase, for the Specifications row.
 */
export default function PlatformMark({ server, withLabel = false, className = '' }) {
  const info = platformInfo(server)
  if (!info) return null
  const Icon = ICON[info.icon]
  const classes = ['platform-mark', `os-${info.icon}`, withLabel ? 'platform-mark--label' : '', className]
    .filter(Boolean)
    .join(' ')
  if (withLabel) {
    return (
      <span className={classes} title={info.long}>
        <Icon />
        {withLabel === 'long' ? (
          <span className="platform-mark-text">{info.long}</span>
        ) : (
          <span className="platform-mark-text">
            <span className="visually-hidden">{info.long}</span>
            <span aria-hidden="true">{info.label}</span>
          </span>
        )}
      </span>
    )
  }
  return (
    <span className={classes} role="img" aria-label={info.long} title={info.long}>
      <Icon />
    </span>
  )
}
