// ---------------------------------------------------------------------------
// Who signed in to a server, from where, and what they ran
// ---------------------------------------------------------------------------
// The host agent reads the machine's own log of it and posts it to the API
// (backend/app/api/activity.py); the server page's Activity panel
// (components/ActivityPanel.jsx) reads it back at GET
// /api/servers/{id}/activity. Admins and the server's moderators only: a
// command line can hold a password. The Export data workbook carries the same
// over its range, as an Activity sheet. Older than 30 days, it is in the
// monthly archives on the admin panel (GET /api/admin/activity-archives).
// ---------------------------------------------------------------------------

import { request } from './inventory.js'

/** The panel's chips, each the kinds it asks the API for. */
export const ACTIVITY_FILTERS = Object.freeze([
  { id: 'all', label: 'All', kinds: [] },
  { id: 'signins', label: 'Sign-ins', kinds: ['login', 'logout', 'session_disconnect', 'session_reconnect'] },
  { id: 'failed', label: 'Failed', kinds: ['failed_login'] },
  { id: 'commands', label: 'Commands', kinds: ['command'] },
  { id: 'elevation', label: 'Elevation', kinds: ['elevation'] },
])

/** GET /api/servers/{id}/activity, for one of ACTIVITY_FILTERS. */
export function listActivity(serverId, filterId = 'all', signal) {
  const kinds = ACTIVITY_FILTERS.find((f) => f.id === filterId)?.kinds || []
  // As many as the API sends: the panel groups them into sessions.
  const query = `?limit=500${kinds.length ? `&kind=${kinds.join(',')}` : ''}`
  return request(`/servers/${encodeURIComponent(serverId)}/activity${query}`, { signal, background: true })
}

/** GET /api/activity/signed-in: every open session on the servers the account may change (the fleet page's card). */
export const signedInNow = (signal) => request('/activity/signed-in', { signal, background: true })

const KIND_LABEL = Object.freeze({
  login: 'Sign-in',
  logout: 'Sign-out',
  failed_login: 'Failed',
  command: 'Command',
  elevation: 'Elevation',
  session_disconnect: 'Disconnect',
  session_reconnect: 'Reconnect',
})

export const activityKindLabel = (kind) => KIND_LABEL[kind] || kind || 'Event'

/** The pill's class: a failed sign-in is a warning, an elevation worth a look, the rest plain. */
export function activitySeverity(kind) {
  if (kind === 'failed_login') return 'warning'
  if (kind === 'elevation') return 'info'
  return 'none'
}

/** Everything over the last `minutes`, for the Export data workbook's Activity sheet. */
export const activityOver = (serverId, minutes, signal) =>
  request(`/servers/${encodeURIComponent(serverId)}/activity?limit=5000&minutes=${Math.ceil(minutes)}`, { signal })

const OPENS = new Set(['login', 'session_reconnect'])

/**
 * Events (any order) as sessions: each sign-in with what was done in it and
 * its sign-out, newest session first. An event joins the session it names;
 * one that names none joins the user's latest open session from the same
 * place, then the user's latest open one; one with no session to join starts
 * a session whose sign-in was not seen (older than what was read, or
 * before the agent ran). Failed sign-ins are not sessions: they come back
 * apart, grouped by user and source.
 * @returns {{ sessions: Array, failed: Array }}
 */
export function groupSessions(events) {
  const sorted = [...events].sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.id - b.id)
  const sessions = []
  const failed = new Map()
  const open = []
  // An event naming a session joins only that one: falling back would fold
  // a second session of the same user whose sign-in was not read into it.
  const find = (e) =>
    e.session
      ? open.find((s) => s.session === e.session)
      : open.findLast((s) => s.user === e.user && s.source === e.source) ||
        open.findLast((s) => s.user === e.user)
  for (const e of sorted) {
    if (e.kind === 'failed_login') {
      const key = `${e.user}|${e.source}`
      if (!failed.has(key)) failed.set(key, { user: e.user, source: e.source, method: e.method, times: [] })
      failed.get(key).times.push(e.at)
      continue
    }
    let s = e.kind === 'login' ? null : find(e)
    if (!s) {
      s = {
        id: e.id,
        user: e.user,
        source: e.source,
        method: e.method,
        session: e.session,
        start: OPENS.has(e.kind) ? e.at : null,
        end: null,
        events: [],
      }
      sessions.push(s)
      open.push(s)
    }
    s.events.push(e)
    if (e.kind === 'logout') {
      s.end = e.at
      open.splice(open.indexOf(s), 1)
    }
  }
  for (const s of sessions) {
    s.commands = s.events.filter((e) => e.kind === 'command').length
    s.elevations = s.events.filter((e) => e.kind === 'elevation').length
    s.last = s.events[s.events.length - 1].at
  }
  sessions.sort((a, b) => String(b.start ?? b.events[0].at).localeCompare(String(a.start ?? a.events[0].at)))
  return { sessions, failed: [...failed.values()] }
}

/** GET /api/admin/activity-archives/months: [{month: 'YYYY-MM', servers, files, bytes}], newest first. */
export const listArchiveMonths = (signal) => request('/admin/activity-archives/months', { signal, background: true })

/** Where a month's archive (one .tar) downloads from - a plain link, so the browser saves it with the session cookie. */
export const monthArchiveHref = (month) => `/api/admin/activity-archives/month/${encodeURIComponent(month)}`

/** 'YYYY-MM' as the panel names it: "September 2026". */
export const monthName = (month) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
