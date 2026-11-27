// ---------------------------------------------------------------------------
// What a network device said about itself: its SNMP traps and syslog
// ---------------------------------------------------------------------------
// The events receiver (backend/app/events_receiver.py) hears them and the API
// hands a device's back at GET /api/servers/{id}/events, newest first and
// scoped like every other per-server route (backend/app/device_events.py).
// The device page's Events panel (components/DeviceEventsPanel.jsx) draws
// them; this is the part that is data, so it can be tested without a DOM.
// ---------------------------------------------------------------------------

import { request } from './inventory.js'

/** The panel's filter: everything, or only ports going down and up. */
export const EVENT_FILTERS = Object.freeze([
  { id: 'all', label: 'All' },
  { id: 'link', label: 'Link' },
])

/** GET /api/servers/{id}/events. `kind: 'link'` asks for link changes only. */
export function listDeviceEvents(serverId, { kind = null } = {}, signal) {
  const query = kind === 'link' ? '?kind=link' : ''
  return request(`/servers/${encodeURIComponent(serverId)}/events${query}`, { signal, background: true })
}

/** What each kind is called on its row. A kind this build does not know is shown as it came. */
const KIND_LABEL = Object.freeze({
  link_down: 'Link down',
  link_up: 'Link up',
  cold_start: 'Restart',
  warm_start: 'Restart',
  auth_failure: 'Auth failure',
  trap: 'Trap',
  syslog: 'Syslog',
  suppressed: 'Not stored',
})

export const kindLabel = (kind) => KIND_LABEL[kind] || kind || 'Event'

/**
 * The severity pill's class, from syslog's 0-7: emergency to error are
 * critical, warning is a warning, notice and info are information, debug
 * (and a trap with none) is plain. A link coming back up is good news, and
 * is drawn as information whatever the device called it.
 */
export function severityOf(event) {
  if (event?.kind === 'link_up') return 'info'
  const s = event?.severity
  if (s == null) return 'none'
  if (s <= 3) return 'critical'
  if (s === 4) return 'warning'
  if (s <= 6) return 'info'
  return 'none'
}

const SEVERITY_NAMES = ['emergency', 'alert', 'critical', 'error', 'warning', 'notice', 'info', 'debug']

/** syslog's name for a severity, for the pill's text. */
export const severityName = (s) => (s == null ? '—' : SEVERITY_NAMES[s] || String(s))

/**
 * Where a device must send, for the empty state: the address the API names
 * (UNIDASH_EVENTS_ADDRESS), or else the host this page was loaded from, and
 * the host's trap and syslog ports.
 */
export function sendTo(receiver, fallbackHost) {
  return {
    host: receiver?.address || fallbackHost || 'this UniDash host',
    trapPort: receiver?.trap_port ?? 162,
    syslogPort: receiver?.syslog_port ?? 514,
    retentionDays: receiver?.retention_days ?? 30,
  }
}
