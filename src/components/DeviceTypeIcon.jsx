import { deviceTypeInfo } from '../lib/deviceTypes'
import {
  FirewallIcon,
  NasIcon,
  NicIcon,
  PduIcon,
  RouterIcon,
  SensorIcon,
  SwitchIcon,
  UpsIcon,
  WapIcon,
} from './Icons'

/** Every icon lib/deviceTypes.js names, by the name it uses. */
const DEVICE_TYPE_ICONS = {
  SwitchIcon,
  RouterIcon,
  FirewallIcon,
  NasIcon,
  WapIcon,
  NicIcon,
  UpsIcon,
  PduIcon,
  SensorIcon,
}

/**
 * A network device type's mark (lib/deviceTypes.js), or the router for a
 * type this build does not know. Decorative, like every icon here: the
 * type's name is always written beside it.
 */
export default function DeviceTypeIcon({ type, ...props }) {
  const Icon = DEVICE_TYPE_ICONS[deviceTypeInfo(type)?.icon] || RouterIcon
  return <Icon {...props} />
}
