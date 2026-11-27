// ---------------------------------------------------------------------------
// Handling an alert: silence it, acknowledge it, or plan maintenance
// ---------------------------------------------------------------------------
// The client for backend/app/incidents.py and backend/app/maintenance.py, and
// the small rules the dialogs share. Every write here is checked again by the
// API against the caller's role and domains; what this module decides is only
// which controls are worth offering.
// ---------------------------------------------------------------------------

// With their extensions, so the module also loads under plain Node for tests/.
import { formatRelative, formatTime } from './format.js'
import { request } from './inventory.js'

/** The longest reason or note the API takes (incidents.COMMENT_MAX, acks.NOTE_MAX). */
export const COMMENT_MAX = 300
/** The longest maintenance reason (maintenance.MaintenanceCreate). */
export const REASON_MAX = 200

/** Silences run from a quarter of an hour to thirty days (incidents.py). */
export const SILENCE_MIN_MINUTES = 15
export const SILENCE_MAX_MINUTES = 30 * 24 * 60

/** The durations the Silence dialog offers before "Custom". */
export const SILENCE_DURATIONS = [
  { minutes: 60, label: '1 hour' },
  { minutes: 4 * 60, label: '4 hours' },
  { minutes: 24 * 60, label: '24 hours' },
  { minutes: 7 * 24 * 60, label: '7 days' },
]

/** Maintenance windows run from five minutes to thirty days (maintenance.py). */
export const MAINTENANCE_MIN_MINUTES = 5
export const MAINTENANCE_MAX_MINUTES = 30 * 24 * 60
/** A weekly occurrence has to end before the next one starts. */
export const MAINTENANCE_MAX_WEEKLY_MINUTES = 7 * 24 * 60 - 1

export const MAINTENANCE_DURATIONS = [
  { minutes: 30, label: '30 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 2 * 60, label: '2 hours' },
  { minutes: 4 * 60, label: '4 hours' },
  { minutes: 8 * 60, label: '8 hours' },
  { minutes: 24 * 60, label: '24 hours' },
]

/** Minutes from a number and a unit, for the "Custom" duration fields. */
export function minutesOf(amount, unit) {
  const n = Number(amount)
  if (!Number.isFinite(n) || n <= 0) return null
  const factor = { minutes: 1, hours: 60, days: 1440 }[unit] || 1
  return Math.round(n * factor)
}

/**
 * The matchers a silence of this alert will use.
 *
 * `scope` 'server': this alert on this machine (alertname + server_id) - the
 * only one a domain moderator may make. 'everywhere': this alert on every
 * machine, an admin's call. An alert about the stack itself has no server,
 * so 'everywhere' is all there is for it.
 */
export function silenceMatchers(alert, scope = 'server') {
  const labels = alert?.labels || {}
  const matchers = [{ name: 'alertname', value: labels.alertname || alert?.name || '' }]
  if (scope === 'server' && labels.server_id) matchers.push({ name: 'server_id', value: labels.server_id })
  return matchers
}

/** `alertname="HighMemory"`, as Alertmanager's UI writes a matcher. */
export const matcherText = (m) => `${m.name}${m.isRegex ? '=~' : '='}"${m.value}"`

/**
 * May this account silence or acknowledge this alert? The API's rule, as
 * far as the page can know it: a writer, and - unless an admin - an alert
 * about one server (every server a domain moderator is shown is one of theirs).
 */
export function mayHandle(alert, { canWrite, isAdmin }) {
  if (!canWrite) return false
  return Boolean(isAdmin || alert?.labels?.server_id)
}

/** "acknowledged by mihir 5m ago", "silenced until 18:00 by mihir" - the meta line's tail. */
export function handledText(alert, now) {
  const parts = []
  const ack = alert.acknowledged
  if (ack && alert.state === 'active') {
    const at = ack.at ? Date.parse(ack.at) : NaN
    const when = Number.isFinite(at) ? ` ${formatRelative((now - at) / 1000)}` : ''
    parts.push(`acknowledged${ack.by ? ` by ${ack.by}` : ''}${when}`)
  }
  const silence = alert.silence
  if (silence && alert.state === 'silenced') {
    const ends = silence.endsAt ? Date.parse(silence.endsAt) : NaN
    const until = Number.isFinite(ends) ? ` until ${formatTime(ends)}` : ''
    parts.push(
      silence.maintenance
        ? `maintenance${until}`
        : `silenced${until}${silence.createdBy ? ` by ${silence.createdBy}` : ''}`
    )
  }
  return parts
}

// --- Silences -----------------------------------------------------------------

/** Resolves to `{ id, endsAt }`. */
export const silenceAlert = ({ matchers, durationMinutes, comment }) =>
  request('/alerts/silence', {
    method: 'POST',
    body: JSON.stringify({ matchers, duration_minutes: durationMinutes, comment: String(comment).trim() }),
  })

export const unsilence = (id) => request(`/alerts/silence/${encodeURIComponent(id)}`, { method: 'DELETE' })

// --- Acknowledgements ------------------------------------------------------------

/**
 * Acknowledge by Alertmanager's fingerprint when the row has one, else by
 * alertname + server_id (the API resolves those to the firing alerts).
 */
export function acknowledgeAlert(alert, note = '') {
  const labels = alert?.labels || {}
  const body = alert?.amFingerprint
    ? { fingerprint: alert.amFingerprint }
    : { alertname: labels.alertname, server_id: labels.server_id }
  const trimmed = String(note || '').trim()
  if (trimmed) body.note = trimmed.slice(0, COMMENT_MAX)
  return request('/alerts/ack', { method: 'POST', body: JSON.stringify(body) })
}

export const unacknowledge = (fingerprint) =>
  request(`/alerts/ack/${encodeURIComponent(fingerprint)}`, { method: 'DELETE' })

// --- Maintenance windows ----------------------------------------------------------

/** The open and upcoming windows for a server (its domain's too) or a domain. */
export function listMaintenance({ serverId = null, domainId = null } = {}, signal) {
  const params = new URLSearchParams()
  if (serverId) params.set('server_id', serverId)
  if (domainId) params.set('domain_id', domainId)
  const query = params.toString()
  return request(`/maintenance${query ? `?${query}` : ''}`, { signal })
}

/** The browser's own zone, which a weekly window's local time is read in. */
function browserZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null
  } catch {
    return null
  }
}

/**
 * The body for POST /api/maintenance from the dialog's fields.
 *
 * @param startAt  null for "now", else a Date
 */
export function maintenanceBody({ serverId = null, domainId = null, startAt = null, minutes, weekly = false, reason, zone = browserZone() }) {
  const body = {
    ...(serverId ? { server_id: serverId } : { domain_id: domainId }),
    duration_minutes: minutes,
    recurrence: weekly ? 'weekly' : 'none',
    reason: String(reason || '').trim(),
  }
  if (startAt) body.starts_at = startAt.toISOString()
  if (weekly && zone) body.timezone = zone
  return body
}

export const createMaintenance = (body) => request('/maintenance', { method: 'POST', body: JSON.stringify(body) })

const updateMaintenance = (id, patch) =>
  request(`/maintenance/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) })

/** End a window now: a one-off one ends, a weekly one stops repeating. */
export const endMaintenance = (id, now = new Date()) => updateMaintenance(id, { ends_at: now.toISOString() })

export const deleteMaintenance = (id) => request(`/maintenance/${encodeURIComponent(id)}`, { method: 'DELETE' })

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

/** "every Sunday at 23:00 for 3h (Asia/Kolkata)" for a weekly window (API weekday: 0 = Monday). */
export function weeklyText(w, formatSpan) {
  const day = WEEKDAYS[w.weekday] || 'week'
  const zone = w.timezone && w.timezone !== browserZone() ? ` (${w.timezone})` : ''
  return `every ${day} at ${w.local_time} for ${formatSpan(w.duration_minutes * 60)}${zone}`
}

/** A Date's value for a datetime-local input, in the browser's own zone. */
export function localInputValue(date) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}
