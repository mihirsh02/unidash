// ---------------------------------------------------------------------------
// What people did about alerts: the record, and telling the others
// ---------------------------------------------------------------------------
// The client for backend/app/handled.py. Every acknowledgement and silence,
// and either taken back, is kept for 30 days; the Active alerts panel lists
// them under "Handled", and an open dashboard tells its reader, in a card at
// the top, what somebody else just did - or, on the next visit, what happened
// while they were away. The API decides who sees which event (the servers
// they can see); this module only words and orders them.
// ---------------------------------------------------------------------------

// With their extensions, so the module also loads under plain Node for tests/.
import { formatDateTime, formatTime } from './format.js'
import { request } from './inventory.js'

/** Each kind of event: its badge, the verb in a sentence, and its tone. */
export const EVENT_KINDS = Object.freeze({
  acknowledged: { badge: 'ACK', verb: 'acknowledged', tone: 'ack' },
  unacknowledged: { badge: 'UNACKED', verb: 'took back the acknowledgement of', tone: 'lift' },
  silenced: { badge: 'SILENCED', verb: 'silenced', tone: 'sil' },
  unsilenced: { badge: 'LIFTED', verb: 'lifted the silence on', tone: 'lift' },
})

/** The history's windows: the API keeps 30 days. */
export const HISTORY_DAYS = Object.freeze([7, 30])

export const fetchEvents = ({ days = 7, after = null } = {}) =>
  request(`/alerts/events?${after != null ? `after=${after}` : `days=${days}`}`, { background: true })

export const fetchUnseen = () => request('/alerts/events/unseen', { background: true })

export const markSeen = (id) =>
  request('/alerts/events/seen', { method: 'POST', body: JSON.stringify({ id }) })

/**
 * One event as a sentence: "mihir acknowledged HostDown on vaishnavi".
 * `nameOf(id)` names a server; an event with no server was about the alert
 * everywhere (only an admin can make one of those).
 */
export function eventSentence(event, nameOf = () => null) {
  const kind = EVENT_KINDS[event.kind] || { verb: event.kind }
  const who = event.by || 'Someone'
  const what = event.alertname || 'an alert'
  const where = event.server_id ? ` on ${nameOf(event.server_id) || 'a server'}` : ' everywhere'
  const until = event.kind === 'silenced' && event.ends_at ? ` until ${endOf(event.ends_at)}` : ''
  return `${who} ${kind.verb} ${what}${where}${until}`
}

/** A silence's end: a time today, else a date and a time. */
function endOf(iso) {
  const at = new Date(iso)
  const today = new Date()
  return at.toDateString() === today.toDateString() ? formatTime(at) : formatDateTime(at)
}

/** When it happened, for a row: a time today, else a date and a time. */
export function eventWhen(event, now = Date.now()) {
  const at = new Date(event.at)
  return at.toDateString() === new Date(now).toDateString() ? formatTime(at) : formatDateTime(at)
}

/** The people in a list of events, for the history's filter, by name. */
export function actorsOf(events) {
  return [...new Set(events.map((e) => e.by).filter(Boolean))].sort((a, b) => a.localeCompare(b))
}

/**
 * What an open dashboard should tell its reader from a poll: the events it
 * has not shown yet, other people's only, oldest first so the newest card
 * lands on top. `seen` is the set of ids already shown in this tab.
 */
export function newsFrom(events, { me, seen }) {
  return events
    .filter((e) => !seen.has(e.id) && e.by !== me)
    .sort((a, b) => a.id - b.id)
}
