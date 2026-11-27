// ---------------------------------------------------------------------------
// Network device types: the one list of what a network row can be
// ---------------------------------------------------------------------------
// Keys, labels (singular and plural), the order every list shows them in, an
// icon and a line of help per type. Every list of types - the rail, the
// network side's Devices sections and summary chips, the Add-server
// dialog's choice - is drawn in this order, and only for the types that
// have a device where the list is of devices. The API holds the same keys
// (backend/app/models.py DeviceType) and stores one on every network row;
// every other row's is null. The Prometheus job asks each type for the SNMP
// modules it may implement (prometheus.yml, unidash_snmp), and the device
// page shows the panels its type reports (ServerDetail.jsx).
//
// Pure data and lookups, no components: `icon` names the export in
// components/Icons.jsx, which components/DeviceTypeIcon.jsx draws.
// ---------------------------------------------------------------------------

/**
 * In the order every list shows them.
 *
 * `ports`: the device is FOR its interfaces, so its page always has the
 * Interfaces panel. A UPS, a PDU and a sensor box have a management port
 * at most, and their page shows the panel only when they report one.
 *
 * `hostResources`: asked for HOST-RESOURCES-MIB (processors and memory).
 * A UPS, a PDU and a sensor box are not, so their page does not say that
 * they "do not implement" it.
 *
 * `panel`: the type's own panel on the device page, and the roles
 * (metrics/network.js) it reads - each drawn only once the device reports
 * something for it.
 */
export const DEVICE_TYPES = Object.freeze([
  {
    key: 'switch',
    label: 'Switch',
    plural: 'Switches',
    icon: 'SwitchIcon',
    hint: 'Its ports, one by one: link, speed, traffic and errors.',
    ports: true,
    hostResources: true,
    panel: null,
    roles: [],
  },
  {
    key: 'router',
    label: 'Router',
    plural: 'Routers',
    icon: 'RouterIcon',
    hint: 'Its interfaces, and processor and memory where it reports them.',
    ports: true,
    hostResources: true,
    panel: null,
    roles: [],
  },
  {
    key: 'firewall',
    label: 'Firewall',
    plural: 'Firewalls',
    icon: 'FirewallIcon',
    hint: 'Its interfaces, processor and memory (Palo Alto, Sophos, Cisco, Juniper).',
    ports: true,
    hostResources: true,
    panel: null,
    roles: [],
  },
  {
    key: 'nas',
    label: 'NAS',
    plural: 'NAS',
    icon: 'NasIcon',
    hint: 'How full each volume is (Synology, ReadyNAS, or any NAS with HOST-RESOURCES-MIB).',
    ports: true,
    hostResources: true,
    panel: 'nas',
    roles: ['nasStorageUsed', 'nasStorageSize'],
  },
  {
    key: 'wap',
    label: 'Access point',
    plural: 'Access points',
    icon: 'WapIcon',
    hint: 'Wireless clients associated now (UniFi, TP-Link EAP, a Cisco wireless controller).',
    ports: true,
    hostResources: true,
    panel: 'wap',
    roles: ['wapClients'],
  },
  {
    key: 'nic',
    label: 'NIC',
    plural: 'NICs',
    icon: 'NicIcon',
    hint: 'A network card or management controller with its own address: iLO, iDRAC, IPMI, CIMC.',
    ports: true,
    hostResources: true,
    panel: null,
    roles: [],
  },
  {
    key: 'ups',
    label: 'UPS',
    plural: 'UPSs',
    icon: 'UpsIcon',
    hint: 'Mains or battery, runtime left, charge and load (APC, CyberPower, PowerCom, any RFC 1628 card).',
    ports: false,
    hostResources: false,
    panel: 'ups',
    roles: ['upsOnBattery', 'upsRuntime', 'upsCharge', 'upsLoad', 'upsInputVoltage'],
  },
  {
    key: 'pdu',
    label: 'PDU',
    plural: 'PDUs',
    icon: 'PduIcon',
    hint: 'The current it draws, in total and per outlet (APC, Raritan, ServerTech, Liebert, InfraPower).',
    ports: false,
    hostResources: false,
    panel: 'pdu',
    roles: ['pduLoad', 'pduOutletLoad'],
  },
  {
    key: 'sensor',
    label: 'Environmental sensor',
    plural: 'Environmental sensors',
    icon: 'SensorIcon',
    hint: 'Temperature and humidity (AKCP, NetBotz, APC probes, any ENTITY-SENSOR-MIB device).',
    ports: false,
    hostResources: false,
    panel: 'sensors',
    roles: ['sensorTemperatures', 'sensorHumidities'],
  },
])

/** What a network row without a type is: what every network row was before types. */
export const DEFAULT_DEVICE_TYPE = 'switch'

/** The keys, in order. */
export const DEVICE_TYPE_KEYS = DEVICE_TYPES.map((t) => t.key)

const BY_KEY = new Map(DEVICE_TYPES.map((t) => [t.key, t]))

/**
 * What every type needs before it can be read, said once under the choice.
 * UniDash's own credentials are the `unidash` auth in the settings volume
 * (OPERATIONS.md, "Network devices").
 */
export const DEVICE_NEEDS =
  "SNMP turned on, answering UniDash's community (v2c) or v3 user, and UDP 161 reachable from the UniDash host."

/** One type's entry, or null for a key that is not one. */
export function deviceTypeInfo(key) {
  return BY_KEY.get(key) || null
}

/**
 * A row's type: its own for a network row (a stored value this build does
 * not know reads as a switch, as the API reads a row without one), and null
 * for every server.
 */
export function deviceTypeOf(server) {
  if (!server || server.os !== 'network') return null
  return BY_KEY.has(server.device_type) ? server.device_type : DEFAULT_DEVICE_TYPE
}

/** "UPS", or "UPSs" with `plural`; the key itself for one this build does not know. */
export function deviceTypeLabel(key, plural = false) {
  const t = BY_KEY.get(key)
  if (!t) return key == null ? '' : String(key)
  return plural ? t.plural : t.label
}
